/* ============================================================
   Notepad — a rugged text editor built on the shared BigFile engine.

   Two editing paths, picked by size:

     · small  (<= 4 MB)  native <textarea>. Fast, native undo, word wrap.
     · big    (>  4 MB)  virtualized editor + LargeTextDoc piece table.
                         The file bytes live in one ArrayBuffer, the
                         line starts in a Uint32Array, and only the
                         visible ~60 lines are decoded per frame.

   Big mode still edits. Typing touches only the line(s) under the
   caret: the original file stays as Blob slices, and edited runs are
   held as strings. Saving composes a Blob from both, so a 1 GB file
   is never turned into one JavaScript string.

   If the 1 GB byte buffer cannot be allocated, the app falls back to
   a read-only streaming index instead of failing. If a file has
   enormous single lines or is UTF-16, big mode is opened read-only
   (saving would otherwise have to re-encode the whole file).

   Scrolling: browsers cap element height (~33 million px). Above
   that, the scrollbar is proportionally mapped to lines, with the
   visible rows still drawn at full, readable line height.
   ============================================================ */

import * as vfs from '../core/vfs.js';
import * as dialogs from '../core/dialogs.js';
import { iconHTML } from '../core/icons.js';
import { baseName, formatBytes, parentPath } from '../core/util.js';
import { BigFile } from '../core/bigfile.js';
import { LargeTextDoc } from '../core/large-text.js';
import { openWindow } from '../core/wm.js';

const SMALL_MAX = 4 * 1024 * 1024;          // native textarea limit
const OPEN_MAX = 1024 * 1024 * 1024;        // 1 GB product limit
const MAX_SCROLL_HEIGHT = 8_000_000;        // safe across browsers
const MAX_CANVAS_WIDTH = 6_000_000;
const MAX_RENDER_LINE = 200_000;            // display clipping only
const MAX_INSERT = 32 * 1024 * 1024;        // one paste/insert
const FONT_MIN = 10;
const FONT_MAX = 32;
const TAB = 4;
const PAD_LEFT = 12;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const isAbort = (err) => err && (err.name === 'AbortError' || /abort|cancel/i.test(err.message || ''));

function countNewlines(text) {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

function looksBinaryBytes(bytes) {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return false;
  let odd = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32)) odd++;
  }
  return odd > bytes.length * 0.05;
}

async function blobLooksBinary(blob) {
  const bytes = new Uint8Array(await blob.slice(0, Math.min(8192, blob.size)).arrayBuffer());
  return looksBinaryBytes(bytes);
}

function wordBounds(text, col) {
  const isWord = (ch) => /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
  let a = col;
  let b = col;
  while (a > 0 && isWord(text[a - 1])) a--;
  while (b < text.length && isWord(text[b])) b++;
  if (a === b) {
    if (b < text.length) b++;
    else if (a > 0) a--;
  }
  return [a, b];
}

