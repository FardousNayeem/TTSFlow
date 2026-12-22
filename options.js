/* =========================================================================
   TTSFlow settings page.

   Writes straight to browser.storage.local; an open reader picks the changes
   up through its storage.onChanged listener, so nothing needs restarting.
   ========================================================================= */

// Two sentences: enough to judge a voice's cadence and consonants without
// making the user sit through a paragraph.
const SAMPLE_TEXT =
  'The lantern swung once, then went out. ' +
  'Somewhere below, a door closed and the stairs began to creak.';

const DEFAULTS = {
  speed: 1.0,
  pitch: 1.0,
  engine: 'native',
  voiceName: '',
  voiceId: '',
  voiceSpeaker: 0,
  autoAdvance: true,
  resumePosition: true,
  autoScroll: true,
  keepAwake: false
};

const TOGGLES = ['autoAdvance', 'resumePosition', 'autoScroll', 'keepAwake'];

const $ = (id) => document.getElementById(id);
const mb = (bytes) =>
  bytes >= 1048576 ? `${Math.round(bytes / 1048576)} MB` : `${Math.round(bytes / 1024)} KB`;

let settings = { ...DEFAULTS };
let piperVoices = [];
const downloading = new Map();
let statusTimer = null;

// Which voice is auditioning right now: 'system', a voiceId, or null.
let previewing = null;

function status(message, isError = false) {
  const el = $('status');
  el.textContent = message;
  el.classList.toggle('error', isError);
  clearTimeout(statusTimer);
  if (message) statusTimer = setTimeout(() => (el.textContent = ''), 4000);
}

async function bg(action, extra) {
  try {
    return (await browser.runtime.sendMessage({ action, ...extra })) || {};
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function save(patch) {
  Object.assign(settings, patch);
  await browser.storage.local.set(patch);
}

// Sliders fire on every pixel of a drag, and an open reader re-speaks its
// sentence on each speed or pitch change it hears. Write once it settles.
const saveTimers = {};
function saveSoon(key, value) {
  settings[key] = value;
  clearTimeout(saveTimers[key]);
  saveTimers[key] = setTimeout(() => save({ [key]: value }), 250);
}

// Matches the reader: 1.25× stays 1.25×, 1.00× reads as 1.0×.
const formatSpeed = (value) => `${value.toFixed(2).replace(/0$/, '')}×`;

/* ---------------------------------------------------------------------
   Playback preferences
   --------------------------------------------------------------------- */

function bindPlayback() {
  const speed = $('speed');
  speed.value = String(settings.speed);
  $('speed-value').textContent = formatSpeed(settings.speed);
  speed.addEventListener('input', () => {
    const value = parseFloat(speed.value);
    $('speed-value').textContent = formatSpeed(value);
    saveSoon('speed', value);
  });

  const pitch = $('pitch');
  pitch.value = String(settings.pitch);
  $('pitch-value').textContent = formatSpeed(settings.pitch);
  pitch.addEventListener('input', () => {
    const value = parseFloat(pitch.value);
    $('pitch-value').textContent = formatSpeed(value);
    saveSoon('pitch', value);
  });

  for (const key of TOGGLES) {
    const box = $(key);
    box.checked = settings[key];
    box.addEventListener('change', () => save({ [key]: box.checked }));
  }
}

/* ---------------------------------------------------------------------
   System voices
   --------------------------------------------------------------------- */

function systemVoices() {
  const synth = window.speechSynthesis;
  const immediate = synth.getVoices();
  if (immediate.length) return Promise.resolve(immediate);

  // Never hang: on Linux an unconfigured speech-dispatcher simply has none,
  // and voiceschanged will not fire.
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      synth.removeEventListener('voiceschanged', finish);
      resolve(synth.getVoices());
    };
    synth.addEventListener('voiceschanged', finish);
    setTimeout(finish, 2000);
  });
}

