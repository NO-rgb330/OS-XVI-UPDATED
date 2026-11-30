/* ============================================================
   FONT LIBRARY — catalog + install state

   The .woff2 files are bundled in assets/fonts and declared in
   css/fonts.css, so the library works offline.

   "Installing" a font records it in localStorage. "Applying" it
   sets --font-ui on <html> (and --font-mono too for monospaced
   families). Resetting removes those inline overrides, which
   restores the system stacks defined in css/theme.css.

   Events: 'init' | 'install' | 'uninstall' | 'apply' | 'reset'
   ============================================================ */

const KEY = 'os16.fonts.v1';

const SANS = '"Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';
const SERIF = 'Georgia, "Times New Roman", Times, serif';
const MONO = '"Cascadia Mono", "Consolas", "Segoe UI Mono", ui-monospace, monospace';

export const FONTS = Object.freeze([
  // ---- Sans ----
  {
    id: 'inter', name: 'Inter', category: 'Sans',
    description: 'Neutral, tightly spaced interface face designed for screens.',
    stack: `'Inter', ${SANS}`
  },
  {
    id: 'open-sans', name: 'Open Sans', category: 'Sans',
    description: 'Friendly humanist sans with open forms and a tall x-height.',
    stack: `'Open Sans', ${SANS}`
  },
  {
    id: 'roboto', name: 'Roboto', category: 'Sans',
    description: 'Crisp, slightly condensed interface sans with familiar shapes.',
    stack: `'Roboto', ${SANS}`
  },
  {
    id: 'lato', name: 'Lato', category: 'Sans',
    description: 'Warm humanist sans that stays legible at small sizes.',
    stack: `'Lato', ${SANS}`
  },
  {
    id: 'source-sans-3', name: 'Source Sans 3', category: 'Sans',
    description: 'Adobe’s clear workhorse for interfaces and long text.',
    stack: `'Source Sans 3', ${SANS}`
  },
  {
    id: 'noto-sans', name: 'Noto Sans', category: 'Sans',
    description: 'Broad-coverage sans with even, undistracting shapes.',
    stack: `'Noto Sans', ${SANS}`
  },
  {
    id: 'ibm-plex-sans', name: 'IBM Plex Sans', category: 'Sans',
    description: 'Engineered sans with a subtle technical character.',
    stack: `'IBM Plex Sans', ${SANS}`
  },
  {
    id: 'work-sans', name: 'Work Sans', category: 'Sans',
    description: 'Optimised for mid-size screen text, with lively details.',
    stack: `'Work Sans', ${SANS}`
  },
  {
    id: 'nunito-sans', name: 'Nunito Sans', category: 'Sans',
    description: 'Soft, rounded sans that remains calm in paragraphs.',
    stack: `'Nunito Sans', ${SANS}`
  },
  {
    id: 'public-sans', name: 'Public Sans', category: 'Sans',
    description: 'USWDS sans built for clear government interfaces.',
    stack: `'Public Sans', ${SANS}`
  },
  {
    id: 'manrope', name: 'Manrope', category: 'Sans',
    description: 'Geometric sans with open apertures and a modern tone.',
    stack: `'Manrope', ${SANS}`
  },
  {
    id: 'dm-sans', name: 'DM Sans', category: 'Sans',
    description: 'Low-contrast geometric sans for friendly interfaces.',
    stack: `'DM Sans', ${SANS}`
  },
  {
    id: 'rubik', name: 'Rubik', category: 'Sans',
    description: 'Slightly rounded corners give this sans a warm edge.',
    stack: `'Rubik', ${SANS}`
  },
  {
    id: 'karla', name: 'Karla', category: 'Sans',
    description: 'Grotesque sans with distinctive, readable letterforms.',
    stack: `'Karla', ${SANS}`
  },
  {
    id: 'mulish', name: 'Mulish', category: 'Sans',
    description: 'Minimalist sans with clean, balanced proportions.',
    stack: `'Mulish', ${SANS}`
  },
  {
    id: 'atkinson-hyperlegible', name: 'Atkinson Hyperlegible', category: 'Sans',
    description: 'Designed by the Braille Institute for maximum legibility.',
    stack: `'Atkinson Hyperlegible', ${SANS}`
  },
  {
    id: 'lexend', name: 'Lexend', category: 'Sans',
    description: 'Reading-proficiency face with generous spacing.',
    stack: `'Lexend', ${SANS}`
  },
  {
    id: 'fira-sans', name: 'Fira Sans', category: 'Sans',
    description: 'Humanist sans that is clear in both UI and body text.',
    stack: `'Fira Sans', ${SANS}`
  },

  // ---- Serif ----
  {
    id: 'merriweather', name: 'Merriweather', category: 'Serif',
    description: 'Sturdy screen serif with a generous x-height.',
    stack: `'Merriweather', ${SERIF}`
  },
  {
    id: 'source-serif-4', name: 'Source Serif 4', category: 'Serif',
    description: 'Adobe’s text serif, comfortable at interface sizes.',
    stack: `'Source Serif 4', ${SERIF}`
  },
  {
    id: 'lora', name: 'Lora', category: 'Serif',
    description: 'Calligraphic-rooted serif with brushed curves.',
    stack: `'Lora', ${SERIF}`
  },
  {
    id: 'libre-baskerville', name: 'Libre Baskerville', category: 'Serif',
    description: 'Classic Baskerville revived for digital reading.',
    stack: `'Libre Baskerville', ${SERIF}`
  },
  {
    id: 'crimson-pro', name: 'Crimson Pro', category: 'Serif',
    description: 'Bookish old-style serif with fine, elegant strokes.',
    stack: `'Crimson Pro', ${SERIF}`
  },
  {
    id: 'ibm-plex-serif', name: 'IBM Plex Serif', category: 'Serif',
    description: 'Technical serif companion to IBM Plex Sans.',
    stack: `'IBM Plex Serif', ${SERIF}`
  },
  {
    id: 'noto-serif', name: 'Noto Serif', category: 'Serif',
    description: 'Even, broad-coverage serif for comfortable reading.',
    stack: `'Noto Serif', ${SERIF}`
  },

  // ---- Mono ----
  {
    id: 'ibm-plex-mono', name: 'IBM Plex Mono', category: 'Mono',
    description: 'Coding mono with clear punctuation and IBM character.',
    stack: `'IBM Plex Mono', ${MONO}`
  },
  {
    id: 'jetbrains-mono', name: 'JetBrains Mono', category: 'Mono',
    description: 'Tall x-height and distinct glyphs for long coding sessions.',
    stack: `'JetBrains Mono', ${MONO}`
  },
  {
    id: 'fira-code', name: 'Fira Code', category: 'Mono',
    description: 'Programming mono with clear shapes and optional ligatures.',
    stack: `'Fira Code', ${MONO}`
  },
  {
    id: 'source-code-pro', name: 'Source Code Pro', category: 'Mono',
    description: 'Balanced mono for code, tables and terminals.',
    stack: `'Source Code Pro', ${MONO}`
  },
  {
    id: 'roboto-mono', name: 'Roboto Mono', category: 'Mono',
    description: 'Roboto’s monospaced companion, compact and legible.',
    stack: `'Roboto Mono', ${MONO}`
  }
]);

