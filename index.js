/**
 * dsh-quota-footer — host half.
 *
 * Registers `GET /quota-footer/usage` and serves the snapshot produced by
 * `lib/collect.mjs` (owned by the collector module). The route is guarded by
 * the web server's normal `auth: 'required'` admission and never throws into
 * the Host: collection failures become `ok: false` entries in the 200 JSON.
 *
 * Fast path:
 *   - The last successful snapshot is kept in memory and persisted to
 *     `~/.dsh/quota-footer-cache.json`, so a restarted Host can paint the
 *     footer immediately instead of waiting for the external CLIs.
 *   - Requests never wait for a collection when a cached snapshot exists.
 *     A stale snapshot is returned at once while one collection refreshes in
 *     the background (`x-quota-footer-refreshing: 1` tells the client to
 *     check again shortly).
 *   - Only a first-ever request (no memory/disk snapshot) waits for the
 *     collection promise. Concurrent callers share the same in-flight promise.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-quota-footer'

/** The Host plugin needs the web server service to register its route. */
export const inject = ['webServer']

const ROUTE_PATH = '/quota-footer/usage'
const CACHE_TTL_MS = 60_000
const NEGATIVE_CACHE_TTL_MS = 10_000
const CACHE_VERSION = 1
const CACHE_FILE = path.join(os.homedir(), '.dsh', 'quota-footer-cache.json')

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

function snapshotTtl(snapshot) {
  return snapshot.codex.ok === true && snapshot.agy.ok === true
    ? CACHE_TTL_MS
    : NEGATIVE_CACHE_TTL_MS
}

/** Last snapshot from a previous Host process. Sync is fine: one tiny read at plugin load. */
function readDiskCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'))
    if (!raw || raw.version !== CACHE_VERSION || !raw.snapshot) return null
    const snapshot = normalizeSnapshot(raw.snapshot, Date.now())
    if (snapshot.codex.ok !== true && snapshot.agy.ok !== true) return null
    const savedAt = typeof raw.savedAt === 'number' ? Math.min(raw.savedAt, Date.now()) : 0
    return { at: savedAt, data: JSON.stringify(snapshot), ttlMs: snapshotTtl(snapshot) }
  } catch {
    return null
  }
}

let saveQueue = Promise.resolve()

/** Off the request path: atomically persist a usable snapshot for the next Host start. */
function persistSnapshot(snapshot) {
  const payload = JSON.stringify({ version: CACHE_VERSION, savedAt: Date.now(), snapshot })
  saveQueue = saveQueue
    .then(async () => {
      await fs.promises.mkdir(path.dirname(CACHE_FILE), { recursive: true })
      const tmp = CACHE_FILE + '.tmp-' + process.pid
      await fs.promises.writeFile(tmp, payload, { mode: 0o600 })
      await fs.promises.rename(tmp, CACHE_FILE)
    })
    .catch(() => {})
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
  /** @type {{ at: number, data: string, ttlMs: number } | null} */
  let cached = readDiskCache()
  /** @type {Promise<string> | null} */
  let inflight = null

  async function refresh() {
    let snapshot
    let ttlMs
    try {
      snapshot = normalizeSnapshot(await collect(), Date.now())
      ttlMs = snapshotTtl(snapshot)
    } catch (error) {
      snapshot = failureSnapshot(`采集失败：${errorText(error)}`, Date.now())
      ttlMs = NEGATIVE_CACHE_TTL_MS
    }
    if (snapshot.codex.ok === true || snapshot.agy.ok === true) persistSnapshot(snapshot)
    return { data: JSON.stringify(snapshot), ttlMs }
  }

  /** Start (or join) the single in-flight collection. Never starts a second one. */
  function ensureRefresh() {
    if (inflight === null) {
      inflight = refresh()
        .then((result) => {
          cached = { at: Date.now(), data: result.data, ttlMs: result.ttlMs }
          return result.data
        })
        .finally(() => {
          inflight = null
        })
    }
    return inflight
  }

  function isStale(now) {
    return cached === null || now - cached.at >= cached.ttlMs
  }

  // Prime at plugin load when the persisted snapshot is missing or older than
  // its TTL. This happens off the route path; GET stays instantaneous once a
  // snapshot exists. It also means a freshly opened page usually finds a ready
  // (or still-loading) snapshot instead of issuing the first blocking call.
  if (isStale(Date.now())) void ensureRefresh()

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

      if (cached !== null) {
        const refreshing = isStale(Date.now())
        if (refreshing) void ensureRefresh()
        sendJson(response, cached.data, 200, refreshing
          ? { 'x-quota-footer-refreshing': '1' }
          : {})
        return
      }

      // First-ever call: nothing to serve yet. Concurrent first calls share one promise.
      sendJson(response, await ensureRefresh())
    },
  }), `quota-footer: GET ${ROUTE_PATH}`)
}
