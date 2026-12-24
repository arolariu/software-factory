import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sveltekit({
    files: { src: 'src/web' },
    appDir: 'assets',
    version: { pollInterval: 0 },
    adapter: adapter({ pages: 'dist/web', assets: 'dist/web', fallback: 'index.html' }),
  })],
});
