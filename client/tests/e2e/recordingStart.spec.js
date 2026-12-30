import { test, expect } from '@playwright/test';

const FIREFOX_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:142.0) Gecko/20100101 Firefox/142.0';

const installFakeMediaRecorder = async (page, options = {}) => {
  await page.addInitScript((opts) => {
    if (opts.userAgent) {
      Object.defineProperty(navigator, 'userAgent', {
        get: () => opts.userAgent,
        configurable: true
      });
    }

    const records = [];
    const micTracks = [];
    window.__fakeRecorders = records;
    window.__micTracks = micTracks;
    window.__stoppedTracks = 0;

    if (opts.trackTimers) {
      const origSetTimeout = window.setTimeout.bind(window);
      const origClearTimeout = window.clearTimeout.bind(window);
      window.__scheduledTimeouts = [];
      window.__clearedTimeoutIds = [];

      window.setTimeout = (fn, delay, ...args) => {
        const numericDelay = Number(delay);
        if (numericDelay === 1000 || numericDelay === 4000) {
          const entry = {
            id: null,
            delay: numericDelay,
            callback: () => fn(...args),
            cleared: false,
            fired: false
          };
          const handle = origSetTimeout(() => {
            entry.fired = true;
            fn(...args);
          }, opts.deferWarmup && numericDelay === 1000 ? 60_000 : delay);
          entry.id = handle;
          window.__scheduledTimeouts.push(entry);
          return handle;
        }
        return origSetTimeout(fn, delay, ...args);
      };

      window.clearTimeout = (id) => {
        if (id !== null && id !== undefined) {
          window.__clearedTimeoutIds.push(id);
          const match = window.__scheduledTimeouts.find((t) => t.id === id);
          if (match) match.cleared = true;
        }
        return origClearTimeout(id);
      };
    }

    navigator.mediaDevices.getUserMedia = async () => {
      const track = {
        kind: 'audio',
        onended: null,
        stop() {
          window.__stoppedTracks += 1;
        }
      };
      micTracks.push(track);
      return {
        getTracks: () => [track],
        getAudioTracks: () => [track]
      };
    };

    class FakeMediaRecorder {
      static isTypeSupported(mime) {
        return mime === 'audio/webm;codecs=opus' || mime === 'audio/webm';
      }

      constructor(stream, opts = {}) {
        this.stream = stream;
        this.mimeType = opts.mimeType || 'audio/webm;codecs=opus';
        this.state = 'inactive';
        this.onstart = null;
        this.ondataavailable = null;
        this.onerror = null;
        this.onstop = null;
        this.startCalls = 0;
        this.stopCalls = 0;
        records.push(this);
      }

      start() {
        this.startCalls += 1;
        this.state = 'recording';
      }

      stop() {
        this.stopCalls += 1;
        this.state = 'inactive';
        if (typeof this.onstop === 'function') {
          this.onstop();
        }
      }
    }

    window.MediaRecorder = FakeMediaRecorder;
    // Track original Blob constructor args so tests can verify chunk #1 preservation
    window.__createdBlobs = [];
    const OrigBlob = window.Blob;
    window.Blob = class TrackedBlob extends OrigBlob {
      constructor(parts, options) {
        super(parts, options);
        if (options?.type && String(options.type).includes('audio/')) {
          window.__createdBlobs.push({
            partCount: parts.length,
            size: this.size,
            type: options.type
          });
        }
      }
    };
  }, options);
};

