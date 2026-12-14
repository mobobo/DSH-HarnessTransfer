/**
 * codex-direct — a bypass that speaks the OpenAI Responses protocol directly,
 * shaping requests like the Codex CLI does (developer instructions + input
 * items + function tools + prompt_cache_key + store=false) without spawning any
 * CLI. Tool calls are executed by DSH itself: function_call items in the
 * request history are replayed with their function_call_output results.
 */
import { spawn } from 'node:child_process'

const DEFAULT_BASE = 'https://momoapi.asia/v1'

/** UI descriptor for the backend registry. */
const REASONING = {
  // Tiers verified against /v1/responses: 'ultra' is rejected, 'max' is the top.
  efforts: [
    { id: 'none', name: 'None' },
    { id: 'minimal', name: 'Minimal' },
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'X-High' },
    { id: 'max', name: 'Max' },
  ],
  defaultEffort: 'medium',
}

export const descriptor = {
  id: 'codex-direct',
  label: 'Codex Direct',
  subtitle: '旁路：不经过 codex CLI，直接以 Responses 协议向 provider 发请求（请求形状对齐 codex）。',
  catalogHint: '勾选的模型会出现在模型选择器里；该后端只列出 gpt-* 模型。',
  extraHint: '目录外的模型 id 也可以填，按原样透传。',
  savedHint: '已保存，对下一次新建回合生效',
  fields: [
    { key: 'models', kind: 'models', label: '显示的模型' },
    { key: 'codexDirectBaseUrl', kind: 'text', label: 'Responses 端点', placeholder: '例如 https://momoapi.asia/v1', hint: '指向 OpenAI 兼容的 /v1（必须支持 /responses）。' },
    { key: 'codexDirectApiKey', kind: 'password', label: 'API Key', placeholder: '留空 = 读环境变量 MOMO_DSH_API_KEY', hint: '只保存在本机设置文件里。' },
  ],
}

function apiKey(settings) {
  const own = typeof settings?.codexDirectApiKey === 'string' ? settings.codexDirectApiKey.trim() : ''
  if (own !== '') return own
  return (process.env.MOMO_DSH_API_KEY ?? process.env.OPENAI_API_KEY ?? '').trim()
}

function baseUrl(settings) {
  const raw = typeof settings?.codexDirectBaseUrl === 'string' && settings.codexDirectBaseUrl.trim() !== ''
    ? settings.codexDirectBaseUrl.trim()
    : DEFAULT_BASE
  return raw.replace(/\/+$/, '')
}

/** Request messages -> Responses input items (codex-compatible ordering). */
function toInput(messages) {
  const items = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role
    const content = Array.isArray(message?.content) ? message.content : []
    if (role === 'system' || role === 'developer') {
      const text = content.map((block) => (typeof block === 'string' ? block : block?.text ?? '')).filter(Boolean).join('\n')
      if (text !== '') items.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
      continue
    }
    if (role === 'user') {
      const parts = content.map((block) => {
        if (typeof block === 'string') return { type: 'input_text', text: block }
        if (block?.type === 'text' && typeof block.text === 'string') return { type: 'input_text', text: block.text }
        return undefined
      }).filter(Boolean)
      if (parts.length > 0) items.push({ type: 'message', role: 'user', content: parts })
      continue
    }
    if (role === 'assistant') {
      const texts = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text)
      const calls = content.filter((b) => b?.type === 'tool-call')
      if (texts.length > 0) {
        items.push({ type: 'message', role: 'assistant', content: texts.map((text) => ({ type: 'output_text', text })) })
      }
      for (const call of calls) {
        items.push({
          type: 'function_call',
          call_id: String(call.id ?? call.callId ?? ''),
          name: String(call.name ?? ''),
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
        })
      }
      continue
    }
    if (role === 'tool') {
      const callId = String(message?.toolCallId ?? message?.callId ?? message?.source?.callId ?? '')
      const output = content.map((block) => (typeof block === 'string' ? block : block?.text ?? block?.output ?? '')).join('\n')
      if (callId !== '') items.push({ type: 'function_call_output', call_id: callId, output })
    }
  }
  return items
}

/** DSH tool schemas -> Responses function tools. */
function toTools(tools) {
  return (Array.isArray(tools) ? tools : []).map((tool) => ({
    type: 'function',
    name: String(tool?.name ?? ''),
    description: String(tool?.description ?? ''),
    parameters: tool?.parameters ?? { type: 'object', properties: {} },
    strict: false,
  }))
}

