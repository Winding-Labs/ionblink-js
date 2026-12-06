import { describe, expect, test } from 'bun:test'
import { maskUrl, scrub, scrubSecrets, utmOf } from '../src/scrub'
import { cleanProps } from '../src/props'

describe('scrub: PII never leaves in strings', () => {
  test.each([
    ['contact jane.doe+promo@example.co.uk now', 'jane.doe+promo@example.co.uk'],
    ['card 4242 4242 4242 4242 ok', '4242 4242 4242 4242'],
    ['card 4111-1111-1111-1111', '4111-1111-1111-1111'],
    ['call +1 (415) 555-0134 today', '+1 (415) 555-0134'],
    ['iban DE89 3704 0044 0532 0130 00', 'DE89 3704 0044 0532 0130 00'],
    ['ssn 123-45-6789', '123-45-6789'],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'eyJhbGciOiJIUzI1NiJ9'],
    ['key sk_live_51HxYzAbCdEfGhIjKl', 'sk_live_51HxYzAbCdEfGhIjKl'],
    ['token a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8'],
    ['ionblink ib_sk_abcdefghijklmnopqrstuvwx', 'ib_sk_abcdefghijklmnopqrstuvwx'], // 30 characters: under TOKEN's 32
  ])('%s', (input, secret) => {
    const out = scrub(input)
    expect(out).not.toContain(secret)
    expect(out.length).toBe(input.length) // same-length stars keep layouts
  })

  test('ordinary text, dates, prices and short numbers stay', () => {
    for (const s of ['Add to cart', 'Order #1234', '2026-12-01', '$1,299.00', 'Version 2.4.1', 'Room 12']) expect(scrub(s)).toBe(s)
  })

  test('linear time on crafted page text: no pattern backtracks quadratically', () => {
    const n = 40000
    const crafted = ['a'.repeat(n) + '@' + 'b'.repeat(n), 'eyJaaaaaaa.' + '-eyJaaaaaa'.repeat(n / 10), '1' + ' '.repeat(n) + 'x']
    for (const s of crafted) {
      const t0 = performance.now()
      scrub(s)
      expect(performance.now() - t0).toBeLessThan(250) // was 6.7 s for the email string (quadratic)
    }
    // the bounds still catch real addresses, long ones included
    const long = 'x'.repeat(70) + '@' + 'sub.'.repeat(20) + 'example.com'
    expect(scrub(long)).toBe('x'.repeat(6) + '*'.repeat(long.length - 6))
  })

  test('OpenAI, Anthropic and GitHub user keys are starred', () => {
    for (const k of ['sk-proj-abcdEFGH1234', 'sk-ant-api03-abcdEFGH', 'ghu_abcdEFGH1234']) expect(scrub('key ' + k + ' end')).toBe('key ' + '*'.repeat(k.length) + ' end')
  })

  test('a non-Luhn 16-digit run without separators is not a card (order ids stay)', () => {
    expect(scrub('order 1234567812345678')).toBe('order 1234567812345678')
  })
})

describe('scrubSecrets: a replay at off keeps contacts, never secrets', () => {
  test('emails and phone numbers stay, a leading + is never a card', () => {
    expect(scrubSecrets('write hello@example.com or text +1 (415) 555-0134')).toBe('write hello@example.com or text +1 (415) 555-0134')
    // passes Luhn, but a card is never written with a leading +
    expect(scrubSecrets('+49 1512 3456704')).toBe('+49 1512 3456704')
    expect(scrub('+49 1512 3456704')).not.toContain('3456704')
  })
  test('cards, whole or half typed, and keys are starred', () => {
    expect(scrubSecrets('4242424242424242')).not.toContain('4242')
    for (const half of ['5555 5555 5555 444', '5555-5555-5555-444', '3782 822463 1000', '3782 822463', '3782 82246', '4242 4242 4'])
      expect(scrubSecrets(`card ${half}`)).toBe(`card ${half.replace(/\S/g, '*')}`)
    expect(scrubSecrets('123-45-6789')).not.toContain('6789')
    expect(scrubSecrets('sk_live_' + 'a'.repeat(24))).not.toContain('aaaa')
  })
  test('dates, years, prices and short numbers stay', () => {
    for (const t of ['2026-12-05 10:30', 'from 1999 to 2026', '$1,234.56', 'room 1234 5678', 'order 12345678', '0151 2345 6789', '0612 3456 78', '0800 1234 5678', '1800 555 1234'])
      expect(scrubSecrets(t)).toBe(t)
  })
})

