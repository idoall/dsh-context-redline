<h1 align="center">Context Redline</h1>

<p align="center">Inspect, redline, and migrate DeepSeek Harness context, then return the bound task result verbatim.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-context-redline"><img src="https://img.shields.io/npm/v/dsh-context-redline?label=npm&color=CB3837" alt="npm version"></a>
  <a href="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml"><img src="https://github.com/idoall/dsh-context-redline/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT%20AND%20Apache--2.0-0F172A" alt="License"></a>
</p>

<p align="center">English | <a href="https://github.com/idoall/dsh-context-redline/blob/main/README.zh.md">中文</a></p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#install">Install</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#boundaries">Boundaries</a> ·
  <a href="https://github.com/idoall/dsh-context-redline/blob/main/CHANGELOG.md">Changelog</a>
</p>

> A DeepSeek Harness community plugin. It does not modify DSH source or rewrite the source session log.
>
> **Version `0.10.1` — supports DSH <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end -->.** Built and regression-tested against <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->; the `0.3.0` prerelease line is supported since `0.10.1`. Node.js `^24.22.3 || >=26.13.1` is required.

Edits stay local until confirmation. The plugin then opens a zero-history ordinary session in the current workspace and sends the exact final message you approved. When the task finishes, its bound result returns verbatim to the source session.

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/overview.png" width="100%" alt="Context Redline desktop overview: statistics, trend, events, seven context categories, and carrier sessions">
</p>

<p align="center"><sub>Current interactive demo, desktop: context scale and events on the left; review, edit, delete, and carrier controls on the right.</sub></p>

## Features

