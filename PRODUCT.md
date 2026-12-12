# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary today: the maintainer** — one person on macOS, running DeepSeek Harness in the `web` profile, who drives long autonomous agent work in a real project workspace and needs to see what context enters a session, what the run is bound to, and what comes back.
- **Secondary, and a genuine target: external DSH users** — they install `dsh-context-redline` from npm and meet it as a plugin inside the DSH Web GUI, knowing nothing about its internals: no ledger format, no tier names, no probe contract.
- **One real user first.** The product is validated by the maintainer's own long runs before it is defended for strangers, but publishable quality (install path, defaults, error messages, docs) is not allowed to rot while that happens.
- Both audiences work in the same place: an open DSH web session attached to a project workspace, usually a git repository with builds, tests and uncommitted changes.

## Product Purpose

Context Redline is a DeepSeek Harness community plugin that makes one step of an agent workflow explicit and reviewable: **which context is carried into a fresh zero-history session, what goal that session is supervised against, and what result returns verbatim to the source session.**

It exists because a long autonomous run is only as good as the context it starts from and the evidence that it stayed on task. The plugin neither rewrites the source session nor pretends to be an orchestration engine; it is the deterministic control surface at that step.

**Success** (confirmed by the maintainer, in this order of meaning):

1. An unattended long run finishes, and the human dares to merge its result.
2. The context carried into the new session is visibly cleaner and cheaper than the raw history.
3. At the few hard gates — the confirmed text, the run card, the merge — the human still has the final say, and is not interrupted the rest of the time.
4. It keeps living on top of DSH: it never modifies DSH source, never rewrites a session log, and can coexist with host upgrades.

## Positioning

**A deterministic control surface, not an orchestration engine and not a model.** The claims a neighbouring plugin could not truthfully copy without also copying its invariants:

- **The confirmed final text is the only delivery authority.** Diagnostics, suggestions, an evaluator's verdict — all of them propose; none of them change what is delivered.
- **The plugin executes the evidence, not the model.** The task's deterministic probes are run by the plugin's own process and the six deterministic task checks decide acceptance (no model in the loop); a passing task is committed with exactly its declared paths and tagged. A strong model judges only at milestone and final acceptance, from the user's point of view. Merges stay human-confirmed.
- **The source session is append-only.** Redlining is local and reversible; "delete" means "do not migrate this identity", never "erase history". A neighbouring chat tool cannot make that promise because rewriting history is its core mechanic.
- **Bounded autonomy.** Every run states its own scope: per-session model and effort, per-task write scope, per-run strict mode (off by default), one local merge target. Autonomy is granted per run, never globally.

## Operating Context

- Ships as a DSH plugin with a **host part and a client part**; the client renders inside the DSH Web GUI, in whatever profile installed it (`--profile web` in practice). There is no standalone app to open.
- The human is **mid-work**, inside a live session with real messages, tools and costs; the panel is opened from a session that already exists, and the confirmation dialog is the last step before a new session appears in the sidebar.
- Confirmation also happens **on a phone-width viewport** (the mobile confirmation flow is a shipped, reviewed layout).
- Supervised runs act inside the user's repository: shell probes, commits and `guard/<runId>/<task>` tags, optional native DSH worktrees under the repository's host pool, merge targets limited to local `dev` / `main` / `master` / the default branch.
- Plugin state lives under `$DSH_HOME/dsh-context-redline/`; frozen contracts live in `docs/` (12 user guide, 13 migration, 14 prompt boundaries, 15 carrier lifecycle, 16 goal guard, 17 supervisor, 18 defect register, 19–20 diagnostics, 21–22 guard upgrade, 23–24 worktree and merge, 25 file layout).
- **Bilingual by convention:** English-primary documentation with a Chinese mirror (`README.md` / `README.zh.md`), and UI copy from `locale/en.json` + `locale/zh.json`. The maintainer reads Chinese first.

## Capabilities and Constraints

**Confirmed capability (shipped or implemented on this branch):**

- Full durable-text inspection; local edit of user messages, injected/skill material, migration copies and paired tool results; reversible delete per identity.
- Read-only context checkup: capacity pressure, large plain-text blocks, exact duplicates, tool-result share, omitted images, migration blockers — each with evidence and source identity; per-item keep / do-not-migrate / dismiss / undo, decided only by an explicit human choice.
- Migration to a **zero-history ordinary session** (L0) with its own model and reasoning effort, plus an optional short anchor delivered either as first-message bookends or as a per-request runtime rule.
- **Anchored conversation** without migration: a task plus a frozen snapshot of goal, acceptance criteria and discipline.
- **Supervised run (L2, the product path):** frozen card, `tasks.json` as the single source of truth, plugin-run probes, a six-check deterministic task gate, milestone and final acceptance judged by a strong model (primary + fallback), optional visual witness, strict mode, pre-flight lights, milestones, rollback, native worktree support, human-confirmed local merge, verbatim result return, and three-state crash recovery.
- Child-session guarding, executor fallback switching, and the frozen goal card declared once as a prompt section, so it survives compaction without a per-turn state block. (A per-turn bypass evaluator, Side-Eval, existed on the v4.0 line and was deleted before release; it is never claimed here.)

