/* FloodScope — прототип моделювання затоплення територій.
   Рельєф: тайли висот Terrarium (AWS Open Data). Модель: статичний рівень води
   з урахуванням зв'язності від точки джерела (flood fill) або «ванна» (усе нижче рівня). */
(() => {
'use strict';

const TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const MAX_TILES = 42;     // скільки тайлів висот брати на один розрахунок
const MAX_DEM_Z = 14;

const PRESETS = [
  { name: 'Рівне — р. Устя',             center: [26.229, 50.6145], zoom: 13.5, seed: [26.2227, 50.6187] },
  { name: 'Дубно — р. Іква',             center: [25.745, 50.415], zoom: 13.4, seed: [25.7425, 50.4185] },
  { name: 'Острог — р. Вілія',           center: [26.515, 50.335], zoom: 13.2, seed: [26.515, 50.343] },
  { name: 'Київ — Дніпро, Оболонь',      center: [30.515, 50.505], zoom: 12.4, seed: [30.535, 50.505] },
  { name: 'Херсон — Дніпро',             center: [32.615, 46.645], zoom: 12.2, seed: [32.62, 46.625] },
];

/* ---------- web mercator helpers (tile units) ---------- */
const n2 = z => 2 ** z;
const lng2x = (lng, z) => (lng + 180) / 360 * n2(z);
const lat2y = (lat, z) => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n2(z); };
const x2lng = (x, z) => x / n2(z) * 360 - 180;
const y2lat = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n2(z)))) * 180 / Math.PI;
const EARTH = 40075016.686;

/* ---------- DOM ---------- */
const $ = id => document.getElementById(id);
const ui = {
  preset: $('preset'), level: $('level'), levelOut: $('levelOut'), absLevel: $('absLevel'),
  area: $('sArea'), depth: $('sDepth'), vol: $('sVol'), share: $('sShare'),
  mConnected: $('mConnected'), mBathtub: $('mBathtub'), modelHint: $('modelHint'),
  pickSeed: $('pickSeed'), t3d: $('t3d'), status: $('status'),
};
PRESETS.forEach((p, i) => ui.preset.add(new Option(p.name, i)));

/* ---------- state ---------- */
const state = { grid: null, seed: null, baseElev: null, rise: 3, mode: 'connected', picking: false, needSnap: true, buildSeq: 0 };

/* ---------- map ---------- */
const p0 = PRESETS[0];
const map = new maplibregl.Map({
  container: 'map',
  center: p0.center, zoom: p0.zoom, maxPitch: 75, attributionControl: { compact: true },
  style: 'https://tiles.openfreemap.org/styles/positron',
});
/* Шар, під який вставляємо рельєф і воду: перший шар підписів. */
let LABELS_BEFORE;
function setupLayers() {
  map.addSource('dem',  { type: 'raster-dem', tiles: [TERRARIUM], encoding: 'terrarium', tileSize: 256, maxzoom: MAX_DEM_Z, attribution: 'Рельєф: <a href="https://registry.opendata.aws/terrain-tiles/">Terrain Tiles</a>' });
  map.addSource('demT', { type: 'raster-dem', tiles: [TERRARIUM], encoding: 'terrarium', tileSize: 256, maxzoom: MAX_DEM_Z });
  const layers = map.getStyle().layers;
  LABELS_BEFORE = (layers.find(l => l.type === 'symbol') || {}).id;
  map.addLayer({ id: 'hill', type: 'hillshade', source: 'dem',
    paint: { 'hillshade-exaggeration': 0.4, 'hillshade-shadow-color': '#4d5f70', 'hillshade-highlight-color': '#ffffff' } }, LABELS_BEFORE);
  /* підписи українською, де є */
  for (const l of layers) {
    if (l.type !== 'symbol') continue;
    const tf = map.getLayoutProperty(l.id, 'text-field');
    if (tf && JSON.stringify(tf).includes('name')) map.setLayoutProperty(l.id, 'text-field', ['coalesce', ['get', 'name:uk'], ['get', 'name']]);
  }
}
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');
const wide = () => window.innerWidth > 720;
const padFor = () => wide() ? { left: 372, top: 0, right: 0, bottom: 0 } : { left: 0, top: 0, right: 0, bottom: Math.round(window.innerHeight * 0.46) };
map.setPadding(padFor());

