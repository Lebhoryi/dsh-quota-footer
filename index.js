/**
 * dsh-quota-footer — host half.
 *
 * Registers `GET /quota-footer/usage` and serves the snapshot produced by
 * `lib/collect.mjs` (owned by the collector module). The route is guarded by
 * the web server's normal `auth: 'required'` admission and never throws into
 * the Host: collection failures become `ok: false` entries in the 200 JSON.
 *
 * Results are cached for 60 seconds and concurrent requests wait on the same
 * in-flight collection promise.
 */
export const name = 'dsh-quota-footer'

/** The Host plugin needs the web server service to register its route. */
export const inject = ['webServer']

const ROUTE_PATH = '/quota-footer/usage'
const CACHE_TTL_MS = 60_000
const NEGATIVE_CACHE_TTL_MS = 10_000

function errorText(error, fallback = '未知错误') {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return fallback
}

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function failureSnapshot(message, at) {
  return {
    updatedAt: new Date(at).toISOString(),
    codex: { ok: false, error: message, windows: [] },
    agy: { ok: false, error: message, groups: [], windows: [] },
  }
}

function normalizeProvider(raw, kind) {
  const provider = asRecord(raw)
  const ok = provider.ok === true
  const out = { ...provider, ok }

  if (kind === 'codex') {
    out.windows = Array.isArray(provider.windows) ? provider.windows : []
    if (!ok && typeof out.error !== 'string') out.error = '采集失败'
    return out
  }

  out.windows = Array.isArray(provider.windows) ? provider.windows : []
  out.groups = Array.isArray(provider.groups)
    ? provider.groups
        .filter((group) => group !== null && typeof group === 'object')
        .map((group) => ({
          ...group,
          windows: Array.isArray(group.windows) ? group.windows : [],
        }))
    : []
  if (!ok && typeof out.error !== 'string') out.error = '采集失败'
  return out
}

function normalizeSnapshot(raw, at) {
  const snapshot = asRecord(raw)
  const updatedAt = typeof snapshot.updatedAt === 'string' && snapshot.updatedAt
    ? snapshot.updatedAt
    : new Date(at).toISOString()

  return {
    updatedAt,
    codex: normalizeProvider(snapshot.codex, 'codex'),
    agy: normalizeProvider(snapshot.agy, 'agy'),
  }
}

async function collect() {
  let mod
  try {
    mod = await import('./lib/collect.mjs')
  } catch (error) {
    throw new Error(`无法加载 lib/collect.mjs：${errorText(error)}`)
  }
  if (typeof mod.collectQuotaSnapshot !== 'function') {
    throw new Error('lib/collect.mjs 未导出 collectQuotaSnapshot')
  }
  return mod.collectQuotaSnapshot()
}

function sendJson(response, body, status = 200, extraHeaders = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed) return
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  response.end(body)
}

export function apply(ctx) {
  /** @type {{ at: number, data: string } | null} */
  let cached = null
  let cachedTtl = CACHE_TTL_MS
  /** @type {Promise<string> | null} */
  let inflight = null

  async function refresh() {
    try {
      const snapshot = normalizeSnapshot(await collect(), Date.now())
      return {
        data: JSON.stringify(snapshot),
        ttlMs: snapshot.codex.ok && snapshot.agy.ok ? CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS,
      }
    } catch (error) {
      return {
        data: JSON.stringify(failureSnapshot(`采集失败：${errorText(error)}`, Date.now())),
        ttlMs: NEGATIVE_CACHE_TTL_MS,
      }
    }
  }

  function getSnapshot() {
    const now = Date.now()
    if (cached !== null && now - cached.at < cachedTtl) {
      return Promise.resolve(cached.data)
    }
    if (inflight === null) {
      inflight = refresh()
        .then((result) => {
          cached = { at: Date.now(), data: result.data }
          cachedTtl = result.ttlMs
          return result.data
        })
        .finally(() => {
          inflight = null
        })
    }
    return inflight
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    auth: 'required',
    handler: async (request, response) => {
      if (request.method === 'HEAD') {
        if (!response.headersSent) {
          response.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          response.end()
        }
        return
      }
      if (request.method !== 'GET') {
        sendJson(response, JSON.stringify({ error: '仅支持 GET 与 HEAD' }), 405, {
          allow: 'GET, HEAD',
        })
        return
      }
      sendJson(response, await getSnapshot())
    },
  }), `quota-footer: GET ${ROUTE_PATH}`)
}
