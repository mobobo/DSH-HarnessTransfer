/**
 * dsh-codex-llm — Codex as a DSH LLM provider (v1: text mirror).
 *
 * DSH's agent loop keeps the standard Session, UI and history; this provider
 * forwards each conversation step to a real `codex app-server` thread and
 * streams the assistant text back as LLM chunks. Context lives in the Codex
 * thread; the DSH session log is the mirror the UI renders.
 *
 * Provider route: `codex` (models advertised from `model/list`).
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homeDir, resolveCli, traceFile } from '../platform.mjs'

const TRACE = traceFile()

/** Sent when a step must continue a thread whose turn already finished. */
const CONTINUE_PROMPT = 'Continue the task from where you left off. Do not repeat work that is already done; if a tool result arrived, use it and reply with the final answer.'
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()
const trace = (line) => { try { appendFileSync(TRACE, `${new Date().toISOString()} pid=${process.pid} ${line}\n`) } catch {} }

export const name = 'dsh-codex-llm'
export const inject = ['llm', 'tools', 'settings', 'connection', 'sessions']

const PROVIDER = 'codex'
const LOG_PREFIX = '[dsh-codex-llm]'
/** Plugin configuration shown by the DSH settings page (Config-driven form). */
let currentSettings = { backend: 'codex', models: '', codexBin: '', approvalPolicy: 'never', sandboxMode: 'workspace-write', claudeBin: '' }

function modelAllowList() {
  return currentSettings.models
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/** Map Codex model reasoning levels into DSH model metadata. */
function reasoningOf(model) {
  const efforts = Array.isArray(model?.supportedReasoningEfforts)
    ? model.supportedReasoningEfforts
        .map((option) => ({
          id: option?.reasoningEffort,
          name: option?.reasoningEffort,
          ...(typeof option?.description === 'string' && option.description !== '' ? { description: option.description } : {}),
        }))
        .filter((option) => typeof option.id === 'string' && option.id !== '')
    : []
  if (efforts.length === 0) return {}
  const defaultEffort = typeof model?.defaultReasoningEffort === 'string' ? model.defaultReasoningEffort : undefined
  return { reasoning: { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) } }
}

/** Minimal reader for the codex config fields this provider needs. */
function readCodexProviderConfig() {
  const home = homeDir()
  const configPath = join(home, '.codex', 'config.toml')
  let text
  try {
    text = readFileSync(configPath, 'utf8')
  } catch {
    return null
  }
  let defaultProvider = ''
  let defaultModel = ''
  const providers = {}
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim()
    if (line === '' || line.startsWith('#')) continue
    const table = /^\[model_providers\.([^\]]+)\]$/.exec(line)
    if (table !== null) {
      current = { id: table[1], baseUrl: '', envKey: '', requiresOpenaiAuth: false, httpBearer: '' }
      providers[current.id] = current
      continue
    }
    if (line.startsWith('[')) { current = null; continue }
    const pair = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line)
    if (pair === null) continue
    const key = pair[1]
    const value = pair[2].trim().replace(/^"(.*)"$/, '$1')
    if (current === null) {
      if (key === 'model_provider') defaultProvider = value
      else if (key === 'model') defaultModel = value
    } else {
      if (key === 'base_url') current.baseUrl = value
      else if (key === 'env_key') current.envKey = value
      else if (key === 'requires_openai_auth') current.requiresOpenaiAuth = value === 'true'
      else if (key === 'http_headers') {
        // `http_headers = { "Authorization" = "Bearer sk-…" }` is a supported way
        // to pin a key without an environment variable; read it back for discovery.
        const bearer = /Bearer\s+([^"'\s}]+)/i.exec(value)
        if (bearer !== null) current.httpBearer = bearer[1]
      }
    }
  }
  const provider = providers[defaultProvider]
  if (provider === undefined || provider.baseUrl === '') return null
  let apiKey = ''
  if (provider.requiresOpenaiAuth) {
    try {
      const auth = JSON.parse(readFileSync(join(home, '.codex', 'auth.json'), 'utf8'))
      if (typeof auth?.OPENAI_API_KEY === 'string') apiKey = auth.OPENAI_API_KEY
    } catch { /* ignore */ }
  }
  if (apiKey === '' && provider.envKey !== '') {
    const fromEnv = process.env[provider.envKey]
    if (typeof fromEnv === 'string') apiKey = fromEnv
  }
  if (apiKey === '' && typeof provider.httpBearer === 'string') apiKey = provider.httpBearer
  return { id: provider.id, baseUrl: provider.baseUrl, apiKey, defaultModel }
}

