// Web vitals with raw PerformanceObservers (no library): LCP, CLS (session windows), INP (worst interaction, p98
// past 50 interactions), FCP and TTFB. Sent once per hard page load as `$vitals`.

import { selector } from './mask'
import { report } from './util'

export interface Vitals {
  read(): { lcp?: number; lcp_el?: string; inp?: number; cls?: number; fcp?: number; ttfb?: number }
}

export function watchVitals(): Vitals {
  let lcp: number | undefined
  let lcpEl: Element | null | undefined
  let cls = 0
  let win = 0
  let winStart = 0
  let winLast = 0
  const inter: Record<number, number> = {}
  const types: readonly string[] = (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes) || []

  function observe(type: string, cb: (e: PerformanceEntry) => void, extra?: object): void {
    if (types.indexOf(type) < 0) return
    try {
      new PerformanceObserver((l) => {
        try {
          for (const e of l.getEntries()) cb(e)
        } catch (x) {
          report('vitals.' + type, x)
        }
      }).observe({ type, buffered: true, ...extra } as PerformanceObserverInit)
    } catch (x) {
      report('vitals.observe', x)
    }
  }

  observe('largest-contentful-paint', (e) => {
    lcp = e.startTime
    lcpEl = (e as PerformanceEntry & { element?: Element | null }).element
  })
  observe('layout-shift', (e) => {
    const s = e as PerformanceEntry & { value: number; hadRecentInput: boolean }
    if (s.hadRecentInput) return
    if (win && s.startTime - winLast < 1000 && s.startTime - winStart < 5000) win += s.value
    else {
      win = s.value
      winStart = s.startTime
    }
    winLast = s.startTime
    if (win > cls) cls = win
  })
  const ev = (e: PerformanceEntry): void => {
    const x = e as PerformanceEntry & { interactionId?: number }
    if (!x.interactionId) return
    inter[x.interactionId] = Math.max(inter[x.interactionId] || 0, x.duration)
  }
  observe('event', ev, { durationThreshold: 40 })
  observe('first-input', ev)

  return {
    read() {
      const out: { lcp?: number; lcp_el?: string; inp?: number; cls?: number; fcp?: number; ttfb?: number } = {}
      if (lcp !== undefined) out.lcp = Math.round(lcp)
      // which element was the largest paint (a short selector, never its text): what a slow-LCP fix starts from
      if (lcpEl) out.lcp_el = selector(lcpEl)
      if (types.indexOf('layout-shift') >= 0) out.cls = Math.round(cls * 1000) / 1000
      const d = Object.keys(inter).map((k) => inter[+k]!).sort((a, b) => b - a)
      if (d.length) out.inp = Math.round(d[Math.min(d.length - 1, Math.floor(d.length / 50))]!)
      try {
        const fcp = performance.getEntriesByName('first-contentful-paint')[0]
        if (fcp) out.fcp = Math.round(fcp.startTime)
        const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
        if (nav && nav.responseStart > 0) out.ttfb = Math.round(nav.responseStart)
      } catch (x) {
        report('vitals.read', x)
      }
      for (const k in out) if ((out as Record<string, number>)[k]! > 900000) delete (out as Record<string, number>)[k]
      return out
    },
  }
}