**Hard constraints (must not be relaxed by a design or product decision):**

- Supported host: DSH <!-- dsh-range:start -->`>=0.2.3-alpha.4 <0.4.0-0`<!-- dsh-range:end -->; Node `^24.22.3 || >=26.13.1`. DSH `0.4.0` and its prereleases are excluded.
- Never modify DSH source, the preset-owned system prompt, or tool definitions; guard context stays a reviewed runtime-context layer.
- Never rewrite, delete or truncate the source session log; read it only through public session-query services.
- The plugin itself never runs `push`, `tag`, `publish`, `reset`, `clean`, `branch -D` or `worktree remove`, and never deletes a branch or worktree for the user.
- Strict mode is opt-in per run and off by default; the blocking path exists only in a supervised run with strict mode ticked.
- File, file-ref and generic attachment migration is **not implemented**: it refuses rather than dropping content silently. Pure-image messages create no fabricated paragraphs.
- Restoration never guesses: recovery has three outcomes — exists / absent / unknown — and retries only on definite absence.

**Explicitly not claimed** (do not invent these in copy, UI or docs):

- No health score, no quality verdict, no billing-savings figure; `unknown` is never rendered as `0`; a skipped check is grey, never green.
- No exactly-once delivery guarantee beyond lock-scoped idempotence and recovery.
- No production acceptance: the v4.0 / v4.1 work on this branch is unreleased, unpushed, and has **not** been restarted in production `dsh web` or accepted visually by a human. A production restart is always the human's action, never the agent's.

## Brand Commitments

- **Names:** `dsh-context-redline` on npm; **Context Redline** in English, **上下文批改** in Chinese. The Chinese name is the primary label in the zh locale.
- **Voice:** mechanism-first, precise, explicitly bounded. Limits are stated as facts ("not implemented", "off by default", "unreleased") rather than softened. Failures stay observable and actionable — never collapsed into generic copy.
- **Language parity:** every user-facing doc exists in English and Chinese; UI strings live in both locale files, never hardcoded.
- **Licensing and provenance:** MIT for the plugin while preserving Apache-2.0 portions of the upstream `dsh-context`; `NOTICE`, `LICENSE-Apache-2.0` and `UPSTREAM.md` record the modification history and must be preserved.
- **Distribution:** a community plugin published on npm, honest about its dependency on an unreleased DSH line.

## Evidence on Hand

- **Contracts:** `docs/` — 14 numbered specification and handoff documents, including the user guide (`docs/12`) and the frozen specs for migration, goal guard, supervisor, diagnostics, worktree/merge and file layout.
- **Change evidence:** `CHANGELOG.md` (detailed, version-by-version), git history on `dev`, and the defect register `docs/18`.
- **Automated proof:** `tests/` (host, channel, client-logic, client-ui, edit projects), plus gate scripts (`check-docs`, `check-workflows`, `namespace-contract`, `css-closure`, `i18n-orphans`, `check-package`, `release-check`, `demo/check-*`).
- **Visuals:** `assets/overview.png`, `assets/carrier-confirm.png`, `assets/mobile-confirm.png`, plus a runnable interactive demo (`demo/redline-panel.html`, `demo/redline-panel.standalone.html`, `demo/serve.py`). The README labels these as demo captures, not production session data.
- **Absences future work must not fabricate:** no real-session screenshots, no customers, testimonials, case studies or benchmarks, no production acceptance record, no published v4.x release.

## Product Principles

1. **The confirmed text is the only authority.** Everything else in the product — diagnostics, suggestions, judge verdicts, pre-flight lights — is a proposal with evidence attached.
2. **Deterministic where it counts, model-led only where judgement belongs.** The plugin runs the probes and makes the commits; a model may judge, never execute or sign off on a swapped goal.
3. **Never rewrite history.** Inspection is read-only, redlining is local and reversible, and an unaccepted suggestion has no effect on delivery.
4. **Autonomy is bought with evidence, not asserted.** Autonomy may rise only to the level where the human can still merge the result without reading every turn.
5. **Boundary honesty over polish.** Every limit is documented, a skipped check is visibly skipped, and an unknown is never dressed as a zero.

## Accessibility & Inclusion

No formal accessibility standard has been adopted for the plugin UI. Established, evidenced needs that future work must keep:

- **Phone-width confirmation** is a real usage scene; the confirmation dialog must stay operable and legible at mobile width.
- **Keyboard dismissal** — Escape closes the modal layer (`escapeClose`); focus and scroll behaviour inside the modal are part of the contract.
- **Bilingual copy** is baseline inclusion for this product, not a nice-to-have: no hardcoded user-facing string, and Chinese copy is first-class.
