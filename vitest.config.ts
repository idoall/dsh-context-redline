import { defineConfig } from 'vitest/config'

// Specs import src/ directly (never the built lib/ artifacts), so the suite
// runs with no build step.
//
// Project lanes:
//   edit    — OUR pure-logic guardrails. Imports only `src/redline/**` and
//             `src/shared/**`: no `node:*`, no DOM, no React. Must always be green.
//   channel — OUR route-level guardrails. Captures the exact Fetch route the
//             Host half registers and calls it through the real RPC envelope.
//             Allowed to import `src/host/redline-channel.ts`; never `src/client/**`.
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

// Vitest's 5s default aborts the heavy real-git fixtures in
// `tests/channel/requirements-merge.spec.ts` (real `mkdtemp` repos, real
// `git worktree add`, PATH shims) once 170+ files run in parallel: the suite
// then fails 0-2 tests per run with a timeout, never with a wrong expectation.
//
// A timeout is not an assertion. Raising it only stops load-dependent aborts —
// every expectation still has to hold, so no guard is weakened. The same spec
// passes alone at the default, which is what proves this was load, not logic.
// Set on the root AND on each lane: a project's `test` block is resolved per
// lane, so inheriting from the root alone is not guaranteed.
const TEST_TIMEOUT_MS = 30_000

export default defineConfig({
  test: {
    testTimeout: TEST_TIMEOUT_MS,
    reporters: ['dot'],
    projects: [
      {
        test: {
          name: 'edit',
          testTimeout: TEST_TIMEOUT_MS,
          include: ['tests/edit/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'channel',
          testTimeout: TEST_TIMEOUT_MS,
          include: ['tests/channel/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        logLevel: 'error',
        test: {
          name: 'client-ui',
          testTimeout: TEST_TIMEOUT_MS,
          include: ['tests/client-ui/**/*.spec.ts', 'tests/client-ui/**/*.spec.tsx'],
          environment: 'jsdom',
          setupFiles: ['tests/client/setup.ts'],
          server: {
            deps: {
              // The primitives dist imports .module.css; inlining lets vite
              // transform it (externalized Node ESM would reject the .css).
              inline: ['@deepseek-ai/dsh-client-ui-primitives'],
            },
          },
        },
      },
      {
        test: {
          name: 'client-logic',
          testTimeout: TEST_TIMEOUT_MS,
          include: ['tests/client-logic/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'host',
          testTimeout: TEST_TIMEOUT_MS,
          include: ['tests/host/**/*.spec.ts', 'tests/shared/**/*.spec.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'spike',
          testTimeout: TEST_TIMEOUT_MS,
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
          testTimeout: TEST_TIMEOUT_MS,
          include: ['tests/client/**/*.spec.ts', 'tests/client/**/*.spec.tsx'],
          environment: 'jsdom',
          setupFiles: ['tests/client/setup.ts'],
          server: {
            deps: {
              // The primitives dist imports .module.css; inlining lets vite
              // transform it (externalized Node ESM would reject the .css).
              inline: ['@deepseek-ai/dsh-client-ui-primitives'],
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