test.describe('Evidence-based recording readiness regression tests (simulated MediaRecorder — not a substitute for real Firefox/Chrome testing)', () => {
  test('stays in "Preparing microphone..." until both onstart and first non-empty chunk arrive (onstart -> empty -> chunk), preserving chunk #1', async ({
    page
  }) => {
    await installFakeMediaRecorder(page);
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);

    // 1. onstart alone MUST NOT enter recording
    await page.evaluate(() => {
      window.__fakeRecorders[0].onstart?.();
    });
    await expect(page.getByText('Preparing microphone...')).toBeVisible();
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);

    // 2. Empty 0-byte chunk MUST NOT falsely establish readiness
    await page.evaluate(() => {
      window.__fakeRecorders[0].ondataavailable?.({ data: new Blob([], { type: 'audio/webm' }) });
    });
    await expect(page.getByText('Preparing microphone...')).toBeVisible();
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);

    // 3. First non-empty chunk establishes readiness and switches to "Recording — Speak now"
    await page.evaluate(() => {
      window.__fakeRecorders[0].ondataavailable?.({
        data: new Blob(['FIRST-CHUNK-DATA'], { type: 'audio/webm' })
      });
      // Duplicate onstart and duplicate chunk must not break or duplicate transitions
      window.__fakeRecorders[0].onstart?.();
      window.__fakeRecorders[0].ondataavailable?.({
        data: new Blob(['SECOND-CHUNK-DATA'], { type: 'audio/webm' })
      });
    });
    await expect(page.getByText('Recording — Speak now')).toBeVisible();

    // Stop and verify BOTH chunks (including chunk #1) were preserved in final Blob
    await page.getByRole('button', { name: /finish recording/i }).click();
    await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();

    const blobs = await page.evaluate(() => window.__createdBlobs);
    const finalAudio = blobs.find((b) => b.partCount === 2);
    expect(finalAudio).toBeDefined();
    expect(finalAudio.size).toBe('FIRST-CHUNK-DATA'.length + 'SECOND-CHUNK-DATA'.length);
  });

  test('supports reverse readiness event order (first non-empty chunk -> onstart)', async ({
    page
  }) => {
    await installFakeMediaRecorder(page);
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    // Chunk arrives BEFORE onstart -> still preparing
    await page.evaluate(() => {
      window.__fakeRecorders[0].ondataavailable?.({
        data: new Blob(['EARLY-CHUNK'], { type: 'audio/webm' })
      });
    });
    await expect(page.getByText('Preparing microphone...')).toBeVisible();
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);

    // onstart arrives -> now ready
    await page.evaluate(() => {
      window.__fakeRecorders[0].onstart?.();
    });
    await expect(page.getByText('Recording — Speak now')).toBeVisible();

    await page.getByRole('button', { name: /finish recording/i }).click();
    await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();
    const blobs = await page.evaluate(() => window.__createdBlobs);
    const finalAudio = blobs.find((b) => b.size === 'EARLY-CHUNK'.length);
    expect(finalAudio).toBeDefined();
  });

  test('readiness timeout stops recorder, releases tracks, and shows recoverable error without entering recording', async ({
    page
  }) => {
    await installFakeMediaRecorder(page);
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    // Emit onstart only — never send a non-empty chunk
    await page.evaluate(() => {
      window.__fakeRecorders[0].onstart?.();
    });

    await expect(
      page.getByText(/microphone did not become ready in time/i)
    ).toBeVisible({ timeout: 6_500 });
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^record$/i })).toBeEnabled();

    const cleanup = await page.evaluate(() => ({
      stopCalls: window.__fakeRecorders[0].stopCalls,
      stoppedTracks: window.__stoppedTracks
    }));
    expect(cleanup.stopCalls).toBe(1);
    expect(cleanup.stoppedTracks).toBeGreaterThanOrEqual(1);
  });

  test('cancellation during preparation cleans up resources and late events cannot reactivate recording', async ({
    page
  }) => {
    await installFakeMediaRecorder(page);
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    // Capture handlers before Cancel detaches them so we can simulate late callbacks
    await page.evaluate(() => {
      const rec = window.__fakeRecorders[0];
      window.__savedLateHandlers = {
        onstart: rec.onstart,
        ondataavailable: rec.ondataavailable
      };
    });

    await page.getByRole('button', { name: /^cancel$/i }).click();
    await expect(page.getByRole('button', { name: /^record$/i })).toBeEnabled();

    const afterCancel = await page.evaluate(() => ({
      stopCalls: window.__fakeRecorders[0].stopCalls,
      stoppedTracks: window.__stoppedTracks
    }));
    expect(afterCancel.stopCalls).toBe(1);
    expect(afterCancel.stoppedTracks).toBeGreaterThanOrEqual(1);

    // Fire saved late callbacks -> MUST NOT reactivate recording state
    await page.evaluate(() => {
      window.__savedLateHandlers.onstart?.();
      window.__savedLateHandlers.ondataavailable?.({
        data: new Blob(['LATE-CHUNK'], { type: 'audio/webm' })
      });
    });
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^record$/i })).toBeEnabled();
  });

  test('unmount during preparation stops recorder and releases microphone tracks', async ({
    page
  }) => {
    await installFakeMediaRecorder(page);
    await page.route('**/api/notes/unmountCheck1', async (route) => {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Message expired or destroyed' })
      });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    // Client-side navigation unmounts Home while still awaiting readiness
    await page.evaluate(() => {
      window.history.pushState({}, '', '/listen/unmountCheck1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await expect(page.getByRole('heading', { name: /voice note unavailable/i })).toBeVisible();
    const afterUnmount = await page.evaluate(() => ({
      stopCalls: window.__fakeRecorders[0].stopCalls,
      stoppedTracks: window.__stoppedTracks
    }));
    expect(afterUnmount.stopCalls).toBe(1);
    expect(afterUnmount.stoppedTracks).toBeGreaterThanOrEqual(1);
  });

  test('duration accounting uses actual capture start and enforces 600-second maximum limit', async ({
    page
  }) => {
    await installFakeMediaRecorder(page);
    await page.addInitScript(() => {
      let offsetMs = 0;
      const origDateNow = Date.now.bind(Date);
      Date.now = () => origDateNow() + offsetMs;
      window.__advanceClockMs = (ms) => {
        offsetMs += ms;
      };
    });

    await page.goto('/');
    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    // onstart fires immediately, readiness chunk arrives 1500ms later
    await page.evaluate(() => {
      window.__fakeRecorders[0].onstart?.();
      window.__advanceClockMs(1500);
      window.__fakeRecorders[0].ondataavailable?.({
        data: new Blob(['AUDIO-BYTES'], { type: 'audio/webm' })
      });
    });
    await expect(page.getByText('Recording — Speak now')).toBeVisible();

    // Advance actual capture elapsed to 600s -> auto-stops and shows max-length notice
    await page.evaluate(() => {
      window.__advanceClockMs(598_600);
    });
    await expect(page.getByText(/maximum recording length \(10:00\) reached/i)).toBeVisible({
      timeout: 3_000
    });
    await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();
  });

  test('Chromium browsers receive no additional 1000ms microphone warmup delay', async ({
    page
  }) => {
    await installFakeMediaRecorder(page, { trackTimers: true });
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    const state = await page.evaluate(() => ({
      recorderCount: window.__fakeRecorders.length,
      startCalls: window.__fakeRecorders[0]?.startCalls ?? 0,
      delays: window.__scheduledTimeouts.map((t) => t.delay)
    }));
    expect(state.recorderCount).toBe(1);
    expect(state.startCalls).toBe(1);
    expect(state.delays).not.toContain(1000);
    expect(state.delays).toContain(4000);
  });

  test('Firefox waits 1000ms before MediaRecorder.start() and starts readiness timeout only after warmup', async ({
    page
  }) => {
    await installFakeMediaRecorder(page, {
      userAgent: FIREFOX_UA,
      trackTimers: true,
      deferWarmup: true
    });
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);

    // During warmup: MediaRecorder is NOT started and 4000ms readiness timeout is NOT scheduled yet
    const duringWarmup = await page.evaluate(() => ({
      recorderCount: window.__fakeRecorders.length,
      delays: window.__scheduledTimeouts.map((t) => t.delay)
    }));
    expect(duringWarmup.recorderCount).toBe(0);
    expect(duringWarmup.delays).toEqual([1000]);

    // Complete warmup deterministically -> MediaRecorder starts and 4000ms readiness timer registers
    await page.evaluate(() => {
      window.__scheduledTimeouts.find((t) => t.delay === 1000).callback();
    });

    await expect
      .poll(() => page.evaluate(() => window.__fakeRecorders.length))
      .toBe(1);

    const afterWarmup = await page.evaluate(() => ({
      startCalls: window.__fakeRecorders[0].startCalls,
      delays: window.__scheduledTimeouts.map((t) => t.delay)
    }));
    expect(afterWarmup.startCalls).toBe(1);
    expect(afterWarmup.delays).toEqual([1000, 4000]);

    // Still waiting for onstart + first non-empty chunk before showing "Speak now"
    await expect(page.getByText('Preparing microphone...')).toBeVisible();
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);

    await page.evaluate(() => {
      window.__fakeRecorders[0].onstart?.();
      window.__fakeRecorders[0].ondataavailable?.({
        data: new Blob(['FF-CHUNK'], { type: 'audio/webm' })
      });
    });
    await expect(page.getByText('Recording — Speak now')).toBeVisible();
  });

  test('cancellation during Firefox warmup clears timer, releases track, and blocks delayed warmup callback', async ({
    page
  }) => {
    await installFakeMediaRecorder(page, {
      userAgent: FIREFOX_UA,
      trackTimers: true,
      deferWarmup: true
    });
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    await page.getByRole('button', { name: /^cancel$/i }).click();
    await expect(page.getByRole('button', { name: /^record$/i })).toBeEnabled();

    const afterCancel = await page.evaluate(() => {
      const warmup = window.__scheduledTimeouts.find((t) => t.delay === 1000);
      return {
        warmupCleared: Boolean(warmup?.cleared),
        recorderCount: window.__fakeRecorders.length,
        stoppedTracks: window.__stoppedTracks
      };
    });
    expect(afterCancel.warmupCleared).toBe(true);
    expect(afterCancel.recorderCount).toBe(0);
    expect(afterCancel.stoppedTracks).toBeGreaterThanOrEqual(1);

    // Invoke delayed warmup callback manually -> MUST NOT create/start MediaRecorder
    await page.evaluate(() => {
      window.__scheduledTimeouts.find((t) => t.delay === 1000).callback();
    });
    const afterLateFire = await page.evaluate(() => ({
      recorderCount: window.__fakeRecorders.length,
      delays: window.__scheduledTimeouts.map((t) => t.delay)
    }));
    expect(afterLateFire.recorderCount).toBe(0);
    expect(afterLateFire.delays).toEqual([1000]);
    await expect(page.getByText(/recording — speak now/i)).toHaveCount(0);
  });

  test('unmount during Firefox warmup clears timer, releases track, and prevents late recording start', async ({
    page
  }) => {
    await installFakeMediaRecorder(page, {
      userAgent: FIREFOX_UA,
      trackTimers: true,
      deferWarmup: true
    });
    await page.route('**/api/notes/warmupUnmount1', async (route) => {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Message expired or destroyed' })
      });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    await page.evaluate(() => {
      window.history.pushState({}, '', '/listen/warmupUnmount1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.getByRole('heading', { name: /voice note unavailable/i })).toBeVisible();

    const afterUnmount = await page.evaluate(() => {
      const warmup = window.__scheduledTimeouts.find((t) => t.delay === 1000);
      return {
        warmupCleared: Boolean(warmup?.cleared),
        recorderCount: window.__fakeRecorders.length,
        stoppedTracks: window.__stoppedTracks
      };
    });
    expect(afterUnmount.warmupCleared).toBe(true);
    expect(afterUnmount.recorderCount).toBe(0);
    expect(afterUnmount.stoppedTracks).toBeGreaterThanOrEqual(1);

    await page.evaluate(() => {
      window.__scheduledTimeouts.find((t) => t.delay === 1000).callback();
    });
    expect(await page.evaluate(() => window.__fakeRecorders.length)).toBe(0);
  });

  test('microphone track termination during Firefox warmup clears timer, releases track, and recovers cleanly', async ({
    page
  }) => {
    await installFakeMediaRecorder(page, {
      userAgent: FIREFOX_UA,
      trackTimers: true,
      deferWarmup: true
    });
    await page.goto('/');

    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    await page.evaluate(() => {
      window.__micTracks[0].onended?.();
    });

    await expect(
      page.getByText(/microphone was disconnected or access was revoked/i)
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /^record$/i })).toBeEnabled();

    const afterDisconnect = await page.evaluate(() => {
      const warmup = window.__scheduledTimeouts.find((t) => t.delay === 1000);
      return {
        warmupCleared: Boolean(warmup?.cleared),
        recorderCount: window.__fakeRecorders.length,
        stoppedTracks: window.__stoppedTracks
      };
    });
    expect(afterDisconnect.warmupCleared).toBe(true);
    expect(afterDisconnect.recorderCount).toBe(0);
    expect(afterDisconnect.stoppedTracks).toBeGreaterThanOrEqual(1);

    await page.evaluate(() => {
      window.__scheduledTimeouts.find((t) => t.delay === 1000).callback();
    });
    expect(await page.evaluate(() => window.__fakeRecorders.length)).toBe(0);
  });

  test('Firefox warmup time is excluded from recorded duration, uploaded duration, and 600s cap', async ({
    page
  }) => {
    await installFakeMediaRecorder(page, {
      userAgent: FIREFOX_UA,
      trackTimers: true,
      deferWarmup: true
    });
    await page.addInitScript(() => {
      let offsetMs = 0;
      const origDateNow = Date.now.bind(Date);
      Date.now = () => origDateNow() + offsetMs;
      window.__advanceClockMs = (ms) => {
        offsetMs += ms;
      };
    });

    let uploadedDuration = null;
    await page.route('**/api/notes', async (route) => {
      const bodyBuffer = route.request().postDataBuffer();
      const bodyText = bodyBuffer ? bodyBuffer.toString('utf8') : '';
      const match = bodyText.match(/name="duration"\r\n\r\n([^\r\n]+)/);
      uploadedDuration = match ? Number(match[1]) : null;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          id: 'ffDurTest01',
          url: '/listen/ffDurTest01'
        })
      });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    // Advance 1000ms during warmup before MediaRecorder starts
    await page.evaluate(() => {
      window.__advanceClockMs(1000);
      window.__scheduledTimeouts.find((t) => t.delay === 1000).callback();
    });
    await expect
      .poll(() => page.evaluate(() => window.__fakeRecorders.length))
      .toBe(1);

    // Emit onstart + chunk, then advance 2000ms of actual recording time
    await page.evaluate(() => {
      window.__fakeRecorders[0].onstart?.();
      window.__fakeRecorders[0].ondataavailable?.({
        data: new Blob(['FF-DURATION-AUDIO'], { type: 'audio/webm' })
      });
    });
    await expect(page.getByText('Recording — Speak now')).toBeVisible();

    await page.evaluate(() => {
      window.__advanceClockMs(2000);
    });
    await page.getByRole('button', { name: /finish recording/i }).click();
    await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();
    await expect(page.getByText('00:02')).toBeVisible();

    await page.getByRole('button', { name: /create secret link/i }).click();
    await expect(page.getByRole('heading', { name: /voice note link ready/i })).toBeVisible();
    expect(uploadedDuration).not.toBeNull();
    expect(uploadedDuration).toBeGreaterThanOrEqual(2);
    expect(uploadedDuration).toBeLessThan(2.9);
  });

  test('Firefox 600s capture limit counts from recorder onstart, not warmup start', async ({
    page
  }) => {
    await installFakeMediaRecorder(page, {
      userAgent: FIREFOX_UA,
      trackTimers: true,
      deferWarmup: true
    });
    await page.addInitScript(() => {
      let offsetMs = 0;
      const origDateNow = Date.now.bind(Date);
      Date.now = () => origDateNow() + offsetMs;
      window.__advanceClockMs = (ms) => {
        offsetMs += ms;
      };
    });

    await page.goto('/');
    await page.getByRole('button', { name: /^record$/i }).click();
    await expect(page.getByText('Preparing microphone...')).toBeVisible();

    await page.evaluate(() => {
      window.__advanceClockMs(1000);
      window.__scheduledTimeouts.find((t) => t.delay === 1000).callback();
    });
    await expect
      .poll(() => page.evaluate(() => window.__fakeRecorders.length))
      .toBe(1);

    await page.evaluate(() => {
      window.__fakeRecorders[0].onstart?.();
      window.__fakeRecorders[0].ondataavailable?.({
        data: new Blob(['FF-CAP-AUDIO'], { type: 'audio/webm' })
      });
    });
    await expect(page.getByText('Recording — Speak now')).toBeVisible();

    // 599.5s after onstart (600.5s after getUserMedia) -> must NOT stop yet
    await page.evaluate(() => {
      window.__advanceClockMs(599_500);
    });
    await page.waitForTimeout(350);
    await expect(page.getByText('Recording — Speak now')).toBeVisible();

    // Advance past 600s from onstart -> auto-stops cleanly
    await page.evaluate(() => {
      window.__advanceClockMs(600);
    });
    await expect(page.getByText(/maximum recording length \(10:00\) reached/i)).toBeVisible({
      timeout: 3_000
    });
  });
});
