import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { IonBlinkProvider, useIonBlink } from 'ionblink-react'

type User = { id: string; plan: string }

function Export() {
  const ib = useIonBlink()
  return <button onClick={() => ib.event('Report Exported', { format: 'pdf' })}>Export a report</button>
}

function App() {
  // stands in for your auth state: undefined while loading, null when signed out
  const [user, setUser] = useState<User | null>(null)
  return (
    <IonBlinkProvider siteKey={import.meta.env.VITE_IONBLINK_KEY} user={user}>
      <h1>{user ? `Signed in as ${user.id}` : 'Signed out'}</h1>
      {user ? (
        <button onClick={() => setUser(null)}>Sign out</button> // reset(): a new anonymous id and session
      ) : (
        <button onClick={() => setUser({ id: 'u_123', plan: 'pro' })}>Sign in</button> // set({ id, plan })
      )}
      <Export />
      <p data-ib-mask>Hidden from replay at every level</p>
    </IonBlinkProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
