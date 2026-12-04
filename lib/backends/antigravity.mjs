/**
 * Antigravity backend: drives Google's `agy` CLI in headless (print) mode.
 *
 * Headless runs are one-shot: each DSH step spawns `agy -p <prompt>
 * --output-format stream-json`, parses the NDJSON event stream, and resumes a
 * conversation with `--conversation <id>` on the next step. Tool steps carry
 * `tool_info{name, parameters, output}` and are replayed through the shared
 * `cli_tool` card.
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { firstString, stringifyResult } from '../framework.mjs'
import { toolCaptures } from './claude-code.mjs'

/** Cached `agy models` catalog so listModels and stream agree on suffixes. */
const catalogCache = { at: 0, byId: new Map(), byBase: new Map(), entries: [] }
const CACHE_FILE = join(homedir(), '.dsh', 'storages', 'antigravity-models.json')

/** Load a previously persisted catalog so the model directory is instant on boot. */
function loadDiskCatalog() {
  try {
    const parsed = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      catalogCache.at = typeof parsed.at === 'number' ? parsed.at : 0
      catalogCache.entries = parsed.entries
      catalogCache.byId = new Map((parsed.raw ?? []).map((item) => [item.id, item]))
      catalogCache.byBase = new Map()
      for (const item of parsed.raw ?? []) {
        const match = EFFORT_SUFFIX.exec(item.id)
        if (match === null) {
          catalogCache.byBase.set(item.id, { base: item.id, plain: true })
          continue
        }
        const base = match.groups.base
        let group = catalogCache.byBase.get(base)
        if (group === undefined) {
          group = { base, plain: false, efforts: [], names: new Map() }
          catalogCache.byBase.set(base, group)
        }
        group.efforts.push(match.groups.effort)
      }
    }
  } catch {
    /* no cache yet */
  }
}

function saveDiskCatalog(raw) {
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true })
    writeFileSync(CACHE_FILE, JSON.stringify({ at: Date.now(), raw, entries: catalogCache.entries }), { mode: 0o600 })
  } catch {
    /* cache is best-effort */
  }
}
loadDiskCatalog()
const EFFORT_SUFFIX = /^(?<base>.+)-(?<effort>low|medium|high|xhigh|max)$/

/** callId -> captured tool call for the shared cli_tool shadow tool. */
const toolCallCounter = { value: 0 }
const sessionConversation = new Map()
const activeChildren = new Map()

/** Resolve the `agy` executable: explicit setting, then PATH. */
function resolveBinary(settings) {
  return typeof settings?.antigravityBin === 'string' && settings.antigravityBin !== '' ? settings.antigravityBin : 'agy'
}

/** Environment for agy: host env + optional Gemini API route + optional proxy. */
function resolveEnv(settings) {
  const env = { ...process.env }
  const proxy = typeof settings?.antigravityProxy === 'string' ? settings.antigravityProxy : ''
  if (proxy !== '') {
    env.HTTPS_PROXY = proxy
    env.HTTP_PROXY = proxy
    env.ALL_PROXY = proxy
  }
  const geminiKey = typeof settings?.antigravityGeminiKey === 'string' ? settings.antigravityGeminiKey : ''
  const geminiBase = typeof settings?.antigravityGeminiBaseUrl === 'string' ? settings.antigravityGeminiBaseUrl : ''
  if (geminiKey !== '') env.GEMINI_API_KEY = geminiKey
  if (geminiBase !== '') env.GOOGLE_GEMINI_BASE_URL = geminiBase
  return env
}

/** Fetch and cache the raw `agy models` catalog (best effort). */
function readCatalog(bin, env) {
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    const done = (models) => {
      if (settled) return
      settled = true
      resolve(models)
    }
    let child
    try {
      child = spawn(bin, ['models'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      done([])
      return
    }
    child.on('error', () => done([]))
    child.stdout.on('data', (chunk) => { output += chunk.toString('utf8') })
    child.on('close', () => {
      const models = output
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .map((line) => {
          const [slug, ...rest] = line.split(/\s{2,}|\t/)
          const name = rest.join(' ').trim()
          return { id: slug, name: name !== '' ? name : slug }
        })
        .filter((entry) => typeof entry.id === 'string' && entry.id !== '')
      done(models)
    })
    setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      done([])
    }, 15_000).unref?.()
  })
}

