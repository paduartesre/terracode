// picomatch ships no TypeScript types. Only the surface used by the
// CVE-2026-138148 regression guard is declared here; keep it minimal.
declare module 'picomatch' {
  interface PicomatchOptions {
    dot?: boolean
    nocase?: boolean
    [key: string]: unknown
  }

  interface PicomatchMatcher {
    (input: string, returnObject?: false): boolean
    (input: string, returnObject: true): Record<string, unknown>
  }

  interface PicomatchStatic {
    (input: string | readonly string[], options?: PicomatchOptions): PicomatchMatcher
    /** One-shot match test without building a matcher. */
    isMatch(input: string, pattern?: string | readonly string[], options?: PicomatchOptions): boolean
  }

  const picomatch: PicomatchStatic
  export default picomatch
}