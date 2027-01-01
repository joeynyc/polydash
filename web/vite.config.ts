import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Writes `.br` and `.gz` siblings for built JS/CSS; server/contentEncoding.ts serves them. */
function precompressAssets(): Plugin {
  const brotli = promisify(zlib.brotliCompress);
  const gzip = promisify(zlib.gzip);
  return {
    name: 'precompress-assets',
    apply: 'build',
    async writeBundle({ dir }, bundle) {
      const files = Object.keys(bundle).filter((name) => /\.(?:js|css)$/.test(name));
      await Promise.all(
        files.map(async (name) => {
          const file = path.join(dir!, name);
          const source = await readFile(file);
          await Promise.all([
            writeFile(`${file}.br`, await brotli(source)),
            writeFile(`${file}.gz`, await gzip(source, { level: 9 })),
          ]);
        }),
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), precompressAssets()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@shared': path.resolve(__dirname, '../shared'),
    },
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:5555',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:5555',
        ws: true,
        changeOrigin: false,
      },
      '/llms.txt': {
        target: 'http://127.0.0.1:5555',
        changeOrigin: false,
      },
      '/llms-full.txt': {
        target: 'http://127.0.0.1:5555',
        changeOrigin: false,
      },
      '/AGENTS.md': {
        target: 'http://127.0.0.1:5555',
        changeOrigin: false,
      },
      '/.well-known': {
        target: 'http://127.0.0.1:5555',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      output: {
        // One chunk for libraries; otherwise every shared icon becomes its own 0.3 kB request.
        manualChunks: (id) => (id.includes('node_modules') ? 'vendor' : undefined),
      },
    },
  },
});
