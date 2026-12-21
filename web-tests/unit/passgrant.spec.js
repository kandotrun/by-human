import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

// Pure browser-module contracts for server/web/passgrant.js; no Rust fixture or database needed.
const source = await readFile(new URL('../../server/web/passgrant.js', import.meta.url), 'utf8');

test.beforeEach(async ({ page }) => {
  await page.setContent(`
    <button id="mcp-settings" type="button" hidden>MCP</button>
    <button id="mcp-wait" type="button" hidden>承認待ちの操作を確認</button>
    <dialog id="mcp-dialog" aria-labelledby="mcp-title">
      <div>
        <h2 id="mcp-title">MCP の権限</h2>
        <button id="mcp-close" type="button">×</button>
        <div id="mcp-content"></div>
        <p id="mcp-error"></p>
      </div>
    </dialog>
  `);
  await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    window.passgrantModule = await import(url);
  }, source);
});

test('closing and reopening the dialog during a pending action clears inert and busy state', async ({ page }) => {
  const result = await page.evaluate(async () => {
    let releaseFirstRevoke;
    let revokeCount = 0;
    const status = {
      credential: 'AQID',
      rp: 'localhost',
      tools: [{ scope: 'notes:read', server: 'notes', tool: 'read' }],
      grant: { scopes: ['notes:read'], stepUpScopes: [], expiresAt: 2_000_000_000 },
      pending: null,
    };
    const api = async (_path, { body }) => {
      if (body.op === 'status') return status;
      if (body.op === 'revoke') {
        revokeCount += 1;
        if (revokeCount === 1) {
          return new Promise(resolve => { releaseFirstRevoke = resolve; });
        }
        return {};
      }
      throw new Error('unexpected op ' + body.op);
    };

    const controller = window.passgrantModule.passgrant(api, () => null);
    const settings = document.getElementById('mcp-settings');
    const dialog = document.getElementById('mcp-dialog');
    const panel = document.getElementById('mcp-content');
    const close = document.getElementById('mcp-close');
    settings.hidden = false;

    // 1. Open dialog and start revoke (stays pending).
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    const firstRevokeButton = [...panel.querySelectorAll('button')].find(b => b.textContent === '委任を取り消す');
    const firstButtonType = firstRevokeButton.getAttribute('type');
    firstRevokeButton.click();
    await new Promise(r => setTimeout(r, 20));
    const inertWhilePending = panel.inert;

    // 2. Close the dialog while revoke #1 is still in flight, then reopen it.
    close.click();
    await new Promise(r => setTimeout(r, 20));
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    const inertAfterReopen = panel.inert;

    // 3. Trigger revoke #2 from the reopened dialog while revoke #1 is still pending.
    const secondRevokeButton = [...panel.querySelectorAll('button')].find(b => b.textContent === '委任を取り消す');
    secondRevokeButton.click();
    await new Promise(r => setTimeout(r, 20));
    const dialogOpenAfterSecondRevoke = dialog.open;

    // Finish abandoned revoke #1 after reopen.
    releaseFirstRevoke?.({});
    await new Promise(r => setTimeout(r, 20));

    controller.reset();
    return {
      firstButtonType,
      inertWhilePending,
      inertAfterReopen,
      revokeCount,
      dialogOpenAfterSecondRevoke,
    };
  });

  expect(result.firstButtonType).toBe('button');
  expect(result.inertWhilePending).toBe(true);
  expect(result.inertAfterReopen).toBe(false);
  expect(result.revokeCount).toBe(2);
  expect(result.dialogOpenAfterSecondRevoke).toBe(false);
});

test('a stale abandoned action settling never unlocks a newer in-flight action', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const resolvers = [];
    const status = {
      credential: 'AQID',
      rp: 'localhost',
      tools: [{ scope: 'notes:read', server: 'notes', tool: 'read' }],
      grant: { scopes: ['notes:read'], stepUpScopes: [], expiresAt: 2_000_000_000 },
      pending: null,
    };
    const api = async (_path, { body }) => {
      if (body.op === 'status') return status;
      if (body.op === 'revoke') {
        return new Promise(resolve => { resolvers.push(resolve); });
      }
      throw new Error('unexpected op ' + body.op);
    };

    const controller = window.passgrantModule.passgrant(api, () => null);
    const settings = document.getElementById('mcp-settings');
    const dialog = document.getElementById('mcp-dialog');
    const panel = document.getElementById('mcp-content');
    const close = document.getElementById('mcp-close');
    settings.hidden = false;

    // Start revoke #1, close, reopen, and start revoke #2.
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    [...panel.querySelectorAll('button')].find(b => b.textContent === '委任を取り消す').click();
    await new Promise(r => setTimeout(r, 20));
    close.click();
    await new Promise(r => setTimeout(r, 20));
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    const btn2 = [...panel.querySelectorAll('button')].find(b => b.textContent === '委任を取り消す');
    btn2.click();
    await new Promise(r => setTimeout(r, 20));

    // Settle abandoned revoke #1 while revoke #2 is still in flight.
    resolvers[0]({});
    await new Promise(r => setTimeout(r, 20));
    const inertWhileSecondStillPending = panel.inert;
    const dialogStillOpen = dialog.open;

    // Clicking again while revoke #2 is in flight must not start revoke #3.
    btn2.click();
    await new Promise(r => setTimeout(r, 20));
    const countWhileSecondPending = resolvers.length;

    // Now finish revoke #2 cleanly.
    resolvers[1]({});
    await new Promise(r => setTimeout(r, 20));
    const inertAfterSecondDone = panel.inert;
    const dialogClosedAfterSecondDone = !dialog.open;

    controller.reset();
    return {
      inertWhileSecondStillPending,
      dialogStillOpen,
      countWhileSecondPending,
      inertAfterSecondDone,
      dialogClosedAfterSecondDone,
    };
  });

  expect(result.inertWhileSecondStillPending).toBe(true);
  expect(result.dialogStillOpen).toBe(true);
  expect(result.countWhileSecondPending).toBe(2);
  expect(result.inertAfterSecondDone).toBe(false);
  expect(result.dialogClosedAfterSecondDone).toBe(true);
});
