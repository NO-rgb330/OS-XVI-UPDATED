/* ============================================================
   APP STORE — Apps + Personalization + Fonts
   ============================================================ */

import { iconHTML } from '../core/icons.js';
import { esc, baseName } from '../core/util.js';
import { list as listApps } from '../core/registry.js';
import { openWindow } from '../core/wm.js';
import * as dialogs from '../core/dialogs.js';
import {
  isInstalled, isCoreApp, installApp, uninstallApp, onAppStateChange
} from '../core/appstate.js';
import {
  THEMES, BUILTIN_BACKGROUNDS, getPersonalization, setTheme, setBackground,
  onPersonalizationChange, getCustomBackgroundURL
} from '../core/personalization.js';
import { CATEGORIES, metaFor } from './store-catalog.js';
import { pickFiles, uploadFiles } from '../core/upload.js';
import { IMAGE } from '../core/files.js';
import {
  FONTS, getFont, getFontState, getActiveFont, installFont, installAllFonts,
  uninstallFont, applyFont, resetFont, onFontsChange
} from '../core/fonts.js';

export const storeApp = {
  id: 'store',
  name: 'App Store',
  icon: 'store',
  defaultSize: [960, 650],
  singleton: true,

  launch(body, args, ctx) {
    const startTab = ['apps', 'personalization', 'fonts'].includes(args?.tab) ? args.tab : 'apps';
    let tab = startTab;
    let category = 'All';
    let query = '';
    let gridEl = null;
    let fontCategory = 'All';
    let fontQuery = '';
    let fontGridEl = null;

    body.innerHTML = `
      <div class="store-app">
        <header class="store-top">
          <div class="store-brand">
            <div class="store-brand-mark">${iconHTML('store', 22)}</div>
            <div class="store-brand-text">
              <h1>App Store</h1>
              <p>Install apps, choose fonts, and make the desktop yours.</p>
            </div>
          </div>
          <div class="store-tabs" role="tablist" aria-label="App Store sections">
            <button type="button" class="store-tab" role="tab" data-tab="apps">Apps</button>
            <button type="button" class="store-tab" role="tab" data-tab="fonts">Fonts</button>
            <button type="button" class="store-tab" role="tab" data-tab="personalization">Personalization</button>
          </div>
        </header>
        <div class="store-view" id="store-view"></div>
      </div>`;

    const viewEl = body.querySelector('#store-view');
    const tabs = [...body.querySelectorAll('.store-tab')];

    const setTab = (next) => {
      tab = next;
      render();
    };

    tabs.forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.tab)));

    function render() {
      for (const btn of tabs) {
        const active = btn.dataset.tab === tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      }
      if (tab === 'apps') renderAppsView();
      else if (tab === 'fonts') renderFonts();
      else renderPersonalization();
    }

    // ---------- Apps ----------
    function renderAppsView() {
      gridEl = null;
      viewEl.innerHTML = `
        <div class="store-toolbar">
          <label class="store-search">
            ${iconHTML('search', 15)}
            <input type="search" class="app-input" placeholder="Search apps" aria-label="Search apps" value="${esc(query)}">
          </label>
          <div class="store-cats" role="tablist" aria-label="Categories">
            ${CATEGORIES.map((c) => `
              <button type="button" class="store-cat${c === category ? ' active' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('')}
          </div>
        </div>
        <div class="store-scroll">
          <div class="store-grid" id="store-grid"></div>
        </div>`;

      gridEl = viewEl.querySelector('#store-grid');

      const search = viewEl.querySelector('.store-search input');
      search.addEventListener('input', () => {
        query = search.value;
        renderCards();
      });

      viewEl.querySelector('.store-cats').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-cat]');
        if (!btn) return;
        category = btn.dataset.cat;
        for (const el of viewEl.querySelectorAll('.store-cat')) {
          el.classList.toggle('active', el === btn);
        }
        renderCards();
      });

      gridEl.addEventListener('click', onCardClick);
      renderCards();
    }

    function renderCards() {
      if (!gridEl) return;
      const q = query.trim().toLowerCase();
      const apps = listApps()
        .map((app) => ({ app, meta: metaFor(app), installed: isInstalled(app.id) }))
        .filter(({ app, meta }) => {
          if (category !== 'All' && meta.category !== category) return false;
          if (!q) return true;
          return `${app.name} ${meta.category} ${meta.description}`.toLowerCase().includes(q);
        });

      if (!apps.length) {
        gridEl.innerHTML = `<div class="app-empty store-empty">No apps match this search.</div>`;
        return;
      }

      gridEl.innerHTML = apps.map(({ app, meta, installed }) => {
        const core = isCoreApp(app.id);
        return `
          <article class="store-card${installed ? ' installed' : ''}" data-id="${esc(app.id)}">
            <div class="store-card-icon">${iconHTML(app.icon, 30)}</div>
            <div class="store-card-body">
              <div class="store-card-title">
                <h3>${esc(app.name)}</h3>
                ${core
                  ? '<span class="store-badge core">Core</span>'
                  : installed
                    ? '<span class="store-badge">Installed</span>'
                    : ''}
              </div>
              <div class="store-card-cat">${esc(meta.category)}</div>
              <p class="store-card-desc">${esc(meta.description)}</p>
            </div>
            <div class="store-card-actions">
              ${installed
                ? `<button type="button" class="app-btn store-open" data-action="open">Open</button>`
                : `<button type="button" class="app-btn primary store-install" data-action="install">Install</button>`}
              ${installed && !core
                ? `<button type="button" class="app-btn store-uninstall" data-action="uninstall">Uninstall</button>`
                : ''}
            </div>
          </article>`;
      }).join('');
    }

    async function onCardClick(e) {
      const btn = e.target.closest('[data-action]');
      const card = e.target.closest('.store-card');
      if (!btn || !card) return;
      const id = card.dataset.id;
      const app = listApps().find((a) => a.id === id);
      if (!app) return;

      if (btn.dataset.action === 'open') {
        openWindow(id);
        return;
      }

      if (btn.dataset.action === 'install') {
        if (installApp(id)) {
          dialogs.toast(`${app.name} installed. It’s now in Applications and on the desktop.`);
          renderCards();
        }
        return;
      }

      if (btn.dataset.action === 'uninstall') {
        const ok = await dialogs.confirm(
          'Uninstall App',
          `Uninstall “${app.name}”?\n\nAny open windows for this app will close. Your files are not deleted.`,
          'Uninstall');
        if (!ok) return;
        if (uninstallApp(id)) {
          dialogs.toast(`${app.name} uninstalled. You can reinstall it from the App Store.`);
          if (gridEl?.isConnected) renderCards();
        }
      }
    }

    // ---------- Personalization ----------
    function renderPersonalization() {
      const p = getPersonalization();
      const customURL = getCustomBackgroundURL();
      const custom = p.background.type === 'custom' ? p.background : null;
      const activeBuiltin = p.background.type === 'builtin' ? p.background.id : null;

      viewEl.innerHTML = `
        <div class="store-scroll store-personalize">
          <section class="pers-section">
            <div class="pers-head">
              <h2>Theme</h2>
              <p>Two monochrome looks. The choice applies to the whole desktop immediately.</p>
            </div>
            <div class="theme-grid">
              ${THEMES.map((theme) => `
                <button type="button" class="theme-card${p.theme === theme.id ? ' active' : ''}" data-theme="${theme.id}">
                  <span class="theme-preview theme-preview-${theme.id}" aria-hidden="true">
                    <span class="theme-preview-panel"></span>
                    <span class="theme-preview-window"><span></span></span>
                    <span class="theme-preview-icon"></span>
                  </span>
                  <span class="theme-card-name">${esc(theme.name)}</span>
                  <span class="theme-card-desc">${esc(theme.description)}</span>
                  <span class="theme-check">${iconHTML('check', 14)}</span>
                </button>`).join('')}
            </div>
          </section>

          <section class="pers-section">
            <div class="pers-head">
              <h2>Desktop background</h2>
              <p>Pick a built-in scene, or use any image or GIF from your computer or the built-in file manager.</p>
            </div>
            <div class="bg-grid">
              <button type="button" class="bg-card${p.background.type === 'none' ? ' active' : ''}" data-bg="none">
                <span class="bg-thumb bg-thumb-none"><span></span></span>
                <span class="bg-name">None</span>
              </button>
              ${BUILTIN_BACKGROUNDS.map((bg) => `
                <button type="button" class="bg-card${activeBuiltin === bg.id ? ' active' : ''}" data-bg="${bg.id}">
                  <span class="bg-thumb"><img src="${bg.path}" alt=""></span>
                  <span class="bg-name">${esc(bg.name)}</span>
                </button>`).join('')}
              ${custom ? `
                <button type="button" class="bg-card active" data-bg="custom" title="${esc(custom.path)}">
                  <span class="bg-thumb">${customURL
                    ? `<img src="${customURL}" alt="">`
                    : `<span class="bg-thumb-missing">${iconHTML('file-image', 22)}</span>`}</span>
                  <span class="bg-name">${esc(baseName(custom.path))}</span>
                </button>` : ''}
            </div>
            <div class="bg-actions">
              <button type="button" class="app-btn" data-action="upload-bg">${iconHTML('upload', 14)} Upload from computer</button>
              <button type="button" class="app-btn" data-action="choose-bg">${iconHTML('folder', 14)} Choose from Files</button>
            </div>
            <div class="bg-note">
              <span class="bg-note-icon">${iconHTML('info', 14)}</span>
              <span>GIFs animate as the desktop background. Custom images are stored in the virtual file system, so they persist across reloads.</span>
            </div>
            ${custom ? `<div class="bg-current">Current custom background: <span class="mono">${esc(custom.path)}</span></div>` : ''}
          </section>
        </div>`;

      viewEl.querySelector('.theme-grid').addEventListener('click', (e) => {
        const card = e.target.closest('[data-theme]');
        if (!card) return;
        setTheme(card.dataset.theme);
        renderPersonalization();
      });

      viewEl.querySelector('.bg-grid').addEventListener('click', (e) => {
        const card = e.target.closest('[data-bg]');
        if (!card) return;
        const id = card.dataset.bg;
        if (id === 'none') setBackground({ type: 'none' });
        else if (id !== 'custom') setBackground({ type: 'builtin', id });
        renderPersonalization();
      });

      viewEl.querySelector('[data-action="upload-bg"]').addEventListener('click', async () => {
        const files = await pickFiles({ accept: 'image/*', multiple: false });
        if (!files.length) return;
        const { saved, failed } = await uploadFiles(files, { quiet: true });
        if (saved.length) {
          setBackground({ type: 'custom', path: saved[0].path });
          dialogs.toast(`Background set to “${saved[0].name}”.`);
        } else if (failed.length) {
          dialogs.toast(`Couldn’t use that image: ${failed[0].error}`, { danger: true });
        }
      });

      viewEl.querySelector('[data-action="choose-bg"]').addEventListener('click', async () => {
        const start = custom ? custom.path.slice(0, custom.path.lastIndexOf('/')) || '/' : '/home/user/Pictures';
        const path = await dialogs.filePicker('Choose Background', 'open', start, '', IMAGE);
        if (!path) return;
        setBackground({ type: 'custom', path });
        dialogs.toast(`Background set to “${baseName(path)}”.`);
      });
    }

    // ---------- Fonts ----------
    function fontHeaderHTML() {
      const active = getActiveFont();
      const { installed } = getFontState();
      return `
        <span class="fonts-active${active ? '' : ' system'}"${active ? ` style="font-family: ${esc(active.stack)}"` : ''}>
          ${active ? `Active: <b>${esc(active.name)}</b>` : 'Using the system font'}
        </span>
        <button type="button" class="app-btn" data-font-action="reset" ${active ? '' : 'disabled'}>${iconHTML('refresh', 14)} Reset</button>
        <button type="button" class="app-btn" data-font-action="install-all" ${installed.length >= FONTS.length ? 'disabled' : ''}>${iconHTML('download', 14)} Install all</button>`;
    }

    function updateFontsHeader() {
      const head = viewEl.querySelector('.fonts-head-actions');
      if (head) head.innerHTML = fontHeaderHTML();
    }

    function renderFonts() {
      fontGridEl = null;
      viewEl.innerHTML = `
        <div class="store-toolbar fonts-toolbar">
          <label class="store-search">
            ${iconHTML('search', 15)}
            <input type="search" class="app-input" placeholder="Search fonts" aria-label="Search fonts" value="${esc(fontQuery)}">
          </label>
          <div class="store-cats" role="tablist" aria-label="Font categories">
            ${['All', 'Sans', 'Serif', 'Mono', 'Installed'].map((c) => `
              <button type="button" class="store-cat${c === fontCategory ? ' active' : ''}" data-font-cat="${esc(c)}">${esc(c)}</button>`).join('')}
          </div>
        </div>
        <div class="store-scroll store-fonts">
          <div class="fonts-head">
            <div class="fonts-head-text">
              <h2>Font library</h2>
              <p>30 families chosen for clarity on a computer screen. Install one, then apply it to the whole desktop.</p>
            </div>
            <div class="fonts-head-actions">${fontHeaderHTML()}</div>
          </div>
          <div class="font-grid" id="font-grid"></div>
          <p class="fonts-credit">Bundled locally from Google Fonts (SIL Open Font License or Apache 2.0). Every family works offline.</p>
        </div>`;

      const search = viewEl.querySelector('.store-search input');
      search.addEventListener('input', () => {
        fontQuery = search.value;
        renderFontCards();
      });

      viewEl.querySelector('.store-cats').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-font-cat]');
        if (!btn) return;
        fontCategory = btn.dataset.fontCat;
        for (const el of viewEl.querySelectorAll('.store-cat')) {
          el.classList.toggle('active', el === btn);
        }
        renderFontCards();
      });

      viewEl.querySelector('.fonts-head-actions').addEventListener('click', onFontAction);

      fontGridEl = viewEl.querySelector('#font-grid');
      fontGridEl.addEventListener('click', onFontAction);
      renderFontCards();
    }

    function renderFontCards() {
      if (!fontGridEl) return;
      const q = fontQuery.trim().toLowerCase();
      const { installed, active } = getFontState();
      const set = new Set(installed);
      const fonts = FONTS.filter((font) => {
        if (fontCategory === 'Installed') {
          if (!set.has(font.id)) return false;
        } else if (fontCategory !== 'All' && font.category !== fontCategory) {
          return false;
        }
        if (!q) return true;
        return `${font.name} ${font.category} ${font.description}`.toLowerCase().includes(q);
      });

      if (!fonts.length) {
        const empty = fontCategory === 'Installed' && !installed.length
          ? 'No fonts installed yet. Pick a family and choose Install.'
          : 'No fonts match this search.';
        fontGridEl.innerHTML = `<div class="app-empty store-empty">${esc(empty)}</div>`;
        return;
      }

      fontGridEl.innerHTML = fonts.map((font) => {
        const isInstalled = set.has(font.id);
        const isActive = active === font.id;
        return `
          <article class="font-card${isInstalled ? ' installed' : ''}${isActive ? ' active' : ''}" data-font-id="${esc(font.id)}">
            <div class="font-card-head">
              <div class="font-card-title">
                <h3 style="font-family: ${esc(font.stack)}">${esc(font.name)}</h3>
                <span class="font-card-cat">${esc(font.category)}</span>
              </div>
              ${isActive
                ? '<span class="store-badge font-applied">Applied</span>'
                : isInstalled ? '<span class="store-badge">Installed</span>' : ''}
            </div>
            <div class="font-preview" style="font-family: ${esc(font.stack)}">
              <div class="font-preview-large">The quick brown fox</div>
              <div class="font-preview-line">jumps over the lazy dog. 0123456789</div>
            </div>
            <p class="font-card-desc">${esc(font.description)}</p>
            <div class="font-card-actions">
              ${isActive
                ? '<button type="button" class="app-btn" disabled>Applied</button>'
                : isInstalled
                  ? '<button type="button" class="app-btn primary" data-font-action="apply">Apply</button>'
                  : '<button type="button" class="app-btn primary" data-font-action="install">Install</button>'}
              ${isInstalled
                ? '<button type="button" class="app-btn" data-font-action="uninstall">Uninstall</button>'
                : ''}
            </div>
          </article>`;
      }).join('');
    }

    async function onFontAction(e) {
      const btn = e.target.closest('[data-font-action]');
      if (!btn) return;
      const action = btn.dataset.fontAction;

      if (action === 'reset') {
        if (resetFont()) dialogs.toast('System font restored.');
        return;
      }

      if (action === 'install-all') {
        const n = installAllFonts();
        if (n) dialogs.toast(`${n} font${n === 1 ? '' : 's'} installed.`);
        return;
      }

      const card = btn.closest('[data-font-id]');
      if (!card) return;
      const font = getFont(card.dataset.fontId);
      if (!font) return;

      if (action === 'install') {
        if (installFont(font.id)) {
          dialogs.toast(`${font.name} installed. Apply it whenever you like.`);
        }
        return;
      }

      if (action === 'apply') {
        if (applyFont(font.id)) {
          dialogs.toast(`${font.name} applied across the desktop.`);
        }
        return;
      }

      if (action === 'uninstall') {
        const isActive = getFontState().active === font.id;
        const ok = await dialogs.confirm(
          'Uninstall Font',
          `Uninstall “${font.name}”?${isActive ? '\n\nThe desktop will return to the system font.' : ''}`,
          'Uninstall');
        if (!ok) return;
        if (uninstallFont(font.id)) {
          dialogs.toast(`${font.name} uninstalled.`);
        }
      }
    }

    const offAppState = onAppStateChange(() => {
      if (tab === 'apps') renderCards();
    });
    const offPersonalization = onPersonalizationChange(() => {
      if (tab === 'personalization') renderPersonalization();
    });
    const offFonts = onFontsChange(() => {
      if (tab === 'fonts') {
        updateFontsHeader();
        renderFontCards();
      }
    });
    ctx.onCleanup(offAppState);
    ctx.onCleanup(offPersonalization);
    ctx.onCleanup(offFonts);

    render();
  }
};