async function bindSystemVoices() {
  const select = $('system-voice');
  const voices = await systemVoices();

  if (!voices.length) {
    $('system-voice-note').textContent =
      'None available. On Linux, install a speech-dispatcher voice, or use a neural voice.';
    select.disabled = true;
    $('system-preview').disabled = true;
    select.appendChild(new Option('No system voices found', ''));
    return;
  }

  $('system-voice-note').textContent = `${voices.length} available from your system.`;
  for (const voice of voices) {
    const option = new Option(`${voice.name} (${voice.lang})`, voice.name);
    if (voice.name === settings.voiceName) option.selected = true;
    select.appendChild(option);
  }

  select.addEventListener('change', () => {
    // Choosing a system voice also switches the engine back to system.
    save({ voiceName: select.value, engine: 'native' });
    status(`System voice set to ${select.value}.`);
    renderVoices();
  });
}

/* ---------------------------------------------------------------------
   Previews

   System voices are spoken straight from this page; neural ones are
   synthesised in the background on a dedicated element, so auditioning a
   voice never disturbs a reader that is mid-sentence in another tab.
   --------------------------------------------------------------------- */

function refreshPreviewButtons() {
  const sys = $('system-preview');
  sys.textContent = '';
  sys.appendChild(TTSFlow.icon(previewing === 'system' ? 'stop' : 'play', { size: 16 }));
  sys.title = previewing === 'system' ? 'Stop preview' : 'Preview this voice';
  sys.setAttribute('aria-label', sys.title);
  if (piperVoices.length) renderVoices();
}

async function stopPreview() {
  window.speechSynthesis.cancel();
  await bg('TTSFLOW_PIPER_PREVIEW_STOP');
  previewing = null;
  refreshPreviewButtons();
}

async function previewSystem() {
  if (previewing === 'system') return stopPreview();
  await stopPreview();

  const name = $('system-voice').value;
  const utterance = new SpeechSynthesisUtterance(SAMPLE_TEXT);
  const voice = window.speechSynthesis.getVoices().find((v) => v.name === name);
  if (voice) utterance.voice = voice;
  utterance.rate = settings.speed;
  utterance.pitch = Math.min(2, Math.max(0, settings.pitch));
  utterance.onend = () => {
    if (previewing === 'system') {
      previewing = null;
      refreshPreviewButtons();
    }
  };
  utterance.onerror = utterance.onend;

  previewing = 'system';
  refreshPreviewButtons();
  window.speechSynthesis.speak(utterance);
}

async function previewNeural(voice) {
  if (previewing === voice.id) return stopPreview();
  await stopPreview();

  previewing = voice.id;
  refreshPreviewButtons();
  status(`Preparing ${displayName(voice.name)}…`);

  const reply = await bg('TTSFLOW_PIPER_PREVIEW', {
    voiceId: voice.id,
    speaker: speakerFor(voice),
    rate: settings.speed,
    pitch: settings.pitch,
    text: SAMPLE_TEXT
  });

  if (reply.error) {
    previewing = null;
    refreshPreviewButtons();
    status(`Could not preview ${displayName(voice.name)}. ${TTSFlow.friendlyError(reply.error)}`, true);
    return;
  }
  status(`Playing ${displayName(voice.name)}.`);
}

/* ---------------------------------------------------------------------
   Neural voices
   --------------------------------------------------------------------- */

async function loadPiperVoices() {
  await loadPiperCatalogue();
  showWelcome();
}

// Shows the list kept from last time at once (see background/main.js),
// placeholder rows if there is none, then the fresh list.
async function loadPiperCatalogue() {
  const list = $('voice-list');
  const { piperCatalogue } = await browser.storage.local.get('piperCatalogue');
  const cached = Array.isArray(piperCatalogue) && piperCatalogue.length;
  if (cached) {
    piperVoices = piperCatalogue;
    renderVoices();
  } else {
    list.textContent = '';
    for (let i = 0; i < 5; i++) {
      const row = document.createElement('div');
      row.className = 'voice skeleton';
      row.setAttribute('aria-hidden', 'true');
      const info = document.createElement('div');
      info.className = 'info';
      for (const width of ['55%', '35%']) {
        const bar = document.createElement('span');
        bar.className = 'sk';
        bar.style.width = width;
        info.appendChild(bar);
      }
      row.appendChild(info);
      list.appendChild(row);
    }
  }

  const reply = await bg('TTSFLOW_PIPER_LIST');
  if (reply.voices) {
    piperVoices = reply.voices;
  } else if (cached) {
    // Keep showing the saved list; only downloads need the engine.
    return;
  } else {
    list.textContent = '';
    list.appendChild(Object.assign(document.createElement('p'), {
      className: 'muted',
      // Developers loading an unbuilt checkout see the console warning
      // with the real cause; readers get what to do.
      textContent: `Neural voices are unavailable. ${TTSFlow.friendlyError(reply.error || 'Piper runtime is not built (npm run vendor)')}`
    }));
    return;
  }
  renderVoices();
}

