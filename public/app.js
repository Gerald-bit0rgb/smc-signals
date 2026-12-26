import {
  createDrawingRetryController,
  isDrawingRequestRetryable,
  isDrawingResponseCurrent,
} from './drawing-sync.js';
import {
  crossedLevel,
  drawingStorageKey,
  isManualDrawingValid,
  MAX_MANUAL_DRAWINGS,
  readManualDrawings,
  snapManualPrice,
  writeManualDrawings,
} from './manual-drawings.js';
import { replayMetrics } from './replay-stats.js';

const $ = (id) => document.getElementById(id);
const TFS = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800 };
const DEFAULT_HTF = { '1m': '15m', '5m': '1h', '15m': '4h', '30m': '4h', '1h': '4h', '4h': '1d', '1d': '1w' };
const STRATEGIES = { standard: 'Standard', 'htf-zones': 'HTF zones experiment (15m / 4h)' };
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

const state = {
  markets: [], id: load('id', 'binance:BTCUSDT'), ltf: load('ltf', '15m'), htf: load('htf', '4h'),
  strategy: load('strategy', 'standard'),
  category: 'all', source: 'all', watch: load('watch', ['binance:BTCUSDT', 'binance:ETHUSDT', 'deriv:frxEURUSD', 'deriv:frxXAUUSD', 'deriv:OTC_NDX']),
  alerts: false, lastStatus: null, es: null, data: null,
  drawingAI: false, drawingSignature: '', drawingSourceSignature: '', drawingRequestId: 0,
  drawingInFlight: null,
  manualTool: null, pendingManualPoint: null, lastManualFrame: 'ltf', manualLastPrices: { ltf: null, htf: null },
  magnetMode: load('magnetMode', 'off'), drawAlert: false,
  audioContext: null,
  aiCommentaryKey: '',
};
const aiCommentaryKey = () => `${state.id}|${state.ltf}|${state.htf}|${state.strategy}`;
if (!['off', 'weak', 'strong'].includes(state.magnetMode)) state.magnetMode = 'off';
window.smcSignalState = () => state.markets.length
  ? [[...new Set([state.id, ...state.watch])].slice(0, 51).join(), state.ltf, state.htf, state.strategy]
  : null;
const drawingRetry = createDrawingRetryController((sourceSignature) => {
  if (state.drawingSourceSignature === sourceSignature && state.analysis) {
    updateDrawingIntelligence(state.analysis);
  }
});
// The pairs that stayed ahead after costs in both halves of the backtest. Added once, so removing one sticks.
if (!load('bestAdded', false)) {
  state.watch = [...new Set(['deriv:OTC_DJI', 'binance:BNBUSDT', 'binance:BTCUSDT', 'binance:SOLUSDT', 'deriv:OTC_GDAXI', ...state.watch])].slice(0, 50);
  save('watch', state.watch); save('bestAdded', true);
}
if (!DEFAULT_HTF[state.ltf]) { state.ltf = '15m'; state.htf = '4h'; }
if (!Object.hasOwn(STRATEGIES, state.strategy)
  || (state.strategy === 'htf-zones' && (state.ltf !== '15m' || state.htf !== '4h'))) state.strategy = 'standard';
const market = () => state.markets.find((m) => m.id === state.id);
const fmt = (v) => v.toLocaleString('en-US', { minimumFractionDigits: market().decimals, maximumFractionDigits: market().decimals });

// ---------- Colours ----------
// [buy / rising, sell / falling]
const PALETTES = {
  blue: ['Blue / Orange', '#3b9dff', '#ff9f43'],
  teal: ['Teal / Pink', '#2dd4bf', '#f472b6'],
  violet: ['Cyan / Violet', '#22d3ee', '#a78bfa'],
  gold: ['Gold / Blue', '#facc15', '#5b8cff'],
  mono: ['White / Grey', '#f1f5f9', '#64748b'],
  classic: ['Green / Red', '#10b981', '#f87171'],
};
const ENTRY = '#d5d9e6'; // neutral, so it never looks like either side
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join();
let palette = load('palette', 'classic'), UP, DOWN;
function usePalette(name) {
  palette = PALETTES[name] ? name : 'blue';
  [, UP, DOWN] = PALETTES[palette];
  const css = document.documentElement.style;
  for (const [k, v] of [['up', UP], ['down', DOWN]]) { css.setProperty(`--${k}`, v); css.setProperty(`--${k}-rgb`, rgbOf(v)); }
}
usePalette(palette);
const candleColors = () => ({ upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN });

// ---------- Charts with zone and structure overlay ----------
const AI_DRAWING_TYPES = new Set([
  'swing', 'BOS', 'CHoCH', 'MSS', 'sweep', 'OB', 'BRK', 'FVG', 'IFVG', 'RB',
  'premium', 'discount', 'equilibrium',
]);
function validAIDrawing(drawing) {
  if (!drawing || typeof drawing !== 'object' || typeof drawing.id !== 'string'
    || !['ltf', 'htf'].includes(drawing.frame) || !AI_DRAWING_TYPES.has(drawing.type)
    || typeof drawing.aiLabel !== 'string' || !drawing.aiLabel.trim()
    || drawing.aiLabel.length > 40 || drawing.id.length > 160
    || !Number.isFinite(drawing.aiConfidence) || drawing.aiConfidence < 0 || drawing.aiConfidence > 1) return false;
  if (drawing.type === 'swing' || drawing.type === 'sweep') {
    return Number.isFinite(drawing.time) && drawing.time > 0 && Number.isFinite(drawing.price) && drawing.price > 0;
  }
  if (['BOS', 'CHoCH', 'MSS'].includes(drawing.type)) {
    return Number.isFinite(drawing.from) && drawing.from > 0 && Number.isFinite(drawing.to)
      && drawing.to >= drawing.from && Number.isFinite(drawing.price) && drawing.price > 0
      && (drawing.dir === 1 || drawing.dir === -1);
  }
  if (['premium', 'discount'].includes(drawing.type)) {
    return Number.isFinite(drawing.from) && drawing.from > 0 && Number.isFinite(drawing.to)
      && drawing.to >= drawing.from && Number.isFinite(drawing.top) && drawing.top > 0
      && Number.isFinite(drawing.bottom) && drawing.bottom > 0 && drawing.top > drawing.bottom;
  }
  if (drawing.type === 'equilibrium') {
    return Number.isFinite(drawing.from) && drawing.from > 0 && Number.isFinite(drawing.to)
      && drawing.to >= drawing.from && Number.isFinite(drawing.price) && drawing.price > 0;
  }
  return Number.isFinite(drawing.time) && drawing.time > 0 && Number.isFinite(drawing.top) && drawing.top > 0
    && Number.isFinite(drawing.bottom) && drawing.bottom > 0 && drawing.top > drawing.bottom
    && (drawing.dir === 1 || drawing.dir === -1);
}

