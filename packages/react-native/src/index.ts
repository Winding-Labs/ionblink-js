// `ionblink-react-native`: IonBlink for React Native and Expo (Expo Go included: it is pure JS).
//
//   import { ionblink, IonBlinkProvider } from 'ionblink-react-native'
//   import AsyncStorage from '@react-native-async-storage/async-storage'
//
//   <IonBlinkProvider siteKey="ib_pk_…" options={{ storage: AsyncStorage }}>…</IonBlinkProvider>
//   ionblink.event('report_exported', { format: 'pdf' })

import { ionblink } from './instance'

export { ionblink }
export default ionblink
export { IonBlinkMask, IonBlinkProvider, IonBlinkUnmask, useIonBlink, type IonBlinkProviderProps } from './react'
export { createClient, type ConsentChoice, type Env, type Ids, type IonBlinkClient, type KV, type Options, type Person } from './client'
export { scrub } from './scrub'
export type * from './protocol'

// plain functions, for code outside React
export const init = ionblink.init
export const event = ionblink.event
export const set = ionblink.set
export const identify = ionblink.identify
export const screen = ionblink.screen
export const reset = ionblink.reset
export const consent = ionblink.consent
export const flush = ionblink.flush
