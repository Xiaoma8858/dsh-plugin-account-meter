/** Host half of the account meter: reads the signed-in Platform summary for the owner's browser UI. */

const ROUTE = '/dsh-plugin/account-meter/snapshot'
const REQUEST_TIMEOUT_MS = 25_000
const MAX_RESPONSE_CHARS = 65_536
const DECIMAL = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i

export const inject = ['webServer']

/**
 * @param {number} status - HTTP status.
 * @param {unknown} value - JSON response body.
 * @returns {Response} no-store JSON response.
 */
function json(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * @param {unknown} value - query value.
 * @param {number} max - maximum accepted length.
 * @returns {string | null} non-empty bounded string.
 */
function parameter(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null
}

/**
 * @param {unknown} value - raw wallet array.
 * @returns {Array<{ currency: 'CNY' | 'USD', balance: string }> | null} validated wallets, or null.
 */
function wallets(value) {
  if (!Array.isArray(value)) return null
  const result = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') return null
    const { currency, balance } = entry
    if ((currency !== 'CNY' && currency !== 'USD') || typeof balance !== 'string' || !DECIMAL.test(balance)) {
      return null
    }
    result.push({ currency, balance })
  }
  return result
}

/**
 * @param {unknown} value - raw total_costs array.
 * @returns {Array<{ currency: 'CNY' | 'USD', amount: string }> | undefined} validated costs, or undefined.
 */
function costs(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const result = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') return undefined
    const { currency, amount } = entry
    if ((currency !== 'CNY' && currency !== 'USD') || typeof amount !== 'string' || !DECIMAL.test(amount)) {
      return undefined
    }
    result.push({ currency, amount })
  }
  return result
}

/**
 * Mirror the account provider's client identity headers for the embedded Platform request.
 * @param {unknown} platform - configured desktop platform value, when available.
 * @param {{ version: string, locale: string, timezoneOffsetSeconds: number }} client - UI identity.
 * @returns {Record<string, string>} Platform client headers.
 */
function clientHeaders(platform, client) {
  const platformName = platform === 'darwin' ? 'desktop-mac'
    : platform === 'win32' ? 'desktop-win'
      : platform === 'linux' ? 'desktop-linux'
        : 'web'
  const language = client.locale.toLowerCase().split(/[-_]/)[0] === 'zh' ? 'zh_CN' : 'en_US'
  return {
    'x-client-bundle-id': '',
    'x-client-platform': platformName,
    'x-client-version': client.version,
    'x-client-locale': language,
    'x-client-timezone-offset': String(client.timezoneOffsetSeconds),
  }
}

/**
 * Read the Platform summary with the stored account grant.
 * @param {object} session - PlatformSession returned by the account service.
 * @param {unknown} platform - account provider's desktop platform configuration.
 * @param {{ version: string, locale: string, timezoneOffsetSeconds: number }} client - UI identity.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Promise<{ ok: true, value: object } | { ok: false, error: string }>} normalized summary outcome.
 */
async function readSummary(session, platform, client, signal) {
  const headers = new Headers(session.requestHeaders ?? {})
  for (const [name, value] of Object.entries(clientHeaders(platform, client))) headers.set(name, value)
  headers.set('x-dsh-auth-token', session.token)
  let response
  try {
    response = await fetch(`${session.origin}/api/v0/users/get_user_summary`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
  } catch (error) {
    if (signal.aborted) return { ok: false, error: 'cancelled' }
    console.warn('[account-meter] summary request failed', { error: error?.name ?? 'error' })
    return { ok: false, error: 'network' }
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined)
    return { ok: false, error: 'expired' }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return { ok: false, error: 'network' }
  }
  let text
  try {
    text = await response.text()
  } catch {
    return { ok: false, error: 'network' }
  }
  if (text.length > MAX_RESPONSE_CHARS) return { ok: false, error: 'protocol' }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return { ok: false, error: 'protocol' }
  }
  if (payload?.code === 40003) return { ok: false, error: 'expired' }
  if (payload?.code !== 0 || payload.data?.biz_code !== 0) return { ok: false, error: 'protocol' }
  const data = payload.data.biz_data
  if (data === null || typeof data !== 'object') return { ok: false, error: 'protocol' }
  const normalWallets = wallets(data.normal_wallets)
  const bonusWallets = wallets(data.bonus_wallets)
  if (normalWallets === null || bonusWallets === null) return { ok: false, error: 'protocol' }
  const totalCosts = costs(data.total_costs)
  return {
    ok: true,
    value: {
      normalWallets,
      bonusWallets,
      ...(totalCosts === undefined ? {} : { totalCosts }),
      accountId: typeof session.userId === 'string' ? session.userId : null,
      capturedAt: Date.now(),
    },
  }
}

/**
 * Register the owner-only snapshot route used by the browser half.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    auth: 'required',
    resource: async (request, peer) => {
      if (peer?.principal?.kind !== 'owner') return json(403, { ok: false, error: 'forbidden' })
      const url = new URL(request.url)
      const version = parameter(url.searchParams.get('version'), 64)
      const locale = parameter(url.searchParams.get('locale'), 32)
      const tzText = url.searchParams.get('tz')
      const tz = tzText === null ? Number.NaN : Number(tzText)
      if (version === null || locale === null || !Number.isInteger(tz) || tz < -86_400 || tz > 86_400) {
        return json(400, { ok: false, error: 'bad-request' })
      }
      const account = ctx.get('deepseekAccount')
      if (account === undefined) return json(503, { ok: false, error: 'unavailable' })
      let session
      try {
        session = await account.getPlatformSession()
      } catch {
        return json(200, { ok: false, error: 'protocol' })
      }
      if (session === null || session === undefined) return json(200, { ok: true, value: null })
      const result = await readSummary(session, account.platform ?? null, {
        version, locale, timezoneOffsetSeconds: tz,
      }, request.signal)
      if (!result.ok) console.warn('[account-meter] summary unavailable', { error: result.error })
      return json(200, result)
    },
  }), 'account-meter: snapshot route')
}
