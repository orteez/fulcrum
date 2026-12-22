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
      { find: /^@fulcrum\/ingest$/, replacement: path.join(root, 'packages/ingest/src/index.ts') },
    ],
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.{ts,tsx}'],
    testTimeout: 30000,
    // beforeAll hooks seed a full synthetic dataset (~10 s idle, 25 s+ on a loaded CI runner or when several vitest
    // workers seed at once); a 30 s cap flaked under load. Sanity bound only, not a performance assertion.
    hookTimeout: 120000,
  },
});
