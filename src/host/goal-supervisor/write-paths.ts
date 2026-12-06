/**
 * File paths one write-shaped tool call declares.
 *
 * Two callers share this rule (SSOT): the supervisor's tool guard needs the
 * paths to enforce ledger/scope rules, and the Side-Eval activity window needs
 * them for its edit histogram.
 *
 * `apply_patch` carries its file names inside the patch body, so a plain
 * `file_path` lookup would silently drop multi-file edits. Both the `*** Add /
 * Update / Delete File:` headers and a `*** Move to:` target count; the result
 * is de-duplicated because one call touches a file once, however many hunks it
 * contains.
 */

const DIRECT_KEYS: readonly string[] = ['file_path', 'filePath', 'path', 'target_file']
const PATCH_FILE_LINE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/
const PATCH_MOVE_LINE = /^\*\*\* Move to: (.+)$/

/** Every non-empty path a write-shaped call declares, de-duplicated. */
export function declaredWritePaths(name: string, args: Record<string, unknown>): readonly string[] {
  const out: string[] = []
  for (const key of DIRECT_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
  }
  if (name === 'apply_patch' || name === 'patch') {
    const body = args.input ?? args.patch ?? args.diff
    if (typeof body === 'string') {
      for (const line of body.split(/\r?\n/)) {
        const match = PATCH_FILE_LINE.exec(line.trim()) ?? PATCH_MOVE_LINE.exec(line.trim())
        const path = match?.[1]?.trim()
        if (path !== undefined && path !== '') out.push(path)
      }
    }
  }
  return [...new Set(out)]
}
