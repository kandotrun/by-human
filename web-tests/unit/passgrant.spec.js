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
    const revokeMandateIds = [];
    const status = {
      credential: 'AQID',
      rp: 'localhost',
      tools: [{ scope: 'notes:read', server: 'notes', tool: 'read' }],
      grant: { mandateId: 'mnd_1', scopes: ['notes:read'], stepUpScopes: [], expiresAt: 2_000_000_000 },
      pending: null,
    };
    const api = async (_path, { body }) => {
      if (body.op === 'status') return status;
      if (body.op === 'revoke') {
        revokeCount += 1;
        revokeMandateIds.push(body.mandate_id);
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
      revokeMandateIds,
      dialogOpenAfterSecondRevoke,
    };
  });

  expect(result.firstButtonType).toBe('button');
  expect(result.inertWhilePending).toBe(true);
  expect(result.inertAfterReopen).toBe(false);
  expect(result.revokeCount).toBe(2);
  expect(result.revokeMandateIds).toEqual(['mnd_1', 'mnd_1']);
  expect(result.dialogOpenAfterSecondRevoke).toBe(false);
});

test('a stale abandoned action settling never unlocks a newer in-flight action', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const resolvers = [];
    const status = {
      credential: 'AQID',
      rp: 'localhost',
      tools: [{ scope: 'notes:read', server: 'notes', tool: 'read' }],
      grant: { mandateId: 'mnd_1', scopes: ['notes:read'], stepUpScopes: [], expiresAt: 2_000_000_000 },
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

test('closing and reopening during propose, register, or decide never continues stale WebAuthn or mutations', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const encoder = new TextEncoder();
    const fakeAssertion = {
      id: 'AQID',
      response: {
        clientDataJSON: encoder.encode('{}').buffer,
        authenticatorData: new Uint8Array([1, 2, 3]).buffer,
        signature: new Uint8Array([4, 5, 6]).buffer,
      },
    };
    const fakeAttestation = {
      id: 'AQID',
      response: {
        clientDataJSON: encoder.encode('{}').buffer,
        attestationObject: new Uint8Array([7, 8, 9]).buffer,
      },
    };

    let getCalls = 0;
    let createCalls = 0;
    const getSignals = [];
    const createSignals = [];
    let releaseGet;
    let releaseCreate;
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: opts => {
          getCalls += 1;
          getSignals.push(opts.signal);
          return new Promise(resolve => { releaseGet = () => resolve(fakeAssertion); });
        },
        create: opts => {
          createCalls += 1;
          createSignals.push(opts.signal);
          return new Promise(resolve => { releaseCreate = () => resolve(fakeAttestation); });
        },
      },
    });

    const ops = [];
    let releaseRegister;
    let releasePropose;
    let mode = 'register';
    const api = async (_path, { body }) => {
      ops.push(body);
      if (body.op === 'status') {
        if (mode === 'register') {
          return { credential: null, rp: 'localhost', tools: [], grant: null, pending: null };
        }
        if (mode === 'delegate') {
          return {
            credential: 'AQID',
            rp: 'localhost',
            tools: [{ scope: 'notes:read', server: 'notes', tool: 'read' }],
            grant: { mandateId: 'mnd_old', scopes: ['notes:read'], stepUpScopes: [], expiresAt: 2_000_000_000 },
            pending: null,
          };
        }
        return {
          credential: 'AQID',
          rp: 'localhost',
          tools: [{ scope: 'notes:read', server: 'notes', tool: 'read' }],
          grant: { mandateId: 'mnd_old', scopes: [], stepUpScopes: ['notes:read'], expiresAt: 2_000_000_000 },
          pending: {
            id: 'apr_same',
            run: 'run-1',
            server: 'notes',
            tool: 'read',
            arguments: '{}',
            challenge: 'AQID',
            expires: 2_000_000_000,
          },
        };
      }
      if (body.op === 'register') {
        return new Promise(resolve => {
          releaseRegister = () => resolve({
            publicKey: { challenge: 'AQID', user: { id: 'AQID' } },
          });
        });
      }
      if (body.op === 'propose') {
        return new Promise(resolve => {
          releasePropose = () => resolve({ challenge: 'AQID' });
        });
      }
      return {};
    };

    const controller = window.passgrantModule.passgrant(api, () => 'run-1');
    const settings = document.getElementById('mcp-settings');
    const wait = document.getElementById('mcp-wait');
    const panel = document.getElementById('mcp-content');
    const close = document.getElementById('mcp-close');
    settings.hidden = false;
    wait.hidden = false;

    // (1a) Close while post('register') is pending -> resolving must NOT invoke credentials.create or save.
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    panel.querySelector('input').value = 'a'.repeat(64);
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'パスキーを登録').click();
    await new Promise(r => setTimeout(r, 20));
    close.click();
    await new Promise(r => setTimeout(r, 20));
    releaseRegister();
    await new Promise(r => setTimeout(r, 20));
    const createCallsAfterRegisterAbort = createCalls;

    // (1b) Close while credentials.create is pending -> signal aborted, resolving must NOT send save.
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    panel.querySelector('input').value = 'a'.repeat(64);
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'パスキーを登録').click();
    await new Promise(r => setTimeout(r, 20));
    releaseRegister();
    await new Promise(r => setTimeout(r, 20));
    close.click();
    await new Promise(r => setTimeout(r, 20));
    const createSignalAborted = Boolean(createSignals[0]?.aborted);
    releaseCreate();
    await new Promise(r => setTimeout(r, 20));

    // (2a) Close while post('propose') is pending -> resolving must NOT invoke credentials.get or grant.
    mode = 'delegate';
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'パスキーで委任').click();
    await new Promise(r => setTimeout(r, 20));
    close.click();
    await new Promise(r => setTimeout(r, 20));
    releasePropose();
    await new Promise(r => setTimeout(r, 20));
    const getCallsAfterProposeAbort = getCalls;

    // (2b) Close while sign() during delegate is pending -> signal aborted, resolving must NOT send grant.
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'パスキーで委任').click();
    await new Promise(r => setTimeout(r, 20));
    releasePropose();
    await new Promise(r => setTimeout(r, 20));
    close.click();
    await new Promise(r => setTimeout(r, 20));
    const delegateSignalAborted = Boolean(getSignals[0]?.aborted);
    releaseGet();
    await new Promise(r => setTimeout(r, 20));

    // (3) Close and REOPEN the SAME pending approval (p.id === 'apr_same') while earlier sign() is pending ->
    // signal aborted and stale earlier click resolving must NOT submit decide.
    mode = 'review';
    wait.click();
    await new Promise(r => setTimeout(r, 20));
    [...panel.querySelectorAll('button')].find(b => b.textContent === '拒否').click();
    await new Promise(r => setTimeout(r, 20));
    close.click();
    await new Promise(r => setTimeout(r, 20));
    wait.click();
    await new Promise(r => setTimeout(r, 20));
    const decideSignalAborted = Boolean(getSignals[1]?.aborted);
    releaseGet();
    await new Promise(r => setTimeout(r, 20));

    controller.reset();
    return {
      createCallsAfterRegisterAbort,
      createSignalAborted,
      getCallsAfterProposeAbort,
      delegateSignalAborted,
      decideSignalAborted,
      staleMutations: ops.filter(b => ['save', 'grant', 'decide'].includes(b.op)),
    };
  });

  expect(result.createCallsAfterRegisterAbort).toBe(0);
  expect(result.createSignalAborted).toBe(true);
  expect(result.getCallsAfterProposeAbort).toBe(0);
  expect(result.delegateSignalAborted).toBe(true);
  expect(result.decideSignalAborted).toBe(true);
  expect(result.staleMutations).toEqual([]);
});