/** List the models offered by the provider Codex is configured to use. */
async function readProviderModels() {
  const config = readCodexProviderConfig()
  if (config === null) return []
  const url = `${config.baseUrl.replace(/\/+$/, '')}/models`
  try {
    const response = await fetch(url, {
      headers: config.apiKey === '' ? {} : { authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return []
    const body = await response.json()
    const list = Array.isArray(body?.data) ? body.data : []
    return list
      .filter((entry) => typeof entry?.id === 'string' && entry.id !== '')
      .map((entry) => ({
        id: entry.id,
        name: typeof entry.display_name === 'string' && entry.display_name !== '' ? entry.display_name : entry.id,
        description: '当前 Codex 配置的 model provider 提供的模型',
        // The gateway does not report modalities; codex accepts image turns, so
        // advertise vision and let the endpoint reject models that lack it.
        inputModalities: ['text', 'image'],
        ...(typeof entry.max_input_tokens === 'number' && entry.max_input_tokens > 0
          ? { context: { contextWindow: entry.max_input_tokens } }
          : {}),
        reasoning: {
          efforts: ['low', 'medium', 'high', 'xhigh'].map((effort) => ({ id: effort, name: effort })),
          defaultEffort: 'medium',
        },
      }))
  } catch {
    return []
  }
}

/** Map codex's thread token usage onto DSH's TokenUsage, as deltas of the total. */
function usageDelta(state, tokenUsage) {
  const breakdown = tokenUsage?.total ?? tokenUsage?.last
  if (breakdown === null || typeof breakdown !== 'object') return null
  const num = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0)
  const current = {
    input: num(breakdown.inputTokens) + num(breakdown.cachedInputTokens) + num(breakdown.cacheWriteInputTokens),
    output: num(breakdown.outputTokens),
    cacheRead: num(breakdown.cachedInputTokens),
    cacheWrite: num(breakdown.cacheWriteInputTokens),
    reasoning: num(breakdown.reasoningOutputTokens),
  }
  const previous = state.usageTotal ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
  if (current.input < previous.input || current.output < previous.output) return null
  const delta = {
    input: current.input - previous.input,
    output: current.output - previous.output,
    cacheRead: Math.max(0, current.cacheRead - previous.cacheRead),
    cacheWrite: Math.max(0, current.cacheWrite - previous.cacheWrite),
    reasoning: Math.max(0, current.reasoning - previous.reasoning),
  }
  state.usageTotal = current
  if (delta.input === 0 && delta.output === 0) return null
  const usage = { inputTokens: delta.input, outputTokens: delta.output }
  if (delta.cacheRead > 0) usage.cacheReadTokens = delta.cacheRead
  if (delta.cacheWrite > 0) usage.cacheWriteTokens = delta.cacheWrite
  if (delta.reasoning > 0) usage.reasoningTokens = delta.reasoning
  return usage
}

/** Minimal JSON-RPC client for `codex app-server --stdio`. */
export class CodexAppServer {
  #child = null
  #buffer = ''
  #nextId = 1
  #pending = new Map()
  #listeners = new Set()
  #requestListeners = new Set()
  #exitListeners = new Set()
  #ready = null

  constructor(logger) {
    this.logger = logger
  }

  get running() {
    return this.#child !== null
  }

  ensure() {
    if (this.#ready !== null) return this.#ready
    this.#ready = this.#start().catch((error) => {
      this.#ready = null
      throw error
    })
    return this.#ready
  }

  async #start() {
    // Binary resolution order keeps upgrades out of the plugin's way:
    //   1. DSH_CODEX_BIN          explicit override (e.g. a pinned wrapper)
    //   2. <plugin>/codex-bin     a binary pinned with this plugin
    //   3. codex on PATH          whatever the host currently ships
    const pinned = join(import.meta.dirname, 'codex-bin')
    const configured = process.env.DSH_CODEX_BIN || currentSettings.codexBin || (existsSync(pinned) ? pinned : 'codex')
    let shown = configured
    let child
    try {
      // Windows: npm ships `codex.cmd`, which spawn() cannot execute directly.
      const resolved = resolveCli(configured)
      shown = resolved.args.length > 0 ? `${resolved.command} ${resolved.args.join(' ')}` : resolved.command
      trace(`spawn codex binary=${shown}`)
      child = spawn(resolved.command, [...resolved.args, 'app-server', '--stdio'], {
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      this.#ready = null
      throw new Error(`codex binary "${shown}" could not be started: ${error?.message ?? error}`)
    }
    this.#child = child
    // A missing binary surfaces as an asynchronous 'error' event. Without this
    // listener Node treats it as an uncaught exception and takes the whole host
    // down, so the plugin must always own this event even when startup fails.
    child.on('error', (error) => {
      const message = `codex binary "${shown}" could not be started: ${error?.message ?? error}`
      this.#child = null
      this.#ready = null
      trace(message)
      this.logger?.warn?.(`${LOG_PREFIX} ${message}`)
      for (const [id, pending] of this.#pending) {
        this.#pending.delete(id)
        pending.reject(new Error(message))
      }
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.#consume(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') this.logger?.warn?.(`${LOG_PREFIX} app-server: ${text.slice(0, 300)}`)
    })
    child.on('exit', (code, signal) => {
      this.#child = null
      this.#ready = null
      this.logger?.warn?.(`${LOG_PREFIX} app-server exited code=${code} signal=${signal}`)
      for (const [id, pending] of this.#pending) {
        this.#pending.delete(id)
        pending.reject(new Error(`codex app-server exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`))
      }
      // A dead server delivers no further notifications, so every turn that is
      // waiting on one has to be ended here; otherwise the harness waits forever
      // (e.g. a plugin hot reload kills the app server mid-turn).
      for (const listener of [...this.#exitListeners]) {
        try {
          listener(code, signal)
        } catch (error) {
          this.logger?.warn?.(`${LOG_PREFIX} exit listener failed: ${error?.message ?? error}`)
        }
      }
    })
    const initialized = await Promise.race([
      this.request('initialize', {
        clientInfo: { name: 'dsh-codex-llm', title: 'DSH Codex provider', version: PLUGIN_VERSION },
        capabilities: { experimentalApi: false, requestAttestation: false },
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('codex app-server handshake timeout')), 20_000).unref?.()),
    ])
    this.userAgent = typeof initialized?.userAgent === 'string' ? initialized.userAgent : ''
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(this.userAgent)
    this.version = match === null ? 'unknown' : `${match[1]}.${match[2]}.${match[3]}`
    trace(`app-server handshake version=${this.version} userAgent=${this.userAgent}`)
    this.notify('initialized')
    return true
  }

  #consume(chunk) {
    this.#buffer += chunk
    let index
    while ((index = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, index).trim()
      this.#buffer = this.#buffer.slice(index + 1)
      if (line === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && message.method === undefined) {
        const pending = this.#pending.get(message.id)
        if (pending !== undefined) {
          this.#pending.delete(message.id)
          if (message.error !== undefined) pending.reject(new Error(message.error.message ?? 'app-server error'))
          else pending.resolve(message.result)
        }
        continue
      }
      if (message.id !== undefined && message.method !== undefined) {
        for (const listener of this.#requestListeners) listener(message)
        continue
      }
      if (message.method !== undefined) {
        for (const listener of this.#listeners) listener(message.method, message.params ?? {})
      }
    }
  }

  onNotification(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  onServerRequest(listener) {
    this.#requestListeners.add(listener)
    return () => this.#requestListeners.delete(listener)
  }

  /** Called once whenever the app server process exits (crash, kill, reload). */
  onExit(listener) {
    this.#exitListeners.add(listener)
    return () => this.#exitListeners.delete(listener)
  }

  request(method, params) {
    const child = this.#child
    if (child === null) return Promise.reject(new Error('codex app-server is not running'))
    const id = this.#nextId++
    const promise = new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      setTimeout(() => {
        if (this.#pending.delete(id)) reject(new Error(`codex app-server timeout: ${method}`))
      }, 600_000).unref?.()
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return promise
  }

  notify(method, params) {
    if (this.#child === null) return
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  respond(id, result) {
    if (this.#child === null) return
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  stop() {
    const child = this.#child
    this.#child = null
    this.#ready = null
    if (child !== null) {
      child.stdin.end()
      child.kill('SIGTERM')
    }
  }
}

/** Pull the plain text out of one DSH request message. */
/** Attachment refs carried by one message's content blocks. */
function messageImages(message) {
  const content = message?.content
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block?.type === 'image' && block?.attachment !== undefined)
    .map((block) => block.attachment)
}

/**
 * Turn DSH image blocks into codex `turn/start` input items.
 *
 * DSH content carries an opaque attachment reference, so the bytes come from the
 * durable attachment service (`ctx.get('attachments').readImage(ref)`); codex
 * accepts them as a data URL. Without the service the images are dropped with a
 * trace line instead of silently disappearing.
 */
async function imageInputs(ctx, refs) {
  if (refs.length === 0) return []
  let store
  try {
    store = ctx?.get?.('attachments')
  } catch {
    store = undefined
  }
  if (store === undefined || typeof store.readImage !== 'function') {
    trace(`image blocks present but the attachment service is unavailable (${refs.length})`)
    return []
  }
  const inputs = []
  for (const ref of refs) {
    try {
      const stored = await store.readImage(ref)
      if (stored?.data === undefined) continue
      const mediaType = stored.ref?.mediaType ?? ref?.mediaType ?? 'image/png'
      inputs.push({ type: 'image', url: `data:${mediaType};base64,${Buffer.from(stored.data).toString('base64')}` })
    } catch (error) {
      trace(`readImage failed: ${error?.message ?? error}`)
    }
  }
  return inputs
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
}

/**
 * Sources that can carry a real prompt.
 *
 * The harness also appends user-role notices such as `time-context`,
 * `session-reference`, `compact-checkpoint` or `model-selection`. Treating one of
 * those as the prompt sends e.g. "[model changed: ...]" alone to a brand-new
 * thread, and the model can only ask what to do next.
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
function promptIndexOf(messages) {
  let fallback = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index]
    if (entry?.role !== 'user') continue
    if (messageText(entry).trim() === '') continue
    const kind = entry?.source?.kind
    if (kind === undefined || PROMPT_SOURCES.has(kind)) return index
    if (fallback < 0 && !NOTICE_SOURCES.has(kind)) fallback = index
  }
  return fallback
}


/** First non-empty string among candidates (field-level compatibility across Codex versions). */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

/** Render an unknown tool result (string, array, content items, object) as text. */
function stringifyResult(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (typeof entry === 'string') return entry
        if (entry !== null && typeof entry === 'object') return firstString(entry.text, entry.content, entry.output) || JSON.stringify(entry)
        return String(entry ?? '')
      })
      .join('\n')
  }
  if (value !== null && typeof value === 'object') {
    const text = firstString(value.text, value.content, value.output, value.message)
    if (text !== '') return text
    return JSON.stringify(value, null, 2)
  }
  return value === undefined || value === null ? '' : String(value)
}

/** Canonical camelCase item type; older servers used snake_case spellings. */
function canonicalItemType(type) {
  const aliases = {
    web_search: 'webSearch',
    mcp_tool_call: 'mcpToolCall',
    dynamic_tool_call: 'dynamicToolCall',
    collab_agent_tool_call: 'collabAgentToolCall',
    sub_agent_activity: 'subAgentActivity',
    image_view: 'imageView',
    image_generation: 'imageGeneration',
    command_execution: 'commandExecution',
    file_change: 'fileChange',
    agent_message: 'agentMessage',
  }
  return aliases[type] ?? type
}

/** Text of a completed reasoning item (`summary`/`content` arrays or a string). */
function reasoningSummaryText(item) {
  const parts = []
  for (const field of [item?.summary, item?.content]) {
    if (typeof field === 'string') {
      if (field.trim() !== '') parts.push(field)
      continue
    }
    if (!Array.isArray(field)) continue
    for (const part of field) {
      const text = typeof part === 'string'
        ? part
        : firstString(part?.text, part?.summaryText, part?.content)
      if (typeof text === 'string' && text.trim() !== '') parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

/** Plan text from either structured steps or a plain string. */
function planText(source) {  if (typeof source === 'string') return source
  const steps = Array.isArray(source?.plan) ? source.plan : Array.isArray(source?.steps) ? source.steps : []
  if (steps.length > 0) {
    return steps
      .map((step) => {
        if (typeof step === 'string') return `- ${step}`
        const status = firstString(step?.status, step?.state) || 'pending'
        return `- ${status}: ${firstString(step?.step, step?.text, step?.title)}`
      })
      .join('\n')
  }
  return firstString(source?.explanation, source?.text, source?.summary)
}

/** Normalize a Codex item into the internal execution record. */
function normalizeItem(item) {
  const type = canonicalItemType(item?.type)
  if (type === 'commandExecution') {
    return {
      kind: 'command',
      callId: `codex-shell-${item.id}`,
      command: firstString(item.command, item.cmd),
      cwd: firstString(item.cwd, item.workdir),
      output: firstString(item.aggregatedOutput, item.output, item.stdout),
      exitCode: item.exitCode ?? item.exit_code ?? null,
    }
  }
  if (type === 'fileChange') {
    return { kind: 'patch', callId: `codex-patch-${item.id}`, changes: item.changes ?? item.diff ?? [], status: firstString(item.status) }
  }
  if (type === 'webSearch') {
    return {
      kind: 'websearch',
      callId: `codex-websearch-${item.id}`,
      query: firstString(item.query, item.q),
      results: item.results ?? item.items ?? item.sources ?? [],
    }
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall' || type === 'collabAgentToolCall' || type === 'subAgentActivity') {
    return {
      kind: 'tool',
      callId: `codex-tool-${item.id}`,
      tool: firstString(item.tool, item.name, type),
      server: firstString(item.server, item.serverName, item.namespace, item.pluginId),
      arguments: item.arguments ?? item.args ?? item.input ?? {},
      result: stringifyResult(item.result ?? item.output ?? item.content ?? item.contentItems ?? item.error),
      status: firstString(item.status, item.success === false ? 'failed' : ''),
    }
  }
  if (type === 'imageView' || type === 'imageGeneration') {
    return {
      kind: 'image',
      callId: `codex-image-${item.id}`,
      path: firstString(item.path, item.savedPath, item.file, item.url),
      prompt: firstString(item.revisedPrompt, item.prompt),
      status: firstString(item.status),
    }
  }
  return null
}


/** Field/type aliases the adapter understands, split by compatibility state. */
const COMPAT_TABLE = [
  {
    area: '命令执行',
    supported: ['command', 'cmd', 'cwd', 'workdir', 'aggregatedOutput', 'output', 'stdout', 'exitCode', 'exit_code'],
    unsupported: ['argv', 'shell_command', 'exit_status'],
  },
  {
    area: '网页搜索',
    supported: ['query', 'q', 'results', 'items', 'sources'],
    unsupported: ['search_query', 'webResults', 'citations'],
  },
  {
    area: '工具调用（MCP/动态/子智能体）',
    supported: ['tool', 'name', 'server', 'serverName', 'namespace', 'pluginId', 'arguments', 'args', 'input', 'result', 'output', 'content', 'contentItems', 'error', 'status', 'success'],
    unsupported: ['inputJson', 'structuredContent', 'mcp_result', 'call_id'],
  },
  {
    area: '计划',
    supported: ['plan', 'steps', 'step', 'text', 'title', 'status', 'state', 'explanation', 'summary'],
    unsupported: ['todos', 'tasks', 'checklist'],
  },
  {
    area: '图片',
    supported: ['path', 'savedPath', 'file', 'url', 'revisedPrompt', 'prompt'],
    unsupported: ['attachmentId', 'imagePath', 'b64', 'mimeType'],
  },
  {
    area: '推理增量',
    supported: ['delta', 'text', 'summaryText', '方法名含 reasoning + delta'],
    unsupported: ['reasoning_content', 'codex/event/agent_reasoning_delta（v1 事件名）'],
  },
  {
    area: 'item 类型别名',
    supported: ['web_search', 'mcp_tool_call', 'dynamic_tool_call', 'collab_agent_tool_call', 'sub_agent_activity', 'image_view', 'image_generation', 'command_execution', 'file_change', 'agent_message'],
    unsupported: ['toolCall', 'fileEdit', 'applyPatch', 'subagent', 'webSearchCall'],
  },
  {
    area: '方法名（协议级）',
    supported: ['item/started', 'item/completed', 'item/agentMessage/delta', 'item/reasoning/*TextDelta', 'turn/plan/updated', 'turn/started', 'turn/completed'],
    unsupported: ['codex/event/agent_message_delta（v1）', 'codex/event/exec_command_begin（v1）', 'codex/event/patch_apply_begin（v1）'],
  },
]

/** Map one captured Codex execution to the shadow tool and arguments DSH renders. */
function toolSpecFor(entry) {
  switch (entry.kind) {
    case 'command':
      return { name: 'codex_shell', args: { command: entry.command ?? '', cwd: entry.cwd ?? '' } }
    case 'patch':
      return { name: 'codex_apply_patch', args: { changes: entry.changes ?? [] } }
    case 'websearch':
      return { name: 'codex_web_search', args: { query: entry.query ?? '' } }
    case 'tool':
      return { name: 'codex_tool', args: { tool: entry.tool ?? 'tool', server: entry.server ?? '', arguments: entry.arguments ?? {} } }
    case 'plan':
      return { name: 'codex_plan', args: { text: entry.text ?? '' } }
    case 'image':
      return { name: 'codex_image', args: { path: entry.path ?? '', prompt: entry.prompt ?? '' } }
    default:
      return { name: 'codex_tool', args: { tool: String(entry.kind ?? 'tool') } }
  }
}

/** One provider implementation over the Codex app server. */
export class CodexAdapter {
  constructor(ctx, server) {
    this.ctx = ctx
    this.server = server
    this.threads = new Map()
    /** sessionId -> in-flight Codex turn streaming state. */
    this.turns = new Map()
    /** callId -> captured result of a command/file execution already run by Codex. */
    this.captures = new Map()
    // End in-flight turns when the app server dies: it can no longer deliver the
    // notifications those turns are waiting on, and a silent wait looks like the
    // session is "thinking forever".
    this.server.onExit?.(() => {
      for (const [sessionId, state] of this.turns) {
        if (state.done === true || state.disposed === true) continue
        state.done = true
        try {
          state.push?.({ type: 'done', status: 'app-server-exited' })
        } catch {
          /* the turn is already gone */
        }
        trace(`turn ended by app-server exit session=${sessionId}`)
      }
    })
  }

  providerInfo(provider) {
    return { id: provider, name: 'Codex' }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return image
  }

  async listModels(provider) {
    try {
      await this.server.ensure()
      const response = await this.server.request('model/list', {})
      const models = (response?.data ?? [])
        .filter((model) => model.hidden !== true)
        .map((model) => ({
          provider,
          id: model.id ?? model.model,
          name: model.displayName ?? model.model ?? model.id,
          ...(typeof model.description === 'string' && model.description !== '' ? { description: model.description } : {}),
          ...reasoningOf(model),
        }))
      const providerModels = await readProviderModels()
      const known = new Set(models.map((entry) => entry.id))
      for (const entry of providerModels) {
        if (!known.has(entry.id)) { known.add(entry.id); models.push({ provider, ...entry }) }
      }
      trace(`listModels -> ${models.length} (codex catalog + provider)`)
      const allow = modelAllowList()
      if (allow.length > 0) {
        const known = new Map(models.map((entry) => [entry.id, entry]))
        return allow.map((id) => known.get(id) ?? { provider, id, name: id })
      }
      if (models.length > 0) return models
    } catch (error) {
      this.ctx.logger?.warn?.(`${LOG_PREFIX} model/list failed: ${error?.message ?? error}`)
      trace(`model/list failed: ${error?.message ?? error}`)
    }
    return []
  }

  async catalog(provider) {
    await this.server.ensure()
    const response = await this.server.request('model/list', {})
    const models = (response?.data ?? [])
      .filter((model) => model.hidden !== true)
      .map((model) => ({
        id: model.id ?? model.model,
        name: model.displayName ?? model.model ?? model.id,
        description: typeof model.description === 'string' ? model.description : '',
        ...reasoningOf(model),
      }))
    const known = new Set(models.map((entry) => entry.id))
    for (const entry of await readProviderModels()) {
      if (!known.has(entry.id)) { known.add(entry.id); models.push(entry) }
    }
    return models.filter((entry, index, all) => all.findIndex((other) => other.id === entry.id) === index)
  }

  async resolveModel(provider, model) {
    const models = await this.listModels(provider).catch(() => [])
    return models.find((entry) => entry.id === model) ?? { provider, id: model, name: model }
  }

  async prepareCall(provider, model) {
    const resolved = await this.resolveModel(provider, model)
    return { model: resolved, stream: (options) => this.stream(options) }
  }

  /** Resolve (or create) the Codex thread bound to one DSH session. */
  async #threadOf(sessionId, model, promptOrdinal) {
    const existing = this.threads.get(sessionId)
    if (existing !== undefined) {
      // Reuse only when this is the next user turn; a bigger jump means turns in
      // between were served by another backend and this thread has a hole.
      if (existing.ordinal === undefined || promptOrdinal === undefined
        || (promptOrdinal >= existing.ordinal && promptOrdinal - existing.ordinal <= 1)) {
        // Remember where this thread is: the next turn compares against it.
        if (promptOrdinal !== undefined) existing.ordinal = promptOrdinal
        return existing
      }
      trace(`thread has a hole session=${sessionId} cached=${existing.ordinal} now=${promptOrdinal}; starting a new thread`)
      this.threads.delete(sessionId)
    }
    await this.server.ensure()
    let cwd = process.cwd()
    try {
      const session = this.ctx.sessions?.get?.(sessionId)
      const headerCwd = session?.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd !== '') cwd = headerCwd
    } catch {
      /* keep process cwd */
    }
    let response
    trace(`thread/start params approval=${currentSettings.approvalPolicy} sandbox=${currentSettings.sandboxMode} cwd=${cwd}`)
    try {
      response = await this.server.request('thread/start', {
        cwd,
        model,
        approvalPolicy: currentSettings.approvalPolicy,
        sandbox: currentSettings.sandboxMode,
        ephemeral: false,
      })
    } catch (error) {
      trace(`thread/start full params rejected (${error?.message ?? error}); retrying minimal`)
      const minimal = { cwd, ephemeral: false }
      if (typeof model === 'string' && model !== '') minimal.model = model
      response = await this.server.request('thread/start', minimal)
    }
    const threadId = response?.thread?.id
    if (typeof threadId !== 'string') throw new Error('codex app-server returned no thread id')
    const entry = { threadId, model, cwd, ordinal: promptOrdinal }
    this.threads.set(sessionId, entry)
    return entry
  }

  async *stream(options) {
    const messages = options.messages ?? []
    const sessionId = String(options.sessionId ?? 'unknown')
    trace(`stream session=${sessionId} msgs=${messages.length}`)
    const promptIndex = promptIndexOf(messages)
    if (promptIndex >= 0) {
      trace(`prompt source=${messages[promptIndex]?.source?.kind ?? 'user'} len=${messageText(messages[promptIndex]).length}`)
    }
    // Real-prompt count, used to detect threads whose history has a hole (turns
    // served by another backend in between). Injections must not be counted, or
    // every turn looks like a gap.
    const promptOrdinal = countPrompts(messages, promptIndex)
    if (typeof options.purpose === 'string' && options.purpose !== '') {
      yield* this.#auxiliary(options, promptIndex)
      return
    }
    const continuation = promptIndex >= 0 && messages.slice(promptIndex + 1).some((entry) => entry.role === 'tool')
    const active = this.turns.get(sessionId)
    let resumeStale = false

    if (continuation) {
      if (active !== undefined) {
        trace('continuation -> resume codex turn')
        yield* this.#pump(active, options)
        return
      }
      // A checkpoint can land between the tool call and its result, so the step
      // after a mid-turn compaction looks like a continuation while the turn has
      // already finished. Answering nothing would end the turn with an empty
      // message, so send a continuation turn on the existing thread instead.
      trace('continuation without an active turn -> continue on the existing thread')
      resumeStale = true
    }

    const prompt = promptIndex >= 0 ? messageText(messages[promptIndex]).trim() : ''
    const promptText = resumeStale ? CONTINUE_PROMPT : prompt
    const images = await imageInputs(this.ctx, promptIndex >= 0 ? messageImages(messages[promptIndex]) : [])
    // Images belong to the turn input, not the thread: keep them on every
    // turn/start attempt, including the minimal retries below.
    const input = [{ type: 'text', text: promptText, text_elements: [] }, ...images]
    const inputNoElements = [{ type: 'text', text: promptText }, ...images]
    if (images.length > 0) trace(`turn/start images=${images.length} continuation=${resumeStale}`)
    if (!resumeStale && prompt === '' && images.length === 0) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (active !== undefined) {
      // A new prompt while a turn is still running means the user interjected:
      // stop the old Codex turn first, otherwise turn/start rejects the new one.
      await this.#interruptTurn(active)
      this.#disposeTurn(active)
      this.turns.delete(sessionId)
    }

    const state = this.#startTurn(sessionId, options)
    this.turns.set(sessionId, state)
    try {
      const thread = await this.#threadOf(sessionId, String(options.model ?? ''), promptOrdinal)
      state.threadId = thread.threadId
      const effort = typeof options.reasoningEffort === 'string' && options.reasoningEffort !== '' ? options.reasoningEffort : undefined
      trace(`turn/start effort=${effort ?? '(default)'}`)
      try {
        const started = await this.server.request('turn/start', {
          threadId: thread.threadId,
          input,
          ...(effort === undefined ? {} : { effort }),
        })
        state.turnId = started?.turn?.id
      } catch (error) {
        const message = String(error?.message ?? error)
        trace(`turn/start rejected (${message}); retrying minimal params`)
        if (/effort/i.test(message) && !/text_elements/i.test(message)) {
          const retry = await this.server.request('turn/start', {
            threadId: thread.threadId,
            input,
          })
          state.turnId = retry?.turn?.id
        } else if (/text_elements/i.test(message) && effort !== undefined) {
          const retry = await this.server.request('turn/start', {
            threadId: thread.threadId,
            input: inputNoElements,
            effort,
          })
          state.turnId = retry?.turn?.id
        } else if (/text_elements/i.test(message)) {
          const retry = await this.server.request('turn/start', {
            threadId: thread.threadId,
            input: inputNoElements,
          })
          state.turnId = retry?.turn?.id
        } else {
          throw error
        }
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      this.ctx.logger?.warn?.(`${LOG_PREFIX} turn failed: ${message}`)
      this.#disposeTurn(state)
      this.turns.delete(sessionId)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `Codex 调用失败：${message}` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `Codex 调用失败：${message}` } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield* this.#pump(state, options)
  }

  /** Create the per-turn streaming state: queue, notification handlers, abort hook. */
  #startTurn(sessionId, options) {
    const state = {
      sessionId,
      queue: [],
      wake: null,
      done: false,
      disposed: false,
      executed: [],
      unsubscribers: [],
    }
    const push = (item) => {
      state.queue.push(item)
      const wake = state.wake
      if (wake !== null) { state.wake = null; wake() }
    }
    state.push = push
    const offNotification = this.server.onNotification((method, params) => {
      const eventThread = params?.threadId
      if (eventThread !== undefined && state.threadId !== undefined && eventThread !== state.threadId) return
      if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
        push({ type: 'delta', text: params.delta })
      } else if (/reasoning/i.test(method) && /delta/i.test(method)) {
        const text = firstString(params?.delta, params?.text, params?.summaryText)
        if (text !== '') {
          state.sawReasoningDelta = true
          push({ type: 'reasoning', text })
        }
      } else if (method === 'turn/plan/updated') {
        const text = planText(params)
        if (text !== '') push({ type: 'plan', text })
      } else if (method === 'item/completed') {
        const item = params?.item
        const type = canonicalItemType(item?.type)
        if (type === 'agentMessage') {
          push({ type: 'final', text: firstString(item.text, item.message) })
        } else if (type === 'plan') {
          push({ type: 'plan', text: planText(item) })
        } else if (type === 'reasoning') {
          // Some endpoints stream reasoning deltas, others only report the whole
          // summary on completion (this gateway does the latter), so fall back to
          // the completed item's summary when nothing was streamed.
          if (state.sawReasoningDelta !== true) {
            const text = reasoningSummaryText(item)
            if (text !== '') push({ type: 'reasoning', text })
          }
        } else {
          const entry = normalizeItem(item)
          if (entry !== null) push({ type: 'executed', entry })
        }
      } else if (/tokenUsage/i.test(method) && params?.tokenUsage !== undefined) {
        const usage = usageDelta(state, params.tokenUsage)
        if (usage !== null) push({ type: 'usage', usage })
      } else if (method === 'item/started') {
        const item = params?.item
        if (canonicalItemType(item?.type) === 'plan') push({ type: 'plan', text: planText(item) })
      } else if (method === 'turn/started') {
        if (state.turnId === undefined && typeof params?.turn?.id === 'string') state.turnId = params.turn.id
      } else if (method === 'turn/completed') {
        state.done = true
        push({ type: 'done', status: params?.turn?.status })
      }
    })
    const offRequests = this.server.onServerRequest((message) => {
      if (message.method === 'execCommandApproval' || message.method === 'applyPatchApproval') {
        this.server.respond(message.id, { decision: 'denied' })
      } else if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
        this.server.respond(message.id, { decision: 'decline' })
      } else {
        this.server.respond(message.id, { decision: 'cancel' })
      }
    })
    const onAbort = () => push({ type: 'abort' })
    options.signal?.addEventListener?.('abort', onAbort, { once: true })
    state.unsubscribers.push(offNotification, offRequests, () => options.signal?.removeEventListener?.('abort', onAbort))
    return state
  }

  #disposeTurn(state) {
    if (state.disposed) return
    state.disposed = true
    for (const dispose of state.unsubscribers) {
      try { dispose() } catch { /* ignore */ }
    }
    state.unsubscribers = []
  }

  /** One-shot auxiliary request (session title, summarizer): isolated ephemeral thread. */
  async *#auxiliary(options, promptIndex) {
    const messages = options.messages ?? []
    const prompt = promptIndex >= 0 ? messageText(messages[promptIndex]).trim() : ''
    if (prompt === '') {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const state = this.#startTurn(`aux-${Date.now()}`, options)
    try {
      await this.server.ensure()
      let cwd = process.cwd()
      try {
        const session = this.ctx.sessions?.get?.(String(options.sessionId ?? ''))
        const headerCwd = session?.header?.cwd
        if (typeof headerCwd === 'string' && headerCwd !== '') cwd = headerCwd
      } catch { /* keep process cwd */ }
      const started = await this.server.request('thread/start', {
        cwd,
        model: String(options.model ?? ''),
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
      })
      const threadId = started?.thread?.id
      if (typeof threadId !== 'string') throw new Error('codex app-server returned no thread id')
      state.threadId = threadId
      const turn = await this.server.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
      })
      state.turnId = turn?.turn?.id
    } catch (error) {
      const message = String(error?.message ?? error)
      this.#disposeTurn(state)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `Codex 调用失败：${message}` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `Codex 调用失败：${message}` } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield* this.#pump(state, options)
  }

  /** Emit one tool-call block for a captured Codex execution. */
  *#emitTool(entry, index) {
    const spec = toolSpecFor(entry)
    this.captures.set(entry.callId, entry)
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id: entry.callId, name: spec.name, argumentsDelta: JSON.stringify(spec.args) }
    yield { type: 'block-end', index, block: { type: 'tool-call', id: entry.callId, name: spec.name, arguments: JSON.stringify(spec.args) } }
  }

  /** Stop the in-flight Codex turn (both ids are required by the protocol). */
  async #interruptTurn(state) {
    const threadId = this.threads.get(state.sessionId)?.threadId
    const turnId = state.turnId
    if (threadId === undefined || turnId === undefined) {
      trace(`interrupt skipped (thread=${threadId ?? '-'} turn=${turnId ?? '-'})`)
      return
    }
    try {
      await this.server.request('turn/interrupt', { threadId, turnId })
      trace(`turn/interrupt sent thread=${threadId} turn=${turnId}`)
    } catch (error) {
      trace(`turn/interrupt failed: ${error?.message ?? error}`)
    }
  }

  /** One DSH step: stream until a tool boundary, turn end, or abort. */
  async *#pump(state, options) {
    let index = 0
    let text = ''
    let inText = false
    let reasoning = ''
    let inReasoning = false
    const pending = []
    const closeText = function* () {
      if (!inText) return
      yield { type: 'block-end', index, block: { type: 'text', text } }
      index += 1
      text = ''
      inText = false
    }
    const closeReasoning = function* () {
      if (!inReasoning) return
      yield { type: 'block-end', index, block: { type: 'reasoning', text: reasoning } }
      index += 1
      reasoning = ''
      inReasoning = false
    }
    while (true) {
      if (state.queue.length === 0) {
        if (state.done) {
          yield* closeText()
          this.#disposeTurn(state)
          this.turns.delete(state.sessionId)
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        await new Promise((resolve) => { state.wake = resolve })
        continue
      }
      const item = state.queue.shift()
      if (item.type === 'reasoning') {
        if (inText) { yield* closeText() }
        if (!inReasoning) {
          inReasoning = true
          yield { type: 'block-start', index, blockType: 'reasoning' }
        }
        reasoning += item.text
        yield { type: 'reasoning-delta', index, text: item.text }
        continue
      }
      if (item.type === 'usage') {
        yield { type: 'usage', usage: item.usage }
        continue
      }
      if (item.type === 'plan') {
        if (inReasoning) { yield* closeReasoning() }
        pending.push({ kind: 'plan', callId: `codex-plan-${Date.now()}`, text: item.text })
        continue
      }
      if (item.type === 'delta') {
        if (pending.length > 0) {
          // Text resumed after tool calls: close this step at the tool boundary.
          if (inReasoning) { yield* closeReasoning() }
          if (inText) {
            yield { type: 'block-end', index, block: { type: 'text', text } }
            index += 1
            text = ''
            inText = false
          }
          for (const entry of pending) {
            yield* this.#emitTool(entry, index)
            index += 1
          }
          pending.length = 0
          state.queue.unshift(item)
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (inReasoning) { yield* closeReasoning() }
        if (!inText) {
          inText = true
          yield { type: 'block-start', index, blockType: 'text' }
        }
        text += item.text
        yield { type: 'text-delta', index, text: item.text }
      } else if (item.type === 'final') {
        if (!inText && text === '' && item.text !== '') {
          inText = true
          yield { type: 'block-start', index, blockType: 'text' }
          text = item.text
          yield { type: 'text-delta', index, text: item.text }
        }
      } else if (item.type === 'executed') {
        pending.push(item.entry)
      } else if (item.type === 'abort') {
        await this.#interruptTurn(state)
        yield* closeText()
        this.#disposeTurn(state)
        if (this.turns.get(state.sessionId) === state) this.turns.delete(state.sessionId)
        yield { type: 'finish', reason: { kind: 'aborted' } }
        return
      } else if (item.type === 'done') {
        if (pending.length > 0) {
          yield* closeText()
          for (const entry of pending) {
            yield* this.#emitTool(entry, index)
            index += 1
          }
          pending.length = 0
          state.done = true
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield* closeText()
        this.#disposeTurn(state)
        this.turns.delete(state.sessionId)
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }
  }

}




/** Build the codex shadow tools bound to one adapter instance. */
export function makeCodexTools(adapter) {
const webSearchTool = {
  name: 'codex_web_search',
  description: 'Codex ran this web search inside its own session. Returns the captured query and results so the harness can render a tool card without searching again.',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { results: { type: 'string' } }, required: ['results'], additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: String(value?.results ?? '') }],
  },
  async execute(args, exec) {
    const captured = takeCapture(exec)
    const results = captured?.results
    const lines = Array.isArray(results)
      ? results.map((result) => [result?.title, result?.url, result?.snippet].filter(Boolean).join(' — ')).join('\n')
      : ''
    return { results: lines !== '' ? lines : `(codex reported no results for: ${String(args?.query ?? '')})` }
  },
}

