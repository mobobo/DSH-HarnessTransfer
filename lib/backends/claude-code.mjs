/**
 * Claude Code backend: drives the local `claude` CLI in print/stream-json mode.
 *
 * Field-level compatibility mirrors the Codex backend: the CLI's NDJSON events
 * are normalized through firstString/stringifyResult so small schema shifts
 * between Claude Code releases degrade gracefully instead of throwing.
 *
 * One turn is one CLI process. Progress is kept in `sessions` so a turn can be
 * left at a tool boundary and resumed when DSH calls `stream()` again with the
 * tool result — the same step contract the codex backend implements.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { firstString, stringifyResult } from '../framework.mjs'
import { homeDir, resolveCli, traceFile } from '../platform.mjs'

const TRACE = traceFile()
const trace = (line) => {
  try { appendFileSync(TRACE, `${new Date().toISOString()} pid=${process.pid} claude ${line}\n`) } catch { /* ignore */ }
}

/** Sent when a step must continue a CLI turn that already finished. */
const CONTINUE_PROMPT = 'Continue the task from where you left off. Do not repeat work that is already done; if a tool result arrived, use it and reply with the final answer.'

/** Reasoning efforts Claude Code accepts via `--effort`. */
const EFFORTS = [
  { id: 'low', name: 'low' },
  { id: 'medium', name: 'medium' },
  { id: 'high', name: 'high' },
  { id: 'xhigh', name: 'xhigh' },
  { id: 'max', name: 'max' },
]

const DEFAULT_MODELS = [
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    description: 'Claude Code 默认模型',
    context: { contextWindow: 200_000 },
    reasoning: { efforts: EFFORTS, defaultEffort: 'high' },
  },
  {
    id: 'claude-opus-4-1',
    name: 'Claude Opus 4.1',
    description: 'Claude Code 高能力模型',
    context: { contextWindow: 200_000 },
    reasoning: { efforts: EFFORTS, defaultEffort: 'high' },
  },
  {
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    description: 'Claude Code 快速模型',
    context: { contextWindow: 200_000 },
    reasoning: { efforts: EFFORTS, defaultEffort: 'medium' },
  },
]

/** sessionId -> in-flight CLI turn (the process stays alive across tool steps). */
const sessions = new Map()
/** sessionId -> CLI session id, for `--resume` on the next prompt. */
const sessionResume = new Map()
/** callId -> captured tool call, consumed by the cli_tool shadow tool. */
export const toolCaptures = new Map()

/**
 * Provider Claude Code itself is pointed at (`~/.claude/settings.json` `env`).
 * Mirrors what the codex backend reads from `~/.codex/config.toml`, so both
 * settings pages can show where their models actually come from.
 */
function readClaudeProviderConfig() {
  let parsed = {}
  try {
    parsed = JSON.parse(readFileSync(join(homeDir(), '.claude', 'settings.json'), 'utf8')) ?? {}
  } catch {
    parsed = {}
  }
  const env = parsed?.env !== null && typeof parsed?.env === 'object' ? parsed.env : {}
  return {
    baseUrl: firstString(env.ANTHROPIC_BASE_URL, process.env.ANTHROPIC_BASE_URL),
    token: firstString(
      env.ANTHROPIC_AUTH_TOKEN,
      env.ANTHROPIC_API_KEY,
      process.env.ANTHROPIC_AUTH_TOKEN,
      process.env.ANTHROPIC_API_KEY,
    ),
    model: firstString(parsed?.model, env.ANTHROPIC_MODEL),
    effort: firstString(parsed?.effortLevel),
  }
}