// The catalogue is well over a hundred voices. With no search, show what
// is downloaded plus voices in the browser's languages (and English), so a
// Vietnamese or Swedish reader is not shown an English-only list.
const LANGS = TTSFlow.preferredLanguages('');
const langRank = (v) => {
  const i = LANGS.indexOf(TTSFlow.primaryLanguage(v.languageCode));
  return i < 0 ? LANGS.length : i;
};

function visibleVoices() {
  const term = $('voice-search').value.trim().toLowerCase();
  if (!term) return piperVoices.filter((v) => v.installed || langRank(v) < LANGS.length);
  return piperVoices.filter((v) =>
    `${v.name} ${v.languageCode} ${v.languageName} ${v.quality}`.toLowerCase().includes(term)
  );
}

// The speaker this voice will read with: the saved one for the voice in
// use, otherwise the model's first.
function speakerFor(voice) {
  const active = settings.engine === 'piper' && settings.voiceId === voice.id;
  return active ? settings.voiceSpeaker || 0 : 0;
}

function renderVoices() {
  const list = $('voice-list');
  list.textContent = '';

  const installed = piperVoices.filter((v) => v.installed);
  const bytes = installed.reduce((sum, v) => sum + v.bytes, 0);
  $('voice-summary').textContent = installed.length
    ? `${installed.length} voice${installed.length === 1 ? '' : 's'} downloaded, ${mb(bytes)}`
    : 'No neural voices downloaded';
  $('delete-all').disabled = installed.length === 0;

  const voices = visibleVoices().sort(
    (a, b) =>
      Number(b.installed) - Number(a.installed) ||
      langRank(a) - langRank(b) ||
      a.name.localeCompare(b.name)
  );

  if (!voices.length) {
    list.appendChild(Object.assign(document.createElement('p'), {
      className: 'muted',
      textContent: 'No voices match that search.'
    }));
    return;
  }

  for (const voice of voices) list.appendChild(voiceRow(voice));
}

function voiceRow(voice) {
  const row = document.createElement('div');
  row.className = 'voice';
  row.dataset.voiceId = voice.id;

  const info = document.createElement('div');
  info.className = 'info';
  const name = document.createElement('strong');
  name.textContent = displayName(voice.name);
  const meta = document.createElement('span');
  const active = settings.engine === 'piper' && settings.voiceId === voice.id;
  row.classList.toggle('is-active', active);
  meta.textContent = [
    languageLabel(voice),
    voice.custom ? 'custom voice' : `${String(voice.quality || '').replace('_', ' ')} quality`,
    mb(voice.bytes),
    voice.speakers > 1 ? `${voice.speakers} speakers` : ''
  ].filter(Boolean).join(', ');
  info.append(name, meta);

  // Multi-speaker models are many voices in one download. Pick one here;
  // the play button previews whichever is chosen.
  if (active && voice.installed && voice.speakers > 1) {
    const wrap = document.createElement('label');
    wrap.className = 'speaker';
    wrap.append('Speaker');
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '1';
    input.max = String(voice.speakers);
    input.value = String((settings.voiceSpeaker || 0) + 1);
    input.addEventListener('change', () => {
      const n = Math.min(voice.speakers, Math.max(1, parseInt(input.value, 10) || 1));
      input.value = String(n);
      save({ voiceSpeaker: n - 1 });
    });
    wrap.append(input, `of ${voice.speakers}`);
    info.appendChild(wrap);
  }

  row.append(info, voiceActions(voice));
  return row;
}

