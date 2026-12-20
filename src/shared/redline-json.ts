/**
 * The one tolerant JSON-object reader shared by the preflight probe and the
 * judge.
 *
 * Models that wrap their answer in prose (and sometimes repeat it) are usable:
 * the first balanced `{…}` object that parses is the answer. The old "first `{`
 * to last `}`" slice joined prose and multiple objects into one invalid body,
 * so a working route was reported as "no parseable JSON".
 *
 * String-aware: braces and quotes inside JSON strings do not move the depth.
 */
/**
 * Scan every balanced `{…}` object in `text` and return the LAST parsed plain
 * object that satisfies `predicate`, or `null`.
 *
 * Models often cite a tool argument (`{"path":"src/a.ts"}`) or an example shape
 * in prose before emitting the real verdict JSON. Taking the last matching
 * object skips leading snippets while still succeeding when the verdict itself
 * is repeated verbatim.
 */
export function findJsonObject(
  text: string,
  predicate: (value: Record<string, unknown>) => boolean,
): Record<string, unknown> | null {
  let matched: Record<string, unknown> | null = null
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = balancedObjectEnd(text, start)
    if (end < 0) continue
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        if (predicate(obj)) matched = obj
      }
    } catch {
      // A stray `{` in prose, or an object split across two JSON values: try
      // the next opening brace instead of giving up on the whole reply.
    }
  }
  return matched
}

export function firstJsonObject(text: string): Record<string, unknown> | null {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = balancedObjectEnd(text, start)
    if (end < 0) continue
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // A stray `{` in prose, or an object split across two JSON values: try
      // the next opening brace instead of giving up on the whole reply.
    }
  }
  return null
}

/** Index of the `}` that closes the object opened at `start`, or -1. */
function balancedObjectEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === '{') {
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}
