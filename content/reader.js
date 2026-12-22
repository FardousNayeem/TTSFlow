/* =========================================================================
   TTSFlow reader.

   Reads the page in place. The chapter text is never copied out into an
   overlay: each sentence is a DOM Range over the page's own text nodes,
   highlighted with the CSS Custom Highlight API, so the site keeps its own
   typography, theme and reader preferences while the voice follows along.
   The controls live in a small dock on the right edge.

   ========================================================================= */

(() => {
  'use strict';

  if (window.top !== window) return;
  if (!/^https?:$/.test(window.location.protocol)) return;
  if (window.__ttsflowLoaded) return;
  window.__ttsflowLoaded = true;

  const NS = globalThis.TTSFlow;
  const { NativeEngine, PiperEngine, bg } = NS.engines;

  // sentences[i] is what gets spoken; ranges[i] is where it sits on the page.
  let sentences = [];
  let ranges = [];
  let blocks = [];
  let currentIndex = 0;
  let isPlaying = false;
  let dock = null;

  let nativeEngine = null;
  let piperEngine = null;
  let voicePanel = null;
  let sessionPort = null;

  let handingOffToNextChapter = false;
  // Set while play waits for the first neural voice to finish downloading
  // after install: { name, loaded, total }. Nothing is spoken meanwhile.
  let firstVoiceWait = null;
  // The first neural voice's download, while it runs: { name, loaded, total }.
  // The dock's readout shows it in place of the reading percentage.
  let modelDownload = null;

  // Neural voice ids are lowercase ("alan", "libritts_r").
  function voiceLabel(name) {
    const text = String(name || '').replace(/_/g, ' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function noteModelDownload(info) {
    modelDownload = info && info.state === 'downloading'
      ? { name: info.name, loaded: info.loaded || 0, total: info.total || 0 }
      : null;
    renderProgress();
  }
  let dismissGesturePrompt = null;

  const settings = {
    speed: 1.0,
    pitch: 1.0,
    engine: 'native',
    voiceName: '',
    voiceId: '',
    // Which speaker of a multi-speaker neural voice.
    voiceSpeaker: 0,
    autoAdvance: true,
    resumePosition: true,
    autoScroll: true,
    keepAwake: false
  };
  const PREF_KEYS = Object.keys(settings);
  let settingsLoaded = false;

  /* ---------------------------------------------------------------------
     Settings and reading position
     --------------------------------------------------------------------- */

  async function loadSettings() {
    if (settingsLoaded) return;
    settingsLoaded = true;

    let stored = {};
    try {
      stored = await browser.storage.local.get(PREF_KEYS);
    } catch (e) {
      stored = {};
    }

    try {
      if (stored.speed == null) stored.speed = parseFloat(localStorage.getItem('ttsflow_speed'));
      if (stored.voiceName == null) stored.voiceName = localStorage.getItem('ttsflow_voice');
      localStorage.removeItem('ttsflow_autoplay');
      localStorage.removeItem('ttsflow_speed');
      localStorage.removeItem('ttsflow_voice');
    } catch (e) {
      /* storage blocked by site policy */
    }

    const speed = parseFloat(stored.speed);
    settings.speed = Number.isFinite(speed) ? clampSpeed(speed) : 1.0;
    const pitch = parseFloat(stored.pitch);
    settings.pitch = Number.isFinite(pitch) ? Math.min(1.4, Math.max(0.7, pitch)) : 1.0;
    settings.engine = stored.engine === 'piper' ? 'piper' : 'native';
    settings.voiceName = typeof stored.voiceName === 'string' ? stored.voiceName : '';
    settings.voiceId = typeof stored.voiceId === 'string' ? stored.voiceId : '';
    settings.voiceSpeaker = Number.isInteger(stored.voiceSpeaker) && stored.voiceSpeaker > 0 ? stored.voiceSpeaker : 0;

    for (const key of ['autoAdvance', 'resumePosition', 'autoScroll', 'keepAwake']) {
      if (typeof stored[key] === 'boolean') settings[key] = stored[key];
    }
  }

  // Two decimals, not one: rounding to tenths turned the 1.25× preset into
  // 1.3× and left no preset marked as selected.
  function clampSpeed(value) {
    return Math.round(Math.min(2.5, Math.max(0.5, value)) * 100) / 100;
  }

  function formatSpeed(value) {
    const text = value.toFixed(2).replace(/0$/, '');
    return `${text}×`;
  }

  // The options page writes straight to storage, so pick up changes made
  // while a reader is already open.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;

    let speedChanged = false;
    let voiceChanged = false;
    let resynthNeeded = false;
    let autoplayChanged = false;

    for (const key of PREF_KEYS) {
      if (!(key in changes)) continue;
      const value = changes[key].newValue;
      // Equal means this is the echo of our own write; reacting to it caused
      // a second setRate per slider tick, which re-spoke the sentence twice.
      if (value === undefined || value === settings[key]) continue;
      settings[key] = value;

      if (key === 'speed') speedChanged = true;
      if (key === 'pitch') resynthNeeded = true;
      if (key === 'engine' || key === 'voiceName' || key === 'voiceId' || key === 'voiceSpeaker') voiceChanged = true;
      if (key === 'autoAdvance') autoplayChanged = true;
    }

    if (autoplayChanged) renderAutoplay();
    if ('autoVoice' in changes) {
      const info = changes.autoVoice.newValue;
      if (voicePanel) voicePanel.setFirstVoice(info);
      noteModelDownload(info);
      if (firstVoiceWait && info && info.state === 'failed') {
        // Read with the system voice rather than wait forever.
        firstVoiceWait = null;
        toast(`TTSFlow: could not download ${voiceLabel(info.name) || 'the neural voice'}, so a system voice is reading. Try again from Settings.`);
        if (isPlaying) playCurrentSentence();
      } else if (firstVoiceWait && info) {
        firstVoiceWait = { name: info.name, loaded: info.loaded || 0, total: info.total || 0 };
        renderProgress();
      } else if (firstVoiceWait && !info && !voiceChanged) {
        // Finished without switching (the reader had picked a voice).
        firstVoiceWait = null;
        if (isPlaying) playCurrentSentence();
      }
    }
    if (voiceChanged && firstVoiceWait) firstVoiceWait = null;
    if ('keepAwake' in changes) syncWakeLock();

    if (speedChanged) {
      settings.speed = clampSpeed(parseFloat(settings.speed) || 1);
      renderSpeed();
      if (isPlaying) activeEngine().setRate(settings.speed);
    }

    // A voice picked on the options page has to reach the dock's own
    // picker, or its label keeps naming the voice you just replaced.
    if (voiceChanged && voicePanel) voicePanel.setSelection(currentSelection());

    // Pitch and voice both change how the sentence must be produced, so the
    // current one is re-spoken rather than waiting for the next.
    if ((voiceChanged || resynthNeeded) && isPlaying) playCurrentSentence();
  });

  // Writes only the named keys. Writing the whole object let a stale
  // in-memory copy overwrite what the settings page or another tab had
  // just saved; the neural-voice fallback reset the reading speed that way.
  function saveSettings(keys) {
    const patch = {};
    for (const key of keys) patch[key] = settings[key];
    try {
      browser.storage.local.set(patch);
    } catch (e) {
      /* best effort */
    }
  }

  // The query is part of the key: on sites like "read.php?chapter=12"
  // every chapter used to share one saved position. Tracking parameters
  // are dropped so a shared link still finds its place.
  function positionKey() {
    const url = new URL(window.location.href);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|ref$|source$)/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.origin + url.pathname + url.search;
  }

  // Positions saved by 1.4.0 and earlier, keyed without the query.
  function legacyPositionKey() {
    return window.location.origin + window.location.pathname;
  }

  // Set once the last sentence has been read. A finished chapter has no
  // place to resume, and saving its last index made the next visit start
  // on the final line.
  let chapterFinished = false;
  let lastSavedAt = 0;

  async function savePosition() {
    if (!sentences.length || chapterFinished) return;
    lastSavedAt = Date.now();
    try {
      const { positions = {} } = await browser.storage.local.get('positions');
      positions[positionKey()] = {
        index: currentIndex,
        text: (sentences[currentIndex] || '').slice(0, 200),
        at: Date.now()
      };

      const entries = Object.entries(positions).sort((a, b) => b[1].at - a[1].at);
      await browser.storage.local.set({ positions: Object.fromEntries(entries.slice(0, 60)) });
    } catch (e) {
      /* best effort */
    }
  }

  // While reading, save every so often rather than only on pause: Android
  // can discard a background tab without a pagehide, and the place was lost.
  const AUTOSAVE_MS = 15000;
  function savePositionSoon() {
    if (Date.now() - lastSavedAt >= AUTOSAVE_MS) savePosition();
  }

  async function forgetPosition() {
    try {
      const { positions = {} } = await browser.storage.local.get('positions');
      const keys = [positionKey(), legacyPositionKey()].filter((k) => k in positions);
      if (!keys.length) return;
      for (const key of keys) delete positions[key];
      await browser.storage.local.set({ positions });
    } catch (e) {
      /* best effort */
    }
  }

  async function loadPosition() {
    try {
      const { positions = {} } = await browser.storage.local.get('positions');
      const entry = positions[positionKey()] || positions[legacyPositionKey()];
      if (!entry || !(entry.index > 0)) return 0;
      // Check the sentence is still the one saved. An edited chapter, or a
      // change in how the page is split into sentences, shifts every index.
      if (entry.text) {
        const matches = (i) => sentences[i] && sentences[i].slice(0, 200) === entry.text;
        if (matches(entry.index)) return entry.index;
        for (let d = 1; d < sentences.length; d++) {
          if (matches(entry.index - d)) return entry.index - d;
          if (matches(entry.index + d)) return entry.index + d;
        }
      }
      if (entry.index < sentences.length) return entry.index;
    } catch (e) {
      /* best effort */
    }
    return 0;
  }
  const CONTENT_SELECTORS = [
    '.reader-container', '.chapter-inner', '.chapter-body', '.chapter-content',
    '#chapter-content', '#chapter-container', '.chapter-text', '.reader-content',
    '.entry-content', '.mw-parser-output', 'article'
  ];

  // A known container only counts if it actually holds prose; several sites
  // keep an empty `.chapter-content` shell around a script-rendered body.
  const MIN_CONTENT_CHARS = 200;

  const PARAGRAPH_SELECTOR = 'p, .paragraph, .wtr-line';

  // The nearest of these around a text node is the unit a sentence may not
  // cross; a sentence never runs from one paragraph into the next.
  const BLOCK_SELECTOR =
    'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, dd, dt, td, th, ' +
    'figcaption, .paragraph, .wtr-line, div, section, article, main';

  // RT and RP are ruby annotations: the reading aid above a word, not text
  // to speak a second time.
  const IGNORED_TAGS = new Set([
    'RT', 'RP', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT',
    'BUTTON', 'IFRAME', 'svg', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT'
  ]);

  const SKIP_CONTAINERS =
    '.ad-blocker-message, .wtr-ads, .ads-report-warning, .bottom-reader-nav, ' +
    '.nitropay-ad-placeholder, nav, header, footer, .btn, button, #ttsflow-dock';

  // Boxes beside or inside an article that are not part of its text:
  // Wikipedia's infobox, image thumbnails and their captions, contents
  // lists, "main article" notes, edit links and [1] reference markers, and
  // the same kinds of panel on other sites.
  const SIDE_CONTAINERS =
    'aside, [role="complementary"], [role="navigation"], [role="note"], figure, ' +
    '.infobox, .navbox, .vertical-navbox, .sidebar, .toc, #toc, .thumb, .hatnote, ' +
    '.mw-editsection, sup.reference, .mw-references-wrap, .reflist, .metadata, ' +
    '.ambox, .shortdescription, .mw-jump-link, .noprint';

  // Headings that end an article: what follows is lists of links.
  const END_HEADINGS = new Set([
    'references', 'external links', 'see also', 'notes', 'further reading',
    'bibliography', 'sources', 'citations', 'footnotes'
  ]);

  // `.portlet-body` used to be here, as the Royal Road comments wrapper. Royal
  // Road now nests the chapter itself inside a `.portlet-body`, so every
  // paragraph looked like the end of the chapter and nothing was ever read.
  const STOP_CONTAINERS =
    '.author-note-bottom, .author-note-portlet, .author-note, .comments-container, ' +
    '.chapter-nav, #comments';

  const STOP_PHRASES = [
    "if you're enjoying the story",
    'thanks for reading',
    "author's note",
    'royal road® is the home',
    'showing 1 to',
    // NovelFull and its mirrors, under every chapter.
    'if you find any errors ( ads popup'
  ];

  // Chapter-link labels, compared after navLabel() strips arrows and
  // punctuation ("Next ›", "« Previous"). Includes the languages TTSFlow's
  // readers actually use, not English alone.
  const NEXT_LABELS = new Set([
    'next', 'next chapter', 'next chap', 'chapter next',
    'siguiente', 'siguiente capítulo', 'capítulo siguiente', 'sig capítulo',
    'próximo', 'próximo capítulo', 'capítulo seguinte', 'seguinte',
    'chương sau', 'chương tiếp', 'chương tiếp theo', 'tiếp theo', 'tiếp',
    'nästa', 'nästa kapitel',
    'suivant', 'chapitre suivant', 'weiter', 'nächstes kapitel', 'nächstes',
    'successivo', 'capitolo successivo', 'volgende', 'volgend hoofdstuk',
    'następny', 'następny rozdział', 'следующая', 'следующая глава', 'далее',
    'selanjutnya', 'bab selanjutnya', 'sonraki', 'sonraki bölüm',
    '下一章', '下一页', '下一頁', '次へ', '次の話', '다음', '다음 화'
  ]);
  const PREVIOUS_LABELS = new Set([
    'previous', 'prev', 'prev chapter', 'previous chapter',
    'anterior', 'capítulo anterior', 'chương trước', 'trước', 'föregående',
    'föregående kapitel', 'précédent', 'chapitre précédent', 'zurück',
    'vorheriges kapitel', '上一章', '前へ', '이전'
  ]);

  function navLabel(text) {
    return String(text || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function isNavLabel(text) {
    const label = navLabel(text);
    return NEXT_LABELS.has(label) || PREVIOUS_LABELS.has(label);
  }

  function visibleTextLength(el) {
    return (el.innerText || '').replace(/\s+/g, ' ').trim().length;
  }

  function findContentArea(doc) {
    for (const selector of CONTENT_SELECTORS) {
      let best = null;
      let bestLength = 0;
      for (const candidate of doc.querySelectorAll(selector)) {
        const length = visibleTextLength(candidate);
        if (length > bestLength) {
          best = candidate;
          bestLength = length;
        }
      }
      if (best && bestLength >= MIN_CONTENT_CHARS) return best;
    }

    // Credit each paragraph to its ancestors, then take the deepest element
    // still holding essentially all the prose. Paragraphs are often wrapped
    // individually, so scoring only direct parents misses the real container.
    const scores = new Map();
    const depths = new Map();

    for (const el of doc.querySelectorAll(PARAGRAPH_SELECTOR)) {
      if (el.closest('#ttsflow-dock')) continue;
      const len = (el.innerText || '').trim().length;
      if (len < 40) continue;

      let node = el.parentElement;
      for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
        if (node === doc.body || node === doc.documentElement) break;
        scores.set(node, (scores.get(node) || 0) + len);
        if (!depths.has(node)) {
          let d = 0;
          for (let a = node; a; a = a.parentElement) d++;
          depths.set(node, d);
        }
      }
    }

    let bestScore = 0;
    for (const score of scores.values()) if (score > bestScore) bestScore = score;
    if (bestScore === 0) return doc.body;

    let best = null;
    for (const [el, score] of scores) {
      if (score < bestScore * 0.95) continue;
      if (!best || depths.get(el) > depths.get(best)) best = el;
    }
    return best || doc.body;
  }

  function isRendered(el) {
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({
        checkVisibilityCSS: true,
        visibilityProperty: true,
        checkOpacity: true,
        opacityProperty: true
      });
    }
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  // A box floated to one side of the text and much narrower than it: an
  // infobox, an image with its caption, a "quick facts" panel. Drop caps
  // are floated too, so anything small is kept.
  function isSideBox(el, rootWidth) {
    if (!rootWidth || el.tagName === 'IMG') return false;
    const style = getComputedStyle(el);
    if (style.float !== 'left' && style.float !== 'right') return false;
    const box = el.getBoundingClientRect();
    return box.width >= 100 && box.height >= 60 && box.width < rootWidth * 0.6;
  }

  // Groups the visible text nodes under `root` into blocks. Each block keeps
  // a flat string plus the text-node pieces it was built from, so a string
  // offset can be turned back into a DOM position.
  function collectBlocks(root) {
    const result = [];
    const blockOf = new Map();
    let current = null;
    const rootWidth = root.getBoundingClientRect().width;

    const blockFor = (parent) => {
      if (blockOf.has(parent)) return blockOf.get(parent);
      let block = parent.closest(BLOCK_SELECTOR);
      if (!block || !root.contains(block)) block = root;
      blockOf.set(parent, block);
      return block;
    };

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        if (IGNORED_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
        if (node.matches(SKIP_CONTAINERS)) return NodeFilter.FILTER_REJECT;
        if (node.matches(SIDE_CONTAINERS)) return NodeFilter.FILTER_REJECT;
        if (!isRendered(node)) return NodeFilter.FILTER_REJECT;
        if (isSideBox(node, rootWidth)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        // A <br> is a hard line break: chapter titles, scene breaks and
        // paragraphs on sites that separate them with <br><br> instead of
        // <p>. Ending the block here stops a sentence running across it, so
        // "Chapter 12<br>The Fall<br>Rain hit..." is three things to say,
        // not one breathless run-on.
        if (node.tagName === 'BR') current = null;
        continue;
      }

      const value = node.nodeValue;
      if (!value) continue;
      const parent = node.parentElement;
      if (!parent) continue;

      const block = blockFor(parent);
      if (!current || current.el !== block) {
        // A block record per run of text; a <br> starts a new record even
        // inside the same element.
        current = { el: block, text: '', pieces: [] };
        result.push(current);
      }
      // Whitespace is flattened one character for one, so offsets into the
      // flat string still line up with offsets into the text node.
      const start = current.text.length;
      current.text += value.replace(/\s/g, ' ');
      current.pieces.push({ node, start, end: current.text.length });
    }

    return result.filter((b) => /[\p{L}\p{N}]/u.test(b.text));
  }

  // String offset within a block -> [textNode, offset]. Offsets that land in
  // a gap (a <br> space) snap forward for a start and back for an end.
  function locate(block, offset, isEnd) {
    const { pieces } = block;
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      if (offset < piece.start) {
        if (isEnd && i > 0) return [pieces[i - 1].node, pieces[i - 1].node.nodeValue.length];
        return [piece.node, 0];
      }
      if (offset <= piece.end) return [piece.node, offset - piece.start];
    }
    const last = pieces[pieces.length - 1];
    return [last.node, last.node.nodeValue.length];
  }

  // A page's lang attribute is whatever its author typed ("english",
  // "en_US"), and an invalid tag makes the constructor throw, which used to
  // take the whole reader down on that site.
  function makeSegmenter() {
    if (typeof Intl === 'undefined' || !Intl.Segmenter) return null;
    for (const lang of [document.documentElement.lang, 'en']) {
      try {
        if (lang) return new Intl.Segmenter(lang, { granularity: 'sentence' });
      } catch (e) {
        /* try the next */
      }
    }
    return null;
  }

  const segmenter = makeSegmenter();

  // Intl.Segmenter ends a sentence at "Mr." and friends, which made the
  // voice stop dead between a title and a name.
  const ABBREVIATION = /\b(?:Mr|Mrs|Ms|Mx|Dr|Prof|St|Sr|Jr|Lt|Sgt|Capt|Gen|Col|Rev|vs|etc|No|Vol|Ch)\.\s*$/;

  function splitSentences(text) {
    let parts;
    if (segmenter) {
      parts = Array.from(segmenter.segment(text), (s) => ({ start: s.index, end: s.index + s.segment.length }));
    } else {
      parts = [];
      const re = /[^.!?]+(?:[.!?]+["'”’)\]]*|$)\s*/g;
      let match;
      while ((match = re.exec(text)) && match[0]) parts.push({ start: match.index, end: match.index + match[0].length });
    }

    const merged = [];
    for (const part of parts) {
      const previous = merged[merged.length - 1];
      if (previous && (ABBREVIATION.test(text.slice(previous.start, previous.end)) ||
          splitInsideWord(text, previous.end))) {
        previous.end = part.end;
      } else {
        merged.push({ ...part });
      }
    }
    return merged;
  }

  // A real sentence end is followed by a space. A "!" or "?" wedged between
  // two letters ("o!ce", "speci?c") is a glyph standing in for a ligature:
  // some sites draw "fi" and "ff" with a font that maps them onto
  // punctuation, and Intl.Segmenter ended a sentence at every one of them.
  function splitInsideWord(text, boundary) {
    return /\p{L}[.!?]$/u.test(text.slice(Math.max(0, boundary - 2), boundary)) &&
      /^\p{L}/u.test(text.slice(boundary, boundary + 1));
  }

  /* ---------------------------------------------------------------------
     Spoken text cleanup

     What the page shows and what the voice should say are not always the
     same string. Only the spoken copy is changed; ranges still point at the
     page's own text.
     --------------------------------------------------------------------- */

  const LIGATURES = {
    '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl', '\uFB03': 'ffi',
    '\uFB04': 'ffl', '\uFB05': 'st', '\uFB06': 'st'
  };
  // Soft hyphens and zero-width characters split words for the voice
  // without showing on the page.
  const INVISIBLE = /[\u00AD\u200B\u200C\u200D\u2060\uFEFF]/g;
  // A symbol with a lowercase letter on both sides, e.g. the "$" in "o$ice".
  const IN_WORD_SYMBOL = /(?<=\p{Ll})[!?$#%&*+=<>^~|\\/@](?=\p{Ll})/gu;
  const LIGATURE_CANDIDATES = ['ffi', 'ffl', 'ff', 'fi', 'fl'];

  let measureCtx = null;
  const glyphCache = new Map(); // font + char -> replacement or ''

  function fontOf(element) {
    const style = getComputedStyle(element);
    return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  }

  // Which ligature, if any, this symbol is drawn as in this font. A font
  // that paints "$" as "ff" gives "$" exactly the advance of "ff", where a
  // real dollar sign is about half that. Measured with the page's own font,
  // so normal text with a stray "$" is left alone.
  function ligatureFor(symbol, element) {
    if (!element) return '';
    const font = fontOf(element);
    const key = `${font}\u0000${symbol}`;
    if (glyphCache.has(key)) return glyphCache.get(key);

    let found = '';
    try {
      if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
      measureCtx.font = font;
      const size = parseFloat(getComputedStyle(element).fontSize) || 16;
      const width = measureCtx.measureText(symbol).width;
      let best = size * 0.04;
      for (const candidate of LIGATURE_CANDIDATES) {
        const diff = Math.abs(measureCtx.measureText(candidate).width - width);
        if (diff < best) {
          best = diff;
          found = candidate;
        }
      }
    } catch (e) {
      found = '';
    }
    glyphCache.set(key, found);
    return found;
  }

  function spokenText(raw, element) {
    let text = raw.replace(INVISIBLE, '');
    text = text.replace(/[\uFB00-\uFB06]/g, (c) => LIGATURES[c] || c);
    text = text.replace(IN_WORD_SYMBOL, (symbol) => ligatureFor(symbol, element) || symbol);
    return text.replace(/\s+/g, ' ').trim();
  }

  /* ---------------------------------------------------------------------
     Where reading starts

     The container picked above often also holds the site's own toolbar:
     "Ch. 545 / 1446", "37.69%", Prev and Next, a translation switcher. So
     find where the prose itself begins, then step back over the title
     lines directly above it, and start there.
     --------------------------------------------------------------------- */

  const CONTROL = 'a, button, [role="button"], [role="tab"], select, label';
  const TITLE_PATTERN =
    /^(chapter|ch\.?|episode|ep\.?|part|vol\.?|volume|book|prologue|epilogue|interlude|side story|extra|#\s*\d|capítulo|cap\.?|chương|kapitel|chapitre|глава|第)/iu;

  function blockText(block) {
    return block.text.replace(/\s+/g, ' ').trim();
  }

  // Every piece of text sits inside a link or a button. The spaces
  // between the links do not count.
  function isControl(block) {
    return block.pieces.every((piece) => !/\S/.test(piece.node.nodeValue) ||
      (piece.node.parentElement && piece.node.parentElement.closest(CONTROL)));
  }

  function isHeadingElement(el) {
    return /^H[1-6]$/.test(el.tagName) || el.getAttribute('role') === 'heading';
  }

  // A run of ordinary sentences: long, ends like a sentence, not a link.
  function isProse(block) {
    const text = blockText(block);
    return text.length >= 80 && /[.!?。！？…"”’'»)]$/u.test(text) &&
      !isHeadingElement(block.el) && !isControl(block);
  }

  // "Chapter 544: The Lord Returns (3)", "#544 Return of the Lord", or a
  // short line set as a heading or entirely in bold. Not a counter such as
  // "Ch. 545 / 1446".
  function isTitle(block) {
    const text = blockText(block);
    if (!text || text.length > 140 || isControl(block)) return false;
    if (/\d+\s*\/\s*\d+/.test(text) || /^[\d\s.,:%#/()–—-]+$/.test(text)) return false;
    if (isHeadingElement(block.el) || TITLE_PATTERN.test(text)) return true;
    // A bold one-word label is more often a badge than a title.
    return text.split(' ').length >= 2 && block.pieces.every((piece) =>
      piece.node.parentElement && piece.node.parentElement.closest('b, strong') &&
      block.el.contains(piece.node.parentElement.closest('b, strong')));
  }

  // A short line of the story itself, such as dialogue: "Hey!", or a line
  // of a few words. Not a counter, a percentage or a one-word label.
  function isStoryLine(block) {
    const text = blockText(block);
    if (isControl(block) || !/\p{L}/u.test(text) || /\d+\s*(\/\s*\d+|%)/.test(text)) return false;
    // "Three days later" opens many chapters without a full stop.
    return /[.!?。！？…"”’'»]$/u.test(text) || text.split(' ').length >= 2;
  }

  function findStart(entries) {
    // Prose that goes on: this block and at least one more among the next
    // few, so a lone site description above the chapter is not mistaken
    // for it.
    let prose = -1;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].boundary || !isProse(entries[i].block)) continue;
      let more = 0;
      for (let j = i + 1; j < Math.min(entries.length, i + 5); j++) {
        if (!entries[j].boundary && isProse(entries[j].block)) more++;
      }
      if (more >= 1 || i === entries.length - 1) {
        prose = i;
        break;
      }
    }
    if (prose <= 0) return 0;

    let start = prose;
    for (let j = prose - 1; j >= 0; j--) {
      const { block, boundary } = entries[j];
      if (boundary) break;
      if (isTitle(block)) {
        start = j;
        continue;
      }
      // Dialogue lines above the first long paragraph are part of the
      // story, but only before any title has been taken.
      if (start === j + 1 && !isTitle(entries[start].block) && isStoryLine(block)) {
        start = j;
        continue;
      }
      break;
    }
    return start;
  }

  function isBoundaryBlock(block, lower) {
    return !!block.el.closest(STOP_CONTAINERS) ||
      // Only a real control: a paragraph of dialogue that is just "Next!"
      // must not end the chapter.
      (isNavLabel(lower) && block.pieces.some((piece) =>
        piece.node.parentElement && piece.node.parentElement.closest('a, button, [role="button"]'))) ||
      (isHeadingElement(block.el) && END_HEADINGS.has(navLabel(lower))) ||
      STOP_PHRASES.some((phrase) => lower.includes(phrase));
  }

  function extractSentences(doc) {
    const root = findContentArea(doc);
    const nextSentences = [];
    const nextRanges = [];
    const nextBlocks = [];
    let started = false;

    const entries = collectBlocks(root).map((block) => {
      const lower = block.text.replace(/\s+/g, ' ').trim().toLowerCase();
      return { block, lower, boundary: isBoundaryBlock(block, lower) };
    });

    for (const { block, boundary: isBoundary } of entries.slice(findStart(entries))) {
      if (isBoundary) {
        // These markers sit both above and below the chapter on Royal Road.
        // Above the story they are chrome to skip; below it they are the end.
        if (!started) continue;
        break;
      }

      // A row of links or buttons (FreeWebNovel's "Home Info Comments
      // Library" under the chapter) is the site's, not the story's.
      if (isControl(block)) continue;

      for (const { start, end } of splitSentences(block.text)) {
        const raw = block.text.slice(start, end);
        const spoken = spokenText(raw, block.el);
        if (!/[\p{L}\p{N}]/u.test(spoken)) continue;

        const lead = raw.length - raw.trimStart().length;
        const trail = raw.length - raw.trimEnd().length;

        const range = document.createRange();
        try {
          range.setStart(...locate(block, start + lead, false));
          range.setEnd(...locate(block, end - trail, true));
        } catch (e) {
          continue;
        }

        started = true;
        nextSentences.push(spoken);
        nextRanges.push(range);
        nextBlocks.push(block.el);
      }
    }

    sentences = nextSentences;
    ranges = nextRanges;
    blocks = nextBlocks;
  }

  // Sites that re-render their chapter (wtr-lab, some SPA readers) leave the
  // old ranges pointing at detached nodes. Re-read the page and find the
  // same sentence again rather than stopping or jumping to the top.
  function refreshIfStale() {
    const range = ranges[currentIndex];
    if (range && range.startContainer.isConnected && range.endContainer.isConnected) return;

    const wanted = sentences[currentIndex];
    const oldIndex = currentIndex;
    extractSentences(document);
    if (!sentences.length) return;

    let best = -1;
    for (let i = 0; i < sentences.length; i++) {
      if (sentences[i] !== wanted) continue;
      if (best === -1 || Math.abs(i - oldIndex) < Math.abs(best - oldIndex)) best = i;
    }
    currentIndex = best >= 0 ? best : Math.min(oldIndex, sentences.length - 1);
  }

  /* ---------------------------------------------------------------------
     Highlighting and following
     --------------------------------------------------------------------- */

  const HIGHLIGHT = 'ttsflow-current';
  let highlightApi = typeof Highlight === 'function' && !!(globalThis.CSS && CSS.highlights);
  let fallbackBlock = null;

  function paintHighlight() {
    clearHighlight();
    const range = ranges[currentIndex];
    if (!range) return;

    if (highlightApi) {
      try {
        CSS.highlights.set(HIGHLIGHT, new Highlight(range));
        return;
      } catch (e) {
        highlightApi = false;
      }
    }
    // Without the Highlight API, mark the paragraph rather than splitting
    // the site's text nodes into spans it never asked for.
    fallbackBlock = blocks[currentIndex] || null;
    if (fallbackBlock) fallbackBlock.classList.add('ttsflow-block-active');
  }

  function clearHighlight() {
    if (highlightApi) {
      try {
        CSS.highlights.delete(HIGHLIGHT);
      } catch (e) {
        /* nothing registered */
      }
    }
    if (fallbackBlock) {
      fallbackBlock.classList.remove('ttsflow-block-active');
      fallbackBlock = null;
    }
  }

  // The page only follows the voice while you leave it alone. Scrolling back
  // to reread something should not be yanked away by the next sentence.
  const FOLLOW_PAUSE_MS = 6000;
  let userScrolledAt = 0;
  const noteUserScroll = () => {
    userScrolledAt = Date.now();
  };
  const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']);
  const noteScrollKey = (e) => {
    if (SCROLL_KEYS.has(e.key)) noteUserScroll();
  };

  function prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function followSentence() {
    if (!settings.autoScroll) return;
    if (Date.now() - userScrolledAt < FOLLOW_PAUSE_MS) return;
    const range = ranges[currentIndex];
    if (!range) return;

    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) return;

    const vh = window.innerHeight;
    if (rect.top >= vh * 0.18 && rect.bottom <= vh * 0.72) return;

    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    const scroller = document.scrollingElement;
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) {
      window.scrollBy({ top: rect.top - vh * 0.36, behavior });
    } else {
      // The chapter scrolls inside its own container rather than the page.
      const anchor = range.startContainer.parentElement;
      if (anchor) anchor.scrollIntoView({ block: 'center', behavior });
    }
  }

  function sentenceAtPoint(x, y) {
    let node = null;
    let offset = 0;
    if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(x, y);
      if (pos) {
        node = pos.offsetNode;
        offset = pos.offset;
      }
    } else if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) {
        node = r.startContainer;
        offset = r.startOffset;
      }
    }
    if (!node || node.nodeType !== Node.TEXT_NODE) return -1;

    for (let i = 0; i < ranges.length; i++) {
      const range = ranges[i];
      // caretPositionFromPoint snaps to the nearest character, so a click
      // in the empty margin beside a line lands "inside" a sentence's text
      // node. Require the pixel to fall in the sentence's own rects too.
      if (!pointHitsRange(x, y, range)) continue;
      try {
        if (range.isPointInRange(node, offset)) return i;
      } catch (e) {
        /* range from a detached node */
      }
    }
    return -1;
  }

  // True when (x, y) sits inside one of the range's rendered line boxes.
  // getClientRects(), not getBoundingClientRect(): a wrapped sentence has
  // one rect per line, and the bounding box would cover the whole column.
  function pointHitsRange(x, y, range) {
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
    }
    return false;
  }

  // Click a sentence on the page to jump there. Links, form controls and
  // text selection keep their normal meaning.
  function onPageClick(e) {
    if (!dock || e.button !== 0 || e.defaultPrevented) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (target.closest('#ttsflow-dock, #ttsflow-gesture, a, button, input, textarea, select, label, summary, [contenteditable=""], [contenteditable="true"]')) return;

    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;

    const index = sentenceAtPoint(e.clientX, e.clientY);
    if (index < 0) return;

    currentIndex = index;
    isPlaying = true;
    setPlayPauseIcon();
    highlightCurrentSentence({ follow: false });
    claimReader().then(() => playCurrentSentence());
  }

  /* ---------------------------------------------------------------------
     Notices
     --------------------------------------------------------------------- */

  // Small DOM helper: builds elements without ever assigning innerHTML.
  function el(tag, props = {}) {
    return Object.assign(document.createElement(tag), props);
  }

  // One at a time: several toasts used to pile up in the same spot.
  let toastEl = null;
  let toastTimer = null;

  function toast(message) {
    if (toastEl) toastEl.remove();
    clearTimeout(toastTimer);
    toastEl = el('div', { className: 'ttsflow-toast', textContent: message });
    toastEl.setAttribute('role', 'status');
    document.body.appendChild(toastEl);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.remove();
      toastEl = null;
    }, 4500);
  }

  /* ---------------------------------------------------------------------
     Engines
     --------------------------------------------------------------------- */

  function activeEngine() {
    return settings.engine === 'piper' ? piperEngine : nativeEngine;
  }

  function speakOptions() {
    return {
      rate: settings.speed,
      pitch: settings.pitch,
      voiceName: settings.voiceName,
      voiceId: settings.voiceId,
      speaker: settings.voiceSpeaker,
      nextText: sentences[currentIndex + 1] || ''
    };
  }

  function currentSelection() {
    return {
      engine: settings.engine,
      voiceName: settings.voiceName,
      voiceId: settings.voiceId,
      speaker: settings.voiceSpeaker
    };
  }

  /* ---------------------------------------------------------------------
     Time left. The pace is learnt from sentences that played through
     without a pause or a jump, in characters per second at 1x, so the
     estimate fits the voice actually in use.
     --------------------------------------------------------------------- */

  let charsPerSecond = 15;
  let sentenceStartedAt = 0;

  function notePace() {
    if (!sentenceStartedAt) return;
    const seconds = (Date.now() - sentenceStartedAt) / 1000;
    sentenceStartedAt = 0;
    const text = sentences[currentIndex] || '';
    if (seconds < 0.4 || text.length < 20) return;
    const pace = text.length / seconds / (settings.speed || 1);
    if (pace < 4 || pace > 45) return;
    charsPerSecond = charsPerSecond * 0.8 + pace * 0.2;
  }

  function minutesLeft() {
    if (!sentences.length) return null;
    let chars = 0;
    for (let i = currentIndex; i < sentences.length; i++) chars += sentences[i].length;
    return Math.ceil(chars / (charsPerSecond * (settings.speed || 1)) / 60);
  }

  // What the popup shows about this tab's reader.
  function readerState() {
    if (!dock) return null;
    let voice = settings.voiceName || '';
    if (settings.engine === 'piper' && settings.voiceSpeaker > 0) voice += ` #${settings.voiceSpeaker + 1}`;
    return {
      playing: isPlaying,
      progress: sentences.length ? (currentIndex + 1) / sentences.length : 0,
      total: sentences.length,
      minutesLeft: minutesLeft(),
      voice
    };
  }

  function wireEngine(candidate) {
    candidate.onended = () => {
      if (!isPlaying) return;
      notePace();
      if (currentIndex >= sentences.length - 1) {
        goToNextChapter();
      } else {
        moveSentence(1);
        playCurrentSentence();
      }
    };

    candidate.onerror = (info) => {
      if (info && info.blocked) {
        requireUserGesture(
          info.error === 'not-allowed'
            ? 'Your browser blocked audio on this page.'
            : 'Playback could not start.'
        );
        return;
      }
      // A neural voice that fails on one sentence reads that sentence with
      // a system voice and then carries on. It used to switch the saved
      // voice to a system one for good, so a single odd character cost
      // you your neural voice and every setting that went with it.
      if (settings.engine === 'piper' && candidate === piperEngine) {
        if (!neuralFailureNoted) {
          neuralFailureNoted = true;
          toast(`TTSFlow: ${NS.friendlyError(info && info.error)} Reading that sentence with a system voice.`);
        }
        speakWithSystemVoice();
        return;
      }
      toast('TTSFlow: playback error.');
    };
  }

  // voiceName is shared by both engines, so after a neural voice it holds
  // that voice's name ("Amy"), which no system voice answers to.
  function ensureSystemVoiceName(voices) {
    if (!voices.length || voices.some((v) => v.name === settings.voiceName)) return;
    settings.voiceName = pickSystemVoiceName(voices);
  }

  // Picks by the page's language first, then the browser's, then English:
  // a Vietnamese chapter used to get an English voice.
  function pickSystemVoiceName(voices) {
    if (!voices.length) return '';
    const wanted = NS.preferredLanguages(document.documentElement.lang);
    let preferred = null;
    for (const lang of wanted) {
      const matching = voices.filter((v) => NS.primaryLanguage(v.lang) === lang);
      preferred = matching.find((v) => v.default) || matching[0];
      if (preferred) break;
    }
    return (preferred || voices.find((v) => v.default) || voices[0]).name;
  }

  // One sentence through a system voice, leaving settings alone. When it
  // ends, the shared onended moves on and the next sentence goes back to
  // the neural voice.
  let neuralFailureNoted = false;
  let systemFallback = false;

  function speakWithSystemVoice() {
    if (!isPlaying || !nativeEngine) return;
    const text = sentences[currentIndex];
    if (!text) return;
    systemFallback = true;
    const voices = nativeEngine.synth.getVoices();
    const voiceName = voices.some((v) => v.name === settings.voiceName)
      ? settings.voiceName
      : pickSystemVoiceName(voices);
    nativeEngine.speak(text, { ...speakOptions(), voiceName });
  }

  /* ---------------------------------------------------------------------
     Voice previews from the dock's picker. Reading pauses first: two
     voices at once is no way to judge either.
     --------------------------------------------------------------------- */

  const PREVIEW_SAMPLE =
    'The lantern swung once, then went out. Somewhere below, a door closed and the stairs began to creak.';
  let previewKey = null;

  function stopVoicePreview() {
    if (!previewKey) return;
    const wasSystem = previewKey.startsWith('system:');
    previewKey = null;
    if (wasSystem) window.speechSynthesis.cancel();
    else bg('TTSFLOW_PIPER_PREVIEW_STOP');
    if (voicePanel) voicePanel.setPreviewing(null);
  }

  async function previewVoice(target) {
    stopVoicePreview();
    if (!target) return;
    if (isPlaying) await togglePlayPause();

    previewKey = target.key;
    if (voicePanel) voicePanel.setPreviewing(previewKey);
    const key = previewKey;
    const done = () => {
      if (previewKey !== key) return;
      previewKey = null;
      if (voicePanel) voicePanel.setPreviewing(null);
    };

    if (target.engine === 'native') {
      const utterance = new SpeechSynthesisUtterance(PREVIEW_SAMPLE);
      const voice = window.speechSynthesis.getVoices().find((v) => v.name === target.voiceName);
      if (voice) utterance.voice = voice;
      utterance.rate = settings.speed;
      utterance.pitch = Math.min(2, Math.max(0, settings.pitch));
      utterance.onend = done;
      utterance.onerror = done;
      window.speechSynthesis.speak(utterance);
      return;
    }

    const reply = await bg('TTSFLOW_PIPER_PREVIEW', {
      voiceId: target.voiceId,
      speaker: target.speaker || 0,
      rate: settings.speed,
      pitch: settings.pitch
    });
    if (reply && reply.error) {
      toast(`TTSFlow: could not preview that voice. ${NS.friendlyError(reply.error)}`);
      done();
    }
  }

  /* ---------------------------------------------------------------------
     Session port — keeps the background alive while reading, and tells it
     to tear playback down when this tab goes away.
     --------------------------------------------------------------------- */

  function openSession() {
    if (sessionPort) return;
    try {
      sessionPort = browser.runtime.connect({ name: 'ttsflow-session' });
      sessionPort.onDisconnect.addListener(() => {
        sessionPort = null;
      });
    } catch (e) {
      sessionPort = null;
    }
  }

  /* ---------------------------------------------------------------------
     Reader lock. Tracked here so every way of starting sound takes it:
     clicking a sentence after the end of a chapter, or after Back restored
     this page, used to play without it, and the handoff to the next
     chapter was then refused because this tab no longer owned the reader.
     --------------------------------------------------------------------- */

  let ownsReader = false;

  async function claimReader() {
    if (ownsReader) return true;
    const reply = await bg('TTSFLOW_CLAIM');
    ownsReader = !!reply.ok;
    return ownsReader;
  }

  function releaseReader() {
    ownsReader = false;
    bg('TTSFLOW_RELEASE_SELF');
  }

  function closeSession() {
    if (sessionPort) {
      try {
        sessionPort.disconnect();
      } catch (e) {
        /* already gone */
      }
      sessionPort = null;
    }
  }

  /* ---------------------------------------------------------------------
     Startup
     --------------------------------------------------------------------- */

  let starting = false;

  // Two quick Start clicks both used to get past the dock check while the
  // first was still waiting on voices, and built two sets of engines.
  async function startTTSFlow(options) {
    if (dock || starting) return;
    starting = true;
    try {
      await start(options);
    } finally {
      starting = false;
    }
  }

  async function start({ resumePosition = false } = {}) {
    await loadSettings();

    // A reader closed and reopened on the same page kept its old index:
    // after a finished chapter that was the last sentence, so Start played
    // one line and stopped.
    currentIndex = 0;
    chapterFinished = false;
    extractSentences(document);
    if (sentences.length === 0) {
      toast('TTSFlow: could not find readable text on this page.');
      return;
    }

    if (!(await claimReader())) {
      toast('TTSFlow was updated or restarted. Reload this page and try again.');
      return;
    }
    nativeEngine = new NativeEngine();
    piperEngine = new PiperEngine();
    wireEngine(nativeEngine);
    wireEngine(piperEngine);

    // A missing system voice set is fatal only if we intended to use one.
    let systemVoices = [];
    try {
      await nativeEngine.init();
      systemVoices = nativeEngine.synth.getVoices();
    } catch (error) {
      if (settings.engine !== 'piper') {
        toast(`TTSFlow: ${error.message}`);
      }
    }

    if (settings.engine === 'piper' && !settings.voiceId) settings.engine = 'native';
    if (settings.engine === 'native') ensureSystemVoiceName(systemVoices);

    openSession();
    await buildDock(systemVoices);

    if (resumePosition && settings.resumePosition) {
      const saved = await loadPosition();
      if (saved) {
        currentIndex = saved;
        toast(`TTSFlow: resuming at sentence ${saved + 1}.`);
      }
    }

    firstVoiceWait = settings.engine === 'piper' ? null : await shouldWaitForFirstVoice();
    if (firstVoiceWait) toast(`TTSFlow: downloading ${voiceLabel(firstVoiceWait.name) || 'a neural voice'}. Reading starts when it is ready.`);

    isPlaying = true;
    setPlayPauseIcon();
    highlightCurrentSentence();
    playCurrentSentence();
  }

  /* ---------------------------------------------------------------------
     Dock

     A slim column on the right edge rather than a bar across the page: the
     chapter column stays clear, and the dock fades back while you listen.
     Below 720px wide it becomes a pill along the bottom instead.
     --------------------------------------------------------------------- */

  let speedPanel = null;
  let speedRoot = null;

  function iconButton(id, iconName, label, size = 18) {
    const button = el('button', { id, type: 'button', className: 'ttsflow-dock-btn', title: label });
    button.setAttribute('aria-label', label);
    button.appendChild(NS.icon(iconName, { size }));
    return button;
  }

  // Keep in step with the media query in styles.css.
  const HORIZONTAL_QUERY = '(max-width: 720px), (max-height: 420px)';

  function isHorizontal() {
    return window.matchMedia(HORIZONTAL_QUERY).matches;
  }

  // A position saved on a tall window can put the dock partly off a
  // shorter one.
  function clampDock() {
    if (!dock || isHorizontal()) return;
    const raw = parseFloat(dock.style.getPropertyValue('--ttsflow-dock-y'));
    if (!Number.isFinite(raw)) return;
    const half = dock.offsetHeight / 2;
    const vh = window.innerHeight;
    const y = Math.min(vh - half - 8, Math.max(half + 8, (raw / 100) * vh));
    dock.style.setProperty('--ttsflow-dock-y', `${((y / vh) * 100).toFixed(2)}%`);
  }

  // The dock's numbers use a bundled subset of Manrope (fonts/, OFL).
  // Loaded from bytes rather than an @font-face URL, so a page's
  // font-src policy cannot block it; if it fails, the UI font stays.
  let numeralFontLoaded = false;
  async function loadNumeralFont() {
    if (numeralFontLoaded || typeof FontFace !== 'function') return;
    numeralFontLoaded = true;
    try {
      const response = await fetch(browser.runtime.getURL('fonts/manrope-numerals.woff2'));
      const face = new FontFace('TTSFlow Numerals', await response.arrayBuffer(), { weight: '200 800' });
      await face.load();
      document.fonts.add(face);
    } catch (e) {
      /* the system font is fine */
    }
  }

  async function buildDock(systemVoices) {
    loadNumeralFont();
    dock = el('div', { id: 'ttsflow-dock' });
    dock.setAttribute('role', 'toolbar');
    dock.setAttribute('aria-label', 'TTSFlow reader');

    const grip = el('button', { id: 'ttsflow-grip', type: 'button', title: 'TTSFlow menu. Drag to move' });
    grip.setAttribute('aria-label', 'Open the TTSFlow menu. Drag or use the arrow keys to move the controls');
    const logo = el('img', { id: 'ttsflow-logo', alt: '' });
    logo.src = browser.runtime.getURL('icon-48.png');
    grip.appendChild(logo);

    const prev = iconButton('ttsflow-prev', 'prev', 'Previous sentence', 16);
    const play = iconButton('ttsflow-playpause', 'pause', 'Pause', 20);
    play.classList.add('is-primary');
    const next = iconButton('ttsflow-next', 'next', 'Next sentence', 16);
    const autoplay = iconButton('ttsflow-autoplay', 'repeat', 'Autoplay next chapter', 16);
    autoplay.setAttribute('aria-pressed', 'false');
    const transport = el('div', { className: 'ttsflow-transport' });
    transport.append(prev, play, next, autoplay);

    const progress = el('span', { id: 'ttsflow-progress-text' });
    progress.setAttribute('aria-live', 'off');

    /* --- speed --- */
    speedRoot = el('div', { id: 'ttsflow-speed' });
    const speedButton = el('button', { id: 'ttsflow-speed-button', type: 'button', className: 'ttsflow-dock-btn' });
    speedButton.setAttribute('aria-haspopup', 'dialog');
    speedButton.setAttribute('aria-expanded', 'false');
    speedButton.appendChild(el('span', { id: 'ttsflow-speed-val' }));

    speedPanel = el('div', { id: 'ttsflow-speed-panel', className: 'ttsflow-popover' });
    speedPanel.setAttribute('role', 'dialog');
    speedPanel.setAttribute('aria-label', 'Reading speed');
    speedPanel.hidden = true;

    const speedHead = el('div', { className: 'ttsflow-speed-head' });
    speedHead.append(
      el('span', { textContent: 'Speed' }),
      el('output', { id: 'ttsflow-speed-readout' })
    );
    const slider = el('input', { id: 'ttsflow-speed-slider', type: 'range' });
    slider.min = '0.5';
    slider.max = '2.5';
    slider.step = '0.05';
    slider.setAttribute('aria-label', 'Reading speed');

    const presets = el('div', { className: 'ttsflow-speed-presets' });
    for (const value of [0.8, 1, 1.25, 1.5, 2]) {
      const chip = el('button', { type: 'button', className: 'ttsflow-chip', textContent: formatSpeed(value) });
      chip.dataset.speed = String(value);
      presets.appendChild(chip);
    }
    speedPanel.append(speedHead, slider, presets);
    speedRoot.append(speedButton, speedPanel);

    /* --- voice --- */
    const voiceSlot = el('div', { id: 'ttsflow-voice-slot' });

    const close = iconButton('ttsflow-close', 'close', 'Close reader', 17);

    const line = el('div', { id: 'ttsflow-progress-line' });
    line.appendChild(el('div'));

    dock.append(
      grip,
      transport,
      progress,
      el('div', { className: 'ttsflow-dock-sep' }),
      speedRoot,
      voiceSlot,
      el('div', { className: 'ttsflow-dock-sep' }),
      close,
      line
    );

    await restoreDockPosition();
    document.body.appendChild(dock);
    clampDock();

    voicePanel = new NS.VoicePanel({
      compact: true,
      onSelect: (selection) => {
        settings.engine = selection.engine;
        settings.voiceName = selection.voiceName;
        settings.voiceId = selection.voiceId;
        settings.voiceSpeaker = selection.speaker || 0;
        saveSettings(['engine', 'voiceName', 'voiceId', 'voiceSpeaker']);
        // A voice picked by hand is used now, not after the download.
        firstVoiceWait = null;
        if (isPlaying) playCurrentSentence();
      },
      onOpen: (panel) => {
        closeSpeedPanel();
        placePopover(panel);
      },
      onPreview: previewVoice,
      onNotice: toast
    });
    voicePanel.mount(voiceSlot);
    voicePanel.setSystemVoices(systemVoices.map((v) => ({ name: v.name, lang: v.lang })));
    voicePanel.setSelection(currentSelection());
    watchFirstVoice();

    renderSpeed();
    renderProgress();
    renderAutoplay();
    attachEventListeners();
  }

  // A new install downloads its first neural voice in the background (see
  // background/main.js). Show it on the voice button, and ask for it: the
  // waiting request keeps the download alive, and restarts one that the
  // browser cut short. When it lands, the voice switch arrives through
  // storage like any other.
  async function watchFirstVoice() {
    let autoVoice;
    try {
      ({ autoVoice } = await browser.storage.local.get('autoVoice'));
    } catch (e) {
      return;
    }
    if (!autoVoice) return;
    if (voicePanel) voicePanel.setFirstVoice(autoVoice);
    noteModelDownload(autoVoice);
    browser.runtime.sendMessage({ action: 'TTSFLOW_FIRST_VOICE' }).catch(() => {});
  }

  // First play after install: wait for the neural voice rather than start
  // in a system voice and switch. A failed download, or a voice the reader
  // picked, ends the wait (see the storage listener above).
  async function shouldWaitForFirstVoice() {
    try {
      const { autoVoice } = await browser.storage.local.get('autoVoice');
      if (!autoVoice || autoVoice.state === 'failed' || autoVoice.userPicked) return null;
      return { name: autoVoice.name, loaded: autoVoice.loaded || 0, total: autoVoice.total || 0 };
    } catch (e) {
      return null;
    }
  }

  function renderSpeed() {
    const text = formatSpeed(settings.speed);
    const val = document.getElementById('ttsflow-speed-val');
    const readout = document.getElementById('ttsflow-speed-readout');
    const slider = document.getElementById('ttsflow-speed-slider');
    const button = document.getElementById('ttsflow-speed-button');
    if (val) val.textContent = text;
    if (readout) readout.textContent = text;
    if (slider) slider.value = String(settings.speed);
    if (button) {
      button.title = `Speed ${text}`;
      button.setAttribute('aria-label', `Reading speed ${text}`);
    }
    if (speedPanel) {
      for (const chip of speedPanel.querySelectorAll('.ttsflow-chip')) {
        chip.classList.toggle('is-active', Math.abs(parseFloat(chip.dataset.speed) - settings.speed) < 0.001);
      }
    }
  }

  function renderAutoplay() {
    const btn = document.getElementById('ttsflow-autoplay');
    if (!btn) return;
    const on = !!settings.autoAdvance;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Autoplay next chapter: on' : 'Autoplay next chapter: off';
    btn.setAttribute('aria-label', btn.title);
  }

  function renderProgress() {
    if (!dock) return;
    const total = sentences.length || 1;
    const ratio = sentences.length ? (currentIndex + 1) / total : 0;
    dock.style.setProperty('--ttsflow-progress', String(ratio));
    // How far through the page; while the first neural voice downloads,
    // how far through that instead (in the accent colour).
    const text = document.getElementById('ttsflow-progress-text');
    if (text) {
      const percent = `${Math.round(ratio * 100)}%`;
      const download = modelDownload || firstVoiceWait;
      let shown = percent;
      if (download) {
        shown = download.total ? `${Math.min(99, Math.round((download.loaded / download.total) * 100))}%` : '…';
      }
      text.textContent = shown;
      text.classList.toggle('is-downloading', !!download);
      const left = minutesLeft();
      const leftText = left == null ? '' : left < 1 ? ', under a minute left' : `, about ${left} min left`;
      text.title = download
        ? `Downloading ${voiceLabel(download.name) || 'the neural voice'}: ${shown}${firstVoiceWait ? '. Reading starts when it is ready.' : ''}`
        : `Sentence ${currentIndex + 1} of ${sentences.length} (${percent}${leftText})`;
    }
  }

  function setPlayPauseIcon() {
    const btn = document.getElementById('ttsflow-playpause');
    if (!btn) return;
    btn.textContent = '';
    btn.appendChild(NS.icon(isPlaying ? 'pause' : 'play', { size: 20 }));
    btn.title = isPlaying ? 'Pause' : 'Play';
    btn.setAttribute('aria-label', btn.title);
    if (dock) dock.classList.toggle('is-paused', !isPlaying);
    renderProgress();
    // Every play/pause change passes through here, including the blocked-
    // audio prompt, which used to leave the screen held on while paused.
    syncWakeLock();
  }

  /* --- popovers --- */

  // Popovers open beside the dock; nudge one back inside the viewport when
  // the dock has been dragged near an edge.
  function placePopover(panel) {
    panel.style.setProperty('--ttsflow-dx', '0px');
    panel.style.setProperty('--ttsflow-dy', '0px');
    const rect = panel.getBoundingClientRect();
    const margin = 10;
    let dx = 0;
    let dy = 0;
    if (rect.top < margin) dy = margin - rect.top;
    else if (rect.bottom > window.innerHeight - margin) dy = window.innerHeight - margin - rect.bottom;
    if (rect.left < margin) dx = margin - rect.left;
    else if (rect.right > window.innerWidth - margin) dx = window.innerWidth - margin - rect.right;
    panel.style.setProperty('--ttsflow-dx', `${Math.round(dx)}px`);
    panel.style.setProperty('--ttsflow-dy', `${Math.round(dy)}px`);
  }

  function openSpeedPanel() {
    if (voicePanel) voicePanel.close();
    speedPanel.hidden = false;
    document.getElementById('ttsflow-speed-button').setAttribute('aria-expanded', 'true');
    placePopover(speedPanel);
    document.getElementById('ttsflow-speed-slider').focus();
  }

  function closeSpeedPanel() {
    if (!speedPanel || speedPanel.hidden) return;
    speedPanel.hidden = true;
    const button = document.getElementById('ttsflow-speed-button');
    if (button) button.setAttribute('aria-expanded', 'false');
  }

  function anyPopoverOpen() {
    return (speedPanel && !speedPanel.hidden) || (voicePanel && voicePanel.open);
  }

  /* --- dragging --- */

  async function restoreDockPosition() {
    try {
      const { dockY } = await browser.storage.local.get('dockY');
      if (typeof dockY === 'number' && dockY >= 0 && dockY <= 1) {
        dock.style.setProperty('--ttsflow-dock-y', `${(dockY * 100).toFixed(2)}%`);
      }
    } catch (e) {
      /* default position */
    }
  }

  // The logo opens the toolbar popup, so Settings and Stop are one click
  // away from the page. Firefox before 149 (and Android) cannot open it
  // from here; point at the toolbar button instead.
  async function openPopupMenu() {
    let reply = null;
    try {
      reply = await browser.runtime.sendMessage({ action: 'TTSFLOW_OPEN_POPUP' });
    } catch (e) {
      /* fall through */
    }
    if (!reply || !reply.ok) toast('TTSFlow: use the TTSFlow button in the toolbar for its menu.');
  }

  function wireDrag(grip) {
    let dragging = false;
    let moved = false;
    let startY = 0;
    // A drag ends with a click on the grip too; that one must not open
    // the menu.
    let justDragged = false;

    grip.addEventListener('click', () => {
      if (justDragged) {
        justDragged = false;
        return;
      }
      openPopupMenu();
    });

    grip.addEventListener('pointerdown', (e) => {
      if (isHorizontal() || e.button !== 0) return;
      dragging = true;
      moved = false;
      startY = e.clientY;
      grip.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    grip.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (!moved && Math.abs(e.clientY - startY) < 3) return;
      moved = true;
      dock.classList.add('is-dragging');
      closeSpeedPanel();
      if (voicePanel) voicePanel.close();

      const half = dock.offsetHeight / 2;
      const y = Math.min(window.innerHeight - half - 8, Math.max(half + 8, e.clientY));
      dock.style.setProperty('--ttsflow-dock-y', `${((y / window.innerHeight) * 100).toFixed(2)}%`);
    });

    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      dock.classList.remove('is-dragging');
      if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
      justDragged = moved;
      if (!moved) return;
      const value = parseFloat(dock.style.getPropertyValue('--ttsflow-dock-y')) / 100;
      if (Number.isFinite(value)) {
        try {
          browser.storage.local.set({ dockY: value });
        } catch (err) {
          /* best effort */
        }
      }
    };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);

    // Keyboard users move it too.
    grip.addEventListener('keydown', (e) => {
      if (isHorizontal() || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = dock.getBoundingClientRect();
      const centre = rect.top + rect.height / 2 + (e.key === 'ArrowUp' ? -24 : 24);
      const half = rect.height / 2;
      const y = Math.min(window.innerHeight - half - 8, Math.max(half + 8, centre));
      const value = y / window.innerHeight;
      dock.style.setProperty('--ttsflow-dock-y', `${(value * 100).toFixed(2)}%`);
      try {
        browser.storage.local.set({ dockY: value });
      } catch (err) {
        /* best effort */
      }
    });
  }

  function onOutsideClick(e) {
    if (speedRoot && !speedRoot.contains(e.target)) closeSpeedPanel();
  }

  function attachEventListeners() {
    // Dragging fires oninput continuously. Piper only has to change a
    // playbackRate, so it tracks live; the system engine can only change
    // speed by re-speaking the sentence, so that waits until the drag
    // settles. Saving is debounced too, instead of a storage write per pixel.
    let rateTimer = null;
    const applySpeed = (value, { immediate = false } = {}) => {
      settings.speed = clampSpeed(value);
      renderSpeed();

      const target = activeEngine();
      if (target.id === 'piper') target.setRate(settings.speed);

      clearTimeout(rateTimer);
      rateTimer = setTimeout(
        () => {
          saveSettings(['speed']);
          if (activeEngine().id === 'native' && isPlaying) {
            activeEngine().setRate(settings.speed);
          }
        },
        immediate ? 0 : 300
      );
    };

    document.getElementById('ttsflow-speed-slider').oninput = (e) => applySpeed(parseFloat(e.target.value));

    for (const chip of speedPanel.querySelectorAll('.ttsflow-chip')) {
      chip.onclick = () => applySpeed(parseFloat(chip.dataset.speed), { immediate: true });
    }

    const speedButton = document.getElementById('ttsflow-speed-button');
    speedButton.onclick = () => (speedPanel.hidden ? openSpeedPanel() : closeSpeedPanel());
    // A wheel over the speed readout nudges it without opening anything.
    speedButton.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        applySpeed(settings.speed + (e.deltaY < 0 ? 0.1 : -0.1));
      },
      { passive: false }
    );

    speedPanel.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeSpeedPanel();
      speedButton.focus();
    });

    document.getElementById('ttsflow-close').onclick = closeTTSFlow;
    document.getElementById('ttsflow-next').onclick = () => nudge(1);
    document.getElementById('ttsflow-prev').onclick = () => nudge(-1);
    document.getElementById('ttsflow-playpause').onclick = togglePlayPause;
    document.getElementById('ttsflow-autoplay').onclick = () => {
      settings.autoAdvance = !settings.autoAdvance;
      saveSettings(['autoAdvance']);
      renderAutoplay();
      toast(`Autoplay next chapter ${settings.autoAdvance ? 'on' : 'off'}.`);
    };

    wireDrag(document.getElementById('ttsflow-grip'));

    document.addEventListener('click', onOutsideClick, true);
    document.addEventListener('click', onPageClick);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('wheel', noteUserScroll, { passive: true });
    window.addEventListener('touchmove', noteUserScroll, { passive: true });
    window.addEventListener('keydown', noteScrollKey, { passive: true });
    window.addEventListener('resize', onResize);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
  }

  function onResize() {
    clampDock();
    if (speedPanel && !speedPanel.hidden) placePopover(speedPanel);
    if (voicePanel && voicePanel.open) placePopover(voicePanel.panel);
  }

  function onKeyDown(e) {
    if (!dock) return;
    const target = e.target;
    if (target && (/^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName) || target.isContentEditable)) return;
    // Space and Enter on a focused control already press it: a dock button,
    // or the page's own link, button or checkbox.
    if ((e.key === ' ' || e.key === 'Enter') && target instanceof Element &&
        target.closest('#ttsflow-dock, #ttsflow-gesture, a[href], button, summary, label, [role="button"], [role="link"], [role="checkbox"], [role="tab"]')) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      // The first Escape closes an open popover, wherever focus is.
      if (anyPopoverOpen()) {
        closeSpeedPanel();
        if (voicePanel) voicePanel.close();
        return;
      }
      closeTTSFlow();
    } else if (e.key === ' ') {
      e.preventDefault();
      togglePlayPause();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      nudge(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      nudge(-1);
    }
  }

  function nudge(step) {
    moveSentence(step);
    if (isPlaying) playCurrentSentence();
  }

  async function togglePlayPause() {
    isPlaying = !isPlaying;
    setPlayPauseIcon();

    if (!isPlaying) {
      // A sentence on its system-voice fallback is the native engine's,
      // and pausing only the neural engine left it talking.
      // Nothing is speaking while waiting for the first neural voice, and
      // a pause there would leave an engine "paused" with nothing to resume.
      if (firstVoiceWait) { /* nothing to pause */ }
      else if (systemFallback) nativeEngine.stop();
      else activeEngine().pause();
      sentenceStartedAt = 0;
      savePosition();
      syncWakeLock();
      return;
    }

    // A neural resume does not go through playCurrentSentence, so a
    // preview would keep talking over it.
    stopVoicePreview();

    // resume() only revives a *paused* engine. An engine that was stopped
    // (end of chapter, a blocked start) has also handed back the reader
    // lock, so take it again before making any sound.
    const target = activeEngine();
    if (systemFallback || !target.paused) await claimReader();
    if (!systemFallback && target.paused && !firstVoiceWait) target.resume();
    else playCurrentSentence();
  }

  /* ---------------------------------------------------------------------
     Playback
     --------------------------------------------------------------------- */

  function playCurrentSentence() {
    if (!isPlaying) return;
    stopVoicePreview();
    refreshIfStale();
    const text = sentences[currentIndex];
    if (!text) return;

    if (firstVoiceWait) {
      highlightCurrentSentence();
      renderProgress();
      syncWakeLock();
      return;
    }

    if (dismissGesturePrompt) dismissGesturePrompt();
    systemFallback = false;
    sentenceStartedAt = Date.now();
    highlightCurrentSentence();
    chapterFinished = false;
    savePositionSoon();
    syncWakeLock();

    const target = activeEngine();
    // Stop whichever engine is not in use, so switching mid-sentence does
    // not leave two voices talking over each other.
    const other = target === nativeEngine ? piperEngine : nativeEngine;
    if (other) other.stop();

    target.speak(text, speakOptions());
  }

  function moveSentence(step) {
    currentIndex = Math.min(Math.max(currentIndex + step, 0), sentences.length - 1);
    chapterFinished = false;
    // Stepping by hand is a request to see the sentence, whatever the
    // recent scrolling.
    userScrolledAt = 0;
    highlightCurrentSentence();
  }

  function highlightCurrentSentence({ follow = true } = {}) {
    paintHighlight();
    renderProgress();
    if (follow) followSentence();
  }

  // Firefox will not always start speech on a document the user has not
  // touched. Offer one click target instead of failing silently.
  function requireUserGesture(message) {
    isPlaying = false;
    activeEngine().stop();
    setPlayPauseIcon();

    if (!dock) {
      toast(`TTSFlow: ${message} Click the page, then press play.`);
      return;
    }
    if (dismissGesturePrompt) return;

    const prompt = el('div', { id: 'ttsflow-gesture' });
    prompt.setAttribute('role', 'alertdialog');
    prompt.setAttribute('aria-label', 'TTSFlow');

    const line = el('p', { textContent: message });
    const button = el('button', {
      type: 'button',
      id: 'ttsflow-gesture-btn',
      textContent: 'Continue reading'
    });

    prompt.append(line, button);

    const onClick = () => {
      if (dismissGesturePrompt) dismissGesturePrompt();
      if (!isPlaying) {
        isPlaying = true;
        setPlayPauseIcon();
        playCurrentSentence();
      }
    };

    dismissGesturePrompt = () => {
      dismissGesturePrompt = null;
      prompt.remove();
    };

    button.addEventListener('click', onClick);
    document.body.appendChild(prompt);
    button.focus();
  }

  /* ---------------------------------------------------------------------
     Chapter navigation
     --------------------------------------------------------------------- */

  // A "next" that is "#" or "javascript:" is a script-driven button.
  // Following one either did nothing or stayed on this document with the
  // handoff armed, and reading stalled with the dock showing "Next".
  function isNavigableChapterUrl(href) {
    let url;
    try {
      url = new URL(href, window.location.href);
    } catch (e) {
      return false;
    }
    if (!/^https?:$/.test(url.protocol)) return false;
    const here = new URL(window.location.href);
    url.hash = '';
    here.hash = '';
    return url.href !== here.href;
  }

  function findNextChapterUrl() {
    for (const explicit of document.querySelectorAll(
      'link[rel="next"], a[rel="next"], a[data-vt-direction="next"]'
    )) {
      if (explicit.href && isNavigableChapterUrl(explicit.href)) return explicit.href;
    }

    const link = Array.from(document.querySelectorAll('a')).find((a) => {
      if (!a.href || a.closest('#ttsflow-dock')) return false;
      if (!isNavigableChapterUrl(a.href)) return false;
      // Icon-only buttons carry their label in aria-label or title.
      const label = navLabel(
        (a.innerText || a.textContent || '').trim() ||
          a.getAttribute('aria-label') ||
          a.getAttribute('title')
      );
      if (!label || label.length > 30) return false;
      return NEXT_LABELS.has(label) || label.includes('next chapter');
    });
    if (link) return link.href;

    return predictNextChapterUrl();
  }

  // Last resort for sites whose "next" is a script-driven button.
  function predictNextChapterUrl() {
    // Royal Road chapter ids are database ids, not sequential per fiction,
    // so incrementing one lands on an unrelated story.
    if (/(^|\.)royalroad\.com$/.test(window.location.hostname)) return null;

    const url = new URL(window.location.href);

    for (const key of ['page', 'chapter', 'ch']) {
      const value = url.searchParams.get(key);
      if (value && /^\d+$/.test(value)) {
        url.searchParams.set(key, String(parseInt(value, 10) + 1));
        return url.href;
      }
    }

    // The number must be the last path segment and be introduced by a
    // chapter-ish word; guessing from a bare trailing number sends the
    // reader to an unrelated page.
    const match = url.pathname.match(/^(.*?)(\d+)\/?$/);
    if (match) {
      const prefix = match[1];
      if (/(chapter|chap|ch|part|page|vol|volume|episode|ep)[-_/]?$/i.test(prefix)) {
        const trailingSlash = url.pathname.endsWith('/') ? '/' : '';
        url.pathname = prefix + (parseInt(match[2], 10) + 1) + trailingSlash;
        return url.href;
      }
    }

    return null;
  }

  function endOfReading(message) {
    toast(message);
    isPlaying = false;
    setPlayPauseIcon();
    finishChapter();
    releaseReader();
  }

  function finishChapter() {
    chapterFinished = true;
    forgetPosition();
    syncWakeLock();
  }

  async function goToNextChapter() {
    if (!settings.autoAdvance) {
      endOfReading('TTSFlow: end of chapter.');
      return;
    }

    const targetUrl = findNextChapterUrl();

    if (!targetUrl) {
      endOfReading('TTSFlow: reached the latest chapter. No "Next" link found.');
      return;
    }

    if (dock) dock.classList.add('is-loading');
    renderProgress();
    toast('TTSFlow: opening the next chapter…');

    // Hand the reader to the page about to load in this tab, and only it.
    // Await the token: navigating first would kill the message in flight.
    const armed = await bg('TTSFLOW_ARM_RESUME');
    if (!armed.ok) {
      if (dock) dock.classList.remove('is-loading');
      toast('TTSFlow: could not continue to the next chapter.');
      isPlaying = false;
      setPlayPauseIcon();
      return;
    }

    handingOffToNextChapter = true;
    finishChapter();
    try {
      sessionStorage.setItem(HANDOFF_KEY, '1');
    } catch (e) {
      /* the next page falls back to asking anyway */
    }
    activeEngine().stop();
    window.location.href = targetUrl;
  }

  /* ---------------------------------------------------------------------
     Keep the screen on (optional)

     Firefox for Android suspends a page once the screen locks, and speech
     stops with it. A screen wake lock is the reliable way to keep listening
     on a phone. Off by default: it costs battery. The browser drops the lock
     whenever the tab is hidden, so it is taken again on return.
     --------------------------------------------------------------------- */

  let wakeLock = null;
  let wakeLockPending = false;

  async function syncWakeLock() {
    const want = !!(settings.keepAwake && isPlaying && dock && document.visibilityState === 'visible');
    if (!want) {
      releaseWakeLock();
      return;
    }
    if (wakeLock || wakeLockPending || !(navigator.wakeLock && navigator.wakeLock.request)) return;
    wakeLockPending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      wakeLock = lock;
      lock.addEventListener('release', () => {
        if (wakeLock === lock) wakeLock = null;
      });
      // Paused or closed while the request was in flight.
      if (!(settings.keepAwake && isPlaying && dock)) releaseWakeLock();
    } catch (e) {
      /* denied, or not supported here */
    } finally {
      wakeLockPending = false;
    }
  }

  function releaseWakeLock() {
    if (!wakeLock) return;
    const lock = wakeLock;
    wakeLock = null;
    lock.release().catch(() => {});
  }

  document.addEventListener('visibilitychange', () => {
    if (dock) syncWakeLock();
  });

  /* ---------------------------------------------------------------------
     Teardown
     --------------------------------------------------------------------- */

  function closeTTSFlow() {
    // Closing used to drop the place unless you had paused first.
    if (dock) savePosition();
    stopVoicePreview();
    isPlaying = false;
    releaseWakeLock();
    if (nativeEngine) nativeEngine.destroy();
    if (piperEngine) piperEngine.destroy();
    if (dismissGesturePrompt) dismissGesturePrompt();
    if (voicePanel) voicePanel.destroy();
    voicePanel = null;
    clearHighlight();

    if (dock) {
      dock.remove();
      dock = null;
      speedPanel = null;
      speedRoot = null;
    }

    document.removeEventListener('click', onOutsideClick, true);
    document.removeEventListener('click', onPageClick);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('wheel', noteUserScroll);
    window.removeEventListener('touchmove', noteUserScroll);
    window.removeEventListener('keydown', noteScrollKey);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);

    closeSession();
    releaseReader();
  }

  // Speech outlives the document, so an abandoned tab would keep talking.
  function onPageHide() {
    isPlaying = false;
    releaseWakeLock();
    if (nativeEngine) nativeEngine.stop();
    if (piperEngine) piperEngine.stop();
    savePosition();
    if (!handingOffToNextChapter) {
      closeSession();
      releaseReader();
    }
  }

  // Back or Forward can restore this page from the back-forward cache with
  // the dock still on it, but pagehide already stopped playback and closed
  // the session. Come back paused and reconnected, not as a dead dock.
  function onPageShow(e) {
    if (!e.persisted || !dock) return;
    handingOffToNextChapter = false;
    isPlaying = false;
    dock.classList.remove('is-loading');
    openSession();
    setPlayPauseIcon();
  }

  /* ---------------------------------------------------------------------
     Messages
     --------------------------------------------------------------------- */

  browser.runtime.onMessage.addListener((request) => {
    if (!request || typeof request.action !== 'string') return false;

    switch (request.action) {
      case 'START_TTSFLOW':
        startTTSFlow({ resumePosition: true });
        return Promise.resolve({ ok: true });

      case 'STOP_TTSFLOW':
      case 'TTSFLOW_RELEASE': // another tab took the reader
        closeTTSFlow();
        return Promise.resolve({ ok: true });

      case 'TTSFLOW_PING':
        return Promise.resolve({ ok: true, running: !!dock, state: readerState() });

      // The popup's play/pause button.
      case 'TTSFLOW_TOGGLE':
        if (!dock) return Promise.resolve({ ok: false });
        togglePlayPause();
        return Promise.resolve({ ok: true });

      case 'TTSFLOW_PIPER_PROGRESS':
        if (voicePanel) voicePanel.handleProgress(request.voiceId, request.loaded, request.total);
        return false;

      case 'TTSFLOW_PIPER_PREVIEW_ENDED':
        if (previewKey && previewKey.startsWith('piper:')) {
          previewKey = null;
          if (voicePanel) voicePanel.setPreviewing(null);
        }
        return false;

      case 'TTSFLOW_PIPER_ENDED':
      case 'TTSFLOW_PIPER_ERROR':
        if (piperEngine) piperEngine.handleBackgroundMessage(request);
        return false;

      default:
        return false;
    }
  });

  /* ---------------------------------------------------------------------
     Chapter handoff — resumes only against a one-shot token issued to this
     tab for this navigation. No token, no autostart.
     --------------------------------------------------------------------- */

  // Asking the background wakes its event page, and this runs on every page
  // load in every tab. Ask only when a handoff is plausible: this tab left a
  // same-site note on its way here, or it arrived from another site, where
  // a note could not be read.
  const HANDOFF_KEY = 'ttsflow_handoff';

  function handoffPossible() {
    try {
      if (sessionStorage.getItem(HANDOFF_KEY)) {
        sessionStorage.removeItem(HANDOFF_KEY);
        return true;
      }
    } catch (e) {
      return true;
    }
    if (!document.referrer) return false;
    try {
      return new URL(document.referrer).origin !== window.location.origin;
    } catch (e) {
      return false;
    }
  }

  async function maybeResume() {
    if (!handoffPossible()) return;
    const { resume } = await bg('TTSFLOW_CONSUME_RESUME');
    if (!resume) return;

    await loadSettings();

    // wtr-lab renders chapter text after load, so poll briefly rather than
    // betting on one fixed delay.
    const deadline = Date.now() + 10000;
    const attempt = () => {
      if (dock) return;
      extractSentences(document);
      if (sentences.length > 0) startTTSFlow();
      else if (Date.now() < deadline) setTimeout(attempt, 500);
    };
    setTimeout(attempt, 300);
  }

  if (document.readyState === 'complete') maybeResume();
  else window.addEventListener('load', maybeResume, { once: true });

  // Test hook: lets the extraction be exercised against saved pages without
  // a browser extension around it. Harmless on real pages.
  if (globalThis.__TTSFLOW_TEST__) {
    globalThis.__TTSFLOW_TEST__.extract = () => {
      extractSentences(document);
      return { sentences: sentences.slice(), ranges: ranges.slice() };
    };
  }
})();
