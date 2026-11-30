/* ============================================================
   HEX ANALYSER
   A read-only byte inspector for executables and any other file.

   The file is never copied into a giant string. Visible rows are
   read as 16-byte slices from the Blob (or from a resident
   ArrayBuffer when one exists), exactly like the notepad reads
   only the visible lines. This keeps a 1 GB executable responsive.

   Tools: PE header / section map, RVA to file-offset conversion,
   per-section entropy, byte selection with LE/BE numbers, hex or
   text search, and printable string extraction.
   ============================================================ */

import * as vfs from '../core/vfs.js';
import * as dialogs from '../core/dialogs.js';
import { iconHTML } from '../core/icons.js';
import { esc, baseName, parentPath, formatBytes, formatDate, joinPath } from '../core/util.js';
import { BigFile } from '../core/bigfile.js';
import { hasPaths, hasFiles, readDragPaths, filesFromDrop } from '../core/dnd.js';

const ROW_BYTES = 16;
const MAX_SCROLL_HEIGHT = 8000000;
const READ_CHUNK = 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const SAMPLE_BYTES = 256 * 1024;
const COPY_MAX = 256 * 1024;
const MIN_STRING = 5;
const MAX_STRINGS = 2000;
const MAX_STRING_LEN = 240;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const hex2 = (b) => (b < 16 ? '0' : '') + b.toString(16).toUpperCase();
const hexN = (n, width) => (n >>> 0).toString(16).toUpperCase().padStart(width, '0');
const dec = (n) => Number(n).toLocaleString();
const isPrint = (b) => b >= 32 && b <= 126;
const asciiByte = (b) => (b === 32 ? ' ' : isPrint(b) ? String.fromCharCode(b) : '.');

function escapeHtmlChar(b) {
  if (b === 38) return '&amp;';
  if (b === 60) return '&lt;';
  if (b === 62) return '&gt;';
  if (b === 34) return '&quot;';
  if (b === 32) return '&#160;';
  return asciiByte(b);
}

function u16(b, o) { return (b[o] | (b[o + 1] << 8)) & 0xffff; }
function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
function i8(b, o) { const v = b[o]; return v > 127 ? v - 256 : v; }
function i16(b, o) { const v = u16(b, o); return v > 32767 ? v - 65536 : v; }
function i32(b, o) { return u32(b, o) | 0; }
function u64(b, o) {
  if (!b || o + 8 > b.length) return null;
  return new DataView(b.buffer, b.byteOffset + o, 8).getBigUint64(0, true);
}
function i64(b, o) {
  if (!b || o + 8 > b.length) return null;
  return new DataView(b.buffer, b.byteOffset + o, 8).getBigInt64(0, true);
}
function f32(b, o) {
  if (!b || o + 4 > b.length) return null;
  return new DataView(b.buffer, b.byteOffset + o, 4).getFloat32(0, true);
}
function f64(b, o) {
  if (!b || o + 8 > b.length) return null;
  return new DataView(b.buffer, b.byteOffset + o, 8).getFloat64(0, true);
}
function be16(b, o) { return b && o + 2 <= b.length ? (b[o] << 8) | b[o + 1] : null; }
function be32(b, o) { return b && o + 4 <= b.length ? ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0 : null; }

function numOrDash(v, width) {
  if (v === null || v === undefined) return '-';
  if (typeof v === 'bigint') return '0x' + v.toString(16).toUpperCase().padStart(width || 16, '0') + ' (' + v.toString() + ')';
  return '0x' + (v >>> 0).toString(16).toUpperCase().padStart(width || 8, '0') + ' (' + dec(v) + ')';
}

function entropyOf(bytes) {
  if (!bytes || !bytes.length) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < bytes.length; i++) counts[bytes[i]]++;
  let h = 0;
  const n = bytes.length;
  for (let i = 0; i < 256; i++) {
    if (!counts[i]) continue;
    const p = counts[i] / n;
    h -= p * Math.log2(p);
  }
  return h;
}

const MACHINES = {
  0x014c: 'x86 (i386)', 0x8664: 'x86-64 (AMD64)', 0xaa64: 'ARM64',
  0x01c0: 'ARM', 0x01c4: 'ARMv7 (Thumb-2)', 0x0200: 'Itanium',
  0x0166: 'MIPS R4000', 0x01f0: 'PowerPC', 0x5032: 'RISC-V 32', 0x5064: 'RISC-V 64'
};
const SUBSYSTEMS = {
  1: 'Native', 2: 'Windows GUI', 3: 'Windows console', 5: 'OS/2 console',
  7: 'POSIX console', 9: 'Windows CE', 10: 'EFI application', 11: 'EFI boot driver',
  12: 'EFI runtime driver', 13: 'EFI ROM', 14: 'Xbox', 16: 'Windows boot application'
};
const DIR_NAMES = ['Export', 'Import', 'Resource', 'Exception', 'Security', 'Reloc', 'Debug', 'Architecture', 'Global ptr', 'TLS', 'Load config', 'Bound import', 'IAT', 'Delay import', 'CLR', 'Reserved'];

function machineName(m) { return MACHINES[m] || ('Unknown (0x' + m.toString(16) + ')'); }

/* -------------------------------------------------------------
   Format sniffing. PE gets its own parser below; these signatures
   cover the formats a byte analyst is most likely to meet.
   ------------------------------------------------------------- */
