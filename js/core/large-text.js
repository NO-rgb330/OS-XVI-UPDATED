/* ============================================================
   LargeTextDoc — an editable view over a BigFile.

   The original file is never copied into a JavaScript string.
   It is represented as a list of segments:

     { kind:'orig', lineStart, count }   a run of untouched lines
     { kind:'edit', lines: [...] }       lines that live in memory

   Only the segments you actually edit hold strings, so a 1 GB file
   costs 4 bytes per line plus whatever text you type. Saving
   composes a Blob from slices of the original blob and the edited
   strings, preserving the original bytes exactly.

   The public editing primitive is applyReplace(startLine, startCol,
   endLine, endCol, text): everything else (typing, Enter, Delete,
   paste, cut) funnels through it. It returns the new caret position.
   ============================================================ */

import { abortError } from './bigfile.js';

const UNDO_MAX_LINES = 20_000;         // one operation may restore at most this many lines
const UNDO_MAX_CHARS = 16 * 1024 * 1024; // and roughly this much text
const UNDO_STACK_CHARS = 48 * 1024 * 1024;
const CLIPBOARD_MAX_LINES = 200_000;

function segLength(seg) {
  return seg.kind === 'orig' ? seg.count : seg.lines.length;
}

function charsOf(lines) {
  let n = 0;
  for (let i = 0; i < lines.length; i++) n += lines[i].length;
  return n;
}

export class LargeTextDoc {
  constructor(big) {
    if (!big.offsets || !big.bytes) throw new Error('LargeTextDoc needs a fully loaded BigFile.');
    this.big = big;
    this.eol = big.eol;
    this.maxLineLength = big.maxLineBytes;

    this.segs = [];
    if (big.baseLineCount > 0) this.segs.push({ kind: 'orig', lineStart: 0, count: big.baseLineCount });
    if (big.endsWithNewline) this.segs.push({ kind: 'edit', lines: [''] });
    if (!this.segs.length) this.segs.push({ kind: 'edit', lines: [''] });

    this.lineCount = 0;
    for (const seg of this.segs) this.lineCount += segLength(seg);
    this._prefix = null;

    this.undoStack = [];
    this.redoStack = [];
    this.undoChars = 0;
    this.revision = 0;
    this.savedRevision = 0;
    this.state = 0;
    this.savedState = 0;
    this._nextState = 1;
  }

  get dirty() { return this.state !== this.savedState; }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  markSaved() { this.savedRevision = this.revision; this.savedState = this.state; }

  _ensurePrefix() {
    if (this._prefix && this._prefix.length === this.segs.length + 1) return this._prefix;
    const p = new Uint32Array(this.segs.length + 1);
    for (let i = 0; i < this.segs.length; i++) p[i + 1] = p[i] + segLength(this.segs[i]);
    this._prefix = p;
    return p;
  }

  _recount() {
    let n = 0;
    for (const seg of this.segs) n += segLength(seg);
    this.lineCount = n;
    this._prefix = null;
  }