/** Discover the models the configured Anthropic-compatible endpoint reports. */
async function readProviderModels() {
  const config = readClaudeProviderConfig()
  if (config.baseUrl === '') return []
  const root = config.baseUrl.replace(/\/+$/, '')
  const urls = root.endsWith('/v1') ? [`${root}/models`] : [`${root}/v1/models`, `${root}/models`]
  const headers = {}
  if (config.token !== '') {
    headers.authorization = `Bearer ${config.token}`
    headers['x-api-key'] = config.token
  }
  headers['anthropic-version'] = '2023-06-01'
  for (const url of urls) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) })
      if (!response.ok) continue
      const body = await response.json()
      const list = Array.isArray(body?.data) ? body.data : []
      return list
        .filter((entry) => typeof entry?.id === 'string' && entry.id !== '')
        .filter((entry) => entry?.mode === undefined || entry.mode === 'chat')
        .map((entry) => {
          const model = {
            id: entry.id,
            name: firstString(entry.display_name, entry.id),
            description: '当前 Claude Code 配置的 provider 提供的模型',
            inputModalities: ['text', 'image'],
            reasoning: { efforts: EFFORTS, defaultEffort: 'high' },
          }
          if (typeof entry.max_input_tokens === 'number' && entry.max_input_tokens > 0) {
            model.context = { contextWindow: entry.max_input_tokens }
          }
          return model
        })
    } catch {
      /* try the next candidate URL */
    }
  }
  return []
}

/** Map the CLI's usage object onto DSH's TokenUsage shape. */
function tokenUsage(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const input = Number(raw.input_tokens ?? 0)
  const cacheRead = Number(raw.cache_read_input_tokens ?? 0)
  const cacheWrite = Number(raw.cache_creation_input_tokens ?? 0)
  const output = Number(raw.output_tokens ?? 0)
  const finite = (value) => Number.isFinite(value) && value > 0
  if (![input, cacheRead, cacheWrite, output].some(finite)) return undefined
  const usage = { inputTokens: input + cacheRead + cacheWrite, outputTokens: output }
  if (finite(cacheRead)) usage.cacheReadTokens = cacheRead
  if (finite(cacheWrite)) usage.cacheWriteTokens = cacheWrite
  return usage
}

/** One live CLI turn: its queue of normalized events plus the tool captures. */
function createTurn(child, prompt, promptIndex = -1, ordinal = 0) {
  const state = {
    child,
    prompt,
    promptIndex,
    ordinal,
    queue: [],
    wake: null,
    finished: false,
    aborted: false,
    sawAssistantText: false,
    stderrTail: '',
    index: 0,
    captures: new Map(),
    lastUsage: undefined,
  }
  state.push = (item) => {
    state.queue.push(item)
    if (state.wake !== null) {
      const resolve = state.wake
      state.wake = null
      resolve()
    }
  }
  return state
}

/** Translate one CLI NDJSON event into queue items. */
function pushEvent(state, sessionId, event) {
  const type = firstString(event?.type)
  if (type === 'system') {
    const claudeSessionId = firstString(event?.session_id, event?.sessionId)
    if (claudeSessionId !== '') {
      sessionResume.set(sessionId, { id: claudeSessionId, ordinal: state.ordinal })
    }
    return
  }
  if (type === 'assistant') {
    const content = Array.isArray(event?.message?.content) ? event.message.content : []
    // Keep only the latest usage of the step: the CLI reports per assistant
    // message, and DSH sums whatever it receives.
    const usage = tokenUsage(event?.message?.usage)
    if (usage !== undefined) state.lastUsage = usage
    for (const block of content) {
      const blockType = firstString(block?.type)
      if (blockType === 'text') {
        const text = firstString(block.text)
        if (text !== '') state.push({ kind: 'text', text })
      } else if (blockType === 'thinking') {
        const text = firstString(block.thinking, block.text)
        if (text !== '') state.push({ kind: 'thinking', text })
      } else if (blockType === 'tool_use') {
        state.push({
          kind: 'tool',
          entry: {
            callId: `cli-tool-${firstString(block.id) || Math.random().toString(36).slice(2)}`,
            tool: firstString(block.name, 'tool'),
            input: block.input ?? {},
            result: undefined,
          },
        })
      }
    }
    return
  }
  if (type === 'user') {
    const content = Array.isArray(event?.message?.content) ? event.message.content : []
    for (const block of content) {
      if (firstString(block?.type) !== 'tool_result') continue
      state.push({
        kind: 'toolResult',
        callId: `cli-tool-${firstString(block.tool_use_id)}`,
        result: stringifyResult(block.content ?? block.result ?? ''),
      })
    }
    return
  }
  if (type === 'result') {
    // A failed run reports is_error and often no text at all; surfacing it as an
    // error keeps the turn from ending as an unexplained empty bubble.
    if (event?.is_error === true || (typeof event?.subtype === 'string' && event.subtype.startsWith('error'))) {
      const base = firstString(event?.result, event?.message) || 'claude 报告 is_error（无文本）'
      const tail = String(state.stderrTail ?? '').trim().slice(-200)
      const message = tail === '' || base.includes(tail) ? base : `${base}｜${tail}`
      state.push({ kind: 'error', message })
      state.push({ kind: 'done' })
      return
    }
    // Usage is reported per assistant message; the result event repeats it as a
    // running total, so forwarding it too would double-count in the token meter.
    state.push({ kind: 'result', text: firstString(event?.result, event?.message) })
    state.push({ kind: 'done' })
  }
}

