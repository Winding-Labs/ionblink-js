import { Link } from 'expo-router'
import { Button, Text, View } from 'react-native'
import { useIonBlink } from 'ionblink-react-native'

export default function Home() {
  const ib = useIonBlink()
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16 }}>
      <Text>Taps, screens and app lifecycle are captured for you.</Text>
      <Button title="Export a report" onPress={() => ib.event('Report Exported', { format: 'pdf' })} />
      <Button title="Sign in" onPress={() => ib.identify('u_123', { plan: 'pro' })} />
      <Button title="Sign out" onPress={() => ib.reset()} />
      <Link href="/settings">Settings</Link>
    </View>
  )
}