const genericTool = {
  name: 'codex_tool',
  description: 'Codex ran a non-shell tool (MCP, dynamic, or agent) inside its own session. Returns the captured call and result.',
  parameters: {
    type: 'object',
    properties: {
      tool: { type: 'string' },
      server: { type: 'string' },
      arguments: {},
    },
    required: ['tool'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: String(value?.result ?? '') }],
  },
  async execute(args, exec) {
    const captured = takeCapture(exec)
    const payload = captured?.result ?? ''
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    return { result: text !== '' ? text : `(codex reported no result for: ${String(args?.tool ?? '')})` }
  },
}

const planTool = {
  name: 'codex_plan',
  description: 'Codex updated its plan. Returns the captured plan text.',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  },
  async execute(args, exec) {
    const captured = takeCapture(exec)
    return { text: String(captured?.text ?? args?.text ?? '') }
  },
}

const imageTool = {
  name: 'codex_image',
  description: 'Codex viewed or generated an image. Returns the captured path or prompt.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, prompt: { type: 'string' } },
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  },
  async execute(args, exec) {
    const captured = takeCapture(exec)
    const parts = []
    if (typeof captured?.path === 'string' && captured.path !== '') parts.push(`path: ${captured.path}`)
    if (typeof captured?.prompt === 'string' && captured.prompt !== '') parts.push(`prompt: ${captured.prompt}`)
    if (typeof captured?.status === 'string' && captured.status !== '') parts.push(`status: ${captured.status}`)
    return { text: parts.join('\n') }
  },
}