class Overlay {
  constructor() { this.data = null; this.aiDrawings = []; this.manualDrawings = []; }
  attached({ chart, series, requestUpdate }) { this.chart = chart; this.series = series; this.request = requestUpdate; }
  set(data) { this.data = data; this.request?.(); }
  setPlan(plan) { this.plan = plan; this.request?.(); }
  setManualDrawings(drawings) { this.manualDrawings = drawings; this.request?.(); }
  setAIDrawings(drawings) {
    const seen = new Set();
    this.aiDrawings = (Array.isArray(drawings) ? drawings : []).filter((drawing) => {
      if (!validAIDrawing(drawing) || seen.has(drawing.id)) return false;
      seen.add(drawing.id);
      return true;
    }).slice(0, 40);
    this.request?.();
  }
  // The locked trade: sell colour from entry to stop, buy colour from entry to target, starting where it was found.
  drawTrade(g, width, x, y) {
    const p = this.plan;
    if (!p) return;
    const entry = y(p.entry), sl = y(p.sl), tp = y(p.tp2);
    if (entry == null || sl == null || tp == null) return;
    const left = Math.max(0, x(p.createdAt));
    for (const [edge, rgb] of [[sl, rgbOf(DOWN)], [tp, rgbOf(UP)]]) {
      g.fillStyle = `rgba(${rgb},0.12)`;
      g.fillRect(left, Math.min(entry, edge), width - left, Math.abs(edge - entry));
    }
    const top = y(p.zone.top), bottom = y(p.zone.bottom), from = Math.max(0, x(p.zone.time));
    g.strokeStyle = ENTRY;
    g.lineWidth = 1.5;
    g.strokeRect(from, top, width - from, Math.max(1, bottom - top));
    g.fillStyle = ENTRY;
    const names = { OB: 'order block', BRK: 'breaker block', FVG: 'fair value gap', IFVG: 'inverse fair value gap', RB: 'rejection block', PD: p.dir === 1 ? 'discount zone' : 'premium zone' };
    const label = `Pullback zone · ${p.zone.kind === 'PD' ? '' : p.zone.frame === 'higher' ? 'higher TF ' : ''}${names[p.zone.kind]}`;
    g.fillText(label, width - g.measureText(label).width - 6, p.dir === 1 ? sl + 12 : sl - 5);
    g.lineWidth = 1;
  }
  updateAllViews() {}
  paneViews() { return [{ zOrder: () => 'bottom', renderer: () => ({ draw: (t) => this.draw(t) }) }]; }
  drawAIDrawings(g, width, x, y, near) {
    const selected = [...this.aiDrawings].sort((a, b) => b.aiConfidence - a.aiConfidence);
    const annotate = (text, px, py) => {
      if (px == null || py == null) return;
      g.fillStyle = '#f5c842';
      g.fillText(`AI · ${text}`, Math.min(width - g.measureText(`AI · ${text}`).width - 6, px + 6), py - 8);
    };
    const sameZone = (a, b) => a.kind === b.type && a.time === b.time
      && a.top === b.top && a.bottom === b.bottom && a.dir === b.dir;
    for (const drawing of selected) {
      if (drawing.frame !== (this.frame || 'ltf')) continue;
      const label = drawing.aiLabel.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 40);
      if (drawing.type === 'swing') {
        const point = this.data.legs.find((leg) => leg.time === drawing.time && leg.price === drawing.price);
        if (point) annotate(label, x(point.time), y(point.price));
        continue;
      }
      if (['BOS', 'CHoCH', 'MSS'].includes(drawing.type)) {
        const event = this.data.events.find((item) => item.from === drawing.from
          && item.to === drawing.to && item.price === drawing.price);
        const px = x(event ? (event.from + event.to) / 2 : (drawing.from + drawing.to) / 2);
        const py = y(drawing.price);
        if (py == null) continue;
        if (!event) {
          g.strokeStyle = '#f5c842';
          g.setLineDash([2, 3]);
          g.beginPath(); g.moveTo(x(drawing.from), py); g.lineTo(x(drawing.to), py); g.stroke();
          g.setLineDash([]);
        }
        annotate(label, px, py);
        continue;
      }
      if (drawing.type === 'sweep') {
        const sweep = this.data.sweeps.find((item) => item.time === drawing.time
          && item.price === drawing.price && item.dir === drawing.dir);
        if (sweep) annotate(label, x(sweep.time), y(sweep.price));
        continue;
      }
      if (['premium', 'discount'].includes(drawing.type)) {
        const top = y(drawing.top), bottom = y(drawing.bottom), left = Math.max(0, x(drawing.from));
        if (top == null || bottom == null) continue;
        const color = drawing.type === 'discount' ? UP : DOWN;
        g.fillStyle = `rgba(${rgbOf(color)},0.08)`;
        g.fillRect(left, Math.min(top, bottom), width - left, Math.abs(bottom - top));
        g.strokeStyle = color;
        g.setLineDash([3, 3]);
        g.strokeRect(left, Math.min(top, bottom), width - left, Math.abs(bottom - top));
        g.setLineDash([]);
        annotate(label, left + 4, Math.min(top, bottom) + 12);
        continue;
      }
      if (drawing.type === 'equilibrium') {
        const py = y(drawing.price);
        if (py == null) continue;
        g.strokeStyle = '#d5d9e6';
        g.setLineDash([3, 3]);
        g.beginPath(); g.moveTo(Math.max(0, x(drawing.from)), py); g.lineTo(width, py); g.stroke();
        g.setLineDash([]);
        annotate(label, Math.max(0, x(drawing.from)), py);
        continue;
      }
      const zone = { kind: drawing.type, time: drawing.time, top: drawing.top, bottom: drawing.bottom, dir: drawing.dir };
      const existing = this.data.zones.find((item) => sameZone(item, zone));
      const visible = near.some((item) => sameZone(item, zone));
      const top = y(drawing.top), bottom = y(drawing.bottom), left = Math.max(0, x(drawing.time));
      if (top == null || bottom == null) continue;
      if (!visible) {
        const color = drawing.dir === 1 ? UP : DOWN;
        g.fillStyle = `rgba(${rgbOf(color)},0.06)`;
        g.fillRect(left, Math.min(top, bottom), width - left, Math.max(1, Math.abs(bottom - top)));
        g.strokeStyle = color;
        g.setLineDash([2, 3]);
        g.strokeRect(left, Math.min(top, bottom), width - left, Math.max(1, Math.abs(bottom - top)));
        g.setLineDash([]);
      }
      if (existing) annotate(label, left + 4, top);
    }
  }
  drawManualDrawings(g, width, x, y) {
    for (const drawing of this.manualDrawings) {
      if (drawing.type === 'level') {
        const py = y(drawing.price), left = Math.max(0, x(drawing.time));
        if (py == null) continue;
        g.strokeStyle = drawing.alert ? '#f5c842' : '#72a7d8';
        g.fillStyle = g.strokeStyle;
        g.setLineDash(drawing.alert ? [5, 3] : []);
        g.beginPath(); g.moveTo(left, py); g.lineTo(width, py); g.stroke();
        g.setLineDash([]);
        const label = `${drawing.alert ? 'ALERT · ' : ''}LEVEL ${fmt(drawing.price)}`;
        g.fillText(label, width - g.measureText(label).width - 7, py - 5);
        continue;
      }
      const x1 = x(drawing.time1), x2 = x(drawing.time2);
      const y1 = y(drawing.price1), y2 = y(drawing.price2);
      if (y1 == null || y2 == null) continue;
      if (drawing.type === 'trendline') {
        g.strokeStyle = '#72a7d8';
        g.setLineDash([]);
        g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
        g.fillStyle = '#72a7d8';
        g.beginPath(); g.arc(x1, y1, 3, 0, Math.PI * 2); g.arc(x2, y2, 3, 0, Math.PI * 2); g.fill();
        continue;
      }
      const left = Math.max(0, Math.min(x1, x2)), top = Math.min(y1, y2);
      const rectWidth = Math.max(1, Math.min(width, Math.max(x1, x2)) - left);
      const rectHeight = Math.max(1, Math.abs(y2 - y1));
      g.fillStyle = 'rgba(114,167,216,0.12)';
      g.fillRect(left, top, rectWidth, rectHeight);
      g.strokeStyle = '#72a7d8';
      g.setLineDash([4, 3]);
      g.strokeRect(left, top, rectWidth, rectHeight);
      g.setLineDash([]);
      g.fillStyle = '#9fc3e5';
      g.fillText('MANUAL ZONE', left + 5, top + 12);
    }
  }
  draw(target) {
    if (!this.data) return;
    target.useMediaCoordinateSpace(({ context: g, mediaSize }) => {
      const x = (t) => this.chart.timeScale().timeToCoordinate(t) ?? 0;
      const y = (p) => this.series.priceToCoordinate(p);
      g.font = '10px system-ui';
      // Only the two zones of each side nearest to price, so the candles stay readable.
      const last = this.series.data().at(-1)?.close ?? 0;
      const near = [1, -1].flatMap((d) => this.data.zones.filter((z) => z.dir === d)
        .sort((a, b) => Math.abs((a.top + a.bottom) / 2 - last) - Math.abs((b.top + b.bottom) / 2 - last)).slice(0, 3));
      for (const z of near) {
        const top = y(z.top), bottom = y(z.bottom), left = Math.max(0, x(z.time));
        if (top == null || bottom == null) continue;
        const rgb = rgbOf(z.dir === 1 ? UP : DOWN);
        g.fillStyle = `rgba(${rgb},${z.kind === 'OB' ? 0.16 : 0.08})`;
        g.fillRect(left, top, mediaSize.width - left, Math.max(1, bottom - top));
        g.fillStyle = `rgba(${rgb},0.9)`;
        g.fillText(z.kind, mediaSize.width - g.measureText(z.kind).width - 6, top + 10);
      }
      const line = (from, to, price, color, label, dash) => {
        const py = y(price);
        if (py == null) return;
        g.strokeStyle = g.fillStyle = color;
        g.setLineDash(dash);
        g.beginPath(); g.moveTo(x(from), py); g.lineTo(x(to), py); g.stroke();
        g.setLineDash([]);
        g.fillText(label, (x(from) + x(to)) / 2 - 10, py - 4);
      };
      // The legs: a line from each turning high or low to the next.
      g.strokeStyle = 'rgba(170,180,255,0.45)';
      g.beginPath();
      const legs = (this.data.legs || []).slice(-12);
      for (const [i, p] of legs.entries()) g[i ? 'lineTo' : 'moveTo'](x(p.time), y(p.price));
      g.stroke();
      g.fillStyle = '#f6ecd4';
      g.font = 'bold 10px system-ui';
      for (const p of legs) {
        const py = y(p.price);
        if (py != null) g.fillText(p.label, x(p.time) - 7, py + (p.label.endsWith('H') ? -6 : 13));
      }
      g.font = '10px system-ui';
      for (const e of this.data.events) line(e.from, e.to, e.price, e.dir === 1 ? UP : DOWN, e.type, e.type === 'CHoCH' ? [] : [4, 3]);
      for (const s of this.data.sweeps) {
        const py = y(s.price);
        if (py == null) continue;
        g.fillStyle = '#f5b942';
        g.fillText('$ sweep', x(s.time) - 14, py + (s.dir === 1 ? 14 : -8));
      }
      this.drawAIDrawings(g, mediaSize.width, x, y, near);
      this.drawManualDrawings(g, mediaSize.width, x, y);
      this.drawTrade(g, mediaSize.width, x, y);
    });
  }
}