/** Own stdout/stderr/exit for one turn; the child stays alive between steps. */
function attachParsers(state, sessionId, logger) {
  const child = state.child
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      try {
        pushEvent(state, sessionId, event)
      } catch (error) {
        logger?.warn?.(`[dsh-codex-llm] event parse failed: ${error?.message ?? error}`)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    const text = String(chunk)
    state.stderrTail = ((state.stderrTail ?? '') + text).slice(-600)
    const trimmed = text.trim()
    if (trimmed !== '') logger?.warn?.(`[dsh-codex-llm] claude: ${trimmed.slice(0, 300)}`)
  })
  child.on('error', (error) => state.push({ kind: 'error', message: String(error?.message ?? error) }))
  child.on('close', (code) => {
    state.finished = true
    state.exitCode = code
    state.resumeMissing = /No conversation found/i.test(String(state.stderrTail ?? ''))
    // A nonzero exit without any assistant text (bad flag, dead --resume session,
    // auth failure, crash) used to end as an empty reply; report it instead.
    if (typeof code === 'number' && code !== 0 && state.sawAssistantText !== true) {
      const tail = String(state.stderrTail ?? '').trim().slice(-300)
      state.push({ kind: 'error', message: `claude 退出码 ${code}${tail === '' ? '' : `：${tail}`}` })
    }
    trace(`claude close session=${sessionId} exit=${code ?? 'null'} text=${state.sawAssistantText === true} stderr=${String(state.stderrTail ?? '').trim().slice(-120)}`)
    state.push({ kind: 'done' })
  })
}

/**
 * Drain one turn until it either finishes or stops at a tool boundary.
 *
 * At a tool boundary every pending call already carries its result (the CLI ran
 * it itself), so the `cli_tool` shadow tool replays real output instead of
 * "(no captured result)", and the next `stream()` call continues this same turn.
 */