test('delayed revoke carries superseded mandate_id and cannot wipe a subsequent grant', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const encoder = new TextEncoder();
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: async () => ({
          id: 'AQID',
          response: {
            clientDataJSON: encoder.encode('{}').buffer,
            authenticatorData: new Uint8Array([1, 2, 3]).buffer,
            signature: new Uint8Array([4, 5, 6]).buffer,
          },
        }),
      },
    });

    // Simulate server target-binding contract alongside the client dialog.
    let activeMandate = { mandateId: 'mnd_first', scopes: ['notes:read'], stepUpScopes: [], expiresAt: 2_000_000_000 };
    let pendingProposal = null;
    let releaseDelayedRevoke;
    let delayedRevokeOutcome = null;
    const api = async (_path, { body }) => {
      if (body.op === 'status') {
        return {
          credential: 'AQID',
          rp: 'localhost',
          tools: [{ scope: 'notes:read', server: 'notes', tool: 'read' }],
          grant: activeMandate,
          pending: null,
        };
      }
      if (body.op === 'revoke') {
        const targetId = body.mandate_id;
        return new Promise((resolve, reject) => {
          releaseDelayedRevoke = () => {
            if (activeMandate && activeMandate.mandateId !== targetId) {
              delayedRevokeOutcome = 'rejected';
              reject(new Error('409'));
              return;
            }
            activeMandate = null;
            delayedRevokeOutcome = 'revoked';
            resolve({});
          };
        });
      }
      if (body.op === 'propose') {
        pendingProposal = { challenge: 'Y2hfc2Vjb25k', mandateId: 'mnd_second' };
        return { challenge: pendingProposal.challenge };
      }
      if (body.op === 'grant') {
        if (!pendingProposal || pendingProposal.challenge !== body.challenge) {
          throw new Error('409');
        }
        activeMandate = {
          mandateId: pendingProposal.mandateId,
          scopes: ['notes:read'],
          stepUpScopes: [],
          expiresAt: 2_000_000_000,
        };
        pendingProposal = null;
        return {};
      }
      throw new Error('unexpected op ' + body.op);
    };

    const controller = window.passgrantModule.passgrant(api, () => null);
    const settings = document.getElementById('mcp-settings');
    const panel = document.getElementById('mcp-content');
    const close = document.getElementById('mcp-close');
    settings.hidden = false;

    // 1. Start revoke of mnd_first (held in flight).
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    [...panel.querySelectorAll('button')].find(b => b.textContent === '委任を取り消す').click();
    await new Promise(r => setTimeout(r, 20));

    // 2. Close, reopen, and complete a new grant (mnd_second).
    close.click();
    await new Promise(r => setTimeout(r, 20));
    settings.click();
    await new Promise(r => setTimeout(r, 20));
    [...panel.querySelectorAll('button')].find(b => b.textContent === 'パスキーで委任').click();
    await new Promise(r => setTimeout(r, 40));

    // 3. Delayed revoke for mnd_first finally arrives at the server.
    releaseDelayedRevoke();
    await new Promise(r => setTimeout(r, 20));

    controller.reset();
    return {
      activeMandateId: activeMandate?.mandateId ?? null,
      delayedRevokeOutcome,
    };
  });

  expect(result.delayedRevokeOutcome).toBe('rejected');
  expect(result.activeMandateId).toBe('mnd_second');
});