const markerEl = document.createElement('div');
markerEl.className = 'seed-marker';
markerEl.title = 'Точка джерела (русло)';
const marker = new maplibregl.Marker({ element: markerEl, draggable: true, anchor: 'bottom-left' });

/* ---------- elevation tiles ---------- */
const tileCache = new Map();
const tc = document.createElement('canvas'); tc.width = tc.height = 256;
const tctx = tc.getContext('2d', { willReadFrequently: true });
function loadTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (tileCache.has(key)) return tileCache.get(key);
  const p = new Promise(resolve => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      tctx.drawImage(img, 0, 0);
      const d = tctx.getImageData(0, 0, 256, 256).data;
      const e = new Float32Array(65536);
      for (let i = 0; i < 65536; i++) e[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
      resolve(e);
    };
    img.onerror = () => resolve(null);
    img.src = TERRARIUM.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  });
  tileCache.set(key, p);
  return p;
}

function tileRange(b, z) {
  const max = n2(z) - 1, cl = v => Math.min(max, Math.max(0, v));
  const x0 = cl(Math.floor(lng2x(b.getWest(), z))), x1 = cl(Math.floor(lng2x(b.getEast(), z)));
  const y0 = cl(Math.floor(lat2y(Math.min(85, b.getNorth()), z))), y1 = cl(Math.floor(lat2y(Math.max(-85, b.getSouth()), z)));
  return { x0, y0, nx: x1 - x0 + 1, ny: y1 - y0 + 1 };
}
function wantedZ() { return Math.min(MAX_DEM_Z, Math.max(6, Math.floor(map.getZoom()) + 1)); }

async function buildGrid() {
  const my = ++state.buildSeq;
  const b = map.getBounds();
  let z = wantedZ(), r = tileRange(b, z);
  while (r.nx * r.ny > MAX_TILES && z > 6) { z--; r = tileRange(b, z); }
  const list = [];
  for (let ty = 0; ty < r.ny; ty++) for (let tx = 0; tx < r.nx; tx++) list.push([tx, ty]);
  let done = 0;
  setStatus(`Завантаження рельєфу… 0/${list.length}`);
  const tiles = await Promise.all(list.map(([tx, ty]) => loadTile(z, r.x0 + tx, r.y0 + ty).then(t => {
    done++; if (my === state.buildSeq) setStatus(`Завантаження рельєфу… ${done}/${list.length}`); return t;
  })));
  if (my !== state.buildSeq) return;

  const W = r.nx * 256, H = r.ny * 256, elev = new Float32Array(W * H).fill(NaN);
  list.forEach(([tx, ty], k) => {
    const t = tiles[k]; if (!t) return;
    for (let row = 0; row < 256; row++) elev.set(t.subarray(row * 256, row * 256 + 256), (ty * 256 + row) * W + tx * 256);
  });
  const rowArea = new Float64Array(H);   // площа однієї клітинки в рядку, м²
  for (let y = 0; y < H; y++) {
    const lat = y2lat(r.y0 + (y + 0.5) / 256, z);
    const s = EARTH * Math.cos(lat * Math.PI / 180) / (n2(z) * 256);
    rowArea[y] = s * s;
  }
  const cell = Math.sqrt(rowArea[H >> 1]);
  state.grid = { z, ...r, W, H, elev, rowArea, cell,
    coords: [[x2lng(r.x0, z), y2lat(r.y0, z)], [x2lng(r.x0 + r.nx, z), y2lat(r.y0, z)],
             [x2lng(r.x0 + r.nx, z), y2lat(r.y0 + r.ny, z)], [x2lng(r.x0, z), y2lat(r.y0 + r.ny, z)]],
    depth: new Float32Array(W * H), stack: new Int32Array(W * H), seen: new Uint8Array(W * H) };
  state.gridInfo = `рельєф z${z} · ${list.length} тайлів · клітинка ≈ ${cell.toFixed(0)} м`;
  state.grid.water = await buildWaterMask(state.grid);
  if (my !== state.buildSeq) return;

  if (state.seed) {
    if (state.needSnap) { snapSeed(150); state.needSnap = false; }
    else snapSeed(2 * cell, true);
  }
  compute();
}

