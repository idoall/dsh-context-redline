# Maintenance guide

## Product contract

`dsh-context-redline` is a DeepSeek Harness plugin that:

1. reads the selected session's current context through public Session Query services;
2. stores edits and delete marks only in the plugin data directory;
3. opens a zero-history ordinary root session in the same workspace with the exact confirmed text and per-session model configuration, or creates an independent anchored conversation (first task + frozen goal/acceptance/discipline runtime snapshot) with no migration and no return;
4. returns the task-bound result verbatim to the source session;
5. freezes an opt-in goal card (goal/acceptance/discipline/task list hash) into an anchored conversation and shows it on a status card. The L1 guard is the frozen card in a prompt section plus one tool rule (no self-rewriting the goal): there is no independent evaluator, no per-step state block, no steering and no turn stopping;
6. optionally supervises an anchored conversation (separate opt-in, never a default): the confirmed card freezes into a run directory whose `tasks.json` is the only source of truth, the plugin runs the task's probes itself and decides task acceptance deterministically (in-scope changes, non-empty evidence files, probe exit codes, smoke command, unchanged frozen-card hash, and at least one real change outside `evidence/` — a `kind:docs` task whose every change is a `.md` file or lives under `evidence/`), and a passing task is committed with exactly its declared paths and tagged `guard/<run-id>/<task>`. A strong model judges at milestone and final acceptance only, from the user's point of view, with unbounded read-only tools. Strict mode is decided by the host from the card's shape — a carry-in declaration, two or more tasks or an isolated worktree enforce it, a single plain task does not — never by a switch the human sets; the card only displays that verdict read-only.

The source session log is append-only and is never rewritten or deleted. A deleted item means “do not migrate this item.”

## Hard constraints

- Modify only this repository unless the user explicitly authorizes another scope.
- Never restart production `dsh web`; the user performs every production restart.
- Do not commit, push, tag, publish, install, or change profile configuration without separate authorization.
- Do not write a real session except through the user's confirmation dialog.
- A linked profile loads the built client bundle from disk, so a bundle that is present must stay present. No script in this repository may delete it; the old `scripts/clean-lib.mjs` guard was removed together with the script, so do not cite it as a runnable check.
- Preserve `LICENSE-Apache-2.0`, `NOTICE`, and `UPSTREAM.md`.
- Read session content through `sessionQuery`; deprecated synchronous Session reads are forbidden for new code.
- Editor prefill must use full durable text, never the shortened list preview.
- Raw `agent.followup` does not deduplicate request IDs. Fixed IDs, durable ledgers, exact byte comparison, cold-read verification, and plugin locks are required.
- Recovery has three outcomes: exists / absent / unknown. Retry only on definite absence.
- System prompts and tool definitions are owned by the selected preset. Migrated prose must never pretend to modify those platform layers. The opt-in carrier runtime rule, the anchored conversation snapshot and the goal-guard status context are separate, user-reviewed runtime contexts (`systemPrompt.context`) for the carrier/anchored session only — never a preset section or tool definition.
- The L1 guard is per-session, opt-in, and limited to a frozen card plus the goal-edit denial; it never steers a session or ends a turn. The blocking path (scope denial, probe/acceptance rejection, stall fuse, restart = paused) lives only in the supervisor and only for that run; it never applies to a plain anchored or L0 conversation.
- A supervised run owns its own workspace writes: it commits and tags in the run's repository, and it may only commit paths the current task declared. Do not let a supervisor write outside that scope, and do not widen a scope without the human's approval.
- A run's ledger (`tasks.json`) is the only source of truth; `state.jsonl` stays append-only and `TASKS.md` is a rendering. Never treat the rendered page as authority.
- Probes are the plugin's own process executions, not model tool calls. A probe must stay deterministic and its command must come from the human-confirmed card.
- The milestone/final acceptance judge receives only the frozen goal card, the batch material and its own read-only tool results; it never receives the full session history, a missing model or an unparseable reply is `insufficient`, never `pass`.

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
- Before quoting a past incident in this repository as evidence, re-read the matching section of [docs/26](docs/26-action-card-first.md) (e.g. §十五) and its root cause, and quote the failure mode it actually records — the 2026-12-10 discussion mis-attributed the same root cause twice from memory.
- User-facing replies open with one plain-language conclusion and only then the mechanism; explain each term the first time it appears; end a long answer with a one-column `只看这一列` table that says what to look at.

## Developer anti-drift protocol

This section adds a working protocol on top of the hard constraints above. It removes nothing and weakens nothing already written here: when the two disagree, the older, stricter line wins until the human resolves it.

