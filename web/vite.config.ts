import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
  },
});