/* Маска наявних річок і водойм з OpenStreetMap на сітці рельєфу.
   Ці клітинки вже під водою: їх не малюємо і не рахуємо як затоплену сушу. */
const maskCanvas = document.createElement('canvas');
const mctx = maskCanvas.getContext('2d', { willReadFrequently: true });
async function buildWaterMask(g) {
  if (!map.areTilesLoaded()) await new Promise(r => { map.once('idle', r); setTimeout(r, 4000); });
  maskCanvas.width = g.W; maskCanvas.height = g.H;
  mctx.clearRect(0, 0, g.W, g.H);
  mctx.fillStyle = mctx.strokeStyle = '#000';
  mctx.lineCap = mctx.lineJoin = 'round';
  const P = c => [(lng2x(c[0], g.z) - g.x0) * 256, (lat2y(c[1], g.z) - g.y0) * 256];
  const ring = r => r.forEach((c, k) => { const [x, y] = P(c); k ? mctx.lineTo(x, y) : mctx.moveTo(x, y); });
  const feats = map.queryRenderedFeatures().filter(f => f.sourceLayer === 'water' || f.sourceLayer === 'waterway');
  for (const f of feats) {
    const { type, coordinates: c } = f.geometry;
    mctx.beginPath();
    if (type === 'Polygon') { c.forEach(ring); mctx.fill('evenodd'); }
    else if (type === 'MultiPolygon') { c.forEach(p => p.forEach(ring)); mctx.fill('evenodd'); }
    else if (type === 'LineString' || type === 'MultiLineString') {
      (type === 'LineString' ? [c] : c).forEach(ring);
      const widthM = f.properties.class === 'river' ? 20 : 6;   // ширина русла, якщо річка задана лінією
      mctx.lineWidth = Math.max(1.5, widthM / g.cell);
      mctx.stroke();
    }
  }
  const a = mctx.getImageData(0, 0, g.W, g.H).data, m = new Uint8Array(g.W * g.H);
  for (let i = 0; i < m.length; i++) m[i] = a[i * 4 + 3] > 0 ? 1 : 0;
  return m;
}

/* ---------- grid lookups ---------- */
function toCell(lng, lat) {
  const g = state.grid; if (!g) return null;
  const gx = Math.floor((lng2x(lng, g.z) - g.x0) * 256), gy = Math.floor((lat2y(lat, g.z) - g.y0) * 256);
  if (gx < 0 || gy < 0 || gx >= g.W || gy >= g.H) return null;
  return { gx, gy, i: gy * g.W + gx };
}
function cellCenter(gx, gy) {
  const g = state.grid;
  return [x2lng(g.x0 + (gx + 0.5) / 256, g.z), y2lat(g.y0 + (gy + 0.5) / 256, g.z)];
}
/* Знайти найнижчу точку поруч (русло) і поставити туди джерело. */
function snapSeed(radiusM, keepPosition) {
  const g = state.grid, c = toCell(state.seed[0], state.seed[1]);
  if (!c) return;
  const rad = Math.max(1, Math.round(radiusM / g.cell));
  let best = c.i, bestE = g.elev[c.i], bx = c.gx, by = c.gy;
  for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
    if (dx * dx + dy * dy > rad * rad) continue;
    const x = c.gx + dx, y = c.gy + dy;
    if (x < 0 || y < 0 || x >= g.W || y >= g.H) continue;
    const e = g.elev[y * g.W + x];
    if (e < bestE || Number.isNaN(bestE)) { bestE = e; best = y * g.W + x; bx = x; by = y; }
  }
  state.baseElev = bestE;
  if (!keepPosition) { state.seed = cellCenter(bx, by); marker.setLngLat(state.seed); }
  state.seedCell = best;
}

