/* =========================================================================
   Speech engines.

   Both expose the same surface so the reader never branches on engine:

     init()                       prepare, may reject
     speak(text, opts)            begin one sentence
     pause() / resume()           may restart the sentence (see below)
     stop()                       cancel everything
     setRate(rate)                live speed change
     onended / onerror            callbacks the reader assigns

   `native` drives the browser's own speechSynthesis. `piper` is a remote
   control for the neural voices, which are synthesised and played in the
   background page.
   ========================================================================= */

(() => {
  'use strict';

  const NS = (globalThis.TTSFlow = globalThis.TTSFlow || {});
  if (NS.engines) return;

  async function bg(action, extra) {
    try {
      const reply = await browser.runtime.sendMessage({ action, ...extra });
      return reply || {};
    } catch (e) {
      return { ok: false, error: 'extension is reloading' };
    }
  }

  /* ===================================================================
     Native — window.speechSynthesis
     =================================================================== */

  class NativeEngine {
    constructor() {
      this.id = 'native';
      this.synth = window.speechSynthesis;
      this.onended = () => {};
      this.onerror = () => {};

      this.utterance = null;
      this.token = 0;
      this.watchdog = null;
      this.retriedText = null;
      this.hasEverSpoken = false;

      this.lastText = '';
      this.rate = 1;
      this.pitch = 1;
      this.voiceName = '';
      this.paused = false;
    }

    async init() {
      const voices = await this.listVoices();
      if (voices.length === 0) {
        // On Linux this means speech-dispatcher has no voices configured,
        // in which case voiceschanged never fires and waiting is pointless.
        throw new Error(
          'Firefox reports no system voices. On Linux these come from ' +
            'speech-dispatcher; install a voice package, or use a Piper voice instead.'
        );
      }
    }

    // Resolves once voices are known, rather than hanging forever when the
    // platform has none to give.
    listVoices() {
      const immediate = this.synth.getVoices();
      if (immediate.length) return Promise.resolve(immediate);

      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          this.synth.removeEventListener('voiceschanged', finish);
          resolve(this.synth.getVoices());
        };
        this.synth.addEventListener('voiceschanged', finish);
        setTimeout(finish, 2000);
      });
    }

    speak(text, { rate = 1, pitch = 1, voiceName = '' } = {}) {
      this.stop();
      this.lastText = text;
      this.rate = rate;
      this.pitch = pitch;
      this.voiceName = voiceName;
      this.paused = false;

      const token = ++this.token;
      const utterance = new SpeechSynthesisUtterance(text);

      // Look the voice up fresh; an object held across a voiceschanged
      // event can go stale and be silently ignored.
      const voice = this.synth.getVoices().find((v) => v.name === voiceName);
      if (voice) utterance.voice = voice;
      utterance.rate = rate;
      // The Web Speech pitch range is 0-2 around a default of 1.
      utterance.pitch = Math.min(2, Math.max(0, pitch));

      utterance.onstart = () => {
        if (token === this.token) this.hasEverSpoken = true;
      };

      utterance.onend = () => this.#finish(token);

      utterance.onerror = (event) => {
        if (token !== this.token) return;
        if (event.error === 'interrupted' || event.error === 'canceled') return;
        if (event.error === 'not-allowed' || !this.hasEverSpoken) {
          this.#stopWatchdog();
          this.onerror({ blocked: true, error: event.error });
          return;
        }
        this.#finish(token);
      };

      this.utterance = utterance;

      // Firefox can drop an utterance queued in the same tick as a cancel().
      setTimeout(() => {
        if (token !== this.token) return;
        this.synth.speak(utterance);
        this.#startWatchdog(token);
      }, 0);
    }

    // Deliberately not speechSynthesis.pause(): Firefox bug 1258526 leaves
    // the engine wedged with speaking === true until the browser restarts.
    // Cancelling and re-speaking the sentence costs at most one sentence of
    // position and always recovers.
    pause() {
      this.paused = true;
      this.stop();
    }

    resume() {
      if (!this.paused) return;
      this.paused = false;
      if (this.lastText) {
        this.speak(this.lastText, { rate: this.rate, pitch: this.pitch, voiceName: this.voiceName });
      }
    }

    setRate(rate) {
      this.rate = rate;
      if (!this.paused && this.lastText) {
        this.speak(this.lastText, { rate, pitch: this.pitch, voiceName: this.voiceName });
      }
    }

    stop() {
      this.token++;
      // Matches PiperEngine: a stopped engine is not a paused one, so the
      // reader can tell "resume" apart from "start again".
      this.paused = false;
      this.#stopWatchdog();
      if (this.utterance) {
        this.utterance.onend = null;
        this.utterance.onerror = null;
        this.utterance.onstart = null;
        this.utterance = null;
      }
      this.synth.cancel();
    }

    destroy() {
      this.stop();
    }

    #finish(token) {
      if (token !== this.token) return;
      this.#stopWatchdog();
      this.onended();
    }

    // Firefox sometimes never fires onend, which used to strand playback
    // with no way back but a reload. Watch the engine instead.
    #startWatchdog(token) {
      this.#stopWatchdog();
      let started = false;
      const startedAt = Date.now();

      this.watchdog = setInterval(() => {
        if (token !== this.token) {
          this.#stopWatchdog();
          return;
        }
        if (this.synth.speaking || this.synth.pending) {
          started = true;
          return;
        }
        if (!started) {
          if (Date.now() - startedAt < 3000) return;
          this.#stopWatchdog();
          // Retry a sentence once before giving up on it.
          if (this.retriedText !== this.lastText) {
            this.retriedText = this.lastText;
            this.speak(this.lastText, { rate: this.rate, pitch: this.pitch, voiceName: this.voiceName });
            return;
          }
          // Nothing has ever spoken here, so the engine is unavailable
          // rather than stuck on one sentence. Skipping would silently burn
          // the whole chapter.
          if (!this.hasEverSpoken) {
            this.onerror({ blocked: true, error: 'engine-unavailable' });
            return;
          }
        }
        this.#finish(token);
      }, 500);
    }

    #stopWatchdog() {
      if (this.watchdog) {
        clearInterval(this.watchdog);
        this.watchdog = null;
      }
    }
  }

  /* ===================================================================
     Piper — neural voices, synthesised and played in the background page
     =================================================================== */

  class PiperEngine {
    constructor() {
      this.id = 'piper';
      this.onended = () => {};
      this.onerror = () => {};

      this.voiceId = '';
      this.rate = 1;
      this.pitch = 1;
      this.token = 0;
      // The background's token for the sentence now playing.
      this.playing = null;
      this.paused = false;
    }

    async init() {
      // Nothing to prepare here; the worker starts on first use so that
      // merely opening the reader does not load 28MB of runtime.
    }

    handleBackgroundMessage(request) {
      if (request.action === 'TTSFLOW_PIPER_ENDED') {
        if (request.token != null && request.token !== this.playing) return true;
        if (!this.paused) this.onended();
        return true;
      }
      if (request.action === 'TTSFLOW_PIPER_ERROR') {
        this.onerror({ error: request.error });
        return true;
      }
      return false;
    }

    async speak(text, { rate = 1, pitch = 1, voiceId = '', speaker = 0, nextText = '' } = {}) {
      this.voiceId = voiceId || this.voiceId;
      this.rate = rate;
      this.pitch = pitch;
      this.paused = false;
      // Until the background confirms this sentence, no end event is ours.
      this.playing = null;
      const token = ++this.token;

      const reply = await bg('TTSFLOW_PIPER_SPEAK', {
        text,
        nextText,
        voiceId: this.voiceId,
        speaker,
        rate,
        pitch
      });

      if (token !== this.token) return;
      if (!reply.ok) {
        this.onerror({ error: reply.error || 'synthesis failed' });
        return;
      }
      if (reply.token != null) this.playing = reply.token;
    }

    pause() {
      this.paused = true;
      bg('TTSFLOW_PIPER_PAUSE');
    }

    resume() {
      this.paused = false;
      bg('TTSFLOW_PIPER_RESUME');
    }

    setRate(rate) {
      this.rate = rate;
      bg('TTSFLOW_PIPER_RATE', { rate });
    }

    stop() {
      this.token++;
      this.playing = null;
      this.paused = false;
      bg('TTSFLOW_PIPER_STOP');
    }

    destroy() {
      this.stop();
    }
  }

  /* ===================================================================
     Language preference, shared by the reader, the voice picker and the
     settings page: the page's language first, then the browser's, then
     English. Primary subtags only, so "en-GB", "en_US" and "eng" all
     count as English; Firefox for Android reports three-letter codes.
     =================================================================== */

  const THREE_LETTER = {
    eng: 'en', spa: 'es', vie: 'vi', swe: 'sv', deu: 'de', ger: 'de', fra: 'fr',
    fre: 'fr', ita: 'it', por: 'pt', rus: 'ru', nld: 'nl', dut: 'nl', pol: 'pl',
    tur: 'tr', ukr: 'uk', jpn: 'ja', zho: 'zh', chi: 'zh', kor: 'ko', ind: 'id',
    ara: 'ar', hin: 'hi', fin: 'fi', nor: 'no', nob: 'nb', dan: 'da', ces: 'cs',
    cze: 'cs', ell: 'el', gre: 'el', hun: 'hu', ron: 'ro', rum: 'ro', cat: 'ca'
  };

  function primaryLanguage(tag) {
    const primary = String(tag || '').toLowerCase().split(/[-_]/)[0];
    return THREE_LETTER[primary] || primary;
  }

  function preferredLanguages(pageLang) {
    const out = [];
    const add = (tag) => {
      const lang = primaryLanguage(tag);
      if (/^[a-z]{2,3}$/.test(lang) && !out.includes(lang)) out.push(lang);
    };
    add(pageLang);
    for (const tag of navigator.languages || [navigator.language]) add(tag);
    add('en');
    return out;
  }

  /* ===================================================================
     User-facing errors. Raw messages from ONNX Runtime, fetch or the
     extension messaging layer mean nothing to a reader ("failed to call
     OrtRun(). ERROR_CODE: 2 ..."), so they are translated to what
     happened and what to do. The original goes to the console for bug
     reports.
     =================================================================== */

  const ERROR_RULES = [
    [/custom voice rejected/i,
      'That file is not a voice TTSFlow can run. It must be a Piper-format .onnx voice with its matching .onnx.json.'],
    [/indices element out of data bounds|OrtRun|Gather node|phoneme/i,
      'This voice could not pronounce part of that sentence.'],
    [/QuotaExceeded|quota|no space|storage is full/i,
      'There is not enough storage space on this device for that voice.'],
    [/NetworkError|Failed to fetch|network|load failed|timed? ?out|ECONN|offline/i,
      'Could not reach the voice download server. Check your connection and try again.'],
    [/\b40[34]\b|not found/i,
      'That voice is not available for download right now.'],
    [/extension is reloading|Receiving end does not exist|Could not establish connection|context invalidated|dead object/i,
      'TTSFlow was updated or restarted. Reload this page and try again.'],
    [/Piper runtime|Piper worker|npm run vendor|shut down|WebAssembly|wasm/i,
      'The neural voice engine could not start. Restart Firefox and try again.'],
    [/not-allowed|NotAllowedError|autoplay/i,
      'Firefox blocked audio on this page. Click the page, then press play.'],
    [/audio playback failed|MEDIA_ERR|NotSupportedError|decode/i,
      'The audio could not be played.'],
    [/No text to predict/i,
      'There was nothing to read in that sentence.']
  ];

  function friendlyError(raw) {
    const text = String((raw && raw.message) || raw || '').trim();
    if (text) console.warn('TTSFlow:', text);
    for (const [pattern, message] of ERROR_RULES) {
      if (pattern.test(text)) return message;
    }
    return 'Something went wrong. If it keeps happening, report it from the TTSFlow popup.';
  }

  NS.friendlyError = friendlyError;
  NS.primaryLanguage = primaryLanguage;
  NS.preferredLanguages = preferredLanguages;

  NS.engines = { NativeEngine, PiperEngine, bg };
})();
