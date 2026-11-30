/* ============================================================
   APP STORE CATALOG — presentation metadata for registered apps.
   The registry remains the source of truth for id/name/icon;
   this file only adds category and copy.
   ============================================================ */

export const APP_META = Object.freeze({
  files: {
    category: 'System',
    description: 'Browse the virtual disk, organise folders, upload files, and open anything stored on the drive.'
  },
  store: {
    category: 'System',
    description: 'Install or remove apps and change the desktop theme and background.'
  },
  notepad: {
    category: 'Productivity',
    description: 'A quick text editor for notes, code, and logs, with a virtualised viewer for very large files.'
  },
  hexviewer: {
    category: 'Development',
    description: 'Inspect executable headers, PE sections, entropy, strings, and raw bytes in files of any size.'
  },
  calculator: {
    category: 'Productivity',
    description: 'A desk calculator with a running tape, keyboard input, and percentage calculations.'
  },
  graphcalc: {
    category: 'Productivity',
    description: 'Plot several equations at once with labelled axes, trace, a value table, window settings, and PNG export.'
  },
  clock: {
    category: 'Utilities',
    description: 'World clocks for major cities plus a countdown timer and a stopwatch.'
  },
  sysmon: {
    category: 'Utilities',
    description: 'A live view of virtual disk usage, memory pressure, and the apps currently running.'
  },
  archiver: {
    category: 'Utilities',
    description: 'Inspect ZIP archives, extract them into the virtual disk, or build new archives from your files.'
  },
  imageviewer: {
    category: 'Media',
    description: 'View images with zoom, rotation, and a filmstrip for moving through a folder.'
  },
  mediaviewer: {
    category: 'Media',
    description: 'Play audio and video with a playlist, seek controls, volume, and repeat and shuffle modes.'
  },
  terminal: {
    category: 'Development',
    description: 'A command line over the virtual file system with the usual file, folder, and text commands.'
  },
  codescan: {
    category: 'Development',
    description: 'Paste or open code and inspect it for risky patterns with a security-focused scanner.'
  },
  serpent: {
    category: 'Development',
    description: 'A Python workspace with an editor, console, and the in-browser Python runtime.'
  },
  webcraft: {
    category: 'Development',
    description: 'Write HTML, CSS, and JavaScript in a split editor and see the page update in a live preview.'
  },
  wikipedia: {
    category: 'Internet',
    description: 'Search and read Wikipedia in a clean reader view without leaving the desktop.'
  },
  localai: {
    category: 'Internet',
    description: 'Chat with a language model that runs locally in the browser, with no server in the middle.'
  },
  youtube: {
    category: 'Internet',
    description: 'Search YouTube and watch videos in a dedicated viewer with a focused layout.'
  },
  share: {
    category: 'Internet',
    description: 'Send files directly between two browsers using a peer-to-peer WebRTC connection.'
  },
  browser: {
    category: 'Internet',
    description: 'Browse real websites in tabs through a WISP or Bare relay, with a proxied viewport, URL rewriting and isolated storage.'
  }
});

export const CATEGORIES = Object.freeze([
  'All', 'System', 'Productivity', 'Utilities', 'Media', 'Development', 'Internet'
]);

export function metaFor(app) {
  const meta = APP_META[app.id] || {};
  return {
    category: meta.category || 'Other',
    description: meta.description || 'An app for OS-XVI.'
  };
}