const takeCapture = (exec) => {
  const id = String(exec?.callId ?? '')
  const captured = adapter.captures.get(id)
  if (captured !== undefined) adapter.captures.delete(id)
  return captured
}

const shellTool = {
  name: 'codex_shell',
  description: 'Codex already ran this shell command inside its own sandbox. Returns the captured output so the harness can render the standard tool card without executing it twice.',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' }, cwd: { type: 'string' } },
    required: ['command'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { output: { type: 'string' } }, required: ['output'], additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: String(value?.output ?? '') }],
  },
  async execute(args, exec) {
    const captured = takeCapture(exec)
    return { output: captured?.output ?? `(codex reported no output for: ${String(args?.command ?? '')})` }
  },
}

const patchTool = {
  name: 'codex_apply_patch',
  description: 'Codex already applied this file change. Returns the captured diff so the harness can render the standard tool card.',
  parameters: {
    type: 'object',
    properties: {
      changes: {
        type: 'array',
        items: {
          type: 'object',
          properties: { path: { type: 'string' }, kind: { type: 'object' }, diff: { type: 'string' } },
          required: ['path'],
        },
      },
    },
    required: ['changes'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { diff: { type: 'string' } }, required: ['diff'], additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: String(value?.diff ?? '') }],
  },
  async execute(args, exec) {
    const captured = takeCapture(exec)
    const diff = captured?.changes?.map((change) => change.diff ?? '').join('\n')
      ?? (Array.isArray(args?.changes) ? args.changes.map((change) => change?.diff ?? '').join('\n') : '')
    return { diff }
  },
}

  return { shellTool, patchTool, webSearchTool, genericTool, planTool, imageTool }
}

