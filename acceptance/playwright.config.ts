import { defineConfig, devices } from '@playwright/test';

// What must be true before the UX work counts as done.
//   fnm exec --using=22 npx playwright test -c acceptance --project=phone --project=desktop
//   fnm exec --using=22 npx playwright test -c acceptance --project=speed    (on its own: load skews it)
// It runs against a production build, because effects and the service worker differ in dev.
export default defineConfig({
  testDir: '.',
  globalSetup: './build.ts',
  outputDir: '../test-results/acceptance',
  reporter: [['list']],
  timeout: 60_000,
  fullyParallel: true,
  workers: 4,
  use: { channel: 'chrome', locale: 'en-US', timezoneId: 'UTC', actionTimeout: 8_000, navigationTimeout: 8_000 },
  projects: [
    { name: 'phone', testMatch: ['flows.spec.ts', 'connection.spec.ts'], use: { ...devices['Pixel 7'], channel: 'chrome' } },
    { name: 'desktop', testMatch: ['flows.spec.ts', 'golden.spec.ts'], use: { viewport: { width: 1440, height: 900 } } },
    { name: 'speed', testMatch: 'speed.spec.ts', use: { ...devices['Pixel 7'], channel: 'chrome' } },
  ],
});
