/**
 * Platform helpers shared by the entry layer and both backends.
 *
 * Two Windows behaviours bite an agent-CLI bridge, and both are fixed here
 * instead of being scattered across call sites:
 *
 *   1. `process.env.HOME` is unset, so `HOME ?? '/tmp'` silently resolves to
 *      "<current drive>:\tmp". Anything derived from it (the settings file, the
 *      codex `config.toml` lookup, the trace file, the CLI working directory)
 *      then lands in a directory that usually does not exist.
 *   2. npm installs `<name>.cmd` shims, and `child_process.spawn()` without a
 *      shell cannot execute them: `spawn('claude')` fails with ENOENT and
 *      `spawn('claude.cmd')` fails with EINVAL. The shim has to be resolved to
 *      the real target first.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join } from 'node:path'

const WIN = process.platform === 'win32'

/** User home directory. `os.homedir()` honours USERPROFILE on Windows. */
export function homeDir() {
  const fromEnv = process.env.HOME || process.env.USERPROFILE
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  try {
    return homedir()
  } catch {
    return process.cwd()
  }
}

/** Where the plugin appends its trace log. Override with DSH_CODEX_LLM_TRACE. */
export function traceFile() {
  const custom = process.env.DSH_CODEX_LLM_TRACE
  if (typeof custom === 'string' && custom.trim() !== '') return custom
  return join(homeDir(), '.dsh', 'storages', 'codex-llm-trace.log')
}

function isFile(path) {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

function pathEntries() {
  const raw = process.env.PATH ?? process.env.Path ?? ''
  return raw.split(WIN ? ';' : ':').filter((entry) => entry.trim() !== '')
}

function executableExtensions() {
  if (!WIN) return ['']
  const raw = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
  const exts = raw.split(';').filter((entry) => entry.trim() !== '')
  return exts.length > 0 ? exts : ['.COM', '.EXE', '.BAT', '.CMD']
}

/** Minimal PATH lookup honouring PATHEXT (spawn's own lookup only matches .exe). */
function findOnPath(name) {
  const hasExtension = extname(name) !== ''
  const extensions = hasExtension ? [''] : executableExtensions()
  for (const dir of pathEntries()) {
    for (const extension of extensions) {
      const candidate = join(dir, name + extension.toLowerCase())
      if (isFile(candidate)) return candidate
      if (extension !== extension.toLowerCase()) {
        const upper = join(dir, name + extension)
        if (isFile(upper)) return upper
      }
    }
  }
  return ''
}

/** Expand `%~dp0` / `%dp0%` without producing a doubled separator after it. */
function expandShimPath(raw, shimDir) {
  const pattern = /%~?dp0%?/gi
  let out = ''
  let cursor = 0
  let match
  while ((match = pattern.exec(raw)) !== null) {
    out += raw.slice(cursor, match.index)
    const next = raw.charAt(match.index + match[0].length)
    out += next === '\\' || next === '/' ? shimDir : shimDir + '\\'
    cursor = match.index + match[0].length
  }
  return out + raw.slice(cursor)
}

/**
 * Read an npm `.cmd` shim and return the program it forwards to.
 *
 * npm writes the target as a quoted path expressed through `%~dp0` / `%dp0%`
 * (for example `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe" %*`),
 * so the shim's own directory has to be substituted back in.
 */
function readShim(shimPath) {
  let text
  try {
    text = readFileSync(shimPath, 'utf8')
  } catch {
    return null
  }
  const shimDir = dirname(shimPath)
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.toLowerCase().startsWith('@echo')) continue
    const quoted = /"([^"]*\.(?:exe|com|js|mjs|cjs))"/i.exec(line)
    if (quoted === null) continue
    const expanded = expandShimPath(quoted[1], shimDir)
    const target = isAbsolute(expanded) ? expanded : join(shimDir, expanded)
    if (!isFile(target)) continue
    const extension = extname(target).toLowerCase()
    if (extension === '.js' || extension === '.mjs' || extension === '.cjs') {
      return { command: process.execPath, args: [target] }
    }
    return { command: target, args: [] }
  }
  return null
}

/**
 * Resolve a configured CLI binary into something `spawn()` can run.
 *
 * Returns `{ command, args }` where `args` is a prefix that must be placed
 * before the backend's own arguments. Throw a message the settings UI can show
 * when the binary cannot be resolved.
 */
export function resolveCli(bin) {
  const requested = typeof bin === 'string' ? bin.trim() : ''
  if (requested === '') throw new Error('no CLI binary configured')
  // Non-Windows resolves through PATH inside spawn; keep the historical behaviour.
  if (!WIN) return { command: requested, args: [] }

  const located = /[\\/]/.test(requested) ? requested : findOnPath(requested)
  if (located === '') {
    throw new Error(
      `cannot find "${requested}" on PATH; on Windows npm installs a .cmd shim, so set the CLI binary to the full path of the .exe`,
    )
  }
  const extension = extname(located).toLowerCase()
  if (extension === '.exe' || extension === '.com') return { command: located, args: [] }
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') {
    return { command: process.execPath, args: [located] }
  }
  if (extension === '.cmd' || extension === '.bat') {
    const shimmed = readShim(located)
    if (shimmed !== null) return shimmed
    // Unparseable shim: let cmd.exe interpret it rather than failing the spawn.
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', located] }
  }
  return { command: located, args: [] }
}
