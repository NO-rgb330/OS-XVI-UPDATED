/* ============================================================
   GRAPHCALC — multi-equation graphing calculator

   · tokenizer/parser engine (no eval, no new Function)
   · labelled grid, nice tick steps, discontinuity gaps
   · drag pan, wheel zoom, two-finger pinch zoom
   · trace mode with snapped readout
   · value table, window settings, radians/degrees
   · PNG export and persistent equations/view
   ============================================================ */

import { iconHTML } from '../core/icons.js';
import { esc } from '../core/util.js';
import { toast } from '../core/dialogs.js';
import { compileExpression } from './graphcalc-engine.js';

const STORE_KEY = 'os16.graphcalc.v1';
const MAX_EQUATIONS = 12;

const STYLES = Object.freeze([
  { color: '#000000', dash: [], swatch: 'linear-gradient(90deg,#000,#000)' },
  { color: '#4d4d4d', dash: [8, 5], swatch: 'repeating-linear-gradient(90deg,#4d4d4d 0 8px,transparent 8px 13px)' },
  { color: '#8c8c8c', dash: [2, 4], swatch: 'repeating-linear-gradient(90deg,#8c8c8c 0 2px,transparent 2px 6px)' },
  { color: '#262626', dash: [10, 4, 2, 4], swatch: 'repeating-linear-gradient(90deg,#262626 0 10px,transparent 10px 14px,#262626 14px 16px,transparent 16px 20px)' },
  { color: '#666666', dash: [], swatch: 'linear-gradient(90deg,#666,#666)' },
  { color: '#a3a3a3', dash: [6, 4], swatch: 'repeating-linear-gradient(90deg,#a3a3a3 0 6px,transparent 6px 10px)' }
]);

const GRID_MINOR = '#eeeeee';
const GRID_MAJOR = '#d5d5d5';
const AXIS_INK = '#161616';
const LABEL_INK = '#3d3d3d';
const FONT = '11px "Segoe UI", system-ui, sans-serif';

function loadState() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(STORE_KEY)); } catch { /* corrupt or unavailable */ }
  const s = raw && typeof raw === 'object' ? raw : {};

  const equations = [];
  if (Array.isArray(s.equations)) {
    for (const e of s.equations.slice(0, MAX_EQUATIONS)) {
      if (!e || typeof e.expr !== 'string') continue;
      equations.push({
        id: Number.isFinite(e.id) ? e.id : equations.length + 1,
        expr: e.expr.slice(0, 500),
        visible: e.visible !== false,
        style: Number.isInteger(e.style) ? Math.max(0, Math.min(STYLES.length - 1, e.style)) : equations.length % STYLES.length
      });
    }
  }
  if (!equations.length) {
    equations.push({ id: 1, expr: 'sin(x)', visible: true, style: 0 });
  }

  let windowState = null;
  if (s.window && ['xmin', 'xmax', 'ymin', 'ymax'].every((k) => Number.isFinite(s.window[k]))) {
    if (s.window.xmin < s.window.xmax && s.window.ymin < s.window.ymax) {
      windowState = {
        xmin: s.window.xmin, xmax: s.window.xmax,
        ymin: s.window.ymin, ymax: s.window.ymax
      };
    }
  }

  return {
    equations,
    window: windowState,
    angle: s.angle === 'deg' ? 'deg' : 'rad'
  };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function niceStep(range, targetPx, pixels) {
  const raw = Math.abs(range) * targetPx / Math.max(1, pixels);
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  const mult = n <= 1.5 ? 1 : n <= 3.5 ? 2 : n <= 7.5 ? 5 : 10;
  return mult * pow;
}

function formatTick(v, step) {
  if (!Number.isFinite(v) || Math.abs(v) < Math.abs(step) * 1e-9) return '0';
  const a = Math.abs(v);
  if (a >= 1e6 || a < 1e-5) {
    const [m, ex] = v.toExponential(1).split('e');
    return `${m.replace(/\.?0+$/, '')}e${Number(ex)}`;
  }
  const decimals = clamp(-Math.floor(Math.log10(Math.abs(step))), 0, 8);
  return String(Number(v.toFixed(decimals)));
}

function formatValue(n) {
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '0';
  const a = Math.abs(n);
  if (a >= 1e6 || a < 1e-4) {
    const [m, ex] = n.toExponential(3).split('e');
    return `${m.replace(/\.?0+$/, '')}e${Number(ex)}`;
  }
  return String(Number(n.toPrecision(6)));
}

