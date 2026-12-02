// Page-constant automation hints, read once at idle. Hints, not
// verdicts: stealth agents remove most of them, people with odd setups trip some. The server weighs them.

import type { WebAutomation } from './protocol'
import { report } from './util'

const SELENIUM = [
  '__selenium_unwrapped', '__webdriver_evaluate', '__driver_evaluate', '__webdriver_script_fn', '__selenium_evaluate',
  '__fxdriver_evaluate', '__driver_unwrapped', '__webdriver_unwrapped', '__fxdriver_unwrapped', '_Selenium_IDE_Recorder',
  '_selenium', 'calledSelenium', '__webdriver_script_func', 'domAutomation', 'domAutomationController',
]

/** The DevTools-protocol serialization probe: a console message is only serialized (and the getter only runs) when
 *  a CDP client has the Runtime domain enabled: Puppeteer, Playwright, Browser Use, or an open DevTools. */
function cdpProbe(): boolean {
  let hit = false
  try {
    const e = new Error('')
    Object.defineProperty(e, 'stack', {
      configurable: true,
      get() {
        hit = true
        return ''
      },
    })
    console.debug(e)
  } catch (x) {
    report('automation.cdp', x)
  }
  return hit
}

export function readAutomation(hiddenAtStart: boolean): WebAutomation {
  const n = navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] }; webdriver?: boolean }
  const w = window as unknown as Record<string, unknown>
  const ua = n.userAgent || ''
  const out: WebAutomation = {}
  if (n.webdriver) out.webdriver = true
  if (hiddenAtStart) out.hidden_at_start = true
  const h: string[] = []
  const chromeUa = /Chrome\//.test(ua) && !/Edg\/|OPR\/|SamsungBrowser/.test(ua)
  if (/HeadlessChrome/.test(ua)) h.push('ua_headless')
  if (n.languages && n.languages.length === 0) h.push('no_languages')
  if (chromeUa && !/Mobile|Android/.test(ua) && n.plugins && n.plugins.length === 0) h.push('no_plugins')
  if (chromeUa && typeof w.chrome === 'undefined') h.push('no_chrome_obj')
  const brands = n.userAgentData && n.userAgentData.brands
  if (brands && brands.some((b) => /Chromium/.test(b.brand)) && !brands.some((b) => /Google Chrome|Microsoft Edge|Opera|Brave|Vivaldi|YaBrowser|Samsung|Arc/.test(b.brand)))
    h.push('brand_no_chrome')
  if (chromeUa && !n.userAgentData) h.push('no_ua_data')
  if (window.outerWidth === 0 && window.outerHeight === 0) h.push('outer_zero')
  if (screen.width && window.innerWidth === screen.width && window.innerHeight === screen.height) h.push('viewport_eq_screen')
  if (h.length) out.headless = h
  const m: string[] = []
  if ('__playwright__binding__' in w || '__pwInitScripts' in w || '__playwright_evaluation_script__' in w) m.push('playwright')
  if ('__puppeteer_evaluation_script__' in w) m.push('puppeteer')
  if (SELENIUM.some((k) => k in w || k in document)) m.push('selenium')
  try {
    if (Object.keys(document).some((k) => /^\$?cdc_/.test(k)) || Object.keys(w).some((k) => /^\$?cdc_/.test(k))) m.push('cdc')
  } catch (x) {
    report('automation.keys', x)
  }
  if ('callPhantom' in w || '_phantom' in w) m.push('phantom')
  if ('__nightmare' in w) m.push('nightmare')
  if (document.documentElement.getAttribute('webdriver') !== null) m.push('webdriver_attr')
  if (m.length) out.marks = m
  if (cdpProbe()) out.cdp = true
  return out
}
