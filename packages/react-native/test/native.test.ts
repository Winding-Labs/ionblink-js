// The native modules (ios/, android/) can't run in bun, so what they must share with the JS is checked in their source:
// the `off` level's secret-text patterns are the web SDK's scrubSecrets patterns (scrub.ts, synced from
// packages/shared), and both modules report the info version the client needs before it sends them `off`.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const read = (p: string): string => readFileSync(join(root, p), 'utf8')
const scrub = read('src/scrub.ts')
const swift = read('ios/IonBlinkReplayModule.swift')
const kotlin = read('android/src/main/java/com/ionblink/reactnative/IonBlinkReplayModule.kt')

/** A regex literal's source in scrub.ts: `const NAME = /…/flags`. */
function js(name: string): string {
  const m = scrub.match(new RegExp('const ' + name + ' = /(.+)/[a-z]*\\n'))
  if (!m) throw new Error('no ' + name + ' in scrub.ts')
  return m[1]!
}
/** A Swift or Kotlin string literal's value (both escape a backslash as two). */
const unquote = (s: string): string => JSON.parse('"' + s + '"') as string
function native(src: string, decl: string): string {
  const m = src.match(new RegExp(decl + '\\("((?:[^"\\\\]|\\\\.)*)"\\)'))
  if (!m) throw new Error('no ' + decl)
  return unquote(m[1]!)
}

describe('native modules', () => {
  test("the off level's secret patterns are scrubSecrets'", () => {
    const typing = scrub.match(/\/(\^\[1-9\][^/]+)\/\.test\(m\)/)![1]!
    const pairs: [string, string, string][] = [
      [js('KEYS'), 'keys', 'KEYS'],
      [js('JWT'), 'jwt', 'JWT'],
      [js('SSN'), 'ssn', 'SSN'],
      [js('IBAN'), 'iban', 'IBAN'],
      [js('DIGITS'), 'digits', 'DIGITS'],
      [js('TOKEN'), 'token', 'TOKEN'],
      [typing, 'typing', 'TYPING'],
    ]
    for (const [want, s, k] of pairs) {
      expect({ k, ios: native(swift, 'static let ' + s + ' = re') }).toEqual({ k, ios: want })
      expect({ k, android: native(kotlin, 'private val ' + k + ' = Regex') }).toEqual({ k, android: want })
    }
  })

  test("the off level's testID words for a secret field are the web SDK's name and id words (SECRET_TOKENS)", () => {
    const web = readFileSync(join(root, '..', 'browser', 'src', 'mask.ts'), 'utf8').match(/const SECRET_TOKENS = (\[[^\]]*\])/)![1]!
    /** A Swift array literal, or the arguments of a Kotlin listOf / setOf, as strings. */
    const strings = (src: string, re: RegExp): string[] => JSON.parse('[' + src.match(re)![1]!.replace(/^\[|\]$/g, '').replace(/'/g, '"') + ']') as string[]
    const want = strings(web, /(.*)/)
    expect(strings(swift, /static let idTokens = (\[[^\]]*\])/)).toEqual(want)
    expect(strings(kotlin, /private val ID_TOKENS = listOf\(([^)]*)\)/)).toEqual(want)
    // the placeholder phrases and words are the same on both
    expect(strings(swift, /static let placeholderPhrases = (\[[^\]]*\])/)).toEqual(strings(kotlin, /private val PLACEHOLDER_PHRASES = listOf\(([^)]*)\)/))
    expect(strings(swift, /static let placeholderWords: Set<String> = (\[[^\]]*\])/)).toEqual(strings(kotlin, /private val PLACEHOLDER_WORDS = setOf\(([^)]*)\)/))
  })

  test("both report info v 2 (they know off) and read off as their lowest level, an unknown level as text", () => {
    expect(swift).toContain('["v": 2,')
    expect(kotlin).toContain('mapOf("v" to 2,')
    expect(swift).toContain('let level = o.mask == "off" ? -1 : o.mask == "inputs" ? 0 : o.mask == "controls" ? 1 : 2')
    expect(kotlin).toContain('val level = when (o.mask) { "off" -> -1; "inputs" -> 0; "controls" -> 1; else -> 2 }')
  })
})
