import { test, expect } from '@playwright/test';

const STORAGE_KEY = 'vapormic_current_note';

const recordToPreview = async (page, recordMs = 1200) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^record$/i }).click();
  await expect(page.getByRole('button', { name: /finish recording/i })).toBeVisible();
  await page.waitForTimeout(recordMs);
  await page.getByRole('button', { name: /finish recording/i }).click();
  await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();
};

const seedStoredNote = async (page, value) => {
  await page.addInitScript(
    ({ key, val }) => {
      window.sessionStorage.setItem(key, val);
    },
    { key: STORAGE_KEY, val: value }
  );
};

test.describe('Mocked UI error states, guards, storage & route races (UI-only)', () => {
  test('upload HTTP errors (400, 413, 415, 429, 500, 502, 503, 504), network error, and malformed 201 preserve preview', async ({
    page
  }) => {
    const cases = [
      {
        label: '400',
        respond: (route) =>
          route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Audio file cannot be empty' })
          }),
        match: /cannot be empty/i
      },
      {
        label: '413',
        respond: (route) =>
          route.fulfill({
            status: 413,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'File too large. Maximum allowed size is 25 MB.' })
          }),
        match: /25 mb/i
      },
      {
        label: '415',
        respond: (route) =>
          route.fulfill({
            status: 415,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Unsupported audio format.' })
          }),
        match: /unsupported audio format/i
      },
      {
        label: '429',
        respond: (route) =>
          route.fulfill({
            status: 429,
            contentType: 'application/json',
            headers: { 'Retry-After': '30' },
            body: JSON.stringify({ error: 'Too many uploads from this IP.' })
          }),
        match: /30 seconds/i
      },
      {
        label: '500',
        respond: (route) =>
          route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Server error while creating voice note' })
          }),
        match: /second link/i
      },
      {
        label: '502',
        respond: (route) =>
          route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad Gateway</h1>' }),
        match: /gateway error \(502\).*second link/i
      },
      {
        label: '503',
        respond: (route) =>
          route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Database is currently unavailable.' })
          }),
        match: /currently unavailable/i
      },
      {
        label: '507',
        respond: (route) =>
          route.fulfill({
            status: 507,
            contentType: 'application/json',
            body: JSON.stringify({
              error: 'Storage is temporarily full. Please try again later.'
            })
          }),
        match: /storage is temporarily full/i
      },
      {
        label: '504',
        respond: (route) =>
          route.fulfill({ status: 504, contentType: 'text/html', body: '<h1>Gateway Timeout</h1>' }),
        match: /gateway error \(504\).*second link/i
      },
      {
        label: 'network-abort',
        respond: (route) => route.abort('failed'),
        match: /network error.*second link/i
      },
      {
        label: 'malformed-201',
        respond: (route) =>
          route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, id: 'bad!', url: '/listen/bad!' })
          }),
        match: /unexpected confirmation.*second link/i
      }
    ];

    let activeCase = null;
    await page.route('**/api/notes', async (route) => {
      if (route.request().method() === 'POST' && activeCase) {
        await activeCase.respond(route);
        return;
      }
      await route.continue();
    });

    await recordToPreview(page, 1200);

    for (const item of cases) {
      activeCase = item;
      await page.getByRole('button', { name: /create secret link/i }).click();
      await expect(page.getByText(item.match)).toBeVisible();
      // Preview state must stay intact for manual retry
      await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();
      await expect(page.getByRole('button', { name: /create secret link/i })).toBeVisible();
    }
  });

  test('confirmed pre-upload 507 preserves preview, shows no duplicate-creation warning, and succeeds on manual retry', async ({
    page
  }) => {
    let attempt = 0;
    await page.route('**/api/notes', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      attempt += 1;
      if (attempt === 1) {
        await route.fulfill({
          status: 507,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Storage is temporarily full. Please try again later.'
          })
        });
        return;
      }
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          id: 'retry507ok01',
          url: '/listen/retry507ok01'
        })
      });
    });

    await recordToPreview(page, 1200);

    // First attempt returns 507 (no automatic retry, no duplicate-creation warning)
    await page.getByRole('button', { name: /create secret link/i }).click();
    await expect(page.getByText(/storage is temporarily full/i)).toBeVisible();
    await expect(page.getByText(/second link/i)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();
    expect(attempt).toBe(1);

    // Manual retry succeeds cleanly
    await page.getByRole('button', { name: /create secret link/i }).click();
    await expect(page.getByRole('heading', { name: /voice note link ready/i })).toBeVisible();
    expect(attempt).toBe(2);
  });

  test('recipient metadata load errors (500, 503, 429, 404) and Try Again recovery', async ({
    page
  }) => {
    let nextResponse = { status: 500, body: { error: 'Temporary server error' } };

    await page.route('**/api/notes/mockNote01', async (route) => {
      await route.fulfill({
        status: nextResponse.status,
        contentType: 'application/json',
        body: JSON.stringify(nextResponse.body)
      });
    });

    await page.goto('/listen/mockNote01');
    await expect(page.getByRole('heading', { name: /unable to load note/i })).toBeVisible();

    nextResponse = { status: 503, body: { error: 'Database unavailable' } };
    await page.getByRole('button', { name: /try again/i }).click();
    await expect(page.getByRole('heading', { name: /unable to load note/i })).toBeVisible();

    nextResponse = { status: 429, body: { error: 'Too many requests.' } };
    await page.getByRole('button', { name: /try again/i }).click();
    await expect(page.getByRole('heading', { name: /too many requests/i })).toBeVisible();

    nextResponse = {
      status: 200,
      body: { success: true, note: { id: 'mockNote01', duration: 15, status: 'AVAILABLE' } }
    };
    await page.getByRole('button', { name: /try again/i }).click();
    await expect(page.getByTitle('Play Note')).toBeVisible();

    // 404 displays neutral Voice Note Unavailable
    nextResponse = { status: 404, body: { error: 'Message expired or destroyed' } };
    await page.goto('/listen/mockNote01');
    await expect(page.getByRole('heading', { name: /voice note unavailable/i })).toBeVisible();
  });

  test('recipient claim failure stays retryable, stream failure pauses safely, and completion 500 recovers via Retry Cleanup', async ({
    page
  }) => {
    let claimStatus = 429;
    let completeStatus = 500;

    await page.route('**/api/notes/mockNote02', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          note: { id: 'mockNote02', duration: 10, status: 'AVAILABLE' }
        })
      });
    });

    await page.route('**/api/notes/mockNote02/claim', async (route) => {
      if (claimStatus === 200) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            note: { id: 'mockNote02', duration: 10, status: 'RESERVED' }
          })
        });
      } else {
        await route.fulfill({
          status: claimStatus,
          contentType: 'application/json',
          body: JSON.stringify({ error: `Claim failed (${claimStatus})` })
        });
      }
    });

    await page.route('**/api/notes/mockNote02/stream', async (route) => {
      await route.abort('failed');
    });

    await page.route('**/api/notes/mockNote02/complete', async (route) => {
      if (completeStatus === 200) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, status: 'CONSUMED' })
        });
      } else {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Failed to delete audio file; note retained for retry' })
        });
      }
    });

    await page.goto('/listen/mockNote02');
    await expect(page.getByTitle('Play Note')).toBeVisible();

    // 429 stays retryable
    await page.getByTitle('Play Note').click();
    await expect(page.getByText(/claim failed \(429\)/i)).toBeVisible();
    await expect(page.getByTitle('Play Note')).toBeVisible();

    // 500 stays retryable
    claimStatus = 500;
    await page.getByTitle('Play Note').click();
    await expect(page.getByText(/claim failed \(500\)/i)).toBeVisible();

    // 200 claim succeeds, stream fails -> shows paused/interrupted error and Burn Note Now appears
    claimStatus = 200;
    await page.getByTitle('Play Note').click();
    await expect(page.getByRole('button', { name: /burn note now/i })).toBeVisible();

    // Completion 500 -> Cleanup Pending + Retry Cleanup
    await page.getByRole('button', { name: /burn note now/i }).click();
    await expect(page.getByRole('heading', { name: /cleanup pending/i })).toBeVisible();

    completeStatus = 200;
    await page.getByRole('button', { name: /retry cleanup/i }).click();
    await expect(page.getByRole('heading', { name: /voice note unavailable/i })).toBeVisible();
  });

  test('sender revocation errors (400, 429, 500, 502, 503, 504, malformed 200, network, 404) and duplicate-click guard', async ({
    page
  }) => {
    await seedStoredNote(page, JSON.stringify({ id: 'mockRevoke1', duration: 22 }));

    let activeHandler = null;
    let destroyCount = 0;

    await page.route('**/api/notes/mockRevoke1/destroy', async (route) => {
      destroyCount += 1;
      await activeHandler(route);
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: /voice note link ready/i })).toBeVisible();

    const errorCases = [
      {
        handler: (route) =>
          route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Invalid note ID' })
          }),
        match: /invalid note id/i
      },
      {
        handler: (route) =>
          route.fulfill({
            status: 429,
            contentType: 'application/json',
            headers: { 'Retry-After': '20' },
            body: JSON.stringify({ error: 'Too many destruction requests.' })
          }),
        match: /20 seconds/i
      },
      {
        handler: (route) =>
          route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Failed to delete audio file; note retained for retry' })
          }),
        match: /cleanup is pending/i
      },
      {
        handler: (route) =>
          route.fulfill({ status: 502, contentType: 'text/html', body: 'Bad Gateway' }),
        match: /gateway error \(502\)/i
      },
      {
        handler: (route) =>
          route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Database is currently unavailable.' })
          }),
        match: /currently unavailable/i
      },
      {
        handler: (route) =>
          route.fulfill({ status: 504, contentType: 'text/html', body: 'Gateway Timeout' }),
        match: /gateway error \(504\)/i
      },
      {
        handler: (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({})
          }),
        match: /unexpected confirmation/i
      },
      {
        handler: (route) => route.abort('failed'),
        match: /network error while revoking/i
      }
    ];

    activeHandler = errorCases[0].handler;
    await page.getByRole('button', { name: /revoke voice note/i }).click();
    await page.getByRole('button', { name: /confirm revoke/i }).click();
    await expect(page.getByText(errorCases[0].match)).toBeVisible();

    for (const item of errorCases.slice(1)) {
      activeHandler = item.handler;
      await page.getByRole('button', { name: /retry revoke/i }).click();
      await expect(page.getByText(item.match)).toBeVisible();
    }

    // Duplicate-operation guard & disabled Record Another while revoking
    let releaseRevoke;
    const gate = new Promise((resolve) => {
      releaseRevoke = resolve;
    });
    const beforeGateCount = destroyCount;
    activeHandler = async (route) => {
      await gate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true })
      });
    };

    await page.getByRole('button', { name: /retry revoke/i }).click();
    await expect(page.getByRole('button', { name: /revoking/i })).toBeDisabled();
    await expect(page.getByRole('button', { name: /record another/i })).toBeDisabled();
    expect(destroyCount - beforeGateCount).toBe(1);

    releaseRevoke();
    await expect(page.getByRole('heading', { name: /voice note revoked/i })).toBeVisible();
    expect(await page.evaluate((k) => window.sessionStorage.getItem(k), STORAGE_KEY)).toBeNull();

    // Separate neutral 404 check
    await seedStoredNote(page, JSON.stringify({ id: 'mockRevoke404', duration: 9 }));
    await page.route('**/api/notes/mockRevoke404/destroy', async (route) => {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Message expired or destroyed' })
      });
    });
    await page.goto('/');
    await page.getByRole('button', { name: /revoke voice note/i }).click();
    await page.getByRole('button', { name: /confirm revoke/i }).click();
    await expect(
      page.getByRole('heading', { name: /note unavailable or unauthorized/i })
    ).toBeVisible();
  });

  test('handles corrupted, invalid, negative-duration, and inaccessible sessionStorage safely', async ({
    browser
  }) => {
    // 1. Corrupted JSON -> clears key and shows idle
    const c1 = await browser.newContext();
    const p1 = await c1.newPage();
    await seedStoredNote(p1, '{not-valid-json');
    await p1.goto('/');
    await expect(p1.getByRole('heading', { name: /ready to record your note/i })).toBeVisible();
    expect(await p1.evaluate((k) => window.sessionStorage.getItem(k), STORAGE_KEY)).toBeNull();
    await c1.close();

    // 2. Invalid note ID -> clears key and shows idle
    const c2 = await browser.newContext();
    const p2 = await c2.newPage();
    await seedStoredNote(p2, JSON.stringify({ id: 'ab', duration: 5 }));
    await p2.goto('/');
    await expect(p2.getByRole('heading', { name: /ready to record your note/i })).toBeVisible();
    expect(await p2.evaluate((k) => window.sessionStorage.getItem(k), STORAGE_KEY)).toBeNull();
    await c2.close();

    // 3. Negative duration on valid ID -> matches existing sanitization contract (restores cleanly as 00:00)
    const c3 = await browser.newContext();
    const p3 = await c3.newPage();
    await seedStoredNote(p3, JSON.stringify({ id: 'validNegId1', duration: -12 }));
    await p3.goto('/');
    await expect(p3.getByRole('heading', { name: /voice note link ready/i })).toBeVisible();
    await expect(p3.getByText('00:00')).toBeVisible();
    await c3.close();

    // 4. Inaccessible sessionStorage throwing SecurityError -> app still renders idle safely
    const c4 = await browser.newContext();
    const p4 = await c4.newPage();
    await p4.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', {
        get() {
          throw new DOMException('Blocked', 'SecurityError');
        }
      });
    });
    await p4.goto('/');
    await expect(p4.getByRole('heading', { name: /ready to record your note/i })).toBeVisible();
    await c4.close();
  });

  test('ignores stale noteA metadata response after client-side navigation to noteB', async ({
    page
  }) => {
    let releaseNoteA;
    const noteAGate = new Promise((resolve) => {
      releaseNoteA = resolve;
    });
    let noteARequested = false;

    await page.route('**/api/notes/staleNoteA', async (route) => {
      noteARequested = true;
      await noteAGate;
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Message expired or destroyed' })
      });
    });

    await page.route('**/api/notes/freshNoteB', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          note: { id: 'freshNoteB', duration: 42, status: 'AVAILABLE' }
        })
      });
    });

    await page.goto('/listen/staleNoteA');
    await expect.poll(() => noteARequested).toBe(true);

    // True client-side navigation (React Router popstate, NOT page.reload)
    await page.evaluate(() => {
      window.history.pushState({}, '', '/listen/freshNoteB');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await expect(page.getByText('of 00:42')).toBeVisible();
    await expect(page.getByTitle('Play Note')).toBeVisible();

    // Release delayed stale response for noteA -> noteB UI must remain intact
    releaseNoteA();
    await page.waitForResponse((res) => res.url().endsWith('/api/notes/staleNoteA'));
    await expect(page.getByText('of 00:42')).toBeVisible();
    await expect(page.getByTitle('Play Note')).toBeVisible();
    await expect(page.getByRole('heading', { name: /voice note unavailable/i })).toHaveCount(0);
  });
});
