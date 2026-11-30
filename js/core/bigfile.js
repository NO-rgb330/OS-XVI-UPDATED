/* ============================================================
   BigFile — raw-byte access to a (possibly very large) file.

   The notepad and the hex analyser share this engine so that a
   1 GB file is handled the same way in both apps:

     · bytes live in one ArrayBuffer (no UTF-16 string bloat)
     · line starts live in a Uint32Array (4 bytes per line)
     · only the lines/rows on screen are ever decoded

   Two loading strategies:
     loadFull()      reads every byte and indexes lines in a worker.
                     This is the editable path.
     loadIndexOnly() streams the blob to build the line index but
                     keeps no copy of the bytes. This is the graceful
                     fallback when a 1 GB allocation is refused; the
                     notepad then opens read-only and the hex viewer
                     still works by slicing the blob.

   Line model:
     offsets.length === baseLineCount + 1, offsets[0] = 0,
     offsets[baseLineCount] = file size. Line i is
     [offsets[i], offsets[i+1]) and includes its trailing newline.
     `lineCount` adds one virtual empty line when the file ends in
     a newline (like every real text editor).
   ============================================================ */

const MAX_FULL_BYTES = 1024 * 1024 * 1024;      // 1 GB, the product limit
const MAX_INDEX_LINES = 50_000_000;             // matches the worker
const READ_CHUNK = 8 * 1024 * 1024;             // streaming/index chunk
const SAMPLE_BYTES = 128 * 1024;                // encoding / EOL sniff

export function abortError() {
  return new DOMException('The operation was cancelled.', 'AbortError');
}

const isAbort = (err) => err && (err.name === 'AbortError' || /abort|cancel/i.test(err.message || ''));

