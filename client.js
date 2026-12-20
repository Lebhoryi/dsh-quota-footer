/**
 * dsh-quota-footer — client half.
 *
 * Draws a two-row card (Codex / Antigravity) into the sidebar footer through the
 * `sidebar.footer.action` slot. Data comes from the same-origin route
 * `GET /quota-footer/usage`; it reloads on mount and every 60 seconds while
 * the document is visible. Everything rendered here is plain DOM created by
 * React; no other plugin DOM or root is touched.
 */
window.__ModuleLoader__.load({
  id: 'dsh-quota-footer',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const USAGE_URL = '/quota-footer/usage'
    const REFRESH_MS = 60_000

    const CSS = `
      .dsh-quota-footer-card {
        box-sizing:border-box; flex:1 0 100%; width:100%; min-width:0; max-width:100%; margin:4px 0 2px;
        color:var(--dsw-alias-label-primary,currentColor); font:inherit; font-size:12px;
        line-height:1.5; text-align:left; white-space:normal; overflow-wrap:anywhere;
        --quota-line:var(--dsw-alias-border-l1,#ddd);
        border:1px solid var(--quota-line); border-radius:var(--dsw-radius-md,12px);
        background:var(--dsw-alias-bg-layer-1,#fff);
      }
      .dsh-quota-footer-toggle {
        box-sizing:border-box; display:grid; gap:12px; width:100%; min-width:0;
        position:relative; padding:10px 30px 10px 12px; border:0; border-radius:inherit; background:transparent;
        color:inherit; font:inherit; text-align:inherit; cursor:pointer;
      }
      .dsh-quota-footer-toggle:hover { background:color-mix(in srgb,currentColor 6%,transparent) }
      .dsh-quota-footer-toggle:focus-visible { outline:2px solid currentColor; outline-offset:-2px }
      .dsh-quota-footer-row {
        display:grid; grid-template-columns:minmax(72px,1.2fr) .8fr 1fr;
        gap:6px; align-items:center; white-space:nowrap;
      }
      .dsh-quota-footer-row > strong { font-weight:600; letter-spacing:-.01em }
      .dsh-quota-footer-meter { display:flex; gap:4px; align-items:center }
      .dsh-quota-footer-muted { color:var(--dsw-alias-label-secondary,currentColor); opacity:.8 }
      .dsh-quota-footer-status { grid-column:2 / 4; display:flex; align-items:center; gap:8px }
      .dsh-quota-footer-arrow {
        width:6px; height:6px; border:solid currentColor; border-width:0 1.5px 1.5px 0;
        position:absolute; right:12px; top:50%; margin-top:-3px;
        transform:rotate(-45deg); opacity:.65;
      }
      .dsh-quota-footer-toggle[aria-expanded=true] .dsh-quota-footer-arrow { transform:rotate(45deg) }
      .dsh-quota-footer-detail {
        display:grid; gap:6px; padding:10px 12px; border-top:1px solid var(--quota-line);
        font-size:11px; font-variant-numeric:tabular-nums;
      }
    `

    function formatTime(value) {
      if (value === null || value === undefined || value === '') return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      try {
        return date.toLocaleString()
      } catch {
        return date.toISOString()
      }
    }

    function errorText(error) {
      if (error && typeof error.message === 'string' && error.message) return error.message
      if (typeof error === 'string' && error) return error
      return '未知错误'
    }

    function isObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    /**
     * Pick the 5-hour and weekly windows out of one provider. `agy` may put its
     * windows under `groups`; flat `windows` wins, groups only fill missing ids.
     */
    function windowsOf(provider) {
      const all = []
      const add = (win) => {
        if (!isObject(win)) return
        all.push(win)
      }
      if (Array.isArray(provider.windows)) provider.windows.forEach(add)
      if (Array.isArray(provider.groups)) {
        for (const group of provider.groups) {
          if (!isObject(group) || !Array.isArray(group.windows)) continue
          group.windows.forEach(add)
        }
      }

      const labelOf = (win) => (typeof win.label === 'string' ? win.label : '')
      const pick = (id) => {
        const candidates = all.filter((win) =>
          win.id === id || (id === '5h' ? /5\s*h/i.test(labelOf(win)) : /周|week/i.test(labelOf(win))))
        candidates.sort((left, right) =>
          (percent(left.remainingPercent) ?? 101) - (percent(right.remainingPercent) ?? 101))
        return candidates[0] || null
      }
      const short = pick('5h')
      const weekly = pick('weekly')
      return { short: short || null, weekly: weekly || null }
    }

    function percent(value) {
      if (value == null || value === '' || !Number.isFinite(Number(value))) return null
      return Math.max(0, Math.min(100, Number(value)))
    }

    function meter(win, label) {
      const used = percent(win?.usedPercent)
      const remaining = percent(win?.remainingPercent)
      const complement = (value) => value == null ? null : Number((100 - value).toFixed(2))
      return {
        label, used: used ?? complement(remaining),
        remaining: remaining ?? complement(used), resetsAt: win?.resetsAt,
      }
    }

    function rowModel(label, accent, provider, state) {
      const loading = state.status === 'loading'
      const valid = isObject(provider) && provider.ok === true
      const { short, weekly } = valid ? windowsOf(provider) : {}
      const meters = [meter(short, '5h'), meter(weekly, 'week')]
      const available = meters.some((item) => item.remaining != null)
      const error = state.error || provider?.error
      return {
        label, accent, meters,
        plan: valid && typeof provider.planType === 'string' ? provider.planType : '',
        status: loading ? '加载中' : available ? '' : '未取到',
        error: error ? errorText(error) : !loading && !available ? '暂无额度数据' : '',
      }
    }

    function ring(remaining, accent) {
      const circle = { cx: 10, cy: 10, r: 7.5, strokeWidth: 4.5, fill: 'none' }
      return h('svg', { width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': true },
        h('circle', { ...circle, stroke: accent, opacity: 0.16 }),
        remaining > 0 && h('circle', {
          ...circle, stroke: accent, pathLength: 100, strokeDasharray: remaining + ' 100',
          strokeLinecap: 'round',
          transform: 'rotate(-90 10 10)',
        }),
      )
    }

    const percentage = (value) => value == null ? '—' : value + '%'

    function summary(row) {
      return h('span', { key: row.label, className: 'dsh-quota-footer-row' },
        h('strong', null, row.label),
        row.status
          ? h('span', { className: 'dsh-quota-footer-status dsh-quota-footer-muted' },
              ring(null), ring(null), row.status)
          : row.meters.map(({ label, remaining }) =>
              h('span', { key: label, className: 'dsh-quota-footer-meter' },
                ring(remaining, row.accent),
                h('span', { className: 'dsh-quota-footer-muted' }, label),
              )),
      )
    }

    function details(row) {
      return h('div', { key: row.label, className: 'dsh-quota-footer-detail' },
        h('strong', null, row.label, row.plan && ' · ' + row.plan),
        row.error && h('div', null, row.error),
        row.status ? !row.error && row.status : row.meters.map((item) =>
          h('div', { key: item.label },
            item.label + ' · 已用 ' + percentage(item.used) + ' · 剩余 ' + percentage(item.remaining),
            h('div', { className: 'dsh-quota-footer-muted' },
              '重置时间 ' + (formatTime(item.resetsAt) || '未知')),
          )),
      )
    }

    function QuotaFooter({ wide }) {
      const [state, setState] = useState({ status: 'loading', data: null, error: null })

      const [expanded, setExpanded] = useState(false)

      useEffect(() => {
        let disposed = false
        let controller = null
        let timer
        let nextRefresh = 0

        async function load() {
          if (disposed || controller) return
          clearTimeout(timer)
          const mine = new AbortController()
          controller = mine
          let refreshing = false
          timer = setTimeout(() => mine.abort(), 30_000)
          try {
            const response = await fetch(USAGE_URL, {
              cache: 'no-store',
              headers: { accept: 'application/json' },
              signal: mine.signal,
            })
            if (!response.ok) throw new Error('HTTP ' + response.status)
            refreshing = response.headers.get('x-quota-footer-refreshing') === '1'
            const data = await response.json()
            if (disposed || mine.signal.aborted) return
            if (!isObject(data)) throw new Error('响应不是 JSON 对象')
            setState({ status: 'ok', data, error: null })
          } catch (error) {
            if (disposed) return
            setState((previous) => ({
              status: 'error',
              data: previous.data,
              error: mine.signal.aborted ? '请求超时' : errorText(error),
            }))
          } finally {
            clearTimeout(timer)
            controller = null
            if (!disposed) {
              // Stale data is painted immediately while the Host refreshes in
              // the background. Check again shortly so the rings become fresh
              // without waiting for the normal 60-second cadence.
              const delay = refreshing ? 1_500 : REFRESH_MS
              nextRefresh = Date.now() + delay
              timer = setTimeout(() => {
                if (!document.hidden) load()
              }, delay)
            }
          }
        }

        load()

        function onVisibilityChange() {
          if (typeof document === 'undefined' || document.hidden) return
          if (Date.now() >= nextRefresh) load()
        }
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibilityChange)
        }

        return () => {
          disposed = true
          clearTimeout(timer)
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange)
          }
          if (controller) controller.abort()
        }
      }, [])

      if (!wide) return null

      const data = state.data
      const rows = [
        rowModel('Codex', '#7AA7F2', data?.codex, state),
        rowModel('Antigravity', '#F4A6C0', data?.agy, state),
      ]

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', {
          className: 'dsh-quota-footer-card', role: 'group',
          'aria-label': 'Codex 与 Antigravity 额度', 'data-quota-footer': '',
        },
          h('button', {
            type: 'button', className: 'dsh-quota-footer-toggle',
            'aria-expanded': expanded,
            'aria-controls': 'dsh-quota-footer-details',
            'aria-label': (expanded ? '收起' : '展开') + ' Codex 与 Antigravity 额度详情，彩色弧线表示剩余，底环表示已用' +
              (rows.some((row) => row.status) ? '，' + rows.map((row) => row.label + (row.status ? ' ' + row.status : '')).join('，') : ''),
            onClick: () => setExpanded((open) => !open),
          }, [...rows.map(summary), h('span', { key: 'chevron', className: 'dsh-quota-footer-arrow', 'aria-hidden': true })]),
          expanded && h('div', { id: 'dsh-quota-footer-details' },
            rows.map(details),
            data?.updatedAt && h('div', {
              className: 'dsh-quota-footer-detail dsh-quota-footer-muted',
            }, '更新于 ' + formatTime(data.updatedAt)),
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'quota-footer',
              order: 10,
            },
            QuotaFooter,
          ),
        )
      },
    }
  },
})
