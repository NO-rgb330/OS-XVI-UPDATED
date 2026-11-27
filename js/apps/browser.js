/* ============================================================
   OS-XVI BROWSER
   ------------------------------------------------------------
   A tabbed browser window around a sandboxed iframe. All network
   work happens in js/workers/proxy.worker.js; this file owns the
   chrome, per-tab history, the address bar, settings and the
   postMessage bridge between the worker and each proxied page.
   ============================================================ */

import { iconHTML } from '../core/icons.js';
import { esc, formatBytes } from '../core/util.js';
import { toast } from '../core/dialogs.js';

const CFG_KEY = 'os16.browser.v1';
const START = 'os16://start';
const SANDBOX = 'allow-scripts allow-forms allow-same-origin allow-popups allow-modals allow-downloads';
const SEARCH_DEFAULT = 'https://duckduckgo.com/?q=';

const DEFAULTS = {
  relay: 'http://127.0.0.1:8787/',
  transport: 'auto',
  blockWebRTC: true,
  proxyMedia: false,
  search: SEARCH_DEFAULT
};

function loadCfg() {
  try {
    const raw = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
    return {
      relay: typeof raw.relay === 'string' ? raw.relay : DEFAULTS.relay,
      transport: ['auto', 'wisp', 'bare', 'direct'].includes(raw.transport) ? raw.transport : DEFAULTS.transport,
      blockWebRTC: raw.blockWebRTC !== false,
      proxyMedia: raw.proxyMedia === true,
      search: typeof raw.search === 'string' && raw.search ? raw.search : DEFAULTS.search
    };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveCfg(cfg) {
  try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch { /* storage full */ }
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return url; }
}

function schemeOf(url) {
  try { return new URL(url).protocol.replace(':', ''); } catch { return ''; }
}

function looksLikeUrl(input) {
  const value = String(input || '').trim();
  if (!value) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
  if (/^(about|data|blob|os16):/i.test(value)) return true;
  if (/^localhost(?::\d+)?(?:[/?#]|$)/i.test(value)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]|$)/.test(value)) return true;
  if (/^\[[0-9a-f:]+\](?::\d+)?(?:[/?#]|$)/i.test(value)) return true;
  if (!/\s/.test(value) && /^[^\s/]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(value)) return true;
  return false;
}

function normalizeInput(input, searchBase) {
  const value = String(input || '').trim();
  if (!value) return START;
  if (value === START) return START;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^(about|data|blob):/i.test(value)) return value;
  if (/^localhost(?::\d+)?(?:[/?#]|$)/i.test(value)) return 'http://' + value;
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]|$)/.test(value)) return 'http://' + value;
  if (looksLikeUrl(value)) return 'https://' + value;
  return (searchBase || SEARCH_DEFAULT) + encodeURIComponent(value);
}

function shortTitle(title, url) {
  const value = String(title || '').trim();
  if (value) return value;
  if (!url || url === START) return 'New Tab';
  return hostOf(url);
}

function baseName(url) {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return name || 'download';
  } catch { return 'download'; }
}

function downloadName(disposition, url) {
  const match = /filename\*?=(?:UTF-8'')?["']?([^"';]+)/i.exec(disposition || '');
  if (match) {
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
  }
  return baseName(url);
}

export const browserApp = {
  id: 'browser',
  name: 'Browser',
  icon: 'web',
  defaultSize: [1120, 760],

  launch(body, args, ctx) {
    let cfg = loadCfg();
    let seq = 0;
    let reqSeq = 0;
    let activeId = null;
    let panelOpen = false;
    let workerReady = false;
    let lastAck = null;

    const tabs = new Map();
    const pendingReqs = new Map();
    const pendingDownloads = new Map();
    const pendingIcons = new Map();
    const queue = [];

    body.innerHTML = `
      <div class="browser-app">
        <div class="browser-tabstrip">
          <div class="browser-tablist" id="b-tablist" role="tablist" aria-label="Tabs"></div>
          <button type="button" class="browser-newtab" id="b-new" title="New tab (Ctrl+T)" aria-label="New tab">${iconHTML('plus', 14)}</button>
        </div>
        <div class="browser-toolbar app-toolbar">
          <button type="button" class="toolbar-btn browser-navbtn" id="b-back" title="Back (Alt+Left)" aria-label="Back" disabled>${iconHTML('chevron-left', 16)}</button>
          <button type="button" class="toolbar-btn browser-navbtn" id="b-fwd" title="Forward (Alt+Right)" aria-label="Forward" disabled>${iconHTML('chevron-right', 16)}</button>
          <button type="button" class="toolbar-btn browser-navbtn" id="b-reload" title="Reload (Ctrl+R)" aria-label="Reload">${iconHTML('refresh', 16)}</button>
          <button type="button" class="toolbar-btn browser-navbtn" id="b-home" title="Home" aria-label="Home">${iconHTML('home', 16)}</button>
          <form class="browser-omnibox" id="b-form" autocomplete="off">
            <span class="browser-scheme" id="b-scheme" title="Address">${iconHTML('web', 14)}</span>
            <input id="b-url" type="text" spellcheck="false" autocomplete="off" autocapitalize="off"
                   aria-label="Address and search" placeholder="Search the web or enter an address">
          </form>
          <button type="button" class="toolbar-btn browser-navbtn" id="b-menu" title="Browser settings" aria-label="Browser settings">${iconHTML('settings', 16)}</button>
        </div>
        <div class="browser-progress" id="b-progress" aria-hidden="true"><div class="browser-progress-bar" id="b-bar"></div></div>
        <div class="browser-view" id="b-view">
          <div class="browser-start" id="b-start">
            <div class="browser-start-card">
              <div class="browser-start-mark">${iconHTML('web', 42)}</div>
              <h1>OS-XVI Browser</h1>
              <form class="browser-start-search" id="b-start-form" autocomplete="off">
                <input id="b-start-input" type="text" spellcheck="false" autocomplete="off"
                       placeholder="Search the web or enter an address" aria-label="Search or address">
                <button type="submit" class="app-btn primary">${iconHTML('search', 14)} Go</button>
              </form>
              <div class="browser-start-links">
                <button type="button" class="app-btn" data-url="http://127.0.0.1:8787/demo/">Test relay demo</button>
                <button type="button" class="app-btn" data-url="http://127.0.0.1:8787/health">Relay health</button>
                <button type="button" class="app-btn" data-url="https://example.com/">example.com</button>
                <button type="button" class="app-btn" data-url="https://en.wikipedia.org/">Wikipedia</button>
              </div>
              <p class="browser-start-note" id="b-start-note">Starting the proxy worker…</p>
            </div>
          </div>
          <div class="browser-error" id="b-error" hidden>
            <div class="browser-error-card">
              <div class="browser-error-icon" id="b-error-icon">${iconHTML('warning', 32)}</div>
              <h2 id="b-error-title">This page didn’t load</h2>
              <p id="b-error-msg"></p>
              <pre id="b-error-detail" hidden></pre>
              <div class="browser-error-actions">
                <button type="button" class="app-btn primary" id="b-error-retry">Retry</button>
                <button type="button" class="app-btn" id="b-error-settings">Relay settings</button>
              </div>
            </div>
          </div>
        </div>
        <aside class="browser-panel" id="b-panel" hidden aria-label="Browser settings">
          <div class="browser-panel-head">
            <h2>Browser settings</h2>
            <button type="button" class="browser-panel-close" id="b-panel-close" aria-label="Close settings">${iconHTML('close', 14)}</button>
          </div>
          <div class="browser-panel-body">
            <label class="browser-field">
              <span>Relay URL</span>
              <input id="b-relay" type="text" spellcheck="false" placeholder="https://relay.example/">
            </label>
            <p class="browser-hint" id="b-endpoints">WISP and Bare endpoints are derived from the relay URL.</p>
            <label class="browser-field">
              <span>Transport</span>
              <select id="b-transport">
                <option value="auto">Automatic — WISP for HTTP, Bare for HTTPS</option>
                <option value="wisp">WISP only</option>
                <option value="bare">Bare only</option>
                <option value="direct">Direct (same origin only)</option>
              </select>
            </label>
            <label class="browser-check"><input type="checkbox" id="b-webrtc"> Block WebRTC and media capture</label>
            <label class="browser-check"><input type="checkbox" id="b-media"> Proxy media through the relay</label>
            <label class="browser-field">
              <span>Search engine</span>
              <input id="b-search" type="text" spellcheck="false" placeholder="${esc(SEARCH_DEFAULT)}">
            </label>
            <div class="browser-panel-actions">
              <button type="button" class="app-btn primary" id="b-save">Save</button>
              <button type="button" class="app-btn" id="b-clear">Clear cache</button>
            </div>
            <p class="browser-cache" id="b-cache">Cache: —</p>
            <p class="browser-hint">
              WISP carries plain HTTP over raw TCP streams. HTTPS needs the Bare v3 endpoint, where the relay
              terminates TLS. Both are served by the same relay URL in the default layout.
            </p>
          </div>
        </aside>
        <div class="app-statusbar">
          <span class="sb-cell grow" id="b-status">Ready</span>
          <span class="sb-cell" id="b-meta"></span>
        </div>
      </div>`;

    const $ = (id) => body.querySelector('#' + id);
    const tablist = $('b-tablist');
    const view = $('b-view');
    const startEl = $('b-start');
    const errorEl = $('b-error');
    const urlInput = $('b-url');
    const schemeEl = $('b-scheme');
    const backBtn = $('b-back');
    const fwdBtn = $('b-fwd');
    const reloadBtn = $('b-reload');
    const progressEl = $('b-progress');
    const barEl = $('b-bar');
    const statusEl = $('b-status');
    const metaEl = $('b-meta');
    const panelEl = $('b-panel');

    /* ---------------- worker ---------------- */

    let worker;
    try {
      worker = new Worker(new URL('../workers/proxy.worker.js', import.meta.url));
    } catch (err) {
      startEl.querySelector('.browser-start-note').textContent =
        'The proxy worker could not start: ' + (err.message || err);
      return undefined;
    }

    function send(msg, transfer) {
      if (!workerReady && !['init', 'config', 'stats', 'cache-clear', 'ping', 'release'].includes(msg.t)) {
        queue.push([msg, transfer]);
        return;
      }
      try { worker.postMessage(msg, transfer || []); }
      catch (err) { console.error('[browser] worker post', err); }
    }

    function flushQueue() {
      const pending = queue.splice(0);
      for (const [msg, transfer] of pending) {
        try { worker.postMessage(msg, transfer || []); }
        catch (err) { console.error('[browser] worker flush', err); }
      }
    }

    worker.onerror = (event) => {
      setStatus('Proxy worker error: ' + (event.message || 'unknown'));
      console.error('[browser] worker error', event);
    };

    worker.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      handleWorkerMessage(msg);
    };

    /* ---------------- tab model ---------------- */

    function createTab(url) {
      const tab = {
        id: 'tab' + (++seq),
        title: 'New Tab',
        url: START,
        secure: false,
        favicon: '',
        loading: false,
        error: null,
        entries: [],
        index: -1,
        frame: null,
        currentDocId: null,
        currentBlobUrl: '',
        token: null,
        progress: 0,
        transport: '',
        status: 0,
        assets: 0,
        elapsed: 0,
        loadAt: 0,
        restoring: false,
        startedAt: 0
      };
      tabs.set(tab.id, tab);
      return tab;
    }

    function activeTab() {
      return activeId ? tabs.get(activeId) : null;
    }

    function ensureFrame(tab) {
      if (tab.frame) return tab.frame;
      const frame = document.createElement('iframe');
      frame.className = 'browser-frame';
      frame.setAttribute('sandbox', SANDBOX);
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.setAttribute('title', 'Web content');
      frame.hidden = true;
      frame.addEventListener('load', () => onFrameLoad(tab));
      view.insertBefore(frame, view.firstChild);
      tab.frame = frame;
      return frame;
    }

    function onFrameLoad(tab) {
      if (!tab.currentBlobUrl) return;
      if (tab.restoring) { tab.restoring = false; return; }
      if (Date.now() - tab.loadAt < 1200) return;
      let href = '';
      try { href = tab.frame.contentWindow.location.href; } catch { href = ''; }
      const expected = tab.currentBlobUrl.split('#')[0];
      if (href && href.split('#')[0] === expected) return;
      tab.restoring = true;
      try { tab.frame.src = tab.currentBlobUrl; } catch { /* ignore */ }
      setStatus('Blocked a page from leaving the proxied view.');
    }

    function showStart(tab) {
      tab.url = START;
      tab.title = 'New Tab';
      tab.secure = false;
      tab.error = null;
      tab.loading = false;
      if (tab.frame) tab.frame.hidden = true;
      startEl.hidden = false;
      errorEl.hidden = true;
      progressEl.classList.remove('active', 'error');
      barEl.style.width = '0';
      updateChrome();
    }

    function hideOverlays() {
      startEl.hidden = true;
      errorEl.hidden = true;
    }

    function showError(tab, info) {
      hideOverlays();
      if (tab.frame) tab.frame.hidden = true;
      errorEl.hidden = false;
      $('b-error-msg').textContent = info.message || 'The page could not be loaded.';
      const detail = $('b-error-detail');
      const text = info.detail && info.detail !== info.message ? info.detail : '';
      detail.textContent = text;
      detail.hidden = !text;
      const titles = {
        relay: 'The relay is unreachable',
        tls: 'HTTPS needs the HTTP relay',
        timeout: 'The site took too long',
        redirect: 'Too many redirects',
        refused: 'Connection refused',
        encoding: 'Unsupported encoding',
        size: 'The response was too large',
        network: 'This page didn’t load'
      };
      $('b-error-title').textContent = titles[info.code] || 'This page didn’t load';
      progressEl.classList.remove('active');
      progressEl.classList.add('error');
      barEl.style.width = '100%';
    }

    function updateChrome() {
      const tab = activeTab();
      if (!tab) return;
      backBtn.disabled = !(tab.index > 0);
      fwdBtn.disabled = !(tab.index >= 0 && tab.index < tab.entries.length - 1);
      reloadBtn.innerHTML = tab.loading ? iconHTML('close', 16) : iconHTML('refresh', 16);
      reloadBtn.title = tab.loading ? 'Stop loading' : 'Reload (Ctrl+R)';
      reloadBtn.setAttribute('aria-label', tab.loading ? 'Stop' : 'Reload');

      if (document.activeElement !== urlInput) {
        urlInput.value = tab.url === START ? '' : tab.url;
      }
      schemeEl.innerHTML = tab.url === START
        ? iconHTML('web', 14)
        : tab.secure
          ? iconHTML('lock', 14)
          : iconHTML('web', 14);
      schemeEl.title = tab.url === START ? 'New tab' : tab.secure ? 'Secure connection (HTTPS)' : 'Not secure (HTTP)';

      const parts = [];
      if (tab.url !== START) {
        parts.push(hostOf(tab.url));
        if (tab.status) parts.push('HTTP ' + tab.status);
        if (tab.transport) parts.push(tab.transport.toUpperCase());
        if (tab.assets) parts.push(tab.assets + ' assets');
      }
      metaEl.textContent = parts.join(' · ');
      ctx.setTitle(tab.url === START ? 'Browser' : shortTitle(tab.title, tab.url));
    }

    function setStatus(text) {
      statusEl.textContent = text;
    }

    function renderTabs() {
      const html = [];
      for (const tab of tabs.values()) {
        const active = tab.id === activeId;
        const title = esc(shortTitle(tab.title, tab.url));
        const icon = /^(blob:|data:)/.test(tab.favicon)
          ? `<img class="browser-tab-favicon" src="${esc(tab.favicon)}" alt="">`
          : `<span class="browser-tab-favicon browser-tab-favicon-default">${iconHTML('web', 13)}</span>`;
        html.push(
          `<div class="browser-tab${active ? ' active' : ''}" role="tab" aria-selected="${active}" data-tab="${tab.id}" title="${title}">` +
          icon +
          `<span class="browser-tab-title">${title}</span>` +
          `<button type="button" class="browser-tab-close" data-close="${tab.id}" aria-label="Close tab" title="Close tab">${iconHTML('close', 11)}</button>` +
          `</div>`
        );
      }
      tablist.innerHTML = html.join('');
      const current = tablist.querySelector('.browser-tab.active');
      if (current && current.scrollIntoView) {
        try { current.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* ignore */ }
      }
    }

    function activateTab(id, { focus = false } = {}) {
      const tab = tabs.get(id);
      if (!tab) return;
      activeId = id;
      for (const other of tabs.values()) {
        if (other.frame) other.frame.hidden = other.id !== id || !other.currentBlobUrl || !!other.error;
      }
      if (tab.url === START) {
        startEl.hidden = false;
        errorEl.hidden = true;
      } else if (tab.error) {
        startEl.hidden = true;
        showError(tab, tab.error);
      } else {
        hideOverlays();
      }
      renderTabs();
      updateChrome();
      if (focus) setTimeout(() => urlInput.focus(), 0);
    }

    function closeTab(id) {
      const tab = tabs.get(id);
      if (!tab) return;
      send({ t: 'release', tabId: tab.id });
      try { tab.frame?.remove(); } catch { /* ignore */ }
      tabs.delete(id);
      if (activeId === id) {
        const remaining = [...tabs.values()];
        const next = remaining[remaining.length - 1];
        if (next) activateTab(next.id);
        else {
          const fresh = createTab();
          activateTab(fresh.id);
          showStart(fresh);
          renderTabs();
        }
      } else {
        renderTabs();
        updateChrome();
      }
    }

    function newTab(url) {
      const tab = createTab();
      renderTabs();
      activateTab(tab.id);
      if (url) loadUrl(tab, url, { push: true });
      else {
        showStart(tab);
        renderTabs();
        setTimeout(() => $('b-start-input').focus(), 0);
      }
      return tab;
    }

    /* ---------------- navigation ---------------- */

    function pushEntry(tab, url, replace) {
      if (url === START) return;
      if (replace && tab.index >= 0) {
        tab.entries[tab.index] = { url, title: tab.title || '' };
        return;
      }
      tab.entries = tab.entries.slice(0, tab.index + 1);
      tab.entries.push({ url, title: tab.title || '' });
      tab.index = tab.entries.length - 1;
    }

    function updateEntry(tab, url, title) {
      if (tab.index < 0 || !tab.entries[tab.index]) {
        tab.entries.push({ url, title: title || '' });
        tab.index = tab.entries.length - 1;
        return;
      }
      tab.entries[tab.index] = { url, title: title || '' };
    }

    function loadUrl(tab, url, opts = {}) {
      if (!tab) return;
      if (url === START) {
        showStart(tab);
        if (opts.push) pushEntry(tab, START, false);
        renderTabs();
        return;
      }
      const token = tab.id + ':' + (++seq);
      tab.token = token;
      tab.loading = true;
      tab.error = null;
      tab.startedAt = Date.now();
      tab.progress = 0.05;
      hideOverlays();
      if (tab.frame) tab.frame.hidden = false;
      progressEl.classList.add('active');
      progressEl.classList.remove('error');
      barEl.style.width = '5%';
      setStatus(opts.reload ? 'Reloading ' + hostOf(url) + '…' : 'Loading ' + hostOf(url) + '…');
      if (opts.push) pushEntry(tab, url, false);
      renderTabs();
      updateChrome();

      if (opts.reload) {
        send({ t: 'reload', tabId: tab.id, url, token });
      } else {
        send({
          t: opts.method && opts.method !== 'GET' ? 'navigate' : 'open',
          tabId: tab.id,
          url,
          method: opts.method || 'GET',
          body: opts.body,
          headers: opts.headers,
          token
        }, opts.body instanceof ArrayBuffer ? [opts.body] : []);
      }
    }

    function goHistory(tab, delta) {
      const next = tab.index + delta;
      if (next < 0 || next >= tab.entries.length) return;
      tab.index = next;
      const entry = tab.entries[next];
      if (!entry) return;
      if (entry.url === START) {
        showStart(tab);
        renderTabs();
        return;
      }
      loadUrl(tab, entry.url, { push: false, reload: false });
    }

    function reloadTab(tab) {
      if (!tab) return;
      if (tab.url === START) {
        showStart(tab);
        renderTabs();
        return;
      }
      loadUrl(tab, tab.url, { push: false, reload: true });
    }

    function stopTab(tab) {
      if (!tab || !tab.loading) return;
      send({ t: 'stop', tabId: tab.id });
      tab.loading = false;
      progressEl.classList.remove('active');
      barEl.style.width = '0';
      setStatus('Stopped');
      updateChrome();
    }

    /* ---------------- worker messages ---------------- */

    function findTab(tabId) {
      return tabs.get(tabId) || null;
    }

    function replyTo(tab, data, transfer) {
      const frame = tab?.frame;
      if (!frame || !frame.contentWindow) return;
      try { frame.contentWindow.postMessage(data, '*', transfer || []); }
      catch (err) { console.error('[browser] reply', err); }
    }

    function takePending(tab, reqId) {
      const key = tab.id + ':' + reqId;
      const pending = pendingReqs.get(key);
      if (!pending) return { doc: tab.currentDocId };
      pendingReqs.delete(key);
      return pending;
    }

    function handleWorkerMessage(msg) {
      switch (msg.t) {
        case 'ready': {
          workerReady = true;
          flushQueue();
          lastAck = { relay: msg.relay, wispUrl: msg.wisp, bareUrl: msg.bare };
          const endpoints = $('b-endpoints');
          if (endpoints) {
            endpoints.textContent = `WISP: ${msg.wisp || '—'} · Bare: ${msg.bare || '—'}`;
          }
          const note = $('b-start-note');
          if (note) {
            note.textContent = msg.bootstrap
              ? `Proxy worker ready. Relay: ${cfg.relay || 'not configured'}`
              : 'Proxy worker started, but the page runtime could not be loaded.';
          }
          setStatus('Ready');
          send({ t: 'stats' });
          break;
        }
        case 'config-ack': {
          lastAck = msg.config;
          const endpoints = $('b-endpoints');
          if (endpoints) {
            const wisp = msg.config.wispUrl || '—';
            const bare = msg.config.bareUrl || '—';
            endpoints.textContent = `WISP: ${wisp} · Bare: ${bare}`;
          }
          const note = $('b-start-note');
          if (note && workerReady) note.textContent = `Proxy worker ready. Relay: ${cfg.relay || 'not configured'}`;
          break;
        }
        case 'log':
          if (msg.level === 'error') console.error('[proxy]', msg.message);
          else if (msg.level === 'warn') console.warn('[proxy]', msg.message);
          else console.debug('[proxy]', msg.message);
          break;
        case 'progress': {
          const tab = findTab(msg.tabId);
          if (!tab || tab.token == null) break;
          const weights = { connect: 0.12, response: 0.34, rewrite: 0.62, finalize: 0.88 };
          tab.progress = weights[msg.phase] || tab.progress;
          if (tab.id === activeId) {
            progressEl.classList.add('active');
            barEl.style.width = Math.round(tab.progress * 100) + '%';
          }
          if (tab.id === activeId) {
            if (msg.phase === 'connect') setStatus('Connecting to ' + hostOf(tab.url) + '…');
            else if (msg.phase === 'response') setStatus('Receiving ' + hostOf(tab.url) + '…');
            else if (msg.phase === 'rewrite') setStatus('Rewriting page…');
            else if (msg.phase === 'finalize') setStatus('Finalising…');
          }
          break;
        }
        case 'document': {
          const tab = findTab(msg.tabId);
          if (!tab) break;
          if (tab.token && msg.token && tab.token !== msg.token) break;
          tab.token = null;
          tab.loading = false;
          tab.currentDocId = msg.docId;
          tab.currentBlobUrl = msg.blobUrl;
          tab.url = msg.url;
          tab.title = shortTitle(msg.title, msg.url);
          tab.secure = !!msg.secure;
          tab.favicon = msg.favicon || '';
          tab.transport = msg.transport || '';
          tab.status = msg.status || 0;
          tab.assets = msg.assets || 0;
          tab.elapsed = msg.elapsed || 0;
          tab.error = null;
          tab.loadAt = Date.now();
          tab.restoring = false;
          updateEntry(tab, msg.url, tab.title);
          hideOverlays();
          ensureFrame(tab);
          tab.frame.hidden = tab.id !== activeId;
          tab.frame.src = msg.blobUrl;
          progressEl.classList.add('active');
          barEl.style.width = '100%';
          setTimeout(() => {
            if (!tab.loading) {
              progressEl.classList.remove('active');
              barEl.style.width = '0';
            }
          }, 350);
          if (tab.id === activeId) {
            setStatus(`Loaded ${hostOf(msg.url)} in ${msg.elapsed || 0} ms`);
          }
          renderTabs();
          if (tab.id === activeId) updateChrome();
          break;
        }
        case 'favicon': {
          const tab = findTab(msg.tabId);
          if (!tab || (msg.docId && tab.currentDocId !== msg.docId)) break;
          tab.favicon = msg.favicon || '';
          renderTabs();
          break;
        }
        case 'error': {
          const tab = findTab(msg.tabId);
          if (!tab) break;
          if (tab.token && msg.token && tab.token !== msg.token) break;
          tab.token = null;
          tab.loading = false;
          tab.error = msg;
          tab.url = msg.url || tab.url;
          updateEntry(tab, tab.url, tab.title);
          if (tab.id === activeId) {
            showError(tab, msg);
            setStatus(msg.message || 'The page could not be loaded.');
          }
          renderTabs();
          if (tab.id === activeId) updateChrome();
          break;
        }
        case 'fetch-result':
        case 'asset-result':
        case 'sheet-result':
        case 'frame-result':
        case 'ws-open': {
          const tab = findTab(msg.tabId);
          if (!tab) break;
          const pending = takePending(tab, msg.reqId);
          if (pending.doc && tab.currentDocId && pending.doc !== tab.currentDocId) {
            if (msg.body instanceof ArrayBuffer) { /* dropped with its owner */ }
            break;
          }
          if (msg.t === 'asset-result' && msg.ok && msg.reqId) {
            const download = pendingDownloads.get(tab.id + ':' + msg.reqId);
            if (download) {
              pendingDownloads.delete(tab.id + ':' + msg.reqId);
              triggerDownload(msg.blobUrl, download.filename);
            }
            const icon = pendingIcons.get(tab.id + ':' + msg.reqId);
            if (icon) {
              pendingIcons.delete(tab.id + ':' + msg.reqId);
              tab.favicon = msg.blobUrl || '';
              renderTabs();
            }
          }
          const payload = { __os: 1, type: 'reply' };
          for (const [key, value] of Object.entries(msg)) {
            if (key === 't' || key === 'tabId') continue;
            payload[key] = value;
          }
          if (pending.doc) payload.doc = pending.doc;
          replyTo(tab, payload, msg.body instanceof ArrayBuffer ? [msg.body] : []);
          break;
        }
        case 'ws-event': {
          const tab = findTab(msg.tabId);
          if (!tab) break;
          const payload = {
            __os: 1,
            type: 'ws-event',
            wsId: msg.wsId,
            event: msg.event,
            data: msg.data,
            binary: msg.binary
          };
          replyTo(tab, payload, msg.data instanceof ArrayBuffer ? [msg.data] : []);
          break;
        }
        case 'stats':
          updateCacheText(msg.stats);
          break;
        case 'cache-cleared':
          updateCacheText(null);
          toast('Browser cache cleared.');
          send({ t: 'stats' });
          break;
        case 'pong':
          break;
        default:
          break;
      }
    }

    function updateCacheText(stats) {
      const el = $('b-cache');
      if (!el) return;
      if (!stats) { el.textContent = 'Cache: —'; return; }
      el.textContent = `Cache: ${stats.entries} entries, ${formatBytes(stats.memory || 0)} in memory` +
        (stats.docs ? `, ${stats.docs} documents` : '');
    }

    function triggerDownload(blobUrl, filename) {
      if (!blobUrl) return;
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename || 'download';
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      setTimeout(() => {
        link.remove();
        try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      }, 30000);
      setStatus('Downloading ' + (filename || 'file') + '…');
    }

    /* ---------------- iframe messages ---------------- */

    function tabForSource(source) {
      for (const tab of tabs.values()) {
        if (tab.frame && tab.frame.contentWindow === source) return tab;
      }
      return null;
    }

    function onWindowMessage(event) {
      const data = event.data;
      if (!data || data.__os !== 1) return;
      const tab = tabForSource(event.source);
      if (!tab) return;

      switch (data.type) {
        case 'navigate':
          loadUrl(tab, data.url, { push: !data.replace });
          break;
        case 'nav': {
          if (!data.url) break;
          tab.url = data.url;
          if (data.kind === 'history' || data.kind === 'hash') {
            updateEntry(tab, data.url, tab.title);
          }
          if (tab.id === activeId) updateChrome();
          break;
        }
        case 'open': {
          if (data.newTab || !data.url) {
            newTab(data.url || START);
          } else {
            loadUrl(tab, data.url, { push: true });
          }
          break;
        }
        case 'submit':
          loadUrl(tab, data.url, {
            push: true,
            method: data.method || 'POST',
            body: data.body,
            headers: data.headers
          });
          break;
        case 'history':
          goHistory(tab, Number(data.dir) || 0);
          break;
        case 'reload':
          reloadTab(tab);
          break;
        case 'title':
          if (typeof data.title === 'string') {
            tab.title = shortTitle(data.title, tab.url);
            if (tab.index >= 0) updateEntry(tab, tab.url, tab.title);
            renderTabs();
            if (tab.id === activeId) updateChrome();
          }
          break;
        case 'favicon': {
          const href = String(data.href || '');
          if (!href) break;
          if (/^(blob:|data:)/.test(href)) {
            tab.favicon = href;
            renderTabs();
          } else if (tab.url !== START) {
            const reqId = 'fav' + (++reqSeq);
            let absolute = href;
            try { absolute = new URL(href, tab.url).href; } catch { /* keep */ }
            pendingIcons.set(tab.id + ':' + reqId, true);
            send({ t: 'asset', tabId: tab.id, reqId, url: absolute, dest: 'image' });
          }
          break;
        }
        case 'boot':
          if (tab.id === activeId) setStatus('Ready');
          break;
        case 'close':
          closeTab(tab.id);
          break;
        case 'download': {
          if (!data.url) break;
          const reqId = 'dl' + (++reqSeq);
          pendingDownloads.set(tab.id + ':' + reqId, {
            filename: data.filename || baseName(data.url)
          });
          send({ t: 'asset', tabId: tab.id, reqId, url: data.url, dest: 'empty' });
          break;
        }
        case 'beacon':
          send({
            t: 'beacon',
            tabId: tab.id,
            url: data.url,
            body: data.body,
            headers: { 'content-type': 'text/plain;charset=UTF-8' }
          }, data.body instanceof ArrayBuffer ? [data.body] : []);
          break;
        case 'shortcut':
          handleShortcut(tab, data);
          break;
        case 'fetch':
          send({
            t: 'fetch',
            tabId: tab.id,
            reqId: data.reqId,
            url: data.url,
            method: data.method,
            headers: data.headers,
            body: data.body,
            mode: data.mode,
            dest: data.dest
          }, data.body instanceof ArrayBuffer ? [data.body] : []);
          pendingReqs.set(tab.id + ':' + data.reqId, { doc: tab.currentDocId });
          break;
        case 'asset':
          pendingReqs.set(tab.id + ':' + data.reqId, { doc: tab.currentDocId });
          send({ t: 'asset', tabId: tab.id, reqId: data.reqId, url: data.url, dest: data.dest });
          break;
        case 'sheet':
          pendingReqs.set(tab.id + ':' + data.reqId, { doc: tab.currentDocId });
          send({ t: 'sheet', tabId: tab.id, reqId: data.reqId, url: data.url });
          break;
        case 'frame':
          pendingReqs.set(tab.id + ':' + data.reqId, { doc: tab.currentDocId });
          send({ t: 'frame', tabId: tab.id, reqId: data.reqId, url: data.url, depth: data.depth });
          break;
        case 'ws-open':
          pendingReqs.set(tab.id + ':' + data.reqId, { doc: tab.currentDocId });
          send({ t: 'ws-open', tabId: tab.id, reqId: data.reqId, url: data.url, protocols: data.protocols });
          break;
        case 'ws-send':
          send({
            t: 'ws-send',
            tabId: tab.id,
            wsId: data.wsId,
            data: data.data
          }, data.data instanceof ArrayBuffer ? [data.data] : []);
          break;
        case 'ws-close':
          send({ t: 'ws-close', tabId: tab.id, wsId: data.wsId, code: data.code, reason: data.reason });
          break;
        default:
          break;
      }
    }

    function handleShortcut(tab, data) {
      const key = String(data.key || '').toLowerCase();
      if (key === 'l' || key === 'k') { urlInput.focus(); urlInput.select(); }
      else if (key === 't') newTab();
      else if (key === 'w') closeTab(tab.id);
      else if (key === 'r') { if (tab.loading) stopTab(tab); else reloadTab(tab); }
      else if (key === 'back') goHistory(tab, -1);
      else if (key === 'forward') goHistory(tab, 1);
    }

    /* ---------------- chrome wiring ---------------- */

    tablist.addEventListener('click', (event) => {
      const close = event.target.closest('[data-close]');
      if (close) {
        event.stopPropagation();
        closeTab(close.dataset.close);
        return;
      }
      const tabEl = event.target.closest('[data-tab]');
      if (tabEl) activateTab(tabEl.dataset.tab);
    });

    tablist.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      const tabEl = event.target.closest('[data-tab]');
      if (!tabEl) return;
      event.preventDefault();
      closeTab(tabEl.dataset.tab);
    });

    $('b-new').addEventListener('click', () => newTab());

    $('b-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const tab = activeTab();
      if (!tab) return;
      const target = normalizeInput(urlInput.value, cfg.search);
      loadUrl(tab, target, { push: true });
      urlInput.blur();
    });

    urlInput.addEventListener('focus', () => {
      const tab = activeTab();
      if (tab && tab.url !== START) {
        urlInput.value = tab.url;
        setTimeout(() => urlInput.select(), 0);
      }
    });

    urlInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        const tab = activeTab();
        urlInput.value = tab && tab.url !== START ? tab.url : '';
        urlInput.blur();
      }
    });

    backBtn.addEventListener('click', () => goHistory(activeTab(), -1));
    fwdBtn.addEventListener('click', () => goHistory(activeTab(), 1));
    reloadBtn.addEventListener('click', () => {
      const tab = activeTab();
      if (!tab) return;
      if (tab.loading) stopTab(tab);
      else reloadTab(tab);
    });
    $('b-home').addEventListener('click', () => {
      const tab = activeTab();
      if (tab) {
        showStart(tab);
        renderTabs();
      }
    });

    $('b-start-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const tab = activeTab();
      if (!tab) return;
      const value = $('b-start-input').value;
      loadUrl(tab, normalizeInput(value, cfg.search), { push: true });
    });

    startEl.addEventListener('click', (event) => {
      const button = event.target.closest('[data-url]');
      if (!button) return;
      const tab = activeTab();
      if (tab) loadUrl(tab, button.dataset.url, { push: true });
    });

    $('b-error-retry').addEventListener('click', () => {
      const tab = activeTab();
      if (tab && tab.url !== START) reloadTab(tab);
    });
    $('b-error-settings').addEventListener('click', () => openPanel());

    /* ---------------- settings ---------------- */

    function openPanel() {
      panelOpen = true;
      panelEl.hidden = false;
      $('b-relay').value = cfg.relay;
      $('b-transport').value = cfg.transport;
      $('b-webrtc').checked = cfg.blockWebRTC;
      $('b-media').checked = cfg.proxyMedia;
      $('b-search').value = cfg.search;
      if (lastAck) {
        $('b-endpoints').textContent = `WISP: ${lastAck.wispUrl || '—'} · Bare: ${lastAck.bareUrl || '—'}`;
      }
      send({ t: 'stats' });
      setTimeout(() => $('b-relay').focus(), 0);
    }

    function closePanel() {
      panelOpen = false;
      panelEl.hidden = true;
    }

    $('b-menu').addEventListener('click', () => {
      if (panelOpen) closePanel();
      else openPanel();
    });
    $('b-panel-close').addEventListener('click', closePanel);

    $('b-save').addEventListener('click', () => {
      const relay = $('b-relay').value.trim();
      cfg = {
        relay,
        transport: $('b-transport').value,
        blockWebRTC: $('b-webrtc').checked,
        proxyMedia: $('b-media').checked,
        search: $('b-search').value.trim() || SEARCH_DEFAULT
      };
      saveCfg(cfg);
      send({ t: 'config', config: cfg });
      const note = $('b-start-note');
      if (note) note.textContent = `Proxy worker ready. Relay: ${cfg.relay || 'not configured'}`;
      toast('Browser settings saved.');
      closePanel();
    });

    $('b-clear').addEventListener('click', () => {
      send({ t: 'cache-clear' });
    });

    /* ---------------- shell shortcuts ---------------- */

    function shellKeydown(event) {
      const mod = event.ctrlKey || event.metaKey;
      const key = String(event.key || '').toLowerCase();
      if (mod && key === 'l') { event.preventDefault(); urlInput.focus(); urlInput.select(); }
      else if (mod && key === 't') { event.preventDefault(); newTab(); }
      else if (mod && key === 'w') { event.preventDefault(); if (activeId) closeTab(activeId); }
      else if (mod && key === 'r') {
        event.preventDefault();
        const tab = activeTab();
        if (tab) { if (tab.loading) stopTab(tab); else reloadTab(tab); }
      }
      else if (event.altKey && event.key === 'ArrowLeft') { event.preventDefault(); goHistory(activeTab(), -1); }
      else if (event.altKey && event.key === 'ArrowRight') { event.preventDefault(); goHistory(activeTab(), 1); }
    }

    body.addEventListener('keydown', shellKeydown);
    window.addEventListener('message', onWindowMessage);

    /* ---------------- boot ---------------- */

    // window.top is unforgeable inside a same-origin frame, so the page
    // runtime cannot spoof it. Catch frame-busting at the shell instead:
    // while this window is open, a scripted top-level navigation is routed
    // back into the active tab instead of replacing the desktop.
    let navigationGuard = null;
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      navigationGuard = (event) => {
        if (event.defaultPrevented) return;
        if (event.navigationType === 'reload' || event.navigationType === 'traverse') return;
        if (event.destination && event.destination.sameDocument) return;
        const tab = activeTab();
        const url = event.destination && event.destination.url;
        if (!tab || !url) return;
        event.preventDefault();
        loadUrl(tab, url, { push: true });
        setStatus('Blocked a page from navigating the desktop.');
      };
      window.navigation.addEventListener('navigate', navigationGuard);
    }

    send({ t: 'init', config: cfg });
    const first = createTab();
    activateTab(first.id);
    showStart(first);
    renderTabs();
    if (args && typeof args.url === 'string' && args.url) {
      loadUrl(first, normalizeInput(args.url, cfg.search), { push: true });
    }

    ctx.onCleanup(() => {
      window.removeEventListener('message', onWindowMessage);
      body.removeEventListener('keydown', shellKeydown);
      if (navigationGuard) {
        try { window.navigation.removeEventListener('navigate', navigationGuard); } catch { /* ignore */ }
      }
      for (const tab of tabs.values()) {
        try { send({ t: 'release', tabId: tab.id }); } catch { /* ignore */ }
        try { tab.frame?.remove(); } catch { /* ignore */ }
      }
      tabs.clear();
      try { worker.terminate(); } catch { /* ignore */ }
    });

    return undefined;
  }
};
