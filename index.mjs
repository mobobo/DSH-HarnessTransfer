/**
 * dsh-codex-llm — pluggable agent-CLI bridge for DSH.
 *
 * DSH only ever sees one LLM adapter per configured provider. The concrete
 * agent CLI (codex, claude-code, or a future backend) lives behind the backend
 * contract in `lib/framework.mjs`; switching backends is a config change.
 *
 * The plugin may be mounted more than once (one row per backend), so every
 * piece of mutable state below lives in the `apply()` closure: two instances
 * share this module instance, and module-level "current settings" would make
 * the two settings pages overwrite each other.
 */
import z from '@deepseek-ai/schemastery'
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createDshAdapter, detectDshVersion, dshCapabilities } from './lib/dsh-adapter.mjs'
import { claudeCodeBackend, makeClaudeTools } from './lib/backends/claude-code.mjs'
import { createAntigravityBackend, makeAntigravityTools } from './lib/backends/antigravity.mjs'
import { descriptor as codexDescriptor } from './lib/backends/codex.mjs'
import { descriptor as claudeDescriptor } from './lib/backends/claude-code.mjs'
import { descriptor as antigravityDescriptor } from './lib/backends/antigravity.mjs'
import { registerMount, unregisterMount, listMounts, markRoutesRegistered, routesRegistered } from './lib/registry.mjs'
import { createCodexBackend } from './lib/backends/codex.mjs'
import { codexDirectBackend, descriptor as codexDirectDescriptor } from './lib/backends/codex-direct.mjs'
import { geminiDirectBackend, descriptor as geminiDirectDescriptor } from './lib/backends/gemini-direct.mjs'
import { claudeDirectBackend, descriptor as claudeDirectDescriptor } from './lib/backends/claude-direct.mjs'
import { homeDir, traceFile } from './lib/platform.mjs'

const TRACE = traceFile()
const trace = (line) => {
  try { appendFileSync(TRACE, `${new Date().toISOString()} pid=${process.pid} ${line}\n`) } catch { /* ignore */ }
}

export const name = 'dsh-codex-llm'
export const inject = ['llm', 'tools', 'settings', 'connection', 'sessions']

export const Config = z.object({
  backend: z.union(['codex', 'claude-code', 'antigravity', 'codex-direct', 'gemini-direct', 'claude-direct']).default('codex').description('后端：codex / claude-code / antigravity（CLI 模式）或 codex-direct / gemini-direct / claude-direct（原生协议直连）'),
  models: z.string().default('').description('要显示的模型 id，逗号分隔；留空显示后端目录里的全部模型'),
  codexBin: z.string().default('').description('codex 可执行文件路径；留空按 DSH_CODEX_BIN → 插件 codex-bin → PATH（codex 后端）'),
  approvalPolicy: z.union(['never', 'on-request', 'untrusted']).default('never')
    .description('Codex 无人值守审批策略：never 从不询问；on-request 需要时请求（目前会自动拒绝）；untrusted 只信任沙箱内操作'),
  sandboxMode: z.union(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write')
    .description('沙箱范围：Codex 为 sandbox；Claude Code 映射为 --permission-mode'),
  claudeBin: z.string().default('').description('claude 可执行文件路径；留空按 PATH 查找（claude-code 后端）'),
  antigravityBin: z.string().default('').description('agy 可执行文件路径；留空按 PATH 查找（antigravity 后端）'),
  antigravityProxy: z.string().default('').description('agy 出站代理（如 http://127.0.0.1:18080）；留空直连（antigravity 后端）'),
  antigravityGeminiKey: z.string().default('').description('Gemini API Key；映射 GEMINI_API_KEY（antigravity 后端，配合 modelProvider=gemini）'),
  antigravityGeminiBaseUrl: z.string().default('').description('Gemini 端点；映射 GOOGLE_GEMINI_BASE_URL（antigravity 后端，可指向 Gemini 兼容中转）'),
  antigravityAddDirs: z.string().default('').description('附加上下文目录，; 分隔；映射 agy --add-dir（antigravity 后端）'),
  codexDirectBaseUrl: z.string().default('').description('codex-direct 的 Responses 端点（如 https://momoapi.asia/v1）'),
  codexDirectApiKey: z.string().default('').description('codex-direct 的 API Key；留空读 MOMO_DSH_API_KEY'),
  geminiDirectBaseUrl: z.string().default('').description('gemini-direct 的端点（如 https://momoapi.asia）'),
  geminiDirectApiKey: z.string().default('').description('gemini-direct 的 Gemini API Key；留空读 GEMINI_API_KEY'),
  claudeDirectBaseUrl: z.string().default('').description('claude-direct 的端点（如 https://momoapi.asia）'),
  claudeDirectApiKey: z.string().default('').description('claude-direct 的 Key；留空读 ANTHROPIC_AUTH_TOKEN'),
})

const SETTINGS_FILE = join(homeDir(), '.dsh', 'storages', 'codex-llm-settings.json')
const SETTINGS_KEYS = ['backend', 'models', 'codexBin', 'approvalPolicy', 'sandboxMode', 'claudeBin', 'antigravityBin', 'antigravityProxy', 'antigravityGeminiKey', 'antigravityGeminiBaseUrl', 'antigravityAddDirs', 'codexDirectBaseUrl', 'codexDirectApiKey', 'geminiDirectBaseUrl', 'geminiDirectApiKey', 'claudeDirectBaseUrl', 'claudeDirectApiKey']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Settings are stored per backend so two instances of this plugin (codex and
 * claude-code) do not overwrite each other: `{ backends: { codex: {...},
 * 'claude-code': {...} } }`. A legacy flat file is migrated on read.
 */
function readFileSettings(backendId) {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    if (!isPlainObject(parsed)) return {}
    if (isPlainObject(parsed.backends)) {
      const slice = parsed.backends[backendId]
      return isPlainObject(slice) ? slice : {}
    }
    const legacyBackend = typeof parsed.backend === 'string' ? parsed.backend : 'codex'
    return legacyBackend === backendId ? parsed : {}
  } catch {
    return {}
  }
}

