import fs from 'fs';
import { test, expect } from '@playwright/test';
import {
  E2E_FRONTEND_URL,
  connectE2eDatabase,
  getE2eNoteCount,
  listTempUploads,
  readE2eState
} from './support/e2eEnv.js';

const STORAGE_KEY = 'vapormic_current_note';
const SHARE_URL_REGEX = /^http:\/\/127\.0\.0\.1:4175\/listen\/([A-Za-z0-9_-]{4,64})$/;

const clearE2eData = async () => {
  const conn = await connectE2eDatabase();
  try {
    await conn.collection('notes').deleteMany({});
  } finally {
    await conn.close();
  }
  const state = readE2eState();
  if (state?.tempUploadsDir && fs.existsSync(state.tempUploadsDir)) {
    for (const entry of fs.readdirSync(state.tempUploadsDir)) {
      fs.rmSync(`${state.tempUploadsDir}/${entry}`, { recursive: true, force: true });
    }
  }
};

const recordAndUpload = async (page, { recordMs = 2400 } = {}) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /ready to record your note/i })).toBeVisible();

  await page.getByRole('button', { name: /^record$/i }).click();
  await expect(page.getByRole('button', { name: /finish recording/i })).toBeVisible();

  // Intentional short wait so Chromium fake microphone produces real WebM audio duration
  await page.waitForTimeout(recordMs);

  await page.getByRole('button', { name: /finish recording/i }).click();
  await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();

  const uploadResPromise = page.waitForResponse(
    (res) => res.url().includes('/api/notes') && res.request().method() === 'POST'
  );
  await page.getByRole('button', { name: /create secret link/i }).click();
  const uploadRes = await uploadResPromise;
  expect(uploadRes.status()).toBe(201);

  await expect(page.getByRole('heading', { name: /voice note link ready/i })).toBeVisible();

  const shareUrl = await page.getByRole('textbox', { name: /shareable recipient link/i }).inputValue();
  const match = SHARE_URL_REGEX.exec(shareUrl);
  expect(match).not.toBeNull();
  const noteId = match[1];

  // sessionStorage must contain ONLY non-secret id and duration
  const storedRaw = await page.evaluate((k) => window.sessionStorage.getItem(k), STORAGE_KEY);
  expect(storedRaw).toBeTruthy();
  const stored = JSON.parse(storedRaw);
  expect(Object.keys(stored).sort()).toEqual(['duration', 'id']);
  expect(stored.id).toBe(noteId);

  return { noteId, shareUrl };
};