/* ---------- flood model ---------- */
const STOPS = [[0, [191, 230, 255, 140]], [1, [108, 192, 245, 165]], [3, [47, 143, 222, 185]], [6, [26, 95, 180, 200]], [10, [11, 58, 122, 215]]];
const LUT = (() => {
  const out = [];
  for (let k = 0; k <= 240; k++) {
    const d = k * 0.05;
    let j = 0; while (j < STOPS.length - 2 && d > STOPS[j + 1][0]) j++;
    const [d0, c0] = STOPS[j], [d1, c1] = STOPS[j + 1], t = Math.min(1, Math.max(0, (d - d0) / (d1 - d0)));
    out.push(c0.map((v, i) => Math.round(v + (c1[i] - v) * t)));
  }
  return out;
})();
const outCanvas = document.createElement('canvas');
const octx = outCanvas.getContext('2d');
let busy = false, pending = false, lastUrl = null;

function compute() {
  const g = state.grid;
  if (!g || state.baseElev == null || Number.isNaN(state.baseElev)) { showStats(null); return; }
  if (busy) { pending = true; return; }
  busy = true;
  const t0 = performance.now();
  const { W, H, elev, depth, stack, seen, rowArea } = g;
  const level = state.baseElev + state.rise;
  depth.fill(0);

  if (state.mode === 'connected') {
    const seed = toCell(state.seed[0], state.seed[1]);
    if (!seed) { busy = false; clearOverlay(); showStats(null); setStatus('Точка джерела поза видимою областю: поверніться до неї або вкажіть нову.'); return; }
    seen.fill(0);
    let sp = 0;
    const s0 = state.seedCell ?? seed.i;
    if (elev[s0] < level) { stack[sp++] = s0; seen[s0] = 1; }
    while (sp) {
      const i = stack[--sp];
      depth[i] = level - elev[i];
      const x = i % W;
      if (x > 0)     { const n = i - 1; if (!seen[n] && elev[n] < level) { seen[n] = 1; stack[sp++] = n; } }
      if (x < W - 1) { const n = i + 1; if (!seen[n] && elev[n] < level) { seen[n] = 1; stack[sp++] = n; } }
      if (i >= W)    { const n = i - W; if (!seen[n] && elev[n] < level) { seen[n] = 1; stack[sp++] = n; } }
      if (i < W * (H - 1)) { const n = i + W; if (!seen[n] && elev[n] < level) { seen[n] = 1; stack[sp++] = n; } }
    }
  } else {
    for (let i = 0; i < W * H; i++) { const e = elev[i]; if (e < level) depth[i] = level - e; }
  }

  /* статистика + видима частина */
  const b = map.getBounds();
  const vx0 = Math.max(0, Math.floor((lng2x(b.getWest(), g.z) - g.x0) * 256)), vx1 = Math.min(W, Math.ceil((lng2x(b.getEast(), g.z) - g.x0) * 256));
  const vy0 = Math.max(0, Math.floor((lat2y(b.getNorth(), g.z) - g.y0) * 256)), vy1 = Math.min(H, Math.ceil((lat2y(b.getSouth(), g.z) - g.y0) * 256));
  /* Наявні річки й водойми (маска OSM) не малюємо й не рахуємо: статистика лише по затопленій суші. */
  const water = g.water, riverColor = LUT[Math.min(240, Math.round(state.rise * 20))];
  let area = 0, vol = 0, visA = 0, visF = 0;
  const img = octx.createImageData(W, H), px = img.data;
  for (let y = 0; y < H; y++) {
    const a = rowArea[y], inRow = y >= vy0 && y < vy1, row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x;
      let d = depth[i];
      if (water && water[i]) {                          // наявна річка чи водойма
        if (d > 0) { const c = riverColor, o = i * 4; px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = c[3]; }
        depth[i] = d = -1;
      }
      if (inRow && x >= vx0 && x < vx1) { visA += a; if (d > 0) visF += a; }
      if (d <= 0) continue;
      area += a; vol += a * d;
      const c = LUT[Math.min(240, Math.round(d * 20))], o = i * 4;
      px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = c[3];
    }
  }
  outCanvas.width = W; outCanvas.height = H;
  octx.putImageData(img, 0, 0);
  const ms = performance.now() - t0;
  showStats({ area, vol, avgD: area ? vol / area : 0, share: visA ? visF / visA : 0 });
  updateLevelText();
  setStatus(`${state.gridInfo} · розрахунок ${ms.toFixed(0)} мс`);

  outCanvas.toBlob(blob => {
    const url = URL.createObjectURL(blob);
    const src = map.getSource('flood');
    if (src) src.updateImage({ url, coordinates: g.coords });
    else {
      map.addSource('flood', { type: 'image', url, coordinates: g.coords });
      map.addLayer({ id: 'flood', type: 'raster', source: 'flood', paint: { 'raster-fade-duration': 0, 'raster-resampling': 'nearest' } }, LABELS_BEFORE);
    }
    if (lastUrl) setTimeout(URL.revokeObjectURL.bind(URL, lastUrl), 2000);
    lastUrl = url;
    busy = false;
    if (pending) { pending = false; compute(); }
  });
}
function clearOverlay() { if (map.getLayer('flood')) map.setLayoutProperty('flood', 'visibility', 'none'); }
function showOverlay() { if (map.getLayer('flood')) map.setLayoutProperty('flood', 'visibility', 'visible'); }

