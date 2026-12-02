import { describe, expect, test } from 'bun:test'
import { createRage } from '../src/rage'

describe('rage clicks: 3+ clicks, each within 1 s and 30 px of the previous', () => {
  test('three quick clicks on one spot fire once, at the third', () => {
    const r = createRage()
    expect(r(0, 100, 100)).toBe(0)
    expect(r(200, 102, 101)).toBe(0)
    expect(r(400, 98, 103)).toBe(3)
    expect(r(600, 100, 100)).toBe(0) // the same streak does not fire again
  })

  test('clicks more than 1 s apart are not rage', () => {
    const r = createRage()
    expect(r(0, 100, 100)).toBe(0)
    expect(r(1001, 100, 100)).toBe(0)
    expect(r(2002, 100, 100)).toBe(0)
  })

  test('clicks more than 30 px apart (Manhattan) are not rage', () => {
    const r = createRage()
    expect(r(0, 100, 100)).toBe(0)
    expect(r(100, 120, 111)).toBe(0) // 31 px
    expect(r(200, 140, 122)).toBe(0)
  })

  test('a broken streak starts over', () => {
    const r = createRage()
    r(0, 10, 10)
    r(100, 10, 10)
    r(200, 400, 400) // far away: new streak of 1
    expect(r(300, 400, 400)).toBe(0)
    expect(r(400, 400, 400)).toBe(3)
  })

  test('the detector serves taps with other numbers', () => {
    const r = createRage({ n: 4, ms: 500, px: 10 })
    expect([r(0, 0, 0), r(100, 1, 1), r(200, 2, 2), r(300, 3, 3)]).toEqual([0, 0, 0, 4])
  })
})
