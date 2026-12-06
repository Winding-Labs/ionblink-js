// End-to-end check in real headless Chrome (the system install, driven by playwright-core): every install path
// against the mock ingest, the expected events, and no secret in any lane. `bun run verify` (builds first).
//
//   CHROME=/path/to/chrome bun run verify   (default: /Applications/Google Chrome.app on macOS)
//
// Scenarios:
//   A. inline snippet, US visitor: full + replay. Clicks, rage and dead clicks, a form with password / email / card,
//      SPA navigation, errors, a DOM mutation with PII, identify, scroll, then leaving the page (pagehide beacons).
//   B. inline snippet, EU visitor (config says consent is required): basic mode stores nothing and sends id-free
//      counts; then consent('full') on another page upgrades.
//   C. the one-line script tag (data-key, data-mode="full").
//   D. the npm ESM build with its split chunks (extras, replay with rrweb) through an import map.
//   E. privacy edge cases rrweb's own masking misses: typing in a contenteditable editor, a hidden field, a CSRF meta
//      tag, a masked shadow host, data-* inside a mask, a cross-origin iframe's URL.
//   F. a site with console and network capture on: the inspector chunk loads (with SRI), console lines and fetch/XHR
//      requests join the replay lane as plugin events, masked, and the SDK's own requests stay out.
//   G. browser extensions' UI beside a site's own web component, at 1440 and 390 px (a phone, tapped): the replay keeps
//      the site's text, component and clicks, and holds no byte of the extensions' (a named host an empty box, the
//      others without their shadow roots); its size is printed beside the same page without the extensions.

import { existsSync } from 'node:fs'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { start, type Received } from './server'
import { SENSITIVE_CASES } from '../test/cases'

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}; set CHROME=/path/to/chrome`)
  process.exit(2)
}

const srv = start(0, !process.env.VERBOSE)
const base = srv.url
let failed = 0
const results: string[] = []
function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failed++
  results.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail !== undefined ? '  ' + JSON.stringify(detail).slice(0, 400) : ''}`)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
type Ev = { t: number; e: string; p?: Record<string, unknown> }
const byKey = (k: string): Received[] => srv.received.filter((r) => r.query.k === k)
const eventsOf = (rs: Received[]): Ev[] => rs.filter((r) => r.lane === 'events').flatMap((r) => r.body.events as Ev[])
const names = (rs: Received[]): string[] => eventsOf(rs).map((e) => e.e)

// what was typed or shown that must never leave the page in any lane, in any form
const SECRETS = [
  'hunter2', 'typed.user@example.org', '4111 1111 1111 1111', '4111111111111111', 'Janet', 'SECRET123', 'SECRETINVITE',
  'jane.doe@example.com', '415 555 0134',
]
function leaks(rs: Received[]): string[] {
  const all = JSON.stringify(rs.map((r) => [r.query, r.body]))
  return SECRETS.filter((s) => all.includes(s))
}

async function newPage(b: Browser, tz: string): Promise<{ ctx: BrowserContext; page: Page; errors: string[] }> {
  const ctx = await b.newContext({ timezoneId: tz, viewport: { width: 1280, height: 800 }, locale: 'en-US' })
  const page = await ctx.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text())
  })
  return { ctx, page, errors }
}
const waitFor = (page: Page, fn: string, ms = 5000) => page.waitForFunction(fn, undefined, { timeout: ms })

