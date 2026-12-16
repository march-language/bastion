import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4101';

export default defineConfig({
  testDir: './bastion-tests',
  use: { baseURL },
  webServer: {
    command: 'sh server/bastion.sh',
    url: `${baseURL}/health`,
    timeout: 180_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
  },
});
