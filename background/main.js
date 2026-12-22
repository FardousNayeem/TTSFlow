/* =========================================================================
   Background entry point: lifecycle wiring and message routing.
   ========================================================================= */

const Arbiter = globalThis.TTSFlowArbiter;
const Piper = globalThis.TTSFlowPiper;

// A restart must never resume reading on its own.
browser.runtime.onStartup.addListener(Arbiter.clearState);
browser.runtime.onInstalled.addListener(async (details) => {
  Arbiter.clearState();
  if (!details || details.reason !== 'install') return;

  // First install only; updates keep whatever the reader has set. Reading
  // starts at 1.25× and a neural voice starts downloading straight away
  // (see "First voice" below). Settings opens to show the download.
  try {
    await browser.storage.local.set({
      speed: 1.25,
      welcomePending: true,
      autoVoice: { state: 'pending' }
    });
  } catch (e) {
    return;
  }
  runFirstVoice().catch(() => {});
  if (!details.temporary) browser.runtime.openOptionsPage().catch(() => {});
});

browser.tabs.onRemoved.addListener((tabId) => Arbiter.releaseTab(tabId));

/* ---------------------------------------------------------------------
   First voice

   A new install downloads one neural voice — Alan (British English) for
   English, a known-good voice for other languages — and switches to it
   when it is ready, unless the reader has picked a voice in the meantime.
   Until then reading uses the system voice.

   Progress lives in storage under "autoVoice", so the settings page and
   the reader's voice button can show it. Settings and the reader ask for
   the download when they open (TTSFLOW_FIRST_VOICE); their waiting
   request also keeps this background page alive through a long download.
   A download cut short (browser closed) resumes the next time either asks.
   --------------------------------------------------------------------- */

const FIRST_VOICES = {
  en: ['en_GB-alan-medium', 'en_GB-alba-medium', 'en_US-amy-medium'],
  es: ['es_ES-davefx-medium'],
  vi: ['vi_VN-vais1000-medium'],
  sv: ['sv_SE-nst-medium']
};
const QUALITY_ORDER = ['medium', 'low', 'high', 'x_low'];

function browserLanguages() {
  const langs = [...(navigator.languages || []), navigator.language, 'en']
    .filter(Boolean)
    .map((tag) => tag.toLowerCase().split(/[-_]/)[0]);
  return [...new Set(langs)];
}

function pickFirstVoice(voices) {
  const catalogue = voices.filter((v) => !v.custom);
  for (const lang of browserLanguages()) {
    const inLang = catalogue.filter((v) => (v.languageCode || '').toLowerCase().split(/[-_]/)[0] === lang);
    if (!inLang.length) continue;
    for (const id of FIRST_VOICES[lang] || []) {
      const hit = inLang.find((v) => v.id === id);
      if (hit) return hit;
    }
    const single = inLang.filter((v) => (v.speakers || 1) === 1);
    const pool = single.length ? single : inLang;
    pool.sort((a, b) => QUALITY_ORDER.indexOf(a.quality) - QUALITY_ORDER.indexOf(b.quality));
    return pool[0];
  }
  return null;
}

let firstVoiceRun = null;

function runFirstVoice() {
  if (!firstVoiceRun) {
    firstVoiceRun = firstVoice().finally(() => {
      firstVoiceRun = null;
    });
  }
  return firstVoiceRun;
}

async function setFirstVoiceState(patch) {
  const { autoVoice } = await browser.storage.local.get('autoVoice');
  if (!autoVoice) return null;
  const next = { ...autoVoice, ...patch };
  await browser.storage.local.set({ autoVoice: next });
  return next;
}

