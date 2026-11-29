# Maintenance guide

## Product contract

`dsh-context-redline` is a DeepSeek Harness plugin that:

1. reads the selected session's current context through public Session Query services;
2. stores edits and delete marks only in the plugin data directory;
3. opens a zero-history ordinary root session in the same workspace with the exact confirmed text and per-session model configuration, or creates an independent anchored conversation (first task + frozen goal/acceptance/discipline runtime snapshot) with no migration and no return;
4. returns the task-bound result verbatim to the source session;
5. optionally audits one anchored conversation with an opt-in Goal Guard: a frozen goal card (goal/acceptance/discipline/task list hash) plus an independent evaluator call, presented as a status card. The 0.9.0 guard remains OBSERVE-ONLY — it records verdicts and correction suggestions and never blocks a tool, steers a session, or ends a turn;
6. optionally supervises an anchored conversation (0.10.0, separate opt-in, never a default): the confirmed card freezes into a run directory whose `tasks.json` is the only source of truth, the plugin runs the task's deterministic probes itself, an independent evaluator judges the task, and a passing task is committed with exactly its declared paths and tagged `guard/<run-id>/<task>`. Strict mode is an explicit per-run choice and is off unless the human ticks it.

The source session log is append-only and is never rewritten or deleted. A deleted item means “do not migrate this item.”

## Hard constraints

- Modify only this repository unless the user explicitly authorizes another scope.
- Never restart production `dsh web`; the user performs every production restart.
- Do not commit, push, tag, publish, install, or change profile configuration without separate authorization.
- Do not write a real session except through the user's confirmation dialog.
- Do not run `scripts/clean-lib.mjs`; linked profiles require the built client bundle to remain present.
- Preserve `LICENSE-Apache-2.0`, `NOTICE`, and `UPSTREAM.md`.
- Read session content through `sessionQuery`; deprecated synchronous Session reads are forbidden for new code.
- Editor prefill must use full durable text, never the shortened list preview.
- Raw `agent.followup` does not deduplicate request IDs. Fixed IDs, durable ledgers, exact byte comparison, cold-read verification, and plugin locks are required.
- Recovery has three outcomes: exists / absent / unknown. Retry only on definite absence.
- System prompts and tool definitions are owned by the selected preset. Migrated prose must never pretend to modify those platform layers. The opt-in carrier runtime rule, the anchored conversation snapshot and the goal-guard status context are separate, user-reviewed runtime contexts (`systemPrompt.context`) for the carrier/anchored session only — never a preset section or tool definition.
- The goal guard is per-session, opt-in and observe-only in 0.9.0: no tool guard, no steering, no turn stopping. The blocking path (tool denial, turn-stopping audit, attempt/steer caps, final audit) lives only in the supervisor (0.10.0) and only when the human ticks strict mode; it is never on by default and never applies to a plain anchored conversation.
- A supervised run owns its own workspace writes: it commits and tags in the run's repository, and it may only commit paths the current task declared. Do not let a supervisor write outside that scope, and do not widen a scope without the human's approval.
- A run's ledger (`tasks.json`) is the only source of truth; `state.jsonl` stays append-only and `TASKS.md` is a rendering. Never treat the rendered page as authority.
- Probes are the plugin's own process executions, not model tool calls. A probe must stay deterministic and its command must come from the human-confirmed card.
- The evaluator receives only the frozen goal card, the current task and a bounded candidate excerpt; it never receives the full session history, and an evaluator failure is `insufficient`, never `pass`.

## Current media policy

- Mixed text/image messages migrate their text and report the number of omitted image blocks.
- Pure-image messages do not create fabricated empty migration paragraphs.
- Image identities remain part of the source fingerprint.
- File, file-ref, and generic attachment blocks are rejected until durable attachment migration is implemented.

## Development discipline

- Use TDD for behavior changes: failing assertion → minimal implementation → green → adversarial/negative case → full gates.
- Keep host and client error details observable; do not collapse actionable failures into generic copy.
- When implementation and documentation disagree, the repository behavior and the user's latest instruction win; update both English and Chinese README files together.
- Stop automation while waiting for user visual/manual acceptance. Do not create continuation goals merely to poll for a user action.

## Developer anti-drift protocol

This section adds a working protocol on top of the hard constraints above. It removes nothing and weakens nothing already written here: when the two disagree, the older, stricter line wins until the human resolves it.

