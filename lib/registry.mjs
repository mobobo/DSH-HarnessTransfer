/**
 * Backend registry: the single place that knows which harnesses are mounted and
 * how their settings should be rendered.
 *
 * A backend module exports `descriptor`:
 *   { id, label, subtitle, savedHint, catalogHint, extraHint, fields: [...] }
 * where each field is one of:
 *   { key: 'models', kind: 'models', label, hint }              model allow-list picker
 *   { key, kind: 'text' | 'password', label, placeholder, hint }
 *   { key, kind: 'select', label, hint, options: [{ value, label }] }
 *
 * Mounts register themselves here; the client reads `/api/codex-llm/backends`
 * and renders whatever this registry reports — adding a harness never touches
 * the UI code.
 */

/** backendId -> descriptor of a mounted instance. */
export const mounted = new Map()

export function registerMount(descriptor) {
  if (descriptor === null || typeof descriptor !== 'object' || typeof descriptor.id !== 'string') return
  mounted.set(descriptor.id, descriptor)
}

export function unregisterMount(id) {
  mounted.delete(id)
}

export function listMounts() {
  return [...mounted.values()]
}


let routesFlag = false
export function routesRegistered() { return routesFlag }
export function markRoutesRegistered() { routesFlag = true }
