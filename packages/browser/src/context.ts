// The context ("super properties") sent on the first batch of each page and whenever a field changes.

import type { CaptureMode, MaskLevel, ReplayOffReason, WebAutomation, WebContext } from './protocol'
import { maskUrl, scrub, utmOf } from './scrub'
import { timezone } from './consent'

export interface ContextInput {
  page: { url: string; path: string }
  mode: CaptureMode
  mask: MaskLevel
  replay: { on: boolean; off_reason?: ReplayOffReason }
  automation?: WebAutomation
  app?: { version?: string; build?: string }
  test?: string
}

export function buildContext(i: ContextInput): WebContext {
  const n = navigator as Navigator & { userAgentData?: { brands?: { brand: string; version: string }[] } }
  const q = utmOf(location.search)
  const c: WebContext = {
    page: { url: i.page.url, path: i.page.path },
    ua: n.userAgent || '',
    screen: { w: screen.width, h: screen.height, dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100 },
    viewport: { w: window.innerWidth, h: window.innerHeight },
    locale: n.language || '',
    languages: n.languages ? n.languages.length : 0,
    timezone: timezone(),
    mode: i.mode,
    mask: i.mask,
    consent: { analytics: i.mode === 'full' || i.mode === 'replay', replay: i.mode === 'replay' },
    replay: i.replay.on ? { on: true } : { on: false, off_reason: i.replay.off_reason },
  }
  const title = document.title
  if (title) c.page.title = scrub(title).slice(0, 200)
  if (document.referrer) c.page.referrer = maskUrl(document.referrer).url.slice(0, 500)
  if (q.utm) c.utm = q.utm
  if (q.click) c.click_id = q.click
  const brands = n.userAgentData && n.userAgentData.brands
  if (brands) c.brands = brands.slice(0, 6).map((b) => ({ b: b.brand, v: b.version }))
  if (i.app && (i.app.version || i.app.build)) c.app = i.app
  if (i.automation && Object.keys(i.automation).length) c.automation = i.automation
  if (i.test) c.test = i.test
  if (/^(localhost|127\.0\.0\.1|\[::1\])$|\.local$/.test(location.hostname)) c.dev = true
  return c
}
