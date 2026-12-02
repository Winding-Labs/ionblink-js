// The first-party route: /ib/sdk/* and /ib/v1/* go to IonBlink with the visitor's IP; nothing else, never cookies.
import { ionblinkRoute } from 'ionblink-react/next'

export const { GET, POST, OPTIONS } = ionblinkRoute()