/** Sources that carry the user's own words. */
const PROMPT_SOURCES = new Set(['user', 'user-question-reply'])
/** Synthetic user-role notices that must never be used as the prompt. */
const NOTICE_SOURCES = new Set([
  'time-context', 'runtime-context', 'skill-catalog', 'session-reference', 'agent-instructions',
  'compact-checkpoint', 'model-selection', 'tool-jobs', 'subagent-settled', 'working-directory',
  'tool-registry', 'action-cards', 'ptc-mode', 'plan-mode', 'goal', 'cordis-host-runner',
  'team-message', 'user-approval',
])

function messageText(entry) {
  const content = Array.isArray(entry?.content) ? entry.content : []
  return content.map((block) => (typeof block === 'string' ? block : firstString(block?.text))).join('\n').trim()
}

/**
 * Read the user's actual prompt from DSH messages.
 *
 * Prefers the last `source.kind === 'user'` message: notices like AGENTS.md
 * (`agent-instructions`), runtime context or recalled session memory are also
 * user-role messages, and treating one of them as the prompt makes the model
 * answer "I have no task instructions". Unknown kinds still count as a prompt
 * so a future relay kind is not silently dropped.
 */
function lastPrompt(messages) {
  let fallback = ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index]
    if (entry?.role !== 'user') continue
    const text = messageText(entry)
    if (text === '') continue
    const kind = entry?.source?.kind
    if (kind === undefined || PROMPT_SOURCES.has(kind)) return text
    if (fallback === '' && !NOTICE_SOURCES.has(kind)) fallback = text
  }
  return fallback
}

/**
 * Group raw agy models into one entry per base model with a reasoning ladder.
 * `agy models` reports `gemini-4-neon-low|medium|high|xhigh`; DSH should show
 * one `gemini-4-neon` entry whose effort selector maps back to those ids.
 */
function groupCatalog(raw) {
  const byId = new Map()
  const byBase = new Map()
  const entries = []
  for (const item of raw) {
    byId.set(item.id, item)
    const match = EFFORT_SUFFIX.exec(item.id)
    if (match === null) {
      entries.push({ id: item.id, name: item.name })
      byBase.set(item.id, { base: item.id, plain: true })
      continue
    }
    const base = match.groups.base
    const effort = match.groups.effort
    let group = byBase.get(base)
    if (group === undefined) {
      group = { base, plain: false, efforts: [], names: new Map() }
      byBase.set(base, group)
    }
    group.efforts.push(effort)
    const display = item.name.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim()
    group.names.set(effort, display !== '' ? display : item.name)
  }
  for (const group of byBase.values()) {
    if (group.plain === true) continue
    const order = ['low', 'medium', 'high', 'xhigh', 'max']
    const efforts = order.filter((effort) => group.efforts.includes(effort))
    if (efforts.length === 0) continue
    entries.push({
      id: group.base,
      name: group.names.values().next().value ?? group.base,
      reasoning: {
        efforts: efforts.map((effort) => ({ id: effort, name: effort })),
        defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0],
      },
    })
  }
  return { byId, byBase, entries }
}

function refreshNow(bin, env) {
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    let child
    const finish = () => {
      if (settled) return
      settled = true
      const rawModels = output
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .map((line) => {
          const [slug, ...rest] = line.split(/\s{2,}|\t/)
          const name = rest.join(' ').trim()
          return { id: slug, name: name !== '' ? name : slug }
        })
        .filter((entry) => typeof entry.id === 'string' && entry.id !== '')
      const grouped = groupCatalog(rawModels)
      catalogCache.at = Date.now()
      catalogCache.byId = grouped.byId
      catalogCache.byBase = grouped.byBase
      catalogCache.entries = grouped.entries
      if (rawModels.length > 0) saveDiskCatalog(rawModels)
      resolve(catalogCache)
    }
    try {
      child = spawn(bin, ['models'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      finish(); return
    }
    child.on('error', () => finish())
    child.stdout.on('data', (chunk) => { output += chunk.toString('utf8') })
    child.on('close', () => finish())
    setTimeout(() => { try { child.kill('SIGTERM') } catch { /* ignore */ } ; finish() }, 4_000).unref?.()
  })
}

