/* ============================================================
   PERSONALIZATION — theme + desktop background

   Themes are CSS variable sets selected by html[data-theme].
   Backgrounds are either:
     · none      — the theme's solid desktop colour
     · builtin   — one of four images shipped in assets/wallpapers
     · custom    — any image/GIF stored in the virtual file system

   Custom images are read back as blobs and re-wrapped with a MIME
   type, because OPFS blobs lose their type; without that a GIF
   would not animate as a CSS background.
   ============================================================ */

import * as vfs from './vfs.js';
import { mimeOf, parentPath } from './util.js';

const KEY = 'os16.personalization.v1';

export const THEMES = Object.freeze([
  {
    id: 'monochrome',
    name: 'Monochrome',
    description: 'Black, white and grey with a deep charcoal desktop.'
  },
  {
    id: 'light',
    name: 'Light',
    description: 'Bright paper surfaces and a soft grey desktop.'
  }
]);

export const BUILTIN_BACKGROUNDS = Object.freeze([
  { id: 'daybreak', name: 'Daybreak', path: 'assets/wallpapers/daybreak.png' },
  { id: 'nightfall', name: 'Nightfall', path: 'assets/wallpapers/nightfall.png' },
  { id: 'orbit', name: 'Orbit', path: 'assets/wallpapers/orbit.png' },
  { id: 'moonlit', name: 'Moonlit', path: 'assets/wallpapers/moonlit.png' }
]);

const THEME_IDS = new Set(THEMES.map((t) => t.id));
const BG_IDS = new Set(BUILTIN_BACKGROUNDS.map((b) => b.id));

const listeners = new Set();
let state = loadState();
let customURL = null;
let customURLPath = null;
let bgSeq = 0;
let toneSeq = 0;
let initialized = false;

function loadState() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(KEY)); } catch { /* corrupt or unavailable */ }
  const s = raw && typeof raw === 'object' ? raw : {};
  const theme = THEME_IDS.has(s.theme) ? s.theme : 'monochrome';
  let background = { type: 'none' };
  if (s.background && typeof s.background === 'object') {
    if (s.background.type === 'builtin' && BG_IDS.has(s.background.id)) {
      background = { type: 'builtin', id: s.background.id };
    } else if (s.background.type === 'custom' && typeof s.background.path === 'string' && s.background.path.startsWith('/')) {
      background = { type: 'custom', path: s.background.path };
    }
  }
  return { theme, background };
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify({
      v: 1,
      theme: state.theme,
      background: state.background
    }));
  } catch { /* storage unavailable */ }
}

function emit(event) {
  for (const cb of [...listeners]) {
    try { cb(event); } catch (e) { console.error('[personalization]', e); }
  }
}

export function onPersonalizationChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getPersonalization() {
  return {
    theme: state.theme,
    background: { ...state.background }
  };
}

export const getTheme = () => state.theme;
export const getBackground = () => ({ ...state.background });

/** Object URL of the currently applied custom background, if any. */
export function getCustomBackgroundURL() {
  return state.background.type === 'custom' && customURLPath === state.background.path
    ? customURL
    : null;
}

function applyTheme() {
  const root = document.documentElement;
  root.dataset.theme = state.theme;
  root.style.colorScheme = state.theme === 'light' ? 'light' : 'dark';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = state.theme === 'light' ? '#d9d9d9' : '#1a1a1a';
}

function revokeCustom() {
  if (customURL) URL.revokeObjectURL(customURL);
  customURL = null;
  customURLPath = null;
}

const desktopEl = () => document.getElementById('desktop');

/* Desktop icons need dark ink over a bright wallpaper and white ink over a
   dark one. Probe the image once at 32×32 and flip a class; failures keep the
   default white labels. */
