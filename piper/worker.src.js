/* =========================================================================
   Piper inference worker (source — bundled by build/vendor.mjs).

   Runs off the background page's main thread so a slow synthesis never
   stalls message handling. Everything it loads is local: the library is
   bundled in, and the ONNX runtime plus the espeak-ng phonemizer are read
   from piper/vendor/ rather than a CDN.
   ========================================================================= */

import { TtsSession, download, remove, stored, flush, voices } from '@mintplex-labs/piper-tts-web';

// worker.js sits in piper/, the binaries in piper/vendor/.
const VENDOR = new URL('./vendor/', import.meta.url).href;

// The library reads these from the object handed to each session, not from
// the mutable TtsSession.WASM_LOCATIONS static, so they must be passed every
// time a session is constructed.
//   onnxWasm  — a directory; ORT appends the binary name itself
//   piperWasm — the phonemizer binary
//   piperData — the espeak-ng voice data
const WASM_PATHS = {
  onnxWasm: VENDOR,
  piperWasm: `${VENDOR}piper_phonemize.wasm`,
  piperData: `${VENDOR}piper_phonemize.data`
};

let session = null;
let sessionVoiceId = null;

function post(id, ok, payload) {
  self.postMessage({ id, ok, ...payload });
}

function progressReporter(voiceId) {
  let lastSent = 0;
  return ({ url, loaded, total }) => {
    // The library also reports inference progress on a tts:// URL; only
    // real downloads carry a byte total worth showing.
    if (!total || !url || url.startsWith('tts://')) return;
    const now = Date.now();
    if (now - lastSent < 120 && loaded < total) return;
    lastSent = now;
    self.postMessage({ event: 'progress', voiceId, loaded, total });
  };
}

async function getSession(voiceId) {
  if (session && sessionVoiceId === voiceId) return session;

  // The library keeps one TtsSession on a static, and its *constructor*
  // returns that instance for every later create(). It assigns the new
  // voiceId to the field but never re-runs init(), so the loaded ONNX model
  // stays on whichever voice was used first: picking a different voice
  // silently kept speaking in the old one. Dropping the static forces a
  // genuinely new session, which loads the right model.
  TtsSession._instance = null;

  session = await TtsSession.create({
    voiceId,
    wasmPaths: WASM_PATHS,
    progress: progressReporter(voiceId)
  });
  sessionVoiceId = voiceId;
  return session;
}

/* -------------------------------------------------------------------------
   Job serialisation.

   The reader deliberately fires the next sentence's synthesis off without
   awaiting it, so two synth jobs are routinely in flight together. That is
   not safe: an ORT InferenceSession cannot be run() concurrently, and two
   getSession calls for different voices would interleave and leave the
   session pointing at one voice's model while reporting the other's id.

   Model-touching jobs therefore run one at a time. Downloads and catalogue
   reads stay off the queue, so fetching a 60MB voice never blocks playback.
   ------------------------------------------------------------------------- */

const SERIALIZED = new Set(['synth', 'remove', 'flush', 'addCustom']);

let queue = Promise.resolve();

function serialize(job) {
  const run = queue.then(job, job);
  // Keep the chain alive regardless of how this job ended.
  queue = run.then(
    () => {},
    () => {}
  );
  return run;
}

function resetSession() {
  session = null;
  sessionVoiceId = null;
  TtsSession._instance = null;
}

/* -------------------------------------------------------------------------
   Custom voices

   Piper-format voices the reader added from a web address or a file. The
   settings page writes the model and its config into the "ttsflow-custom"
   folder of the extension's private storage (OPFS), named after the voice
   id; an index.json there lists them. The patched library asks the hook
   below for their files instead of its own catalogue.
   ------------------------------------------------------------------------- */

const CUSTOM_DIR = 'ttsflow-custom';
const CUSTOM_ID = /^custom-[a-z0-9-]{1,80}$/;

async function customDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(CUSTOM_DIR, { create: true });
}

