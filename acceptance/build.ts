import { execSync } from 'node:child_process';

/** Builds the app into acceptance/.build. If the build tool changes, change it here. */
export default function build(): void {
  execSync('npx vite build --outDir acceptance/.build --emptyOutDir', {
    cwd: new URL('..', import.meta.url),
    stdio: ['ignore', 'ignore', 'inherit'],
    // Made up, and they win over a real .env, so no test can reach the live project.
    env: { ...process.env, VITE_SUPABASE_URL: 'http://localhost:59999', VITE_SUPABASE_ANON_KEY: 'acceptance' },
  });
}
