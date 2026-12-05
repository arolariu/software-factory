import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

const e2eEntry = {
  name: 'factory-desktop-e2e-entry',
  transformIndexHtml: {
    order: 'pre' as const,
    handler(html: string) {
      return html.replace('/main.ts', '/desktop-e2e.ts');
    },
  },
};

export default defineConfig({
  root: fileURLToPath(new URL('./src/web/', import.meta.url)),
  publicDir: false,
  plugins: [e2eEntry, svelte()],
  build: {
    outDir: fileURLToPath(new URL('./dist/web/', import.meta.url)),
    emptyOutDir: true,
  },
});
