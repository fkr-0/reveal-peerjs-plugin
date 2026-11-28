// Offline transport/logic suite: no HTTP server, signaling, or browser required.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '../e2e',
  testMatch: ['peernet-transport.spec.js', 'networking-logic.spec.js'],
  workers: 1,
  reporter: 'line',
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