function voiceActions(voice) {
  const wrap = document.createElement('div');
  wrap.className = 'row';

  const progress = downloading.get(voice.id);
  if (progress) {
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('div');
    const pct = progress.total ? Math.round((progress.loaded / progress.total) * 100) : 0;
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);

    const label = document.createElement('span');
    label.className = 'pct';
    label.textContent = progress.total ? `${pct}%` : '…';

    wrap.append(bar, label);
    return wrap;
  }

  if (voice.installed) {
    const play = document.createElement('button');
    play.className = 'icon-btn';
    play.appendChild(TTSFlow.icon(previewing === voice.id ? 'stop' : 'play', { size: 16 }));
    play.title = previewing === voice.id ? 'Stop preview' : `Preview ${displayName(voice.name)}`;
    play.setAttribute('aria-label', play.title);
    play.addEventListener('click', () => previewNeural(voice));
    wrap.appendChild(play);

    let use;
    if (settings.engine === 'piper' && settings.voiceId === voice.id) {
      use = document.createElement('span');
      use.className = 'in-use';
      use.append(TTSFlow.icon('check', { size: 15 }), 'In use');
    } else {
      use = document.createElement('button');
      use.textContent = 'Use';
      use.addEventListener('click', async () => {
        await save({ engine: 'piper', voiceId: voice.id, voiceName: voice.name, voiceSpeaker: 0 });
        status(`Now reading with ${displayName(voice.name)}.`);
        renderVoices();
      });
    }

    const del = document.createElement('button');
    del.className = 'icon-btn danger';
    del.appendChild(TTSFlow.icon('trash', { size: 17 }));
    del.title = `Delete ${displayName(voice.name)} (${mb(voice.bytes)})`;
    del.setAttribute('aria-label', `Delete ${displayName(voice.name)}`);
    del.addEventListener('click', () => removeVoice(voice));

    wrap.append(use, del);
  } else {
    const get = document.createElement('button');
    get.className = 'icon-btn';
    get.appendChild(TTSFlow.icon('download', { size: 17 }));
    get.title = `Download ${displayName(voice.name)} (${mb(voice.bytes)})`;
    get.setAttribute('aria-label', `Download ${displayName(voice.name)}`);
    get.addEventListener('click', () => downloadVoice(voice));
    wrap.appendChild(get);
  }

  return wrap;
}

async function downloadVoice(voice) {
  if (downloading.has(voice.id)) return false;
  downloading.set(voice.id, { loaded: 0, total: voice.bytes });
  renderVoices();
  status(`Downloading ${displayName(voice.name)} (${mb(voice.bytes)})…`);

  const reply = await bg('TTSFLOW_PIPER_DOWNLOAD', { voiceId: voice.id });
  downloading.delete(voice.id);

  const ok = !reply.error;
  if (!ok) {
    status(`Could not download ${displayName(voice.name)}. ${TTSFlow.friendlyError(reply.error)}`, true);
  } else {
    voice.installed = true;
    status(`${displayName(voice.name)} is ready to use.`);
  }
  renderVoices();
  return ok;
}

/* ---------------------------------------------------------------------
   Custom voices

   Any Piper-format voice, from a web address or from files. The settings
   file is checked first, so a wrong link fails in a second rather than
   after a 60 MB download. The files are written into the extension's
   private storage, then the background engine reads a test sentence with
   them before the voice is listed.
   --------------------------------------------------------------------- */

const CUSTOM_DIR = 'ttsflow-custom';
const MAX_MODEL_BYTES = 600 * 1048576;

// A message meant for the reader as-is, not one to translate.
class Plain extends Error {}

// Hugging Face and GitHub "view" links point at a web page, not the file.
function directUrl(text) {
  let url;
  try {
    url = new URL(text.trim());
  } catch (e) {
    throw new Plain('That is not a valid web address.');
  }
  if (url.protocol !== 'https:') throw new Plain('Use an https:// address.');
  if (url.hostname === 'huggingface.co') url.pathname = url.pathname.replace('/blob/', '/resolve/');
  if (url.hostname === 'github.com') url.pathname = url.pathname.replace('/blob/', '/raw/');
  return url.href;
}