async function scenarioA(b: Browser): Promise<void> {
  const key = 'ib_pk_demo'
  const { ctx, page, errors } = await newPage(b, 'America/Los_Angeles')
  await page.goto(base + '/')
  await waitFor(page, 'window.ionblink && window.ionblink.state && window.ionblink.state().replay.on === true')
  check('A: replay starts (mode replay, sampled in, chunk loaded with SRI)', true)

  // human-ish input: moves, clicks, typing with delays
  await page.mouse.move(100, 100)
  await page.mouse.move(300, 220, { steps: 12 })
  await page.click('#add')
  const rage = (await page.locator('#rage').boundingBox())!
  for (let i = 0; i < 4; i++) await page.mouse.click(rage.x + rage.width / 2, rage.y + rage.height / 2)
  await page.click('#dead')
  await sleep(2800) // the dead-click window (2.5 s with no change)
  await page.locator('#email').pressSequentially('typed.user@example.org', { delay: 15 })
  await page.locator('#password').pressSequentially('hunter2-Secret!', { delay: 15 })
  await page.locator('#card').pressSequentially('4111 1111 1111 1111', { delay: 15 })
  await page.locator('#first').pressSequentially('Janet', { delay: 15 })
  await page.click('#pay')
  await page.click('#mutate')
  await page.click('#nav-pricing')
  await page.click('#boom')
  await page.click('#reject')
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 300)
  await sleep(300)
  await page.click('#login')
  await sleep(300)
  const state = await page.evaluate('ionblink.state()')
  const ids = (await page.evaluate('ionblink.ids()')) as { anon: string; session: string } | undefined
  await page.evaluate('ionblink.flush()')
  await page.goto('about:blank') // pagehide: the rest goes out by sendBeacon
  await sleep(800)
  await ctx.close()

  const rs = byKey(key)
  const ev = eventsOf(rs)
  const n = names(rs)
  const has = (e: string) => n.includes(e)
  for (const e of ['queued_before_load', '$page', 'added_to_cart', '$click', '$rage_click', '$dead_click', '$form_submit', '$field', '$error', '$set', '$signals', '$page_leave'])
    check(`A: sends ${e}`, has(e), n)
  check('A: the snippet-queued event keeps its place before load', n.indexOf('queued_before_load') >= 0 && n.indexOf('queued_before_load') < 3, n.slice(0, 5))
  const pages = ev.filter((e) => e.e === '$page').map((e) => e.p)
  check('A: SPA navigation is a $page with nav push and the query masked', pages.some((p) => p!.nav === 'push' && p!.path === '/spa/pricing'), pages)
  const errs = ev.filter((e) => e.e === '$error').map((e) => e.p as { kind: string; message: string })
  check('A: JS error and unhandled rejection captured', errs.some((e) => e.kind === 'js') && errs.some((e) => e.kind === 'promise'), errs)
  check('A: error message scrubbed', errs.every((e) => !e.message.includes('@example.com')), errs)
  const rageEv = ev.find((e) => e.e === '$rage_click')
  check('A: rage click target is the coupon button', (rageEv?.p?.target as { sel?: string })?.sel === 'button#rage', rageEv)
  const dead = ev.filter((e) => e.e === '$dead_click').map((e) => (e.p!.target as { sel: string }).sel)
  check('A: dead click on the inert link', dead.includes('a#dead'), dead)
  const submit = ev.find((e) => e.e === '$form_submit')
  check('A: form submit has field types, no values', JSON.stringify(submit?.p) === JSON.stringify({ fields: 4, types: ['email', 'password', 'text'], form: 'checkout', action: '/pay' }), submit)
  const sig = ev.filter((e) => e.e === '$signals').map((e) => e.p as { moves: number; keys: number; clicks: number; acts: number[]; iki_med?: number })
  // keys in the email, password and card fields are not even counted: 'Janet' is the only typing measured
  check('A: $signals summarise pointer, keys and clicks (no raw streams)', sig.some((s) => s.moves > 0 && s.keys === 5 && s.clicks > 3 && Array.isArray(s.acts)), sig)
  const leave = ev.find((e) => e.e === '$page_leave')
  check('A: $page_leave carries engaged_ms and scroll_pct', typeof leave?.p?.engaged_ms === 'number' && typeof leave?.p?.scroll_pct === 'number', leave)
  const batches = rs.filter((r) => r.lane === 'events')
  const ctxs = batches.map((r) => r.body.context as { automation?: Record<string, unknown>; page: { url: string } } | undefined).filter(Boolean)
  // since 0.1.2 the first batch goes at once; the automation hints, read at idle, ride a later batch's context
  check('A: context on the first batch, automation hints on a later one', !!ctxs[0] && batches[0]!.body.context === ctxs[0] && ctxs.some((c) => !!c!.automation), ctxs.map((c) => !!c!.automation))
  check('A: page URLs keep no query values', ctxs.every((c) => !/coupon=(?!\*)/.test(c!.page.url)), ctxs.map((c) => c!.page.url))
  check('A: identify tags later batches with the person', batches.some((r) => r.body.person === 'user_42'))
  check('A: one anonymous id and session across batches', new Set(batches.map((r) => r.body.anon)).size === 1 && batches[0]!.body.anon === ids?.anon, [...new Set(batches.map((r) => r.body.anon))])
  check('A: seq strictly increases per lane', batches.every((r, i) => i === 0 || (r.body.seq as number) > (batches[i - 1]!.body.seq as number)), batches.map((r) => r.body.seq))
  check('A: events are coalesced (several per request)', ev.length / batches.length >= 3, { events: ev.length, batches: batches.length })
  check('A: events go as text/plain (CORS-simple)', batches.every((r) => (r.headers['content-type'] || '').startsWith('text/plain')))
  check('A: fetch batches over 1 KB are gzipped (z=gzip)', batches.some((r) => r.gzip))
  check('A: every request ≤ 60 KB', rs.every((r) => r.bytes <= 60 * 1024), rs.map((r) => r.bytes))
  const replay = rs.filter((r) => r.lane === 'replay')
  const rtypes = replay.flatMap((r) => (r.body.replay as { type: number }[]).map((e) => e.type))
  check('A: replay lane has meta, full snapshot and incremental events', rtypes.includes(4) && rtypes.includes(2) && rtypes.includes(3), [...new Set(rtypes)])
  check('A: replay query carries s/w/q/b', replay.every((r) => r.query.s && r.query.w && r.query.q !== undefined && r.query.b))
  check('A: identify kept masking at inputs', (state as { mask: string }).mask === 'inputs', state)
  const perf = batches.map((r) => r.body.perf as { main_ms: { max_task: number; over_50: number; over_4: number; total: number } } | undefined).filter(Boolean)
  const lastPerf = perf[perf.length - 1]
  check('A: no SDK task over 50 ms', !!lastPerf && lastPerf.main_ms.over_50 === 0, lastPerf)
  check('A: no $sdk_error', !has('$sdk_error'), ev.filter((e) => e.e === '$sdk_error'))
  check('A: no secret in any lane (events, replay, beacons, query strings)', leaks(rs).length === 0, leaks(rs))
  const rjson = JSON.stringify(replay.map((r) => r.body.replay))
  check('A: replay masks attributes (on* dropped, mailto and tokens masked)', !rjson.includes('setAttribute(') && !rjson.includes('code=SECRET'), null)
  const ownErrors = errors.filter((e) => !/demo failure|demo rejection/.test(e))
  check('A: the SDK raised no error into the page', ownErrors.length === 0, ownErrors)
  results.push(
    `     A: ${ev.length} events in ${batches.length} events requests, ${replay.length} replay requests ` +
      `(${(replay.reduce((s, r) => s + r.bytes, 0) / 1024).toFixed(1)} KB), SDK main thread ${lastPerf?.main_ms.total} ms total, ` +
      `max task ${lastPerf?.main_ms.max_task} ms, ${lastPerf?.main_ms.over_4} tasks over 4 ms; automation ${JSON.stringify(ctxs[0]?.automation)}`,
  )
}

