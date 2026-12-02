// Metro compiles this package from src/ (the `react-native` export condition) with whatever Babel the app has. Some
// apps' lockfiles hold @babel/parser 7.29.13, which can't parse a typed arrow function as a branch of `? :`
// (`c ? async (s: string): Promise<T> => … : null`: "Did not expect a type annotation here"), so the app's bundle fails.

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(import.meta.dir, '..', 'src')
const TYPED_ARROW_BRANCH = /\?\s*(async\s*)?\([^()]*:[^()]*\)\s*:\s*[^=;]+=>/

describe('source', () => {
  test('no typed arrow function as a branch of ?: (@babel/parser 7.29.13 fails on it)', () => {
    for (const f of readdirSync(dir).filter((x) => /\.tsx?$/.test(x))) {
      const flat = readFileSync(join(dir, f), 'utf8').replace(/\s+/g, ' ')
      expect({ f, hit: TYPED_ARROW_BRANCH.test(flat) }).toEqual({ f, hit: false })
    }
  })
})