function makeChart(node) {
  const chart = LightweightCharts.createChart(node, {
    autoSize: true,
    layout: { background: { color: 'transparent' }, textColor: '#9291ad', attributionLogo: true },
    grid: { vertLines: { color: '#211f3a' }, horzLines: { color: '#211f3a' } },
    timeScale: { timeVisible: true, borderColor: '#292844', rightOffset: 10 },
    rightPriceScale: { borderColor: '#292844' },
    crosshair: { mode: 0 },
    // The page scrolls over the charts: the wheel zooms only with Ctrl (or a trackpad pinch).
    handleScroll: { mouseWheel: false, vertTouchDrag: false },
    handleScale: { mouseWheel: false },
  });
  node.addEventListener('wheel', (e) => chart.applyOptions({ handleScale: { mouseWheel: e.ctrlKey } }), { capture: true, passive: true });
  const series = chart.addSeries(LightweightCharts.CandlestickSeries, {
    ...candleColors(), borderVisible: false,
  });
  const overlay = new Overlay();
  series.attachPrimitive(overlay);
  return { chart, series, overlay, container: node, lines: [], planKey: '', markers: LightweightCharts.createSeriesMarkers(series, []) };
}
const charts = { ltf: makeChart($('ltfChart')), htf: makeChart($('htfChart')) };
charts.ltf.overlay.frame = 'ltf';
charts.htf.overlay.frame = 'htf';