1. **Requirement table first (需求判定表).** Before code, turn the requirement into an observable expectation table: one row per requirement with its input/state and its expected outcome. The table is the oracle; a test may not derive its expected value from the implementation it is meant to catch.
2. **Name the behavior cell (行为格).** State which exact row/cell the change implements and how it is observed. If no row covers it, add the row first; never widen the implementation because the table is silent.
3. **One single source of truth (SSOT 单一真相源).** Every number, string, path, or rule the task depends on has exactly one authoritative location. A value in two places is one fact plus a copy: derive it or delete it. Documentation obeys the same rule — the character-budget numbers live in `docs/23` §2.2-4 and `docs/24`, and both must read the same.
4. **Positive and negative cases plus mutation evidence (正反例 + 变异证据).** Every new rule needs a passing case, a failing case that would catch the mistake, and evidence that a deliberate mutation of the implementation turns that assertion red. An assertion that survives the mutation is decoration, not a guard.
5. **Dual-perspective review (双视角审查).** Review the finished change twice: from the requirement (does the delivered behavior match the user's words?) and from the implementation (what does the code do that the requirement never asked for?). Attach the probe that proves the second pass.
6. **Split threshold for orchestration files.** A business-orchestration file above 1500 lines is registered as a split candidate in `docs/18-problem-register.md` and scheduled as its own batch. Registration only: do not split business code in the batch that discovers the threshold, and never mix a split with a behavior change.

Read-only inspection has no call budget: `grep`, symbol search, and `node scripts/symbol-index.mjs <file>` may be run as often as needed to locate the real definitions. The symbol index is a TypeScript compiler AST reader, not a regex scan: it reports the exact start/end line of top-level exports, shared state, functions, classes, methods, and nested handlers, prints a human-readable table by default and the same data as one JSON document with `--json`, and exits `0` on success, `1` when the file is missing or unreadable, `2` on a usage error. It never writes to the file it reads.

## Required verification

```bash
pnpm install
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/oxlint
./node_modules/.bin/tsdown
./node_modules/.bin/vitest run --project edit --project channel --project client-logic --project client-ui
./node_modules/.bin/vitest run
node scripts/check-docs.mjs
node scripts/check-workflows.mjs
node scripts/namespace-contract.mjs
node scripts/css-closure.mjs
node scripts/i18n-orphans.mjs
node scripts/check-package.mjs
node demo/check-static.mjs
node demo/check-runtime.mjs
node scripts/check-release-ready.mjs
node scripts/release-check.mjs
pnpm pack --dry-run
```

For optional composition verification:

```bash
dsh --profile web --dump-config
```

## Context Diagnostics V1 implementation handoff

- Implemented (V1): the deterministic, side-effect-free context diagnostic, evidence location, per-item local trim/keep/dismiss/undo, wiring into the existing manifest/confirmation path, the UI card, and the bilingual docs. The frozen scope and non-goals live in [the diagnostics contract](docs/19-context-diagnostics-v1.md); the C00–C20 checklist and its TDD evidence log live in [the execution handoff](docs/20-context-diagnostics-execution.md).
- Boundaries that must not drift: diagnostics reads are side-effect free and only an explicit human choice persists a plugin-local decision; an unaccepted suggestion never changes delivery; a repeated row is not proof of deletability; `unknown` is never 0; the final confirmed text remains the only delivery authority; `dismiss` only hides a finding. No source-surface writes, model tools, LLM/embedding calls, automatic trimming, seed, rollover, or profile changes are involved.
- A one-time development authorization does not authorize production restarts, real-session confirmation, installation, or release. Local automation is finished; production visual/manual acceptance is still outstanding and must not be reported as passing.
- Preserve pre-existing uncommitted changes, including the carrier-seed spike. Do not revive removed historical docs or use stale comments as current product contracts.

## Current documentation

- `README.md` / `README.zh.md`: product overview, install, usage, limitations.
- `docs/12-user-guide.md`: user workflow and troubleshooting.
- `docs/13-context-migration.md`: source identity, migration, image omission, and final-byte rules.
- `docs/14-system-prompt-and-injection.md`: platform-owned prompt/tool boundaries.
- `docs/15-carrier-lifecycle.md`: durable operation, creation, recovery, result attribution, and return lifecycle.
- `docs/16-goal-guard.md`: the observe-only goal guard — scope, frozen goal card, task ledger, evaluator contract, storage, limits, and the boundaries that keep 0.9.0 observational.
- `docs/17-goal-supervisor-design.md`: the opt-in supervised run (0.10.0) — frozen card, run ledger, probes, evaluator, per-task commit and checkpoint tags, strict mode, scope change requests, rollback, milestones, mirror, the platform constraints, and the known deviations with their reasons.
- `docs/18-problem-register.md`: cross-version defect register (symptom, root cause, fix commit, regression guard). It is reference material, not a current product contract.
- `docs/19-context-diagnostics-v1.md`: the context-diagnostics V1 contract — scope, non-goals, deterministic signals, decision semantics, storage, and the UI/limits boundaries.
- `docs/20-context-diagnostics-execution.md`: the C00–C20 execution checklist and its TDD evidence log for that contract.
- `UPSTREAM.md`: provenance and Apache-2.0 modification record.
