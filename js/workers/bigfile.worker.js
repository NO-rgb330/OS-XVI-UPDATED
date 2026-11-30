/* ============================================================
   BIG-FILE INDEXER — runs line indexing off the main thread.

   The main thread owns the ArrayBuffer with the file's raw bytes.
   It is transferred here (zero copy), scanned for line breaks, and
   transferred back together with a Uint32Array of line starts.

   Why a worker: a 1 GB file is ~1 billion memory reads. Doing that
   on the main thread would lock the UI for seconds. The scan yields
   every 8 MB so cancellation messages can still arrive.

   Protocol (all messages carry the job `id`):
     main → worker: { type:'index', id, buffer, size, utf16, endian }
                    { type:'cancel', id }
     worker → main: { type:'progress', id, done, total }
                    { type:'index-result', id, offsets, count,
                      maxLineBytes, endsWithNewline, cancelled,
                      tooMany, buffer }
                    { type:'error', id, message }

   Offsets are byte positions. offsets[0] is always 0 and the last
   entry is the end of the last line (the file size), so line i is
   the byte range [offsets[i], offsets[i+1]).
   ============================================================ */

const YIELD_EVERY = 8 * 1024 * 1024;   // bytes between UI breathers
const MAX_LINES = 50_000_000;          // hard cap for the Uint32 offsets (200 MB)

const cancelledJobs = new Set();

self.onmessage = (e) => {
  const msg = e.data;
  if (!msg || !msg.type) return;
  if (msg.type === 'cancel') { cancelledJobs.add(msg.id); return; }
  if (msg.type === 'index') {
    indexJob(msg).catch((err) => {
      self.postMessage({ type: 'error', id: msg.id, message: String(err && err.message || err) });
    });
  }
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function indexJob({ id, buffer, size, utf16 = false, endian = 'le' }) {
  const bytes = new Uint8Array(buffer);
  const unit = utf16 ? 2 : 1;
  const maxEntries = MAX_LINES + 1;

  // Start with a sane capacity, then double. Most text has ~40-80 bytes/line.
  let capacity = Math.min(4_000_000, Math.max(4096, Math.ceil(size / 64) + 2));
  let offsets = new Uint32Array(capacity);
  let count = 1;
  offsets[0] = 0;
  let tooMany = false;

  const push = (value) => {
    if (count >= maxEntries) { tooMany = true; return false; }
    if (count >= offsets.length) {
      const grown = new Uint32Array(Math.min(maxEntries, offsets.length * 2));
      grown.set(offsets);
      offsets = grown;
    }
    offsets[count++] = value;
    return true;
  };

  // Empty file: one empty line.
  if (size === 0) {
    const result = new Uint32Array([0, 0]);
    self.postMessage({
      type: 'index-result', id,
      offsets: result.buffer,
      count: 2,
      maxLineBytes: 0,
      endsWithNewline: false,
      cancelled: false,
      tooMany: false,
      buffer
    }, [result.buffer, buffer]);
    return;
  }

  let lastStart = 0;
  let maxLineBytes = 0;
  let nextYield = YIELD_EVERY;
  let cancelled = false;

  if (!utf16) {
    let i = 0;
    for (;;) {
      const nl = bytes.indexOf(10, i);
      if (nl === -1) break;
      if (nl - lastStart > maxLineBytes) maxLineBytes = nl - lastStart;
      if (!push(nl + 1)) break;
      lastStart = nl + 1;
      i = nl + 1;
      if (i >= nextYield) {
        self.postMessage({ type: 'progress', id, done: i, total: size });
        await tick();
        if (cancelledJobs.has(id)) { cancelled = true; break; }
        nextYield = i + YIELD_EVERY;
      }
    }
  } else {
    // UTF-16: a newline is a two-byte code unit.
    const le = endian !== 'be';
    for (let i = 0; i + 1 < size; i += 2) {
      const isNl = le
        ? bytes[i] === 0x0a && bytes[i + 1] === 0x00
        : bytes[i] === 0x00 && bytes[i + 1] === 0x0a;
      if (!isNl) {
        if (i >= nextYield) {
          self.postMessage({ type: 'progress', id, done: i, total: size });
          await tick();
          if (cancelledJobs.has(id)) { cancelled = true; break; }
          nextYield = i + YIELD_EVERY;
        }
        continue;
      }
      if (i - lastStart > maxLineBytes) maxLineBytes = i - lastStart;
      if (!push(i + 2)) break;
      lastStart = i + 2;
      if (i >= nextYield) {
        self.postMessage({ type: 'progress', id, done: i, total: size });
        await tick();
        if (cancelledJobs.has(id)) { cancelled = true; break; }
        nextYield = i + YIELD_EVERY;
      }
    }
  }

  cancelledJobs.delete(id);

  if (!tooMany && !cancelled) {
    if (lastStart < size) {
      if (size - lastStart > maxLineBytes) maxLineBytes = size - lastStart;
    }
    // Sentinel: end of the last line.
    if (offsets[count - 1] !== size) push(size);
  }

  let endsWithNewline = false;
  if (!cancelled && !tooMany) {
    if (!utf16) {
      endsWithNewline = bytes[size - 1] === 0x0a;
    } else if (size >= 2) {
      endsWithNewline = endian === 'be'
        ? bytes[size - 2] === 0x00 && bytes[size - 1] === 0x0a
        : bytes[size - 2] === 0x0a && bytes[size - 1] === 0x00;
    }
  }

  // Trim the (possibly huge) unused capacity before transferring.
  let out = offsets;
  if (!cancelled && !tooMany && count < offsets.length) out = offsets.slice(0, count);
  self.postMessage({
    type: 'index-result', id,
    offsets: out.buffer,
    count: cancelled || tooMany ? 0 : count,
    maxLineBytes,
    endsWithNewline,
    cancelled,
    tooMany,
    buffer
  }, [out.buffer, buffer]);
}