/**
 * Model catalog for DSH's directory build: answer from the in-memory/disk cache
 * immediately and refresh in the background, so a slow `agy models` never
 * delays (and gets dropped by) the model directory. Blocks only on a cold start.
 */
function refreshCatalog(bin, env) {
  if (catalogCache.entries.length > 0) {
    refreshNow(bin, env).catch(() => {})
    return Promise.resolve(catalogCache)
  }
  return refreshNow(bin, env)
}

export function createAntigravityBackend({ ctx } = {}) {
  /** Warm the catalog in the background so the first model-directory build is instant. */
  const warm = (settings) => {
    setTimeout(() => { refreshCatalog(resolveBinary(settings ?? {}), resolveEnv(settings ?? {})).catch(() => {}) }, 0).unref?.()
  }

  return {
  warm,
  id: 'antigravity',
  label: 'Antigravity',

  compat() {
    return [
      {
        area: 'Antigravity 事件',
        supported: ['init', 'step_update/agent_response', 'step_update/tool', 'result'],
        unsupported: ['step_update/subagent_info 详情', 'step_update/checkpoint'],
      },
      {
        area: '会话延续',
        supported: ['--conversation <id>（来自 init.conversation_id）', '每步一个新进程'],
        unsupported: ['--input-format stream-json 常驻单进程（暂未使用）'],
      },
    ]
  },

  async listModels({ settings }) {
    const catalog = await refreshCatalog(resolveBinary(settings), resolveEnv(settings))
    return catalog.entries
  },

  async *stream(options, { settings }) {
    const prompt = lastPrompt(options.messages ?? [])
    if (prompt === '') {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const sessionId = String(options.sessionId ?? '')
    const bin = resolveBinary(settings)
    const args = ['-p', prompt, '--output-format', 'stream-json']
    // approvalPolicy "never" runs unattended; otherwise agy keeps its own review policy.
    if (settings?.approvalPolicy === 'never') args.push('--dangerously-skip-permissions')
    // sandboxMode: anything other than full access runs agy's terminal sandbox.
    if (settings?.sandboxMode !== 'danger-full-access' && settings?.sandboxMode !== undefined && settings?.sandboxMode !== '') {
      args.push('--sandbox')
    }
    const baseModel = typeof options.model === 'string' && options.model !== '' ? options.model : ''
    let model = baseModel
    if (baseModel !== '' && catalogCache.byBase.has(baseModel) && catalogCache.byBase.get(baseModel).plain !== true) {
      const group = catalogCache.byBase.get(baseModel)
      const effort = typeof options.reasoningEffort === 'string' ? options.reasoningEffort : ''
      const chosen = group.efforts.includes(effort) ? effort : (group.efforts.includes('medium') ? 'medium' : group.efforts[0])
      model = `${baseModel}-${chosen}`
    }
    if (model !== '') args.push('--model', model)
    const effort = typeof options.reasoningEffort === 'string' && options.reasoningEffort !== '' ? options.reasoningEffort : ''
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) args.push('--effort', effort)
    const addDirs = (typeof settings?.antigravityAddDirs === 'string' ? settings.antigravityAddDirs : '')
      .split(/[;,\n]/)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '')
    for (const dir of addDirs) args.push('--add-dir', dir)
    const conversation = sessionConversation.get(sessionId)
    if (conversation !== undefined) args.push('--conversation', conversation)

    let child
    try {
      let cwd = ''
      try {
        const headerCwd = ctx?.sessions?.get?.(sessionId)?.header?.cwd
        if (typeof headerCwd === 'string') cwd = headerCwd
      } catch {
        /* session lookup is best-effort */
      }
      child = spawn(bin, args, { env: resolveEnv(settings), cwd: cwd !== '' ? cwd : undefined, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      yield* failureChunks(`Antigravity CLI 启动失败：${String(error?.message ?? error)}`)
      return
    }
    activeChildren.set(sessionId, child)

    const queue = []
    let wake = null
    const push = (item) => {
      queue.push(item)
      if (wake !== null) { const resolve = wake; wake = null; resolve() }
    }
    let stderr = ''
    let buffer = ''
    let eventCount = 0
    child.on('error', (error) => push({ kind: 'done', error: String(error?.message ?? error) }))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        eventCount += 1
        let event
        try { event = JSON.parse(line) } catch { continue }
        const kind = firstString(event?.event)
        if (kind === 'init') {
          const init = event.init ?? {}
          const conversationId = firstString(init.conversation_id, event.conversation_id)
          if (conversationId !== '') sessionConversation.set(sessionId, conversationId)
        } else if (kind === 'step_update') {
          const step = event.step_update ?? {}
          const stepType = firstString(step.step_type)
          if (stepType === 'agent_response') {
            const delta = firstString(step.text_delta)
            if (delta !== '') push({ kind: 'text', text: delta })
          } else if (stepType === 'tool') {
            const info = step.tool_info ?? {}
            const output = stringifyResult(info.output ?? info.error ?? '')
            toolCallCounter.value += 1
            const callId = `agy-tool-${firstString(info.call_id, String(toolCallCounter.value))}`
            toolCaptures.set(callId, {
              tool: firstString(info.name, step.tool_name, 'tool'),
              input: info.parameters ?? {},
              result: output,
            })
            push({ kind: 'tool', id: callId, tool: firstString(info.name, step.tool_name, 'tool'), input: info.parameters ?? {} })
          }
        } else if (kind === 'result') {
          const result = event.result ?? {}
          const text = firstString(result.response)
          if (text !== '') push({ kind: 'final', text })
          push({ kind: 'done', status: firstString(result.status), error: firstString(result.error) })
        }
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('close', (code) => push({ kind: 'done', code }))

    const onAbort = () => { try { child.kill('SIGTERM') } catch { /* ignore */ } }
    options.signal?.addEventListener?.('abort', onAbort, { once: true })

    const hardTimeout = setTimeout(() => push({ kind: 'done', code: 'timeout', error: 'Antigravity CLI 超时（10 分钟）' }), 600_000)
    hardTimeout.unref?.()
    // If the upstream never answers, fail fast instead of leaving the turn silent.
    let sawAnyEvent = false
    const firstEventTimeout = setTimeout(() => {
      if (sawAnyEvent) return
      push({ kind: 'done', code: 'no-output', error: 'Antigravity CLI 90 秒没有任何输出：上游（Gemini 端点/中转）可能无响应' })
    }, 90_000)
    firstEventTimeout.unref?.()

    let index = 0
    let text = ''
    let inText = false
    let sawText = false
    const tools = []
    try {
      while (true) {
        if (queue.length === 0) {
          await new Promise((resolve) => { wake = resolve })
          continue
        }
        const item = queue.shift()
        if (!sawAnyEvent) { sawAnyEvent = true; clearTimeout(firstEventTimeout) }
        if (item.kind === 'text') {
          if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
          text += item.text
          sawText = true
          yield { type: 'text-delta', index, text: item.text }
        } else if (item.kind === 'tool') {
          tools.push(item)
        } else if (item.kind === 'final') {
          if (!sawText && item.text !== '') {
            if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
            text = item.text
            sawText = true
            yield { type: 'text-delta', index, text: item.text }
          }
        } else if (item.kind === 'done') {
          break
        }
      }
      if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
      index += inText ? 1 : 0
      if (!sawText && text === '' && tools.length === 0) {
        const hint = stderr.trim() !== '' ? stderr.trim().slice(0, 500) : 'Antigravity CLI 没有返回内容'
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text: hint }
        yield { type: 'block-end', index, block: { type: 'text', text: hint } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      for (const entry of tools) {
        const args = { tool: entry.tool, input: entry.input }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: entry.id, name: 'agy_tool', argumentsDelta: JSON.stringify(args) }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: entry.id, name: 'agy_tool', arguments: JSON.stringify(args) } }
        index += 1
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      clearTimeout(hardTimeout)
      clearTimeout(firstEventTimeout)
      options.signal?.removeEventListener?.('abort', onAbort)
      activeChildren.delete(sessionId)
      // agy can linger after emitting its final result; never leave orphans behind.
      if (child.exitCode === null) {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        setTimeout(() => { if (child.exitCode === null) { try { child.kill('SIGKILL') } catch { /* ignore */ } } }, 3_000).unref?.()
      }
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
}

/** Default instance without a Cordis context (no workspace cwd resolution). */
export const antigravityBackend = createAntigravityBackend()

async function* failureChunks(message) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: message }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: message } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}


