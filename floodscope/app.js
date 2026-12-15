/* FloodScope — прототип моделювання затоплення територій.
   Рельєф: тайли висот Terrarium (AWS Open Data). Модель: статичний рівень води
   з урахуванням зв'язності від точки джерела (flood fill) або «ванна» (усе нижче рівня).

   Зона розрахунку: одна фіксована область ~5×5 тайлів навколо річки. Вона вантажиться один раз
   (спершу швидкий грубий перегляд, потім повна якість), тож рух карти нічого не перезавантажує. */
(() => {
'use strict';

const TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const MAX_DEM_Z = 14;
const MAX_CELLS = 3.2e6;     // не більше ~1800×1800 клітинок на зону

/* zoneKm — розмір зони розрахунку за замовчуванням (сторона квадрата, км) */
const PRESETS = [
  { name: 'Рівне — р. Устя',        center: [26.229, 50.6145], zoom: 13.5, zoneKm: 20, seed: [26.2227, 50.6187] },
  { name: 'Дубно — р. Іква',        center: [25.745, 50.415],  zoom: 13.4, zoneKm: 20, seed: [25.7425, 50.4185] },
  { name: 'Острог — р. Вілія',      center: [26.515, 50.335],  zoom: 13.2, zoneKm: 20, seed: [26.515, 50.343] },
  { name: 'Київ — Дніпро, Оболонь', center: [30.515, 50.505],  zoom: 12.4, zoneKm: 40, seed: [30.535, 50.505] },
  { name: 'Херсон — Дніпро',        center: [32.615, 46.645],  zoom: 12.2, zoneKm: 40, seed: [32.62, 46.625] },
];
const DEFAULT_RISE = 3;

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
  area: $('sArea'), avg: $('sDepth'), vol: $('sVol'), max: $('sMax'),
  mRiver: $('mRiver'), mPoint: $('mPoint'), modelHint: $('modelHint'),
  pickSeed: $('pickSeed'), t3d: $('t3d'), reset: $('reset'), zone: $('zone'), drawZone: $('drawZone'), status: $('status'),
};
PRESETS.forEach((p, i) => ui.preset.add(new Option(p.name, i)));

/* ---------- state ---------- */
const state = { grid: null, seed: null, baseElev: null, seedCell: null, rise: DEFAULT_RISE, mode: 'river', picking: false, buildSeq: 0, zoneKm: 20 };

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

/* Зона розрахунку: квадрат km×km навколо точки на масштабі тайлів z, обрізаний точно по розміру.
   px0/py0 — глобальні пікселі верхнього лівого кута, tx0..tx0+tnx — тайли, які треба завантажити. */
function regionAt([lng, lat], km, z) {
  const cellKm = EARTH / 1000 * Math.cos(lat * Math.PI / 180) / n2(z) / 256, half = km / 2 / cellKm;
  const sx = lng2x(lng, z) * 256, sy = lat2y(lat, z) * 256;
  const px0 = Math.floor(sx - half), py0 = Math.floor(sy - half), W = Math.ceil(2 * half), H = W;
  const tx0 = Math.floor(px0 / 256), ty0 = Math.floor(py0 / 256);
  return { z, px0, py0, W, H, tx0, ty0, tnx: Math.floor((px0 + W - 1) / 256) - tx0 + 1, tny: Math.floor((py0 + H - 1) / 256) - ty0 + 1 };
}
/* Довільний прямокутник [захід, південь, схід, північ] на масштабі z. */
function regionBox([w, s, e, n], z) {
  const px0 = Math.floor(lng2x(w, z) * 256), py0 = Math.floor(lat2y(n, z) * 256);
  const W = Math.max(1, Math.ceil(lng2x(e, z) * 256) - px0), H = Math.max(1, Math.ceil(lat2y(s, z) * 256) - py0);
  const tx0 = Math.floor(px0 / 256), ty0 = Math.floor(py0 / 256);
  return { z, px0, py0, W, H, tx0, ty0, tnx: Math.floor((px0 + W - 1) / 256) - tx0 + 1, tny: Math.floor((py0 + H - 1) / 256) - ty0 + 1 };
}
function regionBoxBest(box) {
  for (let z = MAX_DEM_Z; z > 6; z--) { const r = regionBox(box, z); if (r.W * r.H <= MAX_CELLS) return r; }
  return regionBox(box, 6);
}
/* Найдетальніший масштаб, за якого в зоні не більше MAX_CELLS клітинок. */
function regionFor(lngLat, km) {
  for (let z = MAX_DEM_Z; z > 6; z--) { const r = regionAt(lngLat, km, z); if (r.W * r.H <= MAX_CELLS) return r; }
  return regionAt(lngLat, km, 6);
}

async function makeGrid(r, my, label) {
  const list = [];
  for (let ty = 0; ty < r.tny; ty++) for (let tx = 0; tx < r.tnx; tx++) list.push([tx, ty]);
  let done = 0;
  const tiles = await Promise.all(list.map(([tx, ty]) => loadTile(r.z, r.tx0 + tx, r.ty0 + ty).then(t => {
    done++; if (my === state.buildSeq) setStatus(`${label}: рельєф ${done}/${list.length}`); return t;
  })));
  if (my !== state.buildSeq) return null;

  /* копіюємо з тайлів лише потрібний квадрат */
  const { z, W, H } = r, elev = new Float32Array(W * H).fill(NaN);
  const ox = r.px0 - r.tx0 * 256, oy = r.py0 - r.ty0 * 256;
  list.forEach(([tx, ty], k) => {
    const t = tiles[k]; if (!t) return;
    for (let row = 0; row < 256; row++) {
      const y = ty * 256 + row - oy; if (y < 0 || y >= H) continue;
      const xs = tx * 256 - ox, c0 = Math.max(0, -xs), c1 = Math.min(256, W - xs);
      if (c1 > c0) elev.set(t.subarray(row * 256 + c0, row * 256 + c1), y * W + xs + c0);
    }
  });
  const x0 = r.px0 / 256, y0 = r.py0 / 256;        // кут зони в тайлових одиницях (дробових)
  const rowArea = new Float64Array(H);              // площа однієї клітинки в рядку, м²
  for (let y = 0; y < H; y++) {
    const lat = y2lat(y0 + (y + 0.5) / 256, z);
    const s = EARTH * Math.cos(lat * Math.PI / 180) / (n2(z) * 256);
    rowArea[y] = s * s;
  }
  const cell = Math.sqrt(rowArea[H >> 1]);
  return { z, x0, y0, W, H, elev, rowArea, cell, tiles: list.length,
    info: `зона ≈ ${(W * cell / 1000).toFixed(0)}×${(H * cell / 1000).toFixed(0)} км · клітинка ≈ ${cell.toFixed(0)} м`,
    coords: [[x2lng(x0, z), y2lat(y0, z)], [x2lng(x0 + W / 256, z), y2lat(y0, z)],
             [x2lng(x0 + W / 256, z), y2lat(y0 + H / 256, z)], [x2lng(x0, z), y2lat(y0 + H / 256, z)]],
    depth: new Float32Array(W * H), stack: new Int32Array(W * H), seen: new Uint8Array(W * H),
    water: new Uint8Array(W * H), waterCount: -1 };
}

/* Завантажити зону навколо джерела: швидкий перегляд, потім повна якість. */
async function loadRegion(snapM) {
  const my = ++state.buildSeq;
  state.loading = true;
  const box = state.customBox;
  const full = box ? regionBoxBest(box) : regionFor(state.seed, state.zoneKm);
  const quick = box ? regionBox(box, full.z - 1) : regionAt(state.seed, state.zoneKm, full.z - 1);
  const stages = [[quick, 'Швидкий перегляд'], [full, 'Уточнення']];
  for (const [r, label] of stages) {
    const g = await makeGrid(r, my, label);
    if (!g || my !== state.buildSeq) return;
    setGrid(g);
    snapSeed(snapM, false);
    snapM = 2 * g.cell;           // на наступному етапі лише уточнюємо висоту русла
    if (r === full) state.loading = false;
    compute();
  }
}
function setGrid(g) {
  state.grid = g;
  const t0 = performance.now();
  computeHand(g);
  g.handMs = performance.now() - t0;
  refreshWaterMask();
  const ring = [...g.coords, g.coords[0]];
  const data = { type: 'Feature', geometry: { type: 'LineString', coordinates: ring } };
  const src = map.getSource('zone');
  if (src) src.setData(data);
  else {
    map.addSource('zone', { type: 'geojson', data });
    map.addLayer({ id: 'zone', type: 'line', source: 'zone',
      paint: { 'line-color': '#1f78d1', 'line-width': 1.5, 'line-opacity': 0.55, 'line-dasharray': [3, 3] } }, LABELS_BEFORE);
  }
}

/* ---------- water mask ----------
   Наявні річки й водойми з OpenStreetMap переносимо на сітку рельєфу.
   Ці клітинки вже під водою: їх не рахуємо як затоплену сушу. Маска накопичується:
   коли карта довантажує нові векторні тайли, вона доповнюється без перерахунку рельєфу. */
const maskCanvas = document.createElement('canvas');
const mctx = maskCanvas.getContext('2d', { willReadFrequently: true });
let maskFor = null;
function refreshWaterMask() {
  const g = state.grid; if (!g) return false;
  if (maskFor !== g) { maskCanvas.width = g.W; maskCanvas.height = g.H; maskFor = g; }
  mctx.fillStyle = mctx.strokeStyle = '#000';
  mctx.lineCap = mctx.lineJoin = 'round';
  const P = c => [(lng2x(c[0], g.z) - g.x0) * 256, (lat2y(c[1], g.z) - g.y0) * 256];
  const ring = r => r.forEach((c, k) => { const [x, y] = P(c); k ? mctx.lineTo(x, y) : mctx.moveTo(x, y); });
  const feats = [
    ...map.querySourceFeatures('openmaptiles', { sourceLayer: 'water' }),
    ...map.querySourceFeatures('openmaptiles', { sourceLayer: 'waterway' }),
  ];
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
  const a = mctx.getImageData(0, 0, g.W, g.H).data, m = g.water;
  let count = 0;
  for (let i = 0; i < m.length; i++) { m[i] = a[i * 4 + 3] > 0 ? 1 : 0; count += m[i]; }
  const changed = count !== g.waterCount;
  g.waterCount = count;
  return changed;
}
let idleTimer = 0;
map.on('idle', () => {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (state.grid && refreshWaterMask()) compute(); }, 150);
});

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
/* Знайти найнижчу точку поруч (русло): її висота — рівень води в річці. */
function snapSeed(radiusM, keepPosition) {
  const g = state.grid, c = toCell(state.seed[0], state.seed[1]);
  if (!c) { state.seedCell = null; state.baseElev = null; return; }   // точка джерела поза зоною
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
  state.seedCell = best;
  computeRef(g);
  if (!keepPosition) { state.seed = cellCenter(bx, by); marker.setLngLat(state.seed); }
}

