import { describe, expect, test } from 'bun:test'
import { createSession, IDLE_MS, MAX_MS, sessionCookie, type SessionState } from '../src/session'
import { uuid4, uuid7 } from '../src/util'
import type { KV } from '../src/storage'

/** An in-memory KV that a second "tab" can share. */
function store(): KV<SessionState> & { v: SessionState | null } {
  const s = {
    v: null as SessionState | null,
    get: () => (s.v ? { ...s.v } : null),
    set: (v: SessionState | null) => {
      s.v = v ? { ...v } : null
    },
    hold: () => {},
  }
  return s
}

const T0 = Date.UTC(2026, 11, 1, 9, 0, 0)

describe('session rotation', () => {
  test('a fresh session is UUIDv7 and the anonymous id UUIDv4', () => {
    const s = createSession(store(), () => T0)
    const st = s.peek()
    expect(st.s).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(st.a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  test('activity inside 30 minutes keeps the session; 30 minutes idle rotates it and keeps the anon id', () => {
    const kv = store()
    const ended: string[] = []
    const s = createSession(kv, () => T0, (old) => ended.push(old.s))
    const first = s.peek()
    expect(s.touch(T0 + IDLE_MS - 1)).toBe(false)
    expect(s.peek().s).toBe(first.s)
    expect(s.touch(T0 + 2 * IDLE_MS - 1)).toBe(false) // idle is measured from the last activity
    expect(s.touch(T0 + 3 * IDLE_MS)).toBe(true)
    expect(s.peek().s).not.toBe(first.s)
    expect(s.peek().a).toBe(first.a)
    expect(ended).toEqual([first.s]) // onEnd ran with the old session, before the switch
  })

  test('a session ends after 24 hours even when active', () => {
    const s = createSession(store(), () => T0)
    const first = s.peek().s
    let t = T0
    while (t < T0 + MAX_MS - 60_000) {
      t += 20 * 60_000
      expect(s.touch(t)).toBe(false)
    }
    expect(s.touch(T0 + MAX_MS + 1)).toBe(true)
    expect(s.peek().s).not.toBe(first)
  })

  test('another tab that kept the session alive prevents a rotation', () => {
    const kv = store()
    const a = createSession(kv, () => T0)
    const b = createSession(kv, () => T0 + 1000) // second tab adopts the stored session
    expect(b.peek().s).toBe(a.peek().s)
    b.touch(T0 + 25 * 60_000) // tab B is active (writes: rotated or > 5 s since the last save)
    expect(a.touch(T0 + 40 * 60_000)).toBe(false) // A was idle 40 min but B was not
    expect(a.peek().s).toBe(b.peek().s)
  })

  test('a stored session past its idle limit is not resumed on the next page', () => {
    const kv = store()
    const a = createSession(kv, () => T0)
    const next = createSession(kv, () => T0 + IDLE_MS + 1)
    expect(next.peek().s).not.toBe(a.peek().s)
    expect(next.peek().a).toBe(a.peek().a)
  })

  test('reset() makes a new anonymous id and forgets the person', () => {
    const s = createSession(store(), () => T0)
    s.setPerson('user_1')
    const before = s.peek()
    expect(before.p).toBe('user_1')
    const after = s.reset(T0 + 1000)
    expect(after.a).not.toBe(before.a)
    expect(after.s).not.toBe(before.s)
    expect(after.p).toBeUndefined()
  })

  test('rotation keeps the person', () => {
    const s = createSession(store(), () => T0)
    s.setPerson('user_1')
    s.touch(T0 + IDLE_MS + 1)
    expect(s.peek().p).toBe('user_1')
  })
})

describe('sessionCookie (storage: "cookie")', () => {
  test('packs ids and last activity in under 80 characters, and unpacks them, keeping the person only for the same visitor', () => {
    const st = Date.UTC(2026, 11, 1, 12)
    const s: SessionState = { a: uuid4(), s: uuid7(st), st, la: st + 61_000, p: 'user_1' }
    const c = sessionCookie.pack(s)
    expect(c.length).toBeLessThan(80)
    expect(c).not.toContain('user_1')
    const back = sessionCookie.unpack(c, null)!
    expect(back.a).toBe(s.a)
    expect(back.s).toBe(s.s)
    expect(back.st).toBe(st) // read back from the UUIDv7
    expect(back.la).toBe(st + 61_000)
    expect(back.p).toBeUndefined()
    expect(sessionCookie.unpack(c, s)!.p).toBe('user_1')
    expect(sessionCookie.unpack(c, { ...s, a: uuid4() })!.p).toBeUndefined()
    expect(sessionCookie.unpack('garbage', s)).toBe(s)
  })
})