async function scenarioB(b: Browser): Promise<void> {
  const key = 'ib_pk_demo_eu'
  const { ctx, page, errors } = await newPage(b, 'Europe/Berlin')
  await page.goto(base + '/?key=' + key)
  await waitFor(page, "window.ionblink && window.ionblink.state && window.ionblink.state().mode === 'basic'")
  await sleep(200)
  await page.click('#add')
  await page.locator('#password').pressSequentially('hunter2-Secret!', { delay: 10 })
  await page.click('#login') // identify in basic: nothing is kept or sent
  await page.click('#nav-pricing')
  await sleep(200)
  const store = (await page.evaluate(`(async () => ({
    local: localStorage.length, session: sessionStorage.length, cookie: document.cookie,
    idb: indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name) : [],
    ids: ionblink.ids() || null, mode: ionblink.state().mode,
  }))()`)) as { local: number; session: number; cookie: string; idb: string[]; ids: unknown; mode: string }
  await page.goto('about:blank')
  await sleep(500)
  check('B: basic mode before consent in an opt-in region', store.mode === 'basic', store)
  check('B: basic stores nothing (localStorage, sessionStorage, cookies, IndexedDB)', store.local === 0 && store.session === 0 && store.cookie === '' && store.idb.length === 0, store)
  check('B: no ids in basic', store.ids === null)
  const rs = byKey(key)
  check('B: only the basic lane is used', rs.length > 0 && rs.every((r) => r.lane === 'basic'), rs.map((r) => r.lane))
  const views = rs.filter((r) => r.body.view === 1).map((r) => r.body.page)
  check('B: one id-free beacon per page view (/, /spa/pricing)', views.includes('/') && views.includes('/spa/pricing'), views)
  const nm = rs.reduce<Record<string, number>>((m, r) => {
    for (const [k, v] of Object.entries((r.body.names || {}) as Record<string, number>)) m[k] = (m[k] || 0) + v
    return m
  }, {})
  check('B: beacons count event names', (nm.added_to_cart || 0) >= 1 && (nm.queued_before_load || 0) >= 1, nm)
  check('B: beacons carry no ids, events or context', rs.every((r) => !['anon', 'session', 'window', 'person', 'events', 'context'].some((k) => k in r.body)))
  check('B: no secret in basic beacons', leaks(rs).length === 0, leaks(rs))
  check('B: the SDK raised no error into the page', errors.length === 0, errors)

  // consent on another visit upgrades to full
  const key2 = 'ib_pk_demo_eu_consent'
  await page.goto(base + '/?key=' + key2)
  await waitFor(page, "window.ionblink && window.ionblink.state && window.ionblink.state().mode === 'basic'")
  await page.evaluate("ionblink.consent('full')")
  await page.click('#add')
  await page.evaluate('ionblink.flush()')
  await sleep(300)
  const after = (await page.evaluate('({ mode: ionblink.state().mode, ids: !!ionblink.ids(), local: localStorage.length })')) as { mode: string; ids: boolean; local: number }
  const n2 = names(byKey(key2))
  check('B: consent(full) upgrades: ids, storage, events with $consent and the held $page', after.mode === 'full' && after.ids && after.local > 0 && n2.includes('$consent') && n2.includes('$page') && n2.includes('added_to_cart'), { after, n2 })
  await ctx.close()
}

