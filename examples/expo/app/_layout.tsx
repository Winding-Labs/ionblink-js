import AsyncStorage from '@react-native-async-storage/async-storage'
import { Stack } from 'expo-router'
import { IonBlinkProvider } from 'ionblink-react-native'
import { useIonBlinkRouter } from 'ionblink-react-native/expo-router'

function Screens() {
  useIonBlinkRouter() // each screen is named by its route pattern ('/person/[id]'), never the concrete path
  return <Stack />
}

export default function RootLayout() {
  return (
    <IonBlinkProvider siteKey={process.env.EXPO_PUBLIC_IONBLINK_KEY} options={{ storage: AsyncStorage }}>
      <Screens />
    </IonBlinkProvider>
  )
}