async function* drainTurn(state) {
  let current = null
  let pending = []
  let sawText = false

  const closeBlock = () => {
    if (current === null) return null
    const block = current.kind === 'reasoning'
      ? { type: 'reasoning', text: current.text }
      : { type: 'text', text: current.text }
    const chunk = { type: 'block-end', index: current.index, block }
    current = null
    return chunk
  }
  const openBlock = (kind) => {
    const index = state.index
    state.index += 1
    current = { kind, text: '', index }
    return { type: 'block-start', index, blockType: kind === 'reasoning' ? 'reasoning' : 'text' }
  }
  // One usage chunk per step: the CLI reports usage per assistant message and
  // DSH sums every usage chunk it receives.
  const takeUsage = () => {
    if (state.lastUsage === undefined) return null
    const usage = state.lastUsage
    state.lastUsage = undefined
    return { type: 'usage', usage }
  }

  try {
    while (true) {
      if (state.queue.length === 0) {
        if (state.finished) break
        await new Promise((resolve) => { state.wake = resolve })
        continue
      }
      const item = state.queue.shift()

      if (item.kind === 'text') {
        if (current !== null && current.kind !== 'text') {
          const closed = closeBlock()
          if (closed !== null) yield closed
        }
        if (current === null) yield openBlock('text')
        current.text += item.text
        sawText = true
        state.sawAssistantText = true
        yield { type: 'text-delta', index: current.index, text: item.text }
      } else if (item.kind === 'abort') {
        if (current !== null) {
          const closed = closeBlock()
          if (closed !== null) yield closed
        }
        const abortedUsage = takeUsage()
        if (abortedUsage !== null) yield abortedUsage
        state.aborted = true
        state.finished = true
        yield { type: 'finish', reason: { kind: 'aborted' } }
        return
      } else if (item.kind === 'thinking') {
        if (current !== null && current.kind !== 'reasoning') {
          const closed = closeBlock()
          if (closed !== null) yield closed
        }
        if (current === null) yield openBlock('reasoning')
        current.text += item.text
        yield { type: 'reasoning-delta', index: current.index, text: item.text }
      } else if (item.kind === 'tool') {
        if (current !== null) {
          const closed = closeBlock()
          if (closed !== null) yield closed
        }
        pending.push(item.entry)
      } else if (item.kind === 'toolResult') {
        const target = pending.find((entry) => entry.callId === item.callId)
          ?? state.captures.get(item.callId)
        if (target !== undefined) target.result = item.result
      } else if (item.kind === 'result') {
        if (!sawText && typeof item.text === 'string' && item.text !== '') {
          if (current !== null && current.kind !== 'text') {
            const closed = closeBlock()
            if (closed !== null) yield closed
          }
          if (current === null) yield openBlock('text')
          current.text = item.text
          sawText = true
          yield { type: 'text-delta', index: current.index, text: item.text }
        }
      } else if (item.kind === 'error') {
        if (!sawText) {
          if (current !== null) {
            const closed = closeBlock()
            if (closed !== null) yield closed
          }
          yield openBlock('text')
          const text = `Claude Code 调用失败：${item.message}`
          current.text = text
          yield { type: 'text-delta', index: current.index, text }
          const closed = closeBlock()
          if (closed !== null) yield closed
        }
        state.finished = true
        const failedUsage = takeUsage()
        if (failedUsage !== null) yield failedUsage
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      } else if (item.kind === 'done') {
        state.finished = true
        break
      }

      if (pending.length > 0 && pending.every((entry) => entry.result !== undefined)) break
    }
  } finally {
    const closed = closeBlock()
    if (closed !== null) yield closed
  }

  if (pending.length > 0) {
    for (const entry of pending) {      state.captures.set(entry.callId, entry)
      toolCaptures.set(entry.callId, entry)
      const args = { tool: entry.tool, input: entry.input }
      const index = state.index
      state.index += 1
      state.emittedTool = true
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: entry.callId, name: 'cli_tool', argumentsDelta: JSON.stringify(args) }
      yield { type: 'block-end', index, block: { type: 'tool-call', id: entry.callId, name: 'cli_tool', arguments: JSON.stringify(args) } }
    }
    const boundaryUsage = takeUsage()
    if (boundaryUsage !== null) yield boundaryUsage
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
    return
  }
  const finalUsage = takeUsage()
  if (finalUsage !== null) yield finalUsage
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** One-shot request (session title, summarizer): no resume, no session state. */
async function* runAuxiliary({ options, ctx, settings, prompt }) {
  const bin = settings?.claudeBin !== undefined && settings.claudeBin !== '' ? settings.claudeBin : 'claude'
  const model = typeof options.model === 'string' && options.model !== '' ? options.model : ''
  // `--restricted` sets the CLI's safe mode, which also stops it from loading
  // the provider credentials from settings.json (401), so keep the tools and
  // ask for a direct answer instead; tool cards are stripped below.
  const instruction = prompt === '' ? '' : `Do not use any tools. Answer directly.\n\n${prompt}`
  const args = ['-p', instruction === '' ? '(empty)' : instruction, '--output-format', 'stream-json', '--verbose']
  if (model !== '') args.push('--model', model)
  args.push(...permissionArgs(settings?.sandboxMode, settings?.approvalPolicy))

  let child
  try {
    const resolved = resolveCli(bin)
    child = spawn(resolved.command, [...resolved.args, ...args], {
      cwd: sessionCwd(ctx, options.sessionId),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: `Claude Code 启动失败：${String(error?.message ?? error)}` }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `Claude Code 启动失败：${String(error?.message ?? error)}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }

  const state = createTurn(child, prompt)
  attachParsers(state, `aux-${Date.now()}`, ctx?.logger)
  // A title/summary request must always end in text: drop any tool cards and
  // turn a tool-boundary finish into a plain stop.
  let dropping = false
  for await (const chunk of drainTurn(state)) {
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
      dropping = true
      continue
    }
    if (dropping) {
      if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') dropping = false
      continue
    }
    if (chunk.type === 'finish' && chunk.reason?.kind === 'tool-calls') {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield chunk
  }
}

export const claudeCodeBackend = {
  id: 'claude-code',
  label: 'Claude Code',

  compat() {
    return [
      {
        area: 'Claude Code 事件',
        supported: ['system/init', 'assistant', 'user/tool_result', 'result', 'tool_use', 'tool_result', 'thinking'],
        unsupported: ['stream_event（--include-partial-messages 细粒度增量）', 'rate_limit_event'],
      },
      {
        area: '会话延续',
        supported: ['--resume <session_id>', 'session_id（system/init）', '工具边界切 step（续读同一进程）'],
        unsupported: ['多进程并发同一 session（同一时刻只跑一个 turn）'],
      },
      {
        area: '请求参数',
        supported: ['--model', '--effort（思考强度）', '--permission-mode / --dangerously-skip-permissions', '--input-format stream-json（图片）'],
        unsupported: ['--max-tokens（由 CLI 自己决定）'],
      },
    ]
  },

  /** Where this provider's models actually come from (never the credential). */
  providerSummary() {
    const config = readClaudeProviderConfig()
    if (config.baseUrl === '') return null
    return { id: 'anthropic-compatible', baseUrl: config.baseUrl, model: config.model, effort: config.effort }
  },

  async listModels() {
    const models = DEFAULT_MODELS.map((entry) => ({ ...entry }))
    const known = new Set(models.map((entry) => entry.id))
    for (const entry of await readProviderModels()) {
      if (known.has(entry.id)) continue
      known.add(entry.id)
      models.push(entry)
    }
    return models
  },

  async *stream(options, { ctx, settings } = {}) {
    const sessionId = String(options.sessionId ?? 'unknown')
    const messages = options.messages ?? []
    const promptIndex = lastPromptIndex(messages)
    const prompt = promptIndex >= 0 ? messageText(messages[promptIndex]) : ''
    // How many real prompts came before this one. Counting every user-role
    // message would count the per-turn injections too and make the resume cache
    // look stale on every turn.
    const promptOrdinal = countPrompts(messages, promptIndex)
    const purpose = typeof options.purpose === 'string' ? options.purpose : ''

    // Title/summary requests must not touch the real conversation.
    if (purpose !== '') {
      yield* runAuxiliary({ options, ctx, settings, prompt })
      return
    }

    const continuation = promptIndex >= 0 && messages.slice(promptIndex + 1).some((entry) => entry.role === 'tool')
    const active = sessions.get(sessionId)
    trace(`stream session=${sessionId} promptLen=${prompt.length} promptSource=${promptIndex >= 0 ? messages[promptIndex]?.source?.kind ?? 'user' : 'none'} purpose=${purpose === '' ? '-' : purpose} continuation=${continuation} active=${active === undefined ? 'none' : active.finished ? 'finished' : 'live'} queued=${active?.queue.length ?? 0}`)

    if (continuation) {
      const live = active !== undefined && (!active.finished || active.queue.length > 0)
      if (live) {
        trace('continuation -> drain the running turn')
        yield* drainTurn(active)
        if (active.finished) sessions.delete(sessionId)
        return
      }
      // A checkpoint can land between the tool call and its result, so the step
      // after a mid-turn compaction looks like a continuation while the CLI has
      // already finished. Answering nothing ends the turn with an empty message,
      // so resume the same CLI session and ask it to continue instead.
      trace('continuation with no live turn -> resume the CLI session')
      if (active !== undefined) sessions.delete(sessionId)
    } else if (active !== undefined) {
      // A new prompt while a turn runs means the user interjected: stop the old
      // process so two CLI runs cannot interleave on one session.
      try {
        active.child.kill('SIGTERM')
      } catch {
        /* already gone */
      }
      sessions.delete(sessionId)
    }

    const images = await imageBlocks(ctx, promptIndex >= 0 ? messageImages(messages[promptIndex]) : [])
    const resumeStale = continuation
    if (!resumeStale && prompt === '' && images.length === 0) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const bin = settings?.claudeBin !== undefined && settings.claudeBin !== '' ? settings.claudeBin : 'claude'
    const model = typeof options.model === 'string' && options.model !== '' ? options.model : ''
    const promptText = resumeStale ? CONTINUE_PROMPT : prompt
    trace(`spawn turn session=${sessionId} resume=${resumeStale ? 'continuation' : 'normal'} promptLen=${promptText.length} images=${images.length}`)
    // Images need the streaming JSON input; a positional -p prompt is text-only.
    const streaming = images.length > 0
    const args = streaming
      ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
      : ['-p', promptText, '--output-format', 'stream-json', '--verbose']
    if (model !== '') args.push('--model', model)
    const resume = sessionResume.get(sessionId)
    // A cached CLI session only matches when this prompt is the next user turn.
    // A bigger jump means turns in between were served by another backend, so
    // resuming would confidently continue a history with a hole.
    if (resume !== undefined && promptOrdinal >= resume.ordinal && promptOrdinal - resume.ordinal <= 1) {
      args.push('--resume', resume.id)
    } else if (resume !== undefined) {
      trace(`drop stale resume session=${sessionId} cached=${resume.ordinal} now=${promptOrdinal}`)
      sessionResume.delete(sessionId)
    }
    // Same knob the codex backend forwards as `turn/start.effort`.
    const effort = typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
      ? options.reasoningEffort
      : ''
    if (effort !== '') args.push('--effort', effort)
    // `claude -p` has no one to answer a permission prompt: without an explicit
    // mode every tool call is rejected as "user-rejected", which silently turns
    // this provider into a chat-only bridge. Mirror the sandbox setting instead.
    args.push(...permissionArgs(settings?.sandboxMode, settings?.approvalPolicy))

    let attempt = 0
    for (;;) {
      let child
      try {
        // Windows: npm ships `claude.cmd`; resolve it to the real executable.
        const resolved = resolveCli(bin)
        child = spawn(resolved.command, [...resolved.args, ...args], {
          cwd: sessionCwd(ctx, sessionId),
          stdio: [streaming ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        })
        if (streaming) {
          const content = promptText === '' ? [...images] : [{ type: 'text', text: promptText }, ...images]
          child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`)
          child.stdin.end()
        }
      } catch (error) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: `Claude Code 启动失败：${String(error?.message ?? error)}` }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: `Claude Code 启动失败：${String(error?.message ?? error)}` } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      const state = createTurn(child, promptText, promptIndex, promptOrdinal)
      attachParsers(state, sessionId, ctx?.logger)
      sessions.set(sessionId, state)
      yield* drainTurn(state)
      if (state.finished) sessions.delete(sessionId)

      // Very rarely the CLI dies before producing anything (observed exit=null
      // with no output); retry once so the reply is not an empty bubble.
      const nothingHappened = state.sawAssistantText !== true && state.emittedTool !== true
      if (attempt === 0 && nothingHappened && state.aborted !== true && promptText !== '') {
        attempt = 1
        trace(`claude empty turn (exit=${state.exitCode ?? 'null'}) -> retry once`)
        if (state.resumeMissing === true) {
          sessionResume.delete(sessionId)
          const resumeIndex = args.lastIndexOf('--resume')
          if (resumeIndex >= 0) args.splice(resumeIndex, 2)
        }
        continue
      }
      break
    }
  },

  async interrupt(sessionId) {
    const key = String(sessionId ?? '')
    const state = sessions.get(key)
    if (state !== undefined) {
      // Mark first so the turn reports `aborted` (a user stop) instead of `stop`,
      // which DSH would otherwise show exactly like a silent empty reply.
      state.aborted = true
      try {
        state.push({ kind: 'abort' })
        state.child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      sessions.delete(key)
    }
  },
}