async function scenarioC(b: Browser): Promise<void> {
  const key = 'ib_pk_demo_tag'
  const { ctx, page, errors } = await newPage(b, 'America/New_York')
  await page.goto(base + '/tag.html')
  await waitFor(page, "window.ionblink && window.ionblink.state && window.ionblink.state().mode === 'full'")
  await page.click('#hello')
  await page.evaluate('ionblink.flush()')
  await sleep(200)
  await ctx.close()
  const rs = byKey(key)
  const n = names(rs)
  check('C: script tag auto-inits from data-key, mode full from data-mode', n.includes('$page') && n.includes('hello_clicked'), n)
  check('C: sdk.dist is cdn', rs.some((r) => (r.body.sdk as { dist?: string }).dist === 'cdn'))
  check('C: data-mode full never records replay', rs.every((r) => r.lane !== 'replay'))
  check('C: the SDK raised no error into the page', errors.length === 0, errors)
}

async function scenarioD(b: Browser): Promise<void> {
  const key = 'ib_pk_demo_npm'
  const { ctx, page, errors } = await newPage(b, 'America/Chicago')
  await page.goto(base + '/npm.html')
  await waitFor(page, 'window.ionblink && window.ionblink.state().replay.on === true')
  await page.locator('#password').pressSequentially('hunter2-Secret!', { delay: 10 })
  await page.click('#hello')
  await page.evaluate('ionblink.flush()')
  await page.goto('about:blank')
  await sleep(500)
  await ctx.close()
  const rs = byKey(key)
  const n = names(rs)
  check('D: npm ESM build sends events (npm_loaded, hello_clicked)', n.includes('npm_loaded') && n.includes('hello_clicked') && n.includes('$click'), n)
  check('D: sdk.dist is npm', rs.some((r) => (r.body.sdk as { dist?: string }).dist === 'npm'))
  check('D: replay through the dynamic import chunk', rs.some((r) => r.lane === 'replay'))
  check('D: no secret', leaks(rs).length === 0, leaks(rs))
  const perf = rs.map((r) => r.body.perf as { main_ms: Record<string, number> } | undefined).filter(Boolean)
  results.push(`     D: SDK main thread ${JSON.stringify(perf[perf.length - 1]?.main_ms)}`)
  check('D: the SDK raised no error into the page', errors.length === 0, errors)
}