1. **Requirement table first (需求判定表).** Before code, turn the requirement into an observable expectation table: one row per requirement with its input/state and its expected outcome. The table is the oracle; a test may not derive its expected value from the implementation it is meant to catch.
2. **Name the behavior cell (行为格).** State which exact row/cell the change implements and how it is observed. If no row covers it, add the row first; never widen the implementation because the table is silent.
3. **One single source of truth (SSOT 单一真相源).** Every number, string, path, or rule the task depends on has exactly one authoritative location. A value in two places is one fact plus a copy: derive it or delete it. Documentation under `docs/` is reference material, never a runtime constraint; when a doc disagrees with code or the run's frozen goal card, code and the frozen goal card win.
4. **Positive and negative cases plus mutation evidence (正反例 + 变异证据).** Every new rule needs a passing case, a failing case that would catch the mistake, and evidence that a deliberate mutation of the implementation turns that assertion red. An assertion that survives the mutation is decoration, not a guard.
5. **Dual-perspective review (双视角审查).** Review the finished change twice: from the requirement (does the delivered behavior match the user's words?) and from the implementation (what does the code do that the requirement never asked for?). Attach the probe that proves the second pass.
6. **Every 现状 cell cites a location (现状必须可指认).** In the requirement table, each row's current-state cell carries a `file:line` or is marked 未核实 (unverified) — never an assertion from memory.
7. **Deleting an unreachable branch: name where its state lands (删分支先问落点).** Before deleting a branch as unreachable, answer "after the delete, which branch does this state fall into?"; if the answer is a fail-open branch (e.g. degrading to a guard-less session), keep the branch and comment `不可达但 fail-closed` — the removed `childCard` branch is the counter-example, not the pattern.

Read-only inspection has no call budget: `grep`, `read` and symbol search may be run as often as needed to locate the real definitions. `node scripts/symbol-index.mjs <file>` is covered by the same rule, **but only where a classic TypeScript JS API is available**: this repository's root dependency is `typescript@7` (the native rewrite — no `createSourceFile`), so the script reaches into `node_modules/.pnpm/typescript@*` for a `typescript<7`, and that store exists only after dependencies are installed. In a bare checkout (no `node_modules`) it is therefore unavailable: it prints one line saying so — install dependencies, or use `grep` + `read` — and exits `1`. Where it does run it is a compiler AST reader, not a regex scan: it reports the exact start/end line of top-level exports, shared state, functions, classes, methods, and nested handlers, prints a human-readable table by default and the same data as one JSON document with `--json`, and exits `0` on success, `1` when the file is missing or unreadable, when it does not parse, or when no classic parser is available, `2` on a usage error. It never writes to the file it reads.

## Code navigation (dsh-code-index first, then rg, then grep)

Symbol, reference and impact-surface questions go through `dsh-code-index` when the profile has it (`code_search`,
`code_refs`, `code_symbols`, `code_change_context`, `code_context`, `code_map`). **An installed but empty index is not a
reason to skip it: build it once first** (`code_index` with `action: "build"`), then query.

Three levels, each only degrading, never blocking:

1. `dsh-code-index` (build the index when it is empty);
2. `rg` for text and import specifiers;
3. `grep` / `read`, plus `node scripts/symbol-index.mjs <file>` where a classic TypeScript API is present (see the
   paragraph above; a bare checkout does not have one).

- Prefer a semantic query over reading a whole file: search the symbol, read only the body that matters.
- **Shared-symbol fan-out acceptance:** before changing any symbol that `src/shared/**` exports, report its cross-half
  reference fan-out (code-index references first, otherwise `rg` + `read`). A text rename in this repository always
  misses a half.
- The index only sees TypeScript: locale keys, CSS/Tailwind, `.mjs` scripts, docs and string matches still belong to
  `rg` / `grep`.
- When all three levels are unavailable, say "impact surface not computed" out loud. Never pretend it was: a silently
  missing impact surface is a false green.
- Serena is retired (2026-12-11). Do not reintroduce it as a dependency or as a preferred path.

## Required verification

`pnpm verify` is the one-command entry point: it runs `typecheck`, `lint`, `check-docs`, `namespace-contract`, `css-closure`, `i18n-orphans`, `build` and the four-project test run. That covers 8 required gates and is the fastest first pass, so run it first and then the rest — it does not cover the other commands listed below, so a green `pnpm verify` is not a green gate.

Both test runs are required and neither substitutes for the other: `pnpm test` (and the same four projects inside `pnpm verify`) runs `edit`, `channel`, `client-logic` and `client-ui` only; the plain `vitest run` is what also executes the `host`, `spike` and `client` projects.

```bash
pnpm install
pnpm verify
./node_modules/.bin/vitest run
node scripts/check-workflows.mjs
node scripts/check-package.mjs
node demo/check-static.mjs
node demo/check-runtime.mjs
node scripts/check-release-ready.mjs
node scripts/release-check.mjs
pnpm pack --dry-run
# carryIn 预检八方向（真实 git 仓；先 `pnpm run build`，脚本跑的是 `lib/` 产物）
bash scripts/verify-carryin.sh
```

For optional composition verification:

```bash
dsh --profile web --dump-config
```

- To prove a built artifact carries a change, probe a **runtime string** (an error message, an i18n key); **never** a TypeScript type name — types are erased at compile time.
- While a change is in flight, the fast path is the affected project only: `./node_modules/.bin/vitest run --project channel` (or one spec file); the full gate list belongs to closing, not to every edit.

**Build freshness before a restart:** run `pnpm run check:lib-stale` before restarting `dsh web` (one entry, defined in `package.json`; it compares `lib/` against the inputs tsdown actually reads — `.ts`, `.tsx`, the imported `.css` stylesheets, `?raw` assets such as the root `icon.svg`, and `tsdown.config.ts` itself — and reports an incomplete build when any published entry (`lib/index.js`, `lib/client.js`, `lib/cli/guard-card-lint.js`) is missing); stale or incomplete → `pnpm run build` first, and the restart itself stays with the user.

## 截图与演示稿

- `file://` is blocked in Playwright MCP: start a throwaway static server in this worktree (`python3 -m http.server <port>`) and load the page over `http://localhost:<port>`.
- Screenshots land in `.playwright-mcp/` (that directory is the allowed root); copy one into `evidence/` only when a human must look at it.
- PNG never enters git (git-commit reads it as a suspicious binary) — commit the HTML source that produced the screenshot.

## Context Diagnostics V1 implementation handoff

- Implemented (V1): the deterministic, side-effect-free context diagnostic, evidence location, per-item local trim/keep/dismiss/undo, wiring into the existing manifest/confirmation path, the UI card, and the bilingual docs. The frozen scope and non-goals live in [the diagnostics contract](docs/19-context-diagnostics-v1.md); the historical C00–C20 checklist is archived in [docs/archive/20-context-diagnostics-execution.md](docs/archive/20-context-diagnostics-execution.md).
- Boundaries that must not drift: diagnostics reads are side-effect free and only an explicit human choice persists a plugin-local decision; an unaccepted suggestion never changes delivery; a repeated row is not proof of deletability; `unknown` is never 0; the final confirmed text remains the only delivery authority; `dismiss` only hides a finding. No source-surface writes, model tools, LLM/embedding calls, automatic trimming, seed, rollover, or profile changes are involved.
- A one-time development authorization does not authorize production restarts, real-session confirmation, installation, or release. Local automation is finished; production visual/manual acceptance is still outstanding and must not be reported as passing.
- Preserve pre-existing uncommitted changes you did not write. Do not revive removed historical docs or use stale comments as current product contracts.

## Current documentation

> Reference material only — never runtime execution constraints. During a supervised run, the frozen goal card and `tasks.json` are the sole authority.

- `README.md` / `README.zh.md`: product overview, install, usage, limitations.
- `docs/12-user-guide.md`: user workflow and troubleshooting.
- `docs/13-context-migration.md`: source identity, migration, image omission, and final-byte rules.
- `docs/14-system-prompt-and-injection.md`: platform-owned prompt/tool boundaries.
- `docs/15-carrier-lifecycle.md`: durable operation, creation, recovery, result attribution, and return lifecycle.
- `docs/16-goal-guard.md`: anchored conversations and the L1 guard (frozen card section + goal-edit denial only; no evaluator, no per-step state block).
- `docs/17-goal-supervisor-design.md`: current supervised-run reference (frozen card, navigation message, deterministic task acceptance, milestone/final acceptance, stall fuse, restart = paused). The v3.1 history lives in `docs/archive/17-goal-supervisor-design-history.md`.
- `docs/19-context-diagnostics-v1.md`: the context-diagnostics V1 contract.
- `docs/25-file-layout-and-anti-drift-spec.md`: three-domain file layout reference (Domain A / Domain B / Domain C).
- `docs/26-action-card-first.md`: the live backlog and decision record — Action Card first, panel cleanup deferred.
- `docs/27-rule-enforcement-table.md`: which rule is enforced by which gate, which rules are only prose, and the size budget for the runtime skill text.
- `docs/28-feature-point-card.md`: scope a supervised task by product feature points and their computed impact surface (coverage + out-of-scope gates), not by directory globs.
- `docs/releases/`: per-version release notes (`v0.1.0`–`v0.10.0`), historical.
- `docs/archive/README.md`: index of archived historical specs, execution logs, and the defect register (never runtime constraints).
- `docs/archive/anti-drift-gates.md`: archived notes on the anti-drift gates.
- `UPSTREAM.md`: provenance and Apache-2.0 modification record.
