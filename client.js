/**
 * dsh-codex-llm — browser half: a session-header badge showing which backend
 * drives the conversation, plus one settings page per backend instance. The
 * switch itself is the model picker; these surfaces only make the backend and
 * its settings visible.
 */
window.__ModuleLoader__.load({
  id: 'dsh-codex-llm',
  factory(require) {
    const React = require('react')
    let primitives = null
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch { primitives = null }

    const h = React.createElement
    const { useState, useEffect } = React

    const CSS_ID = 'dsh-codex-llm/badge.css'
    const CSS = [
      '.dcb-badge{display:inline-flex;align-items:center;gap:4px;border-radius:999px;',
      'padding:1px 7px;font-size:11px;line-height:17px;font-weight:500;',
      'color:#7c5cff;background:rgba(124,92,255,.12);border:1px solid rgba(124,92,255,.35)}',
      '.dcb-badge-claude{color:#c1704e;background:rgba(193,112,78,.14);border-color:rgba(193,112,78,.42)}',
      '.dcb-badge-antigravity{color:#2f8f6b;background:rgba(47,143,107,.14);border-color:rgba(47,143,107,.42)}',
      '.dcb-dot{width:5px;height:5px;border-radius:50%;background:currentColor}',
    ].join('')

    /** Session-header badge per backend id; an unknown provider stays hidden. */
    const BACKENDS = {
      codex: { label: 'Codex', className: 'dcb-badge' },
      'claude-code': { label: 'Claude Code', className: 'dcb-badge dcb-badge-claude' },
      antigravity: { label: 'Antigravity', className: 'dcb-badge dcb-badge-antigravity' },
    }

    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin-css="' + CSS_ID + '"]') !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-codex-llm'
      tag.dataset.pluginCss = CSS_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    function BackendBadge({ store }) {
      const [selection, setSelection] = useState(() => {
        try {
          return store?.getSnapshot?.()?.current ?? null
        } catch {
          return null
        }
      })
      useEffect(() => {
        ensureStyle()
        if (store === null || store === undefined) return undefined
        const read = () => {
          try {
            setSelection(store.getSnapshot()?.current ?? null)
          } catch {
            /* ignore */
          }
        }
        read()
        const dispose = store.subscribe?.(read)
        const timer = setInterval(read, 1000)
        return () => {
          clearInterval(timer)
          if (typeof dispose === 'function') dispose()
        }
      }, [store])
      const provider = typeof selection?.provider === 'string' ? selection.provider : ''
      const backend = BACKENDS[provider]
      if (backend === undefined) return null
      return h('span', {
        className: backend.className,
        title: `本会话后端：${backend.label}`,
      }, [
        h('span', { key: 'dot', className: 'dcb-dot' }),
        backend.label,
      ])
    }

    /** Per-backend settings page metadata: one page per mounted backend instance. */
    const BACKEND_PAGES = {
      codex: {
        key: 'dsh-codex-llm:codex',
        id: 'dsh-codex-llm-config-codex',
        title: 'Codex 后端',
        subtitle: '标准会话切到 codex 模型时使用；修改写入设置，对下一次新建的 Codex 线程生效。',
        binKey: 'codexBin',
        binLabel: 'codex 可执行文件',
        binPlaceholder: '留空 = 自动（DSH_CODEX_BIN → 插件 codex-bin → PATH）',
        binHint: '需要钉住某个 codex 版本时填绝对路径，升级不影响本插件。',
        catalogHint: '勾选的模型会出现在会话的模型选择器里；全部勾选等价于「Codex 目录里的全部模型」。',
        loading: '正在读取 Codex 模型目录…',
        extraHint: '这里填的 id 会原样透传给 Codex；目录里没有也会出现在选择器里。',
        permissionHint: 'never 表示从不询问；on-request 的请求目前由适配器自动拒绝。',
        saved: '已保存，对下一次新建的 Codex 线程生效',
        providerLabel: '第三方 provider（~/.codex/config.toml）',
      },
      antigravity: {
        key: 'dsh-codex-llm:antigravity',
        id: 'dsh-codex-llm-config-antigravity',
        title: 'Antigravity 后端',
        subtitle: '标准会话切到 Antigravity 模型时使用；agy 以 Gemini API key 方式运行，可把端点指向 Gemini 兼容中转。',
        binKey: 'antigravityBin',
        binLabel: 'agy 可执行文件',
        binPlaceholder: '留空 = 自动（PATH 里的 agy）',
        binHint: '需要钉住某个 Antigravity CLI 版本时填绝对路径。',
        catalogHint: '勾选的模型会出现在会话的模型选择器里；每个模型单独选择思考强度。',
        loading: '正在读取 Antigravity 模型目录…',
        extraHint: '这里填的 id 会原样透传给 agy；目录里没有也会出现在选择器里。',
        permissionHint: 'agy 的权限由 CLI 自身的配置控制。',
        saved: '已保存，对下一次新建的 Antigravity 回合生效',
        providerLabel: 'Gemini 端点（插件设置）',
      },
      'claude-code': {
        key: 'dsh-codex-llm:claude-code',
        id: 'dsh-codex-llm-config-claude',
        title: 'Claude Code 后端',
        subtitle: '标准会话切到 claude-code 模型时使用；权限由下面的沙箱与审批设置映射到 claude 的 --permission-mode。',
        binKey: 'claudeBin',
        binLabel: 'claude 可执行文件',
        binPlaceholder: '留空 = 自动（PATH → npm 安装的 claude.exe）',
        binHint: '需要钉住某个 Claude Code 版本时填绝对路径，升级不影响本插件。',
        catalogHint: '勾选的模型会出现在会话的模型选择器里；全部勾选等价于「Claude Code 目录里的全部模型」。',
        loading: '正在读取 Claude Code 模型目录…',
        extraHint: '这里填的 id 会原样透传给 claude；目录里没有也会出现在选择器里。',
        permissionHint: 'print 模式无人应答审批：全放开 + never 才会 --dangerously-skip-permissions，其余退化为 acceptEdits。',
        saved: '已保存，对下一次新建的 Claude Code 回合生效',
        providerLabel: '第三方 provider（~/.claude/settings.json）',
      },
    }

    /** Bundle-level card: one settings page per backend, selected by tab. */
    const BACKEND_ORDER = ['codex', 'claude-code', 'antigravity']
    const BACKEND_TABS = { codex: 'Codex', 'claude-code': 'Claude Code', antigravity: 'Antigravity' }

    function BackendsSettings(props) {
      const [mounted, setMounted] = useState(BACKEND_ORDER)
      const [active, setActive] = useState('codex')
      useEffect(() => {
        let cancelled = false
        Promise.all(BACKEND_ORDER.map((backend) => fetch(`/api/codex-llm/${backend}/settings`, { method: 'GET' })
          .then((response) => ({ backend, ok: response.ok }))
          .catch(() => ({ backend, ok: false }))))
          .then((rows) => {
            if (cancelled) return
            const available = rows.filter((row) => row.ok).map((row) => row.backend)
            if (available.length > 0) {
              setMounted(available)
              setActive((previous) => (available.includes(previous) ? previous : available[0]))
            }
          })
        return () => { cancelled = true }
      }, [])
      const tabs = mounted.filter((backend) => BACKEND_ORDER.includes(backend))
      const tabButton = (backend) => h('button', {
        key: backend,
        onClick: () => setActive(backend),
        style: {
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: '8px',
          padding: '5px 12px',
          font: 'inherit',
          fontSize: '13px',
          cursor: 'pointer',
          background: active === backend ? 'var(--dsw-alias-label-primary)' : 'transparent',
          color: active === backend ? 'var(--dsw-alias-bg-layer-3)' : 'var(--dsw-alias-label-secondary)',
        },
      }, BACKEND_TABS[backend] ?? backend)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } }, [
        h('div', { key: 'tabs', style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, tabs.map(tabButton)),
        tabs.includes(active)
          ? h(BackendSettings, { key: active, ...props, backend: active })
          : h('div', { key: 'none', style: { fontSize: '13px', color: 'var(--dsw-alias-label-tertiary)' } }, '没有已挂载的后端'),
      ])
    }

    function BackendSettings({ backend }) {
      const meta = BACKEND_PAGES[backend] ?? BACKEND_PAGES.codex
      const EMPTY = { models: '', codexBin: '', claudeBin: '', approvalPolicy: 'never', sandboxMode: 'workspace-write', antigravityBin: '', antigravityProxy: '', antigravityGeminiKey: '', antigravityGeminiBaseUrl: '' }
      const [values, setValues] = useState(EMPTY)
      const [saved, setSaved] = useState(null)
      const [catalog, setCatalog] = useState([])
      const [catalogError, setCatalogError] = useState('')
      const [compat, setCompat] = useState([])
      const [providerInfo, setProviderInfo] = useState(null)
      const [status, setStatus] = useState('')
      const [busy, setBusy] = useState(false)

      useEffect(() => {
        let cancelled = false
        fetch(`/api/codex-llm/${backend}/settings`)
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((value) => {
            if (cancelled) return
            const next = {
              models: typeof value?.models === 'string' ? value.models : '',
              codexBin: typeof value?.codexBin === 'string' ? value.codexBin : '',
              claudeBin: typeof value?.claudeBin === 'string' ? value.claudeBin : '',
              antigravityBin: typeof value?.antigravityBin === 'string' ? value.antigravityBin : '',
              antigravityProxy: typeof value?.antigravityProxy === 'string' ? value.antigravityProxy : '',
              antigravityGeminiKey: typeof value?.antigravityGeminiKey === 'string' ? value.antigravityGeminiKey : '',
              antigravityGeminiBaseUrl: typeof value?.antigravityGeminiBaseUrl === 'string' ? value.antigravityGeminiBaseUrl : '',
              approvalPolicy: typeof value?.approvalPolicy === 'string' ? value.approvalPolicy : 'never',
              sandboxMode: typeof value?.sandboxMode === 'string' ? value.sandboxMode : 'workspace-write',
            }
            setValues(next)
            setSaved(next)
            setProviderInfo(value?.provider ?? null)
          })
          .catch(() => { if (!cancelled) setStatus('读取设置失败') })
        fetch(`/api/codex-llm/${backend}/models`)
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((value) => { if (!cancelled) setCatalog(Array.isArray(value?.models) ? value.models : []) })
          .catch((error) => { if (!cancelled) setCatalogError(String(error?.message ?? error)) })
        fetch(`/api/codex-llm/${backend}/compat`)
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((value) => { if (!cancelled) setCompat(Array.isArray(value?.table) ? value.table : []) })
          .catch(() => { /* compat display is best-effort */ })
        return () => { cancelled = true }
      }, [backend])

      const catalogIds = new Set(catalog.map((model) => model.id))
      const parts = values.models === '' ? catalog.map((model) => model.id) : values.models.split(',').map((id) => id.trim()).filter(Boolean)
      const selected = new Set(parts.filter((id) => catalogIds.has(id)))
      const extraIds = parts.filter((id) => !catalogIds.has(id))
      const applySelection = (checkedIds, extras) => {
        const ordered = catalog.filter((model) => checkedIds.has(model.id)).map((model) => model.id)
        const ids = [...ordered, ...extras]
        setValues((previous) => ({
          ...previous,
          models: ids.length === catalog.length && extras.length === 0 ? '' : ids.join(','),
        }))
      }
      const toggleModel = (id) => {
        const next = new Set(selected)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        applySelection(next, extraIds)
      }
      const selectAll = () => setValues((previous) => ({ ...previous, models: '' }))
      const setExtras = (text) => applySelection(selected, text.split(/[,\n]/).map((id) => id.trim()).filter(Boolean))
      const dirty = saved !== null && JSON.stringify(values) !== JSON.stringify(saved)
      const save = async () => {
        setBusy(true)
        setStatus('')
        try {
          const payload = { ...values }
          const response = await fetch(`/api/codex-llm/${backend}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          setSaved(values)
          setStatus(meta.saved)
        } catch (error) {
          setStatus(`保存失败：${error?.message ?? error}`)
        } finally {
          setBusy(false)
        }
      }
      const discard = () => { if (saved !== null) { setValues(saved); setStatus('') } }
      const set = (key) => (event) => setValues((previous) => ({ ...previous, [key]: event.target.value }))

      const card = {
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)',
        borderRadius: '12px', padding: '2px 16px 14px', display: 'flex', flexDirection: 'column', gap: '2px',
      }
      const heading = { fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)', padding: '14px 0 4px' }
      const subheading = { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.5, marginBottom: '6px' }
      const row = { display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 0', borderTop: '1px solid var(--dsw-alias-border-l2)' }
      const label = { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }
      const hint = { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.5 }
      const control = {
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-3)',
        color: 'var(--dsw-alias-label-primary)', borderRadius: '8px', height: '34px',
        padding: '0 12px', font: 'inherit', fontSize: '13px',
      }
      const modelRow = {
        display: 'flex', alignItems: 'center', gap: '10px', padding: '7px 10px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-3)',
      }
      const modelMeta = { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }
      const modelName = { fontSize: '13px', color: 'var(--dsw-alias-label-primary)' }
      const modelId = { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }
      const footer = { display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '12px', borderTop: '1px solid var(--dsw-alias-border-l2)' }
      const primary = {
        border: '1px solid transparent', borderRadius: '8px', padding: '5px 14px', font: 'inherit', fontSize: '13px',
        cursor: dirty && !busy ? 'pointer' : 'default', opacity: dirty && !busy ? 1 : 0.4,
        background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-3)',
      }
      const secondary = {
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', padding: '5px 14px', font: 'inherit', fontSize: '13px',
        cursor: 'pointer', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
      }

      const modelList = catalog.length === 0
        ? h('div', { key: 'empty', style: hint }, catalogError !== '' ? `模型目录读取失败：${catalogError}` : meta.loading)
        : h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, catalog.map((model) => {
          const checked = selected.has(model.id)
          return h('label', { key: model.id, style: modelRow }, [
            h('input', { key: 'c', type: 'checkbox', checked, onChange: () => toggleModel(model.id) }),
            h('span', { key: 'm', style: modelMeta }, [
              h('span', { key: 'n', style: modelName }, model.name ?? model.id),
              h('span', { key: 'i', style: modelId }, model.id),
              model.description ? h('span', { key: 'd', style: { ...hint, fontSize: '11px' } }, model.description) : null,
            ]),
          ])
        }))

      return h('div', { style: card }, [
        h('div', { key: 'h', style: heading }, meta.title),
        h('div', { key: 's', style: subheading }, meta.subtitle),
        providerInfo === null
          ? null
          : h('div', { key: 'provider', style: row }, [
            h('label', { key: 'l', style: label }, meta.providerLabel),
            h('div', { key: 'v', style: { ...hint, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px' } }, [
              `${providerInfo.baseUrl ?? '未配置'}${providerInfo.model ? `  ·  默认模型 ${providerInfo.model}` : ''}${providerInfo.id ? `  ·  ${providerInfo.id}` : ''}`,
            ]),
            h('div', { key: 'h', style: hint }, '地址与凭据由 CLI 自己的配置文件提供，本页只读取不写入。'),
          ]),
        h('div', { key: 'models', style: row }, [
          h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: '10px' } }, [
            h('span', { key: 'l', style: { ...label, flex: 1 } }, '显示的模型'),
            h('button', { key: 'all', style: secondary, onClick: selectAll }, '全选'),
          ]),
          h('div', { key: 'hint', style: hint }, meta.catalogHint),
          modelList,
          h('div', { key: 'extra', style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '6px' } }, [
            h('label', { key: 'l', style: label }, '额外模型 id（可选）'),
            h('input', {
              key: 'i', style: control, value: extraIds.join(','),
              placeholder: '目录外的模型 id，逗号分隔，例如自建中转暴露的模型',
              onChange: (event) => setExtras(event.target.value),
            }),
            h('div', { key: 'h', style: hint }, meta.extraHint),
          ]),
        ]),
        h('div', { key: 'bin', style: row }, [
          h('label', { key: 'l', style: label }, meta.binLabel),
          h('input', { key: 'i', style: control, value: values[meta.binKey] ?? '', placeholder: meta.binPlaceholder, onChange: set(meta.binKey) }),
          h('div', { key: 'h', style: hint }, meta.binHint),
        ]),
        backend === 'antigravity'
          ? h('div', { key: 'agy', style: row }, [
            h('label', { key: 'l1', style: label }, 'Gemini 端点'),
            h('input', { key: 'i1', style: control, value: values.antigravityGeminiBaseUrl, placeholder: '留空 = 官方 Gemini API；例如 https://momoapi.asia', onChange: set('antigravityGeminiBaseUrl') }),
            h('div', { key: 'h1', style: hint }, '映射到 GOOGLE_GEMINI_BASE_URL；配合 agy 设置 modelProvider=gemini 使用。'),
            h('label', { key: 'l2', style: { ...label, paddingTop: '6px' } }, 'Gemini API Key'),
            h('input', { key: 'i2', style: control, type: 'password', value: values.antigravityGeminiKey, placeholder: '留空 = 使用 agy 自身的登录凭据', onChange: set('antigravityGeminiKey') }),
            h('div', { key: 'h2', style: hint }, '映射到 GEMINI_API_KEY；只保存在本机设置文件里。'),
            h('label', { key: 'l3', style: { ...label, paddingTop: '6px' } }, '出站代理（可选）'),
            h('input', { key: 'i3', style: control, value: values.antigravityProxy, placeholder: '留空 = 直连；例如 http://127.0.0.1:18080', onChange: set('antigravityProxy') }),
            h('div', { key: 'h3', style: hint }, '仅在需要把 agy 请求绑到 VPN 出口时填写。'),
          ])
          : h('div', { key: 'approval', style: row }, [
          h('label', { key: 'l', style: label }, '审批策略'),
          h('select', { key: 'i', style: control, value: values.approvalPolicy, onChange: set('approvalPolicy') }, [
            h('option', { key: 'a', value: 'never' }, 'never（从不询问）'),
            h('option', { key: 'b', value: 'on-request' }, 'on-request（需要时请求；当前自动拒绝）'),
            h('option', { key: 'c', value: 'untrusted' }, 'untrusted（只信任沙箱内操作）'),
          ]),
          h('div', { key: 'h', style: hint }, meta.permissionHint),
        ]),
        h('div', { key: 'sandbox', style: row }, [
          h('label', { key: 'l', style: label }, '沙箱模式'),
          h('select', { key: 'i', style: control, value: values.sandboxMode, onChange: set('sandboxMode') }, [
            h('option', { key: 'a', value: 'read-only' }, 'read-only（只读）'),
            h('option', { key: 'b', value: 'workspace-write' }, '可写工作区'),
            h('option', { key: 'c', value: 'danger-full-access' }, '全放开'),
          ]),
        ]),
        h('div', { key: 'compat', style: row }, [
          h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
            h('span', { key: 'l', style: label }, '字段兼容（版本适配）'),
            h('span', { key: 'hint2', style: hint }, '✓ 已兼容  ✗ 尚未兼容'),
          ]),
          h('div', { key: 'hint', style: hint }, '不同版本的 CLI 字段名可能不同；标 ✗ 的别名目前不会识别，遇到时按对应 ✓ 字段读取。'),
          h('div', { key: 'table', style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, compat.map((entry) => h('div', { key: entry.area, style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '8px 10px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-3)' } }, [
            h('div', { key: 'a', style: { ...label, fontSize: '12px' } }, entry.area),
            h('div', { key: 's', style: { display: 'flex', flexWrap: 'wrap', gap: '4px 8px' } }, (entry.supported ?? []).map((alias) => h('span', { key: `s-${alias}`, style: { ...hint, color: 'var(--dsw-alias-label-secondary)' } }, `✓ ${alias}`))),
            h('div', { key: 'u', style: { display: 'flex', flexWrap: 'wrap', gap: '4px 8px' } }, (entry.unsupported ?? []).map((alias) => h('span', { key: `u-${alias}`, style: { ...hint, color: 'var(--dsw-alias-state-warning-primary)' } }, `✗ ${alias}`))),
          ]))),
        ]),
        h('div', { key: 'footer', style: footer }, [
          h('button', { key: 'save', style: primary, disabled: !dirty || busy, onClick: save }, busy ? '保存中…' : '保存'),
          h('button', { key: 'discard', style: secondary, disabled: !dirty || busy, onClick: discard }, '撤销'),
          h('span', { key: 'status', style: { ...hint, color: status.includes('失败') ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-tertiary)' } }, status),
        ]),
      ])
    }

    return {
      inject: ['slots', 'modelDirectories'],
      apply(ctx) {
        // The Plugins panel renders a bundle-level config card with
        // `renderSlot('plugins.bundle.config', …)` filtered by the package name,
        // so the card key must stay the bundle name (not a per-backend id).
        // Both backends live in that one card as two independent sections.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-codex-llm',
          id: 'dsh-codex-llm-config',
          label: () => '后端配置',
        }, BackendsSettings))
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'codex-backend-badge',
          inject: (sessionId) => {
            let store = null
            try {
              store = ctx.modelDirectories?.directoryFor?.(sessionId)?.store ?? null
            } catch {
              store = null
            }
            return { store }
          },
        }, BackendBadge))
      },
    }
  },
})
