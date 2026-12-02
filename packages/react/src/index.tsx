// `ionblink-react`: IonBlink for React apps in the browser (Vite, Next.js, Remix, React Router). A provider that
// starts the SDK once and keeps identity in step with your auth state, and a hook for the client. React Native
// apps use `ionblink-react-native` instead.
//
//   <IonBlinkProvider siteKey="ib_pk_…" user={user && { id: user.id, plan: user.plan }}>
//     <App />
//   </IonBlinkProvider>
//
//   const ib = useIonBlink()
//   ib.event('report_exported', { format: 'pdf' })
//
// Safe during server rendering: nothing runs until an effect does, in the browser.

import { createContext, createElement, useContext, useEffect, useRef, type ReactNode } from 'react'
import { ionblink, type InitOptions, type IonBlink, type Person } from 'ionblink-js'

export type { ConsentChoice, InitOptions, IonBlink, IonBlinkState, Person } from 'ionblink-js'
export { ionblink }

const Ctx = createContext<IonBlink>(ionblink)

export interface IonBlinkProviderProps {
  /** Your site key (`ib_pk_…`). Leave it out when you call `ionblink.init()` yourself (instrumentation-client.ts). */
  siteKey?: string
  /** init() options, read once (like init itself). */
  options?: InitOptions
  /**
   * The signed-in person, kept in step for you: `set()` when it appears or its traits change, `reset()` when it turns
   * `null` after a person was set (sign-out). `undefined` means "not known yet" (auth still loading): nothing happens.
   * Use your user id as `id`, never an email.
   */
  user?: Person | null
  /** Another client; default the shared `ionblink` from ionblink-js. */
  client?: IonBlink
  children?: ReactNode
}

export function IonBlinkProvider({ siteKey, options, user, client = ionblink, children }: IonBlinkProviderProps) {
  useEffect(() => {
    if (siteKey) client.init(siteKey, options)
    // options are read once, like init()
  }, [client, siteKey])

  const had = useRef(false)
  const traits = user === undefined ? undefined : user === null ? null : JSON.stringify(user)
  useEffect(() => {
    if (traits === undefined) return
    if (traits === null) {
      if (had.current) client.reset()
      had.current = false
      return
    }
    client.set(JSON.parse(traits) as Person)
    had.current = true
  }, [client, traits])

  return createElement(Ctx.Provider, { value: client }, children)
}

/** The IonBlink client from the nearest provider (the shared `ionblink` without one). Never null, never throws. */
export function useIonBlink(): IonBlink {
  return useContext(Ctx)
}
