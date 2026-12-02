// A Server Component layout can render the provider directly: ionblink-react ships with 'use client'.
import type { ReactNode } from 'react'
import { IonBlinkProvider } from 'ionblink-react'

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        {/* apiHost '/ib': the SDK and its batches go through app/ib/[...path]/route.ts, on your own domain */}
        <IonBlinkProvider siteKey={process.env.NEXT_PUBLIC_IONBLINK_KEY} options={{ apiHost: '/ib' }}>
          {children}
        </IonBlinkProvider>
      </body>
    </html>
  )
}
