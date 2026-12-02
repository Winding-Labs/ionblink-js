// The real Env on a phone: react-native for lifecycle, screen and platform; the optional Expo modules (expo-device,
// expo-application, expo-localization, expo-crypto) read through `globalThis.expo.modules`, so an app without them
// still bundles (nothing here imports their JS packages). Never read: location, carrier, contacts, installed apps,
// assistive state.

import { AppState, Appearance, Dimensions, Platform } from 'react-native'
import type { Env, HttpResponse, IonBlinkClient } from './client'
import type { MobileContext } from './protocol'
import type { ReplayNative } from './replay'

type Mod = Record<string, unknown>

function expoModule(name: string): Mod | undefined {
  const g = globalThis as { expo?: { modules?: Record<string, Mod | undefined> } }
  return g.expo && g.expo.modules ? g.expo.modules[name] : undefined
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

function call<T>(m: Mod | undefined, fn: string): T | undefined {
  const f = m && m[fn]
  return typeof f === 'function' ? (f.call(m) as T) : undefined
}

function intl(): { locale?: string; timeZone?: string } {
  try {
    return Intl.DateTimeFormat().resolvedOptions()
  } catch (e) {
    return {} // an engine without Intl: locale and zone unknown (the zone then counts as opt-in)
  }
}

function timezone(): string {
  const cals = call<{ timeZone?: string | null }[]>(expoModule('ExpoLocalization'), 'getCalendars')
  return str(cals && cals[0] && cals[0].timeZone) || str(intl().timeZone) || ''
}

let cached: ReturnType<Env['context']> | null = null

function context(): ReturnType<Env['context']> {
  if (cached) return cached
  const dev = expoModule('ExpoDevice')
  const app = expoModule('ExpoApplication')
  const loc = expoModule('ExpoLocalization')
  const pc = Platform.constants || {}
  const scr = Dimensions.get('screen')
  const win = Dimensions.get('window')
  const kinds: MobileContext['device']['kind'][] = ['other', 'phone', 'tablet', 'desktop', 'tv']
  const dt = dev && typeof dev.deviceType === 'number' ? kinds[dev.deviceType] : undefined
  const locales = call<{ languageTag?: string }[]>(loc, 'getLocales')
  const i = intl()
  const c: ReturnType<Env['context']> = {
    app: {
      id: str(app && app.applicationId),
      name: str(app && app.applicationName),
      version: str(app && app.nativeApplicationVersion),
      build: str(app && app.nativeBuildVersion),
      runtime: 'react-native',
    },
    os: {
      name: str(dev && dev.osName) || (Platform.OS === 'ios' ? 'iOS' : Platform.OS === 'android' ? 'Android' : Platform.OS),
      version: str(dev && dev.osVersion) || String(Platform.Version),
    },
    device: {
      model: str(dev && dev.modelName) || str(pc.Model),
      manufacturer: str(dev && dev.manufacturer) || str(pc.Manufacturer),
      kind: dt || (Platform.isTV ? 'tv' : Platform.isPad ? 'tablet' : Platform.OS === 'ios' || Platform.OS === 'android' ? 'phone' : 'other'),
      screen: { w: Math.round(scr.width), h: Math.round(scr.height), scale: scr.scale },
      font_scale: win.fontScale,
    },
    locale: str(locales && locales[0] && locales[0].languageTag) || str(i.locale) || 'und',
    timezone: timezone(),
  }
  if (Platform.OS === 'android' && typeof Platform.Version === 'number') c.os.api = Platform.Version
  const scheme = Appearance.getColorScheme()
  if (scheme) c.device.dark = scheme === 'dark'
  cached = c
  return c
}

const EMULATOR = /generic|emulator|sdk_gphone|goldfish|ranchu|vbox|genymotion|cuttlefish|virtio/i

function automation(): { emulator?: boolean; testing?: boolean } {
  const dev = expoModule('ExpoDevice')
  const pc = Platform.constants || {}
  const out: { emulator?: boolean; testing?: boolean } = {}
  if ((dev && dev.isDevice === false) || (Platform.OS === 'android' && EMULATOR.test((pc.Fingerprint || '') + ' ' + (pc.Model || '')))) out.emulator = true
  if (Platform.isTesting === true) out.testing = true
  return out
}

interface ErrorUtilsT {
  getGlobalHandler(): (e: unknown, fatal?: boolean) => void
  setGlobalHandler(fn: (e: unknown, fatal?: boolean) => void): void
}

function start(c: IonBlinkClient): void {
  AppState.addEventListener('change', (s) => c.appState(s))
  const eu = (globalThis as { ErrorUtils?: ErrorUtilsT }).ErrorUtils
  if (eu && eu.getGlobalHandler && eu.setGlobalHandler) {
    const prev = eu.getGlobalHandler()
    eu.setGlobalHandler((e, fatal) => {
      c.error(e, fatal) // guarded inside; the app's own handler (the red box, the crash) always runs next
      if (prev) prev(e, fatal)
    })
  }
}

/** expo-crypto's native getRandomValues (SecRandomCopyBytes, SecureRandom; synchronous since expo-crypto 12.1), for
 *  when the runtime has no crypto.getRandomValues. Looked up at each call, never imported. */
function randomBytes(a: Uint8Array): boolean {
  const m = expoModule('ExpoCrypto')
  const f = m && m.getRandomValues
  if (typeof f !== 'function') return false
  f.call(m, a)
  return true
}

async function gzipText(s: string): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
}

// a declared function, not a typed arrow inside `? :`: @babel/parser 7.29.13 (still in some apps' lockfiles) can't
// parse that, and Metro compiles this file from source
const gzip =
  typeof CompressionStream === 'function' && typeof Blob === 'function' && typeof Blob.prototype.stream === 'function' ? gzipText : null

/** The native replay module (ios/, android/: an Expo module that autolinking adds to development and store builds).
 *  Absent in Expo Go, on the web, and in apps without expo-modules-core: replay then reports `unsupported`. */
function replayModule(): ReplayNative | null {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return null
  const m = expoModule('IonBlinkReplay')
  return m && typeof m.capture === 'function' ? (m as unknown as ReplayNative) : null
}

export function rnEnv(): Env {
  return {
    fetch: (url, init) => fetch(url, init as RequestInit) as Promise<HttpResponse>,
    now: () => Date.now(),
    context,
    timezone,
    automation,
    gzip,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    random: Math.random,
    randomBytes,
    start,
    replay: replayModule(),
    platform: Platform.OS,
    log: (...a) => console.log(...a),
    warn: (msg) => console.warn(msg),
  }
}
