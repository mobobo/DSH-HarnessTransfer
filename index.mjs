/**
 * dsh-codex-llm — pluggable agent-CLI bridge for DSH.
 *
 * DSH only ever sees one LLM adapter per configured provider. The concrete
 * agent CLI (codex, claude-code, or a future backend) lives behind the backend
 * contract in `lib/framework.mjs`; switching backends is a config change.
 */
import z from '@deepseek-ai/schemastery'
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createDshAdapter, dshCapabilities } from './lib/dsh-adapter.mjs'
import { claudeCodeBackend, makeClaudeTools } from './lib/backends/claude-code.mjs'
import { createCodexBackend } from './lib/backends/codex.mjs'
import { homeDir, traceFile } from './lib/platform.mjs'

const TRACE = traceFile()
const trace = (line) => {
  try { appendFileSync(TRACE, `${new Date().toISOString()} pid=${process.pid} ${line}\n`) } catch { /* ignore */ }
}

export const name = 'dsh-codex-llm'
export const inject = ['llm', 'tools', 'settings', 'connection', 'sessions']

export const Config = z.object({
  backend: z.union(['codex', 'claude-code']).default('codex').description('后端：codex 或 claude-code；换后端只需改这一项'),
  models: z.string().default('').description('要显示的模型 id，逗号分隔；留空显示后端目录里的全部模型'),
  codexBin: z.string().default('').description('codex 可执行文件路径；留空按 DSH_CODEX_BIN → 插件 codex-bin → PATH（codex 后端）'),
  approvalPolicy: z.union(['never', 'on-request', 'untrusted']).default('never')
    .description('Codex 无人值守审批策略：never 从不询问；on-request 需要时请求（目前会自动拒绝）；untrusted 只信任沙箱内操作'),
  sandboxMode: z.union(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write')
    .description('Codex 沙箱：read-only 只读；workspace-write 可写工作区；danger-full-access 全放开'),
  claudeBin: z.string().default('').description('claude 可执行文件路径；留空按 PATH 查找（claude-code 后端）'),
})

const SETTINGS_FILE = join(homeDir(), '.dsh', 'storages', 'codex-llm-settings.json')
const DEFAULT_SETTINGS = {
  backend: 'codex',
  models: '',
  codexBin: '',
  approvalPolicy: 'never',
  sandboxMode: 'workspace-write',
  claudeBin: '',
}

let currentSettings = { ...DEFAULT_SETTINGS }

function readFileSettings() {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeFileSettings(patch) {
  const next = { ...readFileSettings(), ...patch }
  try {
    mkdirSync(dirname(SETTINGS_FILE), { recursive: true })
    writeFileSync(SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  } catch {
    /* persistence is best-effort */
  }
  return next
}

function recomputeSettings(config, file) {
  currentSettings = {
    backend: ['codex', 'claude-code'].includes(file.backend) ? file.backend : (typeof config?.backend === 'string' ? config.backend : 'codex'),
    models: typeof file.models === 'string' ? file.models : (typeof config?.models === 'string' ? config.models : ''),
    codexBin: typeof file.codexBin === 'string' ? file.codexBin : (typeof config?.codexBin === 'string' ? config.codexBin : ''),
    approvalPolicy: ['never', 'on-request', 'untrusted'].includes(file.approvalPolicy)
      ? file.approvalPolicy
      : (typeof config?.approvalPolicy === 'string' ? config.approvalPolicy : 'never'),
    sandboxMode: ['read-only', 'workspace-write', 'danger-full-access'].includes(file.sandboxMode)
      ? file.sandboxMode
      : (typeof config?.sandboxMode === 'string' ? config.sandboxMode : 'workspace-write'),
    claudeBin: typeof file.claudeBin === 'string' ? file.claudeBin : (typeof config?.claudeBin === 'string' ? config.claudeBin : ''),
  }
  return currentSettings
}

function modelAllowList() {
  return currentSettings.models
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

export function apply(ctx, config) {
  const fileSettings = readFileSettings()
  recomputeSettings(config, fileSettings)
  trace(`apply() backend=${currentSettings.backend}`)

  let backend
  let provider
  let tools
  if (currentSettings.backend === 'claude-code') {
    backend = claudeCodeBackend
    provider = 'claude-code'
    tools = makeClaudeTools()
  } else {
    backend = createCodexBackend({ ctx, settings: currentSettings, trace })
    provider = 'codex'
    tools = backend.tools
  }

  const adapter = createDshAdapter({ provider, backend, ctx, settings: currentSettings })
  const baseListModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (providerId) => {
    const models = await baseListModels(providerId)
    const allow = modelAllowList()
    if (allow.length === 0) return models
    return allow.map((id) => models.find((entry) => entry.id === id) ?? { provider: providerId ?? provider, id, name: id })
  }

  ctx.effect(() => ctx.llm.registerAdapter([provider], adapter), `dsh-codex-llm: ${provider} provider`)
  for (const [key, tool] of Object.entries(tools ?? {})) {
    ctx.effect(() => ctx.tools.register(tool), `dsh-codex-llm: ${key} tool`)
  }
  ctx.effect(() => () => backend.dispose?.(), 'dsh-codex-llm: backend lifecycle')

  try {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/codex-llm/settings',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const json = (body, status = 200) => new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
        const restartRequired = currentSettings.backend !== backend.id
        if (request.method === 'GET') return json({ ...currentSettings, activeBackend: backend.id, restartRequired, source: 'effective' })
        let body
        try { body = await request.json() } catch { return json({ error: 'invalid JSON body' }, 400) }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid body' }, 400)
        const patch = {}
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (typeof body[key] === 'string') patch[key] = body[key]
        }
        recomputeSettings(config, writeFileSettings(patch))
        backend.setSettings?.(currentSettings)
        trace(`settings updated backend=${currentSettings.backend}`)
        return json({ ...currentSettings, activeBackend: backend.id, restartRequired: currentSettings.backend !== backend.id, source: 'effective' })
      },
    }), 'dsh-codex-llm: settings route')

    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/codex-llm/models',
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
    }), 'dsh-codex-llm: model catalog route')

    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/codex-llm/compat',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => new Response(JSON.stringify({
        backend: backend.id,
        pending: currentSettings.backend !== backend.id,
        dsh: { version: adapter.capabilities?.version ?? 'unknown', capabilities: { reasoning: adapter.capabilities?.reasoning, context: adapter.capabilities?.modelMetadata?.context } },
        table: typeof backend.compat === 'function' ? backend.compat() : [],
      }), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }),
    }), 'dsh-codex-llm: compat table route')
    trace('routes registered')
  } catch (error) {
    trace(`routes failed: ${error?.message ?? error}`)
  }
}
