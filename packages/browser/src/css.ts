// Inline <style> text for the replay when the browser's CSSOM can't write a rule back.
//
// rrweb 2.2 records a <style> element's CSS from its CSSOM (sheet.cssRules[i].cssText), so rules a script inserted are
// kept. Chrome and Safari can't write back a rule where a shorthand holding var() is followed by one of its longhands
// (`font: 800 1em var(--display); font-stretch: 112%`): cssText gives every longhand empty (`font-style: ; …
// font-family: ;`) and the shorthand is gone, so the replay draws the text in the default font (seen on ClassMetric,
// Zest, ePlan and Serpie on 2026-12-02; PostHog's recorder reads the element's text and showed them right). For a
// <style> element whose text still says what its CSSOM holds (the same rules written back the same, at every depth), that text is
// the source: it goes instead, with its relative URLs made absolute as rrweb does.

/** A declaration written back empty (`font-style: ;`). A custom property may be empty on purpose (`--x: ;`). */
const EMPTY = /(?:^|[\s;{])(?!--)[a-z-]+: ;/

/** Two rule lists say the same thing, at every depth (@media, @supports, @layer, nesting): the same rules in the same
 *  order, each written back the same. Both are written by the same browser (with the same var() bug), so they match
 *  exactly unless a script changed the live sheet (insertRule, deleteRule, style.setProperty): then rrweb's CSSOM text
 *  is kept, and later rule inserts and deletes still index into what was recorded. */
function same(a: CSSRuleList | undefined, b: CSSRuleList | undefined): boolean {
  if (!a || !b) return !a === !b
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.cssText !== b[i]!.cssText) return false
    if (!same((a[i] as CSSGroupingRule).cssRules, (b[i] as CSSGroupingRule).cssRules)) return false
  }
  return true
}

/** url(...) made absolute against `base`; data:, fragments (`url(#clip)`) and empty ones as they are. */
export function absolutize(css: string, base: string): string {
  // rrweb's own pattern: a quoted URL may hold a ")" (`url("img/a(1).png")`)
  return css.replace(/url\((?:(')([^']*)'|(")(.*?)"|([^)]*))\)/g, (m, q1?: string, u1?: string, q2?: string, u2?: string, u3?: string) => {
    const q = q1 || q2 || ''
    const u = (u1 ?? u2 ?? u3 ?? '').trim()
    if (!u || u[0] === '#' || /^data:/i.test(u)) return m
    try {
      return 'url(' + q + new URL(u, base).href + q + ')'
    } catch (e) {
      return m
    }
  })
}

/** The text to record for an element's inlined CSS (rrweb's `_cssText`), or null to keep rrweb's. Only for a <style>
 *  element with one text child whose rules match its CSSOM's, and only when rrweb's text lost a declaration. */
export function styleText(el: Element | null, recorded: string): string | null {
  if (!el || el.tagName !== 'STYLE' || !EMPTY.test(recorded) || el.childNodes.length !== 1) return null
  const text = el.textContent || ''
  const sheet = (el as HTMLStyleElement).sheet
  if (!text.trim() || !sheet || typeof CSSStyleSheet !== 'function') return null
  try {
    const parsed = new CSSStyleSheet()
    parsed.replaceSync(text) // drops @import: such a sheet counts fewer rules and keeps rrweb's text
    if (!same(parsed.cssRules, sheet.cssRules)) return null
  } catch (e) {
    return null // no constructable sheets (Safari < 16.4) or unparsable text
  }
  return absolutize(text, el.baseURI || location.href)
}