// Accepts a Piper config, fills in what older ones leave out, and refuses
// what this engine cannot run. Returns the config to store.
function checkPiperConfig(text) {
  let config;
  try {
    config = JSON.parse(text);
  } catch (e) {
    throw new Plain('The settings file is not valid JSON. It should be the voice\'s .onnx.json file.');
  }
  const isPiper = config && typeof config === 'object' &&
    config.audio && config.audio.sample_rate && config.phoneme_id_map;
  if (!isPiper) throw new Plain('That settings file is not from a Piper voice.');
  if (config.phoneme_type && config.phoneme_type !== 'espeak') {
    throw new Plain(`This voice uses "${config.phoneme_type}" phonemes, which TTSFlow cannot run. Only espeak-based Piper voices work.`);
  }
  if (!config.espeak || !config.espeak.voice) {
    throw new Plain('That settings file does not name an espeak voice, so TTSFlow cannot pronounce text with it.');
  }
  config.inference = { noise_scale: 0.667, length_scale: 1, noise_w: 0.8, ...(config.inference || {}) };
  return config;
}

async function fetchChecked(url, onProgress) {
  let response;
  try {
    response = await fetch(url);
  } catch (e) {
    throw new Error(`NetworkError: ${e.message}`);
  }
  if (!response.ok) {
    throw new Plain(response.status === 404
      ? 'Nothing was found at that address.'
      : `The server refused the download (HTTP ${response.status}).`);
  }
  const total = Number(response.headers.get('content-length')) || 0;
  if (total > MAX_MODEL_BYTES) throw new Plain('That file is too large to be a Piper voice.');
  if (!onProgress || !response.body) return response.blob();

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (loaded > MAX_MODEL_BYTES) throw new Plain('That file is too large to be a Piper voice.');
    onProgress(loaded, total);
  }
  return new Blob(chunks);
}

async function writeCustomFile(name, data) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(CUSTOM_DIR, { create: true });
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(data);
  await writable.close();
}

function newCustomId(label) {
  const slug = String(label || 'voice').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'voice';
  return `custom-${slug}-${Math.random().toString(36).slice(2, 8)}`;
}

function customMode() {
  return document.querySelector('input[name="custom-mode"]:checked').value;
}

function customProgress(text) {
  $('custom-progress').textContent = text;
}

async function addCustomVoice() {
  const button = $('custom-add');
  const typedName = $('custom-name').value.trim();
  button.disabled = true;

  try {
    let model;
    let configText;
    let label = typedName;

    if (customMode() === 'url') {
      const raw = $('custom-url').value;
      if (!raw.trim()) throw new Plain('Paste the address of the voice\'s .onnx file.');
      const modelUrl = directUrl(raw);
      const configUrl = $('custom-config-url').value.trim()
        ? directUrl($('custom-config-url').value)
        : `${modelUrl.split('?')[0]}.json`;

      customProgress('Checking the settings file…');
      configText = await (await fetchChecked(configUrl)).text();
      const config = checkPiperConfig(configText);
      configText = JSON.stringify(config);
      label = label || config.dataset || decodeURIComponent(modelUrl.split('/').pop().replace(/\.onnx.*$/, ''));

      model = await fetchChecked(modelUrl, (loaded, total) => {
        customProgress(total
          ? `Downloading… ${Math.round((loaded / total) * 100)}% of ${mb(total)}`
          : `Downloading… ${mb(loaded)}`);
      });
    } else {
      const files = Array.from($('custom-files').files || []);
      model = files.find((f) => f.name.toLowerCase().endsWith('.onnx'));
      const configFile = files.find((f) => f.name.toLowerCase().endsWith('.json'));
      if (!model || !configFile) throw new Plain('Choose both files: the .onnx model and its .onnx.json settings file.');
      if (model.size > MAX_MODEL_BYTES) throw new Plain('That file is too large to be a Piper voice.');
      const config = checkPiperConfig(await configFile.text());
      configText = JSON.stringify(config);
      label = label || config.dataset || model.name.replace(/\.onnx$/i, '');
    }

    if (model.size < 100 * 1024) throw new Plain('That file is too small to be a voice model.');

    const voiceId = newCustomId(label);
    customProgress('Saving…');
    await writeCustomFile(`${voiceId}.onnx`, model);
    await writeCustomFile(`${voiceId}.onnx.json`, configText);

    customProgress('Testing the voice…');
    const reply = await bg('TTSFLOW_PIPER_ADD_CUSTOM', { voiceId, name: label });
    if (reply.error || !reply.voice) throw new Error(reply.error || 'custom voice rejected');

    piperVoices = [reply.voice, ...piperVoices.filter((v) => v.id !== reply.voice.id)];
    $('custom-url').value = '';
    $('custom-config-url').value = '';
    $('custom-files').value = '';
    $('custom-name').value = '';
    customProgress('');
    renderVoices();
    status(`Added ${displayName(reply.voice.name)}. Press Use to read with it.`);
  } catch (error) {
    customProgress('');
    status(error instanceof Plain ? error.message : `Could not add the voice. ${TTSFlow.friendlyError(error)}`, true);
  } finally {
    button.disabled = false;
  }
}

