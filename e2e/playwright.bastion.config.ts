import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4101';

export default defineConfig({
  testDir: './bastion-tests',
  // Every test shares one server, and the PWA tests change its state.
  workers: 1,
  use: { baseURL },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'webkit', use: { browserName: 'webkit' }, testMatch: 'pwa.spec.ts' },
  ],
  webServer: {
    command: 'sh server/bastion.sh',
    url: `${baseURL}/health`,
    timeout: 180_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
  },
});
