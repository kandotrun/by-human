import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const file = name => readFile(join(process.env.BY_HUMAN_FIXTURE_DIR, name), 'utf8');
const calls = async () => (await file('calls')).split('\n').filter(line => line.includes('tools/call')).length;

test('owner delegates and approves exactly the displayed MCP operation', async ({ page }) => {
  test.setTimeout(60000);
  const client = await page.context().newCDPSession(page);
  await client.send('WebAuthn.enable');
  await client.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const send = async () => {
    await page.locator('#message').fill('メモの確認');
    await click('送信');
    await expect(page.locator('#stop')).toBeVisible();
    await expect(page.locator('#mcp-wait')).toBeVisible();
  };
  const settled = async () => {
    await expect(page.locator('#stop')).toBeHidden();
    await expect(page.locator('#mcp-wait')).toBeHidden();
  };
  await page.goto('http://localhost:43219');
  await page.locator('#server-token').fill('by-human-web-contract-test-token-2026');
  await click('ログイン');
  await page.locator('#new-chat').click();
  await expect(page.locator('#mcp-settings')).toBeVisible();
  let release;
  const delay = new Promise(resolve => { release = resolve; });
  let started;
  const held = new Promise(resolve => { started = resolve; });
  await page.route('**/v1/passgrant', async route => {
    const response = await route.fetch();
    started();
    await delay;
    await route.fulfill({ response });
  }, { times: 1 });
  await click('MCP');
  await held;
  await page.locator('#mcp-close').click();
  await click('MCP');
  await expect(page.getByLabel('登録コード')).toBeVisible();
  const late = page.waitForResponse('**/v1/passgrant');
  release();
  await late;
  await page.getByLabel('登録コード').fill('a'.repeat(64));
  await click('パスキーを登録');
  const select = page.locator('#mcp-content select');
  await select.selectOption('step');
  await click('パスキーで委任');
  await expect(page.locator('#mcp-dialog')).toBeHidden();
  await send();
  await click('承認待ちの操作を確認');
  await expect(page.locator('#mcp-content')).toContainText('notes / "preview_note"');
  const shown = await page.locator('#mcp-content pre').textContent();
  expect(shown).toContain('9007199254740993');
  expect(shown).toContain('春の予定 🌸');
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    expect(await page.locator('#mcp-dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (process.env.MCP_SCREENSHOTS) await page.screenshot({ path: join(process.env.MCP_SCREENSHOTS, width + '.png') });
  }
  expect(await calls()).toBe(0);
  await click('パスキーで承認');
  await settled();
  expect(await file('calls.args')).toBe(shown);
  expect(await calls()).toBe(1);

  await send();
  await click('承認待ちの操作を確認');
  await click('拒否');
  await settled();
  await send();
  await click('停止');
  await settled();
  await expect(page.getByRole('button', { name: '実行記録を確認', exact: true })).toHaveCount(0);
  await send();
  await click('MCP');
  await click('委任を取り消す');
  await settled();
  expect(await calls()).toBe(1);

  await page.locator('#message').fill('メモの確認');
  await click('送信');
  await expect(page.getByText(/操作の許可を確認できなかった/)).toHaveCount(3);
  expect(await calls()).toBe(1);

  await click('MCP');
  await select.selectOption('allow');
  await click('パスキーで委任');
  await expect(page.locator('#mcp-dialog')).toBeHidden();
  await page.locator('#message').fill('メモの確認');
  await click('送信');
  await expect.poll(calls).toBe(2);
  await settled();
});