function drawingKey(frame) {
  return drawingStorageKey(state.id, state.ltf, state.htf, frame);
}
function getManualDrawings(frame) {
  return readManualDrawings(localStorage, drawingKey(frame));
}
function refreshManualDrawings() {
  for (const frame of ['ltf', 'htf']) charts[frame].overlay.setManualDrawings(getManualDrawings(frame));
}
function showDrawingHint(message) { $('drawHint').textContent = message; }
function updateMagnetControls() {
  for (const button of document.querySelectorAll('[data-magnet-button]')) {
    const label = state.magnetMode[0].toUpperCase() + state.magnetMode.slice(1);
    button.dataset.magnetMode = state.magnetMode;
    button.setAttribute('aria-label', `Magnet: ${label}`);
    button.setAttribute('aria-pressed', String(state.magnetMode !== 'off'));
    button.title = `Magnet: ${label}. Click to cycle Off, Weak, Strong`;
    button.querySelector('[data-magnet-label]').textContent = state.magnetMode.toUpperCase();
  }
}
function cycleMagnetMode() {
  const modes = ['off', 'weak', 'strong'];
  state.magnetMode = modes[(modes.indexOf(state.magnetMode) + 1) % modes.length];
  save('magnetMode', state.magnetMode);
  updateMagnetControls();
  const description = {
    off: 'Magnet off. Drawings use the exact clicked price.',
    weak: 'Weak magnet on. Snaps to candle prices within 12 pixels.',
    strong: 'Strong magnet on. Snaps to the nearest candle price.',
  };
  showDrawingHint(description[state.magnetMode]);
}
function updateDrawAlertControls() {
  for (const button of document.querySelectorAll('[data-draw-alert]')) {
    button.setAttribute('aria-pressed', String(state.drawAlert));
    button.setAttribute('aria-label', `Price-cross alerts ${state.drawAlert ? 'on' : 'off'}`);
    button.title = `Alert on price cross: ${state.drawAlert ? 'On' : 'Off'}`;
  }
}
function selectManualTool(tool) {
  state.manualTool = state.manualTool === tool ? null : tool;
  state.pendingManualPoint = null;
  for (const frame of ['ltf', 'htf']) charts[frame].container.style.cursor = state.manualTool ? 'crosshair' : '';
  for (const button of document.querySelectorAll('[data-draw-tool]')) {
    const active = state.manualTool === button.dataset.drawTool;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  const instructions = {
    level: 'Click a chart to place a horizontal level.',
    trendline: 'Click two points on the same chart.',
    zone: 'Click two corners on the same chart.',
  };
  showDrawingHint(state.manualTool ? instructions[state.manualTool] : 'Choose a tool, then click a chart.');
}
function persistManualDrawing(drawing) {
  const current = getManualDrawings(drawing.frame);
  if (current.length >= MAX_MANUAL_DRAWINGS) {
    showDrawingHint(`Drawing limit reached (${MAX_MANUAL_DRAWINGS} per chart). Undo or clear drawings first.`);
    return false;
  }
  try {
    current.push(drawing);
    writeManualDrawings(localStorage, drawingKey(drawing.frame), current);
    refreshManualDrawings();
    return true;
  } catch (error) {
    console.error('Could not save manual chart drawing', error);
    showDrawingHint('Could not save drawing in this browser. Check available storage.');
    return false;
  }
}
function newDrawingId() {
  return globalThis.crypto?.randomUUID?.() ?? `drawing-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function chartTimeSeconds(time) {
  if (typeof time === 'number' && Number.isFinite(time)) return time;
  if (time && typeof time === 'object' && Number.isInteger(time.year)
    && Number.isInteger(time.month) && Number.isInteger(time.day)) {
    return Date.UTC(time.year, time.month - 1, time.day) / 1000;
  }
  return null;
}
function handleManualChartClick(frame, param) {
  if (!state.manualTool || !param.point || param.point.x < 0 || param.point.y < 0) return;
  state.lastManualFrame = frame;
  const time = chartTimeSeconds(param.time);
  let price = charts[frame].series.coordinateToPrice(param.point.y);
  if (!Number.isFinite(time) || !Number.isFinite(price) || price <= 0) return;
  const candles = charts[frame].series.data();
  const candle = candles.find((item) => chartTimeSeconds(item.time) === time);
  const snapped = snapManualPrice(
    price, param.point.y, candle,
    (candidate) => charts[frame].series.priceToCoordinate(candidate),
    state.magnetMode,
  );
  price = snapped.price;
  const snapLabel = snapped.point ? ` · magnet ${snapped.point}` : '';

  if (state.manualTool === 'level') {
    const saved = persistManualDrawing({
      id: newDrawingId(), frame, type: 'level', time, price, alert: state.drawAlert,
    });
    if (saved) showDrawingHint(state.drawAlert
        ? `Alert level saved at ${fmt(price)}${snapLabel}. It triggers when live price crosses it.`
      : `Horizontal level saved at ${fmt(price)}${snapLabel}.`);
    return;
  }

  const first = state.pendingManualPoint;
  if (!first || first.frame !== frame) {
    state.pendingManualPoint = { frame, time, price };
    showDrawingHint(`First point set on ${frame.toUpperCase()}${snapLabel}. Click a second point on the same chart.`);
    return;
  }
  const drawing = {
    id: newDrawingId(), frame, type: state.manualTool,
    time1: first.time, price1: first.price, time2: time, price2: price,
  };
  if (persistManualDrawing(drawing)) {
    showDrawingHint(`${state.manualTool === 'zone' ? 'Zone' : 'Trendline'} saved on ${frame.toUpperCase()}${snapLabel}.`);
    state.pendingManualPoint = null;
  }
}
function undoManualDrawing(frame = state.pendingManualPoint?.frame ?? state.lastManualFrame) {
  const current = getManualDrawings(frame);
  if (!current.length) return showDrawingHint(`No ${frame.toUpperCase()} drawings to undo.`);
  try {
    writeManualDrawings(localStorage, drawingKey(frame), current.slice(0, -1));
    refreshManualDrawings();
    showDrawingHint(`Removed latest ${frame.toUpperCase()} drawing.`);
  } catch (error) {
    console.error('Could not update manual chart drawings', error);
    showDrawingHint('Could not update saved drawings.');
  }
}
function clearManualDrawings() {
  if (!['ltf', 'htf'].some((frame) => getManualDrawings(frame).length)) {
    return showDrawingHint('There are no saved drawings for this market and timeframe.');
  }
  if (!window.confirm('Clear manual drawings from both charts for this market and timeframe?')) return;
  try {
    for (const frame of ['ltf', 'htf']) localStorage.removeItem(drawingKey(frame));
    state.pendingManualPoint = null;
    refreshManualDrawings();
    showDrawingHint('Manual drawings cleared for this market and timeframe.');
  } catch (error) {
    console.error('Could not clear manual chart drawings', error);
    showDrawingHint('Could not clear saved drawings.');
  }
}
function updateManualPriceAlerts(prices) {
  for (const frame of ['ltf', 'htf']) {
    const current = prices[frame];
    const previous = state.manualLastPrices[frame];
    if (Number.isFinite(current) && Number.isFinite(previous)) {
      for (const drawing of getManualDrawings(frame)) {
        if (drawing.type === 'level' && drawing.alert && crossedLevel(previous, current, drawing.price)) {
          notify(`${market().name} ${frame.toUpperCase()} candle crossed ${fmt(drawing.price)}.`,
            'LK_FX manual price alert');
        }
      }
    }
    state.manualLastPrices[frame] = Number.isFinite(current) ? current : null;
  }
}
for (const frame of ['ltf', 'htf']) {
  charts[frame].chart.subscribeClick((param) => handleManualChartClick(frame, param));
}
refreshManualDrawings();

function drawPlan(a) {
  const c = charts.ltf, p = a.plan;
  const key = p ? `${state.id}|${state.ltf}|${state.htf}|${state.strategy}|${p.id}|${p.entry}|${p.filledAt}` : '';
  c.overlay.setPlan(p);
  if (key === c.planKey) return;
  c.planKey = key;
  c.lines.forEach((l) => c.series.removePriceLine(l));
  c.lines = [];
  c.markers.setMarkers(p?.filledAt ? [{
    time: p.filledAt, position: p.dir === 1 ? 'belowBar' : 'aboveBar', shape: p.dir === 1 ? 'arrowUp' : 'arrowDown',
    color: ENTRY, text: p.dir === 1 ? 'Bought' : 'Sold',
  }] : []);
  if (!p) return;
  for (const [field, title, color, lineStyle] of [['entry', 'Entry', ENTRY, 0], ['sl', 'SL', DOWN, 0], ['tp1', 'TP1', UP, 2], ['tp2', 'TP2', UP, 0]]) {
    c.lines.push(c.series.createPriceLine({ price: p[field], title, color, lineStyle, lineWidth: 2, axisLabelVisible: true }));
  }
}

// ---------- Signal panel ----------
const trendText = (t) => (t === 1 ? '▲ Bullish' : t === -1 ? '▼ Bearish' : '— Unclear');
function render(a, sourceSignature, prices = {}) {
  state.analysis = a;
  state.drawingSourceSignature = typeof sourceSignature === 'string' ? sourceSignature : '';
  updateManualPriceAlerts({ ltf: a.price, htf: prices.htf });
  $('price').textContent = fmt(a.price);
  document.title = `${fmt(a.price)} ${market().name} — LK_FX`;
  $('status').textContent = a.status === 'WAIT' && a.side ? `WAIT · ${a.side} setup` : a.status;
  renderRecord(a);
  renderFilters(a.filters);
  $('signalCard').dataset.kind = a.status === 'BUY' ? 'buy' : a.status === 'SELL' ? 'sell' : 'wait';
  const mandatory = a.status === 'WAIT' ? a.factors.filter((factor) => factor.mandatory) : [];
  const confirmed = mandatory.filter((factor) => factor.ok).length;
  $('note').textContent = mandatory.length
    ? `${confirmed}/${mandatory.length} mandatory conditions confirmed. ${a.note}`
    : a.note;
  $('meter').style.width = `${a.score}%`;
  $('score').textContent = `${a.score} / 100`;
  const p = a.plan;
  $('plan').replaceChildren(...(p ? [
    [p.filledAt ? 'Entry 🔒' : 'Pending entry 🔒', fmt(p.entry)], ['Stop loss', fmt(p.sl)],
    ['Take profit 1', `${fmt(p.tp1)}  (1:${p.rr1})`], ['Take profit 2', `${fmt(p.tp2)}  (1:${p.rr2.toFixed(1)})`],
  ].flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: v })]) : []));
  for (const k of ['htf', 'ltf']) {
    const major = a[k].majorTrend;
    $(`${k}Trend`).textContent = trendText(a[k].trend);
    $(`${k}Major`).textContent = `Major: ${trendText(major)}`;
    $(`${k}Trend`).className = a[k].trend === 1 ? 'up' : a[k].trend === -1 ? 'down' : '';
    charts[k].overlay.set(a[k]);
  }
  $('factors').replaceChildren(...a.factors.map((f) => {
    if (!f.mandatory) return el('li', { className: f.ok ? 'ok' : '', textContent: f.label });
    const status = f.ok ? 'PASSED' : 'WAITING';
    const detail = f.key === 'confirmation' && Number.isFinite(f.price)
      ? ` ${f.ok ? 'closed' : 'must close'} ${f.comparison} ${f.reference} at ${fmt(f.price)}`
      : f.key === 'trend'
        ? ` ${f.label} ${f.requirement}`
      : ` ${f.label}: ${f.requirement}`;
    return el('li', { className: f.ok ? 'ok' : '', textContent: `${status} —${detail}` });
  }));
  drawPlan(a);
  track(a);
  updateDrawingIntelligence(a);
}

async function updateDrawingIntelligence(analysis) {
  const sourceSignature = state.drawingSourceSignature;
  if (drawingRetry.setSignature(sourceSignature)) {
    if (state.drawingInFlight?.sourceSignature !== sourceSignature) {
      state.drawingInFlight?.abortController.abort();
    }
  }
  if (!sourceSignature) {
    if (state.drawingSignature) {
      state.drawingSignature = '';
      state.drawingRequestId++;
      for (const chart of Object.values(charts)) chart.overlay.setAIDrawings([]);
    }
    return;
  }
  if (!state.drawingAI || !state.es) return;
  if (state.drawingInFlight?.sourceSignature === sourceSignature
    || drawingRetry.isPending(sourceSignature)
    || sourceSignature === state.drawingSignature) return;
  if (state.drawingInFlight) {
    state.drawingInFlight.abortController.abort();
    state.drawingInFlight = null;
  }
  const requestId = ++state.drawingRequestId;
  const stream = state.es;
  const abortController = new AbortController();
  const requested = {
    market: state.id,
    ltf: state.ltf,
    htf: state.htf,
    candleTime: analysis.candleTime,
    sourceSignature,
  };
  const requestIsCurrent = () => state.es === stream
    && state.drawingRequestId === requestId
    && state.id === requested.market
    && state.ltf === requested.ltf
    && state.htf === requested.htf
    && state.analysis?.candleTime === requested.candleTime
    && state.drawingSourceSignature === requested.sourceSignature;
  const request = { sourceSignature, abortController };
  state.drawingInFlight = request;
  for (const chart of Object.values(charts)) chart.overlay.setAIDrawings([]);
  try {
    const drawingQuery = new URLSearchParams({
      id: state.id, ltf: state.ltf, htf: state.htf, sourceSignature,
    });
    const response = await fetch(`/api/drawings?${drawingQuery}`, {
      method: 'POST',
      signal: abortController.signal,
    });
    if (!requestIsCurrent()) return;
    if (response.status === 409) {
      state.drawingSignature = sourceSignature;
      drawingRetry.complete();
      return;
    }
    if (!response.ok) {
      const error = new Error(`Drawing intelligence request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    const result = await response.json();
    const displayed = {
      market: state.id,
      ltf: state.ltf,
      htf: state.htf,
      candleTime: state.analysis?.candleTime,
      sourceSignature: state.drawingSourceSignature,
    };
    if (!isDrawingResponseCurrent(result, requested, displayed, requestId, state.drawingRequestId)) {
      if (requestIsCurrent()) {
        state.drawingSignature = sourceSignature;
        drawingRetry.complete();
      }
      return;
    }
    if (!Array.isArray(result.drawings)) throw new Error('Drawing intelligence returned an invalid response.');
    for (const frame of ['ltf', 'htf']) {
      charts[frame].overlay.setAIDrawings(result.drawings.filter((drawing) => drawing.frame === frame));
    }
    state.drawingSignature = sourceSignature;
    drawingRetry.complete();
  } catch (error) {
    if (requestIsCurrent()) {
      if (isDrawingRequestRetryable(error.status, error)) {
        drawingRetry.schedule();
      } else {
        state.drawingSignature = sourceSignature;
        drawingRetry.complete();
      }
      console.warn('Drawing intelligence unavailable; deterministic chart drawings remain active.', error.message);
    }
  } finally {
    if (state.drawingInFlight === request) state.drawingInFlight = null;
  }
}

