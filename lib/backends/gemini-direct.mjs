/**
 * gemini-direct — talks the Gemini native API directly
 * (`/v1beta/models/<id>:streamGenerateContent?alt=sse`) with function
 * declarations, the same protocol agy uses, so Gemini tools keep working
 * without any CLI in the middle.
 */
const DEFAULT_BASE = 'https://momoapi.asia'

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
  id: 'gemini-direct',
  label: 'Gemini Direct',
  subtitle: '直连 Gemini 原生协议（streamGenerateContent + functionDeclarations），不经过 CLI。',
  catalogHint: '勾选的模型会出现在模型选择器里；目录来自 /v1beta/models。',
  extraHint: '目录外的模型 id 也可以填。',
  savedHint: '已保存，对下一次新建回合生效',
  fields: [
    { key: 'models', kind: 'models', label: '显示的模型' },
    { key: 'geminiDirectBaseUrl', kind: 'text', label: 'Gemini 端点', placeholder: '例如 https://momoapi.asia', hint: '不带 /v1beta；插件会拼 /v1beta/models/...' },
    { key: 'geminiDirectApiKey', kind: 'password', label: 'Gemini API Key', placeholder: '留空 = 读 GEMINI_API_KEY', hint: '只保存在本机设置文件里。' },
  ],
}

function apiKey(settings) {
  const own = typeof settings?.geminiDirectApiKey === 'string' ? settings.geminiDirectApiKey.trim() : ''
  if (own !== '') return own
  return (process.env.GEMINI_API_KEY ?? '').trim()
}

function baseUrl(settings) {
  const raw = typeof settings?.geminiDirectBaseUrl === 'string' && settings.geminiDirectBaseUrl.trim() !== ''
    ? settings.geminiDirectBaseUrl.trim()
    : DEFAULT_BASE
  return raw.replace(/\/+$/, '')
}

/** JSON Schema -> Gemini Schema (uppercase type names). */
function toGeminiSchema(schema) {
  if (schema === null || typeof schema !== 'object') return schema
  const out = {}
  if (typeof schema.type === 'string') out.type = schema.type.toUpperCase()
  if (schema.description !== undefined) out.description = schema.description
  if (schema.enum !== undefined) out.enum = schema.enum
  if (schema.properties !== undefined) {
    out.properties = {}
    for (const [key, value] of Object.entries(schema.properties)) out.properties[key] = toGeminiSchema(value)
  }
  if (schema.required !== undefined) out.required = schema.required
  if (schema.items !== undefined) out.items = toGeminiSchema(schema.items)
  return out
}

/** DSH messages -> Gemini contents. */
function toContents(messages) {
  const contents = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role
    const content = Array.isArray(message?.content) ? message.content : []
    if (role === 'system' || role === 'developer') continue
    if (role === 'user') {
      const parts = content.map((b) => (typeof b === 'string' ? { text: b } : b?.type === 'text' ? { text: b.text } : undefined)).filter(Boolean)
      if (parts.length > 0) contents.push({ role: 'user', parts })
      continue
    }
    if (role === 'assistant') {
      const parts = []
      for (const b of content) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text !== '') parts.push({ text: b.text })
        else if (b?.type === 'tool-call') parts.push({ functionCall: { name: String(b.name ?? ''), args: typeof b.arguments === 'string' ? safeJson(b.arguments) : (b.arguments ?? {}) } })
      }
      if (parts.length > 0) contents.push({ role: 'model', parts })
      continue
    }
    if (role === 'tool') {
      const name = String(message?.toolName ?? message?.name ?? message?.source?.tool ?? 'tool')
      const text = content.map((b) => (typeof b === 'string' ? b : b?.text ?? b?.output ?? '')).join('\n')
      contents.push({ role: 'user', parts: [{ functionResponse: { name, response: { result: text } } }] })
    }
  }
  return contents
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return { arguments: text } }
}

function systemText(messages) {
  const parts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'system' && message?.role !== 'developer') continue
    const content = Array.isArray(message?.content) ? message.content : []
    const text = content.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n').trim()
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}