const BY_ID = new Map(FONTS.map((f) => [f.id, f]));
const listeners = new Set();

let state = { v: 1, installed: [], active: null };
let ready = false;

function normalize(raw) {
  const installed = Array.isArray(raw?.installed)
    ? [...new Set(raw.installed.filter((id) => BY_ID.has(id)))]
    : [];
  const active = installed.includes(raw?.active) ? raw.active : null;
  return { v: 1, installed, active };
}

function ensure() {
  if (ready) return;
  ready = true;
  try {
    state = normalize(JSON.parse(localStorage.getItem(KEY)));
  } catch {
    state = { v: 1, installed: [], active: null };
  }
  applyActive();
}

function emit(reason) {
  for (const fn of listeners) {
    try { fn(reason); } catch (e) { console.error('Font listener failed', e); }
  }
}

function persist(reason) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* storage unavailable */ }
  applyActive();
  emit(reason);
}

function applyActive() {
  const root = document.documentElement;
  const font = getActiveFont();
  if (!font) {
    root.style.removeProperty('--font-ui');
    root.style.removeProperty('--font-mono');
    return;
  }
  root.style.setProperty('--font-ui', font.stack);
  if (font.category === 'Mono') root.style.setProperty('--font-mono', font.stack);
  else root.style.removeProperty('--font-mono');
}

/** Look up a catalog entry. */
export function getFont(id) {
  return BY_ID.get(id) || null;
}

/** The whole catalog, in display order. */
export function listFonts() {
  return FONTS;
}

/** Current install/apply state (copies, safe to hand to the UI). */
export function getFontState() {
  ensure();
  return { installed: [...state.installed], active: state.active };
}

export function isFontInstalled(id) {
  ensure();
  return state.installed.includes(id);
}

export function getActiveFont() {
  ensure();
  return state.active ? BY_ID.get(state.active) || null : null;
}

/** Load saved state and apply the selected font. Call once at boot. */
export function initFonts() {
  const wasReady = ready;
  ensure();
  if (wasReady) applyActive();
  emit('init');
  return getFontState();
}

/** Install one font. Returns true when the state changed. */
export function installFont(id) {
  ensure();
  if (!BY_ID.has(id) || state.installed.includes(id)) return false;
  state.installed.push(id);
  persist('install');
  return true;
}

/** Install every catalog font. Returns how many were added. */
export function installAllFonts() {
  ensure();
  const before = state.installed.length;
  state.installed = FONTS.map((f) => f.id);
  if (state.installed.length === before) return 0;
  persist('install');
  return state.installed.length - before;
}

/** Remove a font. If it was active, the system stack is restored. */
export function uninstallFont(id) {
  ensure();
  const i = state.installed.indexOf(id);
  if (i < 0) return false;
  state.installed.splice(i, 1);
  if (state.active === id) state.active = null;
  persist('uninstall');
  return true;
}

/** Apply an installed font across the shell. */
export function applyFont(id) {
  ensure();
  if (!BY_ID.has(id) || !state.installed.includes(id)) return false;
  if (state.active === id) return false;
  state.active = id;
  persist('apply');
  return true;
}

/** Return to the system font stacks. */
export function resetFont() {
  ensure();
  if (!state.active) return false;
  state.active = null;
  persist('reset');
  return true;
}

/** Subscribe to changes. Returns an unsubscribe function. */
export function onFontsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