function bindCustomVoice() {
  for (const radio of document.querySelectorAll('input[name="custom-mode"]')) {
    radio.addEventListener('change', () => {
      const url = customMode() === 'url';
      $('custom-url-pane').hidden = !url;
      $('custom-file-pane').hidden = url;
    });
  }
  $('custom-add').addEventListener('click', addCustomVoice);
}

/* ---------------------------------------------------------------------
   First run

   On install the background starts downloading a neural voice (Alan for
   English) and opens this page. The welcome card follows that download
   through the "autoVoice" entry in storage (see background/main.js), and
   asking for it here also keeps the download going if it was cut short.
   --------------------------------------------------------------------- */

let welcomeShown = false;

async function dismissWelcome() {
  $('welcome').hidden = true;
  await browser.storage.local.remove('welcomePending');
}

// Catalogue names are lowercase ids ("alan", "libritts_r").
function displayName(name) {
  const text = String(name || '').replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// "en_GB" -> "British English", "de_DE" -> "German (Germany)".
let languageNames = null;
function languageLabel(voice) {
  const code = String(voice.languageCode || '').replace('_', '-');
  try {
    languageNames = languageNames || new Intl.DisplayNames(['en'], { type: 'language' });
    return languageNames.of(code) || voice.languageName || code;
  } catch (e) {
    return voice.languageName || code;
  }
}

function renderWelcome(autoVoice) {
  const card = $('welcome-voice');
  const track = $('welcome-track');
  const badge = $('welcome-badge');
  const name = displayName((autoVoice && autoVoice.name) || settings.voiceName) || 'Neural voice';
  const details = autoVoice ? [
    autoVoice.languageCode || autoVoice.language
      ? languageLabel({ languageCode: autoVoice.languageCode, languageName: autoVoice.language }) : '',
    autoVoice.quality ? `${autoVoice.quality.replace('_', ' ')} quality` : ''
  ].filter(Boolean).join(', ') : '';
  let icon = 'download';
  let pct = '';
  let meta = '';
  let hint = '';
  let fill = 0;
  let waiting = false;
  let failed = false;

  $('welcome-retry').hidden = true;

  if (autoVoice && autoVoice.state === 'downloading' && autoVoice.total) {
    const ratio = Math.min(0.99, (autoVoice.loaded || 0) / autoVoice.total);
    pct = `${Math.round(ratio * 100)}%`;
    meta = [details, `${mb(autoVoice.loaded || 0)} of ${mb(autoVoice.total)}`].filter(Boolean).join(', ');
    hint = `Press Start Playing on any chapter now. Reading begins in ${name}'s voice when the download finishes.`;
    fill = ratio;
    if (autoVoice.voiceId && !downloading.has(autoVoice.voiceId)) {
      downloading.set(autoVoice.voiceId, { loaded: autoVoice.loaded || 0, total: autoVoice.total });
      renderVoices();
    }
  } else if (autoVoice && autoVoice.state === 'failed') {
    icon = 'close';
    failed = true;
    meta = `Download failed. ${TTSFlow.friendlyError(autoVoice.error)}`;
    hint = 'Until then TTSFlow reads with your system voice.';
    $('welcome-retry').hidden = false;
  } else if (autoVoice) {
    meta = details || 'Getting ready…';
    waiting = true;
  } else if (settings.engine === 'piper' && settings.voiceName) {
    icon = 'check';
    meta = 'Downloaded and in use';
    fill = 1;
    hint = 'Open a chapter and press Start Playing.';
  } else {
    icon = 'voice';
    meta = 'System voice';
    hint = 'Open a chapter and press Start Playing.';
  }

  badge.textContent = '';
  badge.appendChild(TTSFlow.icon(icon, { size: 18 }));
  card.classList.toggle('is-failed', failed);
  $('welcome-name').textContent = name;
  $('welcome-pct').textContent = pct;
  $('welcome-meta').textContent = meta;
  $('welcome-hint').textContent = hint;
  $('welcome-hint').hidden = !hint;
  track.hidden = failed || (!waiting && !fill);
  track.classList.toggle('is-waiting', waiting);
  $('welcome-fill').style.width = waiting ? '' : `${Math.round(fill * 100)}%`;
}

function firstVoiceFinished(voiceId) {
  if (!voiceId) return;
  downloading.delete(voiceId);
  const voice = piperVoices.find((v) => v.id === voiceId);
  if (voice) voice.installed = true;
  renderVoices();
}

async function startFirstVoice() {
  const reply = await bg('TTSFLOW_FIRST_VOICE');
  if (reply && reply.voiceId) firstVoiceFinished(reply.voiceId);
}

async function showWelcome() {
  const { welcomePending, autoVoice } = await browser.storage.local.get(['welcomePending', 'autoVoice']);
  if (autoVoice) startFirstVoice();
  if (!welcomePending || welcomeShown) return;
  welcomeShown = true;

  renderWelcome(autoVoice);
  $('welcome').hidden = false;
  $('welcome-close').appendChild(TTSFlow.icon('close', { size: 16 }));
  $('welcome-close').addEventListener('click', dismissWelcome);
  $('welcome-retry').addEventListener('click', startFirstVoice);
  $('welcome-other').addEventListener('click', () => {
    $('voice-search').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('voice-search').focus({ preventScroll: true });
  });
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.autoVoice) return;
  const { oldValue, newValue } = changes.autoVoice;
  if (!newValue && oldValue) firstVoiceFinished(oldValue.voiceId);
  if (welcomeShown) renderWelcome(newValue);
});