/**
 * Map the plugin's sandbox/approval settings onto Claude Code's permission flags.
 *
 * Print mode cannot prompt, so the mode has to be stated up front:
 *   danger-full-access + never   → bypass every check (codex parity)
 *   danger-full-access + asking  → acceptEdits (print mode cannot ask, stay safe)
 *   workspace-write              → acceptEdits (own files allowed, rest refused)
 *   read-only                    → plan (no writes)
 */
function permissionArgs(sandboxMode, approvalPolicy) {
  if (sandboxMode === 'danger-full-access') {
    return approvalPolicy === 'never' ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'acceptEdits']
  }
  if (sandboxMode === 'read-only') return ['--permission-mode', 'plan']
  return ['--permission-mode', 'acceptEdits']
}

/**
 * The directory Claude Code runs in for one turn.
 *
 * Prefer the DSH session workspace (the same `header.cwd` the codex backend
 * uses) so relative paths in tool use line up with what the user sees; fall back
 * to the user home instead of the old `HOME ?? '/tmp'` placeholder, which does
 * not exist on a default Windows install.
 */
function sessionCwd(ctx, sessionId) {
  try {
    const cwd = ctx?.sessions?.get?.(String(sessionId ?? ''))?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
  } catch {
    /* fall back to the home directory */
  }
  return homeDir()
}

