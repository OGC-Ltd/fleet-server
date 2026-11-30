import { defineConfig } from 'vitest/config'
import { resolve } from 'path'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    // The committed placeholder template, so `npm test` runs on a clean
    // checkout. config/env.ts exits the process when a required key is
    // missing, which used to kill most suites at import.
    env: { DOTENV_CONFIG_PATH: '.env.example', NODE_ENV: 'test' },
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      exclude: [
        'src/index.ts',
        'src/config/**',
        'src/core/types/**',
      ],
      thresholds: { lines: 70, functions: 70, branches: 60 },
    },
    // Separate pools prevent module-mock bleed between test files
    pool: 'forks',
    // The defaults (5 s a test, 10 s a hook) are too tight for the full suite
    // on a loaded machine: a test's first fresh import of a module graph
    // (vi.resetModules + import) alone ran past 5 s with two suites side by
    // side, failing tests that pass alone. A real hang still fails, later.
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
  resolve: {
    alias: { '@': resolve(import.meta.dirname, './src') },
  },
})