/* ---------- русла та HAND (висота над руслом) ----------
   1. Priority-flood (Barnes et al., 2014): заповнюємо западини й для кожної клітинки знаходимо,
      куди з неї стікає вода (дерево стоку до краю зони). Порядок обробки — від гирл угору.
   2. Площа водозбору: проходимо у зворотному порядку й накопичуємо площу вниз за течією.
   3. Русло = клітинка з водозбором ≥ T, де T — 30 % водозбору річки в точці джерела (але не менше
      STREAM_MIN_KM2): так руслами вважаються річки, співмірні з обраною, а дрібні притоки
      затоплюються лише від підпору біля гирла. Для кожної клітинки ref = висота русла, у яке вона
      стікає. «Уся річка»: клітинка під водою, якщо вона нижча за ref + підйом. */
const STREAM_MIN_KM2 = 30, STREAM_SHARE = 0.3;
const D8 = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
function computeHand(g) {
  const { W, H, elev, rowArea } = g, N = W * H;
  const order = new Int32Array(N), recv = new Int32Array(N).fill(-1), closed = new Uint8Array(N);
  const fill = new Float32Array(N), pit = new Int32Array(N);
  let hI = new Int32Array(1 << 16), hV = new Float32Array(1 << 16), hs = 0;
  const push = (i, v) => {
    if (hs === hI.length) { const a = new Int32Array(hs * 2), b = new Float32Array(hs * 2); a.set(hI); b.set(hV); hI = a; hV = b; }
    let k = hs++;
    while (k > 0) { const q = (k - 1) >> 1; if (hV[q] <= v) break; hI[k] = hI[q]; hV[k] = hV[q]; k = q; }
    hI[k] = i; hV[k] = v;
  };
  const pop = () => {
    const top = hI[0], li = hI[--hs], lv = hV[hs];
    let k = 0;
    for (;;) { let c = 2 * k + 1; if (c >= hs) break; if (c + 1 < hs && hV[c + 1] < hV[c]) c++; if (hV[c] >= lv) break; hI[k] = hI[c]; hV[k] = hV[c]; k = c; }
    hI[k] = li; hV[k] = lv;
    return top;
  };
  /* стартові клітинки: край зони та «дірки» без даних — туди вода витікає */
  for (let i = 0; i < N; i++) {
    const x = i % W, y = (i / W) | 0, e = elev[i];
    if (x === 0 || y === 0 || x === W - 1 || y === H - 1 || e !== e) {
      closed[i] = 1; fill[i] = e !== e ? -1e9 : e; push(i, fill[i]);
    }
  }
  let k = 0, ph = 0, pt = 0;
  while (hs || ph < pt) {
    const c = ph < pt ? pit[ph++] : pop();
    order[k++] = c;
    const cx = c % W, cy = (c / W) | 0, fc = fill[c];
    for (const [dx, dy] of D8) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      const n = y * W + x;
      if (closed[n]) continue;
      closed[n] = 1; recv[n] = c;
      const e = elev[n];
      if (e <= fc) { fill[n] = fc; pit[pt++] = n; } else { fill[n] = e; push(n, e); }
    }
  }
  /* площа водозбору, км² */
  const acc = fill;   // повторно використовуємо пам'ять
  for (let i = 0; i < N; i++) acc[i] = rowArea[(i / W) | 0] / 1e6;
  for (let j = k - 1; j >= 0; j--) { const c = order[j], r = recv[c]; if (r >= 0) acc[r] += acc[c]; }
  g.flow = { order, recv, acc, k };
  g.hand = new Float32Array(N).fill(-Infinity);
}
/* Висоти русел для поточної точки джерела (швидкий прохід, повторюється при зміні точки). */
function computeRef(g) {
  if (!g.flow || state.seedCell == null) return;
  const { order, recv, acc, k } = g.flow, { elev, W, H } = g, ref = g.hand;
  /* водозбір річки в точці джерела: максимум у радіусі ~300 м (на плесах і рівнинах стік розмазаний,
     тож русло може проходити трохи збоку від точки) */
  const sx = state.seedCell % g.W, sy = (state.seedCell / g.W) | 0, R = Math.max(3, Math.round(300 / g.cell));
  let seedAcc = 0;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    const x = sx + dx, y = sy + dy;
    if (x >= 0 && y >= 0 && x < W && y < H) seedAcc = Math.max(seedAcc, acc[y * W + x]);
  }
  const T = Math.max(STREAM_MIN_KM2, STREAM_SHARE * seedAcc);
  let streams = 0;
  /* від гирл угору, тож русло нижче вже пораховане */
  for (let j = 0; j < k; j++) {
    const c = order[j], e = elev[c];
    if (e !== e) { ref[c] = -Infinity; continue; }
    if (acc[c] >= T) { ref[c] = e > 0 ? e : 0; streams++; }   // біля моря дно в даних може бути нижче 0
    else ref[c] = recv[c] >= 0 ? ref[recv[c]] : -Infinity;   // стікає за край зони, не дійшовши до русла: невідомо
  }
  g.streams = streams; g.streamT = T; g.seedAcc = seedAcc;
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
  const { W, H, elev, depth, stack, seen, rowArea, water } = g;
  const level = state.baseElev + state.rise;
  depth.fill(0);

  if (state.mode === 'river') {
    /* «Уся річка»: русло піднімається на rise уздовж усієї мережі, зв'язаної з точкою джерела. */
    const N = W * H, ref = g.hand, rise = state.rise;
    seen.fill(0);
    let sp = 0;
    const s0 = state.seedCell;
    if (s0 != null && rise > 0 && elev[s0] < ref[s0] + rise) { stack[sp++] = s0; seen[s0] = 1; }
    while (sp) {
      const i = stack[--sp];
      depth[i] = ref[i] + rise - elev[i];
      const x = i % W;
      if (x > 0)     { const n = i - 1; if (!seen[n] && elev[n] < ref[n] + rise) { seen[n] = 1; stack[sp++] = n; } }
      if (x < W - 1) { const n = i + 1; if (!seen[n] && elev[n] < ref[n] + rise) { seen[n] = 1; stack[sp++] = n; } }
      if (i >= W)    { const n = i - W; if (!seen[n] && elev[n] < ref[n] + rise) { seen[n] = 1; stack[sp++] = n; } }
      if (i < N - W) { const n = i + W; if (!seen[n] && elev[n] < ref[n] + rise) { seen[n] = 1; stack[sp++] = n; } }
    }
  } else {
    /* «Від точки»: рівень води йде за руслом униз за течією: для кожної клітинки ref = найнижча висота,
       через яку до неї дійшла вода від джерела; клітинка затоплена, якщо вона нижча за ref + підйом.
       Так долина нижче за течією не «тоне» на десятки метрів від одного рівня. Черга з уточненням
       (SPFA): ref клітинки лише зменшується, тож кожна клітинка в черзі не більше одного разу одночасно. */
    const N = W * H, ref = g.ref || (g.ref = new Float32Array(N)), rise = state.rise;
    ref.fill(Infinity); seen.fill(0);
    let head = 0, tail = 0;
    const s0 = state.seedCell;
    if (s0 != null && rise > 0) { ref[s0] = elev[s0]; stack[tail++] = s0; seen[s0] = 1; }
    const relax = (n, r, lim) => {
      const e = elev[n];
      if (!(e < lim)) return;                 // також відкидає NaN
      const nr = e < r ? e : r;
      if (nr < ref[n]) {
        ref[n] = nr;
        if (!seen[n]) { seen[n] = 1; stack[tail] = n; tail = tail + 1 === N ? 0 : tail + 1; }
      }
    };
    while (head !== tail) {
      const i = stack[head]; head = head + 1 === N ? 0 : head + 1; seen[i] = 0;
      const r = ref[i], lim = r + rise, x = i % W;
      if (x > 0) relax(i - 1, r, lim);
      if (x < W - 1) relax(i + 1, r, lim);
      if (i >= W) relax(i - W, r, lim);
      if (i < N - W) relax(i + W, r, lim);
    }
    for (let i = 0; i < N; i++) { if (ref[i] !== Infinity) { const d = ref[i] + rise - elev[i]; if (d > 0) depth[i] = d; } }
  }

  /* Статистика лише по затопленій суші: наявні річки й водойми (маска OSM) не рахуємо. */
  const riverColor = LUT[Math.min(240, Math.round(state.rise * 20))];
  let area = 0, vol = 0, maxD = 0, minX = W, maxX = -1, minY = H, maxY = -1;
  const img = octx.createImageData(W, H), px = img.data;
  for (let y = 0; y < H; y++) {
    const a = rowArea[y], row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x;
      const d = depth[i];
      if (d <= 0) continue;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      const o = i * 4;
      if (water[i] || elev[i] < 0) {                     // наявна річка, водойма чи море (дно в даних нижче 0)
        px[o] = riverColor[0]; px[o + 1] = riverColor[1]; px[o + 2] = riverColor[2]; px[o + 3] = riverColor[3];
        depth[i] = -1;
        continue;
      }
      area += a; vol += a * d; if (d > maxD) maxD = d;
      const c = LUT[Math.min(240, Math.round(d * 20))];
      px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = c[3];
    }
  }
  outCanvas.width = W; outCanvas.height = H;
  octx.putImageData(img, 0, 0);
  const ms = performance.now() - t0;
  showStats({ area, vol, maxD, avgD: area ? vol / area : 0 });
  updateLevelText();
  /* чи впирається вода в край зони (тоді зону треба розширити) */
  g.floodBox = maxX >= 0 ? { minX, maxX, minY, maxY } : null;
  g.touch = maxX >= 0 && (minX <= 1 || minY <= 1 || maxX >= W - 2 || maxY >= H - 2)
    ? { l: minX <= 1, r: maxX >= W - 2, t: minY <= 1, b: maxY >= H - 2 } : null;
  const edge = g.touch ? ' · вода дійшла до краю зони: збільште зону' : '';
  setStatus(`${g.info} · розрахунок ${ms.toFixed(0)} мс${edge}`);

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