async function scenarioE(b: Browser): Promise<void> {
  const key = 'ib_pk_demo_privacy'
  const { ctx, page, errors } = await newPage(b, 'America/Denver')
  await page.goto(base + '/privacy.html')
  await waitFor(page, 'window.ionblink && window.ionblink.state && window.ionblink.state().replay.on === true')
  await page.click('#editor')
  await page.keyboard.type(' EDITORTYPED words', { delay: 10 })
  await sleep(300)
  await page.evaluate('ionblink.flush()')
  await page.goto('about:blank')
  await sleep(500)
  await ctx.close()
  const rs = byKey(key)
  const rtypes = rs.filter((r) => r.lane === 'replay').flatMap((r) => (r.body.replay as { type: number }[]).map((e) => e.type))
  check('E: replay recorded the page and the typing (full snapshot, mutations)', rtypes.includes(2) && rtypes.includes(3), [...new Set(rtypes)])
  const all = JSON.stringify(rs.map((r) => [r.query, r.body]))
  const planted = ['EDITORTYPED', 'HIDDENTOKEN42xyz', 'CSRFMETA77token', 'SHADOWTEXT', 'SHADOWTITLE', 'PATIENTNAME', 'IFRAMETOKEN99']
  check('E: nothing planted leaves (contenteditable, hidden field, CSRF meta, masked shadow root, data-* in a mask, iframe URL)', planted.every((s) => !all.includes(s)), planted.filter((s) => all.includes(s)))
  check('E: the SDK raised no error into the page', errors.length === 0, errors)
}