describe('maskUrl', () => {
  test('query values become * except utm_* and click ids', () => {
    const m = maskUrl('https://shop.example.com/cart?coupon=SECRET&utm_source=news&gclid=abc&email=a@b.co')
    expect(m.url).toBe('https://shop.example.com/cart?coupon=*&utm_source=news&gclid=abc&email=*')
    expect(m.path).toBe('/cart')
  })

  test('path segments with emails, long ids or tokens are redacted', () => {
    expect(maskUrl('https://x.com/users/jane@x.com/edit').path).toBe('/users/:redacted/edit')
    expect(maskUrl('https://x.com/orders/123456789012').path).toBe('/orders/:redacted')
    expect(maskUrl('https://x.com/reset/9f8e7d6c5b4a39281706f5e4d3c2b1a0').path).toBe('/reset/:redacted')
    expect(maskUrl('https://x.com/blog/how-to-ship-fast').path).toBe('/blog/how-to-ship-fast')
  })

  test('hash routes are kept, fragments are not', () => {
    expect(maskUrl('https://x.com/app#/settings/billing').path).toBe('/app#/settings/billing')
    expect(maskUrl('https://x.com/doc#section-2').path).toBe('/doc')
  })

  test('OAuth tokens in a fragment or a hash route never leave', () => {
    expect(maskUrl('https://x.com/cb#access_token=a1b2c3d4e5&token_type=bearer').url).toBe('https://x.com/cb')
    const m = maskUrl('https://x.com/#/access_token=a1b2c3d4e5f6g7h8i9&token_type=bearer&expires_in=3600')
    expect(m.path).toBe('/#/:redacted')
    expect(m.url).not.toContain('a1b2c3')
    expect(maskUrl('https://x.com/#/callback?access_token=a1b2c3d4e5').path).toBe('/#/callback')
  })

  test('keepQuery keeps listed keys', () => {
    expect(maskUrl('https://x.com/search?q=shoes&page=2', ['q']).url).toBe('https://x.com/search?q=shoes&page=*')
  })

  test('utmOf', () => {
    expect(utmOf('?utm_source=x&utm_campaign=jane@x.com&fbclid=1')).toEqual({
      utm: { source: 'x', campaign: '**********' },
      click: { fbclid: '1' },
    })
  })
})

describe('props', () => {
  test('event props are scrubbed, bounded and JSON-only', () => {
    const p = cleanProps({ email: 'a@b.co', n: 1, bad: NaN, f: () => 1, deep: { a: { b: { c: { d: 1 } } } }, when: new Date(0) }, true)!
    expect(p.email).toBe('******')
    expect(p.n).toBe(1)
    expect('bad' in p).toBe(false)
    expect('f' in p).toBe(false)
    expect(p.when).toBe('1970-01-01T00:00:00.000Z')
    expect(JSON.stringify(p.deep)).toBe('{"a":{}}') // three levels: props, deep, a
  })

  test('a __proto__ key from JSON.parse is dropped, not turned into the result\'s prototype', () => {
    const p = cleanProps(JSON.parse('{"__proto__":{"id":"someone_else"},"plan":"pro"}'), false)! as Record<string, unknown>
    expect(Object.getPrototypeOf(p)).toBe(Object.prototype)
    expect(p.id).toBeUndefined()
    expect(p).toEqual({ plan: 'pro' })
    expect(({} as Record<string, unknown>).id).toBeUndefined()
  })

  test('a huge string is cut before scrubbing, and an email at the cut is still masked', () => {
    const s = 'x'.repeat(1000) + ' jane.doe@example.com ' + 'y'.repeat(2_000_000)
    const t0 = performance.now()
    const p = cleanProps({ s }, true)!
    expect(performance.now() - t0).toBeLessThan(100)
    expect((p.s as string).length).toBe(1024)
    expect(p.s).not.toContain('jane.doe')
  })
})