const ENDED = { sl: 'hit the stop loss', tp1: 'hit take profit 1', tp2: 'hit take profit 2', missed: 'ran off without filling', cancelled: 'was cancelled, the higher time frame turned', expired: 'expired unfilled' };
const until = (t) => {
  const m = Math.max(1, Math.round((t - Date.now() / 1000) / 60));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
};
function renderFilters({ session, news }) {
  const rows = [
    {
      key: 'session',
      label: 'Trading sessions',
      ok: !session.filtered || session.ok,
      value: !session.filtered ? 'Not filtered for this market'
        : session.ok ? `${session.open.join(' + ')} open` : 'Outside active sessions',
      detail: session.filtered ? `Eligible: ${session.names.join(' · ')}` : 'Timeframe and market do not use session gates',
    },
    {
      key: 'news',
      label: 'High-impact news',
      ok: !news.filtered || (news.available && !news.blocking),
      value: !news.filtered ? 'Not applicable to this market'
        : !news.available ? 'Calendar unavailable'
          : news.blocking ? 'New setups paused'
            : news.next ? `Next in ${until(news.next.time)}` : 'No upcoming events',
      detail: !news.filtered ? 'No tracked currencies'
        : !news.available ? 'News filter inactive until calendar recovers'
          : news.blocking ? `${news.blocking.currency} · ${news.blocking.title}`
            : news.next ? `${news.next.currency} · ${news.next.title}` : 'No high-impact events this week',
    },
  ];
  $('filters').replaceChildren(...rows.map((row) => el('div', { className: `condition ${row.key} ${row.ok ? 'ok' : 'blocked'}` },
    el('span', { className: 'condition-dot', 'aria-hidden': 'true' }),
    el('div', {},
      el('span', { className: 'condition-label', textContent: row.label }),
      el('strong', { className: 'condition-value', textContent: row.value }),
      el('small', { className: 'condition-detail', textContent: row.detail })))));
}