function writeFileSettings(backendId, patch) {
  let backends = {}
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    if (isPlainObject(parsed) && isPlainObject(parsed.backends)) backends = { ...parsed.backends }
  } catch {
    backends = {}
  }
  backends[backendId] = { ...(backends[backendId] ?? {}), ...patch }
  try {
    mkdirSync(dirname(SETTINGS_FILE), { recursive: true })
    writeFileSync(SETTINGS_FILE, `${JSON.stringify({ backends }, null, 2)}\n`, { mode: 0o600 })
  } catch {
    /* persistence is best-effort */
  }
  return backends[backendId]
}

const DESCRIPTORS = new Map([
  ['codex', codexDescriptor],
  ['claude-code', claudeDescriptor],
  ['antigravity', antigravityDescriptor],
  ['codex-direct', codexDirectDescriptor],
  ['gemini-direct', geminiDirectDescriptor],
  ['claude-direct', claudeDirectDescriptor],
])

function resolveSettings(backendId, config, file) {
  const fromConfig = (key, fallback) => (typeof config?.[key] === 'string' ? config[key] : fallback)
  const settings = {
    backend: backendId,
    models: typeof file.models === 'string' ? file.models : fromConfig('models', ''),
    codexBin: typeof file.codexBin === 'string' ? file.codexBin : fromConfig('codexBin', ''),
    approvalPolicy: ['never', 'on-request', 'untrusted'].includes(file.approvalPolicy)
      ? file.approvalPolicy
      : fromConfig('approvalPolicy', 'never'),
    sandboxMode: ['read-only', 'workspace-write', 'danger-full-access'].includes(file.sandboxMode)
      ? file.sandboxMode
      : fromConfig('sandboxMode', 'workspace-write'),
    claudeBin: typeof file.claudeBin === 'string' ? file.claudeBin : fromConfig('claudeBin', ''),
    antigravityBin: typeof file.antigravityBin === 'string' ? file.antigravityBin : fromConfig('antigravityBin', ''),
    antigravityProxy: typeof file.antigravityProxy === 'string' ? file.antigravityProxy : fromConfig('antigravityProxy', ''),
    antigravityGeminiKey: typeof file.antigravityGeminiKey === 'string' ? file.antigravityGeminiKey : fromConfig('antigravityGeminiKey', ''),
    antigravityGeminiBaseUrl: typeof file.antigravityGeminiBaseUrl === 'string' ? file.antigravityGeminiBaseUrl : fromConfig('antigravityGeminiBaseUrl', ''),
    antigravityAddDirs: typeof file.antigravityAddDirs === 'string' ? file.antigravityAddDirs : fromConfig('antigravityAddDirs', ''),
    codexDirectBaseUrl: typeof file.codexDirectBaseUrl === 'string' ? file.codexDirectBaseUrl : fromConfig('codexDirectBaseUrl', ''),
    codexDirectApiKey: typeof file.codexDirectApiKey === 'string' ? file.codexDirectApiKey : fromConfig('codexDirectApiKey', ''),
    geminiDirectBaseUrl: typeof file.geminiDirectBaseUrl === 'string' ? file.geminiDirectBaseUrl : fromConfig('geminiDirectBaseUrl', ''),
    geminiDirectApiKey: typeof file.geminiDirectApiKey === 'string' ? file.geminiDirectApiKey : fromConfig('geminiDirectApiKey', ''),
    claudeDirectBaseUrl: typeof file.claudeDirectBaseUrl === 'string' ? file.claudeDirectBaseUrl : fromConfig('claudeDirectBaseUrl', ''),
    claudeDirectApiKey: typeof file.claudeDirectApiKey === 'string' ? file.claudeDirectApiKey : fromConfig('claudeDirectApiKey', ''),
  }
  // Descriptor-declared fields (selects, extra endpoints, …) are merged in
  // generically so adding a field to a backend does not need an edit here.
  for (const field of DESCRIPTORS.get(backendId)?.fields ?? []) {
    const key = field?.key
    if (typeof key !== 'string' || key in settings) continue
    settings[key] = typeof file[key] === 'string' ? file[key] : fromConfig(key, typeof field.default === 'string' ? field.default : '')
  }
  return settings
}

