import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * Tests resolve `@fulcrum/*` to package SOURCE, never to a prebuilt `dist/`. A fresh clone therefore
 * runs `pnpm test` without a build, and a stale `dist/` can never make the suite silently test old code.
 * (`pnpm eval`, the Docker image and `pnpm dev` still consume built output; see AGENTS.md "Workflow".)
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@fulcrum\/core$/, replacement: path.join(root, 'packages/core/src/index.ts') },
      { find: /^@fulcrum\/engine$/, replacement: path.join(root, 'packages/engine/src/index.ts') },
      { find: /^@fulcrum\/api$/, replacement: path.join(root, 'packages/api/src/exports.ts') },
    ],
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.{ts,tsx}'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