function renderRecord(a) {
  const { wins, losses, expired, resolved, targetRate } = replayMetrics(a.record);
  $('replayWins').textContent = wins;
  $('replayLosses').textContent = losses;
  $('replayExpired').textContent = expired;
  $('replayRate').textContent = targetRate == null ? '—' : `${Math.round(targetRate * 100)}%`;
  $('replaySample').textContent = resolved
    ? `Based on ${resolved} target/stop outcomes in available candle history.`
    : 'No target/stop outcomes in available candle history yet.';
  $('replayLast').textContent = a.last
    ? `Last setup: ${a.last.side} at ${fmt(a.last.entry)} ${ENDED[a.last.result]}.`
    : '';
}

function track(a) {
  const signal = a.status === 'BUY' || a.status === 'SELL';
  const key = signal ? a.status : null;
  if (key && key !== state.lastStatus) {
    const logged = load('logged', {});
    const id = `${state.id}|${state.ltf}|${state.htf}|${state.strategy}|${a.status}`;
    // One entry per setup.
    if (logged[id] !== a.plan.id) {
      logged[id] = a.plan.id; save('logged', logged);
      const text = `${a.status} ${market().name} ${state.ltf} @ ${fmt(a.plan.entry)} · SL ${fmt(a.plan.sl)} · TP ${fmt(a.plan.tp1)}`;
      const log = $('log');
      log.querySelector('.muted')?.remove();
      const time = new Date();
      log.prepend(el('li', { className: a.status === 'BUY' ? 'up' : 'down' },
        el('time', { dateTime: time.toISOString(), textContent: time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }),
        el('span', { textContent: text })));
      while (log.children.length > 30) log.lastElementChild.remove();
      notify(text);
      if ($('aiAuto').checked) analyse();
    }
  }
  state.lastStatus = key;
}

function notify(text, title = 'LK_FX signal') {
  if (!state.alerts) return;
  const Context = window.AudioContext || window.webkitAudioContext;
  if (Context) {
    try {
      state.audioContext ??= new Context();
      if (state.audioContext.state === 'suspended') state.audioContext.resume().catch((error) => console.warn('Could not resume alert audio', error));
      const oscillator = state.audioContext.createOscillator(), gain = state.audioContext.createGain();
      oscillator.frequency.value = 880; gain.gain.value = 0.08;
      oscillator.connect(gain).connect(state.audioContext.destination);
      oscillator.start(); oscillator.stop(state.audioContext.currentTime + 0.25);
    } catch (error) {
      console.warn('Could not play signal alert sound', error);
    }
  }
  if ('Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body: text }); }
    catch (error) { console.warn('Could not display browser notification', error); }
  }
  if (title === 'LK_FX manual price alert' && window.SMCSignals?.notifyManualAlert) {
    try { window.SMCSignals.notifyManualAlert(title, text); }
    catch (error) { console.warn('Could not display app price alert', error); }
  }
}
async function enableAlerts() {
  if (!window.SMCSignals && 'Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission(); }
    catch (error) { console.warn('Could not request notification permission', error); }
  }
  state.alerts = true;
  $('alerts').textContent = 'Alerts on';
  $('alerts').setAttribute('aria-pressed', 'true');
  $('alerts').title = 'Sound and permitted device notifications for new signals and manual price alerts';
  const Context = window.AudioContext || window.webkitAudioContext;
  if (Context) {
    state.audioContext ??= new Context();
    if (state.audioContext.state === 'suspended') {
      try { await state.audioContext.resume(); }
      catch (error) { console.warn('Could not enable alert audio', error); }
    }
  }
}

// ---------- Live stream ----------
function setLive(text, cls) { $('live').textContent = text; $('live').className = `live ${cls}`; }