/* ---------- UI ---------- */
const nf = (v, d) => v.toLocaleString('uk-UA', { minimumFractionDigits: d, maximumFractionDigits: d });
function showStats(s) {
  if (!s) { ui.area.textContent = ui.avg.textContent = ui.vol.textContent = ui.max.textContent = '—'; return; }
  ui.area.textContent = nf(s.area / 1e6, 2);
  ui.avg.textContent = nf(s.avgD, 1);
  ui.vol.textContent = nf(s.vol / 1e6, 2);
  ui.max.textContent = nf(s.maxD, 1);
}
function setStatus(t) { ui.status.textContent = t; }
function updateLevelText() {
  ui.levelOut.textContent = `+${nf(state.rise, 1)} м`;
  ui.absLevel.textContent = state.mode === 'river' ? 'Над руслом уздовж усієї річки'
    : state.baseElev != null && !Number.isNaN(state.baseElev)
    ? `Біля джерела: ${nf(state.baseElev + state.rise, 1)} м над морем` : 'Біля джерела: — м над морем';
}
function setRise(v) { state.rise = v; ui.level.value = v; updateLevelText(); }

let raf = 0;
ui.level.addEventListener('input', () => {
  setRise(+ui.level.value);
  cancelAnimationFrame(raf); raf = requestAnimationFrame(compute);
});
document.querySelectorAll('[data-rise]').forEach(btn => btn.addEventListener('click', () => { setRise(+btn.dataset.rise); compute(); }));