  _locate(line) {
    const p = this._ensurePrefix();
    if (line <= 0) return { seg: 0, off: 0 };
    if (line >= this.lineCount) return { seg: this.segs.length, off: 0 };
    let lo = 0;
    let hi = this.segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p[mid] <= line) lo = mid; else hi = mid - 1;
    }
    return { seg: lo, off: line - p[lo] };
  }

  _sliceSeg(index, from, count) {
    const seg = this.segs[index];
    if (!seg || count <= 0) return null;
    if (seg.kind === 'orig') return { kind: 'orig', lineStart: seg.lineStart + from, count };
    return { kind: 'edit', lines: seg.lines.slice(from, from + count) };
  }

  /** Splice lines in the segment table. This is the structural primitive. */
  _spliceLines(start, del, newLines) {
    const total = this.lineCount;
    start = Math.max(0, Math.min(total, start | 0));
    del = Math.max(0, Math.min(total - start, del | 0));
    if (del === 0 && newLines.length === 0) return;

    const a = this._locate(start);
    const b = this._locate(start + del);
    const out = [];
    for (let i = 0; i < a.seg; i++) out.push(this.segs[i]);
    const left = this._sliceSeg(a.seg, 0, a.off);
    if (left) out.push(left);
    if (newLines.length) out.push({ kind: 'edit', lines: newLines.slice() });
    if (b.seg < this.segs.length) {
      const right = this._sliceSeg(b.seg, b.off, segLength(this.segs[b.seg]) - b.off);
      if (right) out.push(right);
      for (let i = b.seg + 1; i < this.segs.length; i++) out.push(this.segs[i]);
    }

    // Coalesce adjacent compatible segments. This keeps lookups fast.
    const merged = [];
    for (const seg of out) {
      if (!seg || segLength(seg) === 0) continue;
      const prev = merged[merged.length - 1];
      if (prev) {
        if (prev.kind === 'edit' && seg.kind === 'edit') {
          prev.lines = prev.lines.concat(seg.lines);
          continue;
        }
        if (prev.kind === 'orig' && seg.kind === 'orig' && prev.lineStart + prev.count === seg.lineStart) {
          prev.count += seg.count;
          continue;
        }
      }
      merged.push(seg);
    }
    if (!merged.length) merged.push({ kind: 'edit', lines: [''] });
    this.segs = merged;
    this._recount();
  }

  getLine(index) {
    if (index < 0 || index >= this.lineCount) return '';
    const { seg, off } = this._locate(index);
    const s = this.segs[seg];
    if (!s) return '';
    if (s.kind === 'edit') return s.lines[off] ?? '';
    return this.big.getLineSync(s.lineStart + off);
  }

  getLines(start, end) {
    start = Math.max(0, Math.min(this.lineCount, start | 0));
    end = Math.max(start, Math.min(this.lineCount, end | 0));
    const out = [];
    if (start >= end) return out;
    const a = this._locate(start);
    const b = this._locate(end);
    for (let i = a.seg; i <= b.seg; i++) {
      const seg = this.segs[i];
      if (!seg) continue;
      const from = i === a.seg ? a.off : 0;
      const to = i === b.seg ? b.off : segLength(seg);
      if (to <= from) continue;
      if (seg.kind === 'edit') {
        for (let j = from; j < to; j++) out.push(seg.lines[j] ?? '');
      } else {
        const lines = this.big.getLinesSync(seg.lineStart + from, seg.lineStart + to);
        for (let j = 0; j < lines.length; j++) out.push(lines[j]);
      }
    }
    return out;
  }

  /** Replace a range. Returns the caret position after the change. */
  applyReplace(startLine, startCol, endLine, endCol, text, { record = true } = {}) {
    text = String(text ?? '').replace(/\r\n?/g, '\n');
    if (
      endLine < startLine ||
      (endLine === startLine && endCol < startCol)
    ) {
      [startLine, endLine] = [endLine, startLine];
      [startCol, endCol] = [endCol, startCol];
    }
    startLine = Math.max(0, Math.min(this.lineCount - 1, startLine | 0));
    endLine = Math.max(startLine, Math.min(this.lineCount - 1, endLine | 0));

    const first = this.getLine(startLine);
    const last = this.getLine(endLine);
    startCol = Math.max(0, Math.min(first.length, startCol | 0));
    endCol = Math.max(0, Math.min(last.length, endCol | 0));

    const removedCount = endLine - startLine + 1;
    if (removedCount === 1 && startCol === endCol && text === '') return { line: startLine, col: startCol };

    const stateBefore = this.state;
    const stateAfter = this._nextState++;

    // Fast path: the edit stays inside one in-memory segment.
    const at = this._locate(startLine);
    const ae = this._locate(endLine);
    if (at.seg === ae.seg && this.segs[at.seg]?.kind === 'edit' && at.off >= 0 && ae.off < this.segs[at.seg].lines.length) {
      const seg = this.segs[at.seg];
      const joined = first.slice(0, startCol) + text + last.slice(endCol);
      const newLines = joined.split('\n');
      const removed = seg.lines.slice(at.off, ae.off + 1);
      seg.lines.splice(at.off, ae.off - at.off + 1, ...newLines);
      this._afterEdit(seg, newLines);
      if (record) this._record({
        startLine,
        startCol,
        removed,
        inserted: newLines,
        chars: charsOf(removed),
        stateBefore,
        stateAfter,
        typing: !!record && text.length === 1 && text !== '\n'
      });
      this.state = stateAfter;
      this.revision++;
      const before = first.slice(0, startCol) + text;
      const nl = (before.match(/\n/g) || []).length;
      return { line: startLine + nl, col: before.length - before.lastIndexOf('\n') - 1 };
    }

    const removedLines = removedCount <= UNDO_MAX_LINES ? this.getLines(startLine, endLine + 1) : null;
    const joined = first.slice(0, startCol) + text + last.slice(endCol);
    const newLines = joined.split('\n');
    this._spliceLines(startLine, removedCount, newLines);

    if (record && removedLines) {
      const chars = charsOf(removedLines) + charsOf(newLines);
      if (removedCount <= UNDO_MAX_LINES && chars <= UNDO_MAX_CHARS) {
        this._record({ startLine, startCol, removed: removedLines, inserted: newLines, chars, stateBefore, stateAfter, typing: !!record && text.length === 1 && text !== '\n' });
      }
    }

    this._afterEdit(null, newLines);
    this.state = stateAfter;
    this.revision++;
    const before = first.slice(0, startCol) + text;
    const nl = (before.match(/\n/g) || []).length;
    return { line: startLine + nl, col: before.length - before.lastIndexOf('\n') - 1 };
  }

  _afterEdit(seg, newLines) {
    let max = 0;
    for (const line of newLines) if (line.length > max) max = line.length;
    if (max > this.maxLineLength) this.maxLineLength = max;
    if (seg) {
      // Segment length changed; the prefix table is stale.
      this._prefix = null;
      this._recount();
    }
  }

  _record(op) {
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const prev = this.undoStack[this.undoStack.length - 1];
    // Coalesce a run of ordinary typing into one undo step. This keeps
    // Ctrl+Z useful on a 300,000-line file instead of undoing one letter
    // at a time.
    if (
      op.typing && prev && prev.typing &&
      now - (prev.time || 0) < 900 &&
      op.startLine === prev.startLine &&
      op.removed.length === 1 && op.inserted.length === 1 &&
      prev.removed.length === 1 && prev.inserted.length === 1 &&
      op.removed[0] === prev.inserted[0] &&
      op.startCol === prev.startCol + (prev.inserted[0].length - prev.removed[0].length) &&
      op.inserted[0].length === prev.inserted[0].length + 1 &&
      op.inserted[0].indexOf('\n') === -1 && prev.inserted[0].indexOf('\n') === -1
    ) {
      const beforeChars = prev.chars || 0;
      prev.inserted[0] = op.inserted[0];
      prev.chars = charsOf(prev.removed) + charsOf(prev.inserted);
      prev.stateAfter = op.stateAfter;
      prev.time = now;
      this.undoChars = Math.max(0, this.undoChars + (prev.chars - beforeChars));
      this.redoStack.length = 0;
      return;
    }
    op.time = now;
    this.undoStack.push(op);
    this.undoChars += op.chars || 0;
    this.redoStack.length = 0;
    while (this.undoStack.length > 1 && (this.undoChars > UNDO_STACK_CHARS || this.undoStack.length > 500)) {
      const dropped = this.undoStack.shift();
      this.undoChars -= dropped.chars || 0;
    }
  }

  undo() {
    const op = this.undoStack.pop();
    if (!op) return null;
    this.undoChars = Math.max(0, this.undoChars - (op.chars || 0));
    this._spliceLines(op.startLine, op.inserted.length, op.removed);
    this._afterEdit(null, op.removed);
    this.redoStack.push(op);
    this.state = op.stateBefore;
    this.revision++;
    return { line: op.startLine, col: op.startCol || 0 };
  }

  redo() {
    const op = this.redoStack.pop();
    if (!op) return null;
    this._spliceLines(op.startLine, op.removed.length, op.inserted);
    this._afterEdit(null, op.inserted);
    this.undoStack.push(op);
    this.undoChars += op.chars || 0;
    this.state = op.stateAfter;
    this.revision++;
    const lastLine = op.inserted[op.inserted.length - 1] || '';
    return {
      line: op.startLine + op.inserted.length - 1,
      col: op.inserted.length === 1 ? (op.startCol || 0) + lastLine.length - (op.removed[0] || '').length : lastLine.length
    };
  }

  /** Text between two carets, using \n between lines (clipboard form). */
  getTextRange(startLine, startCol, endLine, endCol) {
    if (endLine < startLine || (endLine === startLine && endCol < startCol)) {
      [startLine, endLine] = [endLine, startLine];
      [startCol, endCol] = [endCol, startCol];
    }
    startLine = Math.max(0, Math.min(this.lineCount - 1, startLine));
    endLine = Math.max(startLine, Math.min(this.lineCount - 1, endLine));
    const first = this.getLine(startLine);
    startCol = Math.max(0, Math.min(first.length, startCol));
    if (startLine === endLine) return first.slice(startCol, endCol);
    if (endLine - startLine > CLIPBOARD_MAX_LINES) {
      throw new Error('The selection is too large to copy at once. Select fewer lines.');
    }
    const lines = this.getLines(startLine, endLine + 1);
    lines[0] = lines[0].slice(startCol);
    const last = lines.length - 1;
    lines[last] = lines[last].slice(0, Math.max(0, Math.min(lines[last].length, endCol)));
    return lines.join('\n');
  }

  getText() {
    return this.getLines(0, this.lineCount).join(this.eol);
  }

  /** Compose the file as a Blob without materialising it as one string. */
  toBlob() {
    const big = this.big;
    const bytes = big.bytes;
    const parts = [];
    const unit = big.unit;
    const first = this.segs[0];
    if (big.bom === 'utf-8' && !(first && first.kind === 'orig' && first.lineStart === 0)) {
      parts.push(new Uint8Array([0xef, 0xbb, 0xbf]));
    }

    for (let i = 0; i < this.segs.length; i++) {
      const seg = this.segs[i];
      if (seg.kind === 'orig') {
        let start = big.offsets[seg.lineStart];
        let end = big.offsets[seg.lineStart + seg.count];
        // Remove the newline that belongs to the separator, not the line.
        if (end > start && (end < big.size || big.endsWithNewline)) {
          if (!big.utf16) {
            if (bytes[end - 1] === 0x0a) {
              end--;
              if (end > start && bytes[end - 1] === 0x0d) end--;
            }
          } else if (big.encoding === 'utf-16be') {
            if (end >= 2 && bytes[end - 2] === 0x00 && bytes[end - 1] === 0x0a) {
              end -= 2;
              if (end - 2 >= start && bytes[end - 2] === 0x00 && bytes[end - 1] === 0x0d) end -= 2;
            }
          } else {
            if (end >= 2 && bytes[end - 2] === 0x0a && bytes[end - 1] === 0x00) {
              end -= 2;
              if (end - 2 >= start && bytes[end - 2] === 0x0d && bytes[end - 1] === 0x00) end -= 2;
            }
          }
        }
        if (end < start) end = start;
        parts.push(big.blob.slice(start, end));
      } else {
        parts.push(seg.lines.join(this.eol));
      }
      if (i < this.segs.length - 1) parts.push(this.eol);
    }
    return new Blob(parts, { type: 'text/plain;charset=utf-8' });
  }

  dispose() {
    this.segs = [];
    this.undoStack = [];
    this.redoStack = [];
    this._prefix = null;
  }
}

export { UNDO_MAX_LINES, UNDO_MAX_CHARS };