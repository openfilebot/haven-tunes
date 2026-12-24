import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: './',
  plugins: [react()],
  // The haven-aol SDK ships as a sibling checkout consumed via tsconfig
  // paths; vite needs explicit aliases for the same targets (specific
  // subpaths first), matching haven-dapp's vitest config.
  resolve: {
    alias: {
      'haven-aol/stream-player': resolve(rootDir, '../haven-aol/packages/typescript/src/stream-player.ts'),
      'haven-aol/stream': resolve(rootDir, '../haven-aol/packages/typescript/src/stream.ts'),
      'haven-aol': resolve(rootDir, '../haven-aol/packages/typescript/src/index.ts'),
    },
  },
  define: {
    global: 'globalThis',
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