const SUBSCRIPTS = '₀₁₂₃₄₅₆₇₈₉';
const subscript = (n) => String(n).split('').map((d) => SUBSCRIPTS[+d] ?? d).join('');

function defaultWindowFor(w, h) {
  const xr = 20;
  const aspect = w > 0 && h > 0 ? h / w : 0.62;
  const yr = clamp(xr * aspect, 2, 300);
  return { xmin: -xr / 2, xmax: xr / 2, ymin: -yr / 2, ymax: yr / 2 };
}

function swatchFor(style) {
  return STYLES[((style % STYLES.length) + STYLES.length) % STYLES.length].swatch;
}

export const graphCalcApp = {
  id: 'graphcalc',
  name: 'GraphCalc',
  icon: 'calc',
  defaultSize: [900, 620],
  singleton: true,

  launch(body, args, ctx) {
    const saved = loadState();
    let equations = saved.equations;
    let angle = saved.angle;
    let view = saved.window || defaultWindowFor(800, 500);
    let needInitialWindow = !saved.window;

    let nextId = equations.reduce((m, e) => Math.max(m, e.id), 0) + 1;
    let trace = false;
    let tracePoint = null;
    let tableOpen = false;
    let windowOpen = false;
    let lastPointer = null;
    let saveTimer = 0;
    let drawTimer = 0;
    let cw = 0, ch = 0, dpr = 1;

    body.innerHTML = `
      <div class="gc-app">
        <aside class="gc-sidebar">
          <div class="gc-side-head">
            <div>
              <span class="gc-eyebrow">Equations</span>
              <span class="gc-count" id="gc-count"></span>
            </div>
            <button type="button" class="gc-icon-btn" id="gc-add" title="Add equation" aria-label="Add equation">${iconHTML('plus', 15)}</button>
          </div>
          <div class="gc-list" id="gc-list"></div>
          <div class="gc-side-tools">
            <button type="button" class="gc-tool-btn" id="gc-window-btn" aria-pressed="false">${iconHTML('sliders', 14)}<span>Window</span></button>
            <button type="button" class="gc-tool-btn" id="gc-table-btn" aria-pressed="false">${iconHTML('table', 14)}<span>Table</span></button>
            <button type="button" class="gc-tool-btn" id="gc-export-btn">${iconHTML('download', 14)}<span>Export</span></button>
          </div>
          <div class="gc-window-panel" id="gc-window-panel" hidden>
            <div class="gc-window-grid">
              <label>X min<input type="number" step="any" id="gc-xmin" inputmode="decimal"></label>
              <label>X max<input type="number" step="any" id="gc-xmax" inputmode="decimal"></label>
              <label>Y min<input type="number" step="any" id="gc-ymin" inputmode="decimal"></label>
              <label>Y max<input type="number" step="any" id="gc-ymax" inputmode="decimal"></label>
              <label class="gc-angle-field">Angle
                <select id="gc-angle">
                  <option value="rad">Radians</option>
                  <option value="deg">Degrees</option>
                </select>
              </label>
            </div>
            <div class="gc-window-error" id="gc-window-error"></div>
            <div class="gc-window-actions">
              <button type="button" class="app-btn primary" id="gc-window-apply">Apply</button>
              <button type="button" class="app-btn" id="gc-window-reset">Reset view</button>
            </div>
          </div>
        </aside>

        <section class="gc-main">
          <div class="gc-graph-wrap" id="gc-graph-wrap">
            <canvas class="gc-canvas" id="gc-canvas" tabindex="0" aria-label="Graph canvas"></canvas>
            <div class="gc-float-tools" role="toolbar" aria-label="Graph view controls">
              <button type="button" class="gc-float-btn" id="gc-zoom-in" title="Zoom in">${iconHTML('zoom-in', 16)}</button>
              <button type="button" class="gc-float-btn" id="gc-zoom-out" title="Zoom out">${iconHTML('zoom-out', 16)}</button>
              <button type="button" class="gc-float-btn" id="gc-fit" title="Reset view">${iconHTML('fit', 16)}</button>
              <span class="gc-float-sep"></span>
              <button type="button" class="gc-float-btn" id="gc-trace-btn" title="Trace" aria-pressed="false">${iconHTML('target', 16)}</button>
            </div>
            <div class="gc-hint" id="gc-hint">Drag to pan · scroll or pinch to zoom</div>
          </div>

          <div class="gc-table-pane" id="gc-table-pane" hidden>
            <div class="gc-table-head">
              <span>Table</span>
              <button type="button" class="gc-icon-btn" id="gc-table-close" title="Close table" aria-label="Close table">${iconHTML('close', 13)}</button>
            </div>
            <div class="gc-table-scroll"><table class="gc-table" id="gc-table"></table></div>
          </div>

          <div class="gc-status">
            <span class="gc-status-coords" id="gc-coords">x — · y —</span>
            <span class="gc-status-window" id="gc-window-status"></span>
            <span class="gc-status-angle" id="gc-angle-status"></span>
          </div>
        </section>
      </div>`;

    const $ = (id) => body.querySelector('#' + id);
    const canvas = $('gc-canvas');
    const graphWrap = $('gc-graph-wrap');
    const g = canvas.getContext('2d');
    const listEl = $('gc-list');
    const countEl = $('gc-count');
    const windowPanel = $('gc-window-panel');
    const windowBtn = $('gc-window-btn');
    const tableBtn = $('gc-table-btn');
    const tablePane = $('gc-table-pane');
    const tableEl = $('gc-table');
    const coordsEl = $('gc-coords');
    const windowStatusEl = $('gc-window-status');
    const angleStatusEl = $('gc-angle-status');
    const hintEl = $('gc-hint');
    const traceBtn = $('gc-trace-btn');

    // ---------- State ----------
    function saveNow() {
      clearTimeout(saveTimer);
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify({
          v: 1,
          equations: equations.map(({ id, expr, visible, style }) => ({ id, expr, visible, style })),
          window: view,
          angle
        }));
      } catch { /* storage unavailable */ }
    }
    function saveSoon() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNow, 300);
    }

    function compile(eq) {
      if (!eq.expr.trim()) {
        eq.fn = null;
        eq.error = '';
        return;
      }
      const res = compileExpression(eq.expr, { angle });
      eq.fn = res.ok ? res.fn : null;
      eq.error = res.ok ? '' : res.error;
    }

    function recompileAll() {
      for (const eq of equations) compile(eq);
    }
    recompileAll();

    function eqName(eq) {
      return 'y' + subscript(equations.indexOf(eq) + 1);
    }

    function updateCount() {
      countEl.textContent = `${equations.length} function${equations.length === 1 ? '' : 's'}`;
    }

    // ---------- Coordinate transforms ----------
    const xToPx = (x) => (x - view.xmin) / (view.xmax - view.xmin) * cw;
    const yToPx = (y) => ch - (y - view.ymin) / (view.ymax - view.ymin) * ch;
    const pxToX = (px) => view.xmin + px / cw * (view.xmax - view.xmin);
    const pxToY = (py) => view.ymin + (1 - py / ch) * (view.ymax - view.ymin);

    function zoomAt(px, py, factor) {
      if (!Number.isFinite(factor) || factor <= 0) return;
      const x = pxToX(clamp(px, 0, cw));
      const y = pxToY(clamp(py, 0, ch));
      const xr = (view.xmax - view.xmin) / factor;
      const yr = (view.ymax - view.ymin) / factor;
      view.xmin = x - (x - view.xmin) / factor;
      view.xmax = view.xmin + xr;
      view.ymin = y - (y - view.ymin) / factor;
      view.ymax = view.ymin + yr;
    }

    function panByPixels(dx, dy) {
      const ux = dx / Math.max(1, cw) * (view.xmax - view.xmin);
      const uy = dy / Math.max(1, ch) * (view.ymax - view.ymin);
      view.xmin -= ux; view.xmax -= ux;
      view.ymin += uy; view.ymax += uy;
    }

    function resetView() {
      view = defaultWindowFor(cw || 800, ch || 500);
      needInitialWindow = false;
      populateWindowPanel();
      updateWindowStatus();
      saveNow();
      draw();
    }

    // ---------- Drawing ----------
    function draw() {
      if (!cw || !ch || !g) return;
      renderPlot(g, cw, ch, true);
      if (tableOpen) renderTable();
    }

    function scheduleDraw() {
      if (drawTimer) return;
      drawTimer = requestAnimationFrame(() => {
        drawTimer = 0;
        draw();
      });
    }

    function renderPlot(ctx2d, w, h, withTrace) {
      ctx2d.save();
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, w, h);

      const xr = view.xmax - view.xmin;
      const yr = view.ymax - view.ymin;
      const xStep = niceStep(xr, 78, w);
      const yStep = niceStep(yr, 66, h);
      const xMinor = xStep / 5;
      const yMinor = yStep / 5;

      const forLines = (min, max, step, fn) => {
        const start = Math.ceil(min / step);
        const end = Math.floor(max / step);
        for (let i = start; i <= end; i++) fn(i * step);
      };

      // Minor grid
      if (xMinor / xr * w >= 6) {
        ctx2d.strokeStyle = GRID_MINOR;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        forLines(view.xmin, view.xmax, xMinor, (x) => {
          const px = xToPx(x);
          ctx2d.moveTo(px, 0); ctx2d.lineTo(px, h);
        });
        ctx2d.stroke();
      }
      if (yMinor / yr * h >= 6) {
        ctx2d.strokeStyle = GRID_MINOR;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        forLines(view.ymin, view.ymax, yMinor, (y) => {
          const py = yToPx(y);
          ctx2d.moveTo(0, py); ctx2d.lineTo(w, py);
        });
        ctx2d.stroke();
      }

      // Major grid
      ctx2d.strokeStyle = GRID_MAJOR;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      forLines(view.xmin, view.xmax, xStep, (x) => {
        const px = xToPx(x);
        ctx2d.moveTo(px, 0); ctx2d.lineTo(px, h);
      });
      forLines(view.ymin, view.ymax, yStep, (y) => {
        const py = yToPx(y);
        ctx2d.moveTo(0, py); ctx2d.lineTo(w, py);
      });
      ctx2d.stroke();

      // Axes
      const axisY = 0 >= view.ymin && 0 <= view.ymax ? yToPx(0) : null;
      const axisX = 0 >= view.xmin && 0 <= view.xmax ? xToPx(0) : null;
      ctx2d.strokeStyle = AXIS_INK;
      ctx2d.fillStyle = AXIS_INK;
      ctx2d.lineWidth = 1.5;
      if (axisY != null) {
        ctx2d.beginPath(); ctx2d.moveTo(0, axisY); ctx2d.lineTo(w, axisY); ctx2d.stroke();
        ctx2d.beginPath();
        ctx2d.moveTo(w - 1, axisY);
        ctx2d.lineTo(w - 8, axisY - 4);
        ctx2d.lineTo(w - 8, axisY + 4);
        ctx2d.closePath(); ctx2d.fill();
      }
      if (axisX != null) {
        ctx2d.beginPath(); ctx2d.moveTo(axisX, h); ctx2d.lineTo(axisX, 0); ctx2d.stroke();
        ctx2d.beginPath();
        ctx2d.moveTo(axisX, 1);
        ctx2d.lineTo(axisX - 4, 8);
        ctx2d.lineTo(axisX + 4, 8);
        ctx2d.closePath(); ctx2d.fill();
      }

      // Curves
      for (const eq of equations) {
        if (!eq.visible || !eq.fn) continue;
        const style = STYLES[((eq.style % STYLES.length) + STYLES.length) % STYLES.length];
        ctx2d.save();
        ctx2d.strokeStyle = style.color;
        ctx2d.lineWidth = 1.9;
        ctx2d.lineJoin = 'round';
        ctx2d.lineCap = 'round';
        ctx2d.setLineDash(style.dash);

        const samples = Math.max(2, Math.round(w));
        let pen = false;
        let prevPy = 0;
        ctx2d.beginPath();
        for (let i = 0; i <= samples; i++) {
          const x = view.xmin + (i / samples) * xr;
          let y;
          try { y = eq.fn(x); } catch { y = NaN; }
          const py = h - (y - view.ymin) / yr * h;
          if (!Number.isFinite(y) || !Number.isFinite(py)) {
            pen = false;
            continue;
          }
          const drawPy = clamp(py, -h * 4, h * 5);
          if (pen && Math.abs(py - prevPy) > h * 3) pen = false;
          const px = (i / samples) * w;
          if (!pen) { ctx2d.moveTo(px, drawPy); pen = true; }
          else ctx2d.lineTo(px, drawPy);
          prevPy = py;
        }
        ctx2d.stroke();
        ctx2d.restore();
      }

      // Tick labels (drawn last so they stay readable over curves)
      ctx2d.save();
      ctx2d.font = FONT;
      ctx2d.fillStyle = LABEL_INK;

      const xLabelY = axisY != null ? Math.min(h - 15, axisY + 5) : h - 16;
      ctx2d.textAlign = 'center';
      ctx2d.textBaseline = 'top';
      forLines(view.xmin, view.xmax, xStep, (x) => {
        if (Math.abs(x) < xStep * 1e-9) return;
        const px = xToPx(x);
        if (px < 22 || px > w - 22) return;
        if (axisX != null && Math.abs(px - axisX) < 28) return;
        ctx2d.fillText(formatTick(x, xStep), px, xLabelY);
      });

      const yLabelX = axisX != null ? Math.max(30, axisX - 5) : (view.xmin > 0 ? 4 : w - 5);
      const yAlign = axisX != null || view.xmin > 0 ? 'right' : 'left';
      ctx2d.textAlign = yAlign;
      ctx2d.textBaseline = 'middle';
      forLines(view.ymin, view.ymax, yStep, (y) => {
        if (Math.abs(y) < yStep * 1e-9) return;
        const py = yToPx(y);
        if (py < 12 || py > h - 12) return;
        if (axisY != null && Math.abs(py - axisY) < 16) return;
        ctx2d.fillText(formatTick(y, yStep), yLabelX, py);
      });

      if (axisX != null && axisY != null) {
        ctx2d.textAlign = 'right';
        ctx2d.textBaseline = 'top';
        ctx2d.fillText('0', axisX - 5, axisY + 4);
      }
      ctx2d.restore();

      if (withTrace) drawTrace(ctx2d, w, h);
      ctx2d.restore();
    }

    function drawTrace(ctx2d, w, h) {
      if (!trace || !tracePoint) return;
      const eq = equations.find((e) => e.id === tracePoint.eqId);
      if (!eq) return;
      const px = xToPx(tracePoint.x);
      const py = yToPx(tracePoint.y);
      if (px < 0 || px > w || py < -10 || py > h + 10) return;

      const style = STYLES[((eq.style % STYLES.length) + STYLES.length) % STYLES.length];
      ctx2d.save();
      ctx2d.strokeStyle = 'rgba(0,0,0,.30)';
      ctx2d.lineWidth = 1;
      ctx2d.setLineDash([4, 4]);
      ctx2d.beginPath(); ctx2d.moveTo(px, 0); ctx2d.lineTo(px, h); ctx2d.stroke();
      ctx2d.beginPath(); ctx2d.moveTo(0, py); ctx2d.lineTo(w, py); ctx2d.stroke();
      ctx2d.setLineDash([]);

      ctx2d.fillStyle = '#ffffff';
      ctx2d.strokeStyle = style.color;
      ctx2d.lineWidth = 2;
      ctx2d.beginPath(); ctx2d.arc(px, py, 5, 0, Math.PI * 2); ctx2d.fill(); ctx2d.stroke();
      ctx2d.fillStyle = style.color;
      ctx2d.beginPath(); ctx2d.arc(px, py, 2.4, 0, Math.PI * 2); ctx2d.fill();

      const text = `${eqName(eq)} = ${formatValue(tracePoint.y)}`;
      ctx2d.font = FONT;
      const tw = ctx2d.measureText(text).width;
      const bw = tw + 14;
      const bh = 22;
      let bx = px + 12;
      let by = py - bh - 10;
      if (bx + bw > w - 4) bx = px - bw - 12;
      if (by < 4) by = py + 12;
      if (by + bh > h - 4) by = h - bh - 4;
      ctx2d.fillStyle = 'rgba(255,255,255,.96)';
      ctx2d.strokeStyle = style.color;
      ctx2d.lineWidth = 1.5;
      ctx2d.fillRect(bx, by, bw, bh);
      ctx2d.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
      ctx2d.fillStyle = '#111111';
      ctx2d.textAlign = 'left';
      ctx2d.textBaseline = 'middle';
      ctx2d.fillText(text, bx + 7, by + bh / 2);
      ctx2d.restore();
    }

    function resizeCanvas() {
      const rect = graphWrap.getBoundingClientRect();
      const w = Math.max(0, Math.floor(rect.width));
      const h = Math.max(0, Math.floor(rect.height));
      if (!w || !h) return;
      if (w === cw && h === ch && canvas.width) {
        draw();
        return;
      }
      cw = w; ch = h;
      dpr = Math.min(2.5, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (needInitialWindow) {
        view = defaultWindowFor(w, h);
        needInitialWindow = false;
        saveSoon();
      }
      updateWindowStatus();
      draw();
    }

    // ---------- Readouts ----------
    function updateWindowStatus() {
      windowStatusEl.textContent = `x [${formatValue(view.xmin)}, ${formatValue(view.xmax)}] · y [${formatValue(view.ymin)}, ${formatValue(view.ymax)}]`;
    }
    function updateAngleStatus() {
      angleStatusEl.textContent = angle === 'deg' ? 'DEG' : 'RAD';
    }
    function updateCoordsAt(local) {
      if (!local) return;
      const x = pxToX(clamp(local.x, 0, cw));
      const y = pxToY(clamp(local.y, 0, ch));
      coordsEl.textContent = `x = ${formatValue(x)} · y = ${formatValue(y)}`;
    }

    function pointerLocal(e) {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    function updateTraceAt(local) {
      if (!trace || !local) return;
      const x = pxToX(clamp(local.x, 0, cw));
      let best = null;
      let bestDist = Infinity;
      for (const eq of equations) {
        if (!eq.visible || !eq.fn) continue;
        let y;
        try { y = eq.fn(x); } catch { y = NaN; }
        if (!Number.isFinite(y)) continue;
        const py = yToPx(y);
        if (py < -40 || py > ch + 40) continue;
        const d = Math.abs(py - local.y);
        if (d < bestDist) { bestDist = d; best = { eq, y }; }
      }
      if (best) {
        tracePoint = { x, y: best.y, eqId: best.eq.id };
        coordsEl.textContent = `x = ${formatValue(x)} · y = ${formatValue(best.y)}`;
      } else {
        tracePoint = null;
        updateCoordsAt(local);
      }
      scheduleDraw();
    }

    // ---------- Equation list ----------
    function renderList() {
      listEl.innerHTML = equations.map((eq, i) => `
        <div class="gc-eq${eq.visible ? '' : ' off'}" data-id="${eq.id}">
          <button type="button" class="gc-eq-toggle" data-act="toggle" aria-pressed="${eq.visible}" title="${eq.visible ? 'Hide' : 'Show'} equation">
            ${iconHTML(eq.visible ? 'eye' : 'eye-off', 14)}
          </button>
          <span class="gc-swatch" style="background:${swatchFor(eq.style)}"></span>
          <div class="gc-eq-body">
            <div class="gc-eq-line">
              <span class="gc-y">y=</span>
              <input class="gc-eq-input" type="text" spellcheck="false" autocomplete="off" autocapitalize="off"
                     value="${esc(eq.expr)}" placeholder="sin(x)" aria-label="Equation ${i + 1}">
            </div>
            <div class="gc-eq-error"></div>
          </div>
          <button type="button" class="gc-eq-del" data-act="del" title="Remove equation" aria-label="Remove equation">${iconHTML('close', 12)}</button>
        </div>`).join('');

      for (const eq of equations) {
        if (!eq.error) continue;
        const row = listEl.querySelector(`.gc-eq[data-id="${eq.id}"] .gc-eq-error`);
        if (row) row.textContent = eq.error;
      }
      updateCount();
    }

    function focusLastInput() {
      requestAnimationFrame(() => {
        const inputs = listEl.querySelectorAll('.gc-eq-input');
        inputs[inputs.length - 1]?.focus();
      });
    }

    function addEquation() {
      if (equations.length >= MAX_EQUATIONS) {
        toast(`GraphCalc supports up to ${MAX_EQUATIONS} equations at once.`, { danger: true });
        return;
      }
      equations.push({
        id: nextId++,
        expr: '',
        visible: true,
        style: equations.length % STYLES.length
      });
      renderList();
      focusLastInput();
      scheduleDraw();
      saveSoon();
    }

    function removeEquation(id) {
      const i = equations.findIndex((e) => e.id === id);
      if (i < 0) return;
      if (equations.length === 1) {
        equations[0].expr = '';
        compile(equations[0]);
      } else {
        equations.splice(i, 1);
      }
      renderList();
      scheduleDraw();
      saveSoon();
    }

    function toggleEquation(id) {
      const eq = equations.find((e) => e.id === id);
      if (!eq) return;
      eq.visible = !eq.visible;
      const row = listEl.querySelector(`.gc-eq[data-id="${eq.id}"]`);
      row?.classList.toggle('off', !eq.visible);
      const btn = row?.querySelector('[data-act="toggle"]');
      if (btn) {
        btn.setAttribute('aria-pressed', String(eq.visible));
        btn.title = eq.visible ? 'Hide equation' : 'Show equation';
        btn.innerHTML = iconHTML(eq.visible ? 'eye' : 'eye-off', 14);
      }
      scheduleDraw();
      saveSoon();
    }

    listEl.addEventListener('input', (e) => {
      const input = e.target.closest('.gc-eq-input');
      if (!input) return;
      const row = input.closest('.gc-eq');
      const eq = equations.find((x) => String(x.id) === row?.dataset.id);
      if (!eq) return;
      eq.expr = input.value;
      compile(eq);
      const err = row.querySelector('.gc-eq-error');
      if (err) err.textContent = eq.error;
      scheduleDraw();
      saveSoon();
    });

    listEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      const row = e.target.closest('.gc-eq');
      if (!btn || !row) return;
      const id = Number(row.dataset.id);
      if (btn.dataset.act === 'toggle') toggleEquation(id);
      else if (btn.dataset.act === 'del') removeEquation(id);
    });

    listEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('.gc-eq-input')) {
        e.preventDefault();
        addEquation();
      }
    });

    $('gc-add').addEventListener('click', addEquation);

    // ---------- Table ----------
    function renderTable() {
      if (!tableOpen) return;
      const visible = equations.filter((eq) => eq.visible && eq.expr.trim());
      if (!visible.length) {
        tableEl.innerHTML = '<tbody><tr><td class="gc-table-empty">No visible equations</td></tr></tbody>';
        return;
      }

      const step = niceStep(view.xmax - view.xmin, 58, cw || 420);
      const start = Math.ceil(view.xmin / step) * step;
      const rows = 13;

      let html = '<thead><tr><th scope="col">x</th>';
      for (const eq of visible) {
        html += `<th scope="col" title="${esc(eq.expr)}">${eqName(eq)}</th>`;
      }
      html += '</tr></thead><tbody>';

      for (let i = 0; i < rows; i++) {
        const x = start + i * step;
        if (x > view.xmax + step * 0.5) break;
        html += `<tr><td>${formatValue(x)}</td>`;
        for (const eq of visible) {
          let y = NaN;
          if (eq.fn) { try { y = eq.fn(x); } catch { y = NaN; } }
          html += `<td>${Number.isFinite(y) ? formatValue(y) : '—'}</td>`;
        }
        html += '</tr>';
      }
      tableEl.innerHTML = html + '</tbody>';
    }

    function setTable(open) {
      tableOpen = open;
      tablePane.hidden = !open;
      tableBtn.setAttribute('aria-pressed', String(open));
      if (open) renderTable();
      requestAnimationFrame(resizeCanvas);
    }

    tableBtn.addEventListener('click', () => setTable(!tableOpen));
    $('gc-table-close').addEventListener('click', () => setTable(false));

    // ---------- Window settings ----------
    function populateWindowPanel() {
      $('gc-xmin').value = String(Number(view.xmin.toPrecision(8)));
      $('gc-xmax').value = String(Number(view.xmax.toPrecision(8)));
      $('gc-ymin').value = String(Number(view.ymin.toPrecision(8)));
      $('gc-ymax').value = String(Number(view.ymax.toPrecision(8)));
      $('gc-angle').value = angle;
      $('gc-window-error').textContent = '';
    }

    function setWindowPanel(open) {
      windowOpen = open;
      windowPanel.hidden = !open;
      windowBtn.setAttribute('aria-pressed', String(open));
      if (open) populateWindowPanel();
    }

    windowBtn.addEventListener('click', () => setWindowPanel(!windowOpen));

    $('gc-window-apply').addEventListener('click', () => {
      const vals = ['gc-xmin', 'gc-xmax', 'gc-ymin', 'gc-ymax'].map((id) => parseFloat($(id).value));
      const errorEl = $('gc-window-error');
      if (vals.some((v) => !Number.isFinite(v))) {
        errorEl.textContent = 'All four bounds must be numbers.';
        return;
      }
      const [xmin, xmax, ymin, ymax] = vals;
      if (xmin >= xmax || ymin >= ymax) {
        errorEl.textContent = 'Minimum must be less than maximum on both axes.';
        return;
      }
      errorEl.textContent = '';
      view = { xmin, xmax, ymin, ymax };
      const nextAngle = $('gc-angle').value === 'deg' ? 'deg' : 'rad';
      if (nextAngle !== angle) {
        angle = nextAngle;
        recompileAll();
        renderList();
      }
      updateWindowStatus();
      updateAngleStatus();
      saveNow();
      draw();
    });

    $('gc-window-reset').addEventListener('click', resetView);

    // ---------- Trace / zoom / pan ----------
    const pointers = new Map();
    let gesture = null;

    function pinchState() {
      const pts = [...pointers.values()].slice(0, 2);
      if (pts.length < 2) return null;
      const dx = pts[0].x - pts[1].x;
      const dy = pts[0].y - pts[1].y;
      return {
        dist: Math.hypot(dx, dy),
        mid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 }
      };
    }

    function hideHint() {
      hintEl.classList.add('is-hidden');
    }

    function setTrace(on) {
      trace = on;
      traceBtn.setAttribute('aria-pressed', String(on));
      canvas.classList.toggle('gc-trace-on', on);
      if (on) {
        if (lastPointer) updateTraceAt(lastPointer);
      } else {
        tracePoint = null;
        draw();
      }
    }

    traceBtn.addEventListener('click', () => setTrace(!trace));

    canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      hideHint();
      try { canvas.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      lastPointer = pointerLocal(e);

      if (pointers.size === 1) {
        if (trace) {
          gesture = { mode: 'trace' };
          updateTraceAt(lastPointer);
        } else {
          gesture = { mode: 'pan', lastX: e.clientX, lastY: e.clientY };
          canvas.classList.add('gc-panning');
        }
      } else if (pointers.size === 2) {
        const state = pinchState();
        if (state) gesture = { mode: 'pinch', ...state };
        canvas.classList.remove('gc-panning');
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      lastPointer = pointerLocal(e);
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (gesture?.mode === 'pinch') {
        const state = pinchState();
        if (state && gesture.dist > 0) {
          const rect = canvas.getBoundingClientRect();
          const factor = state.dist / gesture.dist;
          if (Number.isFinite(factor) && factor > 0 && Math.abs(factor - 1) > 1e-4) {
            zoomAt(gesture.mid.x - rect.left, gesture.mid.y - rect.top, factor);
          }
          panByPixels(state.mid.x - gesture.mid.x, state.mid.y - gesture.mid.y);
          gesture = { mode: 'pinch', ...state };
          scheduleDraw();
          saveSoon();
        }
        return;
      }

      if (gesture?.mode === 'pan') {
        const dx = e.clientX - gesture.lastX;
        const dy = e.clientY - gesture.lastY;
        if (dx || dy) {
          panByPixels(dx, dy);
          gesture.lastX = e.clientX;
          gesture.lastY = e.clientY;
          scheduleDraw();
          saveSoon();
        }
        updateCoordsAt(lastPointer);
        return;
      }

      if (trace) updateTraceAt(lastPointer);
      else updateCoordsAt(lastPointer);
    });

    const endPointer = (e) => {
      pointers.delete(e.pointerId);
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      if (pointers.size === 1) {
        const p = [...pointers.values()][0];
        if (trace) {
          gesture = { mode: 'trace' };
          canvas.classList.remove('gc-panning');
        } else {
          gesture = { mode: 'pan', lastX: p.x, lastY: p.y };
          canvas.classList.add('gc-panning');
        }
      } else if (pointers.size === 0) {
        gesture = null;
        canvas.classList.remove('gc-panning');
        saveSoon();
      }
    };
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      hideHint();
      const p = pointerLocal(e);
      const factor = clamp(Math.exp(-e.deltaY * 0.0015), 0.2, 5);
      zoomAt(p.x, p.y, factor);
      scheduleDraw();
      saveSoon();
    }, { passive: false });

    canvas.addEventListener('dblclick', resetView);

    canvas.addEventListener('keydown', (e) => {
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(cw / 2, ch / 2, 1.25); scheduleDraw(); saveSoon(); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(cw / 2, ch / 2, 0.8); scheduleDraw(); saveSoon(); }
      else if (e.key === '0') { e.preventDefault(); resetView(); }
      else if (e.key.toLowerCase() === 't') { e.preventDefault(); setTrace(!trace); }
    });

    $('gc-zoom-in').addEventListener('click', () => { zoomAt(cw / 2, ch / 2, 1.25); scheduleDraw(); saveSoon(); });
    $('gc-zoom-out').addEventListener('click', () => { zoomAt(cw / 2, ch / 2, 0.8); scheduleDraw(); saveSoon(); });
    $('gc-fit').addEventListener('click', resetView);

    // ---------- Export ----------
    $('gc-export-btn').addEventListener('click', () => {
      if (!cw || !ch) return;
      const scale = 2;
      const out = document.createElement('canvas');
      out.width = Math.round(cw * scale);
      out.height = Math.round(ch * scale);
      const outCtx = out.getContext('2d');
      outCtx.scale(scale, scale);
      renderPlot(outCtx, cw, ch, false);
      out.toBlob((blob) => {
        if (!blob) { toast('Couldn’t export the graph.', { danger: true }); return; }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'graph.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        toast('Graph exported as graph.png.');
      }, 'image/png');
    });

    // ---------- Boot the view ----------
    renderList();
    updateWindowStatus();
    updateAngleStatus();

    const ro = new ResizeObserver(resizeCanvas);
    ro.observe(graphWrap);
    ctx.onCleanup(() => { ro.disconnect(); saveNow(); });
    ctx.onFocus(() => { requestAnimationFrame(resizeCanvas); });
    ctx.onBeforeClose(() => { saveNow(); return true; });

    requestAnimationFrame(resizeCanvas);
  }
};