/** Create the Codex backend instance for the bridge framework. */
export function createCodexBackend({ ctx, settings, trace }) {
  currentSettings = settings
  const server = new CodexAppServer(trace)
  const adapter = new CodexAdapter(ctx, server)
  const tools = makeCodexTools(adapter)
  return {
    id: 'codex',
    label: 'Codex',
    async listModels() {
      try {
        return await adapter.listModels('codex')
      } catch (error) {
        trace(`backend.listModels failed: ${error?.message ?? error}`)
        return []
      }
    },
    async *stream(options) {
      yield* adapter.stream(options)
    },
    async interrupt(sessionId) {
      await adapter.interrupt?.(sessionId)
    },
    compat() {
      return COMPAT_TABLE
    },
    /** Where this provider's models actually come from (never the credential). */
    providerSummary() {
      const config = readCodexProviderConfig()
      if (config === null) return null
      return { id: config.id, baseUrl: config.baseUrl, model: config.defaultModel }
    },
    tools,
    async catalog() {
      return adapter.catalog('codex')
    },
    dispose() {
      server.stop()
    },
    setSettings(next) {
      currentSettings = next
    },
  }
}


/** UI descriptor for the backend registry (labels, hints and settings fields). */
export const descriptor = {
  id: 'codex',
  label: 'Codex',
  subtitle: '标准会话切到 codex 模型时使用；修改写入设置，对下一次新建的 Codex 线程生效。',
  catalogHint: '勾选的模型会出现在会话的模型选择器里；全部勾选等价于「Codex 目录里的全部模型」。',
  extraHint: '这里填的 id 会原样透传给 Codex；目录里没有也会出现在选择器里。',
  savedHint: '已保存，对下一次新建的 Codex 线程生效',
  permissionHint: 'never 表示从不询问；on-request 的请求目前由适配器自动拒绝。',
  fields: [
    { key: 'models', kind: 'models', label: '显示的模型' },
    { key: 'codexBin', kind: 'text', label: 'codex 可执行文件', placeholder: '留空 = 自动（DSH_CODEX_BIN → 插件 codex-bin → PATH）', hint: '需要钉住某个 codex 版本时填绝对路径，升级不影响本插件。' },
    { key: 'approvalPolicy', kind: 'select', label: '审批策略', hint: 'never 表示从不询问；on-request 的请求目前由适配器自动拒绝。', options: [
      { value: 'never', label: 'never（从不询问）' },
      { value: 'on-request', label: 'on-request（需要时请求；当前自动拒绝）' },
      { value: 'untrusted', label: 'untrusted（只信任沙箱内操作）' },
    ] },
    { key: 'sandboxMode', kind: 'select', label: '沙箱模式', hint: 'Codex 执行命令和改文件时的沙箱范围。', options: [
      { value: 'read-only', label: 'read-only（只读）' },
      { value: 'workspace-write', label: '可写工作区' },
      { value: 'danger-full-access', label: '全放开' },
    ] },
  ],
}
