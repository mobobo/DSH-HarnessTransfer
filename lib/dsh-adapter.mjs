/**
 * DSH-facing middle layer.
 *
 * Backends speak bridge events (DSH StreamChunk-shaped). This layer is the only
 * place that knows about the running DSH version: it detects capabilities,
 * normalizes model metadata, and sanitizes/degrade block streams so a backend
 * never has to care whether the installed DSH supports reasoning blocks,
 * unknown block types, or new finish reasons.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homeDir } from './platform.mjs'

/**
 * Candidate `package.json` locations for the *running* dsh.
 *
 * `DSH_INSTALL_DIR` is the reliable one for a profile-launched Harness, but in a
 * packaged app it points inside `app.asar`, and only Electron's patched `fs` can
 * read it — which is exactly the case here, so it must stay first.
 */
function argvCandidates() {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry === '') return []
  const candidates = []
  let dir = dirname(entry)
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return candidates
}

const VERSION_PATHS = [
  // A profile-launched Harness exports the install directory of the running dsh.
  process.env.DSH_INSTALL_DIR === undefined ? undefined : join(process.env.DSH_INSTALL_DIR, 'package.json'),
  join(homeDir(), '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  // Windows: npm global prefix.
  join(homeDir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  '/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json',
  '/usr/lib/node_modules/@deepseek-ai/dsh/package.json',
].filter((path) => typeof path === 'string')

let versionCache
/** Best-effort running DSH version; undefined when the install path is unknown. */
export function detectDshVersion() {
  if (versionCache !== undefined) return versionCache
  for (const path of [...VERSION_PATHS, ...argvCandidates()]) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed?.version === 'string') {
        versionCache = parsed.version
        return versionCache
      }
    } catch {
      /* try next path */
    }
  }
  versionCache = undefined
  return undefined
}

const BLOCK_TYPES = new Set(['text', 'reasoning', 'tool-call', 'image', 'file'])
const FINISH_KINDS = new Set(['stop', 'tool-calls', 'max-tokens', 'aborted', 'error'])

/**
 * Capability table for the installed DSH. Unknown versions keep the safe set:
 * no reasoning blocks, no exotic block types, stop/tool-calls finishes only.
 */
export function dshCapabilities(version = detectDshVersion()) {
  const known = typeof version === 'string' && /^\d/.test(version)
  const [major = 0, minor = 0] = known ? version.split('.').map((part) => Number.parseInt(part, 10) || 0) : [0, 0]
  const atLeast = (a, b) => major > a || (major === a && minor >= b)
  return {
    version: version ?? 'unknown',
    known,
    reasoning: known ? atLeast(0, 2) : false,
    blockTypes: known && atLeast(0, 2) ? BLOCK_TYPES : new Set(['text', 'tool-call']),
    finishKinds: FINISH_KINDS,
    modelMetadata: {
      requiresProvider: true,
      requiresName: true,
      context: known && atLeast(0, 2),
    },
  }
}

/** Normalize one backend model entry into DSH's exact-model metadata. */
export function normalizeModelInfo(providerId, entry, capabilities) {
  const id = typeof entry?.id === 'string' && entry.id !== '' ? entry.id : undefined
  if (id === undefined) return undefined
  const model = {
    provider: typeof entry.provider === 'string' && entry.provider !== '' ? entry.provider : providerId,
    id,
    name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
  }
  if (typeof entry.description === 'string' && entry.description !== '') model.description = entry.description
  if (Array.isArray(entry.inputModalities)) model.inputModalities = entry.inputModalities
  if (entry.reasoning !== undefined && capabilities.reasoning !== false) model.reasoning = entry.reasoning
  // Context capacity is additive metadata: an older DSH ignores it, while a DSH
  // that supports it *requires* it to switch models (its compaction policy reads
  // `context.contextWindow` and refuses the switch when it is missing). Never
  // gate it on a version probe — inside a packaged app the probe can fail.
  // Fallback capacity: DSH refuses a model switch when compaction cannot read a
  // context window, and some CLI catalogs omit it (e.g. codex `max_input_tokens`
  // is missing for provider-only models). A conservative default keeps the
  // switch working; compaction just runs a bit earlier than strictly necessary.
  if (entry.context !== undefined) model.context = entry.context
  else model.context = { contextWindow: DEFAULT_CONTEXT_WINDOW }
  return model
}