/* ---------- UI ---------- */
const nf = (v, d) => v.toLocaleString('uk-UA', { minimumFractionDigits: d, maximumFractionDigits: d });
function showStats(s) {
  if (!s) { ui.area.textContent = ui.depth.textContent = ui.vol.textContent = ui.share.textContent = '—'; return; }
  showOverlay();
  ui.area.textContent = nf(s.area / 1e6, 2);
  ui.depth.textContent = nf(s.avgD, 1);
  ui.vol.textContent = nf(s.vol / 1e6, 2);
  ui.share.textContent = nf(s.share * 100, 1);
}
function setStatus(t) { ui.status.textContent = t; }
function updateLevelText() {
  ui.levelOut.textContent = `+${nf(state.rise, 1)} м`;
  ui.absLevel.textContent = state.baseElev != null && !Number.isNaN(state.baseElev)
    ? `Рівень: ${nf(state.baseElev + state.rise, 1)} м над морем` : 'Рівень: — м над морем';
}

let raf = 0;
ui.level.addEventListener('input', () => {
  state.rise = +ui.level.value; updateLevelText();
  cancelAnimationFrame(raf); raf = requestAnimationFrame(compute);
});
document.querySelectorAll('[data-rise]').forEach(btn => btn.addEventListener('click', () => {
  state.rise = +btn.dataset.rise; ui.level.value = state.rise; updateLevelText(); compute();
}));
function setMode(m) {
  state.mode = m;
  ui.mConnected.classList.toggle('on', m === 'connected');
  ui.mBathtub.classList.toggle('on', m === 'bathtub');
  ui.modelHint.textContent = m === 'connected'
    ? 'Вода розтікається від точки джерела тільки туди, куди може дійти по рельєфу.'
    : 'Затоплюється все нижче рівня, навіть ізольовані низини (песимістичний сценарій).';
  compute();
}
ui.mConnected.onclick = () => setMode('connected');
ui.mBathtub.onclick = () => setMode('bathtub');

function setPicking(on) {
  state.picking = on;
  ui.pickSeed.classList.toggle('active', on);
  ui.pickSeed.textContent = on ? 'Клацніть на річку на карті…' : '📍 Вказати точку джерела на карті';
  document.body.classList.toggle('picking', on);
}
ui.pickSeed.onclick = () => setPicking(!state.picking);

function placeSeed(lngLat, snapM) {
  state.seed = [lngLat[0], lngLat[1]];
  marker.setLngLat(state.seed).addTo(map);
  if (state.grid && toCell(...state.seed)) { snapSeed(snapM); updateLevelText(); compute(); }
  else state.needSnap = true;
}
marker.on('dragend', () => { const p = marker.getLngLat(); placeSeed([p.lng, p.lat], 60); });

