const startBtn = document.getElementById('startBtn');
const settingsBtn = document.getElementById('settingsBtn');
const statusEl = document.getElementById('status');

// Order matters: the reader depends on icons, engines and the voice panel.
const CONTENT_FILES = [
  'content/icons.js',
  'content/engines.js',
  'content/voice-panel.js',
  'content/reader.js'
];

let activeTab = null;
let running = false;
let statusTimer = null;

function status(message, kind = '') {
  statusEl.textContent = message;
  statusEl.className = kind;
  clearTimeout(statusTimer);
  if (message && kind) statusTimer = setTimeout(() => status(''), 4000);
}

async function send(tabId, message) {
  try {
    return await browser.tabs.sendMessage(tabId, message);
  } catch (e) {
    return null;
  }
}

// The content scripts are missing on pages that were already open when the
// extension was installed or reloaded. Inject them rather than failing
// silently, which is what the old popup did.
async function ensureContentScripts(tabId) {
  if (await send(tabId, { action: 'TTSFLOW_PING' })) return true;
  try {
    // The stylesheet has to come too: the dock and the sentence highlight
    // live on the page itself and are unstyled without it.
    await browser.scripting.insertCSS({ target: { tabId }, files: ['styles.css'] });
    await browser.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
  } catch (e) {
    return false;
  }
  return !!(await send(tabId, { action: 'TTSFLOW_PING' }));
}

// "Stop Playing" used to show whenever a reader was open, paused or not.
// The state card says which, and the button says what it does.
function render(state) {
  lastState = state || null;
  startBtn.textContent = running ? 'Stop reading' : 'Start Playing';
  startBtn.classList.toggle('stop', running);

  const card = document.getElementById('state');
  card.hidden = !running || !state;
  if (card.hidden) return;

  card.classList.toggle('is-playing', !!state.playing);

  // Like a music player: the button shows what pressing it does.
  const toggle = document.getElementById('toggleBtn');
  toggle.textContent = '';
  toggle.appendChild(TTSFlow.icon(state.playing ? 'pause' : 'play', { size: 16 }));
  toggle.title = state.playing ? 'Pause' : 'Play';
  toggle.setAttribute('aria-label', toggle.title);

  const pct = Math.round((state.progress || 0) * 100);
  document.getElementById('stateTitle').textContent = state.playing ? 'Playing' : 'Paused';
  document.getElementById('statePct').textContent = state.total ? `${pct}%` : '';
  document.getElementById('stateBar').style.width = `${pct}%`;
  const left = state.minutesLeft != null ? `, ${minutesLabel(state.minutesLeft)}` : '';
  document.getElementById('stateBar').parentElement.title = `${pct}% read${left}`;
}

function minutesLabel(minutes) {
  if (minutes < 1) return 'under a minute left';
  if (minutes < 60) return `${minutes} min left`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min left` : `${h} h left`;
}

function paintIcons() {
  document.getElementById('logo').src = browser.runtime.getURL('icon-128.png');
  settingsBtn.prepend(TTSFlow.icon('settings', { size: 17 }));
  document.getElementById('repoLink').prepend(TTSFlow.icon('github', { size: 17 }));
  document.getElementById('issueLink').prepend(TTSFlow.icon('bug', { size: 17 }));
  document.getElementById('rateLink').prepend(TTSFlow.icon('star', { size: 17 }));
  document.getElementById('version').textContent = `v${browser.runtime.getManifest().version}`;
}

// Popup links open in a normal tab. On Android the popup is itself a page,
// and a plain target=_blank there can be swallowed, so go through tabs.
for (const link of document.querySelectorAll('.links a')) {
  link.addEventListener('click', (e) => {
    e.preventDefault();
    browser.tabs.create({ url: link.href });
    window.close();
  });
}

/* ---------------------------------------------------------------------
   Actions
   --------------------------------------------------------------------- */

startBtn.addEventListener('click', async () => {
  if (!activeTab || !activeTab.id) return;
  startBtn.disabled = true;

  if (running) {
    await send(activeTab.id, { action: 'STOP_TTSFLOW' });
    window.close();
    return;
  }

  if (!(await ensureContentScripts(activeTab.id))) {
    startBtn.disabled = false;
    status('TTSFlow cannot run on this page.', 'error');
    return;
  }

  await send(activeTab.id, { action: 'START_TTSFLOW' });
  window.close();
});

// Play closes the popup and gets out of the way; pause keeps it open
// and shows the paused card, ready to resume or stop.
let lastState = null;

document.getElementById('toggleBtn').addEventListener('click', async () => {
  if (!activeTab || !activeTab.id) return;
  const wasPlaying = !!(lastState && lastState.playing);
  await send(activeTab.id, { action: 'TTSFLOW_TOGGLE' });
  if (!wasPlaying) {
    window.close();
    return;
  }
  const pong = await send(activeTab.id, { action: 'TTSFLOW_PING' });
  running = !!(pong && pong.running);
  render(pong && pong.state);
});

settingsBtn.addEventListener('click', () => {
  browser.runtime.openOptionsPage();
  window.close();
});

/* ---------------------------------------------------------------------
   Boot
   --------------------------------------------------------------------- */

async function init() {
  paintIcons();

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  activeTab = tab;

  if (!tab || !tab.id) {
    startBtn.disabled = true;
    status('No page here to read.');
    return;
  }

  const pong = await send(tab.id, { action: 'TTSFLOW_PING' });
  running = !!(pong && pong.running);
  render(pong && pong.state);
}

init();
