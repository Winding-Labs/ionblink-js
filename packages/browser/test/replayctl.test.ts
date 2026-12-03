import { afterEach, describe, expect, test } from 'bun:test'
import { createReplay } from '../src/replayctl'
import type { RemoteConfig } from '../src/protocol'
import type { ReplayState, XApi } from '../src/types'

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

/** The replay controller with a core that allows replay, and a recorder that counts its starts. */
function controller() {
  let state: ReplayState = { on: false, off: 'mode' }
  let starts = 0
  const api = {
    level: () => 'inputs',
    capture: () => {},
    report: () => {},
    rs: () => ({ mode: 'replay', sid: 's1', killed: null, cfg: { replay: { on: true, sample: 1 } } as unknown as RemoteConfig, failed: false, remoteOff: false, path: '/', opts: {} }),
    rget: () => state,
    rset: (r: ReplayState) => (state = r),
    loadReplay: async () => () => {
      starts++
      return { flush() {}, stop() {} }
    },
    send: () => {},
    every: () => 10000,
  } as unknown as XApi
  return { host: createReplay(api), starts: () => starts, state: () => state }
}

const setDoc = (k: 'visibilityState' | 'prerendering', v: unknown): void => void Object.defineProperty(document, k, { configurable: true, get: () => v })

afterEach(() => {
  delete (document as unknown as { visibilityState?: string }).visibilityState
  delete (document as unknown as { prerendering?: boolean }).prerendering
})

describe('replay gate: a tab nobody has seen', () => {
  test('a visible page records', async () => {
    const c = controller()
    c.host.maybe()
    await wait()
    expect(c.starts()).toBe(1)
    expect(c.state().on).toBe(true)
  })

  test('hidden since load (opened in the background): no recording until it is first shown', async () => {
    setDoc('visibilityState', 'hidden')
    const c = controller()
    c.host.maybe()
    await wait()
    expect(c.starts()).toBe(0)
    setDoc('visibilityState', 'visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await wait()
    expect(c.starts()).toBe(1)
  })

  test('prerendered: no recording until the page is activated', async () => {
    setDoc('prerendering', true)
    const c = controller()
    c.host.maybe()
    await wait()
    expect(c.starts()).toBe(0)
    setDoc('prerendering', false)
    document.dispatchEvent(new Event('prerenderingchange'))
    await wait()
    expect(c.starts()).toBe(1)
  })

  test('once seen, a later hide does not hold replay back', async () => {
    const c = controller()
    c.host.maybe()
    await wait()
    c.host.stop() // paused while hidden, as the core does after a minute
    setDoc('visibilityState', 'hidden')
    c.host.maybe()
    await wait()
    expect(c.starts()).toBe(2)
  })
})
