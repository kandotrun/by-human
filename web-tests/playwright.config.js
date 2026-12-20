import { defineConfig } from '@playwright/test';

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.BY_HUMAN_FIXTURE_DIR ??= join(tmpdir(), 'by-human-' + randomUUID());

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: 'http://127.0.0.1:43219',
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'cargo build --locked -p by-human --features mcp-test-fixture --bin by-human-mcp-fixture && cargo run --locked -p by-human --features web-test-fixture --bin by-human-web-fixture',
    cwd: '..',
    url: 'http://127.0.0.1:43219/health',
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
});