function detectFormat(head, tail, size, pe) {
  if (pe) {
    return {
      name: (pe.is64 ? 'PE32+' : 'PE32') + ' ' + (pe.isDll ? 'DLL' : 'executable'),
      detail: machineName(pe.machine) + ', ' + pe.sections.length + ' section' + (pe.sections.length === 1 ? '' : 's'),
      sig: 0,
      magic: 'MZ / PE'
    };
  }
  const has = (o, arr) => {
    if (!head || o < 0 || o + arr.length > head.length) return false;
    for (let i = 0; i < arr.length; i++) if (head[o + i] !== arr[i]) return false;
    return true;
  };
  const utf8bom = has(0, [0xef, 0xbb, 0xbf]);
  const utf16le = has(0, [0xff, 0xfe]);
  const utf16be = has(0, [0xfe, 0xff]);
  if (utf8bom || utf16le || utf16be) return { name: 'Unicode text', detail: utf8bom ? 'UTF-8 with BOM' : utf16le ? 'UTF-16 little-endian' : 'UTF-16 big-endian', sig: 0, magic: utf8bom ? 'EF BB BF' : utf16le ? 'FF FE' : 'FE FF' };
  if (has(0, [0x4d, 0x5a])) return { name: 'DOS executable', detail: 'MZ header; no PE signature found in the header window', sig: 0, magic: '4D 5A' };
  if (has(0, [0x7f, 0x45, 0x4c, 0x46])) return { name: 'ELF binary', detail: head[4] === 2 ? '64-bit' : '32-bit', sig: 0, magic: '7F 45 4C 46' };
  if (has(0, [0xca, 0xfe, 0xba, 0xbe])) return { name: 'Mach-O universal / Java class', detail: 'CAFEBABE magic', sig: 0, magic: 'CA FE BA BE' };
  if (has(0, [0xcf, 0xfa, 0xed, 0xfe])) return { name: 'Mach-O 64-bit', detail: 'little-endian', sig: 0, magic: 'CF FA ED FE' };
  if (has(0, [0xce, 0xfa, 0xed, 0xfe])) return { name: 'Mach-O 32-bit', detail: 'little-endian', sig: 0, magic: 'CE FA ED FE' };
  if (has(0, [0x00, 0x61, 0x73, 0x6d])) return { name: 'WebAssembly', detail: 'WASM module', sig: 0, magic: '00 61 73 6D' };
  if (has(0, [0x50, 0x4b, 0x03, 0x04])) return { name: 'ZIP / JAR / APK', detail: 'PKZIP local file header', sig: 0, magic: '50 4B 03 04' };
  if (has(0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return { name: 'RAR archive', detail: 'RAR 4 signature', sig: 0, magic: '52 61 72 21 1A 07' };
  if (has(0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return { name: '7-Zip archive', detail: '7z signature', sig: 0, magic: '37 7A BC AF 27 1C' };
  if (has(0, [0x1f, 0x8b])) return { name: 'GZIP stream', detail: 'gzip compressed data', sig: 0, magic: '1F 8B' };
  if (has(0, [0x42, 0x5a, 0x68])) return { name: 'BZIP2 stream', detail: 'bzip2 compressed data', sig: 0, magic: '42 5A 68' };
  if (has(0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return { name: 'XZ stream', detail: 'xz compressed data', sig: 0, magic: 'FD 37 7A 58 5A 00' };
  if (has(0, [0x28, 0xb5, 0x2f, 0xfd])) return { name: 'Zstandard stream', detail: 'zstd compressed data', sig: 0, magic: '28 B5 2F FD' };
  if (has(0, [0x89, 0x50, 0x4e, 0x47])) return { name: 'PNG image', detail: 'PNG signature', sig: 0, magic: '89 50 4E 47' };
  if (has(0, [0xff, 0xd8, 0xff])) return { name: 'JPEG image', detail: 'JPEG SOI marker', sig: 0, magic: 'FF D8 FF' };
  if (has(0, [0x47, 0x49, 0x46, 0x38])) return { name: 'GIF image', detail: 'GIF87a / GIF89a', sig: 0, magic: '47 49 46 38' };
  if (has(0, [0x42, 0x4d])) return { name: 'BMP image', detail: 'Windows bitmap', sig: 0, magic: '42 4D' };
  if (has(0, [0x25, 0x50, 0x44, 0x46])) return { name: 'PDF document', detail: 'PDF header', sig: 0, magic: '25 50 44 46' };
  if (has(0, [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65])) return { name: 'SQLite database', detail: 'SQLite format 3', sig: 0, magic: '53 51 4C 69 74 65' };
  if (has(0, [0xd0, 0xcf, 0x11, 0xe0])) return { name: 'OLE compound file', detail: 'legacy Office / MSI container', sig: 0, magic: 'D0 CF 11 E0' };
  if (has(0, [0x49, 0x44, 0x33])) return { name: 'MP3 audio', detail: 'ID3 tag', sig: 0, magic: '49 44 33' };
  if (has(0, [0x4f, 0x67, 0x67, 0x53])) return { name: 'Ogg container', detail: 'OggS capture pattern', sig: 0, magic: '4F 67 67 53' };
  if (has(0, [0x66, 0x4c, 0x61, 0x43])) return { name: 'FLAC audio', detail: 'fLaC stream marker', sig: 0, magic: '66 4C 61 43' };
  if (has(0, [0x52, 0x49, 0x46, 0x46]) && has(8, [0x57, 0x45, 0x42, 0x50])) return { name: 'WebP image', detail: 'RIFF/WEBP', sig: 0, magic: 'RIFF..WEBP' };
  if (has(0, [0x52, 0x49, 0x46, 0x46]) && has(8, [0x57, 0x41, 0x56, 0x45])) return { name: 'WAV audio', detail: 'RIFF/WAVE', sig: 0, magic: 'RIFF..WAVE' };
  if (has(0, [0x52, 0x49, 0x46, 0x46]) && has(8, [0x41, 0x56, 0x49, 0x20])) return { name: 'AVI video', detail: 'RIFF/AVI', sig: 0, magic: 'RIFF..AVI' };
  if (has(0, [0x1a, 0x45, 0xdf, 0xa3])) return { name: 'Matroska / WebM', detail: 'EBML header', sig: 0, magic: '1A 45 DF A3' };
  if (has(4, [0x66, 0x74, 0x79, 0x70])) return { name: 'ISO base media', detail: 'MP4 / MOV / M4A', sig: 4, magic: '....ftyp' };
  if (head && head.length) {
    const n = Math.min(head.length, 4096);
    const text = new TextDecoder('utf-8', { fatal: false }).decode(head.subarray(0, n));
    const bad = (text.match(/\uFFFD/g) || []).length;
    let control = 0;
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) control++;
    }
    if (bad <= 1 && control <= text.length * 0.02) {
      if (/^#!/.test(text)) return { name: 'Script', detail: text.split(/\r?\n/)[0].slice(0, 80), sig: 0, magic: 'shebang' };
      return { name: 'Text', detail: 'Mostly printable UTF-8', sig: 0, magic: '-' };
    }
  }
  return { name: 'Unknown binary', detail: 'No known signature in the first ' + formatBytes(Math.min(size, head ? head.length : 0)), sig: -1, magic: '-' };
}

/* -------------------------------------------------------------
   PE/COFF parser. Everything is bounds-checked against the head
   window, so a truncated or malicious header cannot throw.
   ------------------------------------------------------------- */
function parsePE(head, fileSize) {
  if (!head || head.length < 64) return null;
  if (head[0] !== 0x4d || head[1] !== 0x5a) return null;
  const peOff = u32(head, 0x3c);
  if (peOff + 24 > head.length) return null;
  if (head[peOff] !== 0x50 || head[peOff + 1] !== 0x45 || head[peOff + 2] !== 0 || head[peOff + 3] !== 0) return null;
  const coff = peOff + 4;
  if (coff + 20 > head.length) return null;
  const machine = u16(head, coff);
  const numSections = u16(head, coff + 2);
  const timestamp = u32(head, coff + 4);
  const optSize = u16(head, coff + 16);
  const characteristics = u16(head, coff + 18);
  const opt = coff + 20;
  if (opt + optSize > head.length || optSize < 28) return null;
  const magic = u16(head, opt);
  const is64 = magic === 0x20b;
  if (!is64 && magic !== 0x10b) return null;
  const entryRva = u32(head, opt + 16);
  const imageBase = is64 ? u64(head, opt + 24) : BigInt(u32(head, opt + 28));
  const sectionAlign = u32(head, opt + 32);
  const fileAlign = u32(head, opt + 36);
  const sizeOfImage = u32(head, opt + 56);
  const sizeOfHeaders = u32(head, opt + 60);
  const subsystem = u16(head, opt + 68);
  const dllChars = u16(head, opt + 70);
  const numRva = u32(head, opt + (is64 ? 108 : 92));
  const dirOff = opt + (is64 ? 112 : 96);
  const secOff = opt + optSize;
  const sections = [];
  const maxSections = Math.min(numSections, 96);
  for (let i = 0; i < maxSections; i++) {
    const o = secOff + i * 40;
    if (o + 40 > head.length) break;
    let nm = '';
    for (let j = 0; j < 8; j++) { const c = head[o + j]; if (!c) break; nm += c >= 32 && c <= 126 ? String.fromCharCode(c) : '?'; }
    sections.push({
      name: nm,
      virtualSize: u32(head, o + 8),
      virtualAddress: u32(head, o + 12),
      rawSize: u32(head, o + 16),
      rawPtr: u32(head, o + 20),
      chars: u32(head, o + 36),
      entropy: null
    });
  }
  const rvaToOffset = (rva) => {
    for (const s of sections) {
      const span = Math.max(s.virtualSize, s.rawSize);
      if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
        const d = rva - s.virtualAddress;
        if (d < s.rawSize && s.rawPtr + d < fileSize) return { offset: s.rawPtr + d, section: s };
      }
    }
    return null;
  };
  const dirs = [];
  const count = Math.min(numRva, 16);
  for (let i = 0; i < count; i++) {
    const o = dirOff + i * 8;
    if (o + 8 > head.length) break;
    const rva = u32(head, o);
    const sz = u32(head, o + 4);
    if (!rva && !sz) continue;
    const mapped = i === 4 ? { offset: rva, section: null } : rvaToOffset(rva);
    dirs.push({ name: DIR_NAMES[i] || ('Dir ' + i), rva, size: sz, offset: mapped ? mapped.offset : null });
  }
  let overlayStart = 0;
  for (const s of sections) {
    if (!s.rawPtr || !s.rawSize) continue;
    const end = Math.min(fileSize, s.rawPtr + s.rawSize);
    if (end > overlayStart) overlayStart = end;
  }
  const entry = rvaToOffset(entryRva);
  return {
    peOff, machine, numSections, timestamp, is64, isDll: (characteristics & 0x2000) !== 0,
    entryRva, entryOffset: entry ? entry.offset : null,
    imageBase, sectionAlign, fileAlign, sizeOfImage, sizeOfHeaders, subsystem, dllChars,
    sections, dirs, overlayStart, overlaySize: overlayStart > 0 && overlayStart < fileSize ? fileSize - overlayStart : 0
  };
}

export const hexViewerApp = {
  id: 'hexviewer',
  name: 'Hex Analyser',
  icon: 'binary',
  defaultSize: [1040, 660],

  async launch(body, args, ctx) {
    let big = null;
    let size = 0;
    let path = args.path || null;
    let name = path ? baseName(path) : 'Untitled';
    let stat = null;
    let format = null;
    let pe = null;
    let headBytes = new Uint8Array(0);
    let fileEntropy = 0;
    let selAnchor = 0;
    let selFocus = 0;
    let fontSize = 13;
    let rowHeight = 20;
    let scrollHeightPx = 0;
    let renderRaf = 0;
    let renderTimer = 0;
    let renderSeq = 0;
    let openSeq = 0;
    let inspRaf = 0;
    let inspTimer = 0;
    let inspSeq = 0;
    let searchSeq = 0;
    let stringsSeq = 0;
    let strings = [];
    let stringsFor = null;
    let sideTab = 'info';
    let dragging = false;
    let dragAnchor = 0;
    let loadController = null;
    let disposed = false;

    const tb = (cmd, title, icon, label) =>
      '<button type="button" class="toolbar-btn" data-cmd="' + cmd + '" title="' + esc(title) + '" aria-label="' + esc(title) + '">' + iconHTML(icon, 14) + (label ? '<span>' + esc(label) + '</span>' : '') + '</button>';

    const BTN = {
      open: tb('open', 'Open a file (Ctrl+O)', 'folder', 'Open'),
      goto: tb('goto', 'Go to a byte offset (Ctrl+G)', 'target', 'Go to'),
      find: tb('find', 'Find bytes or text (Ctrl+F)', 'search', 'Find'),
      strings: tb('strings', 'Extract printable strings', 'list', 'Strings'),
      info: tb('info', 'Show file and PE details', 'info', 'Info').replace('class="toolbar-btn"', 'class="toolbar-btn hx-side-toggle"'),
      reanalyze: tb('reanalyze', 'Re-read the header and PE tables', 'refresh'),
      zoomout: tb('zoomout', 'Smaller text', 'zoom-out'),
      zoomin: tb('zoomin', 'Larger text', 'zoom-in')
    };
    const ICON_FILE = iconHTML('binary', 26);
    const ICON_LARGE = iconHTML('binary', 48);
    const ICON_PREV = iconHTML('chevron-left', 14);
    const ICON_NEXT = iconHTML('chevron-right', 14);
    const ICON_CLOSE = iconHTML('close', 14);

    body.innerHTML = `
      <div class="hx-app" tabindex="-1">
        <div class="app-toolbar hx-toolbar">
          ${BTN.open}
          ${BTN.goto}
          ${BTN.find}
          <div class="toolbar-sep"></div>
          ${BTN.strings}
          ${BTN.info}
          ${BTN.reanalyze}
          <div class="toolbar-sep"></div>
          ${BTN.zoomout}
          ${BTN.zoomin}
          <div class="hx-toolbar-note"></div>
        </div>

        <div class="hx-find" hidden>
          <select class="hx-mode" aria-label="Search type">
            <option value="hex">Hex</option>
            <option value="text">Text</option>
            <option value="utf16">UTF-16LE</option>
          </select>
          <input class="hx-find-input" type="text" spellcheck="false" placeholder="4D 5A 90 00 03 00 00 00" aria-label="Search pattern">
          <button type="button" class="toolbar-btn hx-find-prev" title="Previous match (Shift+Enter)">${ICON_PREV}</button>
          <button type="button" class="toolbar-btn hx-find-next" title="Next match (Enter)">${ICON_NEXT}</button>
          <span class="hx-find-info" aria-live="polite"></span>
          <button type="button" class="toolbar-btn hx-find-close" title="Close find">${ICON_CLOSE}</button>
        </div>

        <div class="hx-split">
          <aside class="hx-side">
            <div class="hx-side-tabs" role="tablist" aria-label="Analyser panels">
              <button type="button" class="hx-side-tab active" data-tab="info" role="tab" aria-selected="true">Info</button>
              <button type="button" class="hx-side-tab" data-tab="strings" role="tab" aria-selected="false">Strings <span class="hx-string-count"></span></button>
            </div>
            <div class="hx-side-body">
              <div class="hx-tab hx-tab-info">
                <div class="hx-file-head">
                  <div class="hx-file-icon">${ICON_FILE}</div>
                  <div class="hx-file-meta"><div class="hx-file-name">No file open</div><div class="hx-file-path"></div></div>
                </div>
                <section class="hx-sec">
                  <h4>File</h4>
                  <dl class="hx-kv hx-file-kv"></dl>
                </section>
                <section class="hx-sec">
                  <h4>Format</h4>
                  <dl class="hx-kv hx-format-kv"><div><dt>Type</dt><dd>-</dd></div></dl>
                </section>
                <section class="hx-sec hx-pe-sec" hidden>
                  <h4>PE structure</h4>
                  <div class="hx-pe-body"></div>
                </section>
                <section class="hx-sec hx-inspector">
                  <h4>Selection</h4>
                  <div class="hx-insp-head"><span class="hx-sel-range">-</span><span class="hx-insp-actions"><button type="button" class="hx-mini" data-copy="hex">Copy hex</button><button type="button" class="hx-mini" data-copy="text">Copy text</button></span></div>
                  <pre class="hx-dump">No file open.</pre>
                  <div class="hx-nums"></div>
                  <div class="hx-rva"></div>
                </section>
              </div>
              <div class="hx-tab hx-tab-strings" hidden>
                <div class="hx-strings-bar"><button type="button" class="app-btn hx-scan">Scan file</button><span class="hx-strings-hint">Printable strings, 5+ characters</span></div>
                <div class="hx-strings-list"><div class="hx-muted">Scan the file to list printable ASCII and UTF-16LE strings.</div></div>
              </div>
            </div>
          </aside>

          <section class="hx-main">
            <div class="hx-head-line"><span class="hx-off">Offset</span><span class="hx-hex"></span><span class="hx-ascii">ASCII</span></div>
            <div class="hx-view" tabindex="0" role="application" aria-label="File bytes">
              <div class="hx-scroll"><div class="hx-spacer"></div></div>
              <div class="hx-overlay"><div class="hx-rows"></div></div>
              <div class="hx-empty">
                <div class="hx-empty-icon">${ICON_LARGE}</div>
                <div class="hx-empty-title">Inspect every byte</div>
                <div class="hx-empty-text">Open an EXE, DLL, firmware dump, archive, or any file. Large files are read in slices, so they open instantly.</div>
                <button type="button" class="app-btn primary hx-empty-open">Open a file</button>
                <div class="hx-empty-drop">or drop a file here</div>
              </div>
            </div>
            <div class="app-statusbar">
              <div class="sb-cell grow hx-status-text">Ready</div>
              <div class="sb-cell hx-status-sel"></div>
              <div class="sb-cell hx-status-size"></div>
            </div>
          </section>
        </div>
      </div>`;

    const q = (s) => body.querySelector(s);
    const app = q(".hx-app");
    const scroller = q(".hx-scroll");
    const spacer = q(".hx-spacer");
    const view = q(".hx-view");
    const overlayEl = q(".hx-overlay");
    const rowsEl = q(".hx-rows");
    const emptyEl = q(".hx-empty");
    const findBar = q(".hx-find");
    const findInput = q(".hx-find-input");
    const findMode = q(".hx-mode");
    const findInfo = q(".hx-find-info");
    const statusText = q(".hx-status-text");
    const statusSel = q(".hx-status-sel");
    const statusSize = q(".hx-status-size");
    const sideBody = q(".hx-side-body");
    const fileKv = q(".hx-file-kv");
    const formatKv = q(".hx-format-kv");
    const peSec = q(".hx-pe-sec");
    const peBody = q(".hx-pe-body");
    const selRange = q(".hx-sel-range");
    const dumpEl = q(".hx-dump");
    const numsEl = q(".hx-nums");
    const rvaEl = q(".hx-rva");
    const stringsList = q(".hx-strings-list");
    const stringCount = q(".hx-string-count");
    const findPrev = q(".hx-find-prev");
    const findNext = q(".hx-find-next");
    const findClose = q(".hx-find-close");
    const toolbarNote = q(".hx-toolbar-note");

    q(".app-toolbar").addEventListener("click", (e) => {
      const b = e.target.closest("[data-cmd]");
      if (!b) return;
      const cmd = b.dataset.cmd;
      if (cmd === "open") pickOpen();
      else if (cmd === "goto") gotoOffset();
      else if (cmd === "find") toggleFind();
      else if (cmd === "strings") showStrings();
      else if (cmd === "info") {
        const open = app.classList.toggle('hx-side-open');
        b.setAttribute('aria-expanded', String(open));
        if (open) switchTab('info');
      }
      else if (cmd === "reanalyze") reanalyze();
      else if (cmd === "zoomin") setFont(fontSize + 1);
      else if (cmd === "zoomout") setFont(fontSize - 1);
    });
    q(".hx-empty-open").addEventListener("click", pickOpen);

    async function readBytes(start, len) {
      if (!big) return new Uint8Array(0);
      const a = clamp(Math.floor(start), 0, size);
      const b = clamp(a + Math.floor(len), a, size);
      if (b <= a) return new Uint8Array(0);
      if (big.bytes) return big.bytes.subarray(a, b);
      return new Uint8Array(await big.blob.slice(a, b).arrayBuffer());
    }

    // Rows live in an overlay above the native scroller. The overlay must
    // stop at the scrollbar gutters, otherwise every row covers the vertical
    // scrollbar and the browser never receives the drag on its thumb.
    function syncScrollbarInsets() {
      const vbar = Math.max(0, scroller.offsetWidth - scroller.clientWidth);
      const hbar = Math.max(0, scroller.offsetHeight - scroller.clientHeight);
      overlayEl.style.right = vbar + "px";
      overlayEl.style.bottom = hbar + "px";
    }

    function metrics() {
      // clientHeight excludes the native scrollbars. view.clientHeight
      // includes them, which made the last row render below the visible
      // area and look cut off at the end of the file.
      const vh = Math.max(rowHeight, scroller.clientHeight || view.clientHeight || 400);
      const totalRows = Math.max(1, Math.ceil(size / ROW_BYTES));
      const visible = Math.max(1, Math.ceil(vh / rowHeight));
      // Scroll to the last *whole* row, not the rounded-up row count.
      const fullVisible = Math.max(1, Math.floor(vh / rowHeight));
      const maxTop = Math.max(0, totalRows - fullVisible);
      const full = totalRows * rowHeight;
      scrollHeightPx = Math.min(full, MAX_SCROLL_HEIGHT);
      const maxScroll = Math.max(0, scrollHeightPx - vh);
      return { vh, totalRows, visible, maxTop, maxScroll };
    }

    function currentTopRow() {
      const m = metrics();
      if (!m.maxScroll) return 0;
      return clamp(Math.floor((scroller.scrollTop / m.maxScroll) * m.maxTop), 0, m.maxTop);
    }

    function scrollToOffset(offset, center) {
      if (!size) return;
      const m = metrics();
      const row = Math.floor(clamp(offset, 0, size - 1) / ROW_BYTES);
      let top = center ? row - Math.floor(m.visible / 2) : row;
      top = clamp(top, 0, m.maxTop);
      spacer.style.height = Math.max(m.vh, scrollHeightPx) + 'px';
      scroller.scrollTop = m.maxScroll ? (top / m.maxTop) * m.maxScroll : 0;
      scheduleRender();
    }

    function offsetDigits() {
      if (size <= 0x100000000) return 8;
      return Math.min(12, Math.ceil(Math.log2(size + 1) / 4));
    }

    function updateHead() {
      const digits = offsetDigits();
      app.style.setProperty('--hx-offset-ch', (digits + 2) + 'ch');
      const hexHead = [];
      for (let i = 0; i < ROW_BYTES; i++) hexHead.push('<span class="hx-hb">' + hex2(i) + '</span>');
      q('.hx-head-line .hx-hex').innerHTML = hexHead.join('');
      q('.hx-head-line .hx-off').textContent = 'Offset';
    }

    function scheduleRender() {
      if (renderRaf || renderTimer) return;
      let fired = false;
      const run = () => {
        if (fired || disposed) return;
        fired = true;
        if (renderRaf) { cancelAnimationFrame(renderRaf); renderRaf = 0; }
        if (renderTimer) { clearTimeout(renderTimer); renderTimer = 0; }
        renderRows();
      };
      renderRaf = requestAnimationFrame(run);
      renderTimer = setTimeout(run, 80);
    }

    async function renderRows() {
      if (disposed) return;
      const seq = ++renderSeq;
      const m = metrics();
      spacer.style.height = Math.max(m.vh, scrollHeightPx) + 'px';
      syncScrollbarInsets();
      if (!big || !size) { rowsEl.innerHTML = ''; return; }
      const top = currentTopRow();
      const start = top * ROW_BYTES;
      const rowsWanted = Math.min(m.visible + 1, Math.ceil((size - start) / ROW_BYTES));
      if (rowsWanted <= 0) { rowsEl.innerHTML = ''; return; }
      const bytes = await readBytes(start, rowsWanted * ROW_BYTES);
      if (seq !== renderSeq || disposed) return;
      const lo = Math.min(selAnchor, selFocus);
      const hi = Math.max(selAnchor, selFocus);
      const digits = offsetDigits();
      const out = [];
      for (let r = 0; r < rowsWanted; r++) {
        const base = start + r * ROW_BYTES;
        out.push('<div class="hx-row">');
        out.push('<span class="hx-off">' + hexN(base, digits) + '</span>');
        out.push('<span class="hx-hex">');
        for (let j = 0; j < ROW_BYTES; j++) {
          const off = base + j;
          if (off >= size) { out.push('<span class="hx-b hx-nil">  </span>'); continue; }
          const b = bytes[r * ROW_BYTES + j];
          const on = off >= lo && off <= hi;
          out.push('<span class="hx-b' + (on ? ' sel' : '') + '" data-o="' + off + '">' + hex2(b) + '</span>');
        }
        out.push('</span><span class="hx-ascii">');
        for (let j = 0; j < ROW_BYTES; j++) {
          const off = base + j;
          if (off >= size) { out.push('<span class="hx-a hx-nil"> </span>'); continue; }
          const b = bytes[r * ROW_BYTES + j];
          const on = off >= lo && off <= hi;
          out.push('<span class="hx-a' + (on ? ' sel' : '') + '" data-o="' + off + '">' + escapeHtmlChar(b) + '</span>');
        }
        out.push('</span></div>');
      }
      rowsEl.innerHTML = out.join('');
      emptyEl.hidden = true;
      updateStatus();
    }

    function selectionBounds() {
      return { lo: Math.min(selAnchor, selFocus), hi: Math.max(selAnchor, selFocus) };
    }

    function offsetRange(lo, hi) {
      const digits = offsetDigits();
      if (lo === hi) return '0x' + hexN(lo, digits);
      return '0x' + hexN(lo, digits) + ' - 0x' + hexN(hi, digits);
    }

    function paintSelection() {
      if (!big || !size) return;
      const { lo, hi } = selectionBounds();
      rowsEl.querySelectorAll('[data-o]').forEach((el) => {
        const off = Number(el.dataset.o);
        el.classList.toggle('sel', off >= lo && off <= hi);
      });
      selRange.textContent = offsetRange(lo, hi) + '  (' + dec(hi - lo + 1) + ' byte' + (hi === lo ? '' : 's') + ')';
      updateStatus();
      scheduleInspector();
    }

    function setSelection(start, end, opts = {}) {
      if (!size) return;
      selAnchor = clamp(Math.floor(start), 0, size - 1);
      selFocus = clamp(Math.floor(end), 0, size - 1);
      if (opts.keepAnchor) selAnchor = clamp(Math.floor(start), 0, size - 1);
      if (opts.scroll) scrollToOffset(selFocus, opts.center !== false);
      paintSelection();
    }

    function moveFocus(to, extend) {
      if (!size) return;
      const o = clamp(Math.floor(to), 0, size - 1);
      const { lo, hi } = selectionBounds();
      const m = metrics();
      const first = currentTopRow() * ROW_BYTES;
      const last = first + m.visible * ROW_BYTES - 1;
      if (!extend) selAnchor = o;
      selFocus = o;
      if (o < first || o > last) scrollToOffset(o, true);
      paintSelection();
    }

    function updateStatus() {
      if (!big) { statusText.textContent = 'No file open'; statusSel.textContent = ''; statusSize.textContent = ''; return; }
      const m = metrics();
      const top = currentTopRow();
      const start = top * ROW_BYTES;
      const end = Math.min(size - 1, start + m.visible * ROW_BYTES - 1);
      statusText.textContent = size ? '0x' + hexN(start, offsetDigits()) + ' - 0x' + hexN(Math.max(start, end), offsetDigits()) : 'Empty file';
      const { lo, hi } = selectionBounds();
      statusSel.textContent = size ? 'Sel ' + offsetRange(lo, hi) + ' (' + dec(hi - lo + 1) + ')' : '';
      statusSize.textContent = size ? formatBytes(size) + '  |  ' + dec(m.totalRows) + ' rows' : '0 bytes';
    }

    function scheduleInspector() {
      if (inspRaf || inspTimer) return;
      let fired = false;
      const run = () => {
        if (fired || disposed) return;
        fired = true;
        if (inspRaf) { cancelAnimationFrame(inspRaf); inspRaf = 0; }
        if (inspTimer) { clearTimeout(inspTimer); inspTimer = 0; }
        updateInspector();
      };
      inspRaf = requestAnimationFrame(run);
      inspTimer = setTimeout(run, 80);
    }

    function fmtFloat(v) {
      if (v === null || v === undefined) return '-';
      if (!Number.isFinite(v)) return String(v);
      return String(Number(v.toPrecision(8)));
    }

    async function updateInspector() {
      if (!big || !size) {
        selRange.textContent = '-';
        dumpEl.textContent = 'No file open.';
        numsEl.innerHTML = '';
        rvaEl.textContent = '';
        return;
      }
      const seq = ++inspSeq;
      const { lo, hi } = selectionBounds();
      const len = hi - lo + 1;
      const showLen = Math.min(len, 96);
      const buf = await readBytes(lo, Math.max(showLen, 8));
      if (seq !== inspSeq) return;
      const visible = buf.subarray(0, Math.min(showLen, buf.length));
      selRange.textContent = offsetRange(lo, hi) + '  (' + dec(len) + ' byte' + (len === 1 ? '' : 's') + ')';
      const parts = [];
      for (let i = 0; i < visible.length; i += 16) {
        const line = visible.subarray(i, Math.min(i + 16, visible.length));
        const hx = Array.from(line, (b) => hex2(b)).join(' ');
        const asc = Array.from(line, (b) => asciiByte(b)).join('');
        parts.push(hx.padEnd(47, ' ') + '  ' + asc);
      }
      dumpEl.textContent = parts.join('\n') + (len > visible.length ? '\n...' : '');
      const rows = [];
      const row = (a, av, b, bv) => rows.push('<div class="hx-num-row"><span>' + a + '</span><b>' + av + '</b><span>' + b + '</span><b>' + bv + '</b></div>');
      if (buf.length >= 1) row('uint8', dec(buf[0]), 'int8', dec(i8(buf, 0)));
      if (buf.length >= 2) {
        row('uint16 LE', numOrDash(u16(buf, 0), 4), 'int16 LE', dec(i16(buf, 0)));
        row('uint16 BE', numOrDash(be16(buf, 0), 4), 'uint32 BE', numOrDash(be32(buf, 0), 8));
      }
      if (buf.length >= 4) {
        row('uint32 LE', numOrDash(u32(buf, 0), 8), 'int32 LE', dec(i32(buf, 0)));
        row('float32 LE', fmtFloat(f32(buf, 0)), 'float32 BE', fmtFloat(be32(buf, 0) === null ? null : new DataView(buf.buffer, buf.byteOffset, 4).getFloat32(0, false)));
      }
      if (buf.length >= 8) {
        row('uint64 LE', numOrDash(u64(buf, 0), 16), 'int64 LE', numOrDash(i64(buf, 0), 16));
        row('float64 LE', fmtFloat(f64(buf, 0)), 'bytes left', dec(len));
      }
      numsEl.innerHTML = rows.join('');
      if (pe) {
        let sec = null;
        for (const s of pe.sections) {
          if (s.rawPtr && lo >= s.rawPtr && lo < s.rawPtr + s.rawSize) { sec = s; break; }
        }
        if (sec) {
          const rva = sec.virtualAddress + (lo - sec.rawPtr);
          rvaEl.innerHTML = 'Section <b>' + esc(sec.name || '(unnamed)') + '</b> &middot; RVA <b>0x' + hexN(rva, 8) + '</b> &middot; file offset <b>0x' + hexN(lo, offsetDigits()) + '</b>';
        } else {
          rvaEl.textContent = 'Not inside a section raw range.';
        }
      } else {
        rvaEl.textContent = '';
      }
    }

    function entClass(e) {
      return e >= 7.2 ? 'hi' : e >= 6 ? 'mid' : 'lo';
    }

    function renderInfo() {
      q('.hx-file-name').textContent = name || 'Untitled';
      q('.hx-file-path').textContent = path || (big ? 'Dropped file' : '');
      q('.hx-file-path').title = path || '';
      toolbarNote.textContent = path || name || '';
      toolbarNote.title = path || name || '';
      if (!big) {
        fileKv.innerHTML = '<div><dt>Status</dt><dd>No file open</dd></div>';
        formatKv.innerHTML = '<div><dt>Type</dt><dd>-</dd></div>';
        peSec.hidden = true;
        return;
      }
      const mtime = stat && stat.mtime ? formatDate(stat.mtime) : '-';
      fileKv.innerHTML = [
        '<div><dt>Size</dt><dd>' + dec(size) + ' bytes (' + formatBytes(size) + ')</dd></div>',
        '<div><dt>Modified</dt><dd>' + esc(mtime) + '</dd></div>',
        '<div><dt>Rows</dt><dd>' + dec(Math.ceil(size / ROW_BYTES)) + ' x 16 bytes</dd></div>',
        '<div><dt>Entropy</dt><dd><span class="hx-ent ' + entClass(fileEntropy) + '">' + (fileEntropy ? fileEntropy.toFixed(3) : '-') + '</span> <span class="hx-muted">bits/byte (sample)</span></dd></div>'
      ].join('');
      if (format) {
        formatKv.innerHTML = [
          '<div><dt>Type</dt><dd><b>' + esc(format.name) + '</b></dd></div>',
          '<div><dt>Detail</dt><dd>' + esc(format.detail || '-') + '</dd></div>',
          '<div><dt>Signature</dt><dd><code>' + esc(format.magic || '-') + '</code>' + (format.magic && format.magic !== '-' && format.magic !== '?' ? (format.sig > 0 ? ' at 0x' + hexN(format.sig, offsetDigits()) : ' at 0x0') : '') + '</dd></div>'
        ].join('');
      } else {
        formatKv.innerHTML = '<div><dt>Type</dt><dd>Analysing...</dd></div>';
      }
      peSec.hidden = !pe;
      if (pe) renderPE();
      updateHead();
      updateStatus();
    }

    function renderPE() {
      if (!pe) { peBody.innerHTML = ''; return; }
      const base = pe.imageBase ? '0x' + pe.imageBase.toString(16).toUpperCase() : '-';
      const entry = pe.entryOffset === null ? 'not mapped' : '<button type="button" class="hx-link" data-offset="' + pe.entryOffset + '">0x' + hexN(pe.entryOffset, offsetDigits()) + '</button>';
      const rows = [
        ['Machine', machineName(pe.machine)],
        ['Subsystem', SUBSYSTEMS[pe.subsystem] || ('Unknown (' + pe.subsystem + ')')],
        ['Image base', base],
        ['Entry RVA', '0x' + hexN(pe.entryRva, 8)],
        ['Entry file', entry],
        ['Image size', formatBytes(pe.sizeOfImage)],
        ['Alignment', '0x' + hexN(pe.sectionAlign, 4) + ' / 0x' + hexN(pe.fileAlign, 4)],
        ['Overlay', pe.overlaySize ? formatBytes(pe.overlaySize) + ' at 0x' + hexN(pe.overlayStart, offsetDigits()) : 'none']
      ];
      const kv = rows.map((r) => '<div><dt>' + r[0] + '</dt><dd>' + r[1] + '</dd></div>').join('');
      const secs = pe.sections.map((s) => {
        const e = s.entropy === null ? '...' : s.entropy.toFixed(2);
        const cls = s.entropy === null ? '' : entClass(s.entropy);
        return '<button type="button" class="hx-sec-row" data-offset="' + s.rawPtr + '">' +
          '<span class="hx-sec-name">' + esc(s.name || '(unnamed)') + '</span>' +
          '<span class="hx-sec-meta">RVA 0x' + hexN(s.virtualAddress, 8) + ' &middot; raw 0x' + hexN(s.rawPtr, offsetDigits()) + ' &middot; ' + formatBytes(s.rawSize) + '</span>' +
          '<span class="hx-ent ' + cls + '">H ' + e + '</span></button>';
      }).join('');
      const dirs = pe.dirs.length ? '<div class="hx-dir-title">Data directories</div>' + pe.dirs.slice(0, 8).map((d) =>
        '<div class="hx-dir"><span>' + esc(d.name) + '</span><span>RVA 0x' + hexN(d.rva, 8) + '</span><span>' + formatBytes(d.size) + '</span>' +
        (d.offset === null ? '<span class="hx-muted">unmapped</span>' : '<button type="button" class="hx-link" data-offset="' + d.offset + '">0x' + hexN(d.offset, offsetDigits()) + '</button>') + '</div>'
      ).join('') : '';
      peBody.innerHTML = '<dl class="hx-kv hx-pe-kv">' + kv + '</dl>' +
        '<div class="hx-dir-title">Sections</div><div class="hx-sec-list">' + (secs || '<div class="hx-muted">No sections parsed.</div>') + '</div>' + dirs;
    }

    async function sampleEntropyBytes(total) {
      if (!total) return new Uint8Array(0);
      if (total <= SAMPLE_BYTES) return readBytes(0, total);
      const part = Math.floor(SAMPLE_BYTES / 3);
      const mid = Math.floor((total - part) / 2);
      const a = await readBytes(0, part);
      const b = await readBytes(mid, part);
      const c = await readBytes(total - part, part);
      const out = new Uint8Array(a.length + b.length + c.length);
      out.set(a, 0); out.set(b, a.length); out.set(c, a.length + b.length);
      return out;
    }

    async function computeEntropies(token) {
      if (!big || !size) return;
      const sample = await sampleEntropyBytes(size);
      if (token !== openSeq || disposed) return;
      fileEntropy = entropyOf(sample);
      renderInfo();
      if (!pe) return;
      for (const s of pe.sections) {
        if (token !== openSeq || disposed) return;
        if (!s.rawSize) { s.entropy = 0; continue; }
        const b = await readBytes(s.rawPtr, Math.min(s.rawSize, SAMPLE_BYTES));
        if (token !== openSeq || disposed) return;
        s.entropy = entropyOf(b);
        renderPE();
        await tick();
      }
    }

    async function openBlob(blob, fileName, filePath, st, token) {
      if (token !== openSeq || disposed) return;
      try { if (big) big.dispose(); } catch {}
      big = new BigFile(blob, { name: fileName || 'Untitled' });
      size = blob.size;
      path = filePath || null;
      name = fileName || 'Untitled';
      stat = st || null;
      format = size ? null : { name: 'Empty file', detail: 'No bytes to analyse', magic: '-', sig: 0 };
      pe = null;
      headBytes = new Uint8Array(0);
      fileEntropy = 0;
      strings = [];
      stringsFor = null;
      selAnchor = 0;
      selFocus = 0;
      scroller.scrollTop = 0;
      scroller.scrollLeft = 0;
      emptyEl.hidden = size > 0;
      renderInfo();
      updateHead();
      renderStrings();
      if (ctx && ctx.setTitle) ctx.setTitle(name + ' - Hex Analyser');
      if (!size) {
        q('.hx-empty-title').textContent = 'Empty file';
        q('.hx-empty-text').textContent = 'This file has no bytes to display.';
        q('.hx-empty-open').hidden = true;
        q('.hx-empty-drop').hidden = true;
        statusText.textContent = 'Empty file'; statusSel.textContent = ''; statusSize.textContent = '0 bytes';
        renderRows(); return;
      }
      await renderRows();
      paintSelection();
      statusText.textContent = 'Reading header...';
      const first = await readBytes(0, Math.min(size, HEAD_BYTES));
      const tailLen = Math.min(4096, size);
      const tail = await readBytes(size - tailLen, tailLen);
      if (token !== openSeq || disposed) return;
      headBytes = first;
      pe = parsePE(first, size);
      format = detectFormat(first, tail, size, pe);
      renderInfo();
      statusText.textContent = 'Ready';
      computeEntropies(token);
    }

    async function openPath(p) {
      if (!p) return;
      const token = ++openSeq;
      statusText.textContent = 'Opening ' + baseName(p) + '...';
      try {
        const st = await vfs.stat(p);
        if (st.kind !== 'file') { dialogs.alert('Hex Analyser', 'That item is not a file.'); return; }
        const blob = await vfs.read(p);
        if (token !== openSeq) return;
        await openBlob(blob, baseName(p), p, st, token);
      } catch (err) {
        if (token !== openSeq) return;
        statusText.textContent = 'Could not open file';
        dialogs.alert('Hex Analyser', 'Could not open the file: ' + (err && err.message ? err.message : err));
      }
    }

    async function pickOpen() {
      const dir = path ? parentPath(path) : '/home/user';
      try {
        const p = await dialogs.filePicker('Open in Hex Analyser', 'open', dir, '');
        if (p) openPath(p);
      } catch (err) {
        dialogs.alert('Hex Analyser', 'Could not open the file picker: ' + (err && err.message ? err.message : err));
      }
    }

    async function reanalyze() {
      if (!big) { pickOpen(); return; }
      const token = ++openSeq;
      statusText.textContent = 'Re-reading header...';
      try {
        const first = await readBytes(0, Math.min(size, HEAD_BYTES));
        const tailLen = Math.min(4096, size);
        const tail = await readBytes(size - tailLen, tailLen);
        if (token !== openSeq) return;
        headBytes = first;
        pe = parsePE(first, size);
        format = detectFormat(first, tail, size, pe);
        renderInfo();
        statusText.textContent = 'Ready';
        computeEntropies(token);
      } catch (err) { statusText.textContent = 'Analysis failed'; }
    }

    function setFont(n) {
      const next = clamp(n, 11, 20);
      if (next === fontSize) return;
      const anchor = currentTopRow() * ROW_BYTES;
      fontSize = next;
      rowHeight = fontSize + 7;
      app.style.setProperty('--hx-font-size', fontSize + 'px');
      app.style.setProperty('--hx-row-h', rowHeight + 'px');
      scrollToOffset(anchor, false);
      scheduleRender();
    }

    function toggleFind(force) {
      const show = force === undefined ? findBar.hidden : !!force;
      if (!show) { searchSeq++; findInfo.textContent = ''; }
      findBar.hidden = !show;
      if (show) { findInput.focus(); findInput.select(); }
    }

    function showStrings() {
      switchTab('strings');
      if (window.matchMedia && window.matchMedia('(max-width: 620px)').matches) {
        app.classList.add('hx-side-open');
        const b = q('[data-cmd="info"]');
        if (b) b.setAttribute('aria-expanded', 'true');
      }
      if (!strings.length) scanStrings();
    }

    function closeSideOnNarrow() {
      if (!window.matchMedia || !window.matchMedia('(max-width: 620px)').matches) return;
      app.classList.remove('hx-side-open');
      const b = q('[data-cmd="info"]');
      if (b) b.setAttribute('aria-expanded', 'false');
    }

    function switchTab(tab) {
      sideTab = tab;
      body.querySelectorAll('.hx-side-tab').forEach((b) => {
        const on = b.dataset.tab === tab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      q('.hx-tab-info').hidden = tab !== 'info';
      q('.hx-tab-strings').hidden = tab !== 'strings';
    }

    sideBody.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-tab]');
      if (tab) { switchTab(tab.dataset.tab); if (tab.dataset.tab === 'strings' && !strings.length) scanStrings(); return; }
      const copy = e.target.closest('[data-copy]');
      if (copy) { copySelection(copy.dataset.copy); return; }
      const link = e.target.closest('[data-offset]');
      if (link) {
        const off = Number(link.dataset.offset);
        if (Number.isFinite(off)) { setSelection(off, off, { scroll: true }); view.focus(); closeSideOnNarrow(); }
        return;
      }
      const str = e.target.closest('.hx-str');
      if (str) {
        const off = Number(str.dataset.o);
        const len = Number(str.dataset.len);
        setSelection(off, off + Math.max(0, len - 1), { scroll: true });
        switchTab('info');
        closeSideOnNarrow();
        view.focus();
      }
    });

    q('.hx-scan').addEventListener('click', scanStrings);

    function offsetAtPoint(x, y) {
      const el = document.elementFromPoint(x, y);
      const cell = el && el.closest ? el.closest('[data-o]') : null;
      return cell ? Number(cell.dataset.o) : null;
    }

    view.addEventListener('pointerdown', (e) => {
      if (!big || !size || e.button !== 0) return;
      const cell = e.target.closest ? e.target.closest('[data-o]') : null;
      if (!cell) return;
      e.preventDefault();
      try { view.focus({ preventScroll: true }); } catch { view.focus(); }
      const off = Number(cell.dataset.o);
      if (!Number.isFinite(off)) return;
      if (e.shiftKey) {
        selFocus = off;
      } else {
        selAnchor = off;
        selFocus = off;
        dragAnchor = off;
      }
      dragging = true;
      try { view.setPointerCapture(e.pointerId); } catch {}
      paintSelection();
    });

    view.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = view.getBoundingClientRect();
      let moved = false;
      if (e.clientY < rect.top + rowHeight) { scroller.scrollTop = Math.max(0, scroller.scrollTop - rowHeight * 3); moved = true; }
      else if (e.clientY > rect.bottom - rowHeight) { scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + rowHeight * 3); moved = true; }
      if (moved) scheduleRender();
      const off = offsetAtPoint(e.clientX, e.clientY);
      if (off !== null) {
        selFocus = clamp(off, 0, size - 1);
        paintSelection();
      }
    });

    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      try { view.releasePointerCapture(e.pointerId); } catch {}
    }
    view.addEventListener('pointerup', endDrag);
    view.addEventListener('pointercancel', endDrag);

    view.addEventListener('keydown', (e) => {
      if (!big || !size) return;
      const win = view.closest('.window');
      if (win && !win.classList.contains('focused')) return;
      const m = metrics();
      const page = m.visible * ROW_BYTES;
      const rowStart = Math.floor(selFocus / ROW_BYTES) * ROW_BYTES;
      let to = selFocus;
      let handled = true;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        selAnchor = 0;
        selFocus = size - 1;
        paintSelection();
        return;
      }
      if (mod && e.key.toLowerCase() === 'c') { e.preventDefault(); copySelection('hex'); return; }
      if (mod && e.key === 'Home') to = 0;
      else if (mod && e.key === 'End') to = size - 1;
      else if (e.key === 'ArrowLeft') to = selFocus - 1;
      else if (e.key === 'ArrowRight') to = selFocus + 1;
      else if (e.key === 'ArrowUp') to = selFocus - ROW_BYTES;
      else if (e.key === 'ArrowDown') to = selFocus + ROW_BYTES;
      else if (e.key === 'PageUp') to = selFocus - page;
      else if (e.key === 'PageDown') to = selFocus + page;
      else if (e.key === 'Home') to = rowStart;
      else if (e.key === 'End') to = Math.min(size - 1, rowStart + ROW_BYTES - 1);
      else handled = false;
      if (!handled) return;
      e.preventDefault();
      moveFocus(to, e.shiftKey);
    });

    async function writeClipboard(text) {
      try { await navigator.clipboard.writeText(text); return true; } catch {}
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch { return false; }
    }

    async function copySelection(mode) {
      if (!big || !size) return;
      const { lo, hi } = selectionBounds();
      const len = hi - lo + 1;
      if (len > COPY_MAX) {
        dialogs.alert('Selection Too Large', 'Select at most ' + formatBytes(COPY_MAX) + ' to copy. The current selection is ' + formatBytes(len) + '.');
        return;
      }
      const buf = await readBytes(lo, len);
      let text = '';
      if (mode === 'text') {
        let printable = 0;
        for (let i = 0; i < buf.length; i++) if (buf[i] === 9 || buf[i] === 10 || buf[i] === 13 || (buf[i] >= 32 && buf[i] !== 127)) printable++;
        if (printable > buf.length * 0.9) {
          const chunks = [];
          for (let i = 0; i < buf.length; i += 8192) chunks.push(String.fromCharCode.apply(null, buf.subarray(i, i + 8192)));
          text = chunks.join('');
        } else {
          text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
        }
      } else {
        text = Array.from(buf, (b) => hex2(b)).join(' ');
      }
      const ok = await writeClipboard(text);
      if (ok) dialogs.toast('Copied ' + dec(len) + ' byte' + (len === 1 ? '' : 's') + ' as ' + (mode === 'text' ? 'text' : 'hex') + '.');
      else dialogs.alert('Clipboard', 'The browser refused clipboard access.');
    }

    function parseOffsetText(raw) {
      let s = String(raw || '').trim().replace(/_/g, '');
      if (!s) return null;
      let v;
      if (/^0x/i.test(s)) v = Number.parseInt(s.slice(2), 16);
      else v = Number(s);
      return Number.isSafeInteger(v) && v >= 0 ? v : null;
    }

    function mapRva(rva) {
      if (!pe) return null;
      for (const s of pe.sections) {
        const span = Math.max(s.virtualSize, s.rawSize);
        if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
          const d = rva - s.virtualAddress;
          if (d < s.rawSize && s.rawPtr + d < size) return s.rawPtr + d;
        }
      }
      return null;
    }

    async function gotoOffset() {
      if (!big || !size) { pickOpen(); return; }
      const def = '0x' + hexN(selFocus, offsetDigits());
      const raw = await dialogs.prompt('Go to Offset', 'Enter a byte offset (0x1A0 or 416). Prefix rva: to convert a PE relative virtual address.', def);
      if (raw === null || raw === undefined) return;
      let s = String(raw).trim();
      const useRva = /^rva:/i.test(s);
      if (useRva) s = s.replace(/^rva:/i, '').trim();
      const parsed = parseOffsetText(s);
      if (parsed === null) { dialogs.alert('Go to Offset', 'That is not a valid non-negative offset.'); return; }
      let n = parsed;
      if (useRva) {
        const mapped = mapRva(parsed);
        if (mapped === null) { dialogs.alert('Go to Offset', 'RVA 0x' + hexN(parsed, 8) + ' is not inside a section raw range.'); return; }
        n = mapped;
      }
      if (n >= size) { dialogs.alert('Go to Offset', 'The offset 0x' + hexN(n, offsetDigits()) + ' is beyond the end of the file (' + formatBytes(size) + ').'); return; }
      setSelection(n, n, { scroll: true });
      view.focus();
    }

    function indexOfPattern(buf, pat, from) {
      const m = pat.length;
      if (!m) return -1;
      const last = buf.length - m;
      if (last < 0) return -1;
      let i = buf.indexOf(pat[0], Math.max(0, from));
      while (i >= 0 && i <= last) {
        let j = 1;
        while (j < m && buf[i + j] === pat[j]) j++;
        if (j === m) return i;
        i = buf.indexOf(pat[0], i + 1);
      }
      return -1;
    }

    function lastIndexOfPattern(buf, pat, from, limit) {
      const m = pat.length;
      if (!m) return -1;
      const last = Math.min(buf.length - m, limit === undefined ? buf.length - m : limit);
      let i = buf.indexOf(pat[0], Math.max(0, from));
      let found = -1;
      while (i >= 0 && i <= last) {
        let j = 1;
        while (j < m && buf[i + j] === pat[j]) j++;
        if (j === m) found = i;
        i = buf.indexOf(pat[0], i + 1);
      }
      return found;
    }

    async function searchBytes(pat, from, dir, token) {
      const m = pat.length;
      if (!m || !size) return null;
      if (dir > 0) {
        let pos = clamp(Math.floor(from), 0, size);
        while (pos < size) {
          if (token !== searchSeq || disposed) return null;
          const end = Math.min(size, pos + READ_CHUNK + m - 1);
          const buf = await readBytes(pos, end - pos);
          const idx = indexOfPattern(buf, pat, Math.max(0, from - pos));
          if (idx >= 0) return pos + idx;
          pos += READ_CHUNK;
          if ((pos / READ_CHUNK) % 4 === 0) {
            findInfo.textContent = 'Searching... ' + Math.min(100, Math.floor((pos / size) * 100)) + '%';
            await tick();
          }
        }
      } else {
        let end = Math.min(size, Math.floor(from) + m);
        while (end > 0) {
          if (token !== searchSeq || disposed) return null;
          const start = Math.max(0, end - READ_CHUNK - m + 1);
          const buf = await readBytes(start, end - start);
          const idx = lastIndexOfPattern(buf, pat, 0, buf.length);
          if (idx >= 0) { const abs = start + idx; if (abs <= from) return abs; }
          if (start === 0) break;
          end = start + m - 1;
          findInfo.textContent = 'Searching backwards... ' + Math.min(100, Math.floor(((size - end) / size) * 100)) + '%';
          await tick();
        }
      }
      return null;
    }

    function parsePattern() {
      const raw = findInput.value;
      const mode = findMode.value;
      if (!raw) throw new Error('Enter a pattern to search for.');
      if (mode === 'hex') {
        const cleaned = raw.trim().replace(/^0x/i, '').replace(/[\s,;:_-]/g, '');
        if (!cleaned) throw new Error('Enter hexadecimal bytes, for example 4D 5A.');
        if (!/^[0-9a-f]+$/i.test(cleaned)) throw new Error('Hex mode accepts only digits 0-9 and letters A-F.');
        if (cleaned.length % 2) throw new Error('Hex mode needs an even number of digits.');
        const out = new Uint8Array(cleaned.length / 2);
        for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
        return out;
      }
      if (mode === 'utf16') {
        const out = new Uint8Array(raw.length * 2);
        for (let i = 0; i < raw.length; i++) {
          const c = raw.charCodeAt(i);
          out[i * 2] = c & 0xff;
          out[i * 2 + 1] = c >> 8;
        }
        return out;
      }
      return new TextEncoder().encode(raw);
    }

    let findHitStart = -1;
    let findHitEnd = -1;
    let findKey = '';

    async function runFind(dir) {
      if (!big || !size) { findInfo.textContent = 'Open a file first.'; return; }
      let pat;
      try { pat = parsePattern(); } catch (err) { findInfo.textContent = err.message; findInput.focus(); return; }
      const key = findMode.value + ':' + findInput.value;
      if (key !== findKey) { findKey = key; findHitStart = -1; findHitEnd = -1; }
      const token = ++searchSeq;
      findInfo.textContent = 'Searching...';
      let start;
      if (dir > 0) start = findHitEnd >= 0 ? findHitEnd + 1 : selFocus;
      else start = findHitStart >= 0 ? findHitStart - 1 : selFocus - 1;
      let hit = await searchBytes(pat, start, dir, token);
      if (hit === null && token === searchSeq) {
        findInfo.textContent = 'Wrapping...';
        hit = await searchBytes(pat, dir > 0 ? 0 : size - 1, dir, token);
      }
      if (token !== searchSeq) return;
      if (hit === null) { findInfo.textContent = 'No match'; return; }
      findHitStart = hit;
      findHitEnd = hit + pat.length - 1;
      setSelection(hit, findHitEnd, { scroll: true });
      findInfo.textContent = 'Match at 0x' + hexN(hit, offsetDigits());
      view.focus();
    }

    findPrev.addEventListener('click', () => runFind(-1));
    findNext.addEventListener('click', () => runFind(1));
    findClose.addEventListener('click', () => { toggleFind(false); view.focus(); });
    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); runFind(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); toggleFind(false); view.focus(); }
    });
    findMode.addEventListener('change', () => {
      findHitStart = -1; findHitEnd = -1; findKey = '';
      findInput.placeholder = findMode.value === 'hex' ? '4D 5A 90 00 03 00 00 00' : findMode.value === 'utf16' ? 'Text to find as UTF-16LE' : 'Text to find as UTF-8';
      findInput.focus();
    });

    function scanChunkStrings(buf, base, out) {
      let start = -1;
      let chars = [];
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (isPrint(b) || b === 9) {
          if (start < 0) start = base + i;
          if (chars.length < MAX_STRING_LEN) chars.push(String.fromCharCode(b === 9 ? 32 : b));
        } else {
          if (start >= 0) {
            const text = chars.join('').trim();
            if (text.length >= MIN_STRING && /[A-Za-z]/.test(text) && out.length < MAX_STRINGS) out.push({ offset: start, text, kind: 'A' });
          }
          start = -1; chars = [];
        }
      }
      if (start >= 0) {
        const text = chars.join('').trim();
        if (text.length >= MIN_STRING && /[A-Za-z]/.test(text) && out.length < MAX_STRINGS) out.push({ offset: start, text, kind: 'A' });
      }
      start = -1; chars = [];
      for (let i = 0; i + 1 < buf.length; i += 2) {
        const lo = buf[i]; const hi = buf[i + 1];
        if (hi === 0 && (isPrint(lo) || lo === 9)) {
          if (start < 0) start = base + i;
          if (chars.length < MAX_STRING_LEN) chars.push(String.fromCharCode(lo === 9 ? 32 : lo));
        } else {
          if (start >= 0) {
            const text = chars.join('').trim();
            if (text.length >= MIN_STRING && /[A-Za-z]/.test(text) && out.length < MAX_STRINGS) out.push({ offset: start, text, kind: 'W' });
          }
          start = -1; chars = [];
        }
      }
      if (start >= 0) {
        const text = chars.join('').trim();
        if (text.length >= MIN_STRING && /[A-Za-z]/.test(text) && out.length < MAX_STRINGS) out.push({ offset: start, text, kind: 'W' });
      }
    }

    async function scanStrings() {
      if (!big || !size) return;
      const token = ++stringsSeq;
      const dlg = dialogs.progress('Extracting Strings');
      const found = [];
      try {
        for (let pos = 0; pos < size; pos += READ_CHUNK) {
          if (dlg.cancelled || token !== stringsSeq || disposed) break;
          const buf = await readBytes(pos, Math.min(READ_CHUNK, size - pos));
          scanChunkStrings(buf, pos, found);
          const done = Math.min(size, pos + buf.length);
          if (dlg.update) dlg.update('Scanned ' + formatBytes(done) + ' of ' + formatBytes(size), done / size);
          if (found.length >= MAX_STRINGS) break;
          await tick();
        }
      } finally {
        if (dlg.close) dlg.close();
      }
      if (token !== stringsSeq || disposed) return;
      strings = found;
      stringsFor = name + ':' + size;
      renderStrings();
      if (strings.length) dialogs.toast('Found ' + dec(strings.length) + ' string' + (strings.length === 1 ? '' : 's') + (strings.length >= MAX_STRINGS ? ' (first ' + MAX_STRINGS + ')' : '') + '.');
      else dialogs.toast('No printable strings found.');
    }

    function renderStrings() {
      stringCount.textContent = strings.length ? '(' + dec(strings.length) + ')' : '';
      if (!strings.length) {
        stringsList.innerHTML = '<div class="hx-muted">Scan the file to list printable ASCII and UTF-16LE strings.</div>';
        return;
      }
      const digits = offsetDigits();
      stringsList.innerHTML = strings.map((s) => '<button type="button" class="hx-str" data-o="' + s.offset + '" data-len="' + (s.text.length * (s.kind === 'W' ? 2 : 1)) + '">' +
        '<span class="hx-str-kind">' + s.kind + '</span>' +
        '<span class="hx-str-off">0x' + hexN(s.offset, digits) + '</span>' +
        '<span class="hx-str-text">' + esc(s.text) + '</span></button>').join('');
    }

    const onGlobalKey = (e) => {
      const win = app.closest('.window');
      if (win && !win.classList.contains('focused')) return;
      const t = e.target;
      const inField = t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA');
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); pickOpen(); return; }
      if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); toggleFind(true); return; }
      if (mod && e.key.toLowerCase() === 'g') { e.preventDefault(); gotoOffset(); return; }
      if (e.key === 'F3') { e.preventDefault(); if (findBar.hidden) toggleFind(true); else runFind(e.shiftKey ? -1 : 1); return; }
      if (e.key === 'Escape' && !findBar.hidden && !inField) { toggleFind(false); view.focus(); }
    };
    window.addEventListener('keydown', onGlobalKey);

    app.addEventListener('dragover', (e) => {
      if (!hasPaths(e) && !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      app.classList.add('hx-dragging');
    });
    app.addEventListener('dragleave', (e) => {
      if (!app.contains(e.relatedTarget)) app.classList.remove('hx-dragging');
    });
    app.addEventListener('drop', async (e) => {
      if (!hasPaths(e) && !hasFiles(e)) return;
      e.preventDefault();
      app.classList.remove('hx-dragging');
      try {
        if (hasPaths(e)) {
          const data = readDragPaths(e);
          if (data && data.names && data.names.length) openPath(joinPath(data.dir, data.names[0]));
          return;
        }
        const res = await filesFromDrop(e);
        const file = res && res.files && res.files[0];
        if (!file) { dialogs.alert('Hex Analyser', 'No readable file was found in that drop.'); return; }
        const token = ++openSeq;
        await openBlob(file, file.name, null, { mtime: file.lastModified }, token);
      } catch (err) {
        dialogs.alert('Hex Analyser', 'Could not open the dropped file: ' + (err && err.message ? err.message : err));
      }
    });

    scroller.addEventListener('scroll', () => { updateStatus(); scheduleRender(); }, { passive: true });

    let ro = null;
    if (window.ResizeObserver) {
      ro = new ResizeObserver(() => { syncScrollbarInsets(); scheduleRender(); updateStatus(); });
      ro.observe(view);
    }

    ctx.onCleanup(() => {
      disposed = true;
      searchSeq++;
      stringsSeq++;
      openSeq++;
      window.removeEventListener('keydown', onGlobalKey);
      if (renderRaf) cancelAnimationFrame(renderRaf);
      if (inspRaf) cancelAnimationFrame(inspRaf);
      if (renderTimer) clearTimeout(renderTimer);
      if (inspTimer) clearTimeout(inspTimer);
      if (ro) ro.disconnect();
      try { if (big) big.dispose(); } catch {}
      big = null;
    });

    app.style.setProperty('--hx-font-size', fontSize + 'px');
    app.style.setProperty('--hx-row-h', rowHeight + 'px');
    updateHead();
    updateStatus();
    setTimeout(() => {
      if (disposed) return;
      updateHead();
      if (args.path) openPath(args.path);
      else { view.focus(); renderRows(); }
    }, 0);
  }
};