export function apply(ctx, config) {
  const requestedBackend = typeof config?.backend === 'string' ? config.backend : 'codex'
  const backendId = ['codex', 'claude-code', 'antigravity', 'codex-direct', 'gemini-direct', 'claude-direct'].includes(requestedBackend) ? requestedBackend : 'codex'
  let currentSettings = resolveSettings(backendId, config, readFileSettings(backendId))
  trace(`apply() backend=${backendId} dsh=${detectDshVersion() ?? 'unknown'}`)

  const modelAllowList = () => currentSettings.models
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')

  let backend
  let provider
  let tools
  if (backendId === 'codex-direct') {
    backend = codexDirectBackend
    provider = 'codex-direct'
    tools = {}
  } else if (backendId === 'gemini-direct') {
    backend = geminiDirectBackend
    provider = 'gemini-direct'
    tools = {}
  } else if (backendId === 'claude-direct') {
    backend = claudeDirectBackend
    provider = 'claude-direct'
    tools = {}
  } else if (backendId === 'antigravity') {
    backend = createAntigravityBackend({ ctx })
    provider = 'antigravity'
    tools = makeAntigravityTools()
  } else if (backendId === 'claude-code') {
    backend = claudeCodeBackend
    provider = 'claude-code'
    tools = makeClaudeTools()
  } else {
    backend = createCodexBackend({ ctx, settings: currentSettings, trace })
    provider = 'codex'
    tools = backend.tools
  }

  const descriptor = backendId === 'codex-direct' ? codexDirectDescriptor
    : backendId === 'gemini-direct' ? geminiDirectDescriptor
      : backendId === 'claude-direct' ? claudeDirectDescriptor
        : backendId === 'antigravity' ? antigravityDescriptor
      : backendId === 'claude-code' ? claudeDescriptor
        : codexDescriptor
  registerMount(descriptor)
  ctx.effect(() => () => unregisterMount(descriptor.id), 'dsh-codex-llm: registry entry')

  try { backend.warm?.(currentSettings) } catch { /* warming is best-effort */ }
  const adapter = createDshAdapter({ provider, backend, ctx, settings: () => currentSettings })
  const baseListModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (providerId) => {
    const started = Date.now()
    const models = await baseListModels(providerId)
    trace(`listModels provider=${providerId} -> ${models.length} in ${Date.now() - started}ms`)
    const allow = modelAllowList()
    if (allow.length === 0) return models
    const missing = allow.filter((id) => !models.some((entry) => entry.id === id))
    if (missing.length > 0) trace(`model ids missing from catalog: ${missing.join(',')}`)
    return allow.map((id) => models.find((entry) => entry.id === id) ?? { provider: providerId ?? provider, id, name: id })
  }

  ctx.effect(() => ctx.llm.registerAdapter([provider], adapter), `dsh-codex-llm: ${provider} provider`)
  for (const [key, tool] of Object.entries(tools ?? {})) {
    ctx.effect(() => ctx.tools.register(tool), `dsh-codex-llm: ${key} tool`)
  }
  ctx.effect(() => () => backend.dispose?.(), 'dsh-codex-llm: backend lifecycle')

  // Routes are namespaced by backend so two instances of this plugin can be
  // mounted side by side (codex + claude-code) with separate settings pages.
  const base = `/api/codex-llm/${backendId}`
  if (!routesRegistered()) {
    markRoutesRegistered()
    try {
      ctx.effect(() => ctx.connection.fetch.register({
        path: '/api/codex-llm/backends',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => new Response(JSON.stringify({ backends: listMounts().map((entry) => ({ id: entry.id, label: entry.label })) }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        }),
      }), 'dsh-codex-llm: backend registry route')
    } catch {
      /* route already provided by another mount */
    }
  }

  try {
    ctx.effect(() => ctx.connection.fetch.register({
      path: `${base}/settings`,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const json = (body, status = 200) => new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
        const providerInfo = typeof backend.providerSummary === 'function' ? backend.providerSummary() : null
        const restartRequired = currentSettings.backend !== backend.id
        if (request.method === 'GET') {
          return json({ ...currentSettings, activeBackend: backend.id, restartRequired, provider: providerInfo, descriptor, source: 'effective' })
        }
        let body
        try { body = await request.json() } catch { return json({ error: 'invalid JSON body' }, 400) }
        if (!isPlainObject(body)) return json({ error: 'invalid body' }, 400)
        const patch = {}
        // Descriptor fields are the contract: a new harness only declares them.
        const allowed = new Set([...SETTINGS_KEYS, ...(Array.isArray(descriptor?.fields) ? descriptor.fields.map((field) => field.key) : [])])
        for (const key of allowed) {
          if (typeof body[key] === 'string') patch[key] = body[key]
        }
        currentSettings = resolveSettings(backendId, config, writeFileSettings(backendId, patch))
        backend.setSettings?.(currentSettings)
        trace(`settings updated backend=${backendId}`)
        return json({
          ...currentSettings,
          activeBackend: backend.id,
          restartRequired: currentSettings.backend !== backend.id,
          provider: providerInfo,
          source: 'effective',
        })
      },
    }), `dsh-codex-llm: ${backendId} settings route`)

    ctx.effect(() => ctx.connection.fetch.register({
      path: `${base}/models`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const models = await adapter.listModels(provider)
          return new Response(JSON.stringify({ models }), {
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        } catch (error) {
          return new Response(JSON.stringify({ models: [], error: String(error?.message ?? error) }), {
            status: 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          })
        }
      },
    }), `dsh-codex-llm: ${backendId} model catalog route`)

    ctx.effect(() => ctx.connection.fetch.register({
      path: `${base}/compat`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => new Response(JSON.stringify({
        backend: backend.id,
        pending: currentSettings.backend !== backend.id,
        dsh: {
          version: adapter.capabilities?.version ?? 'unknown',
          capabilities: { reasoning: adapter.capabilities?.reasoning, context: adapter.capabilities?.modelMetadata?.context },
        },
        table: typeof backend.compat === 'function' ? backend.compat() : [],
      }), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }),
    }), `dsh-codex-llm: ${backendId} compat table route`)
    trace(`routes registered under ${base}`)
  } catch (error) {
    trace(`routes failed: ${error?.message ?? error}`)
  }
}
