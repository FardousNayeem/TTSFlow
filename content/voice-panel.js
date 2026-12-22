/* =========================================================================
   Voice picker.

   A <select> cannot host per-row buttons — <option> may only contain text —
   so the picker is a small panel: system voices at the top, then the Piper
   neural voices, each with a download or delete control and a live progress
   bar while it transfers.
   ========================================================================= */

(() => {
  'use strict';

  const NS = (globalThis.TTSFlow = globalThis.TTSFlow || {});
  if (NS.VoicePanel) return;

  const { bg } = NS.engines;

  const mb = (bytes) => (bytes >= 1048576 ? `${Math.round(bytes / 1048576)} MB` : `${Math.round(bytes / 1024)} KB`);

  // Catalogue ids are lowercase ("alan", "libritts_r").
  const voiceLabel = (name) => {
    const text = String(name || '').replace(/_/g, ' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  };

  // "en_GB" / "en-GB" -> "British English".
  let languageNames = null;
  const languageLabel = (code) => {
    const tag = String(code || '').replace('_', '-');
    if (!tag) return '';
    try {
      languageNames = languageNames || new Intl.DisplayNames(['en'], { type: 'language' });
      return languageNames.of(tag) || tag;
    } catch (e) {
      return tag;
    }
  };

  class VoicePanel {
    constructor({ onSelect, onNotice, onOpen, onPreview, compact = false }) {
      this.onSelect = onSelect;
      // Optional. Given, rows get a play button that auditions the voice.
      this.onPreview = onPreview || null;
      this.previewing = null; // 'system:<name>' or 'piper:<id>'
      this.onNotice = onNotice || (() => {});
      this.onOpen = onOpen || (() => {});
      // Compact renders the trigger as an icon, for the reader's side dock.
      this.compact = compact;

      this.systemVoices = [];
      this.piperVoices = [];
      this.piperError = '';
      this.downloading = new Map(); // voiceId -> {loaded, total}
      this.filter = '';
      this.open = false;
      // Collapsible groups. Neural voices come first and start open: they
      // are the reason to open the picker. System voices fold away.
      this.groupOpen = { piper: true, system: false };

      this.selection = { engine: 'native', voiceName: '', voiceId: '', speaker: 0 };
      this.speakerTimer = null;

      this.root = null;
      this.button = null;
      this.panel = null;
    }

    /* ----------------------------------------------------------------
       Mounting
       ---------------------------------------------------------------- */

    mount(container) {
      this.root = document.createElement('div');
      this.root.id = 'ttsflow-voice';

      this.button = document.createElement('button');
      this.button.type = 'button';
      this.button.id = 'ttsflow-voice-button';
      this.button.setAttribute('aria-haspopup', 'dialog');
      this.button.setAttribute('aria-expanded', 'false');
      this.button.addEventListener('click', () => this.toggle());
      this.renderButton();

      this.panel = document.createElement('div');
      this.panel.id = 'ttsflow-voice-panel';
      this.panel.className = 'ttsflow-popover';
      this.panel.setAttribute('role', 'dialog');
      this.panel.setAttribute('aria-label', 'Voice');
      this.panel.hidden = true;

      this.root.append(this.button, this.panel);
      container.appendChild(this.root);

      // Clicking anywhere else closes the panel. This runs in the capture
      // phase, ahead of the trigger's own handler, so it has to ignore
      // clicks inside the picker: closing here and then letting the trigger
      // toggle made a second click on the button reopen the panel at once.
      this.outsideClick = (e) => {
        if (this.open && !this.root.contains(e.target)) this.close();
      };
      document.addEventListener('click', this.outsideClick, true);

      this.onKey = (e) => {
        if (e.key !== 'Escape' || !this.open) return;
        e.preventDefault();
        e.stopPropagation();
        this.close();
        this.button.focus();
      };
      this.root.addEventListener('keydown', this.onKey);

      return this.root;
    }

    destroy() {
      document.removeEventListener('click', this.outsideClick, true);
      if (this.root) this.root.remove();
    }

    toggle() {
      this.open ? this.close() : this.show();
    }

    show() {
      this.open = true;
      this.panel.hidden = false;
      this.button.setAttribute('aria-expanded', 'true');
      this.render();
      this.onOpen(this.panel);
    }

    close() {
      this.open = false;
      if (this.panel) this.panel.hidden = true;
      if (this.button) this.button.setAttribute('aria-expanded', 'false');
    }

    /* ----------------------------------------------------------------
       Data
       ---------------------------------------------------------------- */

    setSystemVoices(voices) {
      this.systemVoices = voices;
      this.renderButton();
    }

    setSelection(selection) {
      this.selection = { ...this.selection, ...selection };
      this.renderButton();
      if (this.open) this.render();
    }

    // Loaded lazily the first time the panel is opened, so a reader that
    // only ever uses system voices never wakes the Piper worker.
    // Refreshed quietly when the picker opens, at most once a minute, so a
    // voice downloaded or added on the settings page shows up here without
    // reloading the chapter.
    async loadPiperVoices() {
      if (this.piperLoading || this.piperRefreshing) return;
      const fresh = this.piperLoadedAt && Date.now() - this.piperLoadedAt < 60000;
      if (this.piperVoices.length && fresh) return;

      // Show the list kept from last time straight away; the request below
      // then refreshes it quietly.
      if (!this.piperVoices.length) {
        try {
          const { piperCatalogue } = await browser.storage.local.get('piperCatalogue');
          if (Array.isArray(piperCatalogue) && piperCatalogue.length && !this.piperVoices.length) {
            this.piperVoices = piperCatalogue;
            if (this.open) this.render();
          }
        } catch (e) {
          /* no cache yet */
        }
      }

      const quiet = this.piperVoices.length > 0;
      if (quiet) {
        this.piperRefreshing = true;
      } else {
        this.piperLoading = true;
        if (this.open) this.render();
      }

      const reply = await bg('TTSFLOW_PIPER_LIST');
      this.piperLoading = false;
      this.piperRefreshing = false;
      if (reply && reply.voices) this.piperLoadedAt = Date.now();
      if (quiet && !(reply && reply.voices)) return;

      if (reply && reply.voices) {
        this.piperVoices = reply.voices;
        this.piperError = '';
      } else {
        this.piperError = `Neural voices are unavailable. ${NS.friendlyError((reply && reply.error) || 'Piper runtime unavailable')}`;
      }
      // A quiet refresh repaints only the list, so it never steals the
      // search box from someone typing in it.
      if (this.open) (quiet ? this.renderList() : this.render());
    }

    handleProgress(voiceId, loaded, total) {
      // Only downloads started here. One started on the settings page would
      // otherwise leave a progress bar on this row that never goes away.
      if (!this.downloading.has(voiceId)) return;
      this.downloading.set(voiceId, { loaded, total });
      if (this.open) this.renderRow(voiceId);
    }

    /* ----------------------------------------------------------------
       Actions
       ---------------------------------------------------------------- */

    async download(voiceId) {
      // A second tap on a row that is already downloading started a
      // second transfer of the same model.
      if (this.downloading.has(voiceId)) return;
      this.downloading.set(voiceId, { loaded: 0, total: 0 });
      this.renderRow(voiceId);

      const reply = await bg('TTSFLOW_PIPER_DOWNLOAD', { voiceId });
      this.downloading.delete(voiceId);

      if (reply && reply.ok !== false && !reply.error) {
        const voice = this.piperVoices.find((v) => v.id === voiceId);
        if (voice) voice.installed = true;
        this.onNotice(`Downloaded ${voice ? voiceLabel(voice.name) : voiceId}.`);
      } else {
        this.onNotice(`Download failed. ${NS.friendlyError(reply && reply.error)}`);
      }
      if (this.open) this.render();
      this.renderButton();
    }

    async remove(voiceId) {
      const voice = this.piperVoices.find((v) => v.id === voiceId);
      const label = voice ? voiceLabel(voice.name) : voiceId;
      if (!window.confirm(`Delete the "${label}" voice? It can be downloaded again later.`)) {
        return;
      }

      const reply = await bg('TTSFLOW_PIPER_REMOVE', { voiceId });
      if (reply && !reply.error) {
        if (voice) voice.installed = false;
        // A custom voice has no catalogue entry to return to.
        if (voice && voice.custom) this.piperVoices = this.piperVoices.filter((v) => v.id !== voiceId);
        // Fall back to a system voice if the active one was just deleted.
        if (this.selection.engine === 'piper' && this.selection.voiceId === voiceId) {
          this.fallBackToSystem();
        }
        this.onNotice(`Deleted ${label}.`);
      } else {
        this.onNotice(`Could not delete the voice. ${NS.friendlyError(reply && reply.error)}`);
      }
      if (this.open) this.render();
    }

    // No system voice to fall back to is the normal state on a Linux box
    // with no speech-dispatcher voices. Clear the selection then, rather
    // than leaving it aimed at a deleted model.
    fallBackToSystem() {
      if (this.systemVoices.length) {
        this.pickSystem(this.systemVoices[0]);
        return;
      }
      this.setSelection({ engine: 'native', voiceId: '', voiceName: '', speaker: 0 });
      this.onSelect(this.selection);
    }

    pickSystem(voice) {
      if (!voice) return;
      this.setSelection({ engine: 'native', voiceName: voice.name, voiceId: '', speaker: 0 });
      this.onSelect(this.selection);
      this.close();
    }

    async pickPiper(voice) {
      if (this.downloading.has(voice.id)) return;
      if (!voice.installed) {
        await this.download(voice.id);
        const fresh = this.piperVoices.find((v) => v.id === voice.id);
        if (!fresh || !fresh.installed) return;
      }
      // Picking the voice already in use keeps its speaker.
      const same = this.selection.engine === 'piper' && this.selection.voiceId === voice.id;
      const speaker = same ? this.selection.speaker || 0 : 0;
      this.setSelection({ engine: 'piper', voiceId: voice.id, voiceName: voice.name, speaker });
      this.onSelect(this.selection);
      // A multi-speaker voice stays open so a speaker can be picked next.
      if ((voice.speakers || 1) > 1) {
        this.renderList();
        return;
      }
      this.close();
    }

    // Steps through the speakers of the selected multi-speaker voice. The
    // reader re-speaks on every selection, so rapid clicks are settled first.
    setSpeaker(voice, speaker) {
      const count = voice.speakers || 1;
      const next = ((speaker % count) + count) % count;
      this.selection = { ...this.selection, speaker: next };
      this.renderButton();
      const out = this.list && this.list.querySelector('.ttsflow-speaker output');
      if (out) out.textContent = `${next + 1} of ${count}`;
      clearTimeout(this.speakerTimer);
      this.speakerTimer = setTimeout(() => this.onSelect(this.selection), 350);
    }

    /* ----------------------------------------------------------------
       Rendering
       ---------------------------------------------------------------- */

    // A progress ring around the voice icon, drawn in SVG for clean edges.
    // pathLength=100 makes the dash offset a plain percentage.
    renderRing(pct) {
      if (!this.ring || !this.ring.isConnected) {
        const ns = 'http://www.w3.org/2000/svg';
        this.ring = document.createElementNS(ns, 'svg');
        this.ring.setAttribute('class', 'ttsflow-dl-ring');
        this.ring.setAttribute('viewBox', '0 0 30 30');
        this.ring.setAttribute('aria-hidden', 'true');
        for (const part of ['track', 'fill']) {
          const circle = document.createElementNS(ns, 'circle');
          circle.setAttribute('class', part);
          circle.setAttribute('cx', '15');
          circle.setAttribute('cy', '15');
          circle.setAttribute('r', '14');
          circle.setAttribute('pathLength', '100');
          if (part === 'fill') circle.setAttribute('stroke-dasharray', '100');
          this.ring.appendChild(circle);
        }
        this.button.appendChild(this.ring);
      }
      // A sliver stays visible at 0%, so the ring reads as progress.
      this.ring.lastChild.setAttribute('stroke-dashoffset', String(100 - Math.max(2, pct)));
    }

    // The first neural voice downloading after install: a ring on the
    // voice button fills as it comes in.
    setFirstVoice(info) {
      this.firstVoice = info && info.state === 'downloading' ? info : null;
      this.renderButton();
    }

    renderButton() {
      if (!this.button) return;
      const { engine, voiceName, speaker } = this.selection;
      let label = (engine === 'piper' ? voiceLabel(voiceName) : voiceName) || 'Select voice';
      if (engine === 'piper' && speaker > 0) label = `${label} #${speaker + 1}`;
      const full = engine === 'piper' ? `${label} (neural)` : label;
      let title = `Voice: ${full}`;
      const download = this.firstVoice;
      if (download) {
        const pct = download.total ? Math.min(99, Math.round((download.loaded / download.total) * 100)) : 0;
        title += ` · Downloading ${download.name || 'neural voice'}… ${pct}%`;
        this.renderRing(pct);
      } else if (this.ring) {
        this.ring.remove();
        this.ring = null;
      }
      this.button.classList.toggle('is-downloading', !!download);
      this.button.title = title;
      this.button.setAttribute('aria-label', title);
      if (this.compact) {
        // The download ring is an <svg> too, so look for the icon itself.
        if (!this.button.querySelector('svg:not(.ttsflow-dl-ring)')) {
          this.button.prepend(NS.icon('voice', { size: 20 }));
        }
        this.button.classList.toggle('is-neural', engine === 'piper');
        return;
      }
      this.button.textContent = engine === 'piper' ? `${label} · neural` : label;
    }

    installedSummary() {
      const installed = this.piperVoices.filter((v) => v.installed);
      const bytes = installed.reduce((sum, v) => sum + v.bytes, 0);
      return { count: installed.length, bytes };
    }

    render() {
      if (!this.panel) return;
      this.panel.textContent = '';
      this.loadPiperVoices();

      /* --- search --- */
      const search = document.createElement('input');
      search.type = 'search';
      search.id = 'ttsflow-voice-search';
      search.placeholder = 'Search voices…';
      search.value = this.filter;
      search.addEventListener('input', (e) => {
        this.filter = e.target.value.toLowerCase();
        this.renderList();
      });
      this.panel.appendChild(search);

      this.list = document.createElement('div');
      this.list.id = 'ttsflow-voice-list';
      this.panel.appendChild(this.list);

      /* --- storage footer --- */
      const { count, bytes } = this.installedSummary();
      const footer = document.createElement('div');
      footer.id = 'ttsflow-voice-footer';

      const summary = document.createElement('span');
      summary.textContent = count
        ? `${count} voice${count === 1 ? '' : 's'} downloaded, ${mb(bytes)}`
        : 'No neural voices downloaded';
      footer.appendChild(summary);

      if (count) {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'ttsflow-link-btn';
        clear.textContent = 'Delete all';
        clear.addEventListener('click', async () => {
          if (!window.confirm(`Delete all ${count} downloaded voices (${mb(bytes)})?`)) return;
          await bg('TTSFLOW_PIPER_FLUSH');
          this.piperVoices.forEach((v) => (v.installed = false));
          this.piperVoices = this.piperVoices.filter((v) => !v.custom);
          if (this.selection.engine === 'piper') this.fallBackToSystem();
          this.onNotice('Deleted all downloaded voices.');
          this.render();
        });
        footer.appendChild(clear);
      }

      this.panel.appendChild(footer);
      this.renderList();
      // On a phone, focusing the search pops the keyboard up over the very
      // list you opened the picker to see.
      if (!window.matchMedia('(pointer: coarse)').matches) search.focus();
    }

    renderList() {
      if (!this.list) return;
      this.list.textContent = '';
      const term = this.filter;
      // A search shows its matches wherever they are, folded or not.
      const isOpen = (group) => !!term || this.groupOpen[group];

      /* --- neural (first) --- */
      const piper = this.visiblePiperVoices(term);
      this.list.appendChild(
        this.groupHeader('piper', 'Neural voices', 'offline, natural', isOpen('piper'),
          this.piperLoading || this.piperError ? '' : String(piper.length))
      );

      if (isOpen('piper')) {
        if (this.piperLoading) {
          // Placeholder rows the size of real ones, so the list does not
          // jump when the voices arrive.
          for (let i = 0; i < 5; i++) this.list.appendChild(this.skeletonRow());
        } else if (this.piperError) {
          this.list.appendChild(this.note(this.piperError));
        } else if (!piper.length) {
          this.list.appendChild(this.note('No neural voices match. Try a language, e.g. "de".'));
        } else {
          for (const voice of piper) {
            this.list.appendChild(this.piperRow(voice));
            const selected = this.selection.engine === 'piper' && this.selection.voiceId === voice.id;
            if (selected && voice.installed && (voice.speakers || 1) > 1) {
              this.list.appendChild(this.speakerStepper(voice));
            }
          }
        }
      }

      /* --- system --- */
      const system = this.systemVoices.filter(
        (v) => !term || `${v.name} ${v.lang}`.toLowerCase().includes(term)
      );
      if (!system.length && term) return;

      this.list.appendChild(
        this.groupHeader('system', 'System voices', 'built in', isOpen('system'), String(system.length))
      );
      if (!isOpen('system')) return;

      if (!system.length) {
        this.list.appendChild(this.note('Your system offers no voices to Firefox.'));
        return;
      }
      for (const voice of system) {
        const row = this.rowShell(
          voice.name,
          languageLabel(voice.lang),
          this.selection.engine === 'native' && this.selection.voiceName === voice.name
        );
        row.body.addEventListener('click', () => this.pickSystem(voice));
        if (this.onPreview) {
          const wrap = document.createElement('div');
          wrap.className = 'ttsflow-voice-action';
          wrap.appendChild(this.previewButton(`system:${voice.name}`, voice.name,
            { engine: 'native', voiceName: voice.name }));
          row.el.appendChild(wrap);
        }
        this.list.appendChild(row.el);
      }
    }

    // Installed first, then the reader's languages, then alphabetical. With
    // no search, only installed voices and the reader's languages show: the
    // full catalogue is well over a hundred voices. Languages come from the
    // page and the browser, not English alone.
    visiblePiperVoices(term) {
      const langs = NS.preferredLanguages(document.documentElement.lang);
      const rank = (v) => {
        const i = langs.indexOf(NS.primaryLanguage(v.languageCode));
        return i < 0 ? langs.length : i;
      };
      const voices = this.piperVoices.filter((v) => {
        if (!term) return v.installed || rank(v) < langs.length;
        return `${v.name} ${v.languageCode} ${v.languageName} ${v.quality}`
          .toLowerCase()
          .includes(term);
      });
      return voices.sort(
        (a, b) =>
          Number(b.installed) - Number(a.installed) ||
          rank(a) - rank(b) ||
          a.name.localeCompare(b.name)
      );
    }

    groupHeader(group, title, hint, open, count) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'ttsflow-voice-group';
      el.setAttribute('aria-expanded', String(open));
      el.appendChild(NS.icon('chevron', { size: 14, className: 'ttsflow-voice-chevron' }));
      const strong = document.createElement('span');
      strong.textContent = title;
      el.appendChild(strong);
      if (count) {
        const badge = document.createElement('em');
        badge.className = 'ttsflow-voice-count';
        badge.textContent = count;
        el.appendChild(badge);
      }
      el.addEventListener('click', () => {
        this.groupOpen[group] = !this.groupOpen[group];
        this.renderList();
        const again = this.list.querySelector(`.ttsflow-voice-group[data-group="${group}"]`);
        if (again) again.focus();
      });
      el.dataset.group = group;
      return el;
    }

    skeletonRow() {
      const el = document.createElement('div');
      el.className = 'ttsflow-voice-row ttsflow-skeleton';
      el.setAttribute('aria-hidden', 'true');
      const body = document.createElement('div');
      body.className = 'ttsflow-voice-body';
      for (const width of ['55%', '35%']) {
        const bar = document.createElement('span');
        bar.className = 'ttsflow-skeleton-bar';
        bar.style.width = width;
        body.appendChild(bar);
      }
      el.appendChild(body);
      return el;
    }

    note(text) {
      const el = document.createElement('div');
      el.className = 'ttsflow-voice-note';
      el.textContent = text;
      return el;
    }

    rowShell(name, meta, selected, tag = '') {
      const el = document.createElement('div');
      el.className = 'ttsflow-voice-row' + (selected ? ' selected' : '');

      const body = document.createElement('button');
      body.type = 'button';
      body.className = 'ttsflow-voice-body';

      const nameEl = document.createElement('span');
      nameEl.className = 'ttsflow-voice-name';
      if (selected) nameEl.appendChild(NS.icon('check', { size: 15, className: 'ttsflow-voice-check' }));
      nameEl.append(name);
      if (tag) {
        const tagEl = document.createElement('span');
        tagEl.className = 'ttsflow-voice-tag';
        tagEl.textContent = tag;
        nameEl.appendChild(tagEl);
      }

      const metaEl = document.createElement('span');
      metaEl.className = 'ttsflow-voice-meta';
      metaEl.textContent = meta;

      body.append(nameEl, metaEl);
      el.appendChild(body);
      return { el, body };
    }

    piperRow(voice) {
      const selected = this.selection.engine === 'piper' && this.selection.voiceId === voice.id;
      const meta = [
        languageLabel(voice.languageCode) || voice.languageName,
        mb(voice.bytes),
        (voice.speakers || 1) > 1 ? `${voice.speakers} speakers` : ''
      ].filter(Boolean).join(', ');
      // Quality as a tag beside the name, so "Alan" low and medium differ
      // at a glance.
      const quality = voice.custom ? 'Custom' : voiceLabel(voice.quality);
      const { el, body } = this.rowShell(voiceLabel(voice.name), meta, selected, quality);
      el.dataset.voiceId = voice.id;

      body.addEventListener('click', () => this.pickPiper(voice));
      el.appendChild(this.piperAction(voice));
      return el;
    }

    speakerStepper(voice) {
      const wrap = document.createElement('div');
      wrap.className = 'ttsflow-speaker';
      const count = voice.speakers;

      const label = document.createElement('span');
      label.textContent = 'Speaker';
      const out = document.createElement('output');
      out.textContent = `${(this.selection.speaker || 0) + 1} of ${count}`;

      const step = (icon, text, delta) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.title = text;
        button.setAttribute('aria-label', text);
        button.appendChild(NS.icon(icon, { size: 14 }));
        button.addEventListener('click', () => this.setSpeaker(voice, (this.selection.speaker || 0) + delta));
        return button;
      };

      const random = document.createElement('button');
      random.type = 'button';
      random.className = 'ttsflow-link-btn';
      random.textContent = 'Random';
      random.style.width = 'auto';
      random.style.padding = '0 8px';
      random.addEventListener('click', () => this.setSpeaker(voice, Math.floor(Math.random() * count)));

      wrap.append(label, step('minus', 'Previous speaker', -1), out, step('plus', 'Next speaker', 1), random);
      return wrap;
    }

    // The download / progress / delete control at the end of a Piper row.
    piperAction(voice) {
      const wrap = document.createElement('div');
      wrap.className = 'ttsflow-voice-action';

      const progress = this.downloading.get(voice.id);

      if (progress) {
        const bar = document.createElement('div');
        bar.className = 'ttsflow-voice-progress';
        const fill = document.createElement('div');
        const pct = progress.total ? Math.round((progress.loaded / progress.total) * 100) : 0;
        fill.style.width = `${pct}%`;
        bar.appendChild(fill);

        const label = document.createElement('span');
        label.className = 'ttsflow-voice-pct';
        label.textContent = progress.total ? `${pct}%` : '…';

        wrap.append(bar, label);
        return wrap;
      }

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ttsflow-voice-icon';

      if (voice.installed && this.onPreview) {
        const speaker = this.selection.engine === 'piper' && this.selection.voiceId === voice.id
          ? this.selection.speaker || 0
          : 0;
        wrap.appendChild(this.previewButton(`piper:${voice.id}`, voice.name,
          { engine: 'piper', voiceId: voice.id, speaker }));
      }

      if (voice.installed) {
        button.classList.add('danger');
        button.title = `Delete ${voiceLabel(voice.name)} (${mb(voice.bytes)})`;
        button.setAttribute('aria-label', `Delete ${voiceLabel(voice.name)}`);
        button.appendChild(NS.icon('trash', { size: 17 }));
        button.addEventListener('click', (e) => {
          e.stopPropagation();
          this.remove(voice.id);
        });
      } else {
        button.title = `Download ${voiceLabel(voice.name)} (${mb(voice.bytes)})`;
        button.setAttribute('aria-label', `Download ${voiceLabel(voice.name)}`);
        button.appendChild(NS.icon('download', { size: 17 }));
        button.addEventListener('click', (e) => {
          e.stopPropagation();
          this.download(voice.id);
        });
      }

      wrap.appendChild(button);
      return wrap;
    }

    previewButton(key, name, target) {
      const playing = this.previewing === key;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ttsflow-voice-icon';
      button.title = playing ? 'Stop preview' : `Preview ${name}`;
      button.setAttribute('aria-label', button.title);
      button.appendChild(NS.icon(playing ? 'stop' : 'play', { size: 15 }));
      button.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onPreview(playing ? null : { key, ...target });
      });
      return button;
    }

    // The reader reports which preview is playing, or null once it ends.
    setPreviewing(key) {
      if (this.previewing === key) return;
      this.previewing = key;
      if (this.open) this.renderList();
    }

    // Repaint one row in place so a download progress tick does not rebuild
    // the list under the user's cursor.
    renderRow(voiceId) {
      if (!this.list) return;
      const row = this.list.querySelector(`[data-voice-id="${CSS.escape(voiceId)}"]`);
      if (!row) return;
      const voice = this.piperVoices.find((v) => v.id === voiceId);
      if (!voice) return;
      const action = row.querySelector('.ttsflow-voice-action');
      if (action) action.replaceWith(this.piperAction(voice));
    }
  }

  NS.VoicePanel = VoicePanel;
})();