function setMode(m, silent) {
  state.mode = m;
  ui.mRiver.classList.toggle('on', m === 'river');
  ui.mPoint.classList.toggle('on', m === 'point');
  ui.modelHint.textContent = m === 'river'
    ? 'Річка піднімається на заданий рівень уздовж усього русла — і вгору, і вниз за течією, разом із притоками.'
    : 'Вода піднімається лише в точці джерела й стікає вниз за течією (як при прориві дамби).';
  updateLevelText();
  if (!silent) compute();
}
ui.mRiver.onclick = () => setMode('river');
ui.mPoint.onclick = () => setMode('point');

function setPicking(on) {
  state.picking = on;
  ui.pickSeed.classList.toggle('active', on);
  ui.pickSeed.textContent = on ? 'Клацніть на річку на карті…' : '📍 Вказати точку джерела на карті';
  document.body.classList.toggle('picking', on);
}
ui.pickSeed.onclick = () => setPicking(!state.picking);

/* Нова точка джерела: усередині зони — миттєвий перерахунок, поза нею — нова зона навколо точки. */
function placeSeed(lngLat, snapM) {
  state.seed = [lngLat[0], lngLat[1]];
  marker.setLngLat(state.seed).addTo(map);
  const c = toCell(...state.seed), g = state.grid;
  const margin = g ? 0.15 * Math.min(g.W, g.H) : 0;
  const deepInside = c && c.gx > margin && c.gy > margin && c.gx < g.W - margin && c.gy < g.H - margin;
  if (state.customBox) {
    if (c) { snapSeed(snapM, false); compute(); return; }
    clearCustomZone();                        // точку поставили поза своєю зоною: повертаємось до квадрата навколо неї
  }
  if (deepInside) { snapSeed(snapM, false); compute(); }
  else loadRegion(snapM);
}
marker.on('dragend', () => { const p = marker.getLngLat(); placeSeed([p.lng, p.lat], 60); });

