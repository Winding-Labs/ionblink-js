import { describe, expect, test } from 'bun:test'
import type { ReplayChunk } from '../src/protocol'
import type { NativeFrame, ReplayNative } from '../src/replay'
import { phone, ticks, type ConfigAnswer } from './fake'

/** A native module that answers a new 1x1 frame per look (or `same` when told). `v`: what info() says (2 from 0.1.4:
 *  it knows `off`; 1 is 0.1.2 and 0.1.3; null: info() throws). */
function native(o: { same?: () => boolean; ms?: number; v?: number | null } = {}): ReplayNative & { looks: number; masks: string[] } {
  let n = 0
  const m = {
    looks: 0,
    masks: [] as string[],
    info() {
      if (o.v === null) throw new Error('no info')
      return { v: o.v ?? 2, format: 'webp', platform: 'ios' }
    },
    async capture(opts: { mask: string; lastHash: string | null }): Promise<NativeFrame | null> {
      m.looks++
      m.masks.push(opts.mask)
      if (opts.lastHash && o.same && o.same()) return { same: true, ms: 4, hash: opts.lastHash }
      n++
      return { data: 'AAAA' + n, mime: 'image/jpeg', w: 402, h: 874, sw: 402, sh: 874, hash: 'h' + n, ms: o.ms ?? 6, bytes: 3, noTouch: [[0, 0, 50, 50]] }
    },
  }
  return m
}

const chunks = (p: ReturnType<typeof phone>) => p.reqs.filter((r) => r.url.includes('lane=replay'))
const evs = (p: ReturnType<typeof phone>) => chunks(p).flatMap((r) => (r.body as ReplayChunk).replay as { type: number; data: any }[]) // eslint-disable-line @typescript-eslint/no-explicit-any

