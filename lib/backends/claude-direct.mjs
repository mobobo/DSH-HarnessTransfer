/**
 * claude-direct — talks the Anthropic Messages API directly, mirroring the
 * request shape captured from Claude Code CLI 2.1.335 (see docs/PROTOCOL-claude.md):
 *
 *   POST {base}/v1/messages?beta=true
 *   authorization: Bearer <token>
 *   anthropic-beta: claude-code-20250219,interleaved-thinking-2025-05-14,
 *                   context-management-2025-06-27,per-turn-control-2026-07-01,
 *                   mid-conversation-tool-changes-2026-07-01,thinking
 *   system: text blocks, every stable block carries cache_control ephemeral
 *   tools:  no per-tool breakpoint (the system breakpoint already covers them)
 *   body:   max_tokens 128000, thinking {type:adaptive,display:omitted},
 *           output_config {effort}, context_management {clear_thinking},
 *           metadata.user_id {device_id,account_uuid,session_id}
 *
 * The breakpoint layout follows the CLI: the cached prefix is
 * tools → system → messages, so breakpoints sit at the end of system and at the
 * end of the newest user turn.
 */
import { createHash } from 'node:crypto'
import { hostname, userInfo } from 'node:os'

const DEFAULT_BASE = 'https://momoapi.asia'
const ANTHROPIC_VERSION = '2023-06-01'
const BETAS = [
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'per-turn-control-2026-07-01',
  'mid-conversation-tool-changes-2026-07-01',
  'thinking-token-count-2026-05-13',
  'advanced-tool-use-2025-11-20',
  'effort-2025-11-24',
].join(',')
const MAX_TOKENS = 128_000

const REASONING = {
  // Tiers verified against /v1/messages output_config.effort (no 'minimal', no 'ultra').
  efforts: [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'X-High' },
    { id: 'max', name: 'Max' },
  ],
  defaultEffort: 'medium',
}

export const descriptor = {
  id: 'claude-direct',
  label: 'Claude Direct',
  subtitle: '直连 Anthropic Messages 协议，请求形状对齐 Claude Code CLI（带 cache_control 断点），不经过 claude CLI。',
  catalogHint: '勾选的模型会出现在模型选择器里；目录来自 /v1/models。',
  extraHint: '目录外的模型 id 也可以填。',
  savedHint: '已保存，对下一次新建回合生效',
  fields: [
    { key: 'models', kind: 'models', label: '显示的模型' },
    { key: 'claudeDirectBaseUrl', kind: 'text', label: 'Anthropic 端点', placeholder: '例如 https://momoapi.asia', hint: '插件会拼 /v1/messages?beta=true。' },
    { key: 'claudeDirectApiKey', kind: 'password', label: 'API Key / Token', placeholder: '留空 = 读 ANTHROPIC_AUTH_TOKEN', hint: '只保存在本机设置文件里。' },
    {
      key: 'claudeDirectThinking',
      kind: 'select',
      label: '思考模式',
      hint: 'adaptive = 镜像 Claude Code（thinking.display=omitted，不回流思考文本）；off = 不发 thinking 字段。',
      options: [
        { value: 'adaptive', label: 'adaptive（镜像 CLI）' },
        { value: 'off', label: '关闭（不发 thinking）' },
      ],
    },
    {
      key: 'claudeDirectEffort',
      kind: 'select',
      label: '推理强度（output_config.effort）',
      hint: 'Claude Code 默认 medium；DSH 的思考强度开关会覆盖这里。',
      options: [
        { value: 'low', label: 'low' },
        { value: 'medium', label: 'medium（镜像 CLI）' },
        { value: 'high', label: 'high' },
        { value: 'xhigh', label: 'xhigh' },
        { value: 'max', label: 'max' },
      ],
    },
  ],
}

function apiKey(settings) {
  const own = typeof settings?.claudeDirectApiKey === 'string' ? settings.claudeDirectApiKey.trim() : ''
  if (own !== '') return own
  return (process.env.ANTHROPIC_AUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY ?? '').trim()
}

function baseUrl(settings) {
  const raw = typeof settings?.claudeDirectBaseUrl === 'string' && settings.claudeDirectBaseUrl.trim() !== ''
    ? settings.claudeDirectBaseUrl.trim()
    : DEFAULT_BASE
  return raw.replace(/\/+$/, '')
}