map.on('click', e => {
  if (state.drawing) return;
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
  const my = ++state.buildSeq;
  state.zoneKm = p.zoneKm; state.customBox = null; ui.zone.value = p.zoneKm; setDrawing(false);
  state.seed = p.seed.slice();
  marker.setLngLat(state.seed).addTo(map);
  map.jumpTo({ center: p.center, zoom: p.zoom, pitch: ui.t3d.checked ? 55 : 0, bearing: 0 });
  setStatus('Пошук річки на карті…');
  /* Рельєф починаємо вантажити одразу, не чекаючи векторної карти. */
  regionTiles(state.seed, p.zoneKm);
  map.once('idle', () => {
    if (my !== state.buildSeq) return;
    const w = nearestWater(p.seed, 300);
    if (w) { state.seed = [w[0], w[1]]; marker.setLngLat(state.seed); map.jumpTo({ center: state.seed }); }
    loadRegion(150);
  });
}
/* Попереднє завантаження тайлів висот зони (грубих і повних) у кеш. */
function regionTiles(lngLat, km) {
  const r = regionFor(lngLat, km);
  for (const q of [regionAt(lngLat, km, r.z - 1), r])
    for (let ty = 0; ty < q.tny; ty++) for (let tx = 0; tx < q.tnx; tx++) loadTile(q.z, q.tx0 + tx, q.ty0 + ty);
}
ui.preset.onchange = () => applyPreset(+ui.preset.value);
/* Розмір зони обирає користувач: перебудовуємо сітку навколо поточної точки джерела. */
ui.zone.onchange = () => {
  if (ui.zone.value === 'custom') { setDrawing(true); return; }
  state.customBox = null; state.zoneKm = +ui.zone.value;
  loadRegion(2 * (state.grid ? state.grid.cell : 20));
};
function clearCustomZone() { state.customBox = null; ui.zone.value = state.zoneKm; }

/* ---------- своя зона: прямокутник, намальований на карті ---------- */
const customOpt = new Option('Своя зона', 'custom');
ui.zone.add(customOpt);
function setDrawing(on) {
  state.drawing = on;
  ui.drawZone.classList.toggle('active', on);
  ui.drawZone.textContent = on ? 'Затисніть і протягніть по карті… (Esc — скасувати)' : '▭ Намалювати свою зону';
  document.body.classList.toggle('picking', on);
  if (on) { setPicking(false); map.dragPan.disable(); map.boxZoom.disable(); map.touchZoomRotate.disable(); }
  else {
    map.dragPan.enable(); map.boxZoom.enable(); map.touchZoomRotate.enable();
    drawStart = null; setDraft(null);
    if (!state.customBox && ui.zone.value === 'custom') ui.zone.value = state.zoneKm;
  }
}
ui.drawZone.onclick = () => setDrawing(!state.drawing);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && state.drawing) setDrawing(false); });
let drawStart = null, drawLast = null;
function boxOf(a, b) { return [Math.min(a.lng, b.lng), Math.min(a.lat, b.lat), Math.max(a.lng, b.lng), Math.max(a.lat, b.lat)]; }
function setDraft(box) {
  const data = box ? { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]]] } }
                   : { type: 'FeatureCollection', features: [] };
  const src = map.getSource('draft');
  if (src) src.setData(data);
  else if (box) {
    map.addSource('draft', { type: 'geojson', data });
    map.addLayer({ id: 'draft-fill', type: 'fill', source: 'draft', paint: { 'fill-color': '#1f78d1', 'fill-opacity': 0.08 } });
    map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', paint: { 'line-color': '#1f78d1', 'line-width': 2 } });
  }
}
function boxKm(b) {
  const midLat = (b[1] + b[3]) / 2, kx = 111.32 * Math.cos(midLat * Math.PI / 180);
  return [(b[2] - b[0]) * kx, (b[3] - b[1]) * 110.57];
}
const drawDown = e => { if (!state.drawing) return; e.preventDefault(); drawStart = drawLast = e.lngLat; };
const drawMove = e => {
  if (!state.drawing || !drawStart) return;
  drawLast = e.lngLat;
  const b = boxOf(drawStart, drawLast), [kx, ky] = boxKm(b);
  setDraft(b);
  setStatus(`Своя зона: ${kx.toFixed(1)} × ${ky.toFixed(1)} км`);
};
const drawUp = e => {
  if (!state.drawing || !drawStart) return;
  const b = boxOf(drawStart, drawLast), [kx, ky] = boxKm(b);
  drawStart = null;
  if (kx < 0.5 || ky < 0.5) { setDraft(null); setStatus('Зона замала: протягніть більший прямокутник.'); return; }
  state.customBox = b;
  ui.zone.value = 'custom';
  setDrawing(false);
  /* якщо точка джерела поза зоною — шукаємо річку в центрі зони */
  const inBox = state.seed && state.seed[0] > b[0] && state.seed[0] < b[2] && state.seed[1] > b[1] && state.seed[1] < b[3];
  if (!inBox) {
    const c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    const w = nearestWater(c, 400);
    state.seed = w ? [w[0], w[1]] : c;
    marker.setLngLat(state.seed);
  }
  loadRegion(inBox ? 2 * (state.grid ? state.grid.cell : 20) : 150);
};
map.on('mousedown', drawDown); map.on('mousemove', drawMove); map.on('mouseup', drawUp);
map.on('touchstart', drawDown); map.on('touchmove', drawMove); map.on('touchend', drawUp);

function set3d(on) {
  ui.t3d.checked = on;
  if (on) { map.setTerrain({ source: 'demT', exaggeration: 1.6 }); map.easeTo({ pitch: 58, duration: 800 }); }
  else { map.setTerrain(null); map.easeTo({ pitch: 0, bearing: 0, duration: 800 }); }
}
ui.t3d.onchange = () => set3d(ui.t3d.checked);

/* Скинути: початковий рівень, модель, вигляд і точку джерела для поточної території. */
ui.reset.onclick = () => {
  setPicking(false); setDrawing(false);
  document.querySelectorAll('.maplibregl-popup').forEach(p => p.remove());
  setRise(DEFAULT_RISE);
  setMode('river', true);
  if (ui.t3d.checked) { ui.t3d.checked = false; map.setTerrain(null); }
  applyPreset(+ui.preset.value);
};

regionTiles(p0.seed, p0.zoneKm);   // рельєф вантажиться ще до готовності карти
map.on('load', () => { setupLayers(); updateLevelText(); applyPreset(0); });
window.addEventListener('resize', () => map.setPadding(padFor()));
window.__floodscope = { state, map };
})();