- **Full durable text.** Editors read the complete event body, never the shortened list preview.
- **Local redlining.** Edit user messages, injected/skill material, assistant migration copies, and paired tool results.
- **Reversible deletion.** Delete means “do not migrate this identity”; the source log remains append-only.
- **Authoritative final message.** The confirmation textarea is the exact first user message written to the new session.
- **Handoff skill.** The plugin contributes a runtime skill, `context-redline-handoff`: it reads the current conversation and outputs one paste-ready card — a single four-field template (first task, goal, acceptance criteria, discipline), plus the supervised-run package it always attaches: a four-column task table (id, title, acceptance, and the required scope the task may modify), probe commands executed token by token without a shell, and a seven-row decision table with one reason per row (evaluator model and reasoning effort, evaluator fallback, session execution model and reasoning effort, executor fallback, visual evidence and its multimodal witness model, strict mode, isolated worktree). It must gather read-only evidence first (path + line + exit code); ask whatever is still undecided as a tree — goal → acceptance → how each acceptance item is observed — one round asking only the questions whose premises are already settled, each numbered and carrying one recommended answer, with facts looked up rather than asked and no card written until that front is empty and the human nods (a task's write scope is settled with its acceptance item when the task table is assembled, not in a round of its own); decompose work into vertical slices — one observable end-to-end behaviour each — and freeze a user/product acceptance checklist (normal path, exception input, compatibility, key interaction, each with an observable outcome) into the goal card. A pre-card self-check runs before the card is emitted; provider/model names are never invented. In a host that supports Action Cards the same answer also ends with a native ` ```action-card ` block (`action: dsh-context-redline:supervised-handoff`), which the plugin renders as a one-click card inside the conversation: it shows the goal, the task and probe counts, three model rows in mainline priority order (**supervisor/evaluator** → **executor** → **visual evidence**, each with a reasoning level and remembered per browser; the visual row stays greyed out and unselectable until the visual switch is ticked), and three switches — the `danger-full-access` permission is **ticked by default**, because a supervised run's ledger lives outside the workspace and a session without that preset is stopped by the host's approval gate on its first note; clearing the box omits the preset from `anchor.start` exactly as the confirmation dialog does — then offers **Pre-flight and create**; expanding **Advanced models** adds the **evaluator fallback** and **executor fallback** rows, both with reasoning levels. Model and level menus are positioned at the top layer, so the card frame never clips them. That press reuses the confirmation dialog's own pipeline — read-only `guard.preflight`, then `guard.prepare`, then `anchor.start` — so the same frozen ledger and the same zero-history L2 conversation are created, no text is copied, a red pre-flight blocks creation and stays on the card with its reason, and the recorded `launched` state means a second click can never create a second conversation (it offers a link to the created one). The isolated worktree and the permission follow only the ticks you set on the card; a card recommendation is never applied for you. Strict mode has no switch: the host decides it from the card's shape — a carry-in declaration, two or more tasks or an isolated worktree enforce it — and the card only displays that verdict, so the mode is never started without you seeing it. Clearing the permission box turns the read-only pre-flight's `permission.ledger` row yellow with the reason, so an all-green report never hides a ledger the main session cannot write. Once this conversation already has a completed, merged supervised run, the launch card folds itself to one line (with a **Show** button) so it no longer competes with the run status card right below it. A host without Action Cards simply shows the same JSON as a plain text block, so the skill still works there.
- **Anchored conversation without migration.** Starts an independent root conversation from a task plus a frozen runtime snapshot of goal, acceptance criteria and discipline. Nothing is copied from the current session and no result is returned to it.
- **Supervised runs (0.9 beta).** A new anchored conversation runs as L2, the supervised run. The confirmed goal, acceptance criteria, discipline and task table freeze into the run directory (plugin data by default; a legacy `docs/guard/<run-id>/` ledger still opens), where `tasks.json` is the only source of truth, `state.jsonl` is append-only and `TASKS.md` is the rendered page the human reads. After each turn the plugin audits the session: it runs the task's deterministic probes itself (the model never does), decides the task itself with the six deterministic checks against the frozen card (no model in the loop), and commits a passing task — exactly its declared paths plus the ledger — before tagging it `guard/<run-id>/<task>`; a model judges only at milestone and final acceptance, from the user's point of view. There is no per-turn state block: the frozen card is a prompt section, rebuilt byte-identically after compaction, and the only per-turn text is one short navigation message appended on a task switch or a rejected task, so a compacted history cannot drift from the task actually running. A long run never dies on the host's 256-round default: the plugin arms the goal with a large round budget and rolls it forward while progress continues. Conversely, two consecutive turns that produce nothing new — no change to the worktree/commit diff, no new evidence file and no new command record — trip the progress fuse and pause the run (`status: blocked`), so rounds go to real work; any one of the three resets the streak, so ordinary development and debugging never trip it. Cost is advisory by default: an alert appears once spend exceeds twice the card's estimate, and only an explicit `最多花 N` on the frozen card can stop the run. The card reads both the ledger and the live host goal: when the goal stopped at its round limit or is disarmed, the card says so (`blocked` / `paused`) and offers Continue instead of rendering a dead run as running. Strict mode additionally denies writes outside the task's scope and every shell tool. Model roles are split into **executor and evaluator chains, each with a primary and an optional fallback (both carrying a reasoning level)**: the judge switches to its fallback on empty replies, timeouts or rate limits and records `eval.fallback`; quota/auth failures stay visible, and only cross-provider quota exhaustion may switch. A blocked run offers **Continue**, **Switch executor fallback and continue**, and **Switch evaluator fallback and continue**. When a review gate fails, the stop card in the conversation lists the must-fix problems in the reviewer's own words and offers two-click-confirmed **Roll back & reopen task** and **Override & continue** choices. Optional **visual evidence** is observation-only: a vision model lists findings on the task's changed screenshots and the text judge decides; an unavailable witness can never yield a pass. A blocked task stops the run and records why; it no longer captures a patch as evidence, and rollback reopens the task and is a two-step confirmation. Known limits are documented rather than implied: parallel tasks share one run worktree, an isolated worktree is not merged back automatically, and the run is only as trustworthy as the probes you give it.
- **DNA fingerprint mode.** The trend bars can switch to a per-item gradient in the model’s read order; the browser’s DNA switch and the trend switch move together. DNA currently forces total semantics.
- **Trend duration overlay.** Each trend bar carries its step’s active time as a curve read off the right-hand axis; turn mode sums the turn’s steps. The Adaptive and Duration modifiers share one compact toggle group, and the old focused-category subtitle is gone.
- **Anchor with two modes.** An optional short anchor, written by you, can be repeated at the start and end of the first message, or supplied as a per-request runtime rule. The runtime mode uses DSH's runtime-context snapshot: unchanged text is not rewritten, and after compaction it is re-declared with a supersession notice. Neither mode touches the preset-owned system prompt or the source session.
- **Per-session model selection.** A compact floating picker configures only the carrier Agent and never changes the source/global default.
- **Ordinary zero-history session.** The carrier is a root session in the current workspace, not inherited fork history.
- **Automatic verbatim return.** Only the result bound to the fixed prompt request is returned.
- **Crash recovery.** Fixed IDs, strict ledgers, exact-content matching, flush, cold reads, and three-state recovery prevent guessing and duplicate sends.
- **Read-only context checkup.** A deterministic diagnostics card flags capacity pressure, large plain-text blocks, exactly-duplicated injected material, current tool-result share, omitted images, and migration blockers — each with evidence and full source identity. It never trims anything by itself.

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/carrier-confirm.png" width="100%" alt="Open ordinary session confirmation: task, model and reasoning effort, and exact final message">
</p>

<p align="center"><sub>Desktop confirmation: task, model/effort, and the final message freeze in one explicit authorization.</sub></p>

<p align="center">
  <img src="https://raw.githubusercontent.com/idoall/dsh-context-redline/main/assets/mobile-confirm.png" width="430" alt="Mobile ordinary-session confirmation">
</p>

<p align="center"><sub>Mobile confirmation: model and effort stay on one row; long content scrolls inside the final-message editor.</sub></p>

> Screenshots come from the current interactive demo and illustrate layout and the product flow; they are not presented as production session data.

## What's new in v4.0 (unreleased)

This branch carries the v4.0 autonomous long-run guard upgrade. It is **not published, not pushed and not installed anywhere**; the version line above describes `0.10.1`, prepared on this branch and not published (the newest published version is `0.10.0`). Automated regression, build and package gates are the only evidence recorded here. The production `dsh web` restart and the human visual/manual acceptance have **not** happened, and this document does not claim they did.

**L2 is the only product path.** The human states a goal, the handoff card comes out L2-shaped, the run launches, and the merge is confirmed by a human. **L0** stays for one-off work, short tasks and pure migration (redlined context → ordinary new session); **L1** survives only as a compatibility tier that keeps old rule cards loading and recovering. The table keeps all three rows, but only L2 is recommended:

| Tier | `guardTier` | What actually runs | New files in your repo |
|---|---|---|---|
| **L0 · clean new session** | `none` | Today's behaviour: the confirmed text, model and reasoning effort, nothing else. | 0 |
| **L1 · rule guard** (legacy) | `side-eval` | Goal / acceptance / discipline freeze into a per-request runtime rule (never the preset system prompt); a failed model request re-routes to the executor fallback when one was configured. Its only hard tool rule is that it refuses to rewrite its own goal (`create_goal`, and `update_goal` complete / edit / pause / blocked); business writes and shell are not denied, and nothing is committed or tagged. The `side-eval` key is a legacy name: the bypass observer was removed before release, so L1 no longer nudges a session or pulls it back at the turn boundary (see [the mechanisms not to revive](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md)). The tier is **no longer created** (selecting it is refused with a pointer to L0 or L2); existing cards still load and recover. | 0 — the rule card lives in `<dshHome>/dsh-context-redline/anchors/` |
| **L2 · supervised run** (the product path) | `supervised` | The plugin runs the task table's deterministic probes, judges each task itself with the six deterministic checks against the frozen card (no model in the loop), commits exactly the declared paths and tags `guard/<runId>/<task>`; a model judges only at milestone and final acceptance, from the user's point of view. Main and child sessions are physically guarded. A new anchored conversation is always L2. | 0 by default — the ledger lives in `<dshHome>/dsh-context-redline/runs/`; a legacy `docs/guard/<run-id>/` ledger is still found |

What each tier adds:

- **A frozen card in the prompt, a navigation note only when it matters.** The confirmed goal/acceptance/discipline card is injected once as a prompt section, verbatim and byte-identical for the whole run, so a provider's prefix cache can reuse it. Nothing is re-sent while a session is simply working: one short navigation message is appended to the end of the conversation only when the active task switches or a deterministic acceptance rejects the current task, and it carries the task id, the next step and file paths instead of pasted content.
- **Zero repository bloat.** New runs default to plugin data. `workspace-ignored` (a caller-requested copy, not a dialog switch) keeps `<cwd>/.guard/runs/<runId>/` and adds it to `.git/info/exclude`; `legacy-docs` still reads an existing `docs/guard/<runId>/`. Blocking never captures a worktree patch again; only an explicit rollback writes a discard backup, and that backup stays in plugin data. Task acceptance is deterministic — the six checks are listed under *Stage 1 control-plane noise reduction* below — and `notes.md` is a free-form record, not a machine trigger.
- **Pre-flight, read-only.** One `guard.preflight` call runs when you confirm: a minimal JSON ping of the evaluator and its fallback (measured milliseconds; slower than 25 s is yellow, failure is red), probe commands resolved under `probeEnv()`, whether every task scope can be written (a path the run creates is legal and named as new; only an ancestor that is already a regular file is yellow), visual acceptance without a visual witness, and `effort=max` without an evaluator fallback. Unconfigured checks are grey (skipped), not green. Yellow or red lights stop the default launch; a human can explicitly override. It writes no file, creates no session and runs no command.
- **Read-only verification for the reviewer.** Milestone and final acceptance are judged by a strong model that can open the real artifacts itself: `read_file_range`, `search_in_scope`, `read_probe_log` and `read_git_diff(taskId)`. There is no step, line, byte or hit ceiling — the only bound is the process clock — and it is asked to judge from the user's point of view: where is this only green in tests, where would a real user fail, which exception/compatibility/interaction path is missing. A missing model or an unparseable reply is `insufficient`, never `pass`.
- **Executor fallback that switches.** On `agent/request-error`, a failure the routing table can fix (rate limit, timeout, 5xx, transport, empty reply) selects the configured executor fallback, records `executor.switched` and returns `{ kind: 'retry' }`, once per turn/step. Auth, invalid-request and same-provider quota failures stay with the host.
- **Child sessions inherit the boundary.** A subagent of a supervised run is found through `parentSession` (at most five hops) and gets the same physical tool guard: no ledger writes (`docs/guard/**`, `.guard/**`, the plugin run directory), no destructive git writes (restoring a build tool's own output such as `next-env.d.ts` stays allowed), and in `enforce` mode no write outside the current task's scope, with the allowed list and the one next step in the denial: tell the main session the exact paths, which then writes the `requests/` ask. A request that lands on disk is decided immediately — even while the child is still running, so neither side waits for the other — and the child's guard sees the newly allowed paths on its very next tool call. A short boundary note is injected instead of the main session's orchestration rules.
- **Replay and adversarial gates.** A sanitised real-scale replay fixture (`scripts/replay-guard.mjs`) pins six evidence invariants, and `tests/channel/goal-supervisor-adversarial.spec.ts` covers child overreach (ledger, scope and destructive git writes), an executor 429/5xx, the auth hand-back, and restart plus compaction.

**What is automated vs. pending.** Everything above is covered by the repository tests and scripts listed under Development. None of it has been restarted in production `dsh web`, and no human has accepted the new picker, pre-flight panel, or blocked-reason card on screen. Treat the release as: local automation finished, production acceptance outstanding.

## Run identity, executor default, previous-card diff and post-merge cleanup (v4.2, unreleased)

Four changes that tighten one thing: **a run is a durable identity, and everything else is a view of it**.

- **Run identity is decoupled from the session.** `run.json.sessionId` is the ONE binding between a run and the conversation it is mounted on; the `supervisor/<sessionId>.json` single-slot index is gone. A restart, a closed tab or a handed-off run is found by scanning the ledger, never by a second file that can disagree.
- **Minted run ids carry 4 random lowercase-base36 characters** (`YYYYMMDD-<ascii-topic>-<4>`, ≤50 chars, `[a-z0-9-]` only). The taken set now also covers the DSH native worktree pool and is compared case-insensitively. A retry after a failure is a **new identity** (new run id, new operation id, new carrier id) — a failed attempt never donates its workspace to the next one. Historical run ids (CJK, uppercase) stay readable.
- **The executor model follows the source session by default.** The card preselects the model the initiating conversation is using; a pick is remembered only when the human changes it, and "follow this session" clears that memory. Everything else is unchanged: the choice still travels as `payload.executor`.
- **Merged runs can be cleaned up explicitly.** One click removes the checkout, then the merged `guard/<runId>` branch (safe `branch -d` only) and this run's checkpoint tags — behind four gates: the merge is still contained by the target branch, no turn is running, the checkout is provably this repository, and the worktree is clean (a dirty refusal lists the paths and needs a second confirmation). The ledger directory is kept forever and records `cleaned`; a cleaned run no longer reports a missing worktree. Nothing is ever deleted in the background.

Before every launch the card also compares itself with the **previous handoff card of the same session** (goal / acceptance / discipline / tasks / probes) and shows "same plan" or the differing categories. It is read-only information: it never blocks creation and never reads `runs/` or the chat text.

## DSH worktrees and human-confirmed merge (v4.1, unreleased)

On this branch the supervised-run worktree option grows up into native DeepSeek Harness worktrees, and a completed run can be merged into a local branch by a human, once. None of it is published, pushed, tagged, installed or restarted in production `dsh web`; the frozen contract is [docs/23](https://github.com/idoall/dsh-context-redline/blob/main/docs/23-dsh-worktree-and-merge-spec.md) and the execution record is [docs/24](https://github.com/idoall/dsh-context-redline/blob/main/docs/24-dsh-worktree-and-merge-execution.md).

- **Native checkout.** When the host exposes a `worktrees` service and a harness home exists, the rule-bearing (L1) session, the supervised (L2) run, a migrated L2 and an optional L0 migration all create their checkout through the host's `worktrees.create`, inside the repository's host pool (`<repo>/.agents/worktrees/` by default). You pick the base branch (`worktreeFrom`, default the current `HEAD`) before launching. The plugin creates **no** `.guard/worktrees` and **never** edits `.git/info/exclude`. A new anchored conversation can enable it at L1 or L2; the migration dialog offers it for **L2** and, when the host service exists, for **L0** — an L1 migration has no run to check out, so it is not offered there.
- **Optional panel announcement.** When the host also exposes a `forgePanel` service, the plugin announces the planned checkout with `requestWorktree(session, refs/heads/<from> or null, name or null)` **before** `worktrees.create`, so the sidebar branch icon, hover card, diff base and recovery already point at it. The announcement is best-effort: a host without the service, or one that refuses the request, changes nothing, and a failed or invalid creation calls `cancelWorktree` so no dangling request survives. It is a runtime probe only — zero static import and never in `inject`.
- **Graceful degradation.** Without that service — or when the ledger is not in the plugin-data layout — the built-in `.guard/worktrees/<runId>` checkout stays available in compatibility mode, without archive cleanup. The plugin has **zero hard dependency** on the experimental worktree package: it does not import it and does not list it in `inject`.
- **Dirty source gate.** A new checkout copies what the source checkout currently holds, so the plugin reads `git status --porcelain=v1 -z --untracked-files=all` first. `guard.repo` exposes `dirty` / `dirtyFiles`; the new-rule dialog lists the files and disables creation until **Re-check** proves the tree clean; `guard.preflight` turns red; and `guard.prepare` / `anchor.start` refuse before writing a ledger, creating a branch or starting a session. Staged, unstaged and untracked files all count, and a failed `git status` is treated as dirty (never clean). Only the repository-root `.guard/` and `docs/guard/` ledgers are excluded, because they are the plugin's own records.
- **Creation order.** Session first (preset only) → `permissionPresets.set` → one idempotent `worktrees.create` → the ledger switches to `created.path` and **recomputes `baselineDirty` inside that clean checkout** → `attachSupervisor(created.path)` → first message → goal armed. A failed creation lands in `setup-failed(step:'worktree')` with **no first message and no armed goal**, and a retry reuses the existing checkout instead of creating a second one.
- **Merge is a human decision.** The “Task complete · Merge confirmation” block on the status card appears only when every L2 task is `DONE` and the run is `completed`, and it offers only targets that really exist locally (`dev` / `main` / `master` / the default branch). A read-only preview always runs first: a zero-write conflict check (`git merge-tree --write-tree`), dirty-tree checks on source and target, and a frozen `mergeToken`. Nothing moves until you click **Confirm local merge**.
- **Merge back where you started.** The branch a run was started from is frozen as `originBranch` at prepare time — an explicit base wins, otherwise the source `HEAD` branch at that moment (a detached `HEAD` names none). When the run completes, that branch leads the merge targets and its button reads **Merge back into the original branch**, while `dev` / `main` / `master` / the default branch stay available. A custom base such as `release/x` is a legal local target too; the same three refusals still apply (not the run branch, not `guard/*`, must exist locally). The merge engine keeps its zero-write rules and never runs `push`, `tag`, `checkout`, `reset`, `clean`, `branch -D` or `worktree remove`.
- **Zero-pollution merge.** Unfinished, unconfirmed, expired token, dirty tree or conflict means **zero writes**. A checked-out target gets `merge --no-ff`, and any error triggers `merge --abort` plus byte-for-byte restoration; an unchecked-out target gets `merge-tree` + `commit-tree` + a CAS `update-ref`, so the plugin **never runs `git checkout` on your branches**.
- **Never.** `push`, `tag`, `publish`, `reset`, `clean`, `branch -D`, `worktree remove`, deleting the source branch: the merge module asserts those subcommand call counts stay at 0 for its whole lifetime.
- **Already merged.** If the target already contains the source head, the preview reports “Already contains every commit of this branch” (`already-merged`, grey) and nothing can be clicked; after a successful merge the same `(target, sourceHeadSha)` pair is not offered again, and the dialog can also just copy the command if you prefer to run it by hand.
- **L0 can use the host pool too.** The L0 migration path can optionally run in a DSH worktree when the host exposes the service. Without it the switch is disabled and there is no `.guard/worktrees` fallback, so the plugin refuses rather than silently starting in the source project. The worktree copy is shorter, the new-rule dialog blocks a dirty source with the file list and a re-check button, and the completion card labels the origin target as a merge-back.
- **Run completion summary.** When an L2 run reaches `completed`, the status card and the expanded conversation dock show a “Run completion summary”: total elapsed wall-clock time from run creation to completion (parallel subtasks do not add up), total tokens summed over the main task and every descendant subtask (input / output / cache read / cache write, no pricing), and one row per session. Missing or unreadable usage is marked incomplete and never silently counted as zero; old hosts, old summaries and non-completed runs do not render this card.
- **Static pre-flight checks.** `guard.preflight` also proves, without running anything: a probe argument that only a shell understands (`&&`, `|`, `>`, `$(...)`, quotes) is red or yellow; a `node <script>` or `pnpm <script>` whose file or `package.json` entry does not exist is red; a scope that grants the whole repository (`**`, `*`) or names `.git` is yellow while a not-yet-created output directory stays green; an empty acceptance adds a warning row; and a worktree row appends the exact install command its lockfile implies (`pnpm install --frozen-lockfile`, `npm ci`, `yarn install --frozen-lockfile`, `bun install --frozen-lockfile`). Every new check stays read-only.
- **Cold start.** After a DSH restart an L1/L2 session re-attaches by its effective working directory. If the checkout was removed or reclaimed externally, the card says “The worktree directory was removed externally or reclaimed on archive — merging/rolling back is unavailable.” and stays read-only — it **never silently falls back to running in the source repository**.

Click-by-click flow, the four pre-flight colours and merge troubleshooting are in the [user guide](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md).

## Stage 1 control-plane noise reduction (unreleased)

Four high-leverage safeguards landed together on this branch. They are local automation only: nothing is published, pushed, tagged or installed, and production `dsh web` has **not** been restarted. The acceptance table (D1–D6 / S1–S4 / M1–M5 / L1–L5) lives in [docs/17 §23](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md).

- **Task acceptance is deterministic.** Six checks decide a task, with no model in the loop: the changed set stays inside the task's declared `scope`; every acceptance item that names an evidence file has one that exists and is non-empty; every configured probe exited 0 — the plugin runs them itself, or carries over the last result on an unchanged workspace instead of re-running; the project smoke command (when the card declares one) passed; the frozen-card hash still matches; and the task really changed something outside `evidence/` — a task declared `kind:'docs'` may only change `.md` files or paths under `evidence/`. A failed check leaves the task `IN_PROGRESS`, writes what is missing to the ledger and appends one navigation message — `notes.md` is a free-form record, not a machine trigger.
- **The bypass observer was quietened, then removed.** This stage first gave Side-Eval hard brakes: a finished run (`tasks.json.status === 'completed'` or `run.json.phase === 'completed'`) never called the evaluator and never injected a nudge, a fresh explicit human message was not second-guessed until a real anomaly appeared, and `enforce` mode kept only three consecutive tool errors, `spinning` or an off-card write. The whole per-turn bypass evaluator was then deleted before release, together with its nudges, its turn-boundary pull-back and the status card's trace panel: no code emits a `side_eval.*` event any more, and [docs/17](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md) §9 lists it among the mechanisms not to revive.
- **Milestones default to a soft review, and functional defects get automatic rework.** When every required probe in the batch passed, a reviewer's `fail` whose defects are all `kind: process` (declaration format, stale doc wording) is recorded as an advisory in `review/round-<n>.md` and the event log, but it does not set `run.blocked` or lock later tasks/merging. Functional defects, an unconcluded probe or a safety red line enter **bounded automatic rework** instead of immediately asking a human: the run stays active, the completed batch's declared write scopes are briefly reopened for repair, the report path and named defects are injected into the session, and the same review round runs again at the next turn end. After 5 automatic attempts without a pass it stops as a milestone block. Periodic milestones judge only the completed batch (later tasks are listed as `pending_tasks` and are not defects); the closing review judges the whole goal. A milestone stop card shows a clickable link to the review report when the host provides its absolute path.
- **The merge card warns about a stale `lib/`.** After a successful local `--no-ff` merge, if the target project's `package.json` build script contains `tsdown` and a `lib/` directory exists, the result carries `libRebuildRequired` and the success card tells the human to run `pnpm exec tsdown` in the main repository and then restart production `dsh web`. Detection is read-only: the merge engine never runs the build or restarts the host.

## Stage 2 machine teeth and scripted skills (unreleased)

Stage 2 turns the anti-drift rules into commands instead of eye-checks. It is still local automation only: nothing is published, pushed, tagged or installed, and production `dsh web` has **not** been restarted. The acceptance table lives in [docs/17 §24](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md).

- **Two read-only fast checks.** `node <plugin>/lib/cli/guard-card-lint.js` (shipped with the plugin, path injected by the handoff skill) lints a handoff card against the repository it targets: a four-column task table, a required and non-overlapping write scope with no top-level wildcard, shell-free probes whose `node`/`pnpm` targets really exist, `carryIn` declarations for artifacts taken from another checkout, acceptance paths that must stay inside the task's write scope, and forbidden phrases. `node scripts/doc-drift-scan.mjs` reports dead relative links and unclosed `TODO` / `TBD` placeholders. Both support `--json`, write nothing, and exit `0` pass / `1` findings / `2` usage error.
- **Optional product acceptance matrix.** A task or a run may declare `gates`: each gate binds one product scenario to one confirmed probe and says whether it is required. `TASKS.md` and the status summary then render `门禁矩阵：18/20 通过，距目标差距 2（未通过：G7、G12）`; a declared probe with no result is `unknown`, never a pass. A ledger without the field renders byte-for-byte as before.
- **Scripted skills and a fixed four-line dashboard.** The handoff skill runs `guard-card-lint` before a card ships and carries a normal/error/compatibility/interaction matrix. The execution skill adds M10 (both fast checks before any completion claim) and a fixed four-line round report: what finished, distance to the goal, the current blocker, and the key evidence paths.

## Stage 3 long-run architecture (unreleased)

Stage 3 makes a long supervised run cheaper to keep alive and cheaper to continue. Still local automation only: nothing is published, pushed, tagged or installed, and production `dsh web` has **not** been restarted. The acceptance table lives in [docs/17 §25](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md).

- **A cache-stable anchor prefix (since removed with the per-turn block).** This stage split the one state block at `ANCHOR_DYNAMIC_MARKER` into a frozen prefix (goal, acceptance, discipline, hard rules, stop conditions) with its own 1700 B budget and fixed field quotas, and a dynamic tail (current task, scope, progress, block reason, last judge gap, idle/declaration hints), so `attachSupervisor` could serve the same prefix bytes every step. The whole per-turn block was deleted with the bypass observer: this branch declares the frozen card once through `systemPrompt.section` (rebuilt byte-identically after compaction) and appends one navigation message on a task switch or a rejected task, so neither the marker nor the prefix budget exists in the code any more ([docs/17](https://github.com/idoall/dsh-context-redline/blob/main/docs/17-goal-supervisor-design.md) §9).
- **Narrow automatic allowance for existing tests under `enforce`.** An out-of-scope set that is entirely made of unit-test files already present at the task's `baseCommit` and still on disk, with every enabled probe passing, no overlap with another task's scope, and fewer than three prior automatic allowances, is approved without blocking: the plugin writes `requests/scope-auto-<taskId>-<n>.json` (`status: approved`, `decidedBy: auto`), appends a `scope.auto_approved` event, and commits the adapted test with the task's own files. Any `src/`, config, doc, deleted test, or newly created test path still hits the unchanged `scope 外改动` hard block.
- **Painless breathing (`guard.breathe`).** A two-click action on the status card opens a clean zero-history command session for the same run: same `runId`, same worktree, same `tasks.json`. Its first message is the three-step cold-start pointer, `run.json.sessionId` moves to the new session, the old attachment is released and its host goal paused. No `prepareGuardRun`, no second worktree, no reset of DONE rows or checkpoints. The target session id is derived from `runId + old sessionId`, so a double click is idempotent.

## Install

Requires DeepSeek Harness in <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end --> (oldest supported: <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->), plus Node.js `24.22.3+` (or `26.13.1+` on the 26.x line). Older DSH installations should stay on plugin `0.8.4` until upgrading DSH.

Install or upgrade to this exact release:

```sh
dsh plugin --profile web add dsh-context-redline@0.10.1
```

The published `0.10.0` makes the observe-only guard usable as a progress signal and adds the first short-anchor layer. The v4.0 work on this branch (three tiers, plugin-owned run storage, pre-flight, read-only judge tools) is unreleased; do not expect it from the install command until a release is cut. That line also carried a per-turn bypass evaluator, Side-Eval: it ran on every turn, was handed the written paths rather than a tool count, recorded its verdict and advanced the ledger on a pass. It was deleted before release, so no published version contains it, and this branch now decides task acceptance deterministically with a model judging only at milestone and final acceptance. The guard no longer short-circuits when the main session writes its own plan or review records, and the card says when an audit did not run and why instead of showing a stale failure. Under the published `0.10.0`, that was a SHORT invariant block re-injected at the head and the tail of every prompt — goal hash, the current task and its acceptance, the hard rules and the stop conditions. v4.0 replaces the pair: the frozen goal card is declared once through `systemPrompt.section` and rebuilt byte-identically after compaction, and the only per-turn text is one short navigation message (task id, next step, paths) appended on a task switch or a rejected task — there is no per-turn state block and no 2400 B budget any more, so the rules that must not drift survive the context window without duplicated copies. Guard behaviour in `0.10.0` is still observe-only.

Local development:

```sh
pnpm install
pnpm run build
dsh plugin --profile web add "link:$(pwd)"
```

`pnpm install` builds on its own through the `prepare` hook, so the git-ignored `lib/` is never missing after a clone (the explicit `pnpm run build` above stays because you need it again after editing `src/`). A `link:` install into a profile runs no scripts of the linked package — pnpm skips them — so a source change is still `pnpm run build` plus a restart.

The user must restart `dsh web` after installation or Host changes. A rebuilt Client-only change normally needs only a hard refresh.

Remove:

```sh
dsh plugin --profile web remove dsh-context-redline
```

Uninstalling does not automatically delete local drafts and operation ledgers under `$DSH_HOME/dsh-context-redline/`.

## Usage

1. Open a session with messages and select **Context Redline**.
2. Optionally edit/delete individual items; saves remain local.
3. Optionally choose **Run checkup**. The read-only card lists what is structurally notable; you decide per item: **do not migrate this time**, **keep** (reject the suggestion), **dismiss** (hide the finding), or undo later.
4. Choose **Open ordinary new session** and confirm the tier. **L2** is the product path (a task table plus the seven run options); **L0** is the one-off / short-task / pure-migration path and registers nothing. The L1 tier remains compatibility only.
5. If you are not sure what to fill, run the `context-redline-handoff` skill first; it emits the four fields plus the supervised-run package (task table, probes, seven-row decision table), and the snapshot is frozen before creation and re-declared after compaction. Where Action Cards are supported the answer also carries the one-click card: press **Pre-flight and create** and skip the copy-paste dialog entirely (the same pre-flight, ledger and L2 conversation run behind it).
6. In the migration flow, enter the task; optionally add a short anchor (keywords or hard constraints) and choose **first message** or **runtime rule**, then finish the exact final message.
7. Choose a model; keep effort at **Use model default** unless needed. A new anchored conversation is **L2**: paste the four-column task table (required) and probe commands; the session execution model sits in the options panel, right before its executor fallback, where you can optionally pick an independent evaluator model, executor/evaluator fallback models, enable visual evidence with a multimodal witness, and decide whether to enable strict mode or an isolated worktree (`<workspace>/.guard/worktrees/<runId>` on branch `guard/<runId>`, locally git-ignored so it never enters a commit, and deliberately **not** registered as a DSH workspace — the session stays grouped under the current workspace while only its working directory moves to the checkout). When the workspace is a git repository the dialog pre-selects that isolated worktree (you can turn it off; turning it off on `main`/`master` warns that supervised commits will land there). The migration flow keeps the tier picker: choosing L2 there still requires goal, acceptance criteria and discipline, and they become the per-request runtime rule instead of prose inside the first message. When the host exposes the worktree service, the L0 migration path can enable a DSH worktree as well; without it the switch is disabled instead of falling back to `.guard/worktrees`.
8. Confirm. L2 (and the L1 compatibility tier) first runs the read-only pre-flight; yellow or red lights stop the default launch until you fix them or explicitly override. The pre-flight also statically checks probe shell syntax, missing `node`/`pnpm` scripts, whole-repository or `.git` scopes, empty acceptance, and the install command a fresh checkout needs. From v4.1 the isolated-worktree option prefers the host's native pool, and `.guard/worktrees/<runId>` is only the compatibility fallback — see [DSH worktrees and human-confirmed merge](#dsh-worktrees-and-human-confirmed-merge-v41-unreleased).
9. Open the new session from the left sidebar.
10. In the migration flow, the bound result returns automatically after completion.

See the [user guide](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md) for the checkup rules, states, and per-item decisions.

## Images and attachments

- Mixed text/image messages migrate all text and report omitted images.
- Pure-image messages do not create fabricated empty paragraphs.
- Image identities remain in the source fingerprint, so changes invalidate confirmation.
- Image binaries, files, file refs, and generic attachments are not migrated yet; unknown media refuses instead of disappearing silently.

## Boundaries

- Never rewrites or deletes source history.
- System prompts and tool schemas come from the target preset; migrated prose never pretends to alter those layers.
- Supervised (L2) runs keep the source session's agent preset. On DSH <!-- dsh-baseline:start -->`0.2.3-alpha.4`<!-- dsh-baseline:end -->, `ptc` (Code Mode) sessions are supervised directly: the outer `run_code` program is admitted in strict mode while every nested `tools.*` call is still guarded, a destructive git command that the program can actually execute is refused (the text scan only covers programs with an execution entry point, so documentation writes are not misflagged), and the turn-end git diff scope check still rejects out-of-scope writes. Plain L0 migrations and non-PTC presets are unchanged.
- Tool results require a matching call identity.
- No history/version UI, rollback, compaction, team task board, or session deletion UI.
- A supervised run's strict mode is **decided by the host from the card's shape**, not by a switch: a carry-in declaration, two or more tasks or an isolated worktree turn it on; a single plain task leaves it off and only records verdicts. The card shows the verdict read-only, so the mode is never started silently.
- The L1 tier survives for compatibility only (old cards still load and recover): it denies exactly one class of tool call — rewriting its own goal (`create_goal`, and `update_goal` complete / edit / pause / blocked). It does not deny out-of-scope or business writes and does not ban shell; full-chain scope interception belongs to L2, and even there the ledger/git rules apply in every mode while scope enforcement needs strict mode.
- Guard rule cards are per-session runtime context, never a preset section or tool definition; L0 is the unchanged old path.
- Subagent guarding has a declared limit: `write`/`edit`/`apply_patch` and destructive git commands are physically denied, but a shell redirection that writes the ledger is outside `tools.guard` because child sessions still need to run builds and tests. "A child never writes the ledger" remains a discipline plus main-session review, not a shell-level sandbox.
- The plugin provides lock-scoped idempotence and recovery; it does not claim platform-native exactly-once delivery.

Context checkup boundaries:

- Diagnostics reads are side-effect free: they never write the session log, change ordinary drafts, create a session, call a model or external judge, or register a model tool. There is no automatic trimming.
- Only an explicit human choice persists a plugin-local trim / keep / dismiss decision. An unaccepted suggestion never changes delivery; *dismiss* only hides a finding.
- The confirmed final message remains the only delivery authority.
- 8192 codepoints is a plain-text hint (not tokens, not a usefulness verdict); D01 80% / 95% is a capacity reminder only; unknown is not 0.
- No health score and no billing-savings claim; entries are reported as facts, never as a quality verdict.

### v4.1 worktree and merge limits

1. No controlled-ledger CLI (`dsh-context-redline guard claim/notes`); it belongs to a later iteration.
2. No `workspace-ignored` storage-mode UI switch; internal support with `plugin-data` as the default stays as it is.
3. No automatic `git push`, no PR creation, no deleting the source branch or the worktree; archiving and removal are done by DSH or by you, and this plugin never deletes a branch for you.
4. No cross-repository merge and no arbitrary branch name; the target is strictly this repository's local `dev` / `main` / `master` / `defaultBranch`.
5. No change to the DSH host or to `@deepseek-ai/dsh-experimental-worktree`, no change under `~/.dsh/profiles/**`, and no restart of the production `dsh web`.
6. An L0 worktree requires the host `worktrees` service; without it the option is disabled and there is no `.guard/worktrees` fallback.
7. The new-rule launch and every ledger-backed worktree (`guard.prepare` / `anchor.start`) refuse to create a checkout from a dirty source checkout; the plugin's own `.guard/` and `docs/guard/` ledgers are not counted as dirt.

## Where this sits in an orchestration stack

This plugin is deliberately **not** an orchestration engine. It is the deterministic control surface for one step of an agent workflow: what context is carried into a zero-history carrier session, and what comes back.

Enterprise agent orchestration argues that controllability must live outside the model. Measured against its five criteria, this plugin is:

| Criterion | What this plugin actually does |
|---|---|
| **Interceptable** | an unaccepted suggestion never changes delivery; the confirmed final text is the only authority; any change to the source, drafts or decisions invalidates the old confirmation |
| **Reproducible** | diagnostics are pure: no clock and no random ids in the rules, versioned rules, deterministic fingerprints |
| **Auditable** | a decision file records who / when / why; the carrier ledger freezes the exact bytes, the config, and a per-item destination list, so "why is this item missing?" can be answered afterwards |
| **Resumable** | the ledger recovers in three states, replays only the frozen input, and never re-runs diagnostics or resends a message |
| **Reusable** | rules and formats are versioned, and an old decision set goes *stale* instead of silently migrating onto a new surface |

It stays out of these on purpose — they belong to a different product: model tools, LLM or embedding calls, automatic trimming, rewriting the source session, history search, and any continuity engine.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run test
./node_modules/.bin/vitest run
node scripts/release-check.mjs
pnpm pack --dry-run
```

Pushing a `v*` tag runs the version and bilingual-release-note gate, tests, package creation, npm Trusted Publishing over OIDC (no `NPM_TOKEN`), and GitHub Release creation.

## Troubleshooting

Before restarting after a DSH change, run one command: `dsh-context-redline doctor` (in this repository: `pnpm run doctor`). It prints the DSH version it found, the supported range, whether this plugin is composed into your profile, and one executable fix — exit `0` means go, `1` means stop with a fix, `2` means the check itself is incomplete (never read that as support). When DSH skips the plugin bundle, the plugin's own UI never loads: this command, not the interface, is where the problem shows up.

## Documentation

**Implemented**: the read-only **Context Diagnostics V1** card, placed between the context browser and the carrier card. Its per-item decisions stay plugin-local, and an unaccepted suggestion never changes delivery.

The v4.0 guard upgrade on this branch is implemented and covered by automated tests, but is not released; see [What's new in v4.0](#whats-new-in-v40-unreleased). The v4.1 DSH-worktree and human-confirmed merge work is on the same footing; see [DSH worktrees and human-confirmed merge](#dsh-worktrees-and-human-confirmed-merge-v41-unreleased).

**Not implemented** (out of scope): AI reconstruction, semantic deduplication, history search, automatic trimming, and any model-facing tool for diagnostics.

- [User guide](https://github.com/idoall/dsh-context-redline/blob/main/docs/12-user-guide.md)
- [Context migration contract](https://github.com/idoall/dsh-context-redline/blob/main/docs/13-context-migration.md)
- [System prompt and injection boundaries](https://github.com/idoall/dsh-context-redline/blob/main/docs/14-system-prompt-and-injection.md)
- [Carrier lifecycle](https://github.com/idoall/dsh-context-redline/blob/main/docs/15-carrier-lifecycle.md)
- [Goal supervisor design (v3.1, historical)](https://github.com/idoall/dsh-context-redline/blob/main/docs/archive/17-goal-supervisor-design-history.md)
- [Autonomous long-run guard upgrade spec (v4.0)](https://github.com/idoall/dsh-context-redline/blob/main/docs/21-autonomous-guard-upgrade-spec.md)
- [v4.0 execution checklist and handoff](https://github.com/idoall/dsh-context-redline/blob/main/docs/22-autonomous-guard-upgrade-execution.md)
- [DSH worktree and merge spec (v4.1)](https://github.com/idoall/dsh-context-redline/blob/main/docs/23-dsh-worktree-and-merge-spec.md)
- [v4.1 execution checklist and handoff](https://github.com/idoall/dsh-context-redline/blob/main/docs/24-dsh-worktree-and-merge-execution.md)
- [Problem register: cross-version defects and regression guards](https://github.com/idoall/dsh-context-redline/blob/main/docs/18-problem-register.md)
- [Context Diagnostics V1 contract](https://github.com/idoall/dsh-context-redline/blob/main/docs/19-context-diagnostics-v1.md)
- [Context Diagnostics V1 execution and handoff](https://github.com/idoall/dsh-context-redline/blob/main/docs/20-context-diagnostics-execution.md)
- [Preflight research protocol (five questions, six sections, three verdicts)](https://github.com/idoall/dsh-context-redline/blob/main/docs/31-preflight-research-protocol.md)
- [Upstream provenance and modifications](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md)

## License

Original work is MIT; portions copied from `dsh-context` remain Apache-2.0. See [LICENSE](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE), [LICENSE-Apache-2.0](https://github.com/idoall/dsh-context-redline/blob/main/LICENSE-Apache-2.0), [NOTICE](https://github.com/idoall/dsh-context-redline/blob/main/NOTICE), and [UPSTREAM.md](https://github.com/idoall/dsh-context-redline/blob/main/UPSTREAM.md). This is an independent fork and is not endorsed by the upstream author.
