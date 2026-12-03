import { describe, expect, test } from 'bun:test'
import { choiceToMode, killLevel, levelOf, parseConfig, regionAsks, resolveMode, tzRequiresConsent } from '../src/consent'

describe('capture mode', () => {
  test('opt-in regions start in basic; elsewhere the site maximum', () => {
    expect(resolveMode({ max: 'replay', requiresConsent: true })).toBe('basic')
    expect(resolveMode({ max: 'replay', requiresConsent: false })).toBe('replay')
    expect(resolveMode({ max: 'full', requiresConsent: false })).toBe('full')
  })
  test('a recorded choice wins, capped by the site maximum; a kill wins over everything', () => {
    expect(resolveMode({ choice: 'replay', max: 'full', requiresConsent: true })).toBe('full')
    expect(resolveMode({ choice: 'off', max: 'replay', requiresConsent: false })).toBe('off')
    expect(resolveMode({ choice: 'replay', max: 'replay', requiresConsent: false, killed: true })).toBe('off')
  })
  test('Global Privacy Control caps the default at full (no replay); an explicit choice still decides', () => {
    expect(resolveMode({ max: 'replay', requiresConsent: false, gpc: true })).toBe('full')
    expect(resolveMode({ max: 'replay', requiresConsent: true, gpc: true })).toBe('basic')
    expect(resolveMode({ max: 'basic', requiresConsent: false, gpc: true })).toBe('basic')
    expect(resolveMode({ choice: 'replay', max: 'replay', requiresConsent: false, gpc: true })).toBe('replay')
  })
  test('the region: the server decides, except through a proxy, where the timezone guess stays a floor', () => {
    expect(regionAsks(undefined, true, false)).toBe(true) // no answer yet: the guess
    expect(regionAsks(undefined, false, true)).toBe(false)
    expect(regionAsks(false, true, false)).toBe(false) // api.ionblink.com saw the visitor's IP
    expect(regionAsks(false, true, true)).toBe(true) // a proxy's IP says nothing about the visitor
    expect(regionAsks(false, false, true)).toBe(false)
    expect(regionAsks(true, false, true)).toBe(true)
  })
  test('consent() choices', () => {
    expect(choiceToMode('full')).toBe('full')
    expect(choiceToMode({ analytics: false })).toBe('basic')
    expect(choiceToMode({ analytics: true })).toBe('full')
    expect(choiceToMode({ analytics: true, replay: true })).toBe('replay')
    expect(choiceToMode('yes')).toBeNull()
  })
  test('timezone guess errs towards asking', () => {
    for (const tz of ['Europe/Berlin', 'Europe/London', 'Europe/Zurich', 'America/Montreal', 'Atlantic/Canary', 'UTC', ''])
      expect(tzRequiresConsent(tz)).toBe(true)
    for (const tz of ['America/New_York', 'America/Los_Angeles', 'Asia/Tokyo', 'Australia/Sydney']) expect(tzRequiresConsent(tz)).toBe(false)
  })
})

describe('masking level', () => {
  test("the page's level is a floor the site's raises; with none the site's decides, off included; before it, the default", () => {
    expect(levelOf(undefined, 'off', 'inputs')).toBe('off')
    expect(levelOf(undefined, 'text', 'inputs')).toBe('text')
    expect(levelOf(undefined, undefined, 'inputs')).toBe('inputs')
    expect(levelOf('controls', 'off', 'inputs')).toBe('controls')
    expect(levelOf('inputs', 'text', 'inputs')).toBe('text')
    expect(levelOf('off', 'controls', 'inputs')).toBe('controls')
    expect(parseConfig({ replay: { mask: 'off' } })!.replay.mask).toBe('off')
    expect(parseConfig({ replay: { mask: 'none' } })!.replay.mask).toBeUndefined()
  })
})

describe('remote config', () => {
  test('missing fields fail closed: consent required, replay sample 0', () => {
    expect(parseConfig({})).toEqual({ region_requires_consent: true, replay: { sample: 0, on: true, console: false, network: false }, kill: false })
    expect(parseConfig(null)).toBeNull()
    expect(parseConfig([])).toBeNull()
  })
  test('numbers are clamped and wrong types ignored', () => {
    const c = parseConfig({ region_requires_consent: false, replay: { sample: 7, mask: 'text' }, ttl_s: 1, flush_s: 999 })!
    expect(c.region_requires_consent).toBe(false)
    expect(c.replay.sample).toBe(1)
    expect(c.replay.mask).toBe('text')
    expect(c.ttl_s).toBe(30)
    expect(c.flush_s).toBe(60)
    expect(parseConfig({ replay: { sample: '0.5', mask: 'none' } })!.replay).toEqual({ sample: 0, on: true, console: false, network: false })
  })
  test('console and network capture turn on only with an explicit true', () => {
    expect(parseConfig({ replay: { sample: 1, console: true, network: true } })!.replay).toMatchObject({ console: true, network: true })
    for (const v of ['true', 1, {}, [], null]) expect(parseConfig({ replay: { sample: 1, console: v, network: v } })!.replay).toMatchObject({ console: false, network: false })
  })
  test('kill switch by sdk and version', () => {
    const c = parseConfig({
      kill: [{ sdk: 'ionblink-web', versions: ['0.1.*'], what: 'replay' }, { sdk: 'ionblink-react-native', what: 'all' }, 'junk'],
    })!
    expect(killLevel(c, 'ionblink-web', '0.1.3')).toBe('replay')
    expect(killLevel(c, 'ionblink-web', '0.2.0')).toBeNull()
    expect(killLevel(c, 'ionblink-react-native', '9.9.9')).toBe('all')
    expect(killLevel(parseConfig({ kill: true }), 'ionblink-web', '0.1.0')).toBe('all')
  })
})