function stripCR(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function countNewlines(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

export class BigFile {
  constructor(blob, { name = '' } = {}) {
    this.blob = blob;
    this.size = blob.size;
    this.name = name;

    this.bytes = null;          // Uint8Array when the full buffer is resident
    this.offsets = null;        // Uint32Array of line starts (plus sentinel)
    this.baseLineCount = 0;     // real lines; excludes the virtual trailing line
    this.maxLineBytes = 0;
    this.endsWithNewline = false;
    this.unit = 1;              // bytes per newline code unit (2 for UTF-16)
    this.encoding = 'utf-8';
    this.utf16 = false;
    this.eol = '\n';
    this.bom = null;

    this._worker = null;
    this._workerTried = false;
    this._jobId = 0;
    this._loadPromise = null;
    this._disposed = false;
  }

  get lineCount() {
    return this.baseLineCount + (this.endsWithNewline ? 1 : 0);
  }

  get loaded() { return this.bytes !== null; }

  /** Read the whole file into one ArrayBuffer, then build the line index. */
  async loadFull({ onProgress, signal } = {}) {
    if (this._disposed) throw new Error('This file was closed.');
    if (this.bytes && this.offsets) return this;
    if (this._loadPromise) return this._loadPromise;

    this._loadPromise = (async () => {
      if (this.size > MAX_FULL_BYTES) {
        throw new Error(`This file is larger than the 1 GB editor limit.`);
      }
      if (this.bytes === null) await this._readFull(onProgress, signal);
      this._detect();

      let result = null;
      try {
        result = await this._indexInWorker(onProgress, signal);
      } catch (err) {
        if (isAbort(err)) throw err;
        console.warn('[bigfile] worker index failed, falling back', err);
        if (!this.bytes) {
          // The worker may have died while holding the transferred buffer.
          this.offsets = null;
          await this._readFull(onProgress, signal);
          this._detect();
        }
      }
      if (!result) result = await this._indexLocal(onProgress, signal);
      this._applyIndex(result);
      return this;
    })();

    try {
      return await this._loadPromise;
    } catch (err) {
      if (isAbort(err)) { this.offsets = null; this.baseLineCount = 0; }
      throw err;
    } finally {
      this._loadPromise = null;
    }
  }

  /** Stream the blob and build only the line index (no full byte copy). */
  async loadIndexOnly({ onProgress, signal } = {}) {
    if (this._disposed) throw new Error('This file was closed.');
    if (this.offsets) return this;
    if (this.bytes) {
      this._detect();
      this._applyIndex(await this._indexLocal(onProgress, signal));
      return this;
    }

    this._detectFromBlob();
    const result = await this._indexFromBlob(onProgress, signal);
    this._applyIndex(result);
    return this;
  }

  // ---------- Loading ----------

  async _readFull(onProgress, signal) {
    if (this.bytes) return;
    let buffer;
    try {
      buffer = new Uint8Array(this.size);
    } catch (err) {
      throw new Error('NOT_ENOUGH_MEMORY: Not enough free memory to open this file for editing.');
    }

    const reader = this.blob.stream().getReader();
    let offset = 0;
    let lastPaint = 0;
    try {
      for (;;) {
        if (signal?.aborted) throw abortError();
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.byteLength > buffer.byteLength) break;
        buffer.set(value, offset);
        offset += value.byteLength;
        const now = performance.now();
        if (now - lastPaint > 90) {
          lastPaint = now;
          onProgress?.(offset, this.size, 'read');
          await tick();
        }
      }
    } catch (err) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw err;
    }

    if (offset !== this.size) {
      // The blob changed while we were reading it. Keep what we actually got.
      this.size = offset;
      this.blob = this.blob.slice(0, offset);
      buffer = buffer.subarray(0, offset);
    }
    this.bytes = buffer;
    onProgress?.(offset, this.size, 'read');
  }

  _detect() {
    const bytes = this.bytes;
    const size = this.size;
    this.unit = 1;
    this.utf16 = false;
    this.encoding = 'utf-8';
    this.bom = null;

    if (size >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      this.bom = 'utf-8';
    } else if (size >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      this.bom = 'utf-16le';
      this.utf16 = true;
      this.unit = 2;
      this.encoding = 'utf-16le';
    } else if (size >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      this.bom = 'utf-16be';
      this.utf16 = true;
      this.unit = 2;
      this.encoding = 'utf-16be';
    }

    const sampleEnd = Math.min(size, SAMPLE_BYTES);
    const sample = this._decode(0, sampleEnd);
    this.eol = this._eolOf(sample);
    this.endsWithNewline = this._endsWithNewlineBytes(bytes, size);
  }

  _detectFromBlob() {
    // A synchronous sniff is impossible here, so this is filled by the
    // caller via `sniffRange` before indexing. Kept for completeness.
  }

  async sniffRange() {
    const head = new Uint8Array(await this.blob.slice(0, Math.min(SAMPLE_BYTES, this.size)).arrayBuffer());
    let tail = new Uint8Array(0);
    if (this.size >= 2) tail = new Uint8Array(await this.blob.slice(this.size - 2, this.size).arrayBuffer());
    return { head, tail };
  }

  _eolOf(text) {
    let crlf = 0;
    let lf = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) !== 10) continue;
      lf++;
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    }
    return crlf > 0 && crlf * 2 >= lf ? '\r\n' : '\n';
  }

  _endsWithNewlineBytes(bytes, size) {
    if (!bytes || size === 0) return false;
    if (!this.utf16) return bytes[size - 1] === 0x0a;
    if (size < 2) return false;
    return this.encoding === 'utf-16be'
      ? bytes[size - 2] === 0x00 && bytes[size - 1] === 0x0a
      : bytes[size - 2] === 0x0a && bytes[size - 1] === 0x00;
  }

  // ---------- Indexing ----------

  _getWorker() {
    if (this._workerTried) return this._worker;
    this._workerTried = true;
    try {
      this._worker = new Worker(new URL('../workers/bigfile.worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      console.warn('[bigfile] workers unavailable', err);
      this._worker = null;
    }
    return this._worker;
  }

  async _indexInWorker(onProgress, signal) {
    const worker = this._getWorker();
    if (!worker) return null;
    if (signal?.aborted) throw abortError();

    const id = ++this._jobId;
    const bytes = this.bytes;
    if (!bytes) return null;

    // Transfer ownership to the worker. `this.bytes` is restored on reply.
    this.bytes = null;
    let aborted = false;

    try {
      const result = await new Promise((resolve, reject) => {
        const cleanup = () => {
          worker.removeEventListener('message', onMessage);
          worker.removeEventListener('error', onError);
          signal?.removeEventListener('abort', onAbort);
        };
        const onMessage = (e) => {
          const msg = e.data;
          if (!msg || msg.id !== id) return;
          if (msg.type === 'progress') {
            onProgress?.(msg.done, msg.total, 'index');
            return;
          }
          cleanup();
          if (msg.type === 'index-result') resolve(msg);
          else if (msg.type === 'error') reject(new Error(msg.message || 'Index worker failed.'));
        };
        const onError = (e) => {
          cleanup();
          reject(e && e.message ? new Error(e.message) : new Error('Index worker failed.'));
        };
        const onAbort = () => {
          aborted = true;
          try { worker.postMessage({ type: 'cancel', id }); } catch { /* worker gone */ }
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          worker.postMessage({
            type: 'index',
            id,
            buffer: bytes.buffer,
            size: this.size,
            utf16: this.utf16,
            endian: this.encoding === 'utf-16be' ? 'be' : 'le'
          }, [bytes.buffer]);
        } catch (err) {
          cleanup();
          reject(err);
        }
      });

      if (result.buffer && result.buffer.byteLength) this.bytes = new Uint8Array(result.buffer);
      if (aborted || result.cancelled) throw abortError();
      if (result.tooMany || !result.count) {
        throw new Error('TOO_MANY_LINES: This file has too many lines (over 50 million) for the line index.');
      }
      return result;
    } finally {
      // If anything went wrong before the worker replied, try to reclaim the
      // detached buffer. A dead worker may have taken it with it.
      if (!this.bytes && bytes.buffer && bytes.buffer.byteLength) {
        this.bytes = new Uint8Array(bytes.buffer);
      }
    }
  }

  async _indexLocal(onProgress, signal) {
    const bytes = this.bytes;
    if (!bytes) throw new Error('EIO: byte buffer unavailable for indexing.');
    const size = this.size;
    if (size === 0) {
      return { offsets: new Uint32Array([0, 0]).buffer, count: 2, maxLineBytes: 0, endsWithNewline: false };
    }

    const capacity = Math.min(MAX_INDEX_LINES + 1, Math.max(4096, Math.ceil(size / 64) + 2));
    let offsets = new Uint32Array(capacity);
    let count = 1;
    let maxLineBytes = 0;
    let tooMany = false;

    const push = (v) => {
      if (count >= MAX_INDEX_LINES + 1) { tooMany = true; return false; }
      if (count >= offsets.length) {
        const grown = new Uint32Array(Math.min(MAX_INDEX_LINES + 1, offsets.length * 2));
        grown.set(offsets);
        offsets = grown;
      }
      offsets[count++] = v;
      return true;
    };

    const unit = this.unit;
    let lastStart = 0;
    let nextYield = READ_CHUNK;
    for (let i = 0; i < size; i += unit) {
      if (signal?.aborted) throw abortError();
      let isNl;
      if (!this.utf16) isNl = bytes[i] === 0x0a;
      else if (this.encoding === 'utf-16be') isNl = bytes[i] === 0x00 && bytes[i + 1] === 0x0a;
      else isNl = bytes[i] === 0x0a && bytes[i + 1] === 0x00;
      if (isNl) {
        if (i - lastStart > maxLineBytes) maxLineBytes = i - lastStart;
        if (!push(i + unit)) break;
        lastStart = i + unit;
      }
      if (i >= nextYield) {
        onProgress?.(i, size, 'index');
        await tick();
        nextYield = i + READ_CHUNK;
      }
    }

    if (tooMany) throw new Error('TOO_MANY_LINES: This file has too many lines (over 50 million) for the line index.');
    if (lastStart < size && size - lastStart > maxLineBytes) maxLineBytes = size - lastStart;
    if (offsets[count - 1] !== size) push(size);
    onProgress?.(size, size, 'index');
    return { offsets: offsets.slice(0, count).buffer, count, maxLineBytes, endsWithNewline: this._endsWithNewlineBytes(bytes, size) };
  }

  async _indexFromBlob(onProgress, signal) {
    const sniff = await this.sniffRange();
    this._detectFromSample(sniff.head, sniff.tail);
    const unit = this.unit;
    const size = this.size;

    if (size === 0) {
      return { offsets: new Uint32Array([0, 0]).buffer, count: 2, maxLineBytes: 0, endsWithNewline: false };
    }

    const capacity = Math.min(MAX_INDEX_LINES + 1, Math.max(4096, Math.ceil(size / 64) + 2));
    let offsets = new Uint32Array(capacity);
    let count = 1;
    let maxLineBytes = 0;
    let lastStart = 0;
    let tooMany = false;
    const push = (v) => {
      if (count >= MAX_INDEX_LINES + 1) { tooMany = true; return false; }
      if (count >= offsets.length) {
        const grown = new Uint32Array(Math.min(MAX_INDEX_LINES + 1, offsets.length * 2));
        grown.set(offsets);
        offsets = grown;
      }
      offsets[count++] = v;
      return true;
    };

    for (let pos = 0; pos < size; pos += READ_CHUNK) {
      if (signal?.aborted) throw abortError();
      const end = Math.min(size, pos + READ_CHUNK);
      const chunk = new Uint8Array(await this.blob.slice(pos, end).arrayBuffer());
      if (!this.utf16) {
        let i = 0;
        for (;;) {
          const nl = chunk.indexOf(10, i);
          if (nl === -1) break;
          const abs = pos + nl;
          if (abs - lastStart > maxLineBytes) maxLineBytes = abs - lastStart;
          if (!push(abs + 1)) break;
          lastStart = abs + 1;
          i = nl + 1;
        }
      } else {
        const le = this.encoding !== 'utf-16be';
        for (let i = 0; i + 1 < chunk.length; i += 2) {
          const isNl = le
            ? chunk[i] === 0x0a && chunk[i + 1] === 0x00
            : chunk[i] === 0x00 && chunk[i + 1] === 0x0a;
          if (!isNl) continue;
          const abs = pos + i;
          if (abs - lastStart > maxLineBytes) maxLineBytes = abs - lastStart;
          if (!push(abs + 2)) break;
          lastStart = abs + 2;
        }
      }
      onProgress?.(end, size, 'index');
      await tick();
      if (tooMany) break;
    }

    if (tooMany) throw new Error('TOO_MANY_LINES: This file has too many lines (over 50 million) for the line index.');
    if (lastStart < size && size - lastStart > maxLineBytes) maxLineBytes = size - lastStart;
    if (offsets[count - 1] !== size) push(size);
    return { offsets: offsets.slice(0, count).buffer, count, maxLineBytes, endsWithNewline: this._endsWithNewlineFromTail(sniff.tail) };
  }

  _detectFromSample(head, tail) {
    this.utf16 = false;
    this.unit = 1;
    this.encoding = 'utf-8';
    this.bom = null;
    if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) this.bom = 'utf-8';
    else if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
      this.bom = 'utf-16le'; this.utf16 = true; this.unit = 2; this.encoding = 'utf-16le';
    } else if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
      this.bom = 'utf-16be'; this.utf16 = true; this.unit = 2; this.encoding = 'utf-16be';
    }
    let sample = '';
    try {
      sample = new TextDecoder(this.encoding).decode(head);
    } catch { /* ignore */ }
    this.eol = this._eolOf(sample);
    this.endsWithNewline = this._endsWithNewlineFromTail(tail);
  }

  _endsWithNewlineFromTail(tail) {
    if (!tail || !tail.length) return false;
    if (!this.utf16) return tail[tail.length - 1] === 0x0a;
    if (tail.length < 2) return false;
    return this.encoding === 'utf-16be'
      ? tail[tail.length - 2] === 0x00 && tail[tail.length - 1] === 0x0a
      : tail[tail.length - 2] === 0x0a && tail[tail.length - 1] === 0x00;
  }

  _applyIndex(result) {
    this.offsets = new Uint32Array(result.offsets);
    this.baseLineCount = result.count - 1;
    this.maxLineBytes = result.maxLineBytes || 0;
    this.endsWithNewline = !!result.endsWithNewline;
    this.unit = this.utf16 ? 2 : 1;
  }

  // ---------- Decoding ----------

  _decoder() {
    if (!this._dec) {
      try { this._dec = new TextDecoder(this.encoding, { fatal: false }); }
      catch { this._dec = new TextDecoder('utf-8'); }
    }
    return this._dec;
  }

  _decode(start, end) {
    if (end <= start) return '';
    if (!this.bytes) throw new Error('EIO: byte buffer not loaded.');
    return this._decoder().decode(this.bytes.subarray(start, end));
  }

  /** True when this line range ends with a newline that should be removed. */
  _rangeEndsWithNewline(b) {
    return b < this.baseLineCount || (b === this.baseLineCount && this.endsWithNewline);
  }

  getLinesSync(start, end) {
    start = Math.max(0, Math.min(this.baseLineCount, start | 0));
    end = Math.max(start, Math.min(this.baseLineCount, end | 0));
    const out = [];
    if (start >= end) return out;
    let byteEnd = this.offsets[end];
    const hadNewline = this._rangeEndsWithNewline(end);
    if (hadNewline) byteEnd -= this.unit;
    const text = this._decode(this.offsets[start], byteEnd);
    let from = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) !== 10) continue;
      out.push(stripCR(text.slice(from, i)));
      from = i + 1;
    }
    const last = text.slice(from);
    out.push(hadNewline ? stripCR(last) : last);
    return out;
  }

  getLineSync(index) {
    const lines = this.getLinesSync(index, index + 1);
    return lines.length ? lines[0] : '';
  }

  async getLinesAsync(start, end) {
    start = Math.max(0, Math.min(this.baseLineCount, start | 0));
    end = Math.max(start, Math.min(this.baseLineCount, end | 0));
    if (start >= end) return [];
    const byteStart = this.offsets[start];
    let byteEnd = this.offsets[end];
    const hadNewline = this._rangeEndsWithNewline(end);
    if (hadNewline) byteEnd -= this.unit;
    const bytes = new Uint8Array(await this.blob.slice(byteStart, byteEnd).arrayBuffer());
    let text;
    try { text = new TextDecoder(this.encoding).decode(bytes); }
    catch { text = new TextDecoder('utf-8').decode(bytes); }
    const out = [];
    let from = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) !== 10) continue;
      out.push(stripCR(text.slice(from, i)));
      from = i + 1;
    }
    const last = text.slice(from);
    out.push(hadNewline ? stripCR(last) : last);
    return out;
  }

  async readRange(start, length) {
    const a = Math.max(0, Math.min(this.size, start | 0));
    const b = Math.max(a, Math.min(this.size, a + Math.max(0, length | 0)));
    if (this.bytes) return this.bytes.subarray(a, b);
    return new Uint8Array(await this.blob.slice(a, b).arrayBuffer());
  }

  /** Byte-level binary heuristic (NUL / control characters in the first 8 KB). */
  looksBinary(limit = 8192) {
    if (this.utf16) return false;
    const bytes = this.bytes;
    if (!bytes) return false;
    const n = Math.min(limit, this.size);
    let odd = 0;
    for (let i = 0; i < n; i++) {
      const b = bytes[i];
      if (b === 0) return true;
      if (b < 9 || (b > 13 && b < 32)) odd++;
    }
    return odd > n * 0.05;
  }

  countLinesIn(text) { return countNewlines(text); }

  dispose() {
    this._disposed = true;
    if (this._worker) {
      try { this._worker.terminate(); } catch { /* already gone */ }
    }
    this._worker = null;
    this.bytes = null;
    this.offsets = null;
    this.baseLineCount = 0;
  }
}

export { MAX_FULL_BYTES };