async function removeVoice(voice) {
  if (!confirm(`Delete the "${displayName(voice.name)}" voice (${mb(voice.bytes)})? You can download it again later.`)) {
    return;
  }
  const reply = await bg('TTSFLOW_PIPER_REMOVE', { voiceId: voice.id });
  if (reply.error) {
    status(`Could not delete ${displayName(voice.name)}. ${TTSFlow.friendlyError(reply.error)}`, true);
    return;
  }
  voice.installed = false;
  // A custom voice has no catalogue entry to fall back to: it is gone.
  if (voice.custom) piperVoices = piperVoices.filter((v) => v.id !== voice.id);
  // Do not leave the reader pointed at a voice that is no longer there.
  if (settings.engine === 'piper' && settings.voiceId === voice.id) {
    await save({ engine: 'native', voiceId: '', voiceName: $('system-voice').value || '' });
  }
  status(`Deleted ${displayName(voice.name)}.`);
  renderVoices();
}

/* ---------------------------------------------------------------------
   Storage
   --------------------------------------------------------------------- */

async function refreshCacheSummary() {
  const { positions = {} } = await browser.storage.local.get('positions');
  const count = Object.keys(positions).length;
  $('cache-summary').textContent = count
    ? `${count} saved reading position${count === 1 ? '' : 's'}, plus recently synthesised audio.`
    : 'Nothing cached.';
}

async function clearCache() {
  const reply = await bg('TTSFLOW_CLEAR_CACHE');
  if (reply.error) {
    status(`Could not clear the cache. ${TTSFlow.friendlyError(reply.error)}`, true);
    return;
  }
  status(
    reply.positions
      ? `Cleared ${reply.positions} saved reading position${reply.positions === 1 ? '' : 's'} and the audio cache.`
      : 'Cache cleared.'
  );
  refreshCacheSummary();
}

/* ---------------------------------------------------------------------
   Boot
   --------------------------------------------------------------------- */