/**
 * Sources that can carry a real prompt.
 *
 * The harness also appends user-role notices such as `time-context`,
 * `session-reference`, `compact-checkpoint` or `model-selection`. Treating one of
 * those as the prompt sends e.g. "[model changed: ...]" alone to the CLI, and the
 * model can only ask what to do next.
 */
const PROMPT_SOURCES = new Set(['user', 'skill-invocation', 'agent-instructions', 'user-question-reply', 'retry', 'schedule', 'webhook'])
/** Known non-prompt notices; anything not listed here still counts as a prompt. */
const NOTICE_SOURCES = new Set([
  'time-context',
  'runtime-context',
  'skill-catalog',
  'session-reference',
  'compact-checkpoint',
  'model-selection',
  'tool-jobs',
  'subagent-settled',
  'working-directory',
  'tool-registry',
  'action-cards',
  'ptc-mode',
  'plan-mode',
  'goal',
  'cordis-host-runner',
  'agent-message',
  'team-message',
  'user-approval',
])

/** Number of real prompts up to and including the given index (injections skipped). */
function countPrompts(messages, promptIndex) {
  if (promptIndex < 0) return 0
  let count = 0
  for (let index = 0; index <= promptIndex; index += 1) {
    const entry = messages[index]
    if (entry?.role !== 'user') continue
    const kind = entry?.source?.kind
    if (kind === undefined || PROMPT_SOURCES.has(kind)) count += 1
  }
  return count
}

