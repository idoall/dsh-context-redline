<h1 align="center">Context Redline</h1>

<p align="center">Run supervised L2 sessions from a confirmed handoff Action Card, steer them from the composer SupervisorDock, and keep the decoupled context diagnostics module ready for a future entry.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-context-redline"><img src="https://img.shields.io/npm/v/dsh-context-redline?label=npm&color=CB3837" alt="npm version"></a>
  <a href="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml"><img src="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT%20AND%20Apache--2.0-0F172A" alt="License"></a>
</p>

<p align="center">English | <a href="https://github.com/idoall/dsh-context-redline/blob/main/README.zh.md">中文</a></p>

<p align="center">
  <a href="#maintenance-status">Maintenance status</a> ·
  <a href="#features">Features</a> ·
  <a href="#current-status-2026-12-18">Current status</a> ·
  <a href="#install">Install</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#boundaries">Boundaries</a> ·
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/CHANGELOG.md">Changelog</a>
</p>

> **⏸ This plugin is paused (2026-12-20).** `dsh-context-redline` no longer receives feature updates or fixes. Development has moved to **[Oath · 守约 (`dsh-oath`)](https://github.com/idoall/dsh-oath)**; see [Maintenance status](#maintenance-status) for the reason, a comparison of the two plugins and how to switch.

> A DeepSeek Harness community plugin. It does not modify DSH source or rewrite the source session log.
>
> **Version `0.10.1` — supports DSH <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end -->.** Built and regression-tested against <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->; the `0.3.0` prerelease line is supported since `0.10.1`. Node.js `^24.22.3 || >=26.13.1` is required.

## Maintenance status

**Paused — moved to [Oath · 守约](https://github.com/idoall/dsh-oath).** Since 2026-12-20 this repository receives no updates, including features, fixes and compatibility maintenance. The plugin continues under a new name, **Oath · 守约**, in the new repository [idoall/dsh-oath](https://github.com/idoall/dsh-oath), published on npm as [`dsh-oath`](https://www.npmjs.com/package/dsh-oath).

### Why the move

The plugin started out as Context Redline: review, edit, delete and migrate the context a session receives. Its main path later became L2 supervised long-running work: an Action Card freezes the goal, acceptance criteria and write scope, the plugin runs the probes and six deterministic acceptance checks itself, and SupervisorDock lets you pause, resume or switch models above the composer. The old Context panel was retired on 2026-12-18. "Context Redline" no longer describes what the plugin does, so the same plugin was renamed **Oath · 守约** and given a new repository and npm package. Future updates happen only there.

### The two plugins compared

`dsh-oath` is the same plugin under a new name and in a new repository — not a separate fork and not a competing alternative. It keeps every capability of this repository's final release (`0.10.1`) and continues from there; its current npm version is `0.10.2`.

| | Context Redline (`dsh-context-redline`) | Oath · 守约 (`dsh-oath`) |
| --- | --- | --- |
| Status | Paused; final release `0.10.1` | Actively maintained; npm version `0.10.2` |
| Relationship | Old name and repository | New name and repository for the same plugin |
| Capabilities | Action Card handoff, SupervisorDock, deterministic L2 acceptance, local worktree merge, decoupled context diagnostics module | All of the above, and continues to receive updates |
| Runtime skills | `context-redline-handoff`, `context-redline-execution` | `oath-handoff`, `oath-execution` |
| Action Card action | `dsh-context-redline:supervised-handoff` | `dsh-oath:supervised-handoff` |
| Data directory | `$DSH_HOME/dsh-context-redline/` | `$DSH_HOME/dsh-oath/` (legacy data can stay reachable through a symlink) |
| Continuing in a fresh session | Formerly called "breathe" | Called "session relay" |
| npm package | `dsh-context-redline` (final release `0.10.1`; no longer updated) | [`dsh-oath`](https://www.npmjs.com/package/dsh-oath) (current version `0.10.2`) |

`0.10.1` is the final release of `dsh-context-redline` and includes this maintenance notice.

### Switching to Oath

```sh
dsh plugin --profile web remove dsh-context-redline
dsh plugin --profile web add dsh-oath@0.10.2
```

Restart `dsh web` yourself after installing or upgrading. When you ask for a handoff card, use the `oath-handoff` skill; the Action Card action ID and runtime skill names are the `dsh-oath` ones in the table above. Oath keeps its data under `$DSH_HOME/dsh-oath/`; to reuse the old data, link the old directory as described in the [Oath 0.10.1 changelog](https://github.com/idoall/dsh-oath/blob/main/CHANGELOG.md) (this repository does not migrate it automatically).

The [Oath README](https://github.com/idoall/dsh-oath/blob/main/README.md) has the full feature list, screenshots and usage guide.

## Features

- **Handoff skill and Action Card.** The runtime skill `context-redline-handoff` turns a goal into a frozen L2 supervised-run package: first task, goal, acceptance criteria, discipline, a four-column task table (id, title, acceptance, required write scope), token-by-token probes without a shell, and a per-row decision table. When the host supports Action Cards, the same answer ends with a native `action-card` block (`action: dsh-context-redline:supervised-handoff`) rendered inline in the conversation: goal, task and probe counts, supervisor/evaluator, executor and visual evidence model rows with reasoning levels, advanced evaluator/executor fallback rows, and switches. **Pre-flight and create** runs read-only `guard.preflight` → `guard.prepare` → `anchor.start` and creates one zero-history L2 conversation; no text is copied, red pre-flight blocks launch, and the recorded `launched` state prevents a second conversation. A one-time scheduled launch ("Start now" or scheduled once) uses the same path. Without Action Cards the JSON is shown as plain text; there is no retired confirmation dialog to replace it.
- **SupervisorDock.** The single supervisor surface sits above the composer (`conversation.input.dock`, id `redline-supervisor`). It shows run state, block-reason rows, stop copy, `hostGoal`/pause notices, model/effort switches, action errors, completion summary, and the worktree merge/cleanup area. It supports resume/override with double-click confirmation, rollback, long-run **breathe** (a clean new commander session for the same `runId`, worktree and `tasks.json`), and executor/evaluator model switching. Write actions respect `mergeActionBus` concurrency and are disabled while a turn is open.
- **Task acceptance is deterministic.** Six checks decide a task, with no model in the loop: the changed set stays inside the task's declared `scope`; every acceptance item that names an evidence file has one that exists and is non-empty; every configured probe exited 0 — the plugin runs them itself, or carries over the last result on an unchanged workspace instead of re-running; the project smoke command (when the card declares one) passed; the frozen-card hash still matches; and the task really changed something outside `evidence/` — a task declared `kind:'docs'` may only change `.md` files or paths under `evidence/`. A failed check leaves the task `IN_PROGRESS`, writes what is missing to the ledger and appends one navigation message — `notes.md` is a free-form record, not a machine trigger.
- **Context diagnostics module (decoupled, retained).** The diagnostic card, hook and stylesheet remain in the repository and are fully decoupled from the retired panel and draft table. `diagnostic.read` may additionally return `overriddenKeys` and `turnOpen` (strictly validated; old hosts that omit them still work). The module is preserved with complete tests, but **this round adds no temporary diagnostic UI entry**; it waits for a future independent entry.
- **Host compatibility shell.** The host keeps the old draft/carrier/supervisor/Action Card/schedule/projection/diagnostic RPCs and `node.read` so an old browser bundle still works; the five panel-preference fields in `host/config.ts` remain for compatibility. No new old-panel UI is registered.

## Current status (2026-12-18)

The old Context panel is **officially retired**. The top `conversation.view` tab, right-sidebar `sidebar.right.pane.tab`, reply jump `conversation.chat.assistant-actions`, `/redline` slash command and `conversation.input.overlay` popup, the old modal confirmation box, and the five-setting panel settings card were deleted. The client entry now only registers bilingual dictionaries, `makeViewKit`, `SupervisorDock`, and the optional `actionCards` handoff body. The former status-card supervisor abilities moved to `SupervisorDock`. Diagnostics remain decoupled with **no temporary diagnostics entry**; the host compatibility shell remains. Gates guard against regression: `scripts/namespace-contract.mjs` requires all client slot ids to be `redline*` and none of the four retired slots to be registered; `scripts/css-closure.mjs` keeps its core closure checks with an empty old marker whitelist; `scripts/check-release-ready.mjs` recursively scans every `.ts/.tsx` under `src/client` for temporary probes; `scripts/i18n-orphans.mjs` requires zero orphan keys; `scripts/check-docs.mjs` checks current docs and bilingual READMEs. Details are in [docs/26](https://github.com/idoall/dsh-context-redline/blob/main/docs/26-action-card-first.md).

## Install

DSH <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end --> (minimum <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->) and Node.js `24.22.3+` (`26.13.1+` for the 26.x line) are required. Install or upgrade to the exact version:

```sh
dsh plugin --profile web add dsh-context-redline@0.10.1
```

Local development:

```sh
pnpm install
pnpm run build
dsh plugin --profile web add "link:$(pwd)"
```

`pnpm install` builds through the `prepare` hook, so the gitignored `lib/` exists after cloning. With a `link:` install pnpm does not run linked-package scripts, so rebuild with `pnpm run build` after source changes. After installing or updating host code, the user restarts `dsh web`. Uninstall:

```sh
dsh plugin --profile web remove dsh-context-redline
```

Uninstalling does not automatically delete local drafts and operation ledgers under `$DSH_HOME/dsh-context-redline/`.

## Usage

1. **Give the goal.** State the outcome, hard constraints and completion signal.
2. **Emit a card.** Say “use the context-redline-handoff skill”. It gathers read-only evidence, asks undecided questions with recommended answers, and returns the four-field template plus the task table, probes and decision table. When the host supports Action Cards the answer includes the inline handoff card.
3. **Review the card.** Pick executor/evaluator models, effort levels and fallbacks; enable visual evidence with a multimodal witness if needed. `danger-full-access` is ticked by default; the isolated-worktree switch is pre-ticked for git repositories and can be turned off. Strict mode is read-only and decided by the host from the card shape (carry-in, two or more tasks, or an isolated worktree enforce it).
4. **Pre-flight and create.** The card auto-preflights and offers **Pre-flight only** and **Pre-flight and create**; red items disable launch, yellow items warn, and a failed or unreadable pre-flight is fail-closed. The same action can be scheduled once for a future date/time.
5. **Run and watch.** The plugin runs probes and the six deterministic acceptance checks; the model judges only at milestones and final acceptance. Watch and intervene from the **SupervisorDock** above the composer.
6. **Finish.** When all tasks are `DONE` and the run is `completed`, SupervisorDock shows the completion summary and merge confirmation. Choose a target branch, preview, and confirm a local `--no-ff` merge (never `push` or tag). Rebuild `lib/` in the main checkout when prompted; the user restarts `dsh web`. An explicitly cleaned merged run uses SupervisorDock's gated cleanup action.
7. L2 is the product path. L0/L1 host capabilities remain for compatibility and historical ledgers; **there is no new UI entry for L0 migration or the old rules card** after the panel retirement.

See the [user guide](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md) for SupervisorDock operations, pre-flight, worktree/merge details, and diagnostics rules.

## SupervisorDock

SupervisorDock is the only supervisor surface; it sits above the composer, collapses to a bar while running, and auto-expands once on completion, block or exception. It renders host summary fields without duplicating judgments:

- **Block reasons:** `supervisorControls.tsx` renders the six categories (`infra-timeout`, `infra-quota`, `evidence-gap`, `drift-detected`, `scope-violation`, `human-gate`) with suggested actions and bound buttons; unknown categories show generic copy without guessing a button.
- **Stop and recovery:** stop copy comes verbatim from the host; resume/override and rollback require two clicks; review blocks offer rollback-and-reopen and an explicit override for the current round. Actions are disabled while a turn is open (`redline/turn-open`) and failures keep the host reason visible in the error area.
- **Models and breathe:** switch executor/evaluator models from the suggested rows; breathe opens a clean zero-history commander session for the same run (double-click confirmation, idempotent retry, rollback on failure).
- **hostGoal, completion and merge:** host goal pauses/stops are surfaced with a resume action; once completed, the completion summary lists wall-clock time and token totals for the main and recursive subagent sessions (unreadable sessions are marked, never counted as zero). The embedded `WorktreeMergeArea` handles preview, merge, conflict/dirty/token-expiry errors, cleanup gates, and the post-merge `lib/` rebuild reminder.
- **Concurrency:** every write action checks `mergeActionBus` and takes an owner token; late responses are dropped, and arming state is cleared on expand, collapse, poll and session switch.

## Context diagnostics

The read-only **Context Diagnostics V1** module is retained and decoupled from the retired panel, draft table and `readTurnState`. Its card and hook consume `diagnostic.read` (`report` + `decisions`, optionally `overriddenKeys` / `turnOpen`); unaccepted suggestions never change delivery, only explicit trim/keep/dismiss writes a plugin-local decision, and the final confirmed text remains the only delivery authority. `onLocate` is optional — when absent, locating reads full text by identity instead of failing; the trim confirmation box matches both `findingId` and `key` so findings sharing a source never cross-confirm. **This round has no temporary diagnostic entry registered**; the module and its tests remain ready for a future independent host entry. See the [diagnostics contract](https://github.com/idoall/dsh-context-redline/blob/main/docs/19-context-diagnostics-v1.md).

## Boundaries

- Never rewrites or deletes source history.
- System prompts and tool schemas come from the target preset; migrated prose never pretends to alter those layers.
- Supervised L2 runs keep the source session's preset. On DSH <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->, `ptc` sessions are supervised directly (nested `tools.*` calls are guarded; destructive git commands refused; turn-end git diff scope check rejects out-of-scope writes).
- Strict mode is decided by the host from the card shape, never by a switch the human sets; the card only displays the verdict.
- L1 is compatibility-only: it accepts old rule cards and guards only goal self-modification; it is not a new-run path.
- Diagnostics: read-side-effect free; no model or embedding calls; no automatic trimming; no health score or billing-savings promise; unknown is never zero.
- Merge is local-only (`--no-ff`, never `push`/`tag`/`checkout`/`reset`/`clean`/`branch -D`/`worktree remove`); explicit cleanup is user-triggered and gated; the plugin never deletes a profile or built `lib/`.
- Subagent guards block ledger writes and destructive git commands; shell redirection writes to the ledger remain a discipline/review boundary, not a shell sandbox.

## Images and attachments

- Mixed text/image messages migrate all text and report omitted images; pure-image messages do not create fabricated empty paragraphs.
- Image identities remain in the source fingerprint, so changes invalidate confirmation.
- Image binaries, files, file refs, and generic attachments are not migrated yet; unknown media refuses instead of disappearing silently.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run test
./node_modules/.bin/vitest run
pnpm run verify
node scripts/release-check.mjs
pnpm pack --dry-run
```

The plugin owns `lib/` built by tsdown; do not delete built artifacts from scripts. See [AGENTS.md](https://github.com/idoall/dsh-context-redline/blob/main/AGENTS.md) for maintenance rules and mandatory verification.

## Documentation

**Implemented in this branch:** Action Card handoff, SupervisorDock supervision, deterministic L2 runs, local worktree merge/cleanup, and the decoupled diagnostics module (retained with **no temporary diagnostics entry**). The v4.x guard/worktree upgrades have automated tests but are not released; production `dsh web` was not restarted and manual visual acceptance has not happened.

**Not implemented** (out of scope): AI reconstruction, semantic deduplication, history search, automatic trimming, and any model-facing diagnostics tool.

- [User guide](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)
- [Context migration contract](https://github.com/idoall/dsh-context-redline/blob/main/docs/13-context-migration.md)
- [System prompt and injection boundaries](https://github.com/idoall/dsh-context-redline/blob/main/docs/14-system-prompt-and-injection.md)
- [Carrier lifecycle](https://github.com/idoall/dsh-context-redline/blob/main/docs/15-carrier-lifecycle.md)
- [Goal guard](https://github.com/idoall/dsh-context-redline/blob/main/docs/16-goal-guard.md)
- [Goal supervisor design](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md)
- [Context Diagnostics V1 contract](https://github.com/idoall/dsh-context-redline/blob/main/docs/19-context-diagnostics-v1.md)
- [Action Card first and panel retirement record](https://github.com/idoall/dsh-context-redline/blob/main/docs/26-action-card-first.md)
- [Rule enforcement table](https://github.com/idoall/dsh-context-redline/blob/main/docs/27-rule-enforcement-table.md)
- [Preflight exam](https://github.com/idoall/dsh-context-redline/blob/main/docs/30-preflight-exam.md)
- [Upstream provenance and modifications](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)

## License

Original work is MIT; portions copied from `dsh-context` remain Apache-2.0. See [LICENSE](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE), [LICENSE-Apache-2.0](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE-Apache-2.0), [NOTICE](https://github.com/idoall/dsh-context-redline/blob/main/NOTICE), and [UPSTREAM.md](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md). This is an independent fork and is not endorsed by the upstream author.