export const notepadApp = {
  id: 'notepad',
  name: 'Notepad',
  icon: 'notepad',
  defaultSize: [760, 560],

  async launch(body, args, ctx) {
    let currentPath = args.path || null;
    let mode = 'small';
    let savedText = '';
    let readOnly = false;
    let readOnlyReason = '';
    let fontSize = 13;
    let lineHeight = 20;
    let charWidth = 8;
    let wrap = true;
    let baseStat = null;
    let big = null;
    let doc = null;
    let stream = false;
    let loadSeq = 0;
    let loadController = null;
    let saveController = null;
    let loading = false;
    let saving = false;
    let externalChanged = false;
    let infoTimer = 0;
    let smallRaf = 0;
    let renderRaf = 0;
    let renderTimer = 0;
    let renderSeq = 0;
    let findSeq = 0;
    let matchCase = false;
    let composing = false;
    let dragging = false;
    let topLineFloat = 0;
    let scrollHeightPx = 0;
    let scaled = false;
    let selAnchor = { line: 0, col: 0 };
    let selFocus = { line: 0, col: 0 };
    let goalCol = 0;
    let rowsPool = [];
    let gutterPool = [];
    let selPool = [];
    let resizeObserver = null;
    let resizeTimer = 0;

    body.innerHTML = [
      '<div class="np-app">',
      '  <div class="app-toolbar">',
      '    <button class="toolbar-btn btn-save" disabled>' + iconHTML('file-text', 14) + ' Save</button>',
      '    <button class="toolbar-btn btn-save-as">Save As</button>',
      '    <button class="toolbar-btn btn-reload" title="Reload from disk">Reload</button>',
      '    <div class="toolbar-sep"></div>',
      '    <button class="toolbar-btn btn-undo" title="Undo (Ctrl+Z)">Undo</button>',
      '    <button class="toolbar-btn btn-redo" title="Redo (Ctrl+Y)">Redo</button>',
      '    <div class="toolbar-sep"></div>',
      '    <button class="toolbar-btn btn-find" title="Find (Ctrl+F)">Find</button>',
      '    <button class="toolbar-btn btn-goto" title="Go to line (Ctrl+G)">Go to</button>',
      '    <div class="toolbar-sep"></div>',
      '    <button class="toolbar-btn btn-wrap" aria-pressed="true" title="Toggle word wrap">Wrap</button>',
      '    <button class="toolbar-btn btn-zoom-out" title="Zoom out" aria-label="Zoom out">-</button>',
      '    <button class="toolbar-btn btn-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>',
      '    <div class="np-toolbar-note"></div>',
      '  </div>',
      '',
      '  <div class="np-main">',
      '    <div class="np-find" hidden>',
      '      <input class="np-find-input" type="text" placeholder="Find" aria-label="Find text" spellcheck="false">',
      '      <span class="np-find-count"></span>',
      '      <button class="toolbar-btn np-find-prev" title="Previous match (Shift+Enter)">Prev</button>',
      '      <button class="toolbar-btn np-find-next" title="Next match (Enter)">Next</button>',
      '      <button class="toolbar-btn np-find-case" aria-pressed="false" title="Match case">Aa</button>',
      '      <button class="toolbar-btn np-find-close" title="Close find">x</button>',
      '    </div>',
      '',
      '    <textarea class="app-textarea np-editor" spellcheck="false" placeholder="Type here..."></textarea>',
      '',
      '    <div class="np-big" hidden>',
      '      <div class="np-gutter" aria-hidden="true"></div>',
      '      <div class="np-view">',
      '        <div class="np-scroll" tabindex="0">',
      '          <div class="np-spacer"></div>',
      '        </div>',
      '        <div class="np-overlay" aria-hidden="true">',
      '          <div class="np-sel-layer"></div>',
      '          <div class="np-rows"></div>',
      '          <div class="np-caret"></div>',
      '        </div>',
      '        <textarea class="np-proxy" aria-label="Editor input" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>',
      '      </div>',
      '      <div class="np-loading" hidden>',
      '        <div class="np-loading-title">Opening file...</div>',
      '        <div class="np-loading-text">Preparing...</div>',
      '        <div class="np-loading-bar"><div class="np-loading-fill"></div></div>',
      '        <button class="app-btn np-loading-cancel">Cancel</button>',
      '      </div>',
      '    </div>',
      '  </div>',
      '',
      '  <div class="app-statusbar">',
      '    <div class="sb-cell grow sb-info">Ready</div>',
      '    <div class="sb-cell sb-mode" hidden></div>',
      '    <div class="sb-cell sb-cursor">Ln 1, Col 1</div>',
      '    <div class="sb-cell sb-lines"></div>',
      '  </div>',
      '</div>'
    ].join('\n');

    const q = (sel) => body.querySelector(sel);
    const editor = q('.np-editor');
    const bigEl = q('.np-big');
    const scroller = q('.np-scroll');
    const spacer = q('.np-spacer');
    const overlayEl = q('.np-overlay');
    const rowsEl = q('.np-rows');
    const gutterEl = q('.np-gutter');
    const selLayer = q('.np-sel-layer');
    const caretEl = q('.np-caret');
    const proxy = q('.np-proxy');
    const loadingEl = q('.np-loading');
    const loadingTitle = q('.np-loading-title');
    const loadingText = q('.np-loading-text');
    const loadingFill = q('.np-loading-fill');
    const findBar = q('.np-find');
    const findInput = q('.np-find-input');
    const findCount = q('.np-find-count');
    const btnSave = q('.btn-save');
    const btnSaveAs = q('.btn-save-as');
    const btnReload = q('.btn-reload');
    const btnUndo = q('.btn-undo');
    const btnRedo = q('.btn-redo');
    const btnWrap = q('.btn-wrap');
    const btnFind = q('.btn-find');
    const btnGoto = q('.btn-goto');
    const btnZoomIn = q('.btn-zoom-in');
    const btnZoomOut = q('.btn-zoom-out');
    const elInfo = q('.sb-info');
    const elMode = q('.sb-mode');
    const elCursor = q('.sb-cursor');
    const elLines = q('.sb-lines');
    const toolbarNote = q('.np-toolbar-note');

    // ---------- Small helpers ----------

    function fileName() { return currentPath ? baseName(currentPath) : 'Untitled'; }

    function isDirty() {
      if (mode === 'small') return editor.value !== savedText;
      return !!(doc && doc.dirty);
    }

    function defaultInfo() {
      if (readOnly) return readOnlyReason || 'Read-only';
      if (isDirty()) return 'Modified';
      return currentPath ? 'Ready' : 'New file';
    }

    function setInfo(text, ms) {
      clearTimeout(infoTimer);
      elInfo.textContent = text;
      if (ms) {
        infoTimer = setTimeout(() => {
          infoTimer = 0;
          elInfo.textContent = defaultInfo();
        }, ms);
      }
    }

    function updateTitle() {
      ctx.setTitle(fileName() + (isDirty() ? '*' : '') + ' - Notepad');
    }

    function getLineCount() {
      if (mode === 'small') return countNewlines(editor.value) + 1;
      if (doc) return doc.lineCount;
      if (big) return big.lineCount;
      return 1;
    }

    function getLineText(line) {
      if (!doc) return '';
      return doc.getLine(line);
    }

    function refreshChrome() {
      const dirty = isDirty();
      btnSave.disabled = readOnly || (!dirty && !!currentPath);
      btnSaveAs.disabled = readOnly;
      btnWrap.disabled = mode === 'big';
      if (mode === 'big') {
        btnUndo.disabled = readOnly || !doc || !doc.canUndo;
        btnRedo.disabled = readOnly || !doc || !doc.canRedo;
      } else {
        btnUndo.disabled = readOnly;
        btnRedo.disabled = readOnly;
      }
      updateTitle();
      updateStatus();
    }

    function updateStatus() {
      const count = getLineCount();
      let cursorText = 'Ln 1, Col 1';
      if (mode === 'small') {
        const pos = editor.selectionStart || 0;
        const before = editor.value.slice(0, pos);
        const line = countNewlines(before) + 1;
        const lastNl = before.lastIndexOf('\n');
        cursorText = 'Ln ' + line + ', Col ' + (pos - lastNl);
      } else if (doc) {
        const hasSel = selAnchor.line !== selFocus.line || selAnchor.col !== selFocus.col;
        cursorText = 'Ln ' + (selFocus.line + 1) + ', Col ' + (selFocus.col + 1) + (hasSel ? ' (sel)' : '');
      } else if (big) {
        cursorText = 'Ln ' + (Math.floor(topLineFloat) + 1);
      }
      elCursor.textContent = cursorText;

      let sizeText = '';
      if (mode === 'small') sizeText = editor.value.length.toLocaleString() + ' chars';
      else if (baseStat) sizeText = formatBytes(baseStat.size);
      else if (big) sizeText = formatBytes(big.size);
      elLines.textContent = count.toLocaleString() + ' lines' + (sizeText ? ' - ' + sizeText : '') + (scaled ? ' - scaled' : '');

      if (readOnly) {
        elMode.hidden = false;
        elMode.textContent = 'Read-only';
      } else if (mode === 'big') {
        elMode.hidden = false;
        elMode.textContent = scaled ? 'Virtual - scaled' : 'Virtual';
      } else {
        elMode.hidden = true;
      }
    }

    function disposeDoc() {
      if (doc) { try { doc.dispose(); } catch { /* ignore */ } doc = null; }
      if (big) { try { big.dispose(); } catch { /* ignore */ } big = null; }
      stream = false;
      rowsPool = [];
      gutterPool = [];
      selPool = [];
      rowsEl.textContent = '';
      gutterEl.textContent = '';
      selLayer.textContent = '';
    }

    // ---------- Font / metrics ----------

    function measureChar() {
      if (bigEl.hidden) return;
      const probe = document.createElement('span');
      probe.className = 'np-measure';
      probe.textContent = '00000000000000000000';
      probe.style.fontSize = fontSize + 'px';
      bigEl.appendChild(probe);
      const w = probe.getBoundingClientRect().width / 20;
      probe.remove();
      charWidth = w > 2 ? w : Math.max(6, fontSize * 0.6);
    }

    function applyFont() {
      lineHeight = Math.max(14, Math.round(fontSize * 1.55));
      bigEl.style.setProperty('--np-font-size', fontSize + 'px');
      bigEl.style.setProperty('--np-line-height', lineHeight + 'px');
      editor.style.fontSize = fontSize + 'px';
      editor.style.lineHeight = Math.round(fontSize * 1.5) + 'px';
      if (mode === 'big') {
        measureChar();
        layout();
        ensureVisible(selFocus.line, selFocus.col);
        scheduleRender();
      }
    }

    function layout() {
      if (mode !== 'big' || !big) return;
      const count = Math.max(1, getLineCount());
      const totalHeight = count * lineHeight;
      scrollHeightPx = Math.min(MAX_SCROLL_HEIGHT, Math.max(lineHeight, totalHeight));
      scaled = totalHeight > scrollHeightPx + 2;
      spacer.style.height = scrollHeightPx + 'px';
      const maxLineBytes = doc ? doc.maxLineLength : big.maxLineBytes;
      const contentWidth = PAD_LEFT + 32 + Math.min(MAX_RENDER_LINE, Math.max(80, maxLineBytes)) * charWidth;
      spacer.style.width = Math.max(scroller.clientWidth, Math.min(MAX_CANVAS_WIDTH, contentWidth)) + 'px';
      const digits = String(count).length;
      gutterEl.style.width = (digits * charWidth + 22) + 'px';
      syncOverlayInsets();
      updateStatus();
    }

    // The rows and caret are painted in an overlay above the scroller, not
    // inside it. Without this inset the overlay also covers the native
    // scrollbars, so rows can be painted over the bottom bar and the last
    // line gets visibly clipped at the end of the file.
    function syncOverlayInsets() {
      if (mode !== 'big') return;
      const vbar = Math.max(0, scroller.offsetWidth - scroller.clientWidth);
      const hbar = Math.max(0, scroller.offsetHeight - scroller.clientHeight);
      overlayEl.style.right = vbar + 'px';
      overlayEl.style.bottom = hbar + 'px';
    }

    // ---------- Small mode ----------

    function applyWrap() {
      editor.style.whiteSpace = wrap ? 'pre-wrap' : 'pre';
      btnWrap.setAttribute('aria-pressed', String(wrap));
    }

    function scheduleSmallUpdate() {
      if (smallRaf) return;
      smallRaf = requestAnimationFrame(() => {
        smallRaf = 0;
        refreshChrome();
      });
    }

    function openSmall(text, path, stat, opts) {
      opts = opts || {};
      mode = 'small';
      readOnly = !!opts.readOnly;
      readOnlyReason = opts.reason || '';
      currentPath = path;
      baseStat = stat || null;
      savedText = text;
      editor.hidden = false;
      bigEl.hidden = true;
      loadingEl.hidden = true;
      findBar.hidden = true;
      editor.value = text;
      editor.readOnly = readOnly;
      editor.scrollTop = 0;
      applyWrap();
      applyFont();
      refreshChrome();
      setInfo(defaultInfo());
      if (!readOnly) {
        editor.focus();
        editor.setSelectionRange(0, 0);
      }
      updateStatus();
    }

    function updateCursorSmall() {
      const pos = editor.selectionStart || 0;
      const before = editor.value.slice(0, pos);
      const line = countNewlines(before) + 1;
      const lastNl = before.lastIndexOf('\n');
      elCursor.textContent = 'Ln ' + line + ', Col ' + (pos - lastNl);
    }

    // ---------- Big loading ----------

    function showLoading(title, text) {
      loading = true;
      loadingEl.hidden = false;
      loadingTitle.textContent = title;
      loadingText.textContent = text || 'Preparing...';
      loadingFill.style.width = '0%';
      loadingEl.querySelector('.np-loading-cancel').disabled = false;
    }

    function setLoading(text, fraction) {
      loadingText.textContent = text;
      if (typeof fraction === 'number') loadingFill.style.width = clamp(fraction, 0, 1) * 100 + '%';
    }

    function hideLoading() {
      loading = false;
      loadingEl.hidden = true;
    }

    function loadProgress(done, total, phase) {
      const pct = total ? done / total : 0;
      const label = phase === 'read' ? 'Reading' : 'Indexing';
      setLoading(label + ' ' + formatBytes(done) + ' of ' + formatBytes(total) + ' - ' + Math.round(pct * 100) + '%', pct);
    }

    async function openHex(path) {
      try {
        const win = openWindow('hexviewer', { path });
        if (win) ctx.close();
      } catch (err) {
        await dialogs.alert('Notepad', 'The Hex Analyser is not available: ' + err.message);
      }
    }

    async function openBig(path, stat, blob, seq) {
      mode = 'big';
      readOnly = false;
      readOnlyReason = '';
      stream = false;
      currentPath = path;
      baseStat = stat;
      editor.hidden = true;
      bigEl.hidden = false;
      findBar.hidden = true;
      showLoading('Opening ' + baseName(path), 'Reading ' + formatBytes(blob.size) + '...');
      applyFont();
      layout();
      proxy.value = '';
      proxy.readOnly = true;

      loadController = new AbortController();
      const signal = loadController.signal;

      let file = new BigFile(blob, { name: baseName(path) });
      try {
        await file.loadFull({ onProgress: loadProgress, signal });
      } catch (err) {
        if (isAbort(err) || seq !== loadSeq) {
          file.dispose();
          return;
        }
        console.warn('[notepad] full load failed, trying read-only index', err);
        setLoading('Not enough memory to edit - building a read-only index...', 0);
        file = new BigFile(blob, { name: baseName(path) });
        try {
          await file.loadIndexOnly({ onProgress: loadProgress, signal });
          stream = true;
          readOnly = true;
          readOnlyReason = 'Not enough memory to edit this file - read-only view.';
        } catch (err2) {
          file.dispose();
          hideLoading();
          if (seq === loadSeq) {
            await dialogs.alert('Notepad', 'Could not open this file: ' + (err2.message || err2));
            ctx.close();
          }
          return;
        }
      }

      if (seq !== loadSeq) { file.dispose(); return; }
      big = file;

      if (!stream) {
        if (big.looksBinary()) {
          const go = await dialogs.confirm('Notepad', 'This file looks like binary data. Open it in the Hex Analyser?', 'Open Hex');
          if (go) {
            hideLoading();
            big.dispose();
            big = null;
            await openHex(path);
            return;
          }
          readOnly = true;
          readOnlyReason = 'Binary data - read-only in the text editor.';
        }
        doc = new LargeTextDoc(big);
        if (big.utf16) {
          readOnly = true;
          readOnlyReason = 'UTF-16 text - read-only in the virtual editor.';
        } else if (big.maxLineBytes > 2 * 1024 * 1024) {
          readOnly = true;
          readOnlyReason = 'Extremely long lines - read-only.';
        }
      } else {
        doc = null;
      }

      hideLoading();
      proxy.readOnly = readOnly;
      selAnchor = { line: 0, col: 0 };
      selFocus = { line: 0, col: 0 };
      goalCol = 0;
      topLineFloat = 0;
      scroller.scrollTop = 0;
      scroller.scrollLeft = 0;
      measureChar();
      layout();
      refreshChrome();
      setInfo(readOnlyReason || 'File loaded.', readOnlyReason ? 0 : 2500);
      scheduleRender();
      if (!readOnly) {
        proxy.focus({ preventScroll: true });
      } else {
        scroller.focus({ preventScroll: true });
      }
      updateStatus();
    }

    async function loadPath(path) {
      if (!path) return;
      const seq = ++loadSeq;
      if (loadController) { try { loadController.abort(); } catch { /* ignore */ } loadController = null; }
      disposeDoc();
      externalChanged = false;
      readOnly = false;
      readOnlyReason = '';
      setInfo('Loading...');
      try {
        const stat = await vfs.stat(path);
        if (seq !== loadSeq) return;
        if (stat.kind !== 'file') throw new Error('Not a file.');
        if (stat.size > OPEN_MAX) {
          await dialogs.alert('Notepad', '"' + baseName(path) + '" is ' + formatBytes(stat.size) + '. Notepad can open files up to 1 GB. Use the Hex Analyser for larger files.');
          return;
        }
        const blob = await vfs.read(path);
        if (seq !== loadSeq) return;

        if (stat.size <= SMALL_MAX) {
          if (await blobLooksBinary(blob)) {
            const go = await dialogs.confirm('Notepad', 'This file looks like binary data. Open it in the Hex Analyser?', 'Open Hex');
            if (go) { await openHex(path); return; }
            const text = await blob.text();
            if (seq !== loadSeq) return;
            openSmall(text, path, stat, { readOnly: true, reason: 'Binary data - read-only.' });
            return;
          }
          const text = await blob.text();
          if (seq !== loadSeq) return;
          openSmall(text, path, stat);
          return;
        }

        bigEl.hidden = false;
        await openBig(path, stat, blob, seq);
      } catch (err) {
        if (seq !== loadSeq) return;
        hideLoading();
        await dialogs.alert('Notepad', 'Could not open the file: ' + (err.message || err));
        setInfo('Could not open file.');
      }
    }

    // ---------- Big rendering ----------

    function computeScroll() {
      const height = scroller.clientHeight;
      const count = Math.max(1, getLineCount());
      const visible = Math.max(1, Math.ceil(height / lineHeight));
      // maxTop must use the number of *whole* rows that fit. Using the
      // rounded-up count leaves the final line half hidden behind the
      // horizontal scrollbar / viewport edge when scrolled to the end.
      const fullVisible = Math.max(1, Math.floor(height / lineHeight));
      const maxTop = Math.max(0, count - fullVisible);
      const maxScroll = Math.max(0, scrollHeightPx - height);
      let tf = maxScroll > 0 ? (scroller.scrollTop / maxScroll) * maxTop : 0;
      tf = clamp(tf, 0, maxTop);
      return { height, count, visible, maxTop, maxScroll, tf };
    }

    function visualX(text, col) {
      let cells = 0;
      const limit = Math.min(col, text.length, MAX_RENDER_LINE);
      for (let i = 0; i < limit; i++) {
        if (text.charCodeAt(i) === 9) cells += TAB - (cells % TAB);
        else cells++;
      }
      if (col > limit) cells += col - limit;
      return cells * charWidth;
    }

    function columnAtX(text, x) {
      const limit = Math.min(text.length, MAX_RENDER_LINE);
      let cells = 0;
      const target = x / charWidth;
      for (let i = 0; i < limit; i++) {
        const w = text.charCodeAt(i) === 9 ? TAB - (cells % TAB) : 1;
        if (cells + w / 2 >= target) return i;
        cells += w;
      }
      return limit;
    }

    // Clicking must follow the glyphs the browser actually painted. The old
    // columnAtX() model is fine for plain ASCII but drifts on CJK, emoji,
    // combining marks and some fallback fonts. Visible rows are real DOM text,
    // so use Range geometry to resolve the exact caret boundary.
    function rowForLine(line) {
      const key = String(line);
      for (let i = 0; i < rowsPool.length; i++) {
        const row = rowsPool[i];
        if (!row.hidden && row.dataset.line === key) return row;
      }
      return null;
    }

    function rowTextNode(row) {
      const node = row && row.firstChild;
      return node && node.nodeType === 3 ? node : null;
    }

    function rowBoundaries(row, node) {
      const text = node.data;
      if (row.__npBoundText === text && row.__npBounds) return row.__npBounds;
      let bounds;
      // Fast path: every code unit is its own grapheme. This covers ASCII,
      // Latin, CJK and most ordinary prose without invoking a segmenter.
      if (!/[\p{M}\u200D\uFE0F\uD800-\uDFFF]/u.test(text)) {
        bounds = new Array(text.length + 1);
        for (let i = 0; i <= text.length; i++) bounds[i] = i;
      } else if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
        bounds = [0];
        for (const part of seg.segment(text)) bounds.push(part.index + part.segment.length);
      } else {
        bounds = [0];
        for (let i = 0; i < text.length;) {
          const cp = text.codePointAt(i);
          i += cp > 0xFFFF ? 2 : 1;
          bounds.push(i);
        }
      }
      if (bounds[bounds.length - 1] !== text.length) bounds.push(text.length);
      row.__npBoundText = text;
      row.__npBounds = bounds;
      return bounds;
    }

    function caretXAt(node, col) {
      const range = document.createRange();
      range.setStart(node, clamp(col, 0, node.length));
      range.collapse(true);
      return range.getBoundingClientRect().left;
    }

    function columnFromRowX(row, clientX) {
      const node = rowTextNode(row);
      if (!node) return 0;
      const bounds = rowBoundaries(row, node);
      if (bounds.length <= 1) return 0;
      let lo = 0;
      let hi = bounds.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (caretXAt(node, bounds[mid]) < clientX) lo = mid + 1;
        else hi = mid;
      }
      if (lo === 0) return bounds[0];
      const prev = bounds[lo - 1];
      const cur = bounds[lo];
      const px = caretXAt(node, prev);
      const cx = caretXAt(node, cur);
      return Math.abs(clientX - px) <= Math.abs(cx - clientX) ? prev : cur;
    }

    function selectionXRange(row, c1, c2) {
      const node = rowTextNode(row);
      const rowLeft = row.getBoundingClientRect().left;
      c1 = clamp(c1, 0, node ? node.length : 0);
      c2 = clamp(c2, c1, node ? node.length : 0);
      if (!node || c2 <= c1) {
        const x = node ? caretXAt(node, c1) - rowLeft : 0;
        return { x1: x, x2: x };
      }
      const range = document.createRange();
      range.setStart(node, c1);
      range.setEnd(node, c2);
      let left = Infinity;
      let right = -Infinity;
      for (const r of range.getClientRects()) {
        if (!r.width && !r.height) continue;
        left = Math.min(left, r.left);
        right = Math.max(right, r.right);
      }
      if (!isFinite(left)) {
        const x = caretXAt(node, c1) - rowLeft;
        return { x1: x, x2: x };
      }
      return { x1: left - rowLeft, x2: right - rowLeft };
    }

    function ensureRows(n) {
      while (rowsPool.length < n) {
        const row = document.createElement('div');
        row.className = 'np-row';
        rowsEl.appendChild(row);
        rowsPool.push(row);
      }
      for (let i = n; i < rowsPool.length; i++) rowsPool[i].hidden = true;
    }

    function ensureGutter(n) {
      while (gutterPool.length < n) {
        const row = document.createElement('div');
        row.className = 'np-gutter-row';
        gutterEl.appendChild(row);
        gutterPool.push(row);
      }
      for (let i = n; i < gutterPool.length; i++) gutterPool[i].hidden = true;
    }

    function ensureSel(n) {
      while (selPool.length < n) {
        const r = document.createElement('div');
        r.className = 'np-sel-rect';
        selLayer.appendChild(r);
        selPool.push(r);
      }
      for (let i = n; i < selPool.length; i++) selPool[i].hidden = true;
    }

    function normalizedSelection() {
      let a = selAnchor;
      let b = selFocus;
      if (a.line > b.line || (a.line === b.line && a.col > b.col)) { const t = a; a = b; b = t; }
      return { a, b };
    }

    function scheduleRender() {
      if (renderRaf || renderTimer) return;
      let done = false;
      renderRaf = requestAnimationFrame(() => {
        done = true;
        renderRaf = 0;
        clearTimeout(renderTimer);
        renderTimer = 0;
        renderNow();
      });
      // rAF is normally the right scheduler, but a background/throttled tab can
      // delay it for seconds. Keep clicks, the caret and the rows in sync even
      // then with a small timer fallback.
      renderTimer = setTimeout(() => {
        if (done) return;
        cancelAnimationFrame(renderRaf);
        renderRaf = 0;
        renderTimer = 0;
        renderNow();
      }, 120);
    }

    async function renderNow() {
      if (mode !== 'big' || !big || bigEl.hidden) return;
      const seq = ++renderSeq;
      const m = computeScroll();
      if (!m.height) return;
      topLineFloat = m.tf;
      const first = Math.max(0, Math.floor(m.tf) - 1);
      const last = Math.min(m.count, first + m.visible + 3);
      let lines;
      try {
        if (doc) lines = doc.getLines(first, last);
        else lines = await big.getLinesAsync(first, last);
      } catch (err) {
        console.error('[notepad] render failed', err);
        setInfo('Could not decode the visible lines: ' + (err.message || err), 5000);
        return;
      }
      if (seq !== renderSeq) return;

      const n = Math.min(lines.length, m.count - first);
      ensureRows(n);
      ensureGutter(n);
      rowsEl.style.transform = 'translateX(' + (PAD_LEFT - scroller.scrollLeft) + 'px)';
      selLayer.style.transform = 'translateX(' + (PAD_LEFT - scroller.scrollLeft) + 'px)';

      for (let i = 0; i < n; i++) {
        const lineNo = first + i;
        const y = (lineNo - m.tf) * lineHeight;
        const raw = lines[i];
        let text = raw;
        if (text.length > MAX_RENDER_LINE) text = text.slice(0, MAX_RENDER_LINE) + ' ...';
        const row = rowsPool[i];
        row.hidden = false;
        row.dataset.line = String(lineNo);
        row.textContent = text;
        row.style.transform = 'translateY(' + y + 'px)';
        row.style.lineHeight = lineHeight + 'px';
        row.style.height = lineHeight + 'px';

        const g = gutterPool[i];
        g.hidden = false;
        g.textContent = String(lineNo + 1);
        g.style.transform = 'translateY(' + y + 'px)';
        g.style.lineHeight = lineHeight + 'px';
        g.style.height = lineHeight + 'px';
        g.classList.toggle('active', lineNo === selFocus.line);
      }

      // Selection rectangles (only the visible slice is ever built).
      let rectCount = 0;
      if (doc && !(selAnchor.line === selFocus.line && selAnchor.col === selFocus.col)) {
        const sel = normalizedSelection();
        for (let i = 0; i < n; i++) {
          const lineNo = first + i;
          if (lineNo < sel.a.line || lineNo > sel.b.line) continue;
          if (lineNo === sel.b.line && sel.b.col === 0 && sel.a.line !== sel.b.line) continue;
          const text = lines[i];
          const row = rowsPool[i];
          const shown = row ? row.textContent : text;
          let c1 = lineNo === sel.a.line ? sel.a.col : 0;
          let c2 = lineNo === sel.b.line ? sel.b.col : text.length;
          c1 = clamp(c1, 0, text.length);
          c2 = clamp(c2, 0, text.length);
          if (c2 < c1) c2 = c1;
          let x1;
          let x2;
          if (rowTextNode(row)) {
            const xs = selectionXRange(row, Math.min(c1, shown.length), Math.min(c2, shown.length));
            x1 = xs.x1;
            x2 = xs.x2;
          } else {
            x1 = visualX(text, c1);
            x2 = visualX(text, c2);
          }
          const r = selPool[rectCount++] || null;
          const rect = r || (() => {
            const d = document.createElement('div');
            d.className = 'np-sel-rect';
            selLayer.appendChild(d);
            selPool.push(d);
            return d;
          })();
          rect.hidden = false;
          rect.style.transform = 'translate(' + x1 + 'px,' + ((lineNo - m.tf) * lineHeight) + 'px)';
          rect.style.width = Math.max(2, x2 - x1) + 'px';
          rect.style.height = lineHeight + 'px';
        }
      }
      for (let i = rectCount; i < selPool.length; i++) selPool[i].hidden = true;

      // Caret.
      const caretLine = selFocus.line;
      if (doc && caretLine >= first && caretLine < first + n) {
        const text = lines[caretLine - first] || '';
        const row = rowsPool[caretLine - first];
        const shown = row ? row.textContent : text;
        const col = clamp(selFocus.col, 0, shown.length);
        const node = rowTextNode(row);
        const x = node ? caretXAt(node, col) - row.getBoundingClientRect().left : visualX(text, col);
        const y = (caretLine - m.tf) * lineHeight;
        caretEl.hidden = false;
        caretEl.style.transform = 'translate(' + (PAD_LEFT + x - scroller.scrollLeft) + 'px,' + y + 'px)';
        caretEl.style.height = lineHeight + 'px';
        const proxyX = clamp(PAD_LEFT + x - scroller.scrollLeft, 0, m.height || 1);
        const proxyY = clamp(y, 0, Math.max(0, (m.height || 1) - 2));
        proxy.style.left = proxyX + 'px';
        proxy.style.top = proxyY + 'px';
      } else {
        caretEl.hidden = true;
      }

      updateStatus();
    }

    function ensureVisible(line, col) {
      if (mode !== 'big' || !big) return;
      const m = computeScroll();
      if (!m.height) return;
      let target = m.tf;
      if (line < m.tf + 1) target = line - 1;
      else if (line > m.tf + m.visible - 2) target = line - m.visible + 2;
      target = clamp(target, 0, m.maxTop);
      if (Math.abs(target - m.tf) > 0.01 && m.maxTop > 0) {
        scroller.scrollTop = (target / m.maxTop) * m.maxScroll;
      }
      if (doc) {
        const row = rowForLine(line);
        const node = rowTextNode(row);
        const x = node
          ? caretXAt(node, Math.min(col, node.length)) - row.getBoundingClientRect().left
          : visualX(doc.getLine(line), col);
        const viewWidth = Math.max(charWidth, scroller.clientWidth - PAD_LEFT - 32);
        if (x < scroller.scrollLeft) scroller.scrollLeft = Math.max(0, x - charWidth * 4);
        else if (x > scroller.scrollLeft + viewWidth - charWidth * 2) scroller.scrollLeft = x - viewWidth + charWidth * 8;
      }
      scheduleRender();
    }

    // ---------- Big editing ----------

    function setCaret(line, col, extend, keepGoal) {
      if (!doc) return;
      line = clamp(line | 0, 0, doc.lineCount - 1);
      const len = doc.getLine(line).length;
      col = clamp(col | 0, 0, len);
      if (extend) selFocus = { line, col };
      else { selAnchor = { line, col }; selFocus = { line, col }; }
      if (!keepGoal) goalCol = col;
      ensureVisible(line, col);
      scheduleRender();
      updateStatus();
    }

    function afterEdit(pos) {
      selAnchor = { line: pos.line, col: pos.col };
      selFocus = { line: pos.line, col: pos.col };
      goalCol = pos.col;
      layout();
      ensureVisible(pos.line, pos.col);
      scheduleRender();
      refreshChrome();
      setInfo(defaultInfo());
    }

    function selectionText() {
      if (!doc || (selAnchor.line === selFocus.line && selAnchor.col === selFocus.col)) return '';
      return doc.getTextRange(selAnchor.line, selAnchor.col, selFocus.line, selFocus.col);
    }

    function insertText(text) {
      if (!doc || readOnly) return;
      if (text.length > MAX_INSERT) {
        dialogs.alert('Notepad', 'That is too much text to insert at once (' + formatBytes(text.length) + '). The limit is ' + formatBytes(MAX_INSERT) + '.');
        return;
      }
      const sel = normalizedSelection();
      const r = doc.applyReplace(sel.a.line, sel.a.col, sel.b.line, sel.b.col, text);
      afterEdit(r);
    }

    function deleteSelection() {
      if (!doc || readOnly) return false;
      if (selAnchor.line === selFocus.line && selAnchor.col === selFocus.col) return false;
      const sel = normalizedSelection();
      const r = doc.applyReplace(sel.a.line, sel.a.col, sel.b.line, sel.b.col, '');
      afterEdit(r);
      return true;
    }

    function backspace() {
      if (!doc || readOnly) return;
      if (deleteSelection()) return;
      const line = selFocus.line;
      const col = selFocus.col;
      if (col > 0) {
        afterEdit(doc.applyReplace(line, col - 1, line, col, ''));
      } else if (line > 0) {
        const prev = doc.getLine(line - 1);
        afterEdit(doc.applyReplace(line - 1, prev.length, line, 0, ''));
      }
    }

    function deleteForward() {
      if (!doc || readOnly) return;
      if (deleteSelection()) return;
      const line = selFocus.line;
      const col = selFocus.col;
      const text = doc.getLine(line);
      if (col < text.length) {
        afterEdit(doc.applyReplace(line, col, line, col + 1, ''));
      } else if (line < doc.lineCount - 1) {
        afterEdit(doc.applyReplace(line, col, line + 1, 0, ''));
      }
    }

    function undo() {
      if (readOnly) return;
      if (mode === 'small') {
        editor.focus();
        try { document.execCommand('undo'); } catch { /* ignore */ }
        scheduleSmallUpdate();
        return;
      }
      if (!doc) return;
      const r = doc.undo();
      if (!r) return;
      afterEdit(r);
      setInfo('Undo', 1200);
    }

    function redo() {
      if (readOnly) return;
      if (mode === 'small') {
        editor.focus();
        try { document.execCommand('redo'); } catch { /* ignore */ }
        scheduleSmallUpdate();
        return;
      }
      if (!doc) return;
      const r = doc.redo();
      if (!r) return;
      afterEdit(r);
      setInfo('Redo', 1200);
    }

    function selectAll() {
      if (mode === 'small') {
        editor.focus();
        editor.select();
        scheduleSmallUpdate();
        return;
      }
      if (!doc) return;
      const last = doc.lineCount - 1;
      selAnchor = { line: 0, col: 0 };
      selFocus = { line: last, col: doc.getLine(last).length };
      goalCol = selFocus.col;
      ensureVisible(0, 0);
      scheduleRender();
      updateStatus();
    }

    function moveCaret(delta, extend) {
      if (!doc) return;
      const line = clamp(selFocus.line + delta, 0, doc.lineCount - 1);
      const col = Math.min(goalCol, doc.getLine(line).length);
      setCaret(line, col, extend, true);
    }

    function moveWord(dir, extend) {
      if (!doc) return;
      let line = selFocus.line;
      let col = selFocus.col;
      const text = doc.getLine(line);
      const isWord = (ch) => /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
      if (dir < 0) {
        if (col === 0) {
          if (line === 0) return;
          line--;
          col = doc.getLine(line).length;
        } else {
          while (col > 0 && /\s/.test(text[col - 1])) col--;
          while (col > 0 && isWord(text[col - 1])) col--;
        }
      } else {
        if (col >= text.length) {
          if (line >= doc.lineCount - 1) return;
          line++;
          col = 0;
        } else {
          while (col < text.length && isWord(text[col])) col++;
          while (col < text.length && /\s/.test(text[col])) col++;
        }
      }
      setCaret(line, col, extend);
    }

    function smartHome(extend) {
      if (!doc) return;
      const line = selFocus.line;
      const text = doc.getLine(line);
      let first = 0;
      while (first < text.length && (text[first] === ' ' || text[first] === '\t')) first++;
      const target = selFocus.col === first ? 0 : first;
      setCaret(line, target, extend);
    }

    function pageMove(dir, extend) {
      if (!doc) return;
      const m = computeScroll();
      const step = Math.max(1, m.visible - 1);
      moveCaret(dir * step, extend);
    }

    function scrollReadOnly(dy) {
      scroller.scrollTop += dy;
      scheduleRender();
    }

    // ---------- Find / goto ----------

    function setFindCount(text) { findCount.textContent = text; }

    function openFind() {
      const had = findInput.value;
      let selected = '';
      if (mode === 'small') {
        selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
      } else if (doc) {
        selected = selectionText();
      }
      if (selected && selected.length <= 200 && selected.indexOf('\n') === -1) findInput.value = selected;
      findBar.hidden = false;
      findInput.focus();
      findInput.select();
      if (had && had !== findInput.value) setFindCount('');
      else if (!findInput.value) setFindCount('');
    }

    function closeFind() {
      findBar.hidden = true;
      findSeq++;
      setFindCount('');
      if (mode === 'small') editor.focus();
      else if (doc) proxy.focus({ preventScroll: true });
      else scroller.focus({ preventScroll: true });
    }

    async function getSearchLines(a, b) {
      if (doc) return doc.getLines(a, b);
      return big.getLinesAsync(a, b);
    }

    async function searchForward(needle, fromLine, fromCol, token) {
      const total = getLineCount();
      const CHUNK = 1500;
      let scanned = 0;
      for (let base = fromLine; base < total; base += CHUNK) {
        if (token !== findSeq) return null;
        const end = Math.min(total, base + CHUNK);
        const lines = await getSearchLines(base, end);
        if (token !== findSeq) return null;
        for (let i = 0; i < lines.length; i++) {
          const lineNo = base + i;
          if (lineNo < fromLine) continue;
          const hay = matchCase ? lines[i] : lines[i].toLowerCase();
          const from = lineNo === fromLine ? Math.max(0, fromCol) : 0;
          const idx = hay.indexOf(needle, from);
          if (idx !== -1) return { line: lineNo, col: idx };
          scanned++;
        }
        if (scanned > 0 && scanned % 20000 === 0) {
          setFindCount('Searching... ' + scanned.toLocaleString() + ' lines');
          await tick();
        }
      }
      return null;
    }

    async function searchBackward(needle, fromLine, fromCol, token) {
      const total = getLineCount();
      const CHUNK = 1500;
      let scanned = 0;
      for (let end = Math.min(total, fromLine + 1); end > 0; end -= CHUNK) {
        if (token !== findSeq) return null;
        const base = Math.max(0, end - CHUNK);
        const lines = await getSearchLines(base, end);
        if (token !== findSeq) return null;
        for (let i = lines.length - 1; i >= 0; i--) {
          const lineNo = base + i;
          if (lineNo > fromLine) continue;
          const hay = matchCase ? lines[i] : lines[i].toLowerCase();
          const from = lineNo === fromLine ? Math.min(Math.max(0, fromCol), hay.length) : hay.length;
          const idx = hay.lastIndexOf(needle, from);
          if (idx !== -1) return { line: lineNo, col: idx };
          scanned++;
        }
        if (scanned > 0 && scanned % 20000 === 0) {
          setFindCount('Searching... ' + scanned.toLocaleString() + ' lines');
          await tick();
        }
      }
      return null;
    }

    async function findNext(dir) {
      const term = findInput.value;
      if (!term) { setFindCount(''); return; }
      const token = ++findSeq;

      if (mode === 'small') {
        const value = editor.value;
        const hay = matchCase ? value : value.toLowerCase();
        const needle = matchCase ? term : term.toLowerCase();
        let idx = -1;
        if (dir > 0) {
          idx = hay.indexOf(needle, editor.selectionEnd);
          if (idx === -1) idx = hay.indexOf(needle, 0);
        } else {
          idx = hay.lastIndexOf(needle, Math.max(0, editor.selectionStart - 1));
          if (idx === -1) idx = hay.lastIndexOf(needle, value.length);
        }
        if (idx === -1) { setFindCount('No matches'); return; }
        editor.focus();
        editor.setSelectionRange(idx, idx + term.length);
        let n = 0;
        let p = 0;
        while ((p = hay.indexOf(needle, p)) !== -1) {
          n++;
          p += Math.max(1, needle.length);
          if (n >= 10000) break;
        }
        setFindCount(n.toLocaleString() + ' matches');
        // Bring the caret approximately into view; the browser also scrolls
        // the selection when the textarea regains focus.
        const line = countNewlines(value.slice(0, idx));
        const lh = Math.max(12, Math.round(fontSize * 1.5));
        const target = Math.max(0, (line - 3) * lh);
        if (target < editor.scrollTop || target > editor.scrollTop + editor.clientHeight - lh * 3) {
          editor.scrollTop = target;
        }
        return;
      }

      if (!big) return;
      const needle = matchCase ? term : term.toLowerCase();
      const startLine = clamp(selFocus.line, 0, getLineCount() - 1);
      const startCol = dir > 0 ? selFocus.col : Math.max(0, selAnchor.col - 1);
      setFindCount('Searching...');

      let hit = null;
      if (dir > 0) {
        hit = await searchForward(needle, startLine, startCol, token);
        if (!hit && token === findSeq) hit = await searchForward(needle, 0, 0, token);
      } else {
        hit = await searchBackward(needle, startLine, startCol, token);
        if (!hit && token === findSeq) hit = await searchBackward(needle, getLineCount() - 1, Number.MAX_SAFE_INTEGER, token);
      }
      if (token !== findSeq) return;
      if (!hit) { setFindCount('No matches'); return; }
      selAnchor = { line: hit.line, col: hit.col };
      selFocus = { line: hit.line, col: hit.col + term.length };
      goalCol = selFocus.col;
      ensureVisible(hit.line, hit.col);
      const lineText = doc ? doc.getLine(hit.line) : '';
      if (doc) selFocus.col = Math.min(selFocus.col, lineText.length);
      scheduleRender();
      updateStatus();
      setFindCount('Ln ' + (hit.line + 1) + ', Col ' + (hit.col + 1));
    }

    async function findPrev() { await findNext(-1); }

    async function gotoLine() {
      const total = getLineCount();
      const value = await dialogs.prompt('Go to Line', 'Line number (1 - ' + total.toLocaleString() + '):', String(selFocus.line + 1));
      if (value == null) return;
      const n = parseInt(value, 10);
      if (!Number.isFinite(n)) return;
      const line = clamp(n - 1, 0, total - 1);
      if (mode === 'small') {
        let idx = 0;
        for (let i = 0; i < line; i++) {
          const next = editor.value.indexOf('\n', idx);
          if (next === -1) break;
          idx = next + 1;
        }
        editor.focus();
        editor.setSelectionRange(idx, idx);
        const lh = Math.max(12, Math.round(fontSize * 1.5));
        editor.scrollTop = Math.max(0, (line - 3) * lh);
        scheduleSmallUpdate();
      } else if (doc) {
        setCaret(line, 0, false);
        ensureVisible(line, 0);
        proxy.focus({ preventScroll: true });
      } else {
        const m = computeScroll();
        const frac = m.maxTop > 0 ? line / m.maxTop : 0;
        scroller.scrollTop = frac * m.maxScroll;
        scheduleRender();
      }
    }

    // ---------- Save ----------

    async function pickSavePath() {
      const dir = currentPath ? parentPath(currentPath) : '/home/user/Documents';
      const name = currentPath ? baseName(currentPath) : 'untitled.txt';
      return dialogs.filePicker('Save As', 'save', dir, name);
    }

    async function save(explicitAs) {
      if (readOnly || saving) return false;
      let path = currentPath;
      if (explicitAs || !path) {
        path = await pickSavePath();
        if (!path) return false;
      }

      if (externalChanged && path === currentPath && !explicitAs) {
        const ok = await dialogs.confirm('File Changed', 'This file changed on disk after you opened it. Overwrite it with the editor copy?', 'Overwrite');
        if (!ok) return false;
      }

      if (mode === 'small') {
        const snapshot = editor.value;
        saving = true;
        setInfo('Saving...');
        btnSave.disabled = true;
        try {
          await vfs.write(path, snapshot);
          currentPath = path;
          savedText = snapshot;
          externalChanged = false;
          baseStat = await vfs.stat(path).catch(() => null);
          refreshChrome();
          setInfo('Saved.', 2000);
          return true;
        } catch (err) {
          refreshChrome();
          setInfo('Save failed.');
          if (String(err.message).includes('ENOSPC')) {
            await dialogs.alert('Disk Full', 'The browser storage limit has been reached. Delete some files or request more space in the File Manager.');
          } else if (!isAbort(err)) {
            await dialogs.alert('Error', 'Could not save the file: ' + err.message);
          }
          return false;
        } finally {
          saving = false;
        }
      }

      if (!doc || !big) return false;
      saving = true;
      saveController = new AbortController();
      const dlg = dialogs.progress('Saving ' + baseName(path));
      const poll = setInterval(() => { if (dlg.cancelled) saveController.abort(); }, 100);
      let closed = false;
      try {
        dlg.update('Composing ' + formatBytes(baseStat ? baseStat.size : big.size) + ' file...', 0);
        await tick();
        const revision = doc.revision;
        const state = doc.state;
        const blob = doc.toBlob();
        dlg.update('Writing ' + formatBytes(blob.size) + '...', 0);
        await vfs.write(path, blob, {
          signal: saveController.signal,
          onProgress: (done, total) => dlg.update('Writing ' + formatBytes(done) + ' of ' + formatBytes(total) + ' - ' + Math.round((done / Math.max(1, total)) * 100) + '%', done / Math.max(1, total))
        });
        dlg.close();
        closed = true;
        currentPath = path;
        if (doc.revision === revision) doc.markSaved();
        else { doc.savedRevision = revision; doc.savedState = state; }
        externalChanged = false;
        baseStat = await vfs.stat(path).catch(() => null);
        refreshChrome();
        setInfo('Saved.', 2200);
        return true;
      } catch (err) {
        if (!closed) dlg.close();
        if (isAbort(err) || dlg.cancelled) {
          setInfo('Save cancelled.', 2500);
          return false;
        }
        setInfo('Save failed.');
        if (String(err.message).includes('ENOSPC')) {
          await dialogs.alert('Disk Full', 'The browser storage limit has been reached. Delete some files or request more space in the File Manager.');
        } else {
          await dialogs.alert('Error', 'Could not save the file: ' + (err.message || err));
        }
        return false;
      } finally {
        clearInterval(poll);
        saving = false;
        saveController = null;
      }
    }

    // ---------- External changes / reload ----------

    async function checkExternal() {
      if (!currentPath || !baseStat || loading || saving) return;
      try {
        const st = await vfs.stat(currentPath);
        if (st.mtime !== baseStat.mtime || st.size !== baseStat.size) {
          externalChanged = true;
          setInfo(isDirty()
            ? 'The file changed on disk. Saving will overwrite it.'
            : 'The file changed on disk. Use Reload to see the new version.', 8000);
        } else {
          externalChanged = false;
        }
      } catch { /* file may have been deleted; leave the editor alone */ }
    }

    async function reload() {
      if (!currentPath) return;
      if (saving || loading) return;
      if (isDirty()) {
        const ok = await dialogs.confirm('Reload', 'Discard unsaved changes and reload from disk?', 'Reload');
        if (!ok) return;
      }
      await loadPath(currentPath);
    }

    // ---------- Pointer ----------

    function pointFromEvent(ev) {
      const rect = scroller.getBoundingClientRect();
      const m = computeScroll();
      const y = ev.clientY - rect.top;
      const x = ev.clientX - rect.left + scroller.scrollLeft - PAD_LEFT;
      const line = clamp(Math.floor(m.tf + y / lineHeight), 0, Math.max(0, m.count - 1));
      let col = 0;
      if (doc) {
        const row = rowForLine(line);
        if (rowTextNode(row)) {
          col = columnFromRowX(row, ev.clientX);
        } else {
          col = columnAtX(doc.getLine(line), x);
        }
      }
      return { line, col };
    }

    function overScrollbar(ev) {
      const rect = scroller.getBoundingClientRect();
      return ev.clientX - rect.left >= scroller.clientWidth || ev.clientY - rect.top >= scroller.clientHeight;
    }

    scroller.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || mode !== 'big') return;
      if (overScrollbar(e)) return;
      if (!doc) { scroller.focus({ preventScroll: true }); return; }
      const pos = pointFromEvent(e);
      if (e.shiftKey) {
        selFocus = pos;
      } else {
        selAnchor = pos;
        selFocus = pos;
      }
      goalCol = pos.col;
      dragging = true;
      try { scroller.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      proxy.focus({ preventScroll: true });
      scheduleRender();
      updateStatus();
      e.preventDefault();
    });

    scroller.addEventListener('pointermove', (e) => {
      if (!dragging || !doc) return;
      const rect = scroller.getBoundingClientRect();
      if (e.clientY < rect.top + lineHeight) scroller.scrollTop -= lineHeight * 2;
      else if (e.clientY > rect.bottom - lineHeight) scroller.scrollTop += lineHeight * 2;
      const pos = pointFromEvent(e);
      selFocus = pos;
      goalCol = pos.col;
      scheduleRender();
      updateStatus();
    });

    const endDrag = (e) => {
      dragging = false;
      try { scroller.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    scroller.addEventListener('pointerup', endDrag);
    scroller.addEventListener('pointercancel', endDrag);

    scroller.addEventListener('dblclick', (e) => {
      if (!doc) return;
      const pos = pointFromEvent(e);
      const text = doc.getLine(pos.line);
      const b = wordBounds(text, pos.col);
      selAnchor = { line: pos.line, col: b[0] };
      selFocus = { line: pos.line, col: b[1] };
      goalCol = b[1];
      proxy.focus({ preventScroll: true });
      scheduleRender();
      updateStatus();
    });

    gutterEl.addEventListener('pointerdown', (e) => {
      if (!doc || e.button !== 0) return;
      const rect = gutterEl.getBoundingClientRect();
      const m = computeScroll();
      const line = clamp(Math.floor(m.tf + (e.clientY - rect.top) / lineHeight), 0, doc.lineCount - 1);
      selAnchor = { line, col: 0 };
      selFocus = { line, col: doc.getLine(line).length };
      goalCol = selFocus.col;
      proxy.focus({ preventScroll: true });
      scheduleRender();
      updateStatus();
      e.preventDefault();
    });

    gutterEl.addEventListener('wheel', (e) => {
      scroller.scrollTop += e.deltaY;
      e.preventDefault();
    }, { passive: false });

    scroller.addEventListener('scroll', scheduleRender, { passive: true });

    // ---------- Keyboard ----------

    function onBigKey(e) {
      if (composing || e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key;

      if (!doc) {
        const page = Math.max(lineHeight, scroller.clientHeight - lineHeight * 2);
        if (k === 'ArrowDown') { e.preventDefault(); scrollReadOnly(lineHeight * 3); }
        else if (k === 'ArrowUp') { e.preventDefault(); scrollReadOnly(-lineHeight * 3); }
        else if (k === 'PageDown' || k === ' ') { e.preventDefault(); scrollReadOnly(page); }
        else if (k === 'PageUp') { e.preventDefault(); scrollReadOnly(-page); }
        else if (k === 'Home' && mod) { e.preventDefault(); scroller.scrollTop = 0; }
        else if (k === 'End' && mod) { e.preventDefault(); scroller.scrollTop = scroller.scrollHeight; }
        return;
      }

      if (mod) {
        const low = k.toLowerCase();
        if (low === 's') { e.preventDefault(); save(e.shiftKey); return; }
        if (low === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
        if (low === 'y') { e.preventDefault(); redo(); return; }
        if (low === 'f') { e.preventDefault(); openFind(); return; }
        if (low === 'g') { e.preventDefault(); gotoLine(); return; }
        if (low === 'a') { e.preventDefault(); selectAll(); return; }
        if (k === 'Home') { e.preventDefault(); setCaret(0, 0, e.shiftKey); return; }
        if (k === 'End') {
          e.preventDefault();
          const last = doc.lineCount - 1;
          setCaret(last, doc.getLine(last).length, e.shiftKey);
          return;
        }
        if (k === 'ArrowLeft') { e.preventDefault(); moveWord(-1, e.shiftKey); return; }
        if (k === 'ArrowRight') { e.preventDefault(); moveWord(1, e.shiftKey); return; }
        if (k === '=' || k === '+') { e.preventDefault(); zoom(2); return; }
        if (k === '-') { e.preventDefault(); zoom(-2); return; }
        return;
      }

      if (k === 'ArrowLeft') {
        e.preventDefault();
        if (!e.shiftKey && !(selAnchor.line === selFocus.line && selAnchor.col === selFocus.col)) {
          const sel = normalizedSelection();
          setCaret(sel.a.line, sel.a.col, false);
        } else if (selFocus.col > 0) setCaret(selFocus.line, selFocus.col - 1, e.shiftKey);
        else if (selFocus.line > 0) {
          const prev = selFocus.line - 1;
          setCaret(prev, doc.getLine(prev).length, e.shiftKey);
        }
        return;
      }
      if (k === 'ArrowRight') {
        e.preventDefault();
        if (!e.shiftKey && !(selAnchor.line === selFocus.line && selAnchor.col === selFocus.col)) {
          const sel = normalizedSelection();
          setCaret(sel.b.line, sel.b.col, false);
        } else {
          const text = doc.getLine(selFocus.line);
          if (selFocus.col < text.length) setCaret(selFocus.line, selFocus.col + 1, e.shiftKey);
          else if (selFocus.line < doc.lineCount - 1) setCaret(selFocus.line + 1, 0, e.shiftKey);
        }
        return;
      }
      if (k === 'ArrowUp') { e.preventDefault(); moveCaret(-1, e.shiftKey); return; }
      if (k === 'ArrowDown') { e.preventDefault(); moveCaret(1, e.shiftKey); return; }
      if (k === 'Home') { e.preventDefault(); smartHome(e.shiftKey); return; }
      if (k === 'End') { e.preventDefault(); setCaret(selFocus.line, doc.getLine(selFocus.line).length, e.shiftKey); return; }
      if (k === 'PageUp') { e.preventDefault(); pageMove(-1, e.shiftKey); return; }
      if (k === 'PageDown') { e.preventDefault(); pageMove(1, e.shiftKey); return; }
      if (k === 'Escape') { e.preventDefault(); if (!findBar.hidden) closeFind(); else { selAnchor = { ...selFocus }; scheduleRender(); updateStatus(); } return; }
      if (readOnly) return;
      if (k === 'Enter') {
        e.preventDefault();
        const text = doc.getLine(selFocus.line);
        const indent = (text.match(/^[\t ]*/) || [''])[0];
        insertText('\n' + indent);
        return;
      }
      if (k === 'Tab') { e.preventDefault(); insertText('\t'); return; }
      if (k === 'Backspace') { e.preventDefault(); backspace(); return; }
      if (k === 'Delete') { e.preventDefault(); deleteForward(); return; }
    }

    proxy.addEventListener('keydown', (e) => {
      if (mode !== 'big') return;
      onBigKey(e);
    });

    proxy.addEventListener('input', (e) => {
      if (mode !== 'big' || readOnly) { proxy.value = ''; return; }
      if (composing || e.isComposing) return;
      const text = proxy.value;
      proxy.value = '';
      if (text) insertText(text);
    });

    proxy.addEventListener('compositionstart', () => { composing = true; });
    proxy.addEventListener('compositionend', () => {
      composing = false;
      if (mode !== 'big' || readOnly) { proxy.value = ''; return; }
      const text = proxy.value;
      proxy.value = '';
      if (text) insertText(text);
    });

    proxy.addEventListener('paste', (e) => {
      if (mode !== 'big' || readOnly) return;
      e.preventDefault();
      const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      if (text) insertText(text);
    });

    proxy.addEventListener('copy', (e) => {
      if (mode !== 'big') return;
      const text = selectionText();
      if (!text) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', text);
    });

    proxy.addEventListener('cut', (e) => {
      if (mode !== 'big' || readOnly) return;
      const text = selectionText();
      if (!text) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', text);
      deleteSelection();
    });

    // Keep the tiny proxy focused when the user clicks the text surface.
    scroller.addEventListener('focus', () => {
      if (mode === 'big' && doc) proxy.focus({ preventScroll: true });
    });

    // ---------- Small-mode events ----------

    editor.addEventListener('input', scheduleSmallUpdate);
    editor.addEventListener('keyup', (e) => {
      if (/^(Arrow|Home|End|Page)/.test(e.key)) scheduleSmallUpdate();
    });
    editor.addEventListener('click', scheduleSmallUpdate);
    editor.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) {
        if (e.key === 'Tab') {
          e.preventDefault();
          const s = editor.selectionStart;
          const en = editor.selectionEnd;
          const v = editor.value;
          editor.value = v.slice(0, s) + '\t' + v.slice(en);
          editor.selectionStart = editor.selectionEnd = s + 1;
          scheduleSmallUpdate();
        }
        return;
      }
      const low = e.key.toLowerCase();
      if (low === 's') { e.preventDefault(); save(e.shiftKey); }
      else if (low === 'f') { e.preventDefault(); openFind(); }
      else if (low === 'g') { e.preventDefault(); gotoLine(); }
      else if (low === 'z' || low === 'y') { scheduleSmallUpdate(); }
    });

    const onBeforeUnload = (e) => {
      if (!isDirty()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    // ---------- Toolbar ----------

    btnSave.onclick = () => save(false);
    btnSaveAs.onclick = () => save(true);
    btnReload.onclick = () => reload();
    btnUndo.onclick = () => undo();
    btnRedo.onclick = () => redo();
    btnFind.onclick = () => openFind();
    btnGoto.onclick = () => gotoLine();
    btnWrap.onclick = () => {
      if (mode === 'big') return;
      wrap = !wrap;
      applyWrap();
    };
    btnZoomIn.onclick = () => zoom(2);
    btnZoomOut.onclick = () => zoom(-2);

    q('.np-find-next').onclick = () => findNext(1);
    q('.np-find-prev').onclick = () => findNext(-1);
    q('.np-find-close').onclick = () => closeFind();
    q('.np-find-case').onclick = (e) => {
      matchCase = !matchCase;
      e.currentTarget.setAttribute('aria-pressed', String(matchCase));
      setFindCount('');
    };
    q('.np-loading-cancel').onclick = () => {
      if (loadController) {
        loadController.abort();
        setLoading('Cancelling...', 0);
        loadingEl.querySelector('.np-loading-cancel').disabled = true;
      }
    };

    findInput.addEventListener('input', () => { findSeq++; setFindCount(''); });
    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); findNext(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
    });

    // Editor shortcuts should still work while the Find field or a toolbar
    // button has focus. The hidden proxy and the small textarea handle their
    // own keys, so this listener deliberately ignores them.
    const onGlobalKey = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      if (e.target === proxy || e.target === editor) return;
      const low = e.key.toLowerCase();
      if (low === 's') { e.preventDefault(); save(e.shiftKey); }
      else if (low === 'f') { e.preventDefault(); openFind(); }
      else if (low === 'g') { e.preventDefault(); gotoLine(); }
    };
    window.addEventListener('keydown', onGlobalKey);

    function zoom(delta) {
      fontSize = clamp(fontSize + delta, FONT_MIN, FONT_MAX);
      applyFont();
      updateStatus();
    }

    // ---------- Lifecycle ----------

    ctx.onBeforeClose(async () => {
      if (saving) {
        await dialogs.alert('Notepad', 'A save is still in progress. Please wait for it to finish.');
        return false;
      }
      if (loading && loadController) {
        loadController.abort();
        return true;
      }
      if (!isDirty()) return true;
      return dialogs.confirm('Unsaved Changes', 'You have unsaved changes. Discard them and close?', 'Discard');
    });

    ctx.onFocus(() => {
      if (mode === 'small') {
        if (!readOnly) editor.focus({ preventScroll: true });
      } else if (mode === 'big') {
        if (doc) proxy.focus({ preventScroll: true });
        else scroller.focus({ preventScroll: true });
      }
      checkExternal();
    });

    ctx.onCleanup(() => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('keydown', onGlobalKey);
      clearTimeout(infoTimer);
      clearTimeout(resizeTimer);
      clearTimeout(renderTimer);
      if (resizeObserver) { try { resizeObserver.disconnect(); } catch { /* ignore */ } }
      cancelAnimationFrame(smallRaf);
      cancelAnimationFrame(renderRaf);
      if (loadController) { try { loadController.abort(); } catch { /* ignore */ } }
      if (saveController) { try { saveController.abort(); } catch { /* ignore */ } }
      if (doc) { try { doc.dispose(); } catch { /* ignore */ } }
      if (big) { try { big.dispose(); } catch { /* ignore */ } }
    });

    // ---------- Init ----------

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (mode !== 'big' || !big) return;
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (mode !== 'big' || !big) return;
          layout();
          scheduleRender();
        }, 30);
      });
      resizeObserver.observe(scroller);
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        if (mode === 'big' && big && bigEl.isConnected) {
          measureChar();
          layout();
          scheduleRender();
        }
      });
    }

    applyFont();
    applyWrap();
    if (currentPath) await loadPath(currentPath);
    else {
      openSmall('', null, null);
      setInfo('New file');
    }
  }
};