test.describe('Real frontend/backend E2E journeys (vapormic_e2e)', () => {
  test.afterEach(async () => {
    await clearE2eData();
  });

  test('Journey A: record, preview, upload, preview without claim, first-listener-wins, natural completion & cleanup', async ({
    browser
  }) => {
    const state = readE2eState();
    const senderCtx = await browser.newContext();
    const recipient1Ctx = await browser.newContext();
    const recipient2Ctx = await browser.newContext();

    try {
      const senderPage = await senderCtx.newPage();
      const recipient1Page = await recipient1Ctx.newPage();
      const recipient2Page = await recipient2Ctx.newPage();

      const { noteId, shareUrl } = await recordAndUpload(senderPage, { recordMs: 2600 });

      // Sender holds HttpOnly vapormic_sender scoped to /api/notes/<id>/ and no playback cookie
      const senderCookies = await senderCtx.cookies(E2E_FRONTEND_URL + `/api/notes/${noteId}/`);
      const senderAuthCookie = senderCookies.find((c) => c.name === 'vapormic_sender');
      expect(senderAuthCookie).toBeDefined();
      expect(senderAuthCookie.httpOnly).toBe(true);
      expect(senderAuthCookie.sameSite).toBe('Lax');
      expect(senderAuthCookie.path).toBe(`/api/notes/${noteId}/`);
      expect(senderCookies.find((c) => c.name === 'vapormic_playback')).toBeUndefined();

      // Track claim calls on both recipients before explicit Play
      let r1Claims = 0;
      let r2Claims = 0;
      recipient1Page.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith(`/api/notes/${noteId}/claim`)) r1Claims += 1;
      });
      recipient2Page.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith(`/api/notes/${noteId}/claim`)) r2Claims += 1;
      });

      const r1Meta = recipient1Page.waitForResponse(
        (res) => res.request().method() === 'GET' && res.url().endsWith(`/api/notes/${noteId}`)
      );
      await recipient1Page.goto(shareUrl);
      expect((await r1Meta).status()).toBe(200);
      await expect(recipient1Page.getByTitle('Play Note')).toBeVisible();

      const r2Meta = recipient2Page.waitForResponse(
        (res) => res.request().method() === 'GET' && res.url().endsWith(`/api/notes/${noteId}`)
      );
      await recipient2Page.goto(shareUrl);
      expect((await r2Meta).status()).toBe(200);
      await expect(recipient2Page.getByTitle('Play Note')).toBeVisible();

      expect(r1Claims).toBe(0);
      expect(r2Claims).toBe(0);

      // Recipient 1 explicitly clicks Play -> claims note (200) and streams (200/206)
      const r1ClaimPromise = recipient1Page.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith(`/api/notes/${noteId}/claim`)
      );
      const r1StreamPromise = recipient1Page.waitForResponse(
        (res) => res.request().method() === 'GET' && res.url().endsWith(`/api/notes/${noteId}/stream`)
      );
      await recipient1Page.getByTitle('Play Note').click();
      expect((await r1ClaimPromise).status()).toBe(200);
      expect([200, 206]).toContain((await r1StreamPromise).status());
      await expect(recipient1Page.getByTitle('Pause Note')).toBeVisible();

      // Pause Recipient 1 so Recipient 2 deterministically attempts claim while RESERVED
      await recipient1Page.getByTitle('Pause Note').click();
      await expect(recipient1Page.getByTitle('Play Note')).toBeVisible();

      // Recipient 1 holds HttpOnly vapormic_playback only (no sender cookie)
      const r1Cookies = await recipient1Ctx.cookies(E2E_FRONTEND_URL + `/api/notes/${noteId}/`);
      const r1PlayCookie = r1Cookies.find((c) => c.name === 'vapormic_playback');
      expect(r1PlayCookie).toBeDefined();
      expect(r1PlayCookie.httpOnly).toBe(true);
      expect(r1PlayCookie.sameSite).toBe('Lax');
      expect(r1PlayCookie.path).toBe(`/api/notes/${noteId}/`);
      expect(r1Cookies.find((c) => c.name === 'vapormic_sender')).toBeUndefined();

      // Recipient 2 attempts Play -> rejected 404 with neutral Voice Note Unavailable
      const r2ClaimPromise = recipient2Page.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith(`/api/notes/${noteId}/claim`)
      );
      await recipient2Page.getByTitle('Play Note').click();
      expect((await r2ClaimPromise).status()).toBe(404);
      await expect(
        recipient2Page.getByRole('heading', { name: /voice note unavailable/i })
      ).toBeVisible();

      // Recipient 1 resumes and plays through natural completion -> POST /complete 200
      const r1CompletePromise = recipient1Page.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith(`/api/notes/${noteId}/complete`),
        { timeout: 15_000 }
      );
      await recipient1Page.getByTitle('Play Note').click();
      const completeRes = await r1CompletePromise;
      expect(completeRes.status()).toBe(200);
      await expect(
        recipient1Page.getByRole('heading', { name: /voice note unavailable/i })
      ).toBeVisible();

      // Assert DB & physical file cleanup BEFORE test teardown runs
      expect(await getE2eNoteCount({ customId: noteId })).toBe(0);
      expect(listTempUploads(state.tempUploadsDir)).toHaveLength(0);

      // Refreshing Recipient 1 still shows Voice Note Unavailable
      await recipient1Page.reload();
      await expect(
        recipient1Page.getByRole('heading', { name: /voice note unavailable/i })
      ).toBeVisible();
    } finally {
      await senderCtx.close();
      await recipient1Ctx.close();
      await recipient2Ctx.close();
    }
  });

  test('Journey B: sender refresh restores created screen, cancel keeps note, revoke removes note & hides controls', async ({
    browser
  }) => {
    const state = readE2eState();
    const senderCtx = await browser.newContext();
    const recipientCtx = await browser.newContext();

    try {
      const senderPage = await senderCtx.newPage();
      const recipientPage = await recipientCtx.newPage();

      const { noteId, shareUrl } = await recordAndUpload(senderPage, { recordMs: 1800 });

      // Same-tab refresh restores created screen from non-secret sessionStorage metadata
      await senderPage.reload();
      await expect(senderPage.getByRole('heading', { name: /voice note link ready/i })).toBeVisible();
      await expect(senderPage.getByText(/restored your current note for this browser tab/i)).toBeVisible();
      await expect(senderPage.getByRole('textbox', { name: /shareable recipient link/i })).toHaveValue(shareUrl);

      // Recipient previews metadata without claiming
      await recipientPage.goto(shareUrl);
      await expect(recipientPage.getByTitle('Play Note')).toBeVisible();

      // Cancel revocation keeps note intact
      await senderPage.getByRole('button', { name: /revoke voice note/i }).click();
      await expect(senderPage.getByRole('button', { name: /confirm revoke/i })).toBeVisible();
      await senderPage.getByRole('button', { name: /^cancel$/i }).click();
      await expect(senderPage.getByRole('button', { name: /revoke voice note/i })).toBeVisible();
      expect(await getE2eNoteCount({ customId: noteId })).toBe(1);

      // Confirm revocation -> 200, hides sharing controls, clears sessionStorage & deletes DB/file
      const destroyPromise = senderPage.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith(`/api/notes/${noteId}/destroy`)
      );
      await senderPage.getByRole('button', { name: /revoke voice note/i }).click();
      await senderPage.getByRole('button', { name: /confirm revoke/i }).click();
      expect((await destroyPromise).status()).toBe(200);

      await expect(senderPage.getByRole('heading', { name: /voice note revoked/i })).toBeVisible();
      await expect(senderPage.getByRole('textbox', { name: /shareable recipient link/i })).toHaveCount(0);
      expect(await senderPage.evaluate((k) => window.sessionStorage.getItem(k), STORAGE_KEY)).toBeNull();

      // Assert DB & physical cleanup BEFORE test teardown
      expect(await getE2eNoteCount({ customId: noteId })).toBe(0);
      expect(listTempUploads(state.tempUploadsDir)).toHaveLength(0);

      // Recipient reload displays Voice Note Unavailable
      await recipientPage.reload();
      await expect(
        recipientPage.getByRole('heading', { name: /voice note unavailable/i })
      ).toBeVisible();
    } finally {
      await senderCtx.close();
      await recipientCtx.close();
    }
  });

  test('Journey C: Record Another clears local sessionStorage metadata without deleting the shared note', async ({
    browser
  }) => {
    const state = readE2eState();
    const senderCtx = await browser.newContext();
    const recipientCtx = await browser.newContext();

    try {
      const senderPage = await senderCtx.newPage();
      const recipientPage = await recipientCtx.newPage();

      const { noteId, shareUrl } = await recordAndUpload(senderPage, { recordMs: 1600 });

      await senderPage.getByRole('button', { name: /record another/i }).click();
      await expect(senderPage.getByRole('heading', { name: /ready to record your note/i })).toBeVisible();
      expect(await senderPage.evaluate((k) => window.sessionStorage.getItem(k), STORAGE_KEY)).toBeNull();

      // Refreshing stays on initial recording screen
      await senderPage.reload();
      await expect(senderPage.getByRole('heading', { name: /ready to record your note/i })).toBeVisible();

      // Actual note on server must STILL exist and be accessible to recipients
      expect(await getE2eNoteCount({ customId: noteId })).toBe(1);
      expect(listTempUploads(state.tempUploadsDir)).toHaveLength(1);

      await recipientPage.goto(shareUrl);
      await expect(recipientPage.getByTitle('Play Note')).toBeVisible();
    } finally {
      await senderCtx.close();
      await recipientCtx.close();
    }
  });

  test('Journey D: sender revocation after recipient finishes returns 404 with neutral messaging', async ({
    browser
  }) => {
    const state = readE2eState();
    const senderCtx = await browser.newContext();
    const recipientCtx = await browser.newContext();

    try {
      const senderPage = await senderCtx.newPage();
      const recipientPage = await recipientCtx.newPage();

      const { noteId, shareUrl } = await recordAndUpload(senderPage, { recordMs: 1800 });

      await recipientPage.goto(shareUrl);
      const completePromise = recipientPage.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith(`/api/notes/${noteId}/complete`),
        { timeout: 15_000 }
      );
      await recipientPage.getByTitle('Play Note').click();
      expect((await completePromise).status()).toBe(200);
      await expect(
        recipientPage.getByRole('heading', { name: /voice note unavailable/i })
      ).toBeVisible();

      // Sender revokes after completion -> 404 neutral heading
      const destroyPromise = senderPage.waitForResponse(
        (res) => res.request().method() === 'POST' && res.url().endsWith(`/api/notes/${noteId}/destroy`)
      );
      await senderPage.getByRole('button', { name: /revoke voice note/i }).click();
      await senderPage.getByRole('button', { name: /confirm revoke/i }).click();
      expect((await destroyPromise).status()).toBe(404);
      await expect(
        senderPage.getByRole('heading', { name: /note unavailable or unauthorized/i })
      ).toBeVisible();

      // DB and disk already clean before teardown
      expect(await getE2eNoteCount({ customId: noteId })).toBe(0);
      expect(listTempUploads(state.tempUploadsDir)).toHaveLength(0);
    } finally {
      await senderCtx.close();
      await recipientCtx.close();
    }
  });
});