/** Stable per-machine id, mirrors the CLI's metadata.user_id.device_id. */
let cachedDeviceId = ''
function deviceId() {
  if (cachedDeviceId !== '') return cachedDeviceId
  let who = 'unknown'
  try { who = userInfo().username } catch { /* ignore */ }
  cachedDeviceId = createHash('sha256').update(`${hostname()}:${who}`).digest('hex')
  return cachedDeviceId
}

const EFFORT_IDS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

function effortOf(settings, options) {
  const fromOptions = typeof options?.reasoningEffort === 'string' ? options.reasoningEffort.trim().toLowerCase() : ''
  if (EFFORT_IDS.has(fromOptions)) return fromOptions
  if (fromOptions === 'minimal') return 'low'
  const fromSettings = typeof settings?.claudeDirectEffort === 'string' ? settings.claudeDirectEffort.trim().toLowerCase() : ''
  if (EFFORT_IDS.has(fromSettings)) return fromSettings
  return 'medium'
}

function textOf(content) {
  return (Array.isArray(content) ? content : []).map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
}

/** DSH messages -> Anthropic messages + system blocks. */
function toAnthropic(messages) {
  const system = []
  const out = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role
    const content = Array.isArray(message?.content) ? message.content : []
    if (role === 'system' || role === 'developer') {
      const text = textOf(content).trim()
      if (text !== '') system.push({ type: 'text', text })
      continue
    }
    if (role === 'user') {
      const blocks = content.map((b) => (typeof b === 'string' ? { type: 'text', text: b } : b?.type === 'text' ? { type: 'text', text: b.text } : undefined)).filter(Boolean)
      if (blocks.length > 0) out.push({ role: 'user', content: blocks })
      continue
    }
    if (role === 'assistant') {
      const blocks = []
      for (const b of content) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text !== '') blocks.push({ type: 'text', text: b.text })
        else if (b?.type === 'tool-call') {
          blocks.push({
            type: 'tool_use',
            id: String(b.id ?? b.callId ?? ''),
            name: String(b.name ?? ''),
            input: typeof b.arguments === 'string' ? safeJson(b.arguments) : (b.arguments ?? {}),
          })
        }
      }
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks })
      continue
    }
    if (role === 'tool') {
      const id = String(message?.toolCallId ?? message?.callId ?? message?.source?.callId ?? '')
      if (id === '') continue
      out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: textOf(content) }] })
    }
  }
  return { system, messages: out }
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return { arguments: text } }
}