function failure(message) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: message },
    { type: 'block-end', index: 0, block: { type: 'text', text: message } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Parse one SSE line into {event,data}. */
function parseEvent(line) {
  if (!line.startsWith('data:')) return undefined
  const raw = line.slice(5).trim()
  if (raw === '' || raw === '[DONE]') return undefined
  try { return JSON.parse(raw) } catch { return undefined }
}

export function createCodexDirectBackend() {
  return {
    id: 'codex-direct',
    label: 'Codex Direct',

    async listModels({ settings }) {
      const key = apiKey(settings)
      const response = await fetch(`${baseUrl(settings)}/models`, { headers: key !== '' ? { authorization: `Bearer ${key}` } : {} })
      if (!response.ok) throw new Error(`model list failed: HTTP ${response.status}`)
      const body = await response.json()
      const rows = Array.isArray(body?.data) ? body.data : []
      return rows
        .filter((row) => /^gpt-/.test(String(row?.id ?? '')))
        .map((row) => {
          // 网关 /models 会报每个模型的真实窗口（gpt-6.2-sol-azure = 1,050,000）。
          // 写死 200_000 会让 DSH 的 compaction 阈值（thresholdRatio 0.6 × 窗口）
          // 低于会话固定开销（工具 schema ≈88K + 注入提醒 ≈27K），压缩完仍超阈值，
          // 于是每步都触发压缩、摘要越压越大，直到 "summary is not smaller than
          // the shadowed content"。取不到才回退 200_000。
          const window = Number(row?.max_input_tokens)
          const contextWindow = Number.isInteger(window) && window > 0 ? window : 200_000
          return { id: String(row.id), name: String(row.id), inputModalities: ['text'], context: { contextWindow }, reasoning: REASONING }
        })
    },

    async *stream(options, { settings }) {
      const key = apiKey(settings)
      if (key === '') {
        yield* failure('Codex Direct 未配置 API Key')
        return
      }
      const tools = toTools(options?.tools)
      const input = toInput(options?.messages)
      const oneShot = typeof options?.system === 'string' ? options.system.trim() : ''
      if (oneShot !== '') input.unshift({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: oneShot }] })
      const body = {
        model: String(options?.model ?? ''),
        input,
        stream: true,
        store: false,
        prompt_cache_key: String(options?.sessionId ?? ''),
      }
      if (tools.length > 0) {
        body.tools = tools
        body.tool_choice = 'auto'
        body.parallel_tool_calls = true
      }
      // Codex CLI always asks for a reasoning summary and for encrypted
      // reasoning payloads (store:false means the chain is not kept upstream).
      body.include = ['reasoning.encrypted_content']
      const effort = typeof options?.reasoningEffort === 'string' ? options.reasoningEffort : ''
      body.reasoning = effort !== '' ? { effort, summary: 'auto' } : { summary: 'auto' }

      let response
      try {
        response = await fetch(`${baseUrl(settings)}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, accept: 'text/event-stream' },
          body: JSON.stringify(body),
          signal: options?.signal,
        })
      } catch (error) {
        yield* failure(`Codex Direct 请求失败：${String(error?.message ?? error)}`)
        return
      }
      if (!response.ok || response.body === null) {
        const text = await response.text().catch(() => '')
        yield* failure(`Codex Direct HTTP ${response.status}：${text.slice(0, 400)}`)
        return
      }

      let buffer = ''
      let index = 0
      let text = ''
      let inText = false
      let sawText = false
      const calls = new Map()
      const finished = []

      const decoder = new TextDecoder()
      const reader = response.body.getReader()
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let newline
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trimEnd()
            buffer = buffer.slice(newline + 1)
            const event = parseEvent(line)
            if (event === undefined) continue
            const type = String(event.type ?? '')
            if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
              if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
              text += event.delta
              sawText = true
              yield { type: 'text-delta', index, text: event.delta }
            } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
              if (typeof event.delta === 'string' && event.delta !== '') {
                yield { type: 'reasoning-delta', index, text: event.delta }
              }
            } else if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
              const id = String(event.item.call_id ?? event.item.id ?? '')
              calls.set(id, { name: String(event.item.name ?? ''), arguments: '', index })
            } else if (type === 'response.function_call_arguments.delta') {
              const id = String(event.call_id ?? '')
              const entry = calls.get(id)
              if (entry !== undefined) {
                entry.arguments += String(event.delta ?? '')
                yield { type: 'tool-call-delta', index: entry.index, id, name: entry.name, argumentsDelta: String(event.delta ?? '') }
              }
            } else if (type === 'response.output_item.done' && event.item?.type === 'function_call') {
              const id = String(event.item.call_id ?? event.item.id ?? '')
              const entry = calls.get(id) ?? { name: String(event.item.name ?? ''), arguments: '', index }
              const args = typeof event.item.arguments === 'string' ? event.item.arguments : entry.arguments
              finished.push({ id, name: entry.name || String(event.item.name ?? ''), arguments: args })
              yield { type: 'block-start', index: entry.index, blockType: 'tool-call' }
              yield { type: 'block-end', index: entry.index, block: { type: 'tool-call', id, name: entry.name || String(event.item.name ?? ''), arguments: args } }
              index += 1
            } else if (type === 'response.completed' && event.response?.usage) {
              const usage = event.response.usage
              yield {
                type: 'usage',
                usage: {
                  inputTokens: Number(usage.input_tokens ?? 0),
                  outputTokens: Number(usage.output_tokens ?? 0),
                  cacheReadTokens: Number(usage.input_tokens_details?.cached_tokens ?? 0),
                },
              }
            }
          }
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
      if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: finished.length > 0 ? 'tool-calls' : 'stop' } }
    },
  }
}

export const codexDirectBackend = createCodexDirectBackend()
