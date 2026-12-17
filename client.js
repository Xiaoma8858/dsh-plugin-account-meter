window.__ModuleLoader__.load({
  id: '@local/dsh-account-meter',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'accountMeter'
    const ROUTE = '/dsh-plugin/account-meter/snapshot'
    const STORAGE_KEY = 'dsh-account-meter:v1'
    const POLL_INTERVAL_MS = 15_000
    const SETTLE_MS = 1_200
    // The Platform posts account charges in delayed installments. Keep folding
    // post-turn samples for five minutes so a turn's full cost can settle.
    const SETTLE_WINDOW_MS = 5 * 60 * 1_000
    const BEFORE_MAX_AGE_MS = 60_000
    const MAX_OBSERVATIONS = 2_000
    const PERSIST_OBSERVATIONS = 600
    const OBSERVATION_MAX_AGE_MS = 24 * 60 * 60 * 1_000
    const CURRENCY_SYMBOL = { CNY: '¥', USD: '$' }
    const DECIMAL = /^(-)?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/

    // ---------------------------------------------------------------------
    // Decimal money arithmetic. All amounts stay decimal strings / BigInts;
    // no floating point values touch displayed balances or costs.
    // ---------------------------------------------------------------------

    function parseDecimal(input) {
      if (typeof input !== 'string') return null
      const match = DECIMAL.exec(input.trim())
      if (match === null) return null
      const whole = match[2] ?? '0'
      const fraction = match[2] !== undefined ? (match[3] ?? '') : (match[4] ?? '')
      let digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, '')
      if (digits.length === 0) digits = '0'
      const exponent = match[5] ? Number.parseInt(match[5], 10) : 0
      if (!Number.isFinite(exponent) || Math.abs(exponent) > 80) return null
      let scale = fraction.length - exponent
      if (!Number.isFinite(scale)) return null
      if (scale < 0) {
        digits += '0'.repeat(-scale)
        scale = 0
      }
      if (scale > 40) return null
      return { value: BigInt(digits) * (match[1] === '-' ? -1n : 1n), scale }
    }

    function addDecimal(left, right) {
      if (left.scale === right.scale) return { value: left.value + right.value, scale: left.scale }
      if (left.scale < right.scale) {
        return { value: left.value * 10n ** BigInt(right.scale - left.scale) + right.value, scale: right.scale }
      }
      return { value: left.value + right.value * 10n ** BigInt(left.scale - right.scale), scale: left.scale }
    }

    function subDecimal(left, right) {
      if (left.scale === right.scale) return { value: left.value - right.value, scale: left.scale }
      if (left.scale < right.scale) {
        return { value: left.value * 10n ** BigInt(right.scale - left.scale) - right.value, scale: right.scale }
      }
      return { value: left.value - right.value * 10n ** BigInt(left.scale - right.scale), scale: left.scale }
    }

    function decimalToString(decimal) {
      if (decimal.scale === 0) return decimal.value.toString()
      const negative = decimal.value < 0n
      const digits = (negative ? -decimal.value : decimal.value).toString().padStart(decimal.scale + 1, '0')
      return `${negative ? '-' : ''}${digits.slice(0, -decimal.scale)}.${digits.slice(-decimal.scale)}`
    }

    function formatDecimal(decimal, maxDecimals, minDecimals) {
      const negative = decimal.value < 0n
      const absolute = negative ? -decimal.value : decimal.value
      let targetScale = Math.min(decimal.scale, maxDecimals)
      let units = absolute
      if (decimal.scale > targetScale) units = absolute / 10n ** BigInt(decimal.scale - targetScale)
      if (targetScale < minDecimals) {
        units *= 10n ** BigInt(minDecimals - targetScale)
        targetScale = minDecimals
      }
      const digits = units.toString().padStart(targetScale + 1, '0')
      const integer = targetScale === 0 ? digits : digits.slice(0, -targetScale)
      const fraction = targetScale === 0 ? '' : digits.slice(-targetScale)
      const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      const text = targetScale === 0 ? grouped : `${grouped}.${fraction}`
      if (absolute > 0n && units === 0n) {
        return { text: `0.${'0'.repeat(Math.max(0, maxDecimals - 1))}1`, negative, tiny: true }
      }
      return { text, negative, tiny: false }
    }

    function currencySymbol(currency) {
      return CURRENCY_SYMBOL[currency] ?? `${currency} `
    }

    function formatMoney(decimal, currency, options = {}) {
      const { maxDecimals = 4, minDecimals = 2 } = options
      const formatted = formatDecimal(decimal, maxDecimals, minDecimals)
      const symbol = currencySymbol(currency)
      if (formatted.tiny) return `${formatted.negative ? '>' : '<'}${formatted.negative ? '-' : ''}${symbol}${formatted.text}`
      return `${formatted.negative ? '-' : ''}${symbol}${formatted.text}`
    }

    // ---------------------------------------------------------------------
    // Snapshot normalization and observation history.
    // ---------------------------------------------------------------------

    function normalizeWallets(list) {
      if (!Array.isArray(list)) return []
      const result = []
      for (const wallet of list) {
        if (wallet === null || typeof wallet !== 'object') continue
        if (wallet.currency !== 'CNY' && wallet.currency !== 'USD') continue
        if (parseDecimal(wallet.balance) === null) continue
        result.push({ currency: wallet.currency, balance: wallet.balance })
      }
      return result
    }

    function mapToStrings(map) {
      const result = {}
      for (const [currency, decimal] of Object.entries(map)) result[currency] = decimalToString(decimal)
      return result
    }

    function makeSnapshot(normalRaw, bonusRaw, costRaw, accountId, capturedAt) {
      const normal = normalizeWallets(normalRaw)
      const bonus = normalizeWallets(bonusRaw)
      const wallets = {}
      for (const wallet of [...normal, ...bonus]) {
        const decimal = parseDecimal(wallet.balance)
        if (decimal === null) continue
        wallets[wallet.currency] = wallets[wallet.currency] === undefined
          ? decimal : addDecimal(wallets[wallet.currency], decimal)
      }
      const costs = {}
      if (Array.isArray(costRaw)) {
        for (const entry of costRaw) {
          if (entry === null || typeof entry !== 'object') continue
          if (entry.currency !== 'CNY' && entry.currency !== 'USD') continue
          const decimal = parseDecimal(entry.amount)
          if (decimal === null) continue
          costs[entry.currency] = costs[entry.currency] === undefined
            ? decimal : addDecimal(costs[entry.currency], decimal)
        }
      }
      return {
        normal,
        bonus,
        wallets,
        costs: Object.keys(costs).length === 0 ? null : costs,
        accountId: typeof accountId === 'string' ? accountId : null,
        capturedAt: Number.isFinite(capturedAt) ? capturedAt : Date.now(),
      }
    }

    function validateStoredObservation(entry) {
      if (entry === null || typeof entry !== 'object' || !Number.isFinite(entry.t)) return null
      if (entry.wallets === null || typeof entry.wallets !== 'object') return null
      const wallets = {}
      for (const currency of ['CNY', 'USD']) {
        const value = entry.wallets[currency]
        if (typeof value === 'string' && parseDecimal(value) !== null) wallets[currency] = value
      }
      if (Object.keys(wallets).length === 0) return null
      const observation = { t: entry.t, wallets }
      if (entry.costs !== null && typeof entry.costs === 'object') {
        const costs = {}
        for (const currency of ['CNY', 'USD']) {
          const value = entry.costs[currency]
          if (typeof value === 'string' && parseDecimal(value) !== null) costs[currency] = value
        }
        if (Object.keys(costs).length > 0) observation.costs = costs
      }
      return observation
    }

    function loadPersisted() {
      try {
        const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
        if (typeof raw !== 'string') return { accountId: null, observations: [] }
        const parsed = JSON.parse(raw)
        const accountId = typeof parsed?.accountId === 'string' ? parsed.accountId : null
        const observations = Array.isArray(parsed?.observations)
          ? parsed.observations.map(validateStoredObservation).filter(Boolean) : []
        observations.sort((left, right) => left.t - right.t)
        return { accountId, observations }
      } catch {
        return { accountId: null, observations: [] }
      }
    }

    function persist(accountId, observations) {
      try {
        globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify({
          accountId,
          observations: observations.slice(-PERSIST_OBSERVATIONS),
        }))
      } catch {
        // Storage is optional; an unavailable localStorage only loses history.
      }
    }

    function clearPersisted() {
      try {
        globalThis.localStorage?.removeItem(STORAGE_KEY)
      } catch {
        // Optional storage.
      }
    }

    function appendObservation(observations, observation, now) {
      const next = []
      for (const entry of observations) if (now - entry.t <= OBSERVATION_MAX_AGE_MS) next.push(entry)
      next.push(observation)
      if (next.length > MAX_OBSERVATIONS) next.splice(0, next.length - MAX_OBSERVATIONS)
      return next
    }

    // ---------------------------------------------------------------------
    // Turn-cost analysis: compare the observation just before the turn with
    // the observation after settlement (so a slow platform write is caught),
    // falling back to the first post-turn sample when no settled sample exists.
    // ---------------------------------------------------------------------

    function observationBefore(observations, time) {
      for (let index = observations.length - 1; index >= 0; index -= 1) {
        if (observations[index].t <= time) return observations[index]
      }
      return null
    }

    function observationAfter(observations, endTime, exclusiveTime = Number.NEGATIVE_INFINITY) {
      let first = null
      let latestInWindow = null
      for (const observation of observations) {
        if (observation.t < endTime || observation.t <= exclusiveTime) continue
        if (first === null) first = observation
        if (observation.t <= endTime + SETTLE_WINDOW_MS) latestInWindow = observation
      }
      return latestInWindow ?? first
    }

    function analyzeTurnCost(observations, startTime, endTime, previousEndTime = null) {
      if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) {
        return { known: false, reason: 'no-time', parts: [], before: null, after: null }
      }
      // When the previous turn is still settling, anchor this turn on that
      // turn's settlement sample so a delayed charge is never counted twice.
      const previousAfter = Number.isFinite(previousEndTime)
        ? observationAfter(observations, previousEndTime)
        : null
      const baselineTime = previousAfter !== null && previousAfter.t > startTime
        ? previousAfter.t
        : startTime
      const before = observationBefore(observations, baselineTime)
      if (before === null) return { known: false, reason: 'no-before', parts: [], before: null, after: null }
      if (startTime - before.t > BEFORE_MAX_AGE_MS) {
        return { known: false, reason: 'no-before', parts: [], before, after: null }
      }
      const after = observationAfter(observations, endTime, before.t)
      if (after === null) return { known: false, reason: 'no-after', parts: [], before, after: null }

      const currencies = new Set([
        ...Object.keys(before.wallets ?? {}), ...Object.keys(after.wallets ?? {}),
        ...Object.keys(before.costs ?? {}), ...Object.keys(after.costs ?? {}),
      ])
      const parts = []
      for (const currency of currencies) {
        let spent = null
        const beforeCost = before.costs?.[currency]
        const afterCost = after.costs?.[currency]
        if (beforeCost !== undefined && afterCost !== undefined) {
          const costDelta = subDecimal(parseDecimal(afterCost), parseDecimal(beforeCost))
          if (costDelta.value > 0n) spent = costDelta
        }
        if (spent === null) {
          const beforeWallet = before.wallets[currency]
          const afterWallet = after.wallets[currency]
          if (beforeWallet !== undefined && afterWallet !== undefined) {
            const walletDelta = subDecimal(parseDecimal(beforeWallet), parseDecimal(afterWallet))
            if (walletDelta.value > 0n) spent = walletDelta
          }
        }
        if (spent === null && beforeCost !== undefined && afterCost !== undefined) {
          const costDelta = subDecimal(parseDecimal(afterCost), parseDecimal(beforeCost))
          if (costDelta.value === 0n) spent = costDelta
        }
        if (spent === null) {
          const beforeWallet = before.wallets[currency]
          const afterWallet = after.wallets[currency]
          if (beforeWallet !== undefined && afterWallet !== undefined) {
            const walletDelta = subDecimal(parseDecimal(beforeWallet), parseDecimal(afterWallet))
            if (walletDelta.value === 0n) spent = walletDelta
          }
        }
        if (spent !== null) parts.push({ currency, value: spent })
      }
      if (parts.length === 0) return { known: false, reason: 'no-data', parts: [], before, after }
      const nonZero = parts.filter(part => part.value.value !== 0n)
      const chosen = nonZero.length > 0 ? nonZero
        : parts.filter(part => part.currency === 'CNY').length > 0
          ? parts.filter(part => part.currency === 'CNY')
          : parts.slice(0, 1)
      return { known: true, reason: null, parts: chosen, before, after }
    }

    function currencyLabel(currency) {
      return CURRENCY_SYMBOL[currency] ?? currency
    }

    function formatClock(time) {
      const date = new Date(time)
      const pad = value => String(value).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    // ---------------------------------------------------------------------
    // Copy.
    // ---------------------------------------------------------------------

    const zh = {
      'balance.prefix': '余额',
      'balance.title': '账户可用余额',
      'balance.normal': '充值余额',
      'balance.bonus': '赠金余额',
      'balance.totalCost': '平台累计消费',
      'balance.loading': '…',
      'balance.signedOut': '未登录',
      'balance.expired': '登录已失效',
      'balance.unavailable': '—',
      'balance.loadingHint': '正在获取账户余额…',
      'balance.signedOutHint': '登录 DeepSeek 账号后显示余额',
      'balance.expiredHint': '登录信息已失效，请重新登录 DeepSeek 账号',
      'balance.failedHint': '余额获取失败，点击重试',
      'balance.staleHint': '上次刷新失败，当前显示的是上一次成功获取的余额',
      'updated': '更新于',
      'clickToRefresh': '点击刷新',
      'cost.prefix': '消耗',
      'cost.title': '本轮账户余额消耗',
      'cost.unknown': '—',
      'cost.pending': '…',
      'cost.unknownHint': '本轮开始前或结算后尚未采样到余额（插件启用前已开始的轮次无法计算）。请保持页面打开并点击刷新重试。',
      'cost.pendingHint': '本轮已结束，正在等待结算后的余额采样，稍后会自动更新。',
      'cost.noBeforeHint': '本轮开始前 60 秒内没有余额采样（插件启用前已开始的轮次，或页面长时间未刷新），刷新无法补回，因此无法计算本轮消耗。',
      'cost.noDataHint': '本轮前后已有余额采样，但缺少可比较的币种数据，无法计算本轮消耗。',
      'cost.settlingHint': '平台扣费可能分批到账；本轮结束后 5 分钟内会继续自动补算，当前按已观测到的余额变化显示。',
      'cost.note': '按平台实际扣费与余额变化计算',
      'cost.balanceChange': '余额变化',
      'cost.signedOutHint': '登录 DeepSeek 账号后可计算本轮消耗',
      'cost.expiredHint': '登录信息已失效，无法读取本轮消耗',
    }

    const en = {
      'balance.prefix': 'Balance',
      'balance.title': 'Available account balance',
      'balance.normal': 'Topped-up',
      'balance.bonus': 'Granted',
      'balance.totalCost': 'Platform cumulative spend',
      'balance.loading': '…',
      'balance.signedOut': 'Not signed in',
      'balance.expired': 'Sign-in expired',
      'balance.unavailable': '—',
      'balance.loadingHint': 'Loading account balance…',
      'balance.signedOutHint': 'Sign in to your DeepSeek account to show the balance',
      'balance.expiredHint': 'Your sign-in expired. Sign in to DeepSeek again.',
      'balance.failedHint': 'Could not load the balance. Click to retry.',
      'balance.staleHint': 'The last refresh failed; showing the most recently loaded balance',
      'updated': 'Updated',
      'clickToRefresh': 'Click to refresh',
      'cost.prefix': 'Cost',
      'cost.title': 'Account balance consumed this turn',
      'cost.unknown': '—',
      'cost.pending': '…',
      'cost.unknownHint': 'No balance sample was captured before this turn started or after it settled (turns already in progress when the plugin was enabled cannot be calculated). Keep the page open and click to retry.',
      'cost.pendingHint': 'This turn ended and the post-settlement balance sample is still pending. It updates automatically.',
      'cost.noBeforeHint': 'No balance sample was captured in the 60 seconds before this turn started (for example, a turn already running when the plugin was enabled, or after the page was inactive). Refreshing cannot recover it, so this turn’s cost cannot be calculated.',
      'cost.noDataHint': 'Samples exist around this turn, but no comparable currency data is available, so this turn’s cost cannot be calculated.',
      'cost.settlingHint': 'Platform charges can arrive in installments. This turn is recalculated for five minutes after it ends; the amount reflects the charges observed so far.',
      'cost.note': 'Calculated from actual platform charges and the balance change',
      'cost.balanceChange': 'Balance change',
      'cost.signedOutHint': 'Sign in to your DeepSeek account to calculate this turn’s cost',
      'cost.expiredHint': 'Your sign-in expired, so this turn’s cost cannot be read',
    }

    // ---------------------------------------------------------------------
    // Icons (inline, currentColor, no external assets).
    // ---------------------------------------------------------------------

    function WalletIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('rect', { x: 1.75, y: 3.5, width: 12.5, height: 9, rx: 2.25 }),
      h('path', { d: 'M10.1 6.35h3.05a1.4 1.4 0 0 1 1.4 1.4v0.5a1.4 1.4 0 0 1-1.4 1.4H10.1a1.65 1.65 0 0 1 0-3.3Z' }),
      h('circle', { cx: 11.8, cy: 8, r: 0.6, fill: 'currentColor', stroke: 'none' }))
    }

    function CostIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.1, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('circle', { cx: 8, cy: 8, r: 5.7 }),
      h('path', { d: 'M5.75 4.9 8 7.55l2.25-2.65M8 7.55v3.6M6.05 8.35h3.9M6.05 10h3.9' }))
    }

    // ---------------------------------------------------------------------
    // Balance store: shared by the header pill and every turn-cost pill.
    // ---------------------------------------------------------------------

    function createStore(ctx) {
      const boot = globalThis.__DSH_BOOT__
      const version = boot && boot.release && typeof boot.release.version === 'string' && boot.release.version.length > 0
        ? boot.release.version : '0.0.0'
      const persisted = loadPersisted()
      let state = {
        status: 'idle',
        normal: [],
        bonus: [],
        accountId: persisted.accountId,
        fetchedAt: persisted.observations.length > 0 ? persisted.observations[persisted.observations.length - 1].t : null,
        error: null,
        refreshing: false,
        observations: persisted.observations,
      }
      let disposed = false
      let started = false
      let inflight = null
      let followUp = null
      let timer = null
      let lastAttempt = 0
      let hostRouteFailures = 0
      let hostRouteDisabledUntil = 0
      let manualBusy = 0
      const listeners = new Set()

      function publish(patch) {
        if (disposed) return
        state = { ...state, ...patch }
        for (const listener of listeners) {
          try { listener() } catch { /* a subscriber failure must not stop other subscribers */ }
        }
      }

      const source = {
        getSnapshot: () => state,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }

      function markSignedOut() {
        clearPersisted()
        publish({
          status: 'signed-out', normal: [], bonus: [], accountId: null,
          fetchedAt: null, error: null, observations: [],
        })
      }

      function clientMetadata() {
        const snapshot = ctx.locale.getSnapshot()
        return {
          version,
          locale: typeof snapshot?.active === 'string' ? snapshot.active : 'en',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        }
      }

      function routeUrl(meta) {
        // Private-scheme and IPC desktop pages cannot reach the Host's HTTP route;
        // they go straight to the account Remote fallback instead of a CORS failure.
        const pageIsHttp = typeof location !== 'undefined'
          && (location.protocol === 'http:' || location.protocol === 'https:')
        if (!pageIsHttp) return ''
        let base = ''
        const transport = globalThis.__DSH_TRANSPORT__
        if (transport && typeof transport.streamBaseUrl === 'string') {
          try {
            const url = new URL(transport.streamBaseUrl)
            if (url.protocol === 'http:' || url.protocol === 'https:') base = url.origin
          } catch { /* fall back to the page origin */ }
        }
        if (base.length === 0) base = location.origin
        const query = new URLSearchParams({
          version: meta.version, locale: meta.locale, tz: String(meta.timezoneOffsetSeconds),
        })
        return `${base}${ROUTE}?${query.toString()}`
      }

      async function readHost(meta) {
        if (Date.now() < hostRouteDisabledUntil) return null
        const url = routeUrl(meta)
        // Desktop pages may be served by a private scheme or IPC bridge; the account
        // Remote below is the fallback whenever the browser cannot reach the route.
        if (url.length === 0) return null
        const controller = new AbortController()
        const timeout = setTimeout(() => { controller.abort() }, 6_000)
        try {
          const response = await fetch(url, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
            signal: controller.signal,
          })
          if (!response.ok) {
            hostRouteFailures += 1
            if (hostRouteFailures >= 2) hostRouteDisabledUntil = Date.now() + 5 * 60 * 1_000
            return null
          }
          const payload = await response.json()
          hostRouteFailures = 0
          return payload
        } catch {
          hostRouteFailures += 1
          if (hostRouteFailures >= 2) hostRouteDisabledUntil = Date.now() + 5 * 60 * 1_000
          return null
        } finally {
          clearTimeout(timeout)
        }
      }

      function fail(error) {
        if (state.status === 'ready' && (state.normal.length > 0 || state.bonus.length > 0)) {
          publish({ error })
        } else {
          publish({ status: 'failed', error })
        }
      }

      function refreshNow(reason) {
        lastAttempt = Date.now()
        const meta = clientMetadata()
        const task = (async () => {
          try {
            let snapshot = null
            let hardError = null
            try {
              const payload = await readHost(meta)
              if (payload !== null && typeof payload === 'object') {
                if (payload.ok === true) {
                  if (payload.value === null) { markSignedOut(); return }
                  const value = payload.value
                  snapshot = makeSnapshot(
                    value.normalWallets, value.bonusWallets, value.totalCosts,
                    value.accountId, value.capturedAt,
                  )
                } else if (payload.error === 'expired') {
                  hardError = 'expired'
                } else if (payload.error === 'signed-out') {
                  markSignedOut()
                  return
                }
              }
            } catch { /* fall through to the account Remote */ }

            if (snapshot === null && hardError === null) {
              try {
                const result = await ctx.remote.account.getBalance(meta)
                if (result && result.ok === true) {
                  const value = result.value
                  if (value === null) { markSignedOut(); return }
                  if (value.status === 'ready') {
                    snapshot = makeSnapshot(value.value, value.bonusWallets, undefined, null, Date.now())
                  } else {
                    hardError = 'balance-failed'
                  }
                } else {
                  hardError = 'remote-failed'
                }
              } catch {
                hardError = 'network'
              }
            }
            if (disposed) return
            if (hardError === 'expired') {
              publish({ status: 'expired', error: 'expired' })
              return
            }
            if (snapshot === null) {
              fail(hardError ?? 'unavailable')
              return
            }

            let observations = state.observations
            if (snapshot.accountId !== null && state.accountId !== null && snapshot.accountId !== state.accountId) {
              observations = []
            }
            const accountId = snapshot.accountId ?? state.accountId
            const observation = { t: snapshot.capturedAt, wallets: mapToStrings(snapshot.wallets) }
            if (snapshot.costs !== null) observation.costs = mapToStrings(snapshot.costs)
            observations = appendObservation(observations, observation, snapshot.capturedAt)
            persist(accountId, observations)
            publish({
              status: 'ready', normal: snapshot.normal, bonus: snapshot.bonus,
              accountId, fetchedAt: snapshot.capturedAt, error: null, observations,
            })
          } catch {
            if (!disposed) fail('unexpected')
          }
        })()
        inflight = task
        void task.catch(() => undefined).finally(() => { if (inflight === task) inflight = null })
        return task
      }

      const FOLLOW_UP_REASONS = new Set(['manual', 'turn-end', 'turn-end-settle', 'turn-cost', 'turn-cost-settle'])

      function refresh(reason) {
        if (disposed) return Promise.resolve()
        if (reason === 'manual') {
          manualBusy += 1
          if (manualBusy === 1) publish({ refreshing: true })
        }
        let result
        if (inflight !== null) {
          if (FOLLOW_UP_REASONS.has(reason)) {
            if (followUp === null) {
              const prior = inflight
              followUp = prior.catch(() => undefined).then(() => {
                followUp = null
                if (inflight === prior) inflight = null
                if (disposed) return undefined
                return refreshNow(reason)
              })
            }
            result = followUp
          } else {
            result = inflight
          }
        } else {
          result = refreshNow(reason)
        }
        if (reason !== 'manual') return result
        return Promise.resolve(result).finally(() => {
          manualBusy = Math.max(0, manualBusy - 1)
          if (manualBusy === 0 && !disposed) publish({ refreshing: false })
        })
      }

      function start() {
        if (started) return () => {}
        started = true
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') void refresh('visible')
        }
        const onFocus = () => {
          if (Date.now() - lastAttempt >= 3_000) void refresh('focus')
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
        const offReset = ctx.on('connection/reset', () => { void refresh('connection') })
        timer = setInterval(() => { void refresh('poll') }, POLL_INTERVAL_MS)
        void refresh('start')
        return () => {
          started = false
          if (timer !== null) { clearInterval(timer); timer = null }
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
          try { offReset() } catch { /* the filter may already be disposed */ }
        }
      }

      function dispose() {
        disposed = true
        listeners.clear()
      }

      return {
        state: source,
        refresh: (reason) => refresh(reason),
        start,
        dispose,
      }
    }

    // ---------------------------------------------------------------------
    // Presentation.
    // ---------------------------------------------------------------------

    function walletParts(normal, bonus) {
      const byCurrency = {}
      for (const [kind, list] of [['normal', normal], ['bonus', bonus]]) {
        for (const wallet of list) {
          const decimal = parseDecimal(wallet.balance)
          if (decimal === null) continue
          const entry = byCurrency[wallet.currency] ?? {
            normal: { value: 0n, scale: 0 }, bonus: { value: 0n, scale: 0 },
          }
          entry[kind] = addDecimal(entry[kind], decimal)
          byCurrency[wallet.currency] = entry
        }
      }
      const order = ['CNY', 'USD']
      return Object.keys(byCurrency)
        .sort((left, right) => {
          const li = order.indexOf(left); const ri = order.indexOf(right)
          return (li === -1 ? 99 : li) - (ri === -1 ? 99 : ri) || left.localeCompare(right)
        })
        .map(currency => {
          const entry = byCurrency[currency]
          return {
            currency,
            normal: entry.normal,
            bonus: entry.bonus,
            total: addDecimal(entry.normal, entry.bonus),
          }
        })
    }

    function describeBalance(state, t) {
      const prefix = t('balance.prefix')
      if (state.status === 'ready') {
        const parts = walletParts(state.normal, state.bonus)
        if (parts.length === 0) {
          return {
            label: `${prefix} ${t('balance.unavailable')}`,
            title: `${t('balance.title')}\n${t('balance.failedHint')}`,
          }
        }
        const money = parts.map(part => formatMoney(part.total, part.currency)).join(' / ')
        const lines = [`${t('balance.title')} ${money}`]
        const latest = state.observations.length > 0 ? state.observations[state.observations.length - 1] : null
        for (const part of parts) {
          lines.push(`${t('balance.normal')} ${formatMoney(part.normal, part.currency)} · ${t('balance.bonus')} ${formatMoney(part.bonus, part.currency)}`)
          const totalCost = latest?.costs?.[part.currency]
          if (typeof totalCost === 'string') {
            const decimal = parseDecimal(totalCost)
            if (decimal !== null) lines.push(`${t('balance.totalCost')} ${formatMoney(decimal, part.currency)}`)
          }
        }
        if (state.error) lines.push(t('balance.staleHint'))
        if (Number.isFinite(state.fetchedAt)) lines.push(`${t('updated')} ${formatClock(state.fetchedAt)} · ${t('clickToRefresh')}`)
        return { label: `${prefix} ${money}`, title: lines.join('\n'), stale: Boolean(state.error) }
      }
      if (state.status === 'signed-out') {
        return { label: `${prefix} ${t('balance.signedOut')}`, title: t('balance.signedOutHint') }
      }
      if (state.status === 'expired') {
        return { label: `${prefix} ${t('balance.expired')}`, title: t('balance.expiredHint') }
      }
      if (state.status === 'failed') {
        return { label: `${prefix} ${t('balance.unavailable')}`, title: `${t('balance.failedHint')}` }
      }
      return { label: `${prefix} ${t('balance.loading')}`, title: t('balance.loadingHint') }
    }

    function describeCost(state, startTime, endTime, t, options = {}) {
      const now = Number.isFinite(options.now) ? options.now : Date.now()
      const previousEndTime = Number.isFinite(options.previousEndTime) ? options.previousEndTime : null
      const result = analyzeTurnCost(state.observations, startTime, endTime, previousEndTime)
      const settling = Number.isFinite(endTime) && now < endTime + SETTLE_WINDOW_MS
      if (!result.known) {
        const accountHint = state.status === 'signed-out' ? t('cost.signedOutHint')
          : state.status === 'expired' ? t('cost.expiredHint') : null
        let label = `${t('cost.prefix')} ${t('cost.unknown')}`
        let hint = accountHint
        let canRetry = false
        if (hint === null) {
          if (result.reason === 'no-after') {
            label = `${t('cost.prefix')} ${t('cost.pending')}`
            hint = t('cost.pendingHint')
          } else if (result.reason === 'no-before') {
            hint = t('cost.noBeforeHint')
          } else if (result.reason === 'no-data') {
            hint = t('cost.noDataHint')
          } else {
            hint = t('cost.unknownHint')
            canRetry = true
          }
        }
        const lines = [t('cost.title'), hint]
        if (canRetry) lines.push(t('clickToRefresh'))
        return {
          label,
          title: lines.join('\n'),
          pending: result.reason === 'no-after' && accountHint === null,
        }
      }
      const zero = result.parts.every(part => part.value.value === 0n)
      if (settling && zero) {
        return {
          label: `${t('cost.prefix')} ${t('cost.pending')}`,
          title: [t('cost.title'), t('cost.settlingHint')].join('\n'),
          pending: true,
        }
      }
      const money = result.parts.map(part => formatMoney(part.value, part.currency)).join(' / ')
      const lines = [t('cost.title'), `${t('cost.prefix')} ${money}`]
      for (const part of result.parts) {
        if (result.before === null || result.after === null) continue
        const beforeWallet = result.before.wallets[part.currency]
        const afterWallet = result.after.wallets[part.currency]
        if (beforeWallet === undefined || afterWallet === undefined) continue
        const beforeDec = parseDecimal(beforeWallet)
        const afterDec = parseDecimal(afterWallet)
        if (beforeDec === null || afterDec === null) continue
        lines.push(`${t('cost.balanceChange')} ${formatMoney(beforeDec, part.currency)} → ${formatMoney(afterDec, part.currency)}`)
      }
      if (result.after !== null) lines.push(`${t('updated')} ${formatClock(result.after.t)} · ${t('clickToRefresh')}`)
      if (settling) lines.push(t('cost.settlingHint'))
      lines.push(t('cost.note'))
      return { label: `${t('cost.prefix')} ${money}`, title: lines.join('\n'), pending: settling }
    }

    function findTurnTail(snapshot, messageId) {
      if (snapshot === null || snapshot === undefined || snapshot.nodes === undefined) return undefined
      let found
      for (const node of snapshot.nodes.values()) {
        if (node.kind !== 'turn-tail') continue
        const closing = node.data?.closing
        if (closing !== null && closing !== undefined
          && closing.finalNode !== null && closing.finalNode !== undefined
          && closing.finalNode.messageId === messageId) {
          found = node
        }
      }
      return found
    }

    function turnRange(tail) {
      const location = tail?.location
      const turn = location !== null && location !== undefined
        && (location.kind === 'turn' || location.kind === 'step') ? location.turn : undefined
      const start = turn?.start?.time
      const end = turn?.end?.time
      return {
        startTime: Number.isFinite(start) ? start : null,
        endTime: Number.isFinite(end) ? end : null,
      }
    }

    function previousTurnEnd(snapshot, turn) {
      const timeline = snapshot?.timeline
      if (timeline === undefined || timeline === null || !Array.isArray(timeline.turnOrder)) return null
      const index = timeline.turnOrder.indexOf(turn)
      for (let i = index - 1; i >= 0; i -= 1) {
        const previous = timeline.turns?.get(timeline.turnOrder[i])
        const time = previous?.end?.time
        if (Number.isFinite(time)) return time
      }
      return null
    }

    function BalancePill({ useBalance, refresh, t, sessionId, useSessionStatus }) {
      const state = useBalance(value => value)
      const running = useSessionStatus(statuses => statuses?.get(sessionId)?.running)
      const previous = React.useRef(running)
      const descriptionId = React.useId()
      React.useEffect(() => {
        const was = previous.current
        previous.current = running
        if (was === false && running === true) void refresh('turn-start')
        if (was === true && running === false) {
          void refresh('turn-end')
          const first = setTimeout(() => { void refresh('turn-end-settle') }, SETTLE_MS)
          const second = setTimeout(() => { void refresh('turn-end-settle') }, 3_500)
          return () => {
            clearTimeout(first)
            clearTimeout(second)
          }
        }
        return undefined
      }, [running, refresh])
      const info = describeBalance(state, t)
      const onClick = React.useCallback(() => { void refresh('manual') }, [refresh])
      return h('button', {
        type: 'button',
        className: 'dsh-account-meter-header',
        'data-account-meter': 'balance',
        'data-status': state.status,
        'data-stale': info.stale ? '' : undefined,
        'data-refreshing': state.refreshing ? '' : undefined,
        'aria-busy': state.refreshing ? 'true' : undefined,
        title: info.title,
        'aria-label': info.label,
        'aria-describedby': descriptionId,
        onClick,
      }, h(WalletIcon), h('span', { className: 'dsh-account-meter-header-label' }, info.label),
      h('span', { id: descriptionId, className: 'dsh-account-meter-sr' }, info.title))
    }

    function TurnCostPill({ useBalance, refresh, t, useChat, messageId }) {
      const state = useBalance(value => value)
      const tail = useChat(snapshot => findTurnTail(snapshot, messageId))
      const turn = tail?.location?.turn?.turn
      const previousEndTime = useChat(snapshot => previousTurnEnd(snapshot, turn))
      const range = turnRange(tail)
      const descriptionId = React.useId()
      const onClick = React.useCallback(() => { void refresh('manual') }, [refresh])
      React.useEffect(() => {
        if (range.endTime === null || Date.now() - range.endTime > SETTLE_WINDOW_MS) return undefined
        void refresh('turn-cost')
        const timerId = setTimeout(() => { void refresh('turn-cost-settle') }, SETTLE_MS + 300)
        return () => { clearTimeout(timerId) }
      }, [range.endTime, refresh])
      if (tail === undefined || range.startTime === null || range.endTime === null) return null
      const info = describeCost(state, range.startTime, range.endTime, t, { previousEndTime })
      return h('span', { className: 'dsh-account-meter-cost' },
        h('button', {
          type: 'button',
          className: 'dsh-account-meter-pill',
          'data-account-meter': 'turn-cost',
          'data-pending': info.pending ? '' : undefined,
          'data-refreshing': state.refreshing ? '' : undefined,
          'aria-busy': state.refreshing ? 'true' : undefined,
          title: info.title,
          'aria-label': info.label,
          'aria-describedby': descriptionId,
          onClick,
        }, h(CostIcon), h('span', { className: 'dsh-account-meter-label' }, info.label),
        h('span', { id: descriptionId, className: 'dsh-account-meter-sr' }, info.title)))
    }

    const STYLES = `
.dsh-account-meter-header {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  max-width: 170px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, #5b6472);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-account-meter-header svg {
  width: 15px;
  height: 15px;
  flex: none;
}
.dsh-account-meter-header-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-account-meter-header:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-primary, #111827);
}
.dsh-account-meter-header:focus-visible,
.dsh-account-meter-pill:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe);
  outline-offset: 1px;
}
.dsh-account-meter-cost {
  display: inline-flex;
  min-width: 0;
}
.dsh-account-meter-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  min-width: 0;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #5b6472));
  font-family: inherit;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-account-meter-pill svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
  flex: none;
}
.dsh-account-meter-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-secondary, #5b6472);
}
.dsh-account-meter-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-account-meter-header[data-stale],
.dsh-account-meter-pill[data-pending] {
  opacity: 0.65;
}
.dsh-account-meter-header[data-refreshing] svg,
.dsh-account-meter-pill[data-refreshing] svg {
  animation: dsh-account-meter-pulse 1s ease-in-out infinite;
}
@keyframes dsh-account-meter-pulse {
  50% { opacity: 0.35; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-account-meter-header[data-refreshing] svg,
  .dsh-account-meter-pill[data-refreshing] svg {
    animation: none;
  }
}
.dsh-account-meter-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  white-space: nowrap;
}
@media (max-width: 700px) {
  .dsh-account-meter-header {
    max-width: 120px;
  }
}
`

    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      const style = document.createElement('style')
      style.setAttribute('data-dsh-account-meter', '')
      style.textContent = STYLES
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    function install(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en }), 'account-meter: dictionaries')
      ctx.effect(() => installStyles(), 'account-meter: styles')
      ctx.remoteAccess.whenAccess('account/watch', () => {
        const store = createStore(ctx)
        const stop = store.start()
        const disposeBalance = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'account-balance',
          order: 0,
          locale: NS,
          inject: () => ({
            hooks: { balance: store.state },
            refresh: (reason) => store.refresh(reason),
          }),
        }, BalancePill))
        const disposeCost = ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'account-turn-cost',
          order: 30,
          locale: NS,
          inject: () => ({
            hooks: { balance: store.state },
            refresh: (reason) => store.refresh(reason),
          }),
        }, TurnCostPill))
        return () => {
          try { disposeCost?.() } catch { /* already disposed */ }
          try { disposeBalance?.() } catch { /* already disposed */ }
          stop()
          store.dispose()
        }
      })
    }

    if (globalThis.__DSH_ACCOUNT_METER_TEST__ === true) {
      globalThis.__DSH_ACCOUNT_METER_TEST_API__ = {
        parseDecimal, addDecimal, subDecimal, decimalToString, formatDecimal, formatMoney,
        makeSnapshot, analyzeTurnCost, appendObservation, describeBalance, describeCost,
        findTurnTail, turnRange, previousTurnEnd, BalancePill, TurnCostPill, createStore, STYLES, zh, en,
      }
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.account', 'remoteAccess', 'uiSession', 'uiSession.sessionStatus'],
      apply(ctx) { install(ctx) },
    }
  },
})