/** Conservative context capacity used when a backend cannot report one. */
const DEFAULT_CONTEXT_WINDOW = 200_000

/** Convert one backend chunk into a chunk the installed DSH accepts. */
function sanitizeChunk(chunk, capabilities, state) {
  if (chunk === null || typeof chunk !== 'object') return []
  switch (chunk.type) {
    case 'block-start': {
      let blockType = chunk.blockType
      if (!capabilities.blockTypes.has(blockType)) blockType = 'text'
      if (blockType === 'reasoning' && !capabilities.reasoning) blockType = 'text'
      state.open.add(chunk.index)
      return [{ ...chunk, blockType }]
    }
    case 'reasoning-delta': {
      if (capabilities.reasoning) return [chunk]
      return [{ type: 'text-delta', index: chunk.index, text: chunk.text }]
    }
    case 'text-delta':
    case 'tool-call-delta':
      return [chunk]
    case 'block-end': {
      state.open.delete(chunk.index)
      const block = chunk.block ?? {}
      let type = block.type
      if (!capabilities.blockTypes.has(type)) type = 'text'
      if (type === 'reasoning' && !capabilities.reasoning) type = 'text'
      return [{ ...chunk, block: { ...block, type } }]
    }
    case 'finish': {
      const kind = chunk.reason?.kind
      const reason = capabilities.finishKinds.has(kind) ? chunk.reason : { kind: 'stop' }
      return [{ ...chunk, reason }]
    }
    case 'usage':
      return capabilities.known ? [chunk] : []
    default:
      return []
  }
}

/** Create the DSH-facing adapter around one backend. */
export function createDshAdapter({ provider, backend, ctx, settings }) {
  const capabilities = dshCapabilities()
  // `settings` may be a getter so a settings-page save takes effect on the next
  // turn without restarting DSH (index.mjs reassigns its snapshot object).
  const readSettings = () => (typeof settings === 'function' ? settings() : settings)
  return {
    capabilities,
    providerInfo: () => ({ id: provider, name: backend.label }),
    async listModels(providerId) {
      const models = (await backend.listModels({ settings: readSettings() })) ?? []
      return models
        .map((entry) => normalizeModelInfo(providerId ?? provider, entry, capabilities))
        .filter((entry) => entry !== undefined)
    },
    async resolveModel(providerId, model) {
      const models = await this.listModels(providerId).catch(() => [])
      return models.find((entry) => entry.id === model) ?? { provider: providerId ?? provider, id: model, name: model }
    },
    async prepareCall(providerId, model) {
      const resolved = await this.resolveModel(providerId, model)
      return { model: resolved, stream: (options) => this.stream(options) }
    },
    providerRetryPolicy() {
      return typeof backend.retryPolicy === 'function' ? backend.retryPolicy() : undefined
    },
    imageRequestPricing() {
      return undefined
    },
    imageRequestTarget() {
      return undefined
    },
    async *stream(options) {
      const state = { open: new Set() }
      for await (const chunk of backend.stream(options, { ctx, settings: readSettings() })) {
        for (const sanitized of sanitizeChunk(chunk, capabilities, state)) yield sanitized
      }
      for (const index of state.open) {
        yield { type: 'block-end', index, block: { type: 'text', text: '' } }
      }
    },
  }
}

/** Test seam: capability-driven sanitizers without a running backend. */
export const __test = { sanitizeChunk, dshCapabilities, normalizeModelInfo }
