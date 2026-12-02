// `ionblink-react-native/expo-router`: screen tracking for expo-router apps. A separate entry so apps without
// expo-router never import it.
//
//   // app/_layout.tsx
//   import { useIonBlinkRouter } from 'ionblink-react-native/expo-router'
//   export default function RootLayout() {
//     useIonBlinkRouter() // screen = the route pattern ('/person/[id]'), never the concrete path
//     return <Stack />
//   }

import { useEffect } from 'react'
import { useSegments } from 'expo-router'
import type { IonBlinkClient } from './client'
import { ionblink } from './index'
import { routeName } from './route'

export { routeName }

export function useIonBlinkRouter(client: IonBlinkClient = ionblink): void {
  const name = routeName(useSegments())
  useEffect(() => {
    client.screen(name)
  }, [client, name])
}
