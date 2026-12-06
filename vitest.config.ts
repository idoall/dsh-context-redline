import { availableParallelism } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { defineConfig } from 'vitest/config'
import {
  boundedIntegrationWorkers,
  ENV_INSPECTING,
  FAST_TEST_TIMEOUT_MS,
  INTEGRATION_TEST_TIMEOUT_MS,
  isInspecting,
  scaledTimeout,
} from './tests/shared/test-budget.ts'

// The alpha.4 primitives package root is the empty Host entry and its
// `./client` dist is a browser module-loader wrapper (`window.__ModuleLoader__`).
// Vitest runs neither, so both spellings point at the package's source entry —
// the same substitution the upstream guide prescribes for tests.
const requireFromHere = createRequire(import.meta.url)
const primitivesRoot = dirname(requireFromHere.resolve('@deepseek-ai/dsh-client-ui-primitives/package.json'))
const primitivesClientSource = join(primitivesRoot, 'src/client/index.ts')
const PRIMITIVES_ALIAS = [
  { find: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/, replacement: primitivesClientSource },
  { find: /^@deepseek-ai\/dsh-client-ui-primitives$/, replacement: primitivesClientSource },
]

// Specs import src/ directly (never the built lib/ artifacts), so the suite
// runs with no build step.
//
// Project lanes:
//   edit    — OUR pure-logic guardrails. Imports only `src/redline/**` and
//             `src/shared/**` (plus `node:assert` and a few read-only `node:fs`
//             reads): no DOM, no React, no subprocesses. Must always be green.
//   channel — OUR route-level guardrails. Captures the exact Fetch route the
//             Host half registers and calls it through the real RPC envelope.
//             Allowed to import `src/host/redline-channel.ts`; never `src/client/**`.
//             This is the heavy lane: 27 of its files fork real `git`.
//   client-ui — OUR editing UI rendered with real React in jsdom (the demo's
//             four confirmed behaviours: which action a row gets, the single
//             `已改（本地）` marker, the inline editor's full-text prefill, and the
//             advanced switch). Gated, unlike upstream's `client` lane.
//   client-logic — OUR client-half logic that is testable without a browser
//             (the channel transport that the panel's rows call). Imports
//             `src/client/**` + `src/shared/**`; never `src/host/**`. Runs in
//             plain node with a stubbed `fetch` — no jsdom, no React.
//   host    — upstream's own lane (fold/projection). Environment-dependent feed;
//             NOT a gate, but run it once whenever an upstream file is touched.
//   client  — upstream's own lane (React components, jsdom). NOT a gate.
//   spike   — decision support for an unimplemented design option (a carrier
//             session seeded with the edited context). Exercises the real
//             `@deepseek-ai/dsh-session` seed boundary; owns no src/ module, so
//             it is NOT a gate lane. Promote or delete it with the decision.
//
// A new test directory needs its own project here, or `vitest run <dir>`
// reports "no test files found".
//
// ── Time budget: two classes, never one number ──────────────────────────────
//
// `df82f2d` raised every lane to 30s to stop the real-git fixtures in
// `tests/channel/requirements-merge.spec.ts` from being aborted under 170-file
// parallelism. That fixed the abort but taxed every millisecond-level unit test
// with a 30s blind spot: a dead loop or a never-resolved promise took 30s to
// report instead of 5s, and a genuine performance regression became invisible.
//
// So the budget is layered by RESOURCE SHAPE, not by convenience:
//   · FAST (5s local / 10s CI / 300s debug) — pure memory: edit, client-ui,
//     client-logic, host, client. No subprocess, no real disk git.
//   · INTEGRATION (15s local / 30s CI / 300s debug) — real child processes and
//     real temporary repositories: channel (27 files that fork `git`) and spike
//     (the real session seed boundary).
//
// The numbers, the scaling factor and the debugger detection live in ONE place:
// `tests/shared/test-budget.ts`. Read that file before changing anything here —
// a literal here is a copy of a fact that is already owned there.
// (The import above carries the real `.ts` extension because this config is
// loaded natively; `allowImportingTsExtensions` in tsconfig.json exists for it.)
//
// `TEST_TIMEOUT_SCALE=2` (any finite positive number) scales both classes for an
// unusually slow machine; `CI=true` already doubles them; `VITEST_MAX_WORKERS`
// overrides the bounded worker count. A timeout is not an assertion: raising one
// only stops load-dependent aborts, every expectation still has to hold.
// A fork worker does not inherit the parent's `execArgv` (measured: a custom
// `--max-old-space-size` never reaches the worker), and `vitest --inspect` puts
// the flag in `process.argv` rather than `execArgv`. Combining both once here —
// in the process that actually carries the flag — and publishing the result to
// workers ensures both `testTimeout` and spec-internal poll helpers see it.
const PROCESS_ARGS = [...process.execArgv, ...process.argv]
const FAST = scaledTimeout(FAST_TEST_TIMEOUT_MS, { execArgv: PROCESS_ARGS })
const INTEGRATION = scaledTimeout(INTEGRATION_TEST_TIMEOUT_MS, { execArgv: PROCESS_ARGS })
const INSPECTING = isInspecting(PROCESS_ARGS, process.env.NODE_OPTIONS ?? '')

export default defineConfig({
  resolve: { alias: PRIMITIVES_ALIAS },
  test: {
    // Strict by default: a lane added without a class gets FAST, not a silent 30s.
    testTimeout: FAST,
    // Real `git` fixtures fork per call; unbounded workers turn parallelism into
    // a fork storm on slow disks and 2-4 vCPU runners. The bound lives in the
    // budget module (cpu/2, capped, overridable).
    maxWorkers: boundedIntegrationWorkers(availableParallelism()),
    env: INSPECTING ? { [ENV_INSPECTING]: '1' } : {},
    reporters: ['dot'],
    projects: [
      {
        test: {
          name: 'edit',
          testTimeout: FAST,
          include: ['tests/edit/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'channel',
          testTimeout: INTEGRATION,
          include: ['tests/channel/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        logLevel: 'error',
        test: {
          name: 'client-ui',
          testTimeout: FAST,
          include: ['tests/client-ui/**/*.spec.ts', 'tests/client-ui/**/*.spec.tsx'],
          environment: 'jsdom',
          setupFiles: ['tests/client/setup.ts'],
          alias: PRIMITIVES_ALIAS,
          server: {
            deps: {
              // The primitives dist imports .module.css; inlining lets vite
              // transform it (externalized Node ESM would reject the .css).
              inline: ['@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-primitives/client'],
            },
          },
        },
      },
      {
        test: {
          name: 'client-logic',
          testTimeout: FAST,
          include: ['tests/client-logic/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'host',
          testTimeout: FAST,
          include: ['tests/host/**/*.spec.ts', 'tests/shared/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'spike',
          testTimeout: INTEGRATION,
          include: ['tests/spike/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        // The inlined primitives dist references a sourcemap it does not ship;
        // vite's warning is noise, so the client lane logs errors only.
        logLevel: 'error',
        test: {
          name: 'client',
          testTimeout: FAST,
          include: ['tests/client/**/*.spec.ts', 'tests/client/**/*.spec.tsx'],
          environment: 'jsdom',
          setupFiles: ['tests/client/setup.ts'],
          alias: PRIMITIVES_ALIAS,
          server: {
            deps: {
              // The primitives dist imports .module.css; inlining lets vite
              // transform it (externalized Node ESM would reject the .css).
              inline: ['@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-primitives/client'],
            },
          },
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.d.ts', 'src/shared/types.ts'],
      reporter: ['text', 'html'],
      reportsDirectory: './coverage',
    },
  },
})
