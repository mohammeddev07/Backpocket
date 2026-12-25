import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { VitePWA } from 'vite-plugin-pwa';
import { appVersion } from './scripts/app-version.ts';

export default defineConfig({
  // GitHub Pages serves the repo under /Backpocket/; Cloudflare Pages (CF_PAGES
  // is set in its builds) serves from the domain root. The manifest and share
  // target use relative paths, so they keep working under either base.
  base: process.env.CF_PAGES ? '/' : '/Backpocket/',
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  resolve: {
    alias: {
      // Prompts, schemas and limits shared with the Deno Edge Function.
      '@shared': fileURLToPath(new URL('./supabase/functions/_shared', import.meta.url)),
    },
  },
  build: {
    // The app plus three static pages; hosts serve 404.html for any missing path.
    rolldownOptions: { input: ['index.html', 'privacy.html', 'iphone.html', '404.html'] },
  },
  plugins: [
    {
      // Cloudflare Pages and GitHub Pages both serve /iphone and /privacy
      // without .html; mirror that in local dev and preview servers.
      name: 'clean-static-urls',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url) req.url = req.url.replace(/^((?:\/Backpocket)?\/(?:iphone|privacy))(\?.*)?$/, '$1.html$2');
          next();
        });
      },
      configurePreviewServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url) req.url = req.url.replace(/^((?:\/Backpocket)?\/(?:iphone|privacy))(\?.*)?$/, '$1.html$2');
          next();
        });
      },
    },
    VitePWA({
      // Hand-written worker (src/sw.ts -> dist/sw.js, same URL as v1 so existing
      // registrations update in place). The plugin only injects the list of
      // hashed build files into self.__WB_MANIFEST; the worker doesn't use
      // Workbox at runtime, so its cache names and cleanup rules stay ours.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      // public/manifest.webmanifest is served as-is: its filename, id,
      // start_url, scope and share_target must not change.
      manifest: false,
      injectRegister: false,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,png,svg,webmanifest}'],
      },
      devOptions: { enabled: false },
    }),
  ],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'supabase/functions/_shared/**/*.test.ts', 'supabase/functions/_server/**/*.test.ts', 'supabase/tests/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
});
