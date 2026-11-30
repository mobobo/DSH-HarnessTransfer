/**
 * Backend framework: one LLM adapter, many agent backends.
 *
 * A backend implements:
 *   id: string                     stable backend id (e.g. 'codex')
 *   label: string                  display name
 *   providerId(settings): string   DSH provider id
 *   listModels({ settings })       Promise<ModelInfo[]>  (DSH model directory entries)
 *   stream(options, env)           AsyncIterable<StreamChunk>
 *   interrupt?(sessionId)          stop the in-flight turn
 *   compat(): CompatTableRow[]     field/type compatibility report for the settings UI
 *
 * The framework owns: DSH adapter registration, provider naming, model
 * metadata passthrough, settings/compat routes, and shadow-tool registration.
 */

export function defineBackend(backend) {
  for (const field of ['id', 'label', 'listModels', 'stream']) {
    if (backend?.[field] === undefined) throw new Error(`backend is missing "${field}"`)
  }
  return backend
}

/** First non-empty string among candidates (field-level compatibility helper). */
export function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value !== '') return value
  return ''
}

/** Render an unknown tool result (string, array, content items, object) as text. */
export function stringifyResult(value) {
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
