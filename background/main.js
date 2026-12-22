/* =========================================================================
   Background entry point: lifecycle wiring and message routing.
   ========================================================================= */

const Arbiter = globalThis.TTSFlowArbiter;
const Piper = globalThis.TTSFlowPiper;

// A restart must never resume reading on its own.
browser.runtime.onStartup.addListener(Arbiter.clearState);
browser.runtime.onInstalled.addListener((details) => {
  Arbiter.clearState();
  // First install only: open Settings, where a card suggests a neural
  // voice in the reader's language. Updates stay quiet.
  if (details && details.reason === 'install' && !details.temporary) {
    browser.storage.local.set({ welcomePending: true }).then(
      () => browser.runtime.openOptionsPage(),
      () => {}
    );
  }
});

browser.tabs.onRemoved.addListener((tabId) => Arbiter.releaseTab(tabId));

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