function failure(message) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: message },
    { type: 'block-end', index: 0, block: { type: 'text', text: message } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

export function createClaudeDirectBackend() {
  return {
    id: 'claude-direct',
    label: 'Claude Direct',

    async listModels({ settings }) {
      const key = apiKey(settings)
      const response = await fetch(`${baseUrl(settings)}/v1/models`, {
        headers: key !== '' ? { 'x-api-key': key, authorization: `Bearer ${key}`, 'anthropic-version': ANTHROPIC_VERSION } : {},
      })
      if (!response.ok) throw new Error(`model list failed: HTTP ${response.status}`)
      const body = await response.json()
      const rows = Array.isArray(body?.data) ? body.data : []
      return rows.map((row) => String(row?.id ?? '')).filter((id) => id !== '').map((id) => ({ id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 200_000 }, reasoning: REASONING }))
    },

    async *stream(options, { settings }) {
      const key = apiKey(settings)
      if (key === '') { yield* failure('Claude Direct 未配置 API Key'); return }
      const { system, messages } = toAnthropic(options?.messages)
      // Loop-built requests carry the prompt as a leading system message; the
      // `system` slot is only used by direct one-shot callers (title providers).
      const oneShot = typeof options?.system === 'string' ? options.system.trim() : ''
      if (oneShot !== '') system.unshift({ type: 'text', text: oneShot })
      // Breakpoint layout copied from Claude Code: cached prefix is
      // tools → system → messages, so every stable system block is a breakpoint
      // and tools need none.
      for (const block of system) block.cache_control = { type: 'ephemeral' }
      const tools = (Array.isArray(options?.tools) ? options.tools : []).map((tool) => ({
        name: String(tool?.name ?? ''),
        description: String(tool?.description ?? ''),
        input_schema: tool?.parameters ?? { type: 'object', properties: {} },
      }))
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')
      if (lastUser !== undefined && Array.isArray(lastUser.content) && lastUser.content.length > 0) {
        lastUser.content[lastUser.content.length - 1].cache_control = { type: 'ephemeral' }
      }
      const sessionId = String(options?.sessionId ?? '')
      const body = {
        model: String(options?.model ?? ''),
        max_tokens: Number(options?.maxTokens ?? MAX_TOKENS),
        messages,
        metadata: { user_id: JSON.stringify({ device_id: deviceId(), account_uuid: '', session_id: sessionId }) },
        stream: true,
      }
      if (system.length > 0) body.system = system
      if (tools.length > 0) body.tools = tools
      const thinking = String(settings?.claudeDirectThinking ?? 'adaptive').trim().toLowerCase()
      if (thinking !== 'off') body.thinking = { type: 'adaptive', display: 'omitted' }
      body.context_management = { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] }
      body.output_config = { effort: effortOf(settings, options) }

      let response
      try {
        response = await fetch(`${baseUrl(settings)}/v1/messages?beta=true`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${key}`,
            'x-api-key': key,
            'anthropic-version': ANTHROPIC_VERSION,
            'anthropic-beta': BETAS,
            accept: 'text/event-stream',
          },
          body: JSON.stringify(body),
          signal: options?.signal,
        })
      } catch (error) { yield* failure(`Claude Direct 请求失败：${String(error?.message ?? error)}`); return }
      if (!response.ok || response.body === null) {
        const text = await response.text().catch(() => '')
        yield* failure(`Claude Direct HTTP ${response.status}：${text.slice(0, 400)}`)
        return
      }

      let buffer = ''
      let index = 0
      let text = ''
      let inText = false
      const blocks = new Map()
      let sawTool = false
      const decoder = new TextDecoder()
      const reader = response.body.getReader()
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let newline
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            if (!line.startsWith('data:')) continue
            const raw = line.slice(5).trim()
            if (raw === '' || raw === '[DONE]') continue
            let event
            try { event = JSON.parse(raw) } catch { continue }
            const type = String(event.type ?? '')
            if (type === 'message_start' && event.message?.usage) {
              const usage = event.message.usage
              yield {
                type: 'usage',
                usage: {
                  inputTokens: Number(usage.input_tokens ?? 0),
                  outputTokens: 0,
                  cacheReadTokens: Number(usage.cache_read_input_tokens ?? 0),
                  cacheWriteTokens: Number(usage.cache_creation_input_tokens ?? 0),
                },
              }
            } else if (type === 'content_block_start') {
              const block = event.content_block ?? {}
              blocks.set(event.index, { type: block.type, id: block.id, name: block.name, json: '' })
            } else if (type === 'content_block_delta') {
              const delta = event.delta ?? {}
              if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
                text += delta.text
                yield { type: 'text-delta', index, text: delta.text }
              } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                yield { type: 'reasoning-delta', index, text: delta.thinking }
              } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                const entry = blocks.get(event.index)
                if (entry !== undefined) entry.json += delta.partial_json
              }
            } else if (type === 'content_block_stop') {
              const entry = blocks.get(event.index)
              if (entry?.type === 'tool_use') {
                sawTool = true
                const id = String(entry.id ?? '')
                const args = entry.json !== '' ? entry.json : '{}'
                yield { type: 'block-start', index, blockType: 'tool-call' }
                yield { type: 'tool-call-delta', index, id, name: String(entry.name ?? ''), argumentsDelta: args }
                yield { type: 'block-end', index, block: { type: 'tool-call', id, name: String(entry.name ?? ''), arguments: args } }
                index += 1
              }
            } else if (type === 'message_delta' && event.usage) {
              yield { type: 'usage', usage: { inputTokens: 0, outputTokens: Number(event.usage.output_tokens ?? 0), cacheReadTokens: 0 } }
            }
          }
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
      if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: sawTool ? 'tool-calls' : 'stop' } }
    },
  }
}

export const claudeDirectBackend = createClaudeDirectBackend()