map.on('click', e => {
  if (state.picking) {
    setPicking(false);
    const w = nearestWater([e.lngLat.lng, e.lngLat.lat], 60);
    placeSeed(w || [e.lngLat.lng, e.lngLat.lat], w ? 60 : 120);
    return;
  }
  const c = toCell(e.lngLat.lng, e.lngLat.lat); if (!c) return;
  const h = state.grid.elev[c.i], d = state.grid.depth[c.i];
  new maplibregl.Popup({ closeButton: false, maxWidth: '220px' }).setLngLat(e.lngLat)
    .setHTML(`Висота: <b>${nf(h, 1)} м</b><br>${d > 0 ? `Глибина води: <b style="color:#1a5fb4">${nf(d, 1)} м</b>` : d < 0 ? 'Річка або водойма' : 'Сухо'}`)
    .addTo(map);
});

/* Найближча до точки річка з векторної карти (OpenStreetMap): спершу русла річок, потім водойми. */
function nearestWater(lngLat, radiusPx) {
  const p = map.project(lngLat);
  const feats = map.queryRenderedFeatures([[p.x - radiusPx, p.y - radiusPx], [p.x + radiusPx, p.y + radiusPx]])
    .filter(f => f.sourceLayer === 'waterway' || f.sourceLayer === 'water');
  const rank = f => f.sourceLayer === 'waterway' ? (f.properties.class === 'river' ? 0 : 2) : 1;
  let best = null, bestScore = Infinity;
  const visit = (c, r) => {
    if (typeof c[0] === 'number') {
      const q = map.project(c), d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d > radiusPx) return;
      const score = r * radiusPx + d;
      if (score < bestScore) { bestScore = score; best = c; }
    } else c.forEach(cc => visit(cc, r));
  };
  for (const f of feats) visit(f.geometry.coordinates, rank(f));
  return best;
}

function applyPreset(i) {
  const p = PRESETS[i];
  state.needSnap = true;
  state.awaitWater = true;
  state.seed = p.seed.slice();
  marker.setLngLat(state.seed).addTo(map);
  map.jumpTo({ center: p.center, zoom: p.zoom, pitch: ui.t3d.checked ? 55 : 0 });
  setStatus('Пошук річки на карті…');
  map.once('idle', () => {
    const w = nearestWater(p.seed, 300);
    if (w) { state.seed = [w[0], w[1]]; marker.setLngLat(state.seed); map.jumpTo({ center: state.seed }); }
    state.awaitWater = false;
    scheduleBuild(0);
  });
}
ui.preset.onchange = () => applyPreset(+ui.preset.value);

ui.t3d.onchange = () => {
  if (ui.t3d.checked) { map.setTerrain({ source: 'demT', exaggeration: 1.6 }); map.easeTo({ pitch: 58, duration: 800 }); }
  else { map.setTerrain(null); map.easeTo({ pitch: 0, bearing: 0, duration: 800 }); }
};

/* Перебудовувати сітку рельєфу, лише коли вид вийшов за її межі або змінився масштаб. */
let buildTimer = 0;
function scheduleBuild(delay) { clearTimeout(buildTimer); buildTimer = setTimeout(buildGrid, delay); }
map.on('moveend', () => {
  if (state.awaitWater) return;
  const g = state.grid;
  if (!g) return scheduleBuild(0);
  const b = map.getBounds(), z = wantedZ();
  const inside = lng2x(b.getWest(), g.z) >= g.x0 && lng2x(b.getEast(), g.z) <= g.x0 + g.nx &&
                 lat2y(b.getNorth(), g.z) >= g.y0 && lat2y(b.getSouth(), g.z) <= g.y0 + g.ny;
  if (!inside || (z !== g.z && g.nx * g.ny < MAX_TILES)) scheduleBuild(350);
  else compute();
});

map.on('load', () => { setupLayers(); updateLevelText(); applyPreset(0); });
window.addEventListener('resize', () => map.setPadding(padFor()));
window.__floodscope = { state, map };
})();
