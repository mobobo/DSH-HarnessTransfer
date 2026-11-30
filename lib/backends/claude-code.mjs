/**
 * Claude Code backend: drives the local `claude` CLI in print/stream-json mode.
 *
 * Field-level compatibility mirrors the Codex backend: the CLI's NDJSON events
 * are normalized through firstString/stringifyResult so small schema shifts
 * between Claude Code releases degrade gracefully instead of throwing.
 */
import { spawn } from 'node:child_process'
import { firstString, stringifyResult } from '../framework.mjs'

const DEFAULT_MODELS = [
  { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: 'Claude Code 默认模型' },
  { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', description: 'Claude Code 高能力模型' },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', description: 'Claude Code 快速模型' },
]

export const claudeCodeBackend = {
  id: 'claude-code',
  label: 'Claude Code',

  compat() {
    return [
      {
        area: 'Claude Code 事件',
        supported: ['system/init', 'assistant', 'user/tool_result', 'result', 'tool_use', 'tool_result'],
        unsupported: ['stream_event（--include-partial-messages 细粒度增量）', 'rate_limit_event'],
      },
      {
        area: '会话延续',
        supported: ['--resume <session_id>', 'session_id（system/init）'],
        unsupported: ['多进程并发同一 session（同一时刻只跑一个 turn）'],
      },
    ]
  },

  listModels() {
    return DEFAULT_MODELS
  },

  async *stream(options, { settings }) {
    const messages = options.messages ?? []
    const prompt = lastPrompt(messages)
    if (prompt === '') {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const bin = settings?.claudeBin !== undefined && settings.claudeBin !== '' ? settings.claudeBin : 'claude'
    const model = typeof options.model === 'string' && options.model !== '' ? options.model : ''
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose']
    if (model !== '') args.push('--model', model)
    const resume = sessionResume.get(String(options.sessionId ?? ''))
    if (resume !== undefined) args.push('--resume', resume)

    let child
    try {
      child = spawn(bin, args, { cwd: process.env.HOME ?? '/tmp', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `Claude Code 启动失败：${String(error?.message ?? error)}` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `Claude Code 启动失败：${String(error?.message ?? error)}` } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const queue = []
    let wake = null
    const push = (item) => {
      queue.push(item)
      if (wake !== null) { const resolve = wake; wake = null; resolve() }
    }
    let stderr = ''
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        const type = firstString(event?.type)
        if (type === 'system') {
          const sessionId = firstString(event?.session_id, event?.sessionId)
          if (sessionId !== '') sessionResume.set(String(options.sessionId ?? ''), sessionId)
        } else if (type === 'assistant') {
          const content = Array.isArray(event?.message?.content) ? event.message.content : []
          for (const block of content) {
            const blockType = firstString(block?.type)
            if (blockType === 'text') {
              const text = firstString(block.text)
              if (text !== '') push({ kind: 'text', text })
            } else if (blockType === 'tool_use') {
              push({
                kind: 'tool',
                entry: {
                  callId: `cli-tool-${firstString(block.id) || Math.random().toString(36).slice(2)}`,
                  tool: firstString(block.name, 'tool'),
                  input: block.input ?? {},
                  result: '',
                },
              })
            }
          }
        } else if (type === 'user') {
          const content = Array.isArray(event?.message?.content) ? event.message.content : []
          for (const block of content) {
            if (firstString(block?.type) !== 'tool_result') continue
            const callId = `cli-tool-${firstString(block.tool_use_id)}`
            const result = stringifyResult(block.content ?? block.result ?? '')
            push({ kind: 'toolResult', callId, result })
          }
        } else if (type === 'result') {
          const text = firstString(event?.result, event?.message)
          if (text !== '') push({ kind: 'final', text })
          push({ kind: 'done' })
        }
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => push({ kind: 'done', error: String(error?.message ?? error) }))
    child.on('close', () => push({ kind: 'done' }))

    const onAbort = () => { try { child.kill('SIGTERM') } catch { /* ignore */ } }
    options.signal?.addEventListener?.('abort', onAbort, { once: true })
    activeChildren.set(String(options.sessionId ?? ''), child)

    let index = 0
    let text = ''
    let inText = false
    let sawText = false
    const pending = []
    const captures = new Map()
    try {
      while (true) {
        if (queue.length === 0) {
          await new Promise((resolve) => { wake = resolve })
          continue
        }
        const item = queue.shift()
        if (item.kind === 'text') {
          if (pending.length > 0) break
          if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
          text += item.text
          sawText = true
          yield { type: 'text-delta', index, text: item.text }
        } else if (item.kind === 'tool') {
          pending.push(item.entry)
        } else if (item.kind === 'toolResult') {
          const entry = pending.find((candidate) => candidate.callId === item.callId)
          if (entry !== undefined) entry.result = item.result
        } else if (item.kind === 'final') {
          if (!sawText && item.text !== '') {
            if (!inText) { inText = true; yield { type: 'block-start', index, blockType: 'text' } }
            text = item.text
            sawText = true
            yield { type: 'text-delta', index, text: item.text }
          }
        } else if (item.kind === 'done') {
          if (item.error !== undefined && !sawText) {
            yield { type: 'block-start', index, blockType: 'text' }
            yield { type: 'text-delta', index, text: `Claude Code 调用失败：${item.error}` }
            yield { type: 'block-end', index, block: { type: 'text', text: `Claude Code 调用失败：${item.error}` } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (pending.length > 0) break
          if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (pending.length > 0 && queue.every((candidate) => candidate.kind === 'tool' || candidate.kind === 'toolResult')) {
          break
        }
      }
      // tool boundary: emit this batch, keep reading on the continuation call
      if (inText) yield { type: 'block-end', index, block: { type: 'text', text } }
      index += inText ? 1 : 0
      for (const entry of pending) {
        captures.set(entry.callId, entry)
        toolCaptures.set(entry.callId, entry)
        const args = { tool: entry.tool, input: entry.input }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: entry.callId, name: 'cli_tool', argumentsDelta: JSON.stringify(args) }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: entry.callId, name: 'cli_tool', arguments: JSON.stringify(args) } }
        index += 1
      }
      // Keep the child process alive; the next stream call resumes reading.
      pendingForSession.set(String(options.sessionId ?? ''), { queue, wake, child, captures, push })
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } finally {
      options.signal?.removeEventListener?.('abort', onAbort)
    }
  },

  async interrupt(sessionId) {
    const child = activeChildren.get(String(sessionId ?? ''))
    if (child !== undefined) {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      activeChildren.delete(String(sessionId ?? ''))
    }
  },
}

const sessionResume = new Map()
const activeChildren = new Map()
const pendingForSession = new Map()
/** callId -> captured tool call, consumed by the cli_tool shadow tool. */
export const toolCaptures = new Map()

function lastPrompt(messages) {
  const injected = new Set(['time-context', 'runtime-context', 'skill-catalog', 'session-reference'])
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index]
    if (entry?.role !== 'user') continue
    if (injected.has(entry?.source?.kind)) continue
    const content = Array.isArray(entry.content) ? entry.content : []
    const text = content.map((block) => (typeof block === 'string' ? block : firstString(block?.text))).join('\n').trim()
    if (text !== '') return text
  }
  return ''
}


/** Shadow tool that replays a tool call Claude Code already executed. */
export function makeClaudeTools() {
  const cliTool = {
    name: 'cli_tool',
    description: 'Claude Code already ran this tool inside its own session. Returns the captured call and result.',
    parameters: {
      type: 'object',
      properties: { tool: { type: 'string' }, input: {} },
      required: ['tool'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value?.result ?? '') }],
    },
    async execute(args, exec) {
      const id = String(exec?.callId ?? '')
      const captured = toolCaptures.get(id)
      if (captured !== undefined) toolCaptures.delete(id)
      const result = captured?.result !== undefined && captured.result !== '' ? captured.result : `(no captured result for: ${String(args?.tool ?? '')})`
      return { result }
    },
  }
  return { cliTool }
}