async function firstVoice() {
  const { autoVoice } = await browser.storage.local.get('autoVoice');
  if (!autoVoice) return { ok: true, done: true };

  try {
    const reply = await listAndCache();
    if (!reply || !reply.voices) throw new Error((reply && reply.error) || 'Piper runtime unavailable');
    const voice = reply.voices.find((v) => v.id === autoVoice.voiceId) || pickFirstVoice(reply.voices);
    if (!voice) {
      await browser.storage.local.remove('autoVoice');
      return { ok: true, done: true };
    }

    await setFirstVoiceState({
      state: 'downloading', voiceId: voice.id, name: voice.name,
      language: voice.languageName || '', languageCode: voice.languageCode || '', quality: voice.quality || '',
      loaded: 0, total: voice.bytes, error: ''
    });

    if (!voice.installed) {
      let lastWrite = 0;
      const onProgress = (voiceId, loaded, total) => {
        const now = Date.now();
        if (voiceId !== voice.id || now - lastWrite < 700) return;
        lastWrite = now;
        setFirstVoiceState({ loaded, total: total || voice.bytes }).catch(() => {});
      };
      firstVoiceProgress = onProgress;
      try {
        await Piper.download(voice.id, null);
      } finally {
        firstVoiceProgress = null;
      }
    }

    // Switch first, then clear the entry, so pages watching it see the
    // new voice already in place when the download is reported done.
    const { autoVoice: latest } = await browser.storage.local.get('autoVoice');
    if (latest && !latest.userPicked) {
      firstVoiceWriting = voice.id;
      await browser.storage.local.set({
        engine: 'piper', voiceId: voice.id, voiceName: voice.name, voiceSpeaker: 0
      });
    }
    await browser.storage.local.remove('autoVoice');
    // The saved list still says "not downloaded" for it.
    listAndCache().catch(() => {});
    return { ok: true, done: true, voiceId: voice.id };
  } catch (error) {
    await setFirstVoiceState({ state: 'failed', error: String((error && error.message) || error) }).catch(() => {});
    return { error: String((error && error.message) || error) };
  }
}

let firstVoiceProgress = null;
// The voice this page itself is switching to: its own write must not count
// as the reader picking a voice.
let firstVoiceWriting = '';
Piper.onProgress((voiceId, loaded, total) => {
  if (firstVoiceProgress) firstVoiceProgress(voiceId, loaded, total);
});

// A voice picked anywhere while the first one downloads is the reader's
// choice: the finished download must not replace it.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!('engine' in changes || 'voiceId' in changes || 'voiceName' in changes)) return;
  if (changes.voiceId && firstVoiceWriting && changes.voiceId.newValue === firstVoiceWriting) return;
  setFirstVoiceState({ userPicked: true }).catch(() => {});
});

/* ---------------------------------------------------------------------
   Reading session port.

   The reading tab holds this open for as long as it is reading. It keeps
   this event page alive across long sentences — Firefox unloads idle event
   pages, and a connected port is the supported way to say "still busy" —
   and its disconnect is the signal to tear playback down when the tab is
   closed or navigates away.
   --------------------------------------------------------------------- */

let readingPorts = 0;

// A chapter handoff drops the port for the second or two between one page
// unloading and the next connecting. Shutting down at once threw away the
// loaded voice model, so every new chapter paid for loading it again.
const SHUTDOWN_GRACE_MS = 15000;
let shutdownTimer = null;

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ttsflow-session') return;
  readingPorts++;
  clearTimeout(shutdownTimer);

  port.onDisconnect.addListener(() => {
    readingPorts = Math.max(0, readingPorts - 1);
    if (readingPorts > 0) return;
    // Nothing should keep talking while the grace period runs.
    Piper.stop();
    clearTimeout(shutdownTimer);
    const tryShutdown = () => {
      if (readingPorts !== 0) return;
      // A voice download outlives the reader that started it; killing the
      // worker mid-transfer left the settings page waiting forever.
      if (Piper.isBusy()) {
        shutdownTimer = setTimeout(tryShutdown, SHUTDOWN_GRACE_MS);
        return;
      }
      Piper.shutdown();
    };
    shutdownTimer = setTimeout(tryShutdown, SHUTDOWN_GRACE_MS);
  });
});

/* ---------------------------------------------------------------------
   Messages
   --------------------------------------------------------------------- */

// Messages this background page itself broadcasts. runtime.sendMessage can
// echo back here, and routing them would answer "unknown action" to nobody.
const BROADCASTS = new Set([
  'TTSFLOW_PIPER_PROGRESS',
  'TTSFLOW_PIPER_ENDED',
  'TTSFLOW_PIPER_ERROR',
  'TTSFLOW_PIPER_PREVIEW_ENDED'
]);

