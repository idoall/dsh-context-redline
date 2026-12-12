/** Types for `scripts/version-ssot.mjs`: the version single-source-of-truth core. */

export interface DshSupport {
  /** `SUPPORTED_DSH_RANGE` — the only range literal in the repository. */
  readonly range: string
  /** The range's lower bound (`BASELINE_DSH_VERSION`). */
  readonly baseline: string
  /** `DSH_PEER_PACKAGES`: the peers whose range must equal {@link DshSupport.range}. */
  readonly peerPackages: readonly string[]
  /** Raw `src/shared/version.ts` text, for the duplicate-literal guard. */
  readonly source: string
}

export interface VersionSsotProblem {
  /** Repository-relative path, e.g. `package.json` or `README.md`. */
  readonly file: string
  /** 1-based line the reader should open. */
  readonly line: number
  readonly message: string
}

export declare const ROOT: string
export declare const SSOT_MODULE: string
export declare const BASELINE_FIXTURE: string
export declare const MARKED_DOCS: readonly string[]
export declare const RANGE_START: string
export declare const RANGE_END: string
export declare const BASELINE_START: string
export declare const BASELINE_END: string

export declare function loadSupport(root?: string): Promise<DshSupport>
export declare function checkFixtureAlignment(root?: string, support?: DshSupport): Promise<VersionSsotProblem[]>
export declare function checkVersionSsot(root?: string): Promise<VersionSsotProblem[]>
export declare function syncVersionSsot(root?: string): Promise<string[]>