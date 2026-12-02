// The subset of react-native's API this package uses, typed locally (tsconfig `paths`) so typechecking doesn't need
// react-native installed. Every member here exists with this shape in react-native 0.73 and later.

import type { ComponentType, ReactNode } from 'react'

export type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension'

export const AppState: {
  currentState: AppStateStatus
  addEventListener(type: 'change', listener: (state: AppStateStatus) => void): { remove(): void }
}

export const Platform: {
  OS: 'ios' | 'android' | 'web' | 'windows' | 'macos'
  Version: number | string
  /** True under a test runner (dev builds only). */
  isTesting?: boolean
  isPad?: boolean
  isTV?: boolean
  constants?: {
    // android
    Model?: string
    Manufacturer?: string
    Brand?: string
    Fingerprint?: string
    Release?: string
    // ios
    osVersion?: string
    systemName?: string
    interfaceIdiom?: string
  }
}

export const Dimensions: {
  get(dim: 'window' | 'screen'): { width: number; height: number; scale: number; fontScale: number }
}

export const Appearance: {
  getColorScheme(): 'light' | 'dark' | null | undefined
}

export interface NativeTouchEvent {
  identifier: string | number
  pageX: number
  pageY: number
  timestamp: number
  touches: NativeTouchEvent[]
  changedTouches: NativeTouchEvent[]
}

export interface GestureResponderEvent {
  nativeEvent: NativeTouchEvent
}

export interface ViewProps {
  style?: unknown
  children?: ReactNode
  collapsable?: boolean
  testID?: string
  onTouchStart?: (e: GestureResponderEvent) => void
  onTouchMove?: (e: GestureResponderEvent) => void
  onTouchEnd?: (e: GestureResponderEvent) => void
  onTouchCancel?: (e: GestureResponderEvent) => void
}

export const View: ComponentType<ViewProps>
