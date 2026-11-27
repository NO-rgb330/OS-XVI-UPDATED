/* ============================================================
   APP INSTALL STATE

   The Applications menu, desktop icons, file shortcuts and the WM
   all consult this module before exposing or launching an app.

   Rules:
     · Files and the App Store are core — always installed, never
       removable.
     · A fresh install starts with only the core apps.
     · A pre-existing session (no saved state) migrates to every
       registered app being installed, so an update never makes
       apps vanish for someone who already used the OS.
     · Install state is per-browser (localStorage), like the rest of
       the shell.

   Events: 'init' | 'install' | 'uninstall'
   ============================================================ */

const KEY = 'os16.apps.v1';
export const CORE_APPS = Object.freeze(['files', 'store']);

const listeners = new Set();
let known = new Set();
let installed = new Set();
let ready = false;

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY));
    return raw && Array.isArray(raw.installed) ? raw : null;
  } catch {
    return null;
  }
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, installed: [...installed] }));
  } catch { /* storage unavailable */ }
}

function emit(event) {
  for (const cb of [...listeners]) {
    try { cb(event); } catch (e) { console.error('[appstate]', e); }
  }
}

export function onAppStateChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Initialise install state. Call once, before the boot checks.
 * `fresh` is true only when the setup wizard ran on this load.
 * `knownIds` is every app the build registers.
 */
export function initAppState({ fresh = false, knownIds = [] } = {}) {
  known = new Set(knownIds);
  const saved = load();

  if (saved) {
    installed = new Set(saved.installed.filter((id) => known.has(id)));
  } else if (fresh) {
    installed = new Set(CORE_APPS.filter((id) => known.has(id)));
  } else {
    installed = new Set(known);
  }

  // Core apps are always present, even if the saved state is damaged.
  for (const id of CORE_APPS) if (known.has(id)) installed.add(id);

  ready = true;
  save();
  emit({ type: 'init', installed: [...installed] });
}

export const isAppStateReady = () => ready;

/** Core apps cannot be uninstalled. */
export const isCoreApp = (id) => CORE_APPS.includes(id);

export function isInstalled(id) {
  // Before init (e.g. a module imported standalone) do not block anything.
  return ready ? installed.has(id) : true;
}

export function isKnown(id) {
  return known.has(id);
}

export function listInstalled() {
  return [...installed];
}

/** Install an app. Returns true when the state actually changed. */
export function installApp(id) {
  if (!known.has(id) || installed.has(id)) return false;
  installed.add(id);
  save();
  emit({ type: 'install', id });
  return true;
}

/** Uninstall an app. Core apps and unknown ids are refused. */
export function uninstallApp(id) {
  if (!known.has(id) || isCoreApp(id) || !installed.has(id)) return false;
  installed.delete(id);
  save();
  emit({ type: 'uninstall', id });
  return true;
}