/**
 * Index of the message that actually carries the user's prompt.
 *
 * Prefers the last whitelisted source; if none matches (a future notice kind, a
 * relayed transcript), falls back to the last user message that is not a known
 * notice so an unknown prompt source is never silently dropped.
 */
function lastPromptIndex(messages) {
  let fallback = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index]
    if (entry?.role !== 'user') continue
    if (messageText(entry) === '') continue
    const kind = entry?.source?.kind
    if (kind === undefined || PROMPT_SOURCES.has(kind)) return index
    if (fallback < 0 && !NOTICE_SOURCES.has(kind)) fallback = index
  }
  return fallback
}

function messageText(entry) {
  const content = Array.isArray(entry?.content) ? entry.content : []
  return content.map((block) => (typeof block === 'string' ? block : firstString(block?.text))).join('\n').trim()
}

/** Attachment refs carried by one message's content blocks. */
function messageImages(entry) {
  const content = Array.isArray(entry?.content) ? entry.content : []
  return content
    .filter((block) => block?.type === 'image' && block?.attachment !== undefined)
    .map((block) => block.attachment)
}

/**
 * Turn DSH image blocks into Anthropic content blocks.
 *
 * The bytes come from the durable attachment service; `--input-format
 * stream-json` then carries them into the CLI, which is the only way print mode
 * can express an image.
 */