async function readCustomIndex() {
  try {
    const dir = await customDir();
    const file = await (await dir.getFileHandle('index.json')).getFile();
    const list = JSON.parse(await file.text());
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

async function writeCustomIndex(list) {
  const dir = await customDir();
  const handle = await dir.getFileHandle('index.json', { create: true });
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(list));
  await writable.close();
}

async function customFiles(voiceId) {
  const dir = await customDir();
  const model = await (await dir.getFileHandle(`${voiceId}.onnx`)).getFile();
  const config = await (await dir.getFileHandle(`${voiceId}.onnx.json`)).getFile();
  return { model, config };
}

async function deleteCustomFiles(voiceId) {
  const dir = await customDir();
  for (const name of [`${voiceId}.onnx`, `${voiceId}.onnx.json`]) {
    try {
      await dir.removeEntry(name);
    } catch (e) {
      /* already gone */
    }
  }
}

globalThis.__ttsflowCustomVoice = async (voiceId) =>
  CUSTOM_ID.test(String(voiceId)) ? customFiles(voiceId) : null;

const handlers = {
  // Voice catalogue joined with what is actually on disk. Sizes come from
  // the catalogue's per-file metadata so the UI can show them before
  // anything is downloaded.
  async list() {
    const [catalogue, onDisk] = await Promise.all([voices(), stored()]);
    const installed = new Set(onDisk);

    const list = catalogue.map((voice) => {
      let bytes = 0;
      for (const [name, meta] of Object.entries(voice.files || {})) {
        if (name.endsWith('.onnx') || name.endsWith('.onnx.json')) bytes += meta.size_bytes || 0;
      }
      return {
        id: voice.key,
        name: voice.name,
        quality: voice.quality,
        languageCode: voice.language?.code || '',
        languageName: voice.language?.name_english || '',
        bytes,
        // Multi-speaker models hold many voices in one download.
        speakers: Math.max(1, voice.num_speakers || 1),
        installed: installed.has(voice.key)
      };
    });

    const custom = (await readCustomIndex()).map((voice) => ({ ...voice, installed: true, custom: true }));
    return { voices: [...custom, ...list] };
  },

  // The settings page has written the files; prove they are a voice this
  // engine can run by speaking a short sentence, then list it. Anything
  // that fails is removed again rather than left as a broken entry.
  async addCustom({ voiceId, name }) {
    if (!CUSTOM_ID.test(String(voiceId))) throw new Error('invalid custom voice id');
    let entry;
    try {
      const { model, config } = await customFiles(voiceId);
      const meta = JSON.parse(await config.text());
      resetSession();
      const test = await getSession(voiceId);
      globalThis.__ttsflowSpeakerId = 0;
      await test.predict('Hello.');
      entry = {
        id: voiceId,
        name: String(name || meta.dataset || 'Custom voice').slice(0, 60),
        quality: String((meta.audio && meta.audio.quality) || 'custom'),
        languageCode: String((meta.language && meta.language.code) || (meta.espeak && meta.espeak.voice) || ''),
        languageName: String((meta.language && meta.language.name_english) || ''),
        bytes: model.size + config.size,
        speakers: Math.max(1, meta.num_speakers || 1)
      };
    } catch (error) {
      resetSession();
      await deleteCustomFiles(voiceId);
      throw new Error(`custom voice rejected: ${(error && error.message) || error}`);
    }
    const index = (await readCustomIndex()).filter((v) => v.id !== voiceId);
    index.unshift(entry);
    await writeCustomIndex(index);
    return { voice: { ...entry, installed: true, custom: true } };
  },

  async download({ voiceId }) {
    await download(voiceId, progressReporter(voiceId));
    return { voiceId };
  },

  async remove({ voiceId }) {
    if (sessionVoiceId === voiceId) resetSession();
    if (CUSTOM_ID.test(String(voiceId))) {
      await deleteCustomFiles(voiceId);
      await writeCustomIndex((await readCustomIndex()).filter((v) => v.id !== voiceId));
    } else {
      await remove(voiceId);
    }
    return { voiceId };
  },

  // "Delete all voices" includes custom ones.
  async flush() {
    resetSession();
    await flush();
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(CUSTOM_DIR, { recursive: true });
    } catch (e) {
      /* none added */
    }
    return {};
  },

  // Returns raw WAV bytes; the background page turns them into audio.
  // The speaker is read by the patched library (see build/vendor.mjs).
  // Synthesis is serialised, so setting it here cannot race another job.
  async synth({ text, voiceId, speaker = 0 }) {
    const active = await getSession(voiceId);
    const wanted = Number.isInteger(speaker) && speaker > 0 ? speaker : 0;
    globalThis.__ttsflowSpeakerId = wanted;
    let blob;
    try {
      blob = await active.predict(text);
    } catch (error) {
      // A speaker saved for one model can be out of range for another;
      // fall back to the first speaker rather than going silent.
      if (!wanted) throw error;
      globalThis.__ttsflowSpeakerId = 0;
      blob = await active.predict(text);
    }
    const wav = await blob.arrayBuffer();
    return { wav, transfer: [wav] };
  }
};

self.onmessage = async (event) => {
  const { id, action, payload } = event.data || {};
  const handler = handlers[action];

  if (!handler) {
    post(id, false, { error: `unknown action: ${action}` });
    return;
  }

  try {
    const job = () => handler(payload || {});
    const { transfer, ...result } =
      (await (SERIALIZED.has(action) ? serialize(job) : job())) || {};
    self.postMessage({ id, ok: true, ...result }, transfer || []);
  } catch (error) {
    post(id, false, { error: String((error && error.message) || error) });
  }
};

self.postMessage({ event: 'ready' });
