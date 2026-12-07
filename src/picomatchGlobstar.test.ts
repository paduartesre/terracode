// Regression guard for CVE-2026-138148 (GHSA-xf29-59h2-f9gj): picomatch <= 4.0.7
// compiled globstar (`**`) without the dotAll flag, so patterns containing line
// terminators in a path evaded `**` deny lists. The fix (upstream commit
// 838c9d791cbd0e7c92e858f71ae38f6597416c09, pinned via the package.json
// "overrides" tarball) replaces `.` with `[\s\S]` in both the regex generator
// and the fastpaths branch of lib/parse.js.
//
// These assertions run against the picomatch actually installed for this repo,
// so a dependency update that drops the override fails here instead of
// silently reintroducing the bypass. Coverage is pattern-driven: patterns
// matching picomatch's fastpaths whitelist (`**`, `**/*`, `**/**`) exercise the
// optimized path, while others (e.g. `**/bar`, deny patterns with literal text)
// fall back to the regex generator. The option sets pin both internal code
// paths explicitly: `fastpaths: true` forces the optimized branch and
// `fastpaths: false` forces the regex-generator branch for every case, so a
// regression in either path is caught. `nocase` adds case-insensitive matching
// but does not control which internal code path runs.

import { describe, expect, it } from 'vitest'
import picomatch from 'picomatch'

// [pattern, path] pairs where a globstar must match across line terminators:
// LF, CR, CRLF, U+2028 (LINE SEPARATOR) and U+2029 (PARAGRAPH SEPARATOR).
const NEWLINE_CASES: Array<[string, string]> = [
  ['**', 'hello\nworld'],
  ['**/*', 'foo/hello\nworld'],
  ['**/bar', 'foo\nbar/bar'],
  ['**/**', 'foo\nbar/baz\nqux'],
  ['**', 'hello\rworld'],
  ['**/*', 'foo/hello\r\nworld'],
  ['**/bar', 'foo\rbar/bar'],
  ['**', 'hello\u2028world'],
  ['**/*', 'foo/hello\u2028world'],
  ['**/bar', 'foo\u2028bar/bar'],
  ['**/**', 'foo\u2029bar/baz\u2028qux'],
  ['**', 'hello\r\nworld'],
  ['**/*', 'foo/hello\r\nworld'],
  ['**', 'hello\u2029world'],
  ['**/*', 'foo/hello\u2029world'],
  ['**/bar', 'foo\u2029bar/bar'],
]

const OPTION_SETS = [
  { label: 'default options', options: {} },
  { label: 'fastpaths enabled', options: { fastpaths: true } },
  { label: 'fastpaths disabled', options: { fastpaths: false } },
  { label: 'nocase (case-insensitive)', options: { nocase: true } },
] as const

describe('picomatch globstar matches line terminators (CVE-2026-138148)', () => {
  for (const { label, options } of OPTION_SETS) {
    describe(label, () => {
      it.each(NEWLINE_CASES)('matches %j against %j', (pattern, path) => {
        expect(picomatch.isMatch(path, pattern, options)).toBe(true)
      })

      it('applies a ** deny pattern to newline-containing names', () => {
        const denied = picomatch('**/secret\nfile.txt', options)
        expect(denied('dir/secret\nfile.txt')).toBe(true)
        expect(denied('dir/other.txt')).toBe(false)
      })

      it('applies a ** deny pattern to names containing U+2028/U+2029', () => {
        const deniedLineSep = picomatch('**/secret\u2028file.txt', options)
        expect(deniedLineSep('dir/secret\u2028file.txt')).toBe(true)
        expect(deniedLineSep('dir/other.txt')).toBe(false)
        const deniedParaSep = picomatch('**/secret\u2029file.txt', options)
        expect(deniedParaSep('dir/secret\u2029file.txt')).toBe(true)
        expect(deniedParaSep('dir/other.txt')).toBe(false)
      })
    })
  }

  it('keeps ordinary globbing behaviour unchanged', () => {
    for (const options of [{}, { fastpaths: true }, { fastpaths: false }] as const) {
      expect(picomatch.isMatch('a/b/c.md', '**/*.md', options)).toBe(true)
      expect(picomatch.isMatch('abc', '*', options)).toBe(true)
      expect(picomatch.isMatch('a/b/c/d', 'a/**/d', options)).toBe(true)
      // A single star still must not cross a path separator.
      expect(picomatch.isMatch('a/b/c', 'a/*', options)).toBe(false)
      expect(picomatch.isMatch('a/b/c', 'a/*/c', options)).toBe(true)
    }
    expect(picomatch.isMatch('A/B', 'a/*', { nocase: true })).toBe(true)
  })
})