// <IonBlinkProvider> and useIonBlink(). The provider starts the client and watches touches at the root view (without
// taking part in the responder system, so it never steals a gesture) for $tap, $rage_tap, the tap-shape hints and the
// replay's touch layer (touches.ts). <IonBlinkMask> and <IonBlinkUnmask> mark what the replay masks; a touch that
// starts on an <IonBlinkMask> never leaves the phone.

import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { View, type GestureResponderEvent, type ViewProps } from 'react-native'
import type { IonBlinkClient, Options, Person } from './client'
import { ionblink } from './instance'
import { markMaskedTouch, rootTouches } from './touches'

const Ctx = createContext<IonBlinkClient>(ionblink)
const FILL = { flex: 1 }

export interface IonBlinkProviderProps {
  /** Your site key (`ib_pk_…`). Leave it out when you call ionblink.init() yourself. */
  siteKey?: string
  options?: Options
  /**
   * The signed-in person, kept in step for you: `set()` when it appears or its traits change, `reset()` when it turns
   * `null` after a person was set (sign-out). `undefined` means "not known yet": nothing happens. Use your user id as
   * `id`, never an email.
   */
  user?: Person | null
  /** Another client (tests); default the shared `ionblink`. */
  client?: IonBlinkClient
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
  const touches = useMemo(() => rootTouches(client), [client])
  return (
    <Ctx.Provider value={client}>
      <View style={FILL} onTouchStart={touches.onStart} onTouchMove={touches.onMove} onTouchEnd={touches.onEnd} onTouchCancel={touches.onCancel}>
        {children}
      </View>
    </Ctx.Provider>
  )
}

/** Calls the app's own handler after flagging the event, so the provider's root view (which sees it next, as it
 *  bubbles) drops it. */
function flagged(fn: ((e: GestureResponderEvent) => void) | undefined): (e: GestureResponderEvent) => void {
  return (e) => {
    markMaskedTouch(e)
    if (fn) fn(e)
  }
}

/** Hides what it wraps from session replay at every masking level, everything inside included (a PIN pad, a card, a
 *  record about someone else), and taps on it are never sent: no `$tap`, no `$rage_tap`, no touch in the replay. It
 *  marks its view with the testID `ionblink-no-capture` (the native side reads that, and PostHog's `ph-no-capture`),
 *  so screen readers are untouched; pass your own `testID` and the mark is added to it. Your own `onTouch*` handlers
 *  still run. */
export function IonBlinkMask({ testID, onTouchStart, onTouchMove, onTouchEnd, onTouchCancel, ...props }: ViewProps) {
  return (
    <View
      {...props}
      testID={testID ? `${testID} ionblink-no-capture` : 'ionblink-no-capture'}
      collapsable={false}
      onTouchStart={flagged(onTouchStart)}
      onTouchMove={flagged(onTouchMove)}
      onTouchEnd={flagged(onTouchEnd)}
      onTouchCancel={flagged(onTouchCancel)}
    />
  )
}

/** Shows the plain text and images it wraps in session replay even when the masking level hides them (a public
 *  catalogue). Nothing else is unmasked: text inputs, password, card, one-time-code, email and phone fields, web views,
 *  maps, video, GPU-drawn views and anything inside an <IonBlinkMask> stay masked. */
export function IonBlinkUnmask({ testID, ...props }: ViewProps) {
  return <View {...props} testID={testID ? `${testID} ionblink-unmask` : 'ionblink-unmask'} collapsable={false} />
}

/** The client from the nearest provider (the shared `ionblink` without one). */
export function useIonBlink(): IonBlinkClient {
  return useContext(Ctx)
}