function connect() {
  selectManualTool(null);
  drawingRetry.cancel();
  state.drawingInFlight?.abortController.abort();
  state.drawingInFlight = null;
  state.es?.close();
  const m = market();
  state.lastStatus = null;
  state.analysis = null;
  state.manualLastPrices = { ltf: null, htf: null };
  state.drawingSignature = '';
  state.drawingSourceSignature = '';
  state.drawingRequestId++;
  $('pairName').textContent = m.name;
  $('pairSource').textContent = m.source === 'binance' ? 'Binance' : 'Deriv';
  $('price').textContent = '';
  $('ltfTag').textContent = `${state.ltf} · entry`;
  $('htfTag').textContent = `${state.htf} · higher time frame`;
  $('htfLabel').textContent = `Higher (${state.htf})`;
  $('ltfLabel').textContent = `Entry (${state.ltf})`;
  $('htfMajor').textContent = ''; $('ltfMajor').textContent = '';
  $('status').textContent = 'Loading…'; $('note').textContent = ''; $('filters').replaceChildren(); $('plan').replaceChildren(); $('factors').replaceChildren();
  $('replayWins').textContent = '—'; $('replayLosses').textContent = '—'; $('replayExpired').textContent = '—'; $('replayRate').textContent = '—';
  $('replaySample').textContent = ''; $('replayLast').textContent = '';
  $('meter').style.width = '0'; $('score').textContent = '0 / 100'; $('signalCard').dataset.kind = 'wait';
  if (state.aiCommentaryKey !== aiCommentaryKey()) {
    state.aiCommentaryKey = '';
    $('aiText').textContent = state.ai ? 'Generate commentary on engine structure and market conditions.'
      : 'AI is not connected yet. Add GEMINI_ANALYSIS_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY to the service variables. Chart signals work without it.';
    $('aiText').className = state.ai ? 'aitext muted' : 'aitext warn';
  }
  $('aiBtn').disabled = false;
  for (const c of Object.values(charts)) {
    c.series.setData([]); c.overlay.set(null); c.overlay.setPlan(null); c.overlay.setAIDrawings([]);
    c.lines.forEach((l) => c.series.removePriceLine(l));
    c.lines = []; c.planKey = ''; c.markers.setMarkers([]);
    c.series.applyOptions({ priceFormat: { type: 'price', precision: m.decimals, minMove: 10 ** -m.decimals } });
  }
  setLive('connecting', 'off');
  renderWatchButton();

  const es = new EventSource(`/api/stream?${query()}`);
  state.es = es;
  const on = (name, fn) => es.addEventListener(name, (e) => { if (state.es === es) fn(JSON.parse(e.data)); });
  on('snapshot', (d) => {
    for (const k of ['ltf', 'htf']) {
      charts[k].series.setData(d[k]);
      charts[k].chart.timeScale().setVisibleLogicalRange({ from: d[k].length - (innerWidth < 700 ? 60 : 130), to: d[k].length + (k === 'ltf' ? 24 : 8) });
      charts[k].chart.priceScale('right').applyOptions({ autoScale: true });
    }
    render(d.analysis, d.drawingSourceSignature, { htf: d.htf.at(-1)?.close });
    setLive(d.open ? 'live' : 'closed', d.open ? 'on' : 'off');
  });
  on('tick', (d) => {
    for (const k of ['ltf', 'htf']) {
      const last = charts[k].series.data().at(-1)?.time ?? 0;
      d[k].filter((c) => c.time >= last).forEach((c) => charts[k].series.update(c));
    }
    render(d.analysis, d.drawingSourceSignature, { htf: d.htf.at(-1)?.close });
    setLive(d.open ? 'live' : 'closed', d.open ? 'on' : 'off');
  });
  on('problem', () => setLive('feed delayed', 'off'));
  es.onerror = () => {
    if (state.es !== es) return;
    setLive('reconnecting', 'off');
    if (es.readyState === EventSource.CLOSED) {
      $('status').textContent = 'No data';
      $('note').textContent = 'This pair could not be loaded on these time frames. Retrying…';
      setTimeout(() => { if (state.es === es) connect(); }, 5000);
    }
  };
}
const query = (extra = {}) => new URLSearchParams({
  id: state.id, ltf: state.ltf, htf: state.htf, strategy: state.strategy, ...extra,
});

// ---------- AI ----------
async function analyse() {
  const es = state.es, box = $('aiText'), source = state.analysis;
  if (!es || !source) {
    box.className = 'aitext muted'; box.textContent = 'Waiting for the deterministic engine snapshot.';
    return;
  }
  const requested = { candleTime: source.candleTime, strategy: state.strategy };
  $('aiBtn').disabled = true;
  box.className = 'aitext thinking'; box.textContent = 'Reading structure on both time frames…';
  try {
    const res = await fetch(`/api/ai?${query({ candleTime: requested.candleTime })}`, { method: 'POST' });
    const d = await res.json();
    if (state.es !== es) return;
    if (!res.ok) throw new Error(d.error);
    if (state.analysis?.candleTime !== requested.candleTime
      || state.strategy !== requested.strategy
      || d.candleTime !== requested.candleTime
      || d.strategy !== requested.strategy) {
      box.className = 'aitext muted';
      box.textContent = 'The chart source changed while commentary was generated. Analyse the current snapshot again.';
      $('aiBtn').disabled = false;
      return;
    }
    box.className = 'aitext';
    box.replaceChildren(...d.text.replace(/[*#]/g, '').split('\n').filter((l) => l.trim()).map((l) =>
      el(/^[A-Z][A-Z ]{3,}:?$/.test(l.trim()) ? 'h4' : 'p', { textContent: l.trim() })),
      el('small', { className: 'muted', textContent: `${d.provider} commentary · source ${new Date(d.candleTime * 1000).toLocaleString()}` }));
    state.aiCommentaryKey = aiCommentaryKey();
  } catch (e) {
    if (state.es !== es) return;
    box.className = 'aitext warn'; box.textContent = e.message;
  }
  $('aiBtn').disabled = false;
}

// ---------- Market list ----------
function renderTabs(node, items, key) {
  node.replaceChildren(...items.map(([value, label]) => el('button', {
    textContent: label, className: state[key] === value ? 'active' : '',
    onclick: () => { state[key] = value; renderTabs(node, items, key); renderList(); },
  })));
}
function renderList() {
  const q = $('search').value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const found = state.markets.filter((m) =>
    (state.category === 'all' || m.category === state.category) &&
    (state.source === 'all' || m.source === state.source) &&
    (!q || `${m.name}${m.symbol}`.toLowerCase().replace(/[^a-z0-9]/g, '').includes(q)));
  const visible = found.slice(0, 150);
  $('list').replaceChildren(...(visible.length ? visible.map((m) => el('li', {
    className: m.id === state.id ? 'active' : '',
    role: 'button',
    tabIndex: 0,
    'aria-current': m.id === state.id ? 'true' : 'false',
    onclick: () => select(m.id),
    onkeydown: (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(m.id); }
    },
  },
  el('span', { className: 'market-main' },
    el('strong', { textContent: m.name }),
    el('small', { textContent: m.symbol })),
  el('em', { textContent: m.source === 'binance' ? 'BN' : 'DV', className: `source-mark ${m.source}` })))
    : [el('li', { className: 'empty-state', textContent: q ? 'No matching markets. Try another symbol.' : 'No markets in this category.' })]));
  $('listInfo').textContent = found.length > 150 ? `Showing 150 of ${found.length}. Search to narrow.` : `${found.length} pairs`;
}
function select(id) {
  state.id = id; save('id', id);
  renderList(); connect();
}

