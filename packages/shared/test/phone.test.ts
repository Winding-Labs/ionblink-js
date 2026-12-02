import { describe, expect, test } from 'bun:test'
import { PHONE_REPLAY, phoneKnobs, sampledIn } from '../src/consent'
import { frameDocument, isPhoneReplay, PHONE_IMG_ID, phoneFrame, phoneMoves, phoneSnapshot, phoneTouch } from '../src/phone-replay'

describe('phone replay', () => {
  test('knobs come from replay.phone, clamped; absent or wrong values keep the defaults', () => {
    expect(phoneKnobs(null)).toEqual(PHONE_REPLAY)
    expect(phoneKnobs({ replay: { sample: 1 } })).toEqual(PHONE_REPLAY)
    expect(phoneKnobs({ replay: { phone: { frame_ms: 2000, quality: 0.3, max_width: 360.4, budget_ms: 10, idle_ms: 20000 } } })).toEqual({ frame_ms: 2000, idle_ms: 20000, quality: 0.3, max_width: 360, budget_ms: 10 })
    const k = phoneKnobs({ replay: { phone: { frame_ms: 1, idle_ms: 10, quality: 5, max_width: 'x', budget_ms: 1e9 } } })
    expect(k).toEqual({ frame_ms: 250, idle_ms: 250, quality: 0.9, max_width: 480, budget_ms: 100 })
  })

  test('sampling is per session and the same on every SDK; the app can only lower it', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `01a2-${i}`)
    const share = ids.filter((s) => sampledIn(s, 0.25)).length / ids.length
    expect(share).toBeGreaterThan(0.2)
    expect(share).toBeLessThan(0.3)
    expect(ids.every((s) => sampledIn(s, 0.25) === sampledIn(s, 0.25))).toBe(true)
    expect(ids.filter((s) => sampledIn(s, 1, 0)).length).toBe(0)
    expect(ids.filter((s) => sampledIn(s, 0)).length).toBe(0)
  })

  test('a recording is plain rrweb: Meta, the ib.mobile mark, one <img>, then src mutations and touches', () => {
    const src = 'data:image/webp;base64,AAAA'
    const [meta, mark, full] = phoneSnapshot(5, { href: '/settings', src, w: 402, h: 874, platform: 'ios', mask: 'text' })
    expect(meta).toEqual({ type: 4, data: { href: '/settings', width: 402, height: 874 }, timestamp: 5 })
    expect(mark!.data).toEqual({ tag: 'ib.mobile', payload: { v: 1, platform: 'ios', format: 'image/webp', mask: 'text' } })
    expect(full!.type).toBe(2)
    expect(JSON.stringify(frameDocument(src, 402, 874))).toContain(`"id":${PHONE_IMG_ID},"tagName":"img"`)
    expect(phoneFrame(6, src).data).toEqual({ source: 0, texts: [], attributes: [{ id: PHONE_IMG_ID, attributes: { src } }], removes: [], adds: [] })
    expect(phoneTouch(7, 'start', 1, 2).data).toEqual({ source: 2, type: 7, id: PHONE_IMG_ID, x: 1, y: 2, pointerType: 2 })
    expect(phoneTouch(8, 'end', 1, 2).data).toMatchObject({ type: 9 })
    expect(phoneMoves([{ x: 1, y: 1, t: 10 }, { x: 2, y: 2, t: 60 }])).toEqual({ type: 3, data: { source: 6, positions: [{ x: 1, y: 1, id: PHONE_IMG_ID, timeOffset: -50 }, { x: 2, y: 2, id: PHONE_IMG_ID, timeOffset: 0 }] }, timestamp: 60 })
    expect(isPhoneReplay([meta!, mark!, full!])).toBe(true)
    expect(isPhoneReplay([meta!, full!])).toBe(false)
  })
})
