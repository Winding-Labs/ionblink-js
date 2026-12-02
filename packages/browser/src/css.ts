// Inline <style> text for the replay when the browser's CSSOM can't write a rule back.
//
// rrweb 2.2 records a <style> element's CSS from its CSSOM (sheet.cssRules[i].cssText), so rules a script inserted are
// kept. Chrome and Safari can't write back a rule where a shorthand holding var() is followed by one of its longhands
// (`font: 800 1em var(--display); font-stretch: 112%`): cssText gives every longhand empty (`font-style: ; …
// font-family: ;`) and the shorthand is gone, so the replay draws the text in the default font (seen on ClassMetric,
// Zest, ePlan and Serpie on 2026-12-02; PostHog's recorder reads the element's text and showed them right). For a
// <style> element whose text still says what its CSSOM holds (the same number of rules, at every depth), that text is
// the source: it goes instead, with its relative URLs made absolute as rrweb does.

/** A declaration written back empty (`font-style: ;`). A custom property may be empty on purpose (`--x: ;`). */
const EMPTY = /(?:^|[\s;{])(?!--)[a-z-]+: ;/

/** Rules at every depth (@media, @supports, @layer, nesting), so an insertRule anywhere changes the count. */
function count(rules: CSSRuleList | undefined): number {
  let n = 0
  if (!rules) return 0
  for (let i = 0; i < rules.length; i++) n += 1 + count((rules[i] as CSSGroupingRule).cssRules)
  return n
}

/** url(...) made absolute against `base`; data:, fragments (`url(#clip)`) and empty ones as they are. */
export function absolutize(css: string, base: string): string {
  return css.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/g, (m, q: string, u: string) => {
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
    if (count(parsed.cssRules) !== count(sheet.cssRules)) return null
  } catch (e) {
    return null // no constructable sheets (Safari < 16.4) or unparsable text
  }
  return absolutize(text, el.baseURI || location.href)
}
