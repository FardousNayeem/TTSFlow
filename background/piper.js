/* =========================================================================
   Piper neural TTS host.

   Inference runs in a worker; audio plays from an <audio> element on this
   background page rather than in the content script. Firefox event pages
   have a DOM, so that is available here, and it buys three things:

     - the host page's CSP cannot block the audio (no media-src, blob: or
       data: restrictions apply to an extension page)
     - preservesPitch works, so the speed slider does not chipmunk the voice
     - audio survives the navigation between chapters

   The reading tab keeps a port open while it reads, which both holds this
   event page alive and stops playback the moment the tab goes away.
   ========================================================================= */

globalThis.TTSFlowPiper = (() => {
  const SYNTH_CACHE_LIMIT = 8;

  let worker = null;
  let workerReady = null;
  let nextRequestId = 1;
  const pending = new Map();

  // voiceId \u0000 speaker \u0000 text -> ArrayBuffer of WAV
  const synthCache = new Map();
  const inFlight = new Map();

  let audio = null;
  let currentUrl = null;
  // The reading tab. Downloads report to whoever asked for them instead,
  // tracked separately: a download started from the settings page used to
  // overwrite this, and the reader stopped hearing that its sentence ended.
  let listenerTabId = null;
  const downloadTabs = new Map(); // voiceId -> tabId
  const progressListeners = new Set(); // (voiceId, loaded, total) => void
  let playToken = 0;
  let currentPitch = 1;
  let stopping = false;
  // Pause pressed while a sentence was still being synthesised. The audio
  // element had nothing to pause yet, so the sentence used to start playing
  // a second later anyway.
  let pausedByUser = false;

  // voiceId -> promise, so two requests for one model share one transfer.
  const downloads = new Map();

  // A separate element for settings previews, so auditioning a voice never
  // clobbers the src of a reader that is mid-sentence.
  let preview = null;
  let previewUrl = null;
  // Stop pressed while a preview was still synthesising must win.
  let previewToken = 0;
  // The reader tab that asked for a preview from its voice picker, so the
  // "ended" notice reaches it even when it is not the reading tab.
  let previewTabId = null;

  const PREVIEW_TEXT =
    'The lantern swung once, then went out. ' +
    'Somewhere below, a door closed and the stairs began to creak.';

  /* ------------------------------------------------------------------
     Worker plumbing
     ------------------------------------------------------------------ */

  function startWorker() {
    if (workerReady) return workerReady;

    workerReady = new Promise((resolve, reject) => {
      try {
        worker = new Worker(browser.runtime.getURL('piper/worker.js'), { type: 'module' });
      } catch (error) {
        workerReady = null;
        reject(new Error(`could not start Piper worker: ${error.message}`));
        return;
      }

      const failAll = (message) => {
        failPending(message);
        worker = null;
        workerReady = null;
      };

      worker.onerror = (event) => {
        const message =
          event.message ||
          'Piper runtime failed to load. Run `npm install && npm run vendor` in the ' +
            'extension folder, then reload the add-on.';
        reject(new Error(message));
        failAll(message);
      };

      worker.onmessage = (event) => {
        const data = event.data || {};

        if (data.event === 'ready') {
          resolve();
          return;
        }

        if (data.event === 'progress') {
          for (const listener of progressListeners) {
            try {
              listener(data.voiceId, data.loaded, data.total);
            } catch (e) {
              /* a listener's problem, not the download's */
            }
          }
          broadcast(
            {
              action: 'TTSFLOW_PIPER_PROGRESS',
              voiceId: data.voiceId,
              loaded: data.loaded,
              total: data.total
            },
            downloadTabs.get(data.voiceId)
          );
          return;
        }

        const entry = pending.get(data.id);
        if (!entry) return;
        pending.delete(data.id);
        if (data.ok) entry.resolve(data);
        else entry.reject(new Error(data.error || 'Piper worker error'));
      };
    });

    return workerReady;
  }

  // Rejects every request still waiting on the worker. A worker torn down
  // with requests outstanding left their promises hanging forever: a voice
  // download started from the settings page never finished or failed.
  function failPending(message) {
    for (const [, entry] of pending) entry.reject(new Error(message));
    pending.clear();
  }

  async function call(action, payload, transfer) {
    await startWorker();
    const id = nextRequestId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, action, payload }, transfer || []);
    });
  }

  // Two audiences: content scripts (the reader) reachable only via
  // tabs.sendMessage, and extension pages (options, popup) reachable only via
  // runtime.sendMessage. Both rejections are expected when nobody is
  // listening, so both are swallowed.
  function broadcast(message, tabId = listenerTabId) {
    Promise.resolve(browser.runtime.sendMessage(message)).catch(() => {});
    if (tabId != null) {
      Promise.resolve(browser.tabs.sendMessage(tabId, message)).catch(() => {});
    }
  }

  /* ------------------------------------------------------------------
     Synthesis, with a small cache so the reader can look ahead
     ------------------------------------------------------------------ */

  function cacheKey(voiceId, speaker, text) {
    return `${voiceId}\u0000${speaker || 0}\u0000${text}`;
  }

  function remember(key, wav) {
    synthCache.set(key, wav);
    while (synthCache.size > SYNTH_CACHE_LIMIT) {
      synthCache.delete(synthCache.keys().next().value);
    }
  }

  function synthesize(voiceId, text, speaker = 0) {
    const key = cacheKey(voiceId, speaker, text);

    const cached = synthCache.get(key);
    if (cached) return Promise.resolve(cached);

    const running = inFlight.get(key);
    if (running) return running;

    const request = call('synth', { text, voiceId, speaker: speaker || 0 })
      .then((data) => {
        inFlight.delete(key);
        remember(key, data.wav);
        return data.wav;
      })
      .catch((error) => {
        inFlight.delete(key);
        throw error;
      });

    inFlight.set(key, request);
    return request;
  }

  /* ------------------------------------------------------------------
     Playback
     ------------------------------------------------------------------ */

  function ensureAudio() {
    if (audio) return audio;

    audio = new Audio();
    // Change tempo without raising pitch, so the speed slider stays usable.
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;

    // The token lets the reader ignore an end that belongs to a sentence it
    // has already moved past; acting on it skipped the sentence after.
    audio.onended = () => {
      broadcast({ action: 'TTSFLOW_PIPER_ENDED', token: playToken });
    };

    audio.onerror = () => {
      if (stopping || !audio.getAttribute('src')) return; // our own teardown
      broadcast({
        action: 'TTSFLOW_PIPER_ERROR',
        error: 'audio playback failed'
      });
    };

    return audio;
  }

  /* ------------------------------------------------------------------
     Pitch

     VITS takes only [noise_scale, length_scale, noise_w] — there is no
     pitch input, so pitch cannot come from synthesis. Instead the WAV is
     re-labelled with a scaled sample rate, which resamples it on playback:
     pitch goes up by P and duration goes down by P. Playing that back at
     rate/P with preservesPitch on stretches the duration back to where it
     belongs, leaving pitch shifted and tempo untouched. Costs 8 bytes of
     header rewriting rather than a resampling pass.
     ------------------------------------------------------------------ */

  function applyPitch(wav, pitch) {
    if (!pitch || Math.abs(pitch - 1) < 0.01) return wav;

    // Copy: the original stays in the synth cache and must not be mutated,
    // or repeated playback would compound the shift.
    const copy = wav.slice(0);
    const view = new DataView(copy);
    if (view.byteLength < 44) return wav;

    const channels = view.getUint16(22, true);
    const sampleRate = view.getUint32(24, true);
    if (!sampleRate) return wav;

    view.setUint32(24, Math.round(sampleRate * pitch), true);
    view.setUint32(28, Math.round(channels * 2 * sampleRate * pitch), true);
    return copy;
  }

  // Playback rate that yields the requested tempo once pitch resampling is
  // taken into account. Clamped to what media elements actually honour.
  function effectiveRate(rate, pitch) {
    return Math.min(4, Math.max(0.25, (rate || 1) / (pitch || 1)));
  }

  function releaseUrl() {
    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
      currentUrl = null;
    }
  }

  async function speak({ text, nextText, voiceId, speaker, rate, pitch, tabId }) {
    listenerTabId = tabId;
    currentPitch = pitch || 1;
    pausedByUser = false;
    const token = ++playToken;

    // An interruption (voice change, sentence jump) arrives while audio is
    // still playing. Synthesising the replacement can take seconds, so cut
    // the old audio now rather than letting the previous voice talk over the
    // decision. At the normal end of a sentence the element has already
    // ended, so this does nothing and the lookahead stays gapless.
    if (audio && !audio.paused) audio.pause();

    const wav = await synthesize(voiceId, text, speaker);
    // A stop, a jump, or a newer sentence landed while we were synthesising.
    if (token !== playToken) return { ok: true, superseded: true };

    const element = ensureAudio();
    element.pause();
    releaseUrl();

    currentUrl = URL.createObjectURL(
      new Blob([applyPitch(wav, currentPitch)], { type: 'audio/wav' })
    );
    element.src = currentUrl;
    element.playbackRate = effectiveRate(rate, currentPitch);
    // Loaded but held: resume() starts it from the beginning.
    if (!pausedByUser) await element.play();

    // Warm the next sentence while this one plays. Failures here are not
    // interesting — the sentence will simply be synthesised on demand.
    if (nextText) synthesize(voiceId, nextText, speaker).catch(() => {});

    return { ok: true, token };
  }

  function pause() {
    pausedByUser = true;
    if (audio) audio.pause();
    return { ok: true };
  }

  async function resume() {
    pausedByUser = false;
    if (audio && audio.getAttribute('src')) await audio.play();
    return { ok: true };
  }

  function stop() {
    playToken++;
    pausedByUser = false;
    if (audio) {
      // Clearing src and calling load() makes Firefox fire an error event,
      // which the reader used to read as "the neural voice failed" and fall
      // back to a system voice on every Stop press. Flag the teardown so the
      // handler can tell it apart from a real failure.
      stopping = true;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      stopping = false;
    }
    releaseUrl();
    return { ok: true };
  }

  function setRate(rate) {
    if (audio) audio.playbackRate = effectiveRate(rate, currentPitch);
    return { ok: true };
  }

  /* ------------------------------------------------------------------
     Preview

     Auditioning a voice from the settings page must not disturb a reader
     that may be mid-sentence in another tab, so it gets its own element and
     never touches playToken or the reader's audio.
     ------------------------------------------------------------------ */

  function ensurePreview() {
    if (preview) return preview;
    preview = new Audio();
    preview.preservesPitch = true;
    preview.mozPreservesPitch = true;
    preview.onended = () => broadcast({ action: 'TTSFLOW_PIPER_PREVIEW_ENDED' }, previewTabId);
    return preview;
  }

  function stopPreview() {
    previewToken++;
    if (preview) preview.pause();
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    return { ok: true };
  }

  async function previewVoice({ voiceId, speaker, rate, pitch, text, tabId }) {
    stopPreview();
    previewTabId = tabId == null ? null : tabId;
    const token = previewToken;
    const wav = await synthesize(voiceId, text || PREVIEW_TEXT, speaker);
    if (token !== previewToken) return { ok: true, superseded: true };

    const element = ensurePreview();
    previewUrl = URL.createObjectURL(
      new Blob([applyPitch(wav, pitch || 1)], { type: 'audio/wav' })
    );
    element.src = previewUrl;
    element.playbackRate = effectiveRate(rate, pitch);
    await element.play();
    return { ok: true };
  }

  /* ------------------------------------------------------------------
     Voice library
     ------------------------------------------------------------------ */

  async function list() {
    return call('list');
  }

  function download(voiceId, tabId) {
    if (tabId != null) downloadTabs.set(voiceId, tabId);
    if (downloads.has(voiceId)) return downloads.get(voiceId);
    const request = call('download', { voiceId }).finally(() => {
      downloads.delete(voiceId);
      downloadTabs.delete(voiceId);
    });
    downloads.set(voiceId, request);
    return request;
  }

  // Whether a transport command from this tab may touch playback. Commands
  // without a tab (extension pages) and before any reader spoke always may.
  function isListener(tabId) {
    return tabId == null || listenerTabId == null || tabId === listenerTabId;
  }

  // A download keeps the runtime busy even when no tab is reading.
  function isBusy() {
    return downloads.size > 0;
  }

  // Files are already in place (the settings page wrote them); the worker
  // checks they are a working voice and lists it.
  function addCustom({ voiceId, name }) {
    return call('addCustom', { voiceId, name });
  }

  async function remove(voiceId) {
    for (const key of [...synthCache.keys()]) {
      if (key.startsWith(`${voiceId}\u0000`)) synthCache.delete(key);
    }
    return call('remove', { voiceId });
  }

  async function flush() {
    synthCache.clear();
    return call('flush');
  }

  // The popup's and settings page's "Clear cache": synthesised audio only.
  function clearAudioCache() {
    stopPreview();
    const cleared = synthCache.size;
    synthCache.clear();
    inFlight.clear();
    return cleared;
  }

  // Called once no tab is reading: drop audio and let the worker go, so an
  // idle browser is not holding the runtime in memory.
  function shutdown() {
    stop();
    stopPreview();
    preview = null;
    synthCache.clear();
    inFlight.clear();
    listenerTabId = null;
    if (worker) {
      worker.terminate();
      worker = null;
      workerReady = null;
      failPending('Piper runtime was shut down');
    }
  }

  return {
    speak, pause, resume, stop, setRate,
    previewVoice, stopPreview, PREVIEW_TEXT,
    list, download, remove, flush, addCustom,
    onProgress: (listener) => progressListeners.add(listener),
    clearAudioCache, shutdown, isBusy, isListener
  };
})();