/** Shadow tool for Antigravity tool steps (separate name: mounts can coexist). */
export function makeAntigravityTools() {
  const agyTool = {
    name: 'agy_tool',
    description: 'Antigravity already ran this tool inside its own session. Returns the captured call and result.',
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
  return { agyTool }
}


/** UI descriptor for the backend registry. */
export const descriptor = {
  id: 'antigravity',
  label: 'Antigravity',
  subtitle: '标准会话切到 Antigravity 模型时使用；agy 以 Gemini API key 方式运行，可把端点指向 Gemini 兼容中转。',
  catalogHint: '勾选的模型会出现在会话的模型选择器里；每个模型单独选择思考强度。',
  extraHint: '这里填的 id 会原样透传给 agy；目录里没有也会出现在选择器里。',
  savedHint: '已保存，对下一次新建的 Antigravity 回合生效',
  permissionHint: 'never 会传 --dangerously-skip-permissions；沙箱由 --sandbox 控制。',
  fields: [
    { key: 'models', kind: 'models', label: '显示的模型' },
    { key: 'antigravityBin', kind: 'text', label: 'agy 可执行文件', placeholder: '留空 = 自动（PATH 里的 agy）', hint: '需要钉住某个 Antigravity CLI 版本时填绝对路径。' },
    { key: 'antigravityGeminiBaseUrl', kind: 'text', label: 'Gemini 端点', placeholder: '留空 = 官方 Gemini API；例如 https://momoapi.asia', hint: '映射到 GOOGLE_GEMINI_BASE_URL；配合 agy 设置 modelProvider=gemini 使用。' },
    { key: 'antigravityGeminiKey', kind: 'password', label: 'Gemini API Key', placeholder: '留空 = 使用 agy 自身的登录凭据', hint: '映射到 GEMINI_API_KEY；只保存在本机设置文件里。' },
    { key: 'antigravityProxy', kind: 'text', label: '出站代理（可选）', placeholder: '留空 = 直连；例如 http://127.0.0.1:18080', hint: '仅在需要把 agy 请求绑到 VPN 出口时填写。' },
    { key: 'antigravityAddDirs', kind: 'text', label: '附加上下文目录', placeholder: '留空 = 只用会话工作区；多个目录用 ; 分隔', hint: '映射到 agy --add-dir：会话工作区之外的大纲/设定集目录可以在这里挂进来。' },
    { key: 'approvalPolicy', kind: 'select', label: '审批策略', hint: 'never 传 --dangerously-skip-permissions。', options: [
      { value: 'never', label: 'never（从不询问）' },
      { value: 'on-request', label: 'on-request（需要时请求）' },
      { value: 'untrusted', label: 'untrusted（只信任沙箱内）' },
    ] },
    { key: 'sandboxMode', kind: 'select', label: '沙箱模式', hint: '非全放开时传 --sandbox。', options: [
      { value: 'read-only', label: 'read-only（只读）' },
      { value: 'workspace-write', label: '可写工作区' },
      { value: 'danger-full-access', label: '全放开' },
    ] },
  ],
}
