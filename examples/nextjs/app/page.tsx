'use client'
import Link from 'next/link'
import { useIonBlink } from 'ionblink-react'

export default function Home() {
  const ib = useIonBlink()
  return (
    <main>
      <h1>Pricing</h1>
      {/* page views need no code: App Router navigations go through the History API, which the SDK follows */}
      <Link href="/">Reload this route</Link>
      <button data-ib-name="start-trial" onClick={() => ib.event('Trial Started', { plan: 'pro' })}>
        Start a trial
      </button>
    </main>
  )
}