describe('replay', () => {
  test("the site's level decides when the app sets none (off reaches the native side as off); the app's own is a floor", async () => {
    const off = { region_requires_consent: false, replay: { sample: 1, mask: 'off' as const }, kill: false }
    const n = native()
    const p = phone({ replay: n, config: off })
    await p.settle()
    await p.advance(3000)
    expect(p.c.state().replay.mask).toBe('off')
    expect(n.masks.length > 0 && n.masks.every((m) => m === 'off')).toBe(true)
    await p.advance(11000)
    await ticks()
    const marks = evs(p).filter((e) => e.type === 5 && e.data.tag === 'ib.mobile')
    expect(marks.length > 0 && marks.every((e) => e.data.payload.mask === 'off')).toBe(true)
    const m = native()
    const q = phone({ replay: m, config: off, options: { replay: { mask: 'controls' } } })
    await q.settle()
    await q.advance(3000)
    expect(q.c.state().replay.mask).toBe('controls')
    expect(m.masks.length > 0 && m.masks.every((x) => x === 'controls')).toBe(true)
    // the app's own `inputs` stays when the site says off
    const j = native()
    const t = phone({ replay: j, config: off, options: { replay: { mask: 'inputs' } } })
    await t.settle()
    await t.advance(3000)
    expect(t.c.state().replay.mask).toBe('inputs')
    expect(j.masks.length > 0 && j.masks.every((x) => x === 'inputs')).toBe(true)
    // the app's own `off` is raised by the site's level, never the other way round
    const k = native()
    const r = phone({ replay: k, config: { ...off, replay: { sample: 1, mask: 'text' as const } }, options: { replay: { mask: 'off' } } })
    await r.settle()
    await r.advance(3000)
    expect(r.c.state().replay.mask).toBe('text')
    expect(k.masks.length > 0 && k.masks.every((x) => x === 'text')).toBe(true)
  })

  test("an older native module (0.1.2, 0.1.3: info v 1, or no answer) gets inputs for off: it would read off as text", async () => {
    const off = { region_requires_consent: false, replay: { sample: 1, mask: 'off' as const }, kill: false }
    for (const v of [1, null]) {
      const n = native({ v })
      const p = phone({ replay: n, config: off })
      await p.settle()
      await p.advance(3000)
      expect(p.c.state().replay.mask).toBe('inputs')
      expect(n.masks.length > 0 && n.masks.every((m) => m === 'inputs')).toBe(true)
    }
  })

  test('stays off until the site turns it on (sample 0, or no config at all: fails closed)', async () => {
    const n = native()
    const p = phone({ replay: n })
    await p.settle()
    await p.advance(5000)
    expect(p.c.state().replay).toEqual({ on: false, off_reason: 'sampled_out' })
    expect(n.looks).toBe(0)
    const q = phone({ replay: n, config: null })
    await q.settle()
    await q.advance(5000)
    expect(q.c.state().replay.on).toBe(false)
    expect(n.looks).toBe(0)
    const r = phone({ config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await r.settle()
    expect(r.c.state().replay).toEqual({ on: false, off_reason: 'unsupported' })
  })

  test("records masked frames as rrweb events on the replay lane, with touches, at the strictest mask when the site sends none", async () => {
    const n = native()
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await p.settle()
    p.c.screen('/settings')
    await p.advance(1500)
    p.c.touch('start', 100, 200, p.t.now)
    p.c.touch('end', 101, 201, p.t.now + 80)
    p.c.touch('start', 10, 10, p.t.now) // inside a no-touch rect: never recorded
    await p.advance(11000)
    await ticks()
    const st = p.c.state().replay
    expect(st.on).toBe(true)
    expect(st.mask).toBe('text') // no level from the app or the site
    expect(n.masks.every((m) => m === 'text')).toBe(true)
    const c = chunks(p)
    expect(c.length).toBeGreaterThan(0)
    const b = c[0]!.body as ReplayChunk
    expect(c[0]!.url).toContain(`lane=replay&s=${b.session}&w=${b.window}&q=${b.seq}&b=${b.batch}`)
    expect(b.sdk.name).toBe('ionblink-react-native')
    expect(b.session).toBe(p.c.ids()!.session)
    const e = evs(p)
    expect(e[0]!.type).toBe(4)
    expect(e[0]!.data).toEqual({ href: '/settings', width: 402, height: 874 })
    expect(e[1]!.data.tag).toBe('ib.mobile')
    expect(e[2]!.type).toBe(2)
    expect(JSON.stringify(e[2]!.data)).toContain('"src":"data:image/jpeg;base64,AAAA1"')
    expect(e.some((x) => x.type === 3 && x.data.source === 0 && x.data.attributes[0].attributes.src.startsWith('data:image/jpeg'))).toBe(true)
    const touches = e.filter((x) => x.type === 3 && x.data.source === 2)
    expect(touches.map((x) => [x.data.type, x.data.x, x.data.y])).toEqual([
      [7, 100, 200],
      [9, 101, 201],
    ])
    // the events lane says so
    expect(p.batches().some((r) => (r.body.events as { e: string; p?: { state?: string } }[]).some((x) => x.e === '$replay' && x.p?.state === 'started'))).toBe(true)
  })

  test('the replay\'s page address is the redacted screen name', async () => {
    const p = phone({ replay: native(), config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await p.settle()
    p.c.screen('/person/12345?tab=notes')
    await p.advance(1500)
    p.c.screen('/u/ada@example.com')
    await p.advance(12_000)
    await ticks()
    const e = evs(p)
    expect(e.filter((x) => x.type === 4).map((x) => x.data.href)).toEqual(['/person/:id', '/u/:id'])
    expect(e.filter((x) => x.type === 5 && x.data.tag === '$screen').map((x) => x.data.payload.name)).toEqual(['/u/:id'])
    expect(JSON.stringify(e)).not.toContain('12345')
    expect(JSON.stringify(e)).not.toContain('ada@')
  })

  test('an unchanged screen backs off to one look every 8 s; consent({ replay: false }) stops it and drops what is unsent', async () => {
    const n = native({ same: () => true })
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await p.settle()
    await p.advance(60_000)
    expect(n.looks).toBeLessThan(14) // 1 s, 1 s, 1 s, then 2, 4, 8, 8 …
    p.c.consent({ analytics: true, replay: false })
    await ticks(20)
    expect(p.c.state().replay).toEqual({ on: false, off_reason: 'mode' })
    const before = n.looks
    await p.advance(30_000)
    expect(n.looks).toBe(before)
  })

  test('a moving screen gives no frame: the recorder looks again 250 ms later at full rate, then records the settled screen', async () => {
    let movingLooks = 6 // a transition, then a scroll: the native side refuses these looks
    const n = native()
    const real = n.capture.bind(n)
    n.capture = async (o) => {
      if (movingLooks > 0) {
        movingLooks--
        n.looks++
        return { dropped: 'moving', ms: 2 }
      }
      return real(o)
    }
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await p.settle()
    await p.advance(2000) // 6 refused looks 250 ms apart (no backoff), then the settled frame
    await ticks()
    expect(n.looks).toBeGreaterThanOrEqual(7)
    expect(p.c.state().replay.stats!.dropped).toBe(6)
    expect(p.c.state().replay.stats!.frames).toBeGreaterThan(0)
  })

  test('a settling screen gives no frame: the recorder looks again 600 ms later (no backoff); a look after start or resume is fresh', async () => {
    const n = native()
    const real = n.capture.bind(n)
    const looks: { at: number; fresh: boolean; dropped?: string }[] = []
    const clock = { now: () => 0 }
    n.capture = async (o) => {
      const fresh = (o as { fresh: boolean }).fresh
      // like the native side: no previous walk on a fresh look, so it can't tell whether a masked view just went away
      if (fresh) {
        n.looks++
        looks.push({ at: clock.now(), fresh, dropped: 'settling' })
        return { dropped: 'settling', ms: 2 }
      }
      looks.push({ at: clock.now(), fresh })
      return real(o)
    }
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    clock.now = () => p.t.now
    await p.settle()
    const t0 = p.t.now
    await p.advance(1700)
    expect(looks.map((l) => [l.at - t0, l.fresh, l.dropped])).toEqual([
      [0, true, 'settling'],
      [600, false, undefined], // 600 ms later, not the 1 s rhythm
      [1600, false, undefined],
    ])
    expect(p.c.state().replay.stats!.dropped).toBe(1)
    // a screen change looks 600 ms later
    p.c.screen('/next')
    await p.advance(700)
    expect(looks.at(-1)!.at - t0).toBe(2300)
    // back from the background: the first look is fresh again (the native side forgets its last walk)
    p.c.appState('background')
    await p.advance(5000)
    const n0 = looks.length
    p.c.appState('active')
    const t1 = p.t.now
    await p.advance(1300)
    expect(looks.slice(n0).map((l) => [l.at - t1, l.fresh, l.dropped])).toEqual([
      [600, true, 'settling'],
      [1200, false, undefined],
    ])
  })

  test('pauseReplay() hides a screen: no looks and no replay touches until resumeReplay(), across the background', async () => {
    const n = native()
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await p.settle()
    await p.advance(1500)
    const looks = n.looks
    p.c.pauseReplay()
    p.c.touch('start', 100, 200, p.t.now)
    p.c.touch('move', 120, 200, p.t.now + 60)
    p.c.touch('end', 140, 200, p.t.now + 120)
    p.c.tap(140, 200, p.t.now, p.t.now + 120) // events go on
    await p.advance(10_000)
    expect(n.looks).toBe(looks)
    p.c.appState('background')
    await p.advance(1000)
    p.c.appState('active') // still paused: the foreground doesn't undo the app's pause
    await p.advance(5000)
    expect(n.looks).toBe(looks)
    expect(p.c.state().replay.on).toBe(true)
    p.c.resumeReplay()
    await p.advance(2000)
    expect(n.looks).toBeGreaterThan(looks)
    await p.advance(11_000)
    await ticks()
    const e = evs(p)
    expect(e.filter((x) => x.type === 3 && (x.data.source === 2 || x.data.source === 6))).toEqual([])
    expect(e.filter((x) => x.type === 2).length).toBeGreaterThanOrEqual(2) // a whole new picture after the resume
    await p.c.flush()
    expect(p.batches().flatMap((r) => r.body.events as { e: string }[]).some((x) => x.e === '$tap')).toBe(true)
  })

  test('a look already out when the pause begins is dropped; a pause before replay starts holds from its first look', async () => {
    const n = native()
    const real = n.capture.bind(n)
    let hold: (() => void) | null = null
    n.capture = (o) =>
      new Promise((res) => {
        hold = () => res(real(o))
      })
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await p.settle()
    await p.advance(10) // the first look is out, its answer held
    expect(n.looks).toBe(0)
    p.c.pauseReplay()
    hold!()
    await ticks()
    expect(n.looks).toBe(1)
    expect(p.c.state().replay.stats!.frames).toBe(0) // its picture never became a frame
    p.c.resumeReplay()
    n.capture = real
    await p.advance(1000)
    expect(p.c.state().replay.stats!.frames).toBeGreaterThan(0)

    const m = native()
    const q = phone({ replay: m, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    q.c.pauseReplay()
    await q.settle()
    await q.advance(5000)
    expect(q.c.state().replay.on).toBe(true)
    expect(m.looks).toBe(0)
    q.c.resumeReplay()
    await q.advance(1000)
    expect(m.looks).toBeGreaterThan(0)
  })

  test('the main-thread bank paces dear looks (20 ms a second) and never stalls on a look dearer than the bank', async () => {
    const n = native({ ms: 90 }) // a slow phone: each look costs more than the whole 60 ms bank
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    await p.settle()
    await p.advance(60_000)
    // 60 s × 20 ms/s = 1,200 ms of main thread = about 13 looks of 90 ms (the first from a full bank)
    expect(n.looks).toBeGreaterThan(8)
    expect(n.looks).toBeLessThan(18)
    const st = p.c.state().replay.stats!
    expect(st.main_ms / 60).toBeLessThanOrEqual(25)
  })

  test('the remote config sets how often and how well the phone looks (replay.phone), without an app release', async () => {
    const n = native()
    const seen: { maxWidth: number; quality: number }[] = []
    const cap = n.capture.bind(n)
    n.capture = async (o) => {
      seen.push({ maxWidth: (o as { maxWidth: number }).maxWidth, quality: (o as { quality: number }).quality })
      return cap(o)
    }
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1, phone: { frame_ms: 4000, quality: 0.25, max_width: 320 } }, kill: false } as never })
    await p.settle()
    await p.advance(20_000)
    expect(n.looks).toBeGreaterThan(3)
    expect(n.looks).toBeLessThan(8) // one look every 4 s (a new frame each time), not every second
    expect(seen.every((o) => o.maxWidth === 320 && o.quality === 0.25)).toBe(true)
  })

  test('back in the foreground once the config is older than ttl_s, it is fetched again: a kill stops replay and drops what is unsent', async () => {
    const n = native()
    const base = { region_requires_consent: false, replay: { sample: 1 }, kill: false, ttl_s: 60 }
    const o: Parameters<typeof phone>[0] = { replay: n, config: base }
    const p = phone(o)
    const configs = () => p.urls.filter((u) => u.includes('/v1/config/')).length
    await p.settle()
    await p.advance(1500)
    expect(p.c.state().replay.on).toBe(true)
    // younger than ttl_s: not asked again
    p.c.appState('background')
    await p.advance(30_000)
    p.c.appState('active')
    await ticks()
    expect(configs()).toBe(1)
    p.c.appState('background') // sends what replay holds
    await p.advance(60_000)
    await ticks()
    const sent = chunks(p).length
    expect(sent).toBeGreaterThan(0)
    // the site kills replay while the app is away; the answer is held back until frames are waiting to be sent
    let release: (c: ConfigAnswer) => void = () => {}
    o.config = () => new Promise<ConfigAnswer>((r) => (release = r))
    p.c.appState('active')
    await p.advance(2000)
    expect(configs()).toBe(2)
    expect(p.c.state().replay.stats!.frames).toBeGreaterThan(0) // looks since the return, not sent yet
    release({ ...base, kill: [{ sdk: 'ionblink-react-native', what: 'replay' }] })
    await ticks(20)
    expect(p.c.state().replay).toEqual({ on: false, off_reason: 'killed' })
    expect(p.c.state().mode).toBe('replay') // events go on
    const looks = n.looks
    await p.advance(30_000)
    expect(chunks(p).length).toBe(sent) // the frames since the return were dropped, not sent
    expect(n.looks).toBe(looks)
    // replay: { on: false } stops it the same way, and kill: true stops everything
    o.config = { ...base, replay: { sample: 1, on: false } }
    p.c.appState('background')
    await p.advance(61_000)
    p.c.appState('active')
    await ticks(20)
    expect(p.c.state().replay).toEqual({ on: false, off_reason: 'remote_off' })
    o.config = { ...base, kill: true }
    p.c.appState('background')
    await p.advance(61_000)
    p.c.appState('active')
    await ticks(20)
    expect(p.c.state().mode).toBe('off')
    expect(configs()).toBe(4)
  })

  test('a config that fails to arrive on the way back keeps the one the app has', async () => {
    const n = native()
    const o: Parameters<typeof phone>[0] = { replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } }
    const p = phone(o)
    await p.settle()
    await p.advance(1500)
    o.config = null // offline
    p.c.appState('background')
    await p.advance(301_000) // past the default ttl_s (300)
    p.c.appState('active')
    await p.advance(2000)
    expect(p.urls.filter((u) => u.includes('/v1/config/')).length).toBe(2)
    expect(p.c.state().replay.on).toBe(true)
    expect(p.c.state().mode).toBe('replay')
  })

  test('the server can stop replay for the session (quota), and a kill entry stops it', async () => {
    const n = native()
    const p = phone({ replay: n, config: { region_requires_consent: false, replay: { sample: 1 }, kill: false } })
    p.answer = (r) => (r.url.includes('lane=replay') ? { status: 202, body: '{"ok":true,"replay":"off"}' } : 202)
    await p.settle()
    await p.advance(12_000)
    await ticks()
    expect(p.c.state().replay).toEqual({ on: false, off_reason: 'remote_off' })
    const k = phone({ replay: native(), config: { region_requires_consent: false, replay: { sample: 1 }, kill: [{ sdk: 'ionblink-react-native' }] } })
    await k.settle()
    expect(k.c.state().replay).toEqual({ on: false, off_reason: 'killed' })
    expect(k.c.state().mode).toBe('replay') // events go on
  })
})