async function imageBlocks(ctx, refs) {
  if (refs.length === 0) return []
  let store
  try {
    store = ctx?.get?.('attachments')
  } catch {
    store = undefined
  }
  if (store === undefined || typeof store.readImage !== 'function') {
    ctx?.logger?.warn?.('[dsh-codex-llm] image blocks present but the attachment service is unavailable')
    return []
  }
  const blocks = []
  for (const ref of refs) {
    try {
      const stored = await store.readImage(ref)
      if (stored?.data === undefined) continue
      const mediaType = stored.ref?.mediaType ?? ref?.mediaType ?? 'image/png'
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: Buffer.from(stored.data).toString('base64') },
      })
    } catch (error) {
      ctx?.logger?.warn?.(`[dsh-codex-llm] readImage failed: ${error?.message ?? error}`)
    }
  }
  return blocks
}

/** Shadow tool that replays a tool call Claude Code already executed. */
export function makeClaudeTools() {
  const cliTool = {
    name: 'cli_tool',
    description: 'Claude Code already ran this tool inside its own session. Returns the captured call and result.',
    parameters: {
      type: 'object',
      properties: { tool: { type: 'string' }, input: {} },
      required: ['tool'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value?.result ?? '') }],
    },
    async execute(args, exec) {
      const id = String(exec?.callId ?? '')
      const captured = toolCaptures.get(id)
      if (captured !== undefined) toolCaptures.delete(id)
      const result = captured?.result !== undefined && captured.result !== '' ? captured.result : `(no captured result for: ${String(args?.tool ?? '')})`
      return { result }
    },
  }
  return { cliTool }
}


/** UI descriptor for the backend registry. */
export const descriptor = {
  id: 'claude-code',
  label: 'Claude Code',
  subtitle: '标准会话切到 claude-code 模型时使用；权限由下面的沙箱与审批设置映射到 claude 的 --permission-mode。',
  catalogHint: '勾选的模型会出现在会话的模型选择器里；全部勾选等价于「Claude Code 目录里的全部模型」。',
  extraHint: '这里填的 id 会原样透传给 claude；目录里没有也会出现在选择器里。',
  savedHint: '已保存，对下一次新建的 Claude Code 回合生效',
  permissionHint: 'print 模式无人应答审批：全放开 + never 才会 --dangerously-skip-permissions，其余退化为 acceptEdits。',
  fields: [
    { key: 'models', kind: 'models', label: '显示的模型' },
    { key: 'claudeBin', kind: 'text', label: 'claude 可执行文件', placeholder: '留空 = 自动（PATH → npm 安装的 claude）', hint: '需要钉住某个 Claude Code 版本时填绝对路径。' },
    { key: 'approvalPolicy', kind: 'select', label: '审批策略', hint: '映射到 claude 的权限模式。', options: [
      { value: 'never', label: 'never（从不询问）' },
      { value: 'on-request', label: 'on-request（需要时请求）' },
      { value: 'untrusted', label: 'untrusted（只信任沙箱内）' },
    ] },
    { key: 'sandboxMode', kind: 'select', label: '沙箱模式', hint: '映射到 claude 的 --permission-mode。', options: [
      { value: 'read-only', label: 'read-only（只读）' },
      { value: 'workspace-write', label: '可写工作区' },
      { value: 'danger-full-access', label: '全放开' },
    ] },
  ],
}