function failure(message) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: message },
    { type: 'block-end', index: 0, block: { type: 'text', text: message } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

export function createGeminiDirectBackend() {
  return {
    id: 'gemini-direct',
    label: 'Gemini Direct',

    async listModels({ settings }) {
      const key = apiKey(settings)
      const response = await fetch(`${baseUrl(settings)}/v1beta/models`, { headers: key !== '' ? { 'x-goog-api-key': key } : {} })
      if (!response.ok) throw new Error(`model list failed: HTTP ${response.status}`)
      const body = await response.json()
      const rows = Array.isArray(body?.models) ? body.models : []
      return rows
        .map((row) => String(row?.name ?? '').replace(/^models\//, ''))
        .filter((id) => id !== '')
        .map((id) => ({ id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 1_000_000 }, reasoning: REASONING }))
    },

    async *stream(options, { settings }) {
      const key = apiKey(settings)
      if (key === '') { yield* failure('Gemini Direct 未配置 API Key'); return }
      const model = String(options?.model ?? '')
      const tools = Array.isArray(options?.tools) ? options.tools : []
      const body = { contents: toContents(options?.messages) }
      const oneShot = typeof options?.system === 'string' ? options.system.trim() : ''
      const system = [systemText(options?.messages), oneShot].filter((part) => part !== '').join('\n\n')
      if (system !== '') body.systemInstruction = { parts: [{ text: system }] }
      if (tools.length > 0) {
        body.tools = [{ functionDeclarations: tools.map((tool) => ({ name: String(tool?.name ?? ''), description: String(tool?.description ?? ''), parameters: toGeminiSchema(tool?.parameters ?? { type: 'object', properties: {} }) })) }]
      }
      const effort = typeof options?.reasoningEffort === 'string' ? options.reasoningEffort : ''
      if (effort !== '') body.generationConfig = { thinkingConfig: { thinkingLevel: effort } }

      let response
      try {
        response = await fetch(`${baseUrl(settings)}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key, accept: 'text/event-stream' },
          body: JSON.stringify(body),
          signal: options?.signal,
        })
      } catch (error) { yield* failure(`Gemini Direct 请求失败：${String(error?.message ?? error)}`); return }
      if (!response.ok || response.body === null) {
        const text = await response.text().catch(() => '')
        yield* failure(`Gemini Direct HTTP ${response.status}：${text.slice(0, 400)}`)
        return
      }

      let buffer = ''
      let index = 0
      let text = ''
      let inText = false
      let sawTool = false
      const pending = []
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
            const usage = event?.usageMetadata
            if (usage !== undefined) {
              yield {
                type: 'usage',
                usage: {
                  inputTokens: Number(usage.promptTokenCount ?? 0),
                  outputTokens: Number(usage.candidatesTokenCount ?? 0),
                  cacheReadTokens: Number(usage.cachedContentTokenCount ?? 0),
                },
              }
            }
            const parts = event?.candidates?.[0]?.content?.parts ?? []
            for (const part of parts) {
              if (typeof part?.text === 'string' && part.text !== '') {
                if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
                text += part.text
                yield { type: 'text-delta', index, text: part.text }
              } else if (part?.functionCall !== undefined) {
                // momo splits one functionCall into fragments: the first part
                // carries the name, later parts carry `{arguments: "<fragment>"}`.
                const call = part.functionCall
                const name = typeof call.name === 'string' ? call.name : ''
                if (name !== '') {
                  pending.push({ name, args: call.args ?? {}, raw: '' })
                } else if (pending.length > 0) {
                  const fragment = call.args?.arguments
                  if (typeof fragment === 'string') pending[pending.length - 1].raw += fragment
                }
              }
            }
          }
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
      if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
      for (const call of pending) {
        let args
        if (call.raw !== '') {
          try { args = JSON.parse(call.raw) } catch { args = call.args }
        } else {
          args = call.args
        }
        const id = `gemini-call-${index}-${Date.now()}`
        const payload = JSON.stringify(args ?? {})
        sawTool = true
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: payload }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: payload } }
        index += 1
      }
      yield { type: 'finish', reason: { kind: sawTool ? 'tool-calls' : 'stop' } }
    },
  }
}

export const geminiDirectBackend = createGeminiDirectBackend()