// ---------- Scanner ----------
function renderWatchButton() { $('watch').textContent = state.watch.includes(state.id) ? '− Remove pair' : '+ Add pair'; }
let scanRun = 0, scanning = '';
async function scan() {
  const ids = state.watch.filter((id) => state.markets.some((m) => m.id === id));
  if (!ids.length) return $('scanner').replaceChildren(el('li', { className: 'muted', textContent: 'Add pairs to watch them here.' }));
  const wanted = query({ ids: ids.join(',') }).toString().replace(/^id=[^&]*&/, '');
  if (wanted === scanning) return;
  scanning = wanted;
  const run = ++scanRun;
  try {
    const rows = await (await fetch(`/api/scan?${wanted}`)).json();
    if (run !== scanRun) return;
    $('scanner').replaceChildren(...rows.map((r) => {
      const kind = r.status === 'BUY' ? 'buy' : r.status === 'SELL' ? 'sell' : '';
      const label = r.error ? 'no data' : r.status === 'WAIT' && r.side ? `wait ${r.side.toLowerCase()}` : r.status.toLowerCase();
      const instrument = state.markets.find((m) => m.id === r.id);
      return el('li', {
        className: 'watch-row',
        role: 'button',
        tabIndex: 0,
        onclick: () => select(r.id),
        onkeydown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(r.id); }
        },
      },
      el('span', { className: 'watch-market' },
        el('strong', { textContent: instrument?.name ?? r.id }),
        el('small', { textContent: instrument?.symbol ?? '' })),
      el('b', { className: `badge ${kind}`, textContent: label }),
      el('span', { className: 'watch-score', textContent: r.error ? '—' : r.score }));
    }));
  } catch { /* next run retries */ }
  if (run === scanRun) scanning = '';
}

// ---------- Controls ----------
function fillHtf() {
  const options = Object.keys(TFS).filter((t) => TFS[t] > TFS[state.ltf]);
  if (!options.includes(state.htf)) state.htf = DEFAULT_HTF[state.ltf];
  $('htf').replaceChildren(...options.map((t) => el('option', { textContent: t, selected: t === state.htf })));
}
function changeTf() { save('ltf', state.ltf); save('htf', state.htf); connect(); scan(); }
function updateStrategyControls() {
  const experimental = state.strategy === 'htf-zones';
  const shortTimeframe = state.ltf === '1m' || state.ltf === '5m';
  $('strategy').value = state.strategy;
  $('ltf').disabled = experimental;
  $('htf').disabled = experimental;
  $('strategyHint').textContent = experimental
    ? 'Research-only: HTF zones only on 15m/4h. Experimental results are limited; MT5 remains on Standard rules.'
    : shortTimeframe
      ? 'Caution: 1m/5m signals performed poorly after estimated trading costs in historical tests.'
    : 'Standard deterministic SMC rules are active. AI output cannot change signal decisions or levels.';
}
$('palette').replaceChildren(...Object.entries(PALETTES).map(([value, [label]]) => el('option', { value, textContent: label, selected: value === palette })));
$('palette').onchange = (e) => {
  usePalette(e.target.value); save('palette', palette);
  for (const c of Object.values(charts)) { c.series.applyOptions(candleColors()); c.overlay.request?.(); }
  charts.ltf.planKey = ''; // the trade lines and arrow take their colour when drawn
  if (state.analysis) drawPlan(state.analysis);
};
$('ltf').value = state.ltf;
$('ltf').onchange = (e) => { state.ltf = e.target.value; state.htf = DEFAULT_HTF[state.ltf]; fillHtf(); changeTf(); };
$('htf').onchange = (e) => { state.htf = e.target.value; changeTf(); };
$('strategy').onchange = (e) => {
  state.strategy = e.target.value;
  if (state.strategy === 'htf-zones') {
    state.ltf = '15m'; state.htf = '4h';
    $('ltf').value = state.ltf;
    fillHtf();
  }
  save('strategy', state.strategy);
  updateStrategyControls();
  connect(); scan();
};
$('search').oninput = renderList;
$('aiBtn').onclick = analyse;
for (const button of document.querySelectorAll('[data-draw-tool]')) {
  button.onclick = () => selectManualTool(button.dataset.drawTool);
}
for (const button of document.querySelectorAll('[data-draw-action="undo"]')) {
  button.onclick = () => undoManualDrawing(button.dataset.frame);
}
for (const button of document.querySelectorAll('[data-draw-action="clear"]')) {
  button.onclick = clearManualDrawings;
}
for (const button of document.querySelectorAll('[data-magnet-button]')) {
  button.onclick = cycleMagnetMode;
}
for (const button of document.querySelectorAll('[data-draw-alert]')) {
  button.onclick = async () => {
    state.drawAlert = !state.drawAlert;
    updateDrawAlertControls();
    showDrawingHint(`Price-cross alerts ${state.drawAlert ? 'enabled' : 'disabled'} for new horizontal levels.`);
    if (state.drawAlert && !state.alerts) await enableAlerts();
  };
}
updateMagnetControls();
updateDrawAlertControls();
$('aiAuto').checked = load('aiAuto', false);
$('aiAuto').onchange = (e) => save('aiAuto', e.target.checked);
$('alerts').onclick = async () => {
  if (state.alerts) {
    state.alerts = false;
    $('alerts').textContent = 'Alerts off';
    $('alerts').setAttribute('aria-pressed', 'false');
    $('alerts').title = 'Sound and browser notification on a new signal';
  } else {
    await enableAlerts();
  }
};
$('watch').onclick = () => {
  state.watch = state.watch.includes(state.id) ? state.watch.filter((i) => i !== state.id) : [...state.watch, state.id].slice(-50);
  save('watch', state.watch); renderWatchButton(); scan();
};

async function start() {
  try {
    const res = await fetch('/api/markets');
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    state.markets = d.markets;
    state.ai = d.ai;
    state.drawingAI = d.drawingAI === true;
  } catch {
    $('pairName').textContent = 'Markets unavailable, retrying…';
    return setTimeout(start, 4000);
  }
  if (!market()) state.id = state.markets[0].id;
  fillHtf();
  updateStrategyControls();
  renderTabs($('tabs'), [['all', 'All'], ['forex', 'Forex'], ['indices', 'Indices'], ['crypto', 'Crypto'], ['metals', 'Metals'], ['synthetics', 'Synthetics']], 'category');
  renderTabs($('sources'), [['all', 'Both sources'], ['binance', 'Binance'], ['deriv', 'Deriv']], 'source');
  renderList(); connect(); scan();
  setInterval(scan, 30000);
}
start();