async function applyLabelTone(url, seq) {
  const desk = desktopEl();
  if (!desk) return;
  if (!url) { desk.classList.remove('is-light-bg'); return; }
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    if (img.decode) await img.decode();
    else await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
    if (seq !== toneSeq) return;
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, 32, 32);
    const data = ctx.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    const avg = sum / (data.length / 4) / 255;
    desk.classList.toggle('is-light-bg', avg > 0.5);
  } catch {
    if (seq === toneSeq) desk.classList.remove('is-light-bg');
  }
}

/**
 * Apply the saved background. Safe to call before the VFS is mounted:
 * custom images simply fall back to the solid desktop colour and are
 * retried later by refreshPersonalizationBackground().
 */
export async function applyBackground(force = false) {
  const desk = desktopEl();
  if (!desk) return;
  const seq = ++bgSeq;
  const bg = state.background;

  if (bg.type === 'none') {
    revokeCustom();
    toneSeq++;
    desk.style.backgroundImage = '';
    desk.classList.remove('has-bg', 'is-light-bg');
    return;
  }

  if (bg.type === 'builtin') {
    revokeCustom();
    const builtin = BUILTIN_BACKGROUNDS.find((b) => b.id === bg.id);
    desk.style.backgroundImage = builtin ? `url("${builtin.path}")` : '';
    desk.classList.toggle('has-bg', Boolean(builtin));
    applyLabelTone(builtin?.path || '', ++toneSeq);
    return;
  }

  // Custom: keep the existing object URL when it is still valid.
  if (!force && customURL && customURLPath === bg.path) {
    desk.style.backgroundImage = `url("${customURL}")`;
    desk.classList.add('has-bg');
    applyLabelTone(customURL, ++toneSeq);
    return;
  }

  desk.style.backgroundImage = '';
  desk.classList.remove('has-bg', 'is-light-bg');
  try {
    const blob = await vfs.read(bg.path);
    if (seq !== bgSeq || state.background.type !== 'custom' || state.background.path !== bg.path) return;
    const type = mimeOf(bg.path) || blob.type || 'image/png';
    const wrapped = new Blob([blob], { type });
    revokeCustom();
    customURL = URL.createObjectURL(wrapped);
    customURLPath = bg.path;
    desk.style.backgroundImage = `url("${customURL}")`;
    desk.classList.add('has-bg');
    applyLabelTone(customURL, ++toneSeq);
  } catch {
    // Missing file / VFS not mounted yet: fall back to the theme colour.
    if (seq === bgSeq) {
      toneSeq++;
      desk.classList.remove('is-light-bg');
      revokeCustom();
    }
  }
}

/** Re-apply after the VFS has mounted. */
export function refreshPersonalizationBackground() {
  return applyBackground(true);
}

export function setTheme(id) {
  if (!THEME_IDS.has(id) || state.theme === id) return false;
  state.theme = id;
  save();
  applyTheme();
  emit({ type: 'theme', theme: id });
  return true;
}

/**
 * Set the desktop background.
 *   { type: 'none' }
 *   { type: 'builtin', id }
 *   { type: 'custom', path }
 */
export function setBackground(background) {
  let next = { type: 'none' };
  if (background?.type === 'builtin' && BG_IDS.has(background.id)) {
    next = { type: 'builtin', id: background.id };
  } else if (background?.type === 'custom' && typeof background.path === 'string' && background.path.startsWith('/')) {
    next = { type: 'custom', path: background.path };
  }

  const same = next.type === state.background.type
    && next.id === state.background.id
    && next.path === state.background.path;
  if (same && next.type !== 'custom') return false;

  state.background = next;
  save();
  applyBackground(true);
  emit({ type: 'background', background: { ...next } });
  return true;
}

/** Call once, before the login screen is shown. */
export function initPersonalization() {
  if (initialized) return;
  initialized = true;
  applyTheme();
  applyBackground();

  vfs.on('change', (path) => {
    if (state.background.type !== 'custom') return;
    if (parentPath(path) === parentPath(state.background.path)) applyBackground(true);
  });
}
