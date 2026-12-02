import { afterEach, describe, expect, test } from 'bun:test'
import { absolutize, styleText } from '../src/css'
import { maskAttrsFn } from '../src/mask'

// What Chrome's CSSOM writes back for `.a{font:800 1em var(--d);font-stretch:112%}` (2026-12-02, Chrome 142 and
// WebKit): every font longhand empty, the shorthand gone.
const BROKEN = '.a { font-style: ; font-weight: ; font-size: ; line-height: ; font-family: ; font-stretch: 112%; }'

const styles: Element[] = []
function style(text: string): HTMLStyleElement {
  const s = document.createElement('style')
  s.textContent = text
  document.head.appendChild(s)
  styles.push(s)
  return s
}
afterEach(() => {
  for (const s of styles.splice(0)) s.remove()
})

describe('absolutize', () => {
  test('relative urls become absolute against the base; data:, fragments and absolute ones stay', () => {
    const css = `.a{background:url(img/a.png)} .b{background:url('/b.png')} .c{background:url("https://cdn.x/c.png")} .d{mask:url(#m)} .e{background:url(data:image/png;base64,AAAA)}`
    expect(absolutize(css, 'https://shop.example.com/p/q')).toBe(
      `.a{background:url(https://shop.example.com/p/img/a.png)} .b{background:url('https://shop.example.com/b.png')} .c{background:url("https://cdn.x/c.png")} .d{mask:url(#m)} .e{background:url(data:image/png;base64,AAAA)}`,
    )
  })
})

describe('absolutize: quoted URLs holding a parenthesis', () => {
  test('url("img/a(1).png") and url(\'b (2).woff2\') are made absolute whole', () => {
    expect(absolutize(`a{background:url("img/a(1).png")}b{src:url('f/b (2).woff2')}`, 'https://x.example/p/')).toBe(
      `a{background:url("https://x.example/p/img/a(1).png")}b{src:url('https://x.example/p/f/b%20(2).woff2')}`,
    )
  })
})

describe('styleText', () => {
  const src = '.a{font:800 1em var(--d);font-stretch:112%;background:url(bg.png)} @media (min-width:1px){.b{color:red}}'

  test("a <style> whose CSSOM lost a var() shorthand records its own text, URLs made absolute", () => {
    const s = style(src)
    expect(styleText(s, BROKEN)).toBe(src.replace('url(bg.png)', 'url(https://shop.example.com/bg.png)'))
  })

  test("rrweb's text is kept when nothing was lost", () => {
    expect(styleText(style(src), '.a { font: 800 1em var(--d); }')).toBeNull()
  })

  test('an empty custom property is not a loss', () => {
    expect(styleText(style(src), '.a { --gap: ; color: red; }')).toBeNull()
  })

  test("a rule a script changed in place (style.setProperty) keeps rrweb's CSSOM text", () => {
    const s = style(src)
    ;(s.sheet!.cssRules[0] as CSSStyleRule).style.setProperty('color', 'green')
    expect(styleText(s, '.a { font-style: ; }')).toBeNull()
  })

  test("rules a script inserted keep rrweb's CSSOM text (at any depth)", () => {
    const s = style(src)
    s.sheet!.insertRule('.c{color:blue}', 0)
    expect(styleText(s, BROKEN)).toBeNull()
    const t = style(src)
    ;(t.sheet!.cssRules[1] as CSSMediaRule).insertRule('.d{color:green}', 0)
    expect(styleText(t, BROKEN)).toBeNull()
  })

  test('CSS-in-JS (an empty <style> filled by insertRule), a <link>, and no element keep rrweb\'s text', () => {
    const s = style('')
    s.sheet!.insertRule('.a{color:red}', 0)
    expect(styleText(s, BROKEN)).toBeNull()
    expect(styleText(document.createElement('link'), BROKEN)).toBeNull()
    expect(styleText(null, BROKEN)).toBeNull()
  })

  test('a <style> split over several text nodes keeps rrweb\'s text (its split markers)', () => {
    const s = style(src)
    s.appendChild(document.createTextNode('.e{color:red}'))
    expect(styleText(s, BROKEN)).toBeNull()
  })

  test("the replay's attribute pass puts the element's text in _cssText", () => {
    const s = style(src)
    const a: Record<string, unknown> = { _cssText: BROKEN }
    maskAttrsFn('inputs', '')(a, s, false)
    expect(a._cssText).toContain('font:800 1em var(--d)')
  })
})
