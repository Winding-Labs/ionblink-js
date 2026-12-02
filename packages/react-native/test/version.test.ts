// Metro reads src/ directly, so the version can't be injected at build time: it is a constant, checked here.
import { expect, test } from 'bun:test'
import pkg from '../package.json'
import { VERSION } from '../src/client'
import { routeName } from '../src/route'

test('VERSION matches package.json (bump both)', () => {
  expect(VERSION).toBe(pkg.version)
})

test('expo-router segments become route patterns, groups dropped', () => {
  expect(routeName(['(app)', 'person', '[id]'])).toBe('/person/[id]')
  expect(routeName(['(tabs)', '(home)'])).toBe('/')
  expect(routeName([])).toBe('/')
  expect(routeName(['settings', '[...rest]'])).toBe('/settings/[...rest]')
})
