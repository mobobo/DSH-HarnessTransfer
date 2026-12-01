/**
 * Claude Code backend: drives the local `claude` CLI in print/stream-json mode.
 *
 * Field-level compatibility mirrors the Codex backend: the CLI's NDJSON events
 * are normalized through firstString/stringifyResult so small schema shifts
 * between Claude Code releases degrade gracefully instead of throwing.
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { firstString, stringifyResult } from '../framework.mjs'
import { homeDir, resolveCli } from '../platform.mjs'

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

export const claudeCodeBackend = {
  id: 'claude-code',
  label: 'Claude Code',

  compat() {
    return [
      {
        area: 'Claude Code 事件',
        supported: ['system/init', 'assistant', 'user/tool_result', 'result', 'tool_use', 'tool_result'],
        unsupported: ['stream_event（--include-partial-messages 细粒度增量）', 'rate_limit_event'],
      },
      {
        area: '会话延续',
        supported: ['--resume <session_id>', 'session_id（system/init）'],
        unsupported: ['多进程并发同一 session（同一时刻只跑一个 turn）'],
      },
      {
        area: '请求参数',
        supported: ['--model', '--effort（思考强度）', '--permission-mode / --dangerously-skip-permissions'],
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
    const messages = options.messages ?? []
    const promptIndex = lastPromptIndex(messages)
    const prompt = promptIndex >= 0 ? messageText(messages[promptIndex]) : ''
    const images = await imageBlocks(ctx, promptIndex >= 0 ? messageImages(messages[promptIndex]) : [])
    if (prompt === '' && images.length === 0) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const bin = settings?.claudeBin !== undefined && settings.claudeBin !== '' ? settings.claudeBin : 'claude'
    const model = typeof options.model === 'string' && options.model !== '' ? options.model : ''
    // Images need the streaming JSON input; a positional -p prompt is text-only.
    const streaming = images.length > 0
    const args = streaming
      ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
      : ['-p', prompt, '--output-format', 'stream-json', '--verbose']
    if (model !== '') args.push('--model', model)
    const resume = sessionResume.get(String(options.sessionId ?? ''))
    if (resume !== undefined) args.push('--resume', resume)
    // Same knob the codex backend forwards as `turn/start.effort`.
    const effort = typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
      ? options.reasoningEffort
      : ''
    if (effort !== '') args.push('--effort', effort)
    // `claude -p` has no one to answer a permission prompt: without an explicit
    // mode every tool call is rejected as "user-rejected", which silently turns
    // this provider into a chat-only bridge. Mirror the sandbox setting instead.
    args.push(...permissionArgs(settings?.sandboxMode, settings?.approvalPolicy))

    let child
    try {
      // Windows: npm ships `claude.cmd`; resolve it to the real executable.
      const resolved = resolveCli(bin)
      child = spawn(resolved.command, [...resolved.args, ...args], {
        cwd: sessionCwd(ctx, options.sessionId),
        stdio: [streaming ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      if (streaming) {
        const content = prompt === '' ? [...images] : [{ type: 'text', text: prompt }, ...images]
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

    const queue = []
    let wake = null
    const push = (item) => {
      queue.push(item)
      if (wake !== null) { const resolve = wake; wake = null; resolve() }
    }
    let stderr = ''
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        const type = firstString(event?.type)
        if (type === 'system') {
          const sessionId = firstString(event?.session_id, event?.sessionId)
          if (sessionId !== '') sessionResume.set(String(options.sessionId ?? ''), sessionId)
        } else if (type === 'assistant') {
          const content = Array.isArray(event?.message?.content) ? event.message.content : []
          for (const block of content) {
            const blockType = firstString(block?.type)
            if (blockType === 'text') {
              const text = firstString(block.text)
              if (text !== '') push({ kind: 'text', text })
            } else if (blockType === 'tool_use') {
              push({
                kind: 'tool',
                entry: {
                  callId: `cli-tool-${firstString(block.id) || Math.random().toString(36).slice(2)}`,
                  tool: firstString(block.name, 'tool'),
                  input: block.input ?? {},
                  result: '',
                },
              })
            }
          }
        } else if (type === 'user') {
          const content = Array.isArray(event?.message?.content) ? event.message.content : []
          for (const block of content) {
            if (firstString(block?.type) !== 'tool_result') continue
            const callId = `cli-tool-${firstString(block.tool_use_id)}`
            const result = stringifyResult(block.content ?? block.result ?? '')
            push({ kind: 'toolResult', callId, result })
          }
        } else if (type === 'result') {
          const text = firstString(event?.result, event?.message)
          if (text !== '') push({ kind: 'final', text })
          push({ kind: 'done' })
        }
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => push({ kind: 'done', error: String(error?.message ?? error) }))
    child.on('close', () => push({ kind: 'done' }))

    const onAbort = () => { try { child.kill('SIGTERM') } catch { /* ignore */ } }
    options.signal?.addEventListener?.('abort', onAbort, { once: true })
    activeChildren.set(String(options.sessionId ?? ''), child)

    let index = 0
    let text = ''
    let inText = false
    let sawText = false
    const pending = []
    const captures = new Map()
    try {
      while (true) {
        if (queue.length === 0) {
          await new Promise((resolve) => { wake = resolve })
          continue
        }
        const item = queue.shift()
        if (item.kind === 'text') {
          if (pending.length > 0) break
          if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
          text += item.text
          sawText = true
          yield { type: 'text-delta', index, text: item.text }
        } else if (item.kind === 'tool') {
          pending.push(item.entry)
        } else if (item.kind === 'toolResult') {
          const entry = pending.find((candidate) => candidate.callId === item.callId)
          if (entry !== undefined) entry.result = item.result
        } else if (item.kind === 'final') {
          if (!sawText && item.text !== '') {
            if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
            text = item.text
            sawText = true
            yield { type: 'text-delta', index, text: item.text }
          }
        } else if (item.kind === 'done') {
          if (item.error !== undefined && !sawText) {
            yield { type: 'block-start', index, blockType: 'text' }
            yield { type: 'text-delta', index, text: `Claude Code 调用失败：${item.error}` }
            yield { type: 'block-end', index, block: { type: 'text', text: `Claude Code 调用失败：${item.error}` } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (pending.length > 0) break
          if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (pending.length > 0 && queue.every((candidate) => candidate.kind === 'tool' || candidate.kind === 'toolResult')) {
          break
        }
      }
      // tool boundary: emit this batch, keep reading on the continuation call
      if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
      index += inText ? 1 : 0
      for (const entry of pending) {
        captures.set(entry.callId, entry)
        toolCaptures.set(entry.callId, entry)
        const args = { tool: entry.tool, input: entry.input }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: entry.callId, name: 'cli_tool', argumentsDelta: JSON.stringify(args) }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: entry.callId, name: 'cli_tool', arguments: JSON.stringify(args) } }
        index += 1
      }
      // Keep the child process alive; the next stream call resumes reading.
      pendingForSession.set(String(options.sessionId ?? ''), { queue, wake, child, captures, push })
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } finally {
      options.signal?.removeEventListener?.('abort', onAbort)
    }
  },

  async interrupt(sessionId) {
    const child = activeChildren.get(String(sessionId ?? ''))
    if (child !== undefined) {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      activeChildren.delete(String(sessionId ?? ''))
    }
  },
}

const sessionResume = new Map()
const activeChildren = new Map()
const pendingForSession = new Map()
/** callId -> captured tool call, consumed by the cli_tool shadow tool. */
export const toolCaptures = new Map()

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

/** Index of the last real user message (harness injections do not count). */
function lastPromptIndex(messages) {
  const injected = new Set(['time-context', 'runtime-context', 'skill-catalog', 'session-reference'])
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index]
    if (entry?.role !== 'user') continue
    if (injected.has(entry?.source?.kind)) continue
    if (messageText(entry) !== '') return index
  }
  return -1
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