// The first list of a session waits for the Piper worker to start and for
// the catalogue to come from Hugging Face. The last good list is kept, so
// the voice picker and settings can show it at once and refresh after.
async function listAndCache() {
  const reply = await Piper.list();
  if (reply && Array.isArray(reply.voices) && reply.voices.length) {
    browser.storage.local.set({ piperCatalogue: reply.voices }).catch(() => {});
  }
  return reply;
}

async function route(request, sender) {
  const tabId = sender.tab ? sender.tab.id : null;
  const { action } = request;

  // Ownership actions. Only those touch the arbiter's stored state, so the
  // per-sentence Piper traffic does not pay for a storage read each time.
  if (Arbiter.ACTIONS.has(action)) return Arbiter.handle(action, tabId, request);

  switch (action) {
    case 'TTSFLOW_PIPER_LIST':
      return listAndCache();

    case 'TTSFLOW_FIRST_VOICE':
      return runFirstVoice();

    // The dock's logo. Firefox 149+ opens the popup without a click on the
    // toolbar button; older versions and Android refuse, and the reader
    // then says where the button is.
    case 'TTSFLOW_OPEN_POPUP':
      try {
        await browser.action.openPopup(sender.tab ? { windowId: sender.tab.windowId } : undefined);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }

    case 'TTSFLOW_PIPER_DOWNLOAD':
      return Piper.download(request.voiceId, tabId);

    case 'TTSFLOW_PIPER_ADD_CUSTOM':
      return Piper.addCustom({ voiceId: request.voiceId, name: request.name });

    case 'TTSFLOW_PIPER_REMOVE':
      return Piper.remove(request.voiceId);

    case 'TTSFLOW_PIPER_FLUSH':
      return Piper.flush();

    case 'TTSFLOW_PIPER_SPEAK':
      return Piper.speak({
        text: request.text,
        nextText: request.nextText,
        voiceId: request.voiceId,
        speaker: request.speaker,
        rate: request.rate,
        // Dropped here before, so the pitch setting never reached neural
        // voices even though the settings page says it works with them.
        pitch: request.pitch,
        tabId
      });

    // Transport controls name their tab. A tab that has just lost the
    // reader to another one tears down with a stop, and that stop used to
    // land after the new tab's first sentence and silence it for good.
    case 'TTSFLOW_PIPER_PAUSE':
      return Piper.isListener(tabId) ? Piper.pause() : { ok: true, ignored: true };

    case 'TTSFLOW_PIPER_RESUME':
      return Piper.isListener(tabId) ? Piper.resume() : { ok: true, ignored: true };

    case 'TTSFLOW_PIPER_STOP':
      return Piper.isListener(tabId) ? Piper.stop() : { ok: true, ignored: true };

    case 'TTSFLOW_PIPER_RATE':
      return Piper.isListener(tabId) ? Piper.setRate(request.rate) : { ok: true, ignored: true };

    case 'TTSFLOW_PIPER_PREVIEW':
      return Piper.previewVoice({
        tabId,
        voiceId: request.voiceId,
        speaker: request.speaker,
        rate: request.rate,
        pitch: request.pitch,
        text: request.text
      });

    case 'TTSFLOW_PIPER_PREVIEW_STOP':
      return Piper.stopPreview();

    // Derived data only: saved reading positions and synthesised audio.
    // Downloaded voice models are deliberately untouched — those are large,
    // deliberate downloads with their own delete controls.
    case 'TTSFLOW_CLEAR_CACHE': {
      const { positions = {} } = await browser.storage.local.get('positions');
      const count = Object.keys(positions).length;
      await browser.storage.local.remove('positions');
      const audio = Piper.clearAudioCache();
      return { ok: true, positions: count, audio };
    }

    default:
      return { ok: false, error: `unknown action: ${action}` };
  }
}

browser.runtime.onMessage.addListener((request, sender) => {
  if (!request || typeof request.action !== 'string') return false;
  if (!request.action.startsWith('TTSFLOW_')) return false;
  if (BROADCASTS.has(request.action)) return false;

  // Returning a promise is the Firefox way to reply asynchronously.
  return route(request, sender).catch((error) => ({
    ok: false,
    error: String((error && error.message) || error)
  }));
});