browser.runtime.onMessage.addListener((request) => {
  if (!request || typeof request.action !== 'string') return false;

  if (request.action === 'TTSFLOW_PIPER_PREVIEW_ENDED') {
    if (previewing && previewing !== 'system') {
      previewing = null;
      refreshPreviewButtons();
    }
    return false;
  }

  if (request.action !== 'TTSFLOW_PIPER_PROGRESS') return false;
  if (!downloading.has(request.voiceId)) return false;
  downloading.set(request.voiceId, { loaded: request.loaded, total: request.total });

  // Repaint just this row so a progress tick does not rebuild the list.
  const row = document.querySelector(`.voice[data-voice-id="${CSS.escape(request.voiceId)}"]`);
  const voice = piperVoices.find((v) => v.id === request.voiceId);
  if (row && voice) row.lastElementChild.replaceWith(voiceActions(voice));
  return false;
});

// Settings changed from the reader's dock (speed, autoplay, voice) while
// this page is open. Only speed used to be mirrored, so the page showed
// stale toggles and an old "in use" voice.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;

  if (changes.speed) {
    const value = parseFloat(changes.speed.newValue);
    const slider = $('speed');
    if (Number.isFinite(value) && document.activeElement !== slider) {
      settings.speed = value;
      slider.value = String(value);
      $('speed-value').textContent = formatSpeed(value);
    }
  }

  if (changes.pitch) {
    const value = parseFloat(changes.pitch.newValue);
    const slider = $('pitch');
    if (Number.isFinite(value) && document.activeElement !== slider) {
      settings.pitch = value;
      slider.value = String(value);
      $('pitch-value').textContent = formatSpeed(value);
    }
  }

  for (const key of TOGGLES) {
    if (changes[key] && typeof changes[key].newValue === 'boolean') {
      settings[key] = changes[key].newValue;
      $(key).checked = settings[key];
    }
  }

  let voiceChanged = false;
  for (const key of ['engine', 'voiceId', 'voiceName', 'voiceSpeaker']) {
    if (changes[key] && changes[key].newValue !== undefined && changes[key].newValue !== settings[key]) {
      settings[key] = changes[key].newValue;
      voiceChanged = true;
    }
  }
  if (voiceChanged) {
    if (settings.engine === 'native' && settings.voiceName) $('system-voice').value = settings.voiceName;
    if (piperVoices.length) renderVoices();
  }
});

async function init() {
  $('logo').src = browser.runtime.getURL('icon-128.png');
  $('repoLink').prepend(TTSFlow.icon('github', { size: 16 }));
  $('issueLink').prepend(TTSFlow.icon('bug', { size: 16 }));
  $('rateLink').prepend(TTSFlow.icon('star', { size: 16 }));
  $('version').textContent = `TTSFlow v${browser.runtime.getManifest().version}`;

  const stored = await browser.storage.local.get(Object.keys(DEFAULTS));
  for (const [key, value] of Object.entries(stored)) {
    if (value !== undefined) settings[key] = value;
  }

  bindPlayback();
  await bindSystemVoices();

  $('system-preview').addEventListener('click', previewSystem);
  refreshPreviewButtons();
  window.addEventListener('pagehide', () => {
    window.speechSynthesis.cancel();
    bg('TTSFLOW_PIPER_PREVIEW_STOP');
  });

  $('voice-search').addEventListener('input', renderVoices);
  $('delete-all').addEventListener('click', async () => {
    const installed = piperVoices.filter((v) => v.installed);
    const bytes = installed.reduce((sum, v) => sum + v.bytes, 0);
    if (!confirm(`Delete all ${installed.length} downloaded voices (${mb(bytes)})?`)) return;

    const reply = await bg('TTSFLOW_PIPER_FLUSH');
    if (reply.error) {
      status(`Could not delete the voices. ${TTSFlow.friendlyError(reply.error)}`, true);
      return;
    }
    piperVoices.forEach((v) => (v.installed = false));
    piperVoices = piperVoices.filter((v) => !v.custom);
    if (settings.engine === 'piper') {
      await save({ engine: 'native', voiceId: '', voiceName: $('system-voice').value || '' });
    }
    status('Deleted all downloaded voices.');
    renderVoices();
  });

  $('clear-cache').addEventListener('click', clearCache);
  bindCustomVoice();

  refreshCacheSummary();
  loadPiperVoices();
}

init();
