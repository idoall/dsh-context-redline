/**
 * Bundle entry for `scripts/replay-guard.mjs`.
 *
 * A plain Node ESM script cannot load the shipped TypeScript modules directly
 * (extensionless imports, non-erasable syntax), so the gate bundles THIS
 * re-export file with the repository's own bundler (`tsdown`) and runs the
 * result. No implementation is duplicated here: everything below is a shipped
 * function.
 */

export {
  INITIAL_PAYLOAD_BUDGET, INVARIANT_TITLES, LATEST_REPLY_MARKER, SUMMARY_CHAR_BUDGET,
  latestReplyText, replayPipeline, verifyOutputs, verifyReplay,
} from './replay'
export { makeFixture } from './fixture'
export type { ReplayCheck, ReplayFailure, ReplayOutputs, ReplayVerdict, VerifyReplayOptions } from './replay'
export type { OmitTarget, ReplayFixture } from './fixture'
