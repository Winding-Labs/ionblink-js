// npm entry: `import { ionblink } from 'ionblink-js'; ionblink.init('ib_pk_…')`.
// Safe to import during server rendering: nothing touches window until init() runs in a browser. The extras chunk
// (signals, autocapture, vitals) and the replay chunk (rrweb) are real dynamic imports, so the app's bundler splits
// them out: extras load right after init, replay only when a session is recorded. The replay chunk imports the
// inspector chunk (console and network) the same way, only when the site also turned console or network capture on.

import { createIonBlink } from './core'

export const ionblink = createIonBlink({
  dist: 'npm',
  loadX: () => import('./x').then((m) => m.start),
  loadReplay: () => import('./replay-npm').then((m) => m.start),
})
export default ionblink

export { scrub, maskUrl } from './scrub'
export type { AutocaptureOptions, ConsentChoice, InitOptions, IonBlink, IonBlinkState, Person } from './types'
export type * from './protocol'
