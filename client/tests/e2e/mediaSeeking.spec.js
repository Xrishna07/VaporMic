import { test, expect } from '@playwright/test';

const recordToPreview = async (page, recordMs = 1000) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^record$/i }).click();
  await expect(page.getByRole('button', { name: /finish recording/i })).toBeVisible();
  await page.waitForTimeout(recordMs);
  await page.getByRole('button', { name: /finish recording/i }).click();
  await expect(page.getByRole('heading', { name: /review your voice note/i })).toBeVisible();
};

const stubListenRoutes = async (page, noteId, { duration = 20 } = {}) => {
  const counts = { claim: 0, heartbeat: 0, complete: 0 };

  await page.route(`**/api/notes/${noteId}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        note: { id: noteId, duration, status: 'AVAILABLE' }
      })
    });
  });

  await page.route(`**/api/notes/${noteId}/claim`, async (route) => {
    counts.claim += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        note: { id: noteId, duration, status: 'RESERVED' }
      })
    });
  });

  await page.route(`**/api/notes/${noteId}/heartbeat`, async (route) => {
    counts.heartbeat += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        playbackLeaseExpiresAt: new Date(Date.now() + 300_000).toISOString()
      })
    });
  });

  await page.route(`**/api/notes/${noteId}/complete`, async (route) => {
    counts.complete += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, status: 'CONSUMED' })
    });
  });

  await page.route(`**/api/notes/${noteId}/stream`, async (route) => {
    await route.abort('failed');
  });

  return counts;
};

test.describe('Audio seeking compatibility regression tests (simulated media — not a substitute for real Firefox/Brave testing)', () => {
  test('Home preview disables seek bar when seekable.length === 0 and preserves playback/upload controls', async ({
    page
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return {
            length: 0,
            start() {
              throw new DOMException('Index out of range', 'IndexSizeError');
            },
            end() {
              throw new DOMException('Index out of range', 'IndexSizeError');
            }
          };
        }
      });
    });

    await recordToPreview(page, 1000);

    const slider = page.getByRole('slider', { name: /preview seek bar/i });
    await expect(slider).toBeDisabled();
    await expect(page.getByText(/seeking isn't available for this recording format/i)).toBeVisible();
    await expect(page.getByTitle('Play')).toBeEnabled();
    await expect(page.getByRole('button', { name: /create secret link/i })).toBeEnabled();
  });

  test('Home preview supports multi-interval seekable ranges and clamps gaps safely', async ({
    page
  }) => {
    await page.addInitScript(() => {
      window.__seekAssignments = [];
      let current = 0;

      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return 12;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return {
            length: 2,
            start: (i) => [0, 8][i],
            end: (i) => [4, 12][i]
          };
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          return current;
        },
        set(val) {
          window.__seekAssignments.push(val);
          current = val;
        }
      });
    });

    await recordToPreview(page, 1000);
    await page.locator('audio').dispatchEvent('loadedmetadata');

    const slider = page.getByRole('slider', { name: /preview seek bar/i });
    await expect(slider).toBeEnabled();

    // Seeking to 50% (6s, inside gap between [0,4] and [8,12]) snaps to nearest valid edge (4s)
    await slider.fill('50');
    // Seeking to 75% (9s, inside second interval [8,12]) sets 9s directly
    await slider.fill('75');

    const assigned = await page.evaluate(() => window.__seekAssignments);
    expect(assigned.some((t) => Math.abs(t - 4) < 0.05)).toBe(true);
    expect(assigned.some((t) => Math.abs(t - 9) < 0.05)).toBe(true);
    expect(assigned.some((t) => Math.abs(t - 6) < 0.05)).toBe(false);
  });

  test('Listen disables seek bar when non-seekable and preserves normal playback controls', async ({
    page
  }) => {
    const noteId = 'nonSeekNote1';
    await stubListenRoutes(page, noteId, { duration: 18 });

    await page.addInitScript(() => {
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return { length: 0, start: () => 0, end: () => 0 };
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByRole('button', { name: /burn note now/i })).toBeVisible();

    const slider = page.getByRole('slider', { name: /playback seek bar/i });
    await expect(slider).toBeDisabled();
    await expect(page.getByText(/seeking isn't available for this recording format/i)).toBeVisible();
    await expect(page.getByTitle('Pause Note')).toBeEnabled();
  });

  test('Listen seeks accurately across multiple seekable intervals', async ({ page }) => {
    const noteId = 'seekOkNote01';
    await stubListenRoutes(page, noteId, { duration: 20 });

    await page.addInitScript(() => {
      window.__listenSeeks = [];
      let current = 0;

      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return 20;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return {
            length: 2,
            start: (i) => [0, 10][i],
            end: (i) => [5, 20][i]
          };
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          return current;
        },
        set(val) {
          window.__listenSeeks.push(val);
          current = val;
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('loadedmetadata'));
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();

    const slider = page.getByRole('slider', { name: /playback seek bar/i });
    await expect(slider).toBeEnabled();

    // 75% -> 15s (inside second interval [10,20])
    await slider.fill('75');
    // 35% -> 7s (gap between [0,5] and [10,20] -> clamped to 5s)
    await slider.fill('35');

    const seeks = await page.evaluate(() => window.__listenSeeks);
    expect(seeks.some((t) => Math.abs(t - 15) < 0.05)).toBe(true);
    expect(seeks.some((t) => Math.abs(t - 5) < 0.05)).toBe(true);
    expect(seeks.some((t) => Math.abs(t - 7) < 0.05)).toBe(false);
  });

  test('Listen suppresses expected AbortError on intentional pause, while surfacing genuine play errors', async ({
    page
  }) => {
    const noteId = 'abortTest001';
    await stubListenRoutes(page, noteId, { duration: 14 });

    await page.addInitScript(() => {
      let rejectPendingPlay = null;
      let mode = 'resolve';
      window.__setPlayMode = (next) => {
        mode = next;
      };

      HTMLMediaElement.prototype.play = function play() {
        if (mode === 'resolve') {
          Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
          this.dispatchEvent(new Event('playing'));
          return Promise.resolve();
        }
        if (mode === 'fail') {
          return Promise.reject(new DOMException('Unsupported source', 'NotSupportedError'));
        }
        // mode === 'abort': stays pending until pause() interrupts it with AbortError
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        return new Promise((_resolve, reject) => {
          rejectPendingPlay = reject;
        });
      };

      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
        if (rejectPendingPlay) {
          const fn = rejectPendingPlay;
          rejectPendingPlay = null;
          fn(new DOMException('The play() request was interrupted by a call to pause().', 'AbortError'));
        }
      };
    });

    await page.goto(`/listen/${noteId}`);
    // 1. Initial claim & play succeeds cleanly
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();

    // 2. Pause playback
    await page.getByTitle('Pause Note').click();
    await expect(page.getByTitle('Play Note')).toBeVisible();

    // 3. Resume with a pending play() promise, then intentionally interrupt with pause -> AbortError
    await page.evaluate(() => window.__setPlayMode('abort'));
    const hbPromise = page.waitForResponse((res) => res.url().endsWith(`/api/notes/${noteId}/heartbeat`));
    await page.getByTitle('Play Note').click();
    await hbPromise;
    // audio.paused is now false while play() promise is still pending; clicking Play Note triggers pause()
    await page.getByTitle('Play Note').click();

    // Expected AbortError must NOT show any error banner
    await expect(page.getByText(/playback could not (start|resume)/i)).toHaveCount(0);

    // 4. Genuine unexpected error MUST surface a visible recoverable error
    await page.evaluate(() => window.__setPlayMode('fail'));
    await page.getByTitle('Play Note').click();
    await expect(page.getByText(/playback could not resume/i)).toBeVisible();
  });

  test('Listen stalled-seek watchdog pauses playback, stops heartbeat, and restarts within existing session without re-claim or complete', async ({
    page
  }) => {
    const noteId = 'stallNote001';
    const counts = await stubListenRoutes(page, noteId, { duration: 25 });

    await page.addInitScript(() => {
      let seekingState = false;
      window.__loadCount = 0;

      Object.defineProperty(HTMLMediaElement.prototype, 'seeking', {
        configurable: true,
        get() {
          return seekingState;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return 25;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return { length: 1, start: () => 0, end: () => 25 };
        }
      });
      HTMLMediaElement.prototype.load = function load() {
        window.__loadCount += 1;
        seekingState = false;
      };
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('loadedmetadata'));
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
      window.__triggerStalledSeek = (el) => {
        seekingState = true;
        el.dispatchEvent(new Event('seeking'));
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    expect(counts.claim).toBe(1);

    // Trigger a stuck seek (never emits seeked)
    await page.evaluate(() => {
      const audio = document.querySelector('audio');
      window.__triggerStalledSeek(audio);
    });

    // Bounded ~6s watchdog fires -> pauses, shows recovery button, never calls complete
    await expect(page.getByText(/seeking timed out for this audio stream/i)).toBeVisible({
      timeout: 9_000
    });
    const restartBtn = page.getByRole('button', { name: /restart from beginning/i });
    await expect(restartBtn).toBeVisible();
    expect(counts.complete).toBe(0);
    expect(counts.heartbeat).toBe(0);

    // Recovery reloads stream inside the EXISTING claimed session (heartbeat validates, NO second claim)
    const loadBefore = await page.evaluate(() => window.__loadCount);
    await restartBtn.click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    expect(counts.claim).toBe(1);
    expect(counts.heartbeat).toBe(1);
    expect(counts.complete).toBe(0);
    expect(await page.evaluate(() => window.__loadCount)).toBeGreaterThan(loadBefore);
  });

  test('Listen cleans up stalled-seek watchdog timer on client-side route change', async ({
    page
  }) => {
    await stubListenRoutes(page, 'wdNoteA00001', { duration: 20 });
    await stubListenRoutes(page, 'wdNoteB00002', { duration: 30 });

    await page.addInitScript(() => {
      let seekingState = false;
      Object.defineProperty(HTMLMediaElement.prototype, 'seeking', {
        configurable: true,
        get() {
          return seekingState;
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
      window.__startWatchdog = () => {
        seekingState = true;
        document.querySelector('audio')?.dispatchEvent(new Event('seeking'));
      };
    });

    await page.goto('/listen/wdNoteA00001');
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    await page.evaluate(() => window.__startWatchdog());

    // Navigate client-side to noteB before 6s watchdog expires
    await page.evaluate(() => {
      window.history.pushState({}, '', '/listen/wdNoteB00002');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await expect(page.getByText('of 00:30')).toBeVisible();
    // Wait past the 6s window to prove noteA's timer was cleared and cannot leak onto noteB
    await page.waitForTimeout(6_300);
    await expect(page.getByText(/seeking timed out/i)).toHaveCount(0);
    await expect(page.getByText('of 00:30')).toBeVisible();
  });

  test('Infinity-duration audio keeps seeking disabled even when pause exposes a partial seekable range', async ({
    page
  }) => {
    const noteId = 'infSeek00001';
    await stubListenRoutes(page, noteId, { duration: 16 });

    await page.addInitScript(() => {
      let pausedState = true;
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return Infinity;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          // Simulates Brave exposing [0, 3.5] only after pausing an Infinity-duration WebM
          return pausedState
            ? { length: 1, start: () => 0, end: () => 3.5 }
            : { length: 0, start: () => 0, end: () => 0 };
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        pausedState = false;
        Object.defineProperty(this, 'paused', { configurable: true, get: () => pausedState });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        pausedState = true;
        Object.defineProperty(this, 'paused', { configurable: true, get: () => pausedState });
        this.dispatchEvent(new Event('pause'));
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();

    const slider = page.getByRole('slider', { name: /playback seek bar/i });
    await expect(slider).toBeDisabled();

    // Pause exposes seekable = [0, 3.5], but duration is still Infinity -> MUST remain disabled!
    await page.getByTitle('Pause Note').click();
    await expect(page.getByTitle('Play Note')).toBeVisible();
    await expect(slider).toBeDisabled();
    await expect(page.getByText(/seeking isn't available for this recording format/i)).toBeVisible();
    // Server duration is still shown for progress display
    await expect(page.getByText('of 00:16')).toBeVisible();
  });

  test('delayed seeked/playing events after watchdog do not clear recovery state, and normal Play triggers full src-reset recovery', async ({
    page
  }) => {
    const noteId = 'lateEvNote01';
    const counts = await stubListenRoutes(page, noteId, { duration: 25 });

    await page.addInitScript(() => {
      let seekingState = false;
      window.__resetSequence = [];

      Object.defineProperty(HTMLMediaElement.prototype, 'seeking', {
        configurable: true,
        get() {
          return seekingState;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return 25;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return { length: 1, start: () => 0, end: () => 25 };
        }
      });
      const origRemoveAttr = Element.prototype.removeAttribute;
      Element.prototype.removeAttribute = function removeAttribute(name) {
        if (this.tagName === 'AUDIO' && name === 'src') {
          window.__resetSequence.push('removeSrc');
        }
        return origRemoveAttr.call(this, name);
      };
      HTMLMediaElement.prototype.load = function load() {
        window.__resetSequence.push('load');
        seekingState = false;
      };
      HTMLMediaElement.prototype.play = function play() {
        window.__resetSequence.push('play');
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        window.__resetSequence.push('pause');
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
      window.__triggerStalledSeek = () => {
        seekingState = true;
        document.querySelector('audio')?.dispatchEvent(new Event('seeking'));
      };
      window.__emitDelayedEvents = () => {
        const audio = document.querySelector('audio');
        seekingState = false;
        audio?.dispatchEvent(new Event('seeked'));
        audio?.dispatchEvent(new Event('playing'));
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    await page.evaluate(() => window.__triggerStalledSeek());

    await expect(page.getByText(/seeking timed out for this audio stream/i)).toBeVisible({
      timeout: 9_000
    });
    const restartBtn = page.getByRole('button', { name: /restart from beginning/i });
    await expect(restartBtn).toBeVisible();

    // Delayed seeked + playing events MUST NOT clear recovery state or hide Restart from Beginning
    await page.evaluate(() => window.__emitDelayedEvents());
    await expect(restartBtn).toBeVisible();
    await expect(page.getByTitle('Play Note')).toBeVisible();
    await expect(page.getByRole('slider', { name: /playback seek bar/i })).toBeDisabled();

    // Clear sequence before clicking NORMAL Play button -> must execute full pipeline reset recovery
    await page.evaluate(() => {
      window.__resetSequence = [];
    });
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    await expect(restartBtn).toHaveCount(0);

    const seq = await page.evaluate(() => window.__resetSequence);
    expect(seq).toContain('pause');
    expect(seq).toContain('removeSrc');
    expect(seq.filter((s) => s === 'load').length).toBeGreaterThanOrEqual(2);
    expect(counts.claim).toBe(1);
    expect(counts.heartbeat).toBe(1);
    expect(counts.complete).toBe(0);
  });

  test('failed recovery retains Restart from Beginning and error feedback, then succeeds on retry', async ({
    page
  }) => {
    const noteId = 'recFailNote1';
    const counts = await stubListenRoutes(page, noteId, { duration: 25 });

    await page.addInitScript(() => {
      let seekingState = false;
      let failNextPlay = false;
      window.__setFailNextPlay = (val) => {
        failNextPlay = val;
      };

      Object.defineProperty(HTMLMediaElement.prototype, 'seeking', {
        configurable: true,
        get() {
          return seekingState;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return 25;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return { length: 1, start: () => 0, end: () => 25 };
        }
      });
      HTMLMediaElement.prototype.load = function load() {
        seekingState = false;
      };
      HTMLMediaElement.prototype.play = function play() {
        if (failNextPlay) {
          failNextPlay = false;
          return Promise.reject(new DOMException('Decode failed', 'NotSupportedError'));
        }
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
      window.__triggerStalledSeek = () => {
        seekingState = true;
        document.querySelector('audio')?.dispatchEvent(new Event('seeking'));
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    await page.evaluate(() => window.__triggerStalledSeek());

    const restartBtn = page.getByRole('button', { name: /restart from beginning/i });
    await expect(restartBtn).toBeVisible({ timeout: 9_000 });

    // First recovery fails -> Restart from Beginning and error banner MUST remain
    await page.evaluate(() => window.__setFailNextPlay(true));
    await restartBtn.click();
    await expect(page.getByText(/unable to restart playback right now/i)).toBeVisible();
    await expect(restartBtn).toBeVisible();
    expect(counts.claim).toBe(1);
    expect(counts.complete).toBe(0);

    // Second recovery succeeds cleanly within the same session
    await restartBtn.click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    await expect(restartBtn).toHaveCount(0);
    expect(counts.claim).toBe(1);
    expect(counts.heartbeat).toBe(2);
    expect(counts.complete).toBe(0);
  });

  test('expired or revoked session during recovery transitions cleanly to Voice Note Unavailable', async ({
    page
  }) => {
    const noteId = 'expRecNote01';
    const counts = await stubListenRoutes(page, noteId, { duration: 25 });

    await page.addInitScript(() => {
      let seekingState = false;
      Object.defineProperty(HTMLMediaElement.prototype, 'seeking', {
        configurable: true,
        get() {
          return seekingState;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return 25;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seekable', {
        configurable: true,
        get() {
          return { length: 1, start: () => 0, end: () => 25 };
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
      window.__triggerStalledSeek = () => {
        seekingState = true;
        document.querySelector('audio')?.dispatchEvent(new Event('seeking'));
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    await page.evaluate(() => window.__triggerStalledSeek());

    const restartBtn = page.getByRole('button', { name: /restart from beginning/i });
    await expect(restartBtn).toBeVisible({ timeout: 9_000 });

    // Session expires/revokes before user clicks Restart -> heartbeat returns 404
    await page.route(`**/api/notes/${noteId}/heartbeat`, async (route) => {
      counts.heartbeat += 1;
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Message expired or destroyed' })
      });
    });

    await restartBtn.click();
    await expect(page.getByRole('heading', { name: /voice note unavailable/i })).toBeVisible();
    await expect(restartBtn).toHaveCount(0);
    expect(counts.claim).toBe(1);
    expect(counts.heartbeat).toBe(1);
    expect(counts.complete).toBe(0);
  });

  test('frozen readyState-4 playback triggers recovery, genuinely cancels heartbeat timer, and restarts from beginning via existing session', async ({
    page
  }) => {
    const noteId = 'frozenPlay01';
    const counts = await stubListenRoutes(page, noteId, { duration: 20 });

    await page.addInitScript(() => {
      const origSetInterval = window.setInterval.bind(window);
      const origClearInterval = window.clearInterval.bind(window);
      window.__hbIntervalIds = [];
      window.__clearedHbIntervalIds = [];

      window.setInterval = (fn, ms, ...args) => {
        const id = origSetInterval(fn, ms, ...args);
        if (ms === 60_000) window.__hbIntervalIds.push(id);
        return id;
      };
      window.clearInterval = (id) => {
        if (window.__hbIntervalIds.includes(id)) {
          window.__clearedHbIntervalIds.push(id);
        }
        return origClearInterval(id);
      };

      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return Infinity;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'readyState', {
        configurable: true,
        get() {
          return 4;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'seeking', {
        configurable: true,
        get() {
          return false;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          return 12.293792;
        }
      });
      HTMLMediaElement.prototype.load = function load() {};
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();

    const activeHbIds = await page.evaluate(() => window.__hbIntervalIds);
    expect(activeHbIds.length).toBeGreaterThanOrEqual(1);

    // Wait for real 5s monotonic progress-stall detection
    await expect(page.getByText(/playback appears to have stalled.*restart from the beginning/i)).toBeVisible({
      timeout: 8_500
    });
    const restartBtn = page.getByRole('button', { name: /restart from beginning/i });
    await expect(restartBtn).toBeVisible();

    // Heartbeat interval MUST have been explicitly cancelled via clearInterval
    const clearedHbIds = await page.evaluate(() => window.__clearedHbIntervalIds);
    for (const id of activeHbIds) {
      expect(clearedHbIds).toContain(id);
    }

    // No automatic restart, no second claim, no accidental complete
    expect(counts.claim).toBe(1);
    expect(counts.complete).toBe(0);
    expect(counts.heartbeat).toBe(0);

    // Explicit restart validates existing session via heartbeat and resumes cleanly
    await restartBtn.click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    expect(counts.claim).toBe(1);
    expect(counts.heartbeat).toBe(1);
    expect(counts.complete).toBe(0);
  });

  test('normal buffering (readyState < 3) does NOT trigger playback stall recovery', async ({
    page
  }) => {
    const noteId = 'bufferOk0001';
    await stubListenRoutes(page, noteId, { duration: 20 });

    await page.addInitScript(() => {
      Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
        configurable: true,
        get() {
          return Infinity;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'readyState', {
        configurable: true,
        get() {
          return 2; // HAVE_CURRENT_DATA (buffering)
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          return 4.0;
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();

    await page.waitForTimeout(6_200);
    await expect(page.getByText(/playback appears to have stalled/i)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /restart from beginning/i })).toHaveCount(0);
    await expect(page.getByTitle('Pause Note')).toBeVisible();
  });

  test('advancing playback and intentional pause do NOT trigger stall recovery', async ({
    page
  }) => {
    const noteId = 'advanceOk001';
    await stubListenRoutes(page, noteId, { duration: 20 });

    await page.addInitScript(() => {
      let cur = 1.0;
      window.__advanceCur = () => {
        cur += 0.5;
      };
      Object.defineProperty(HTMLMediaElement.prototype, 'readyState', {
        configurable: true,
        get() {
          return 4;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          return cur;
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();

    for (let i = 0; i < 4; i += 1) {
      await page.waitForTimeout(1_500);
      await page.evaluate(() => window.__advanceCur());
    }
    await expect(page.getByText(/playback appears to have stalled/i)).toHaveCount(0);

    // Intentional pause does not trigger recovery
    await page.getByTitle('Pause Note').click();
    await expect(page.getByTitle('Play Note')).toBeVisible();
    await page.waitForTimeout(2_000);
    await expect(page.getByText(/playback appears to have stalled/i)).toHaveCount(0);
  });

  test('hidden tab and delayed timer callbacks reset the observation window without false stall detection', async ({
    page
  }) => {
    const noteId = 'visGapNote01';
    await stubListenRoutes(page, noteId, { duration: 20 });

    await page.addInitScript(() => {
      let visibility = 'visible';
      let perfOffset = 0;
      const origPerfNow = performance.now.bind(performance);
      performance.now = () => origPerfNow() + perfOffset;

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get() {
          return visibility;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'readyState', {
        configurable: true,
        get() {
          return 4;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          return 6.0;
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
      window.__setVisibility = (next) => {
        visibility = next;
        document.dispatchEvent(new Event('visibilitychange'));
      };
      window.__jumpPerfClock = (ms) => {
        perfOffset += ms;
      };
    });

    await page.goto(`/listen/${noteId}`);
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();

    // Hidden tab -> stays hidden past 5s without false stall
    await page.evaluate(() => window.__setVisibility('hidden'));
    await page.waitForTimeout(5_500);
    await expect(page.getByText(/playback appears to have stalled/i)).toHaveCount(0);

    // Return to visible -> fresh observation window starts; simulate throttled timer jump (> 2.5s)
    await page.evaluate(() => {
      window.__setVisibility('visible');
      window.__jumpPerfClock(10_000);
    });
    await page.waitForTimeout(2_000);
    // Delayed callback must reset the window, NOT trigger recovery immediately
    await expect(page.getByText(/playback appears to have stalled/i)).toHaveCount(0);
  });

  test('natural completion does not trigger recovery, and route change cleans up progress-monitor interval', async ({
    page
  }) => {
    const countsA = await stubListenRoutes(page, 'pmNoteA00001', { duration: 20 });
    await stubListenRoutes(page, 'pmNoteB00002', { duration: 15 });

    await page.addInitScript(() => {
      const origSetInterval = window.setInterval.bind(window);
      const origClearInterval = window.clearInterval.bind(window);
      window.__pmIntervalIds = [];
      window.__clearedPmIntervalIds = [];

      window.setInterval = (fn, ms, ...args) => {
        const id = origSetInterval(fn, ms, ...args);
        if (ms === 1_000) window.__pmIntervalIds.push(id);
        return id;
      };
      window.clearInterval = (id) => {
        if (window.__pmIntervalIds.includes(id)) {
          window.__clearedPmIntervalIds.push(id);
        }
        return origClearInterval(id);
      };

      Object.defineProperty(HTMLMediaElement.prototype, 'readyState', {
        configurable: true,
        get() {
          return 4;
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        configurable: true,
        get() {
          return 2.0;
        }
      });
      HTMLMediaElement.prototype.play = function play() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => false });
        this.dispatchEvent(new Event('playing'));
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, 'paused', { configurable: true, get: () => true });
      };
    });

    // 1. Route change cleans up the 1000ms progress-monitor interval
    await page.goto('/listen/pmNoteA00001');
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    const firstPmIds = await page.evaluate(() => [...window.__pmIntervalIds]);
    expect(firstPmIds.length).toBeGreaterThanOrEqual(1);

    await page.evaluate(() => {
      window.history.pushState({}, '', '/listen/pmNoteB00002');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.getByText('of 00:15')).toBeVisible();
    const clearedAfterRouteChange = await page.evaluate(() => window.__clearedPmIntervalIds);
    for (const id of firstPmIds) {
      expect(clearedAfterRouteChange).toContain(id);
    }
    expect(countsA.complete).toBe(0);

    // 2. Natural ended completes cleanly without triggering stall recovery
    await page.getByTitle('Play Note').click();
    await expect(page.getByTitle('Pause Note')).toBeVisible();
    await page.evaluate(() => {
      document.querySelector('audio')?.dispatchEvent(new Event('ended'));
    });
    await expect(page.getByRole('heading', { name: /voice note unavailable/i })).toBeVisible();
    await expect(page.getByText(/playback appears to have stalled/i)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /restart from beginning/i })).toHaveCount(0);
  });
});
