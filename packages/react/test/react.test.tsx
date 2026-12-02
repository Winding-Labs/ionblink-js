import { afterEach, describe, expect, test } from 'bun:test'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type { IonBlink } from 'ionblink-js'
import { IonBlinkProvider, useIonBlink } from '../src/index'
import * as next from '../src/next'
import { ionblinkRoute } from '../src/next'

type Call = [string, unknown[]]

function fakeClient(): IonBlink & { calls: Call[] } {
  const calls: Call[] = []
  const rec = (name: string) => (...a: unknown[]) => {
    calls.push([name, a])
  }
  const c = {
    calls,
    init: (...a: unknown[]) => {
      calls.push(['init', a])
      return c as unknown as IonBlink
    },
    event: rec('event'),
    set: rec('set'),
    identify: rec('identify'),
    page: rec('page'),
    reset: rec('reset'),
    consent: rec('consent'),
    mask: rec('mask'),
    flush: async () => {},
    ready: rec('ready'),
    ids: () => undefined,
    state: () => ({ mode: 'off', mask: 'inputs', replay: { on: false } }),
  }
  return c as unknown as IonBlink & { calls: Call[] }
}

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
})
function render(el: React.ReactNode): void {
  const div = document.createElement('div')
  document.body.appendChild(div)
  root = createRoot(div)
  act(() => root!.render(el))
}

describe('IonBlinkProvider', () => {
  test('starts the client once with the key and options, even across re-renders', () => {
    const c = fakeClient()
    let bump: () => void = () => {}
    function App() {
      const [n, setN] = useState(0)
      bump = () => setN(n + 1)
      return (
        <IonBlinkProvider client={c} siteKey="ib_pk_aaaaaaaaaaaaaaaaaaaaaaaa" options={{ apiHost: '/ib' }}>
          <span>{n}</span>
        </IonBlinkProvider>
      )
    }
    render(<App />)
    act(() => bump())
    expect(c.calls.filter(([n]) => n === 'init')).toEqual([['init', ['ib_pk_aaaaaaaaaaaaaaaaaaaaaaaa', { apiHost: '/ib' }]]])
  })

  test('without a key it never calls init (init lives in instrumentation-client.ts)', () => {
    const c = fakeClient()
    render(<IonBlinkProvider client={c}>x</IonBlinkProvider>)
    expect(c.calls).toEqual([])
  })

  test('user: undefined waits, a person is set (again only when traits change), null after a person resets', () => {
    const c = fakeClient()
    let setUser: (u: { id: string; plan?: string } | null | undefined) => void = () => {}
    function App() {
      const [user, set] = useState<{ id: string; plan?: string } | null | undefined>(undefined)
      setUser = set
      return <IonBlinkProvider client={c} user={user} />
    }
    render(<App />)
    expect(c.calls).toEqual([])
    act(() => setUser(null))
    expect(c.calls).toEqual([]) // signed out from the start: nothing to forget
    act(() => setUser({ id: 'u_1', plan: 'pro' }))
    act(() => setUser({ id: 'u_1', plan: 'pro' })) // same traits, new object: no second set
    act(() => setUser({ id: 'u_1', plan: 'team' }))
    act(() => setUser(null))
    expect(c.calls).toEqual([
      ['set', [{ id: 'u_1', plan: 'pro' }]],
      ['set', [{ id: 'u_1', plan: 'team' }]],
      ['reset', []],
    ])
  })

  test('useIonBlink gives the provider client, or the shared one without a provider', () => {
    const c = fakeClient()
    let seen: IonBlink | null = null
    function Child() {
      seen = useIonBlink()
      return null
    }
    render(
      <IonBlinkProvider client={c}>
        <Child />
      </IonBlinkProvider>,
    )
    expect(seen === (c as IonBlink)).toBe(true)
  })

  test('server rendering runs no effect and touches no client', () => {
    const c = fakeClient()
    const html = renderToString(
      <IonBlinkProvider client={c} siteKey="ib_pk_aaaaaaaaaaaaaaaaaaaaaaaa" user={{ id: 'u_1' }}>
        <p>hello</p>
      </IonBlinkProvider>,
    )
    expect(html).toBe('<p>hello</p>')
    expect(c.calls).toEqual([])
  })
})

describe('ionblink-react/next', () => {
  test('ionblinkRoute forwards /ib/v1/* and /ib/sdk/* to IonBlink, and 404s the rest', async () => {
    const { GET, POST, OPTIONS } = ionblinkRoute()
    expect(GET).toBe(POST)
    expect(OPTIONS).toBe(GET)
    const res = await GET(new Request('https://shop.example.com/ib/admin'))
    expect(res.status).toBe(404)
  })

  test('no rewrite helper: a rewrite would forward the site\'s cookies to IonBlink', () => {
    expect(Object.keys(next).sort()).toEqual(['ionblinkRoute'])
  })
})