async function scenarioF(b: Browser): Promise<void> {
  const key = 'ib_pk_demo_inspect'
  const { ctx, page, errors } = await newPage(b, 'America/Chicago')
  await page.goto(base + '/?key=' + key)
  await waitFor(page, 'window.ionblink && window.ionblink.state && window.ionblink.state().replay.on === true')
  await sleep(300) // the inspector chunk loads after the recorder starts
  await page.evaluate(`(async () => {
    console.log('checkout opened for', { email: 'jane.doe@example.com', password: 'hunter2', step: 2 })
    console.warn('slow image', 1234)
    console.error(new Error('payment widget failed'))
    await fetch('${base}/api/orders/42?token=SECRET123#frag', { method: 'POST', body: 'card=4111111111111111' })
    await fetch('${base}/api/fail').catch(() => {})
    await new Promise((res) => { const x = new XMLHttpRequest(); x.open('GET', '${base}/api/me?session=SECRETINVITE'); x.onloadend = res; x.send() })
    setTimeout(() => { throw new Error('late failure') }, 0)
  })()`)
  await sleep(2200) // a request waits up to 1.5 s for its timing entry
  await page.evaluate('ionblink.flush()')
  await page.goto('about:blank')
  await sleep(500)
  await ctx.close()
  const rs = byKey(key)
  const plug = rs.filter((r) => r.lane === 'replay').flatMap((r) => (r.body.replay as { type: number; data: { plugin?: string; payload?: unknown } }[]).filter((e) => e.type === 6))
  type Line = { level: string; payload: string[]; trace: string[] }
  type Rq = { url: string; method?: string; status?: number; initiatorType: string; startTime: number; endTime?: number; transferSize?: number; timing?: object }
  const cons = plug.filter((e) => e.data.plugin === 'rrweb/console@1').map((e) => e.data.payload as Line)
  const reqs = plug.filter((e) => e.data.plugin === 'rrweb/network@1').flatMap((e) => (e.data.payload as { requests: Rq[] }).requests)
  check('F: the inspector chunk loaded with SRI', srv.scripts.some((s) => /\/sdk\/i-\w+\.js$/.test(s)), srv.scripts)
  check('F: console lines at their levels (log, warn, error, uncaught)', ['log', 'warn', 'error'].every((l) => cons.some((c) => c.level === l)) && cons.some((c) => c.payload[0] === '"Uncaught"' && c.payload[1] === '"Error: late failure"'), cons)
  check('F: an Error argument carries its frames', cons.some((c) => c.payload[0] === '"Error: payment widget failed"' && c.trace.length > 0), cons.filter((c) => c.level === 'error'))
  const orders = reqs.find((r) => r.url.endsWith('/api/orders/42'))
  check('F: fetch recorded with method, status, times and size (its timing entry); query and fragment gone', !!orders && orders.method === 'POST' && orders.status === 200 && orders.initiatorType === 'fetch' && orders.transferSize! > 0 && orders.endTime! >= orders.startTime, orders)
  check('F: a failed request keeps its status', reqs.some((r) => r.url.endsWith('/api/fail') && r.status === 500), reqs)
  check('F: XHR recorded', reqs.some((r) => r.url.endsWith('/api/me') && r.initiatorType === 'xmlhttprequest' && r.status === 200), reqs)
  check('F: the SDK’s own requests are not recorded', !reqs.some((r) => /\/v1\/(batch|config)|\/sdk\//.test(r.url)), reqs.map((r) => r.url))
  check('F: no secret in any lane (masked console, no query, no bodies)', leaks(rs).length === 0 && !JSON.stringify(plug).includes('frag'), leaks(rs))
  const own = errors.filter((e) => !/payment widget failed|late failure|status of 500/.test(e)) // the page's own error, failure and 500
  if (process.env.DUMP_PLUGIN) await Bun.write(process.env.DUMP_PLUGIN, JSON.stringify(plug, null, 1))
  check('F: the SDK raised no error into the page', own.length === 0, own)
}

async function scenarioG(b: Browser): Promise<void> {
  type SN = { id: number; tagName?: string; isShadow?: boolean; attributes?: Record<string, unknown>; childNodes?: SN[] }
  type Rr = { type: number; data: { source?: number; type?: number; id?: number; node?: SN; adds?: { parentId: number; node: SN }[] } }
  const flat = (n: SN | undefined, out: SN[] = []): SN[] => {
    if (n) out.push(n), (n.childNodes || []).forEach((c) => flat(c, out))
    return out
  }
  const kb = (n: number) => (n / 1024).toFixed(1) + ' KB'
  for (const [w, h, phone] of [[1440, 900, false], [390, 844, true]] as const) {
    const run = async (ext: boolean) => {
      const key = `ib_pk_demo_ext_${w}${ext ? '' : '_base'}`
      const ctx = await b.newContext({ viewport: { width: w, height: h }, isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 3 : 1, locale: 'en-US', timezoneId: 'America/New_York' })
      const page = await ctx.newPage()
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(base + `/extension.html?key=${key}${ext ? '' : '&noext=1'}`)
      await waitFor(page, 'window.ionblink && window.ionblink.state && window.ionblink.state().replay.on === true')
      await page.evaluate('addExtensions()')
      await sleep(300)
      for (const sel of ['#buy', '#pick']) await (phone ? page.tap(sel) : page.click(sel)) // #pick is in the component's shadow root
      await sleep(300)
      await page.evaluate('ionblink.flush()')
      await page.goto('about:blank')
      await sleep(500)
      await ctx.close()
      const rs = byKey(key).filter((r) => r.lane === 'replay')
      const evs = rs.flatMap((r) => r.body.replay as Rr[])
      const nodes = evs.flatMap((e) => (e.type === 2 ? flat(e.data.node) : e.type === 3 && e.data.source === 0 ? (e.data.adds || []).flatMap((a) => flat(a.node)) : []))
      const snap = evs.find((e) => e.type === 2)
      // what went into each host's shadow root: its snapshot children and later adds marked isShadow
      const shadowOf = (id: number) =>
        nodes.filter((n) => n.id === id).flatMap((n) => (n.childNodes || []).filter((c) => c.isShadow)).length +
        evs.flatMap((e) => (e.type === 3 && e.data.source === 0 ? e.data.adds || [] : [])).filter((a) => a.parentId === id && a.node.isShadow).length
      return { evs, nodes, shadowOf, json: JSON.stringify(evs), sent: rs.reduce((n, r) => n + r.bytes, 0), snap: snap ? JSON.stringify(snap).length : 0, errors }
    }
    const base0 = await run(false)
    const r = await run(true)
    const idOf = (id: string) => r.nodes.find((n) => n.attributes && n.attributes.id === id)?.id
    const clicked = (id: string) => r.evs.some((e) => e.type === 3 && e.data.source === 2 && e.data.type === 2 && e.data.id === idOf(id))
    const text = ['Pricing', 'SITEPLAN', 'SITEBOUGHT', 'SITECHOSEN'].filter((t) => !r.json.includes(t))
    check(`G ${w}px: the site's text, its web component (shadow root) and both clicks are in the replay`, !text.length && clicked('buy') && clicked('pick'), { missing: text, buy: clicked('buy'), pick: clicked('pick') })
    const ext = ['EXTPNGMARK', 'EXTTEXT', 'ext-r1', 'chrome-extension'].filter((t) => r.json.includes(t))
    check(`G ${w}px: no byte of the extensions' UI (images, text, CSS)`, !ext.length, ext)
    const hosts = ['readwise-tooltip-container', 'x-fake-highlighter', 'x-late-notes', 'coupon-bar-root'].map((t) => r.nodes.find((n) => n.tagName === t || (n.attributes && n.attributes.class === t)))
    const seen = hosts.map((n) => (n ? `${n.tagName}${n.attributes!.rr_width ? ` box ${n.attributes!.rr_width}x${n.attributes!.rr_height}` : ''}, ${r.shadowOf(n.id)} in its shadow root` : 'missing'))
    check(`G ${w}px: Readwise is an empty box; every extension's host is there with nothing in its shadow root`, !!hosts[0] && hosts[0].attributes!.rr_width !== undefined && hosts.every((n) => n && r.shadowOf(n.id) === 0), seen)
    results.push(`     G ${w}px: replay ${kb(r.sent)} as sent (${kb(r.json.length)} JSON, full snapshot ${kb(r.snap)}); without the extensions ${kb(base0.sent)} (${kb(base0.json.length)} JSON, full snapshot ${kb(base0.snap)}); hosts: ${seen.join('; ')}`)
    check(`G ${w}px: the SDK raised no error into the page`, r.errors.length === 0 && base0.errors.length === 0, [...r.errors, ...base0.errors])
  }
}

async function selectorParity(b: Browser): Promise<void> {
  // the SENSITIVE and SECRET selectors (real engine) against the expected table the unit test checks the no-selector
  // rule with
  const { ctx, page } = await newPage(b, 'UTC')
  await page.goto(base + '/tag.html')
  const { SENSITIVE, SECRET } = await import('../src/mask')
  for (const [name, sel, col] of [['SENSITIVE', SENSITIVE, 1], ['SECRET', SECRET, 2]] as const) {
    const got = (await page.evaluate(
      ([cases, s]) =>
        (cases as [string, boolean, boolean][]).map(([html]) => {
          const d = document.createElement('div')
          d.innerHTML = html
          return d.firstElementChild!.matches(s as string)
        }),
      [SENSITIVE_CASES, sel] as const,
    )) as boolean[]
    const bad = SENSITIVE_CASES.filter((c, i) => got[i] !== c[col]).map(([h]) => h)
    check(`${name} selector in Chrome matches the shared table (same as the no-selector rule)`, bad.length === 0, bad)
  }
  await ctx.close()
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true })
try {
  await scenarioA(browser)
  await scenarioB(browser)
  await scenarioC(browser)
  await scenarioD(browser)
  await scenarioE(browser)
  const before = srv.scripts.some((s) => /\/i-\w+\.js$/.test(s))
  check('A-E: no site with capture off fetched the inspector chunk', !before, srv.scripts)
  await scenarioF(browser)
  await scenarioG(browser)
  await selectorParity(browser)
  const sdk = srv.scripts.filter((s) => s.startsWith('/sdk/'))
  check('CDN: core, extras and replay chunks were fetched', sdk.includes('/sdk/v1.js') && sdk.some((s) => /\/x-\w+\.js$/.test(s)) && sdk.some((s) => /\/r-\w+\.js$/.test(s)), [...new Set(sdk)])
} catch (e) {
  check('run', false, String(e && (e as Error).stack))
} finally {
  await browser.close()
  srv.server.stop(true)
}
console.log(results.join('\n'))
console.log(failed ? `\n${failed} check(s) failed` : `\nall ${results.filter((r) => r.startsWith('ok')).length} checks passed`)
process.exit(failed ? 1 : 0)
