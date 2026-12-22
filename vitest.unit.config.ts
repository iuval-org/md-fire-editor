import { configDefaults, defineConfig, mergeConfig } from 'vitest/config'
import base from './vitest.config.ts'

/**
 * The unit suite: every `tests/*.test.ts(x)` that needs nothing but Node.
 *
 * Discovery, not a file list. `package.json` used to name ~100 files by hand,
 * which is how `versioned-secrets.test.ts` (a security check) and the quick
 * switcher's two suites ended up written but never run. A new unit test now
 * joins `npm test` the moment it lands.
 *
 * The emulator suites keep the base config: each names its own file in its own
 * npm script, and an `exclude` here would filter that named file back out.
 */
export default mergeConfig(
  base,
  defineConfig({
    test: {
      exclude: [
        ...configDefaults.exclude,
        // Firebase emulators (firestore/auth). Each has its own npm script.
        'tests/**/*.integration.test.ts',
        'tests/agent.test.ts',
        'tests/firestore.rules.test.ts',
        'tests/vault-cli.test.ts',
        // Harnesses that measure instead of asserting: the numbers move with
        // the machine, so they are run by hand (`bench:sync`, the probe).
        'tests/memory.probe.test.tsx',
        'tests/sync.bench.test.ts',
      ],
    },
  })
)
