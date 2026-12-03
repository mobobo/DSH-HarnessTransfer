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

    /** Bundle-level card: tabs come from the server-side backend registry. */
    function BackendsSettings(props) {
      const [backends, setBackends] = useState([])
      const [active, setActive] = useState('')
      useEffect(() => {
        let cancelled = false
        fetch('/api/codex-llm/backends')
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((value) => {
            if (cancelled) return
            const rows = Array.isArray(value?.backends) ? value.backends : []
            setBackends(rows)
            if (rows.length > 0) {
              setActive((previous) => (rows.some((row) => row.id === previous) ? previous : rows[0].id))
            }
          })
          .catch(() => { if (!cancelled) setBackends([]) })
        return () => { cancelled = true }
      }, [])
      const tab = (row) => h('button', {
        key: row.id,
        onClick: () => setActive(row.id),
        style: {
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: '8px',
          padding: '5px 12px',
          font: 'inherit',
          fontSize: '13px',
          cursor: 'pointer',
          background: active === row.id ? 'var(--dsw-alias-label-primary)' : 'transparent',
          color: active === row.id ? 'var(--dsw-alias-bg-layer-3)' : 'var(--dsw-alias-label-secondary)',
        },
      }, row.label ?? row.id)
      const current = backends.find((row) => row.id === active)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } }, [
        h('div', { key: 'tabs', style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, backends.map(tab)),
        current === undefined
          ? h('div', { key: 'none', style: { fontSize: '13px', color: 'var(--dsw-alias-label-tertiary)' } }, '没有已挂载的后端')
          : h(BackendSettings, { key: current.id, ...props, backend: current.id }),
      ])
    }

    const primaryButton = {
      border: '1px solid transparent', borderRadius: '8px', padding: '5px 14px', font: 'inherit', fontSize: '13px',
      background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-3)',
    }
    const secondaryButton = {
      border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', padding: '5px 14px', font: 'inherit', fontSize: '13px',
      cursor: 'pointer', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
    }

    /**
     * One settings page, rendered entirely from the backend descriptor the
     * plugin serves. A new harness only ships a descriptor — this code stays put.
     */
    function BackendSettings({ backend }) {
      const [descriptor, setDescriptor] = useState(null)
      const [values, setValues] = useState({})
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
            const next = {}
            for (const [key, entry] of Object.entries(value ?? {})) {
              if (typeof entry === 'string') next[key] = entry
            }
            setValues(next)
            setSaved(next)
            setDescriptor(value?.descriptor ?? null)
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
      const parts = (values.models ?? '') === '' ? catalog.map((model) => model.id) : (values.models ?? '').split(',').map((id) => id.trim()).filter(Boolean)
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
          const response = await fetch(`/api/codex-llm/${backend}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(values),
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          setSaved(values)
          setStatus(descriptor?.savedHint ?? '已保存')
        } catch (error) {
          setStatus(`保存失败：${error?.message ?? error}`)
        } finally {
          setBusy(false)
        }
      }
      const discard = () => { if (saved !== null) { setValues(saved); setStatus('') } }
      const set = (key) => (event) => setValues((previous) => ({ ...previous, [key]: event.target.value }))

      const card = {
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '10px', padding: '0 16px 16px',
        background: 'var(--dsw-alias-bg-layer-2)', display: 'flex', flexDirection: 'column',
      }
      const heading = { fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)', padding: '14px 0 4px' }
      const subheading = { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.5, marginBottom: '6px' }
      const row = { display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 0', borderTop: '1px solid var(--dsw-alias-border-l2)' }
      const label = { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }
      const hint = { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.5 }
      const control = {
        width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: '13px', padding: '6px 10px',
        borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)',
      }
      const modelRow = {
        display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '5px 8px',
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '7px', background: 'var(--dsw-alias-bg-layer-3)',
      }
      const modelMeta = { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }
      const modelName = { fontSize: '13px', color: 'var(--dsw-alias-label-primary)' }
      const modelId = { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }
      const footer = { display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '12px', borderTop: '1px solid var(--dsw-alias-border-l2)' }

      if (descriptor === null) {
        return h('div', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-tertiary)', padding: '12px 0' } }, status !== '' ? status : '正在读取配置…')
      }

      const fields = Array.isArray(descriptor.fields) ? descriptor.fields : []
      const modelField = fields.find((field) => field.kind === 'models')

      const modelList = catalog.length === 0
        ? h('div', { key: 'empty', style: hint }, catalogError !== '' ? `模型目录读取失败：${catalogError}` : '正在读取模型目录…')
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

      const renderField = (field) => {
        if (field.kind === 'select') {
          return h('div', { key: field.key, style: row }, [
            h('label', { key: 'l', style: label }, field.label),
            h('select', { key: 'i', style: control, value: values[field.key] ?? '', onChange: set(field.key) },
              (field.options ?? []).map((option) => h('option', { key: option.value, value: option.value }, option.label))),
            field.hint ? h('div', { key: 'h', style: hint }, field.hint) : null,
          ])
        }
        return h('div', { key: field.key, style: row }, [
          h('label', { key: 'l', style: label }, field.label),
          h('input', {
            key: 'i', style: control,
            type: field.kind === 'password' ? 'password' : 'text',
            value: values[field.key] ?? '',
            placeholder: field.placeholder ?? '',
            onChange: set(field.key),
          }),
          field.hint ? h('div', { key: 'h', style: hint }, field.hint) : null,
        ])
      }

      return h('div', { style: card }, [
        h('div', { key: 'h', style: heading }, `${descriptor.label ?? descriptor.id} 后端`),
        descriptor.subtitle ? h('div', { key: 's', style: subheading }, descriptor.subtitle) : null,
        providerInfo === null
          ? null
          : h('div', { key: 'provider', style: row }, [
            h('label', { key: 'l', style: label }, '服务商'),
            h('div', { key: 'v', style: { ...hint, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px' } }, [
              `${providerInfo.baseUrl ?? '未配置'}${providerInfo.model ? `  ·  默认模型 ${providerInfo.model}` : ''}${providerInfo.id ? `  ·  ${providerInfo.id}` : ''}`,
            ]),
            h('div', { key: 'h', style: hint }, '地址与凭据由 CLI 自己的配置文件提供，本页只读取不写入。'),
          ]),
        modelField === undefined ? null : h('div', { key: 'models', style: row }, [
          h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: '10px' } }, [
            h('span', { key: 'l', style: { ...label, flex: 1 } }, modelField.label ?? '显示的模型'),
            h('button', { key: 'all', style: secondaryButton, onClick: selectAll }, '全选'),
          ]),
          descriptor.catalogHint ? h('div', { key: 'hint', style: hint }, descriptor.catalogHint) : null,
          modelList,
          h('div', { key: 'extra', style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '6px' } }, [
            h('label', { key: 'l', style: label }, '额外模型 id（可选）'),
            h('input', {
              key: 'i', style: control, value: extraIds.join(','),
              placeholder: '目录外的模型 id，逗号分隔，例如自建中转暴露的模型',
              onChange: (event) => setExtras(event.target.value),
            }),
            descriptor.extraHint ? h('div', { key: 'h', style: hint }, descriptor.extraHint) : null,
          ]),
        ]),
        fields.filter((field) => field.kind !== 'models').map(renderField),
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
          h('button', { key: 'save', style: primaryButton, disabled: !dirty || busy, onClick: save }, busy ? '保存中…' : '保存'),
          h('button', { key: 'discard', style: secondaryButton, disabled: !dirty || busy, onClick: discard }, '撤销'),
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
