// La coulée: the last hour as a field of lava, one ridge per sensor, time running to the horizon.
// Lives in a shadow root and only reads the shared state (S, ui). app.js mounts it, feeds it, and
// falls back to the classic page when WebGL 2 is missing.

import { S, ui } from './store.js';
import { KIND, STATUS, statusOf, statsOf, bucketMax, lastValid, lowerBound, nearestIndex, spreadLabels, timeStep,
         coreLabel, clock, deg1, degS, degR, fmt1, esc } from './domain.js';
import { DEPTH, T0, HMAX, NT, MAX_LANES, HIDDEN_T, buildLand, resampleLane, readingAt, familyOf, hottestOf, culprit, weather } from './coulee-model.js';
import { BANK_FS, BANK_VS, BRIGHT_FS, CLIFF_FS, CLIFF_VS, CREST_VS, DOWN_FS, EDGE_VS, EMBER_FS, FINAL_FS,
         FULL_VS, GROUND_VS, LINE_FS, NOISE_FS, PART_VS, ROCK_FS, RULE_FS, RULE_VS, SKY_FS, SLAB_VS,
         SLOPE_FS, SMOKE_FS, TERRAIN_VS } from './coulee-shaders.js';

const NB = String.fromCharCode(160);
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const mix = (a, b, t) => a + (b - a) * t;
const smooth01 = t => t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
const easeIO = t => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const setText = (el, txt) => { if (el.textContent !== txt) el.textContent = txt; };
const SHORT = { 'Core Average': 'Moyenne', 'CPU Package': 'Package' };

const MARKUP = `
<div id="stage">
  <canvas id="gl" tabindex="0" role="img" aria-label="Relief des températures. Flèches pour tourner la vue, touche C pour la coupe."></canvas>
  <canvas id="chart" aria-label="Coupe : courbes de température. Flèches gauche et droite pour déplacer le repère, haut et bas pour mettre une courbe en avant."></canvas>
</div>
<div id="scrim"></div>
<div id="edges"></div>

<header>
  <div class="brand"><img src="/img/logo.png" alt="" width="40" height="40"><h1>Thermonitor</h1></div>
  <div class="live"><i></i><span id="live">En direct</span></div>
  <div class="spacer"></div>
  <div class="seg" role="group" aria-label="Durée affichée" id="winSeg"><span>Durée</span>
    <button type="button" data-v="60">1&nbsp;min</button><button type="button" data-v="300">5&nbsp;min</button><button type="button" data-v="900">15&nbsp;min</button><button type="button" data-v="3600">1&nbsp;h</button>
  </div>
  <div class="seg" role="group" aria-label="Cadence de mesure" id="rateSeg"><span>Mesure toutes les</span>
    <button type="button" data-v="500">0,5&nbsp;s</button><button type="button" data-v="1000">1&nbsp;s</button><button type="button" data-v="2000">2&nbsp;s</button>
  </div>
  <div class="seg" role="group" aria-label="Vue" id="viewSeg">
    <button type="button" data-v="relief">Relief</button><button type="button" data-v="coupe" title="Touche C">Coupe</button><button type="button" data-v="table">Tous les capteurs</button>
  </div>
  <button type="button" id="classic" title="Revenir aux tuiles et aux graphiques">Classique</button>
</header>

<p id="weather"></p>
<div id="ruler" aria-hidden="true"></div>
<div id="times" aria-hidden="true"></div>
<div id="focusHead" hidden></div>
<div id="labels"></div>
<div id="lanes" hidden></div>
<div id="tip" hidden><div class="dot"></div><div class="stem"></div><div class="box"></div></div>
<div id="ctip" hidden></div>
<section id="table" hidden aria-label="Tous les capteurs"></section>
<div class="sr" aria-live="polite" id="say"></div>`;

const sheet = new CSSStyleSheet();
let styled = false;
/** Must be done before the first mount: the layout is measured at once. Can be tried again after a failure. */
export async function loadStyles() {
  if (styled) return;
  const r = await fetch('/coulee.css');
  if (!r.ok) throw new Error('coulee.css: ' + r.status);
  sheet.replaceSync(await r.text());
  styled = true;
}

/**
 * Builds the land in `host` for these groups. Throws without WebGL 2.
 * hidden: null, or { title, html, short, action, act(button) } for the components Windows keeps from us.
 * api: { live(): {cls, txt}, setWindow(ms), setRate(ms), classic(), lost() }.
 * resume: what state() gave before the list of sensors changed, to open where the user was.
 */
export function mountCoulee(host, groups, hidden, api, resume = null) {
  const undo = []; // everything to give back, also when the mount fails half way
  const dispose = () => { while (undo.length) undo.pop()(); };
  try { return { ...grow(host, groups, hidden, api, resume, undo), dispose }; }
  catch (e) { dispose(); throw e; }
}

function grow(host, groups, hidden, api, resume, undo) {
const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
root.adoptedStyleSheets = [sheet];
root.innerHTML = MARKUP;
undo.push(() => { root.replaceChildren(); host.className = ''; });
const $ = s => root.querySelector(s);
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const gone = new AbortController(); // ends every listener put on window
undo.push(() => gone.abort());

/* ---------- readings ---------- */
const valueNow = i => { const a = S.v[i], k = lastValid(a, a.length, 4); return k < 0 ? null : a[k]; };
/** now, min, max, avg over the window shown. */
const stats = i => statsOf(S.v[i], lowerBound(S.t, S.t[S.t.length - 1] - winT), S.t.length);
/** At most n points over the window, each the hottest of its slot. */
const seriesOf = (i, ms, n) => { const size = ms / n; return bucketMax(S.t, S.v[i], lowerBound(S.t, S.t[S.t.length - 1] - ms), S.t.length, size).map(p => ({ t: (p.b + .5) * size, v: p.max })); };
/** Values eased towards the last reading, so the front edge glides instead of jumping. */
const smooth = S.v.map((_, i) => valueNow(i));
function ease(dt) {
  const f = calm ? 1 : 1 - Math.exp(-dt / .45);
  smooth.forEach((s, i) => { const v = valueNow(i); smooth[i] = v == null || s == null ? v : s + (v - s) * f; });
}

/* ================================================================
   Layout of the land: one massif per component, one ridge per sensor.
   ================================================================ */
let hScale = 1;            // taller land on narrow windows
const alt = t => Math.max(0, t - T0) / (100 - T0) * HMAX * hScale;
const { massifs, lanes } = buildLand(groups, S.sensors, !!hidden);
const NL = lanes.length;
const worldHalf = massifs[massifs.length - 1].x1;

/* Current and target position of every ridge (they spread apart when a massif is opened). */
const laneX = new Float32Array(MAX_LANES), laneXT = new Float32Array(MAX_LANES), nowT = new Float32Array(MAX_LANES);
const laneDip = new Float32Array(MAX_LANES), laneDipT = new Float32Array(MAX_LANES), laneRise = new Float32Array(MAX_LANES), crestA = new Float32Array(MAX_LANES).fill(1);
for (const m of massifs) Object.assign(m, { rise: 0, riseT: 1, flank: .62, flankT: .62 });

let focus = null; // massif opened
function retarget() {
  for (const m of massifs) {
    const n = m.lanes.length, open = focus === m, away = focus && !open;
    const flank = open ? .55 : m.main ? .85 : Math.min(.66, m.weight * .27);
    const span = open ? worldHalf * 1.86 : m.weight - flank * 1.5;
    m.flankT = flank;
    m.riseT = away ? 0 : 1;
    m.lanes.forEach((l, i) => {
      const u = open ? (n > 1 ? i / (n - 1) : .5) : m.u[i];
      laneDipT[l] = open ? .6 : m.dips[i];
      // a few sensors stay a tight range even when opened, they should not be a plain
      const w = open ? Math.min(span, (n - 1) * 4.4) : span;
      laneXT[l] = (open ? 0 : m.cx) + (u - .5) * (n > 1 ? w : 0) + (away ? (m.cx < focus.cx ? -1 : 1) * worldHalf * 2.2 : 0);
    });
    if (open && n === 1) m.flankT = 2.4;
    if (open && n <= 4) m.flankT = 2.1;
  }
}
retarget();
laneX.set(laneXT);
laneDip.set(laneDipT);

/* ================================================================
   History resampled on a time grid: the source of the GPU texture,
   of the hover ray and of the spilled light.
   ================================================================ */
const grid = new Float32Array(NT * NL);
let winMs = ui.win, winT = ui.win, gridFirst = 0, gridStep = 1, gridDirty = true, lastSlot = -1;
const gapMs = () => Math.max(5000, S.interval * 3.5);
/** The clock of the land. It stops shortly after the last reading: no news must not look like steady heat.
    Never before it either: the PC's clock can be set back, the readings' times only grow. */
const tNow = () => { const last = S.t[S.t.length - 1]; return clamp(Date.now(), last, last + Math.max(2500, S.interval * 2)); };

function resample(now) {
  gridStep = winMs / (NT - 6);
  gridFirst = Math.floor(now / gridStep) * gridStep - (NT - 3) * gridStep;
  // one reading earlier than the grid, so that its first step can lean on it
  const start = Math.max(0, lowerBound(S.t, gridFirst - gridStep) - 1);
  for (let l = 0; l < NL; l++) {
    if (lanes[l].s < 0) grid.fill(HIDDEN_T, l * NT, (l + 1) * NT);
    else resampleLane(grid, l * NT, S.t, S.v[lanes[l].s], gridFirst, gridStep, gapMs(), start);
  }
}
/* Temperature of ridge l at depth z (0 = now, -DEPTH = start of window). */
function tempAt(l, z, now) {
  const idx = clamp((now - gridFirst) / gridStep + z * winMs / (DEPTH * gridStep), 0, NT - 1);
  const i = Math.floor(idx), f = idx - i;
  const v = mix(grid[l * NT + i], grid[l * NT + Math.min(NT - 1, i + 1)], f);
  return mix(v, nowT[l], smooth01((z + .5) / .5));
}

/* ================================================================
   WebGL2
   ================================================================ */
const canvas = $('#gl');
const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'low-power', failIfMajorPerformanceCaveat: true });
if (!gl) throw new Error('no WebGL 2');
undo.push(() => gl.getExtension('WEBGL_lose_context')?.loseContext()); // hand the memory back now, not at the next collection
// Drawn by the processor, the land would take every core for one frame a second.
const renderer = gl.getExtension('WEBGL_debug_renderer_info') ? gl.getParameter(37446) : '';
if (/SwiftShader|Basic Render|llvmpipe/i.test(renderer)) throw new Error('software WebGL: ' + renderer);
const hdr = !!gl.getExtension('EXT_color_buffer_float');

function program(vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, '#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\n' + src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name.replace('[0]', ''); u[name] = gl.getUniformLocation(p, name); }
  return { p, u };
}
function tex(w, h, internal, format, type, filter, wrap, data = null) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter === gl.LINEAR_MIPMAP_LINEAR ? gl.LINEAR : filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  return t;
}

const pTerrain = program(TERRAIN_VS, ROCK_FS), pGround = program(GROUND_VS, ROCK_FS), pCliff = program(CLIFF_VS, CLIFF_FS),
  pSlab = program(SLAB_VS, CLIFF_FS), pSky = program(FULL_VS, SKY_FS), pEmber = program(PART_VS, EMBER_FS), pSmoke = program(PART_VS, SMOKE_FS),
  pBright = program(FULL_VS, BRIGHT_FS), pDown = program(FULL_VS, DOWN_FS), pFinal = program(FULL_VS, FINAL_FS), pNoise = program(FULL_VS, NOISE_FS), pSlope = program(FULL_VS, SLOPE_FS),
  pEdge = program(EDGE_VS, LINE_FS), pCrest = program(CREST_VS, LINE_FS), pRule = program(RULE_VS, RULE_FS), pBank = program(BANK_VS, BANK_FS);

/* noise texture */
const NS = 1024;
const noiseTex = tex(NS, NS, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR_MIPMAP_LINEAR, gl.REPEAT);
{
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, noiseTex, 0);
  gl.viewport(0, 0, NS, NS);
  gl.useProgram(pNoise.p);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, noiseTex);
  gl.generateMipmap(gl.TEXTURE_2D);
}
const slopeTex = tex(NS, NS, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR_MIPMAP_LINEAR, gl.REPEAT);
{
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, slopeTex, 0);
  gl.viewport(0, 0, NS, NS);
  gl.useProgram(pSlope.p);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, noiseTex);
  gl.uniform1i(pSlope.u.uTex, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, slopeTex);
  gl.generateMipmap(gl.TEXTURE_2D);
  const an = gl.getExtension('EXT_texture_filter_anisotropic');
  if (an) for (const t of [slopeTex, noiseTex]) { gl.bindTexture(gl.TEXTURE_2D, t); gl.texParameterf(gl.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, 8); }
}
const dataTex = tex(NT, NL, gl.R32F, gl.RED, gl.FLOAT, gl.NEAREST, gl.CLAMP_TO_EDGE);
const LW = 160, LH = 64;
const lightBuf = new Float32Array(LW * LH * 4), lightTmp = new Float32Array(LW * LH * 4);
const lightTex = tex(LW, LH, gl.RGBA16F, gl.RGBA, gl.FLOAT, gl.LINEAR, gl.CLAMP_TO_EDGE);
const lightBox = [-worldHalf - 3, worldHalf + 3, -DEPTH - 2, 1.5];

/* meshes: one strip per massif */
function columnsOf(m) {
  const cols = [], n = m.lanes.length, L = m.lanes;
  const FS = 12, S = n > 8 ? 9 : 26;
  for (let i = FS; i > 0; i--) cols.push([L[0], L[0], 0, -i / FS]);
  for (let k = 0; k < n - 1; k++) for (let i = 0; i < S; i++) cols.push([L[k], L[k + 1], i / S, 0]);
  cols.push([L[n - 1], L[n - 1], 0, 0]);
  for (let i = 1; i <= FS; i++) cols.push([L[n - 1], L[n - 1], 0, i / FS]);
  return cols;
}
function makeMesh(cols, rows, vOf) {
  const v = new Float32Array(cols.length * rows * 5);
  let p = 0;
  for (let r = 0; r < rows; r++) for (const c of cols) { v.set(c, p); v[p + 4] = vOf(r, rows); p += 5; }
  const idx = new Uint32Array((cols.length - 1) * (rows - 1) * 6);
  p = 0;
  for (let r = 0; r < rows - 1; r++) for (let c = 0; c < cols.length - 1; c++) {
    const a = r * cols.length + c, b = a + 1, d = a + cols.length, e = d + 1;
    idx.set([a, b, d, b, e, d], p); p += 6;
  }
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 20, 16);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, n: idx.length };
}
function makeEdge(cols) {
  const v = new Float32Array(cols.length * 2 * 13), at = i => cols[clamp(i, 0, cols.length - 1)];
  let p = 0;
  for (let i = 0; i < cols.length; i++) for (const side of [-1, 1]) { v.set(at(i - 1), p); v.set(at(i), p + 4); v.set(at(i + 1), p + 8); v[p + 12] = side; p += 13; }
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
  [[0, 4, 0], [1, 4, 16], [2, 4, 32], [3, 1, 48]].forEach(([a, n, o]) => { gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, n, gl.FLOAT, false, 52, o); });
  gl.bindVertexArray(null);
  return { vao, n: cols.length * 2 };
}
for (const m of massifs) {
  if (!m.g) continue; // hidden components have no shape: nothing must suggest a value
  const cols = columnsOf(m);
  m.mesh = makeMesh(cols, 260, (r, n) => r / (n - 1));
  m.cliff = makeMesh(cols, 2, r => r);
  m.edge = makeEdge(cols);
}
const groundVao = gl.createVertexArray();
let groundCount = 0;
{
  const idx = new Uint32Array(200 * 160 * 6);
  let p = 0;
  for (let r = 0; r < 160; r++) for (let c = 0; c < 200; c++) { const a = r * 201 + c; idx.set([a, a + 1, a + 201, a + 1, a + 202, a + 201], p); p += 6; }
  gl.bindVertexArray(groundVao);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  groundCount = idx.length;
}
const emptyVao = gl.createVertexArray();

/* ---------- particles: embers above hot crests, ash puffs above the hottest ---------- */
function pool(n) {
  const vao = gl.createVertexArray(), buf = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  const data = new Float32Array(n * 6);
  gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  gl.bindVertexArray(null);
  return { n, vao, buf, data, p: Array.from({ length: n }, () => ({ age: 1, life: 0 })), count: 0, acc: 0 };
}
const embers = pool(700), smoke = pool(90);

function hotLanes(min) {
  const out = [];
  for (let l = 0; l < NL; l++) if (lanes[l].s >= 0 && nowT[l] > min && lanes[l].m.rise > .9) out.push(l);
  return out;
}
function spawn(P, make) { const q = P.p.find(p => p.age >= p.life); if (q) Object.assign(q, make()); }
let burstT = 0;
function particles(dt, now) {
  const hot = calm ? [] : hotLanes(76);
  let heat = 0, top = null;
  for (const l of hot) { heat += Math.pow((nowT[l] - 76) / 24, 2); if (top == null || nowT[l] > nowT[top]) top = l; }
  embers.acc += Math.min(110, heat * 14) * dt;
  while (embers.acc >= 1) {
    embers.acc--;
    let r = Math.random() * heat, l = hot[0];
    for (const h of hot) { r -= Math.pow((nowT[h] - 76) / 24, 2); if (r <= 0) { l = h; break; } }
    const z = -Math.pow(Math.random(), 1.6) * DEPTH * .8, t = tempAt(l, z, now);
    if (t < 74) continue;
    spawn(embers, () => ({ x: laneX[l] + (Math.random() - .5) * .25, y: alt(t) - .04, z, vx: (Math.random() - .5) * .25, vy: .25 + Math.random() * .75, vz: (Math.random() - .5) * .2, g: -.06, age: 0, life: 1.1 + Math.random() * 2.2, size: .022 + Math.random() * .045, seed: Math.random() }));
  }
  // eruption: short fountains from the hottest crest
  burstT -= dt;
  if (top != null && nowT[top] > 92 && burstT <= 0) {
    burstT = .35 + Math.random() * 1.1;
    const l = hot[Math.random() * hot.length | 0], z = -.3 - Math.random() * 7, t = tempAt(l, z, now);
    if (t > 90) for (let i = 0; i < 46; i++) spawn(embers, () => ({ x: laneX[l], y: alt(t), z, vx: (Math.random() - .5) * 1.5, vy: 1.3 + Math.random() * 2.3, vz: (Math.random() - .5) * 1.1, g: 2.7, age: 0, life: .9 + Math.random() * 1.1, size: .03 + Math.random() * .06, seed: Math.random() }));
  }
  const vh = hot.filter(l => nowT[l] > 87);
  smoke.acc += Math.min(9, vh.length * 1.4) * dt;
  while (smoke.acc >= 1) {
    smoke.acc--;
    const l = vh[Math.random() * vh.length | 0];
    if (l == null) break;
    const z = -3 - Math.random() * (DEPTH - 3), t = tempAt(l, z, now);
    if (t < 85) continue;
    spawn(smoke, () => ({ x: laneX[l], y: alt(t) + .25, z, vx: .18 + Math.random() * .2, vy: .28 + Math.random() * .25, vz: -.1, g: 0, age: 0, life: 6 + Math.random() * 4, size: .9 + Math.random() * 1.1, seed: Math.random() }));
  }
  for (const P of [embers, smoke]) {
    let k = 0;
    for (const p of P.p) {
      if (p.age >= p.life) continue;
      p.age += dt;
      p.vy -= p.g * dt;
      p.x += (p.vx + Math.sin(p.age * 2.3 + p.seed * 9) * .12) * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      const a = Math.min(1, p.age / p.life);
      P.data.set([p.x, p.y, p.z, a, P === smoke ? p.size * (.45 + a * 1.3) : p.size, p.seed], k * 6);
      k++;
    }
    P.count = k;
    gl.bindBuffer(gl.ARRAY_BUFFER, P.buf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, P.data, 0, k * 6);
  }
}
/* start with the air already busy, as if the app had been open for a while */
function prewarm(now) { for (let i = 0; i < 90; i++) particles(.07, now); }

/* ---------- spilled light map ---------- */
function incandJS(t) {
  const S = [[52, 0, 0, 0], [62, .1, .003, 0], [71, .42, .014, .001], [79, .95, .06, .002], [87, 1.7, .23, .004], [95, 2.7, .7, .018], [104, 4.2, 1.9, .22]];
  if (t <= 52) return [0, 0, 0];
  for (let i = 1; i < S.length; i++) if (t <= S[i][0]) { const a = S[i - 1], b = S[i], f = smooth01((t - a[0]) / (b[0] - a[0])); return [mix(a[1], b[1], f), mix(a[2], b[2], f), mix(a[3], b[3], f)]; }
  return S[S.length - 1].slice(1);
}
function buildLight(now) {
  lightBuf.fill(0);
  const sx = (lightBox[1] - lightBox[0]) / LW, R = 1.35;
  const wsum = new Float32Array(LW);
  for (let r = 0; r < LH; r++) {
    const z = mix(lightBox[2], lightBox[3], (r + .5) / LH);
    wsum.fill(0);
    for (let l = 0; l < NL; l++) {
      if (lanes[l].s < 0 || lanes[l].m.rise < .05) continue;
      const t = tempAt(l, clamp(z, -DEPTH, 0), now), c = incandJS(t);
      const x = laneX[l];
      const c0 = Math.max(0, Math.floor((x - R * 1.7 - lightBox[0]) / sx)), c1 = Math.min(LW - 1, Math.ceil((x + R * 1.7 - lightBox[0]) / sx));
      for (let k = c0; k <= c1; k++) {
        const d = (lightBox[0] + (k + .5) * sx - x) / R, g = Math.exp(-d * d * 1.8), o = (r * LW + k) * 4;
        wsum[k] += g;
        lightBuf[o] += c[0] * g; lightBuf[o + 1] += c[1] * g; lightBuf[o + 2] += c[2] * g;
      }
    }
    const fade = z > 0 ? 1 : z < -DEPTH ? Math.max(0, 1 + (z + DEPTH) / 2) : 1;
    for (let k = 0; k < LW; k++) {
      const o = (r * LW + k) * 4, n = fade * .5 / Math.max(wsum[k], 2.2);
      lightBuf[o] *= n; lightBuf[o + 1] *= n; lightBuf[o + 2] *= n;
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    lightTmp.set(lightBuf);
    for (let r = 0; r < LH; r++) for (let k = 0; k < LW * 4; k++) {
      const o = r * LW * 4 + k, up = r > 0 ? lightTmp[o - LW * 4] : lightTmp[o], dn = r < LH - 1 ? lightTmp[o + LW * 4] : lightTmp[o];
      lightBuf[o] = (up + 2 * lightTmp[o] + dn) / 4;
    }
  }
  gl.bindTexture(gl.TEXTURE_2D, lightTex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LW, LH, gl.RGBA, gl.FLOAT, lightBuf);
}

/* ---------- render targets ---------- */
let RW = 0, RH = 0, msFbo, msColor, msDepth, sceneTex, sceneFbo, bloom = [];
function targets(w, h) {
  RW = w; RH = h;
  const fmt = hdr ? gl.RGBA16F : gl.RGBA8, type = hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
  [msFbo, sceneFbo].forEach(f => f && gl.deleteFramebuffer(f));
  [msColor, msDepth].forEach(r => r && gl.deleteRenderbuffer(r));
  sceneTex && gl.deleteTexture(sceneTex);
  bloom.forEach(b => { gl.deleteFramebuffer(b.f); gl.deleteTexture(b.t); });
  const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
  msFbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, msFbo);
  msColor = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, msColor);
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, fmt, w, h);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, msColor);
  msDepth = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, msDepth);
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, w, h);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, msDepth);
  const make = (bw, bh) => {
    const t = tex(bw, bh, fmt, gl.RGBA, type, gl.LINEAR, gl.CLAMP_TO_EDGE), f = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, f, w: bw, h: bh };
  };
  const s = make(w, h); sceneTex = s.t; sceneFbo = s.f;
  bloom = [1, 2, 3, 4].map(i => make(Math.max(2, w >> i), Math.max(2, h >> i)));
}

/* ================================================================
   Camera
   ================================================================ */
let VW = 0, VH = 0, narrow = false, headH = 78;
const cam = { yaw: -.045, pitch: .415, userYaw: 0, userPitch: 0, idle: 9 };
let morph = 0, morphT = 0, focusAmt = 0;
const M = new Float32Array(16);
let eye = [0, 0, 0], horizonUv = .8, groundPx = 0;
let laneRows = 1, lanePitch = 84, laneH = 80; // the labels under an opened massif

/* Pixels per world unit on the cut face. */
const frontScale = () => (VW - (narrow ? 34 : 66) - (narrow ? 40 : 76)) / (worldHalf * 2 + .2);
function cameraMatrix(k, intro) {
  const fovy = mix(narrow ? 40 : 38, 14, k) * Math.PI / 180;
  const yaw = mix(cam.yaw + cam.userYaw, -Math.PI / 2, k);
  const pitch = mix(clamp(cam.pitch + cam.userPitch, .2, .95) + (1 - intro) * .32 + focusAmt * .02, .05, k);
  const marginL = narrow ? 34 : 66, marginR = narrow ? 40 : 76;
  const ppuFront = frontScale();
  const groundY = narrow ? VH * .86 : mix(VH - (VH < 780 ? 152 : 174), VH - (laneRows > 1 ? 222 : 146), focusAmt);
  groundPx = groundY;
  const side = chartRect();
  const ppu = mix(ppuFront, (side.r - side.l) / DEPTH, k) * mix(.9 + .1 * intro, 1, k);
  const depth = VH / (2 * Math.tan(fovy / 2) * ppu), dist = depth / Math.cos(pitch);
  const target = [0, mix(0, 2, k), mix(0, -DEPTH / 2, k)];
  eye = [target[0] + dist * Math.sin(yaw) * Math.cos(pitch), target[1] + dist * Math.sin(pitch), target[2] + dist * Math.cos(yaw) * Math.cos(pitch)];
  // A shift lens, as in architecture photography: the camera stays level and the picture is shifted.
  // Verticals stay vertical, so on the cut face a ridge, its foot and its name share one x.
  const f = [-Math.sin(yaw), 0, -Math.cos(yaw)];
  const r = norm(cross(f, [0, 1, 0])), u = [0, 1, 0];
  const t = 1 / Math.tan(fovy / 2), asp = VW / VH, near = .5, far = dist + 140;
  const sx = mix((marginL - marginR) / VW, (side.l + side.r) / VW - 1, k);
  const sy = mix(1 - 2 * groundY / VH, 1 - (side.t + side.b) / VH, k) + t * Math.tan(pitch);
  const tx = -dot(r, eye), ty = -dot(u, eye), tz = dot(f, eye);
  // view rows
  const V = [r[0], r[1], r[2], tx, u[0], u[1], u[2], ty, -f[0], -f[1], -f[2], tz, 0, 0, 0, 1];
  const P = [t / asp, 0, -sx, 0, 0, t, -sy, 0, 0, 0, (far + near) / (near - far), 2 * far * near / (near - far), 0, 0, -1, 0];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let n = 0; n < 4; n++) s += P[i * 4 + n] * V[n * 4 + j]; M[j * 4 + i] = s; }
  // painted horizon: just behind the oldest history
  const h = project([0, 0, -DEPTH - 5.5]);
  horizonUv = mix(1 - h[1] / VH, .62, k);
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
/* World point -> CSS pixels inside the stage. */
function project(p) {
  const x = M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], y = M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], w = M[3] * p[0] + M[7] * p[1] + M[11] * p[2] + M[15];
  return [(x / w * .5 + .5) * VW, (.5 - y / w * .5) * VH, w];
}
function inverse(m) {
  const o = new Float32Array(16);
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let d = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  d = 1 / d;
  o.set([(a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d]);
  return o;
}

/* ================================================================
   Frame
   ================================================================ */
let mood = 0, moodT = 0, time = calm ? 12 : 0, scroll = 0, intro = calm ? 1 : 0, dirty = true;

function readNow() {
  for (let l = 0; l < NL; l++) {
    const s = lanes[l].s;
    nowT[l] = s < 0 ? HIDDEN_T : smooth[s] ?? T0; // a silent sensor has no height
  }
  let hot = 0;
  for (let l = 0; l < NL; l++) if (lanes[l].s >= 0) hot = Math.max(hot, nowT[l]);
  moodT = clamp((hot - 50) / 46, 0, 1);
}

function setData(u, now) {
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTex);
  gl.uniform1i(u.uData, 0);
  gl.uniform1fv(u.uLaneX, laneX);
  gl.uniform1fv(u.uNowT, nowT);
  if (u.uDipSeg) gl.uniform1fv(u.uDipSeg, laneDip);
  gl.uniform1f(u.uIdxFront, (now - gridFirst) / gridStep);
  gl.uniform1f(u.uIdxPerZ, winMs / (DEPTH * gridStep));
  gl.uniform1f(u.uH, HMAX * hScale);
}
function setRock(u, now) {
  const m = smooth01(mood);
  const c = (a, b) => [mix(a[0], b[0], m), mix(a[1], b[1], m), mix(a[2], b[2], m)];
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, noiseTex);
  gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, lightTex);
  gl.uniform1i(u.uNoise, 1);
  gl.uniform1i(u.uLight, 2);
  gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, slopeTex);
  gl.uniform1i(u.uSlope, 3);
  gl.uniform3fv(u.uEye, eye);
  gl.uniform3fv(u.uSun, norm([.82, .46, -.2]));
  gl.uniform3fv(u.uSunCol, c([2.7, 1.9, 1.8], [1.5, .46, .2]));
  gl.uniform3fv(u.uSkyCol, c([.42, .70, 1.2], [.40, .21, .19]));
  gl.uniform3fv(u.uRimCol, c([1.0, .92, 1.0], [1.3, .36, .1]));
  gl.uniform3fv(u.uFogCol, c([.19, .23, .33], [.085, .020, .011]));
  gl.uniform3fv(u.uMistCol, c([.27, .34, .47], [.075, .027, .019]));
  gl.uniform4fv(u.uLightBox, lightBox);
  gl.uniform1f(u.uTime, time);
  gl.uniform1f(u.uMist, mix(1, .45, m));
  gl.uniform1f(u.uMoodM, m);
  gl.uniform1f(u.uH, HMAX * hScale);
  const step = timeStep(winMs, 520);
  gl.uniform1f(u.uTimeStep, step / winMs * DEPTH);
  gl.uniform1f(u.uTimeOff, (now % step) / winMs * DEPTH);
  const h = massifs.find(q => !q.g);
  gl.uniform1f(u.uHidden0, h && !focus ? h.x0 : 1e4);
  gl.uniform1f(u.uHidden1, h && !focus ? h.x1 : 1e4);
  gl.uniform1f(u.uDim, 1);
}

function draw(now) {
  const k = easeIO(morph);
  cameraMatrix(k, easeIO(intro));
  gl.bindFramebuffer(gl.FRAMEBUFFER, msFbo);
  gl.viewport(0, 0, RW, RH);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.depthMask(true);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.bindVertexArray(emptyVao);
  gl.useProgram(pSky.p);
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, noiseTex);
  gl.uniform1i(pSky.u.uNoise, 1);
  gl.uniform1f(pSky.u.uMood, mood);
  gl.uniform1f(pSky.u.uTime, time);
  gl.uniform1f(pSky.u.uHor, clamp(horizonUv, .25, .85));
  gl.uniform1f(pSky.u.uAspect, VW / VH);
  gl.uniform1f(pSky.u.uYaw, cam.yaw + cam.userYaw - k * .8);
  gl.uniform1f(pSky.u.uDim, 1);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  gl.enable(gl.DEPTH_TEST);
  const base = 6;
  // ground
  gl.useProgram(pGround.p);
  setRock(pGround.u, now);
  gl.uniform1f(pGround.u.uGround, 1);
  gl.uniformMatrix4fv(pGround.u.uMVP, false, M);
  gl.uniform1f(pGround.u.uScroll, scroll);
  gl.uniform4f(pGround.u.uBox, -46, 46, DEPTH + 16, worldHalf + 2.5);
  gl.bindVertexArray(groundVao);
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawElements(gl.TRIANGLES, groundCount, gl.UNSIGNED_INT, 0);
  gl.disable(gl.BLEND);
  // massifs
  gl.useProgram(pTerrain.p);
  setRock(pTerrain.u, now);
  setData(pTerrain.u, now);
  gl.uniform1f(pTerrain.u.uGround, 0);
  gl.uniformMatrix4fv(pTerrain.u.uMVP, false, M);
  gl.uniform1f(pTerrain.u.uDepth, DEPTH);
  gl.uniform1f(pTerrain.u.uScroll, scroll);
  for (const m of massifs) {
    if (!m.g || m.rise < .02) continue;
    gl.uniform1f(pTerrain.u.uRise, m.rise);
    gl.uniform1f(pTerrain.u.uFlankW, m.flank);
    gl.bindVertexArray(m.mesh.vao);
    gl.drawElements(gl.TRIANGLES, m.mesh.n, gl.UNSIGNED_INT, 0);
  }
  const dpr = canvas.width / VW;
  const lineUniforms = prog => { gl.uniform2f(prog.u.uView, RW, RH); gl.uniform1f(prog.u.uDpr, dpr); gl.uniform1fv(prog.u.uCrestA, crestA); };
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
  // the ridge lines
  gl.useProgram(pCrest.p);
  setData(pCrest.u, now);
  lineUniforms(pCrest);
  gl.uniform1fv(pCrest.u.uRiseL, laneRise);
  gl.uniform1f(pCrest.u.uDepth, DEPTH);
  const mainMassif = massifs.find(q => q.main);
  gl.uniform1i(pCrest.u.uMain, mainMassif && !focus ? mainMassif.lanes[0] : -1);
  gl.uniform3fv(pCrest.u.uEye, eye);
  gl.uniform3f(pCrest.u.uFogCol, mix(.19, .085, smooth01(mood)), mix(.23, .02, smooth01(mood)), mix(.33, .011, smooth01(mood)));
  gl.uniformMatrix4fv(pCrest.u.uMVP, false, M);
  gl.bindVertexArray(emptyVao);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 520, NL);
  // the scale, in the air: the rock of the cut face draws over it and etches it again
  if (k < .01) {
    gl.useProgram(pRule.p);
    gl.uniformMatrix4fv(pRule.u.uMVP, false, M);
    gl.uniform2f(pRule.u.uView, RW, RH);
    gl.uniform2f(pRule.u.uX, -worldHalf - .75, worldHalf + .6);
    gl.uniform1f(pRule.u.uH, HMAX * hScale);
    gl.uniform1f(pRule.u.uDpr, dpr);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 4);
  }
  gl.disable(gl.BLEND); gl.depthMask(true);
  // cut face: the slab first, then each profile just in front of it
  gl.useProgram(pSlab.p);
  setRock(pSlab.u, now);
  gl.uniformMatrix4fv(pSlab.u.uMVP, false, M);
  gl.uniform4f(pSlab.u.uBox, -46, 46, 0, 0);
  gl.uniform1f(pSlab.u.uBase, base);
  gl.bindVertexArray(emptyVao);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.useProgram(pCliff.p);
  setRock(pCliff.u, now);
  setData(pCliff.u, now);
  gl.uniformMatrix4fv(pCliff.u.uMVP, false, M);
  gl.uniform1f(pCliff.u.uBase, base);
  gl.uniform1f(pCliff.u.uScroll, scroll);
  gl.depthFunc(gl.LEQUAL);
  for (const m of massifs) {
    if (!m.g || m.rise < .02) continue;
    gl.uniform1f(pCliff.u.uRise, m.rise);
    gl.uniform1f(pCliff.u.uFlankW, m.flank);
    gl.bindVertexArray(m.cliff.vao);
    gl.drawElements(gl.TRIANGLES, m.cliff.n, gl.UNSIGNED_INT, 0);
  }
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
  gl.useProgram(pEdge.p);
  setData(pEdge.u, now);
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, noiseTex);
  gl.uniform1i(pEdge.u.uNoise, 1); // the profile is shaped by the same noise as the face it runs along
  lineUniforms(pEdge);
  gl.uniformMatrix4fv(pEdge.u.uMVP, false, M);
  gl.uniform1f(pEdge.u.uScroll, scroll);
  for (const m of massifs) {
    if (!m.g || m.rise < .02) continue;
    gl.uniform1f(pEdge.u.uRise, m.rise);
    gl.uniform1f(pEdge.u.uFlankW, m.flank);
    gl.bindVertexArray(m.edge.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, m.edge.n);
  }
  const hidden = massifs.find(q => !q.g);
  if (hidden && !focus && k < .5) {
    const mm = smooth01(mood);
    gl.useProgram(pBank.p);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, noiseTex);
    gl.uniform1i(pBank.u.uNoise, 1);
    gl.uniformMatrix4fv(pBank.u.uMVP, false, M);
    gl.uniform2f(pBank.u.uX, hidden.x0 - .4, hidden.x1 + .45);
    gl.uniform1f(pBank.u.uTime, time);
    gl.uniform1f(pBank.u.uH, hScale);
    gl.uniform3f(pBank.u.uCol, mix(.24, .17, mm), mix(.30, .128, mm), mix(.42, .115, mm));
    gl.bindVertexArray(emptyVao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 8);
  }
  gl.disable(gl.BLEND); gl.depthMask(true);
  // air
  if (!calm && morph < .5) {
    gl.enable(gl.BLEND); gl.depthMask(false);
    for (const [prog, P, src, dst] of [[pSmoke, smoke, gl.ONE, gl.ONE_MINUS_SRC_ALPHA], [pEmber, embers, gl.ONE, gl.ONE_MINUS_SRC_COLOR]]) {
      if (!P.count) continue;
      gl.blendFunc(src, dst);
      gl.useProgram(prog.p);
      if (prog.u.uNoise) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, noiseTex); gl.uniform1i(prog.u.uNoise, 1); }
      gl.uniformMatrix4fv(prog.u.uMVP, false, M);
      gl.uniform1f(prog.u.uPx, RH / (2 * Math.tan(19 * Math.PI / 180)));
      gl.bindVertexArray(P.vao);
      gl.drawArrays(gl.POINTS, 0, P.count);
    }
    gl.disable(gl.BLEND); gl.depthMask(true);
  }

  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, msFbo);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sceneFbo);
  gl.blitFramebuffer(0, 0, RW, RH, 0, 0, RW, RH, gl.COLOR_BUFFER_BIT, gl.NEAREST);

  gl.disable(gl.DEPTH_TEST);
  gl.bindVertexArray(emptyVao);
  const pass = (prog, src, dst, w, h, extra) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst);
    gl.viewport(0, 0, w, h);
    gl.useProgram(prog.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.t);
    gl.uniform1i(prog.u.uTex, 0);
    gl.uniform2f(prog.u.uPx, 1 / src.w, 1 / src.h);
    extra && extra();
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  pass(pBright, { t: sceneTex, w: RW, h: RH }, bloom[0].f, bloom[0].w, bloom[0].h, () => gl.uniform1f(pBright.u.uThr, hdr ? .75 : .6));
  for (let i = 1; i < 4; i++) pass(pDown, bloom[i - 1], bloom[i].f, bloom[i].w, bloom[i].h);

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, RW, RH);
  gl.useProgram(pFinal.p);
  [sceneTex, ...bloom.map(b => b.t), noiseTex].forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); });
  const u = pFinal.u;
  gl.uniform1i(u.uScene, 0); gl.uniform1i(u.uB1, 1); gl.uniform1i(u.uB2, 2); gl.uniform1i(u.uB3, 3); gl.uniform1i(u.uB4, 4); gl.uniform1i(u.uNoise, 5);
  gl.uniform1f(u.uTime, time);
  gl.uniform1f(u.uHaze, calm ? 0 : smooth01((mood - .25) / .6) * (1 - k));
  gl.uniform1f(u.uAspect, VW / VH);
  gl.uniform1f(u.uMood, mood);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

/* ================================================================
   Words and numbers
   ================================================================ */
const ICON = [
  '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 0l6 6-6 6-6-6z" fill="currentColor"/></svg>',
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 0l6 11H0z" fill="currentColor"/></svg>',
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 0l4 4 4-4 2 2-4 4 4 4-2 2-4-4-4 4-2-2 4-4-4-4z" fill="currentColor"/></svg>'];
const statusHTML = s => s == null ? '—' : ICON[s] + STATUS[s].label;
const big = v => v == null ? '—' : fmt1(v).replace(/,(\d)$/, '<small>,$1°</small>');
/** By role; by model for disks, and as soon as two components share a role (two graphics cards). */
const gName = g => g.kind === 'disk' || g.kind === 'other' || groups.some(o => o !== g && o.kind === g.kind) ? g.name : KIND[g.kind].label;
/** Two chips of a board can both have a "System": then the chip is part of the name. */
const twins = new Set();
for (const g of groups) for (const i of g.all) if (S.sensors[i].sub && g.all.some(j => j !== i && S.sensors[j].name === S.sensors[i].name)) twins.add(i);
const sName = i => {
  const s = S.sensors[i];
  return (SHORT[s.name] ?? (familyOf(s.name) ? coreLabel(s.name) : s.name)) + (twins.has(i) ? ' · ' + s.sub : '');
};
const COLORS = ['#f6f0e4', '#58c8ff', '#c7a4ff', '#f2bd3d', '#4fdca0', '#ff8496', '#9fb3c4', '#d9e36a', '#ff9d4d', '#7f9cff'];
const colorOfMassif = m => COLORS[groups.indexOf(m.g) % COLORS.length];

const labelsEl = $('#labels');
for (const m of massifs) {
  if (!m.g) {
    const d = document.createElement('div');
    d.id = 'denied';
    d.innerHTML = `<strong>${esc(hidden.title)}</strong><p>${hidden.html}</p><button type="button">${esc(hidden.action)}</button>`;
    d.querySelector('button').onclick = e => hidden.act(e.currentTarget);
    labelsEl.append(d);
    m.el = d;
    continue;
  }
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'massif';
  b.innerHTML = '<span class="nm"><i></i><span></span></span><span class="val"></span><span class="st"></span><span class="why"></span><span class="mm"></span>';
  b.querySelector('.nm span').textContent = gName(m.g);
  b.title = m.g.name;
  b.querySelector('.nm i').style.background = colorOfMassif(m);
  b.onclick = () => open(m);
  b.onmouseenter = () => { dirty = true; };
  labelsEl.append(b);
  m.el = b;
}

/** The feed's state, as the classic header says it. Also called every second: a silent feed sends no event. */
function live() {
  const s = api.live();
  setText($('#live'), s.txt);
  $('.live').dataset.k = s.cls;
}

let lastSay = '', lastLabelH = 0;
function texts() {
  for (const m of massifs) {
    if (!m.g) continue;
    const g = m.g, i = g.primary, s = stats(i), top = hottestOf(g, valueNow), st = top?.status;
    const q = sel => m.el.querySelector(sel);
    q('.val').innerHTML = big(s.now);
    const why = culprit(g, s.now, top, S.sensors);
    q('.st').innerHTML = statusHTML(st);
    q('.st').dataset.s = st ?? '';
    q('.why').textContent = why;
    q('.mm').innerHTML = `<span>min <b>${degR(s.min)}</b></span><span>max <b>${degR(s.max)}</b></span>`;
    m.el.setAttribute('aria-label', `${gName(g)}, ${deg1(s.now)}, ${st == null ? '' : STATUS[st].label}${why ? ', à cause de ' + why : ''}, minimum ${degR(s.min)}, maximum ${degR(s.max)}. Voir ses capteurs.`);
  }
  lastLabelH = massifs[massifs.length - 1].el.offsetHeight;
  live();
  setText($('#weather'), weather(groups, valueNow, !!hidden));
  const say = groups.map(g => { const s = hottestOf(g, valueNow)?.status; return s >= 2 ? `${gName(g)}${NB}: ${STATUS[s].label}` : ''; }).filter(Boolean).join(', ');
  if (say !== lastSay) { lastSay = say; $('#say').textContent = say; }

  if (focus) focusTexts();
  if (view === 'table') tableTexts();
}

/* ---------- opened massif ---------- */
const lanesEl = $('#lanes'), headEl = $('#focusHead');
function open(m, takeFocus = true) {
  focus = m;
  host.classList.add('focus');
  headEl.hidden = false; lanesEl.hidden = false;
  headEl.innerHTML = `<h2></h2><p></p><div class="row"><span class="st"></span><button type="button" id="back">Revenir à toute la vallée</button></div>`;
  headEl.querySelector('h2').textContent = gName(m.g);
  headEl.querySelector('p').dataset.model = (m.g.kind === 'disk' ? 'Stockage' : m.g.name.replace(' · ', ', ')) + (m.left ? `. ${m.sensors.length} capteurs sur ${m.sensors.length + m.left}` : '');
  $('#back').onclick = () => close();
  lanesEl.innerHTML = '';
  m.laneEls = m.lanes.map(l => {
    const d = document.createElement('div');
    d.className = 'lane';
    d.innerHTML = '<span class="nm"></span><span class="val"></span><span class="st"></span><span class="mm"></span>';
    d.firstChild.textContent = sName(lanes[l].s);
    d.lead = document.createElement('i');
    d.lead.className = 'leader';
    lanesEl.append(d.lead, d);
    return d;
  });
  retarget(); texts(); dirty = true;
  if (takeFocus) $('#back').focus({ preventScroll: true });
}
function close() {
  if (!focus) return;
  const m = focus;
  focus = null;
  host.classList.remove('focus');
  headEl.hidden = true; lanesEl.hidden = true;
  retarget(); texts(); dirty = true;
  m.el.focus({ preventScroll: true });
}
function focusTexts() {
  const m = focus, g = m.g, s = stats(g.primary), top = hottestOf(g, valueNow), st = top?.status;
  headEl.querySelector('p').textContent = `${headEl.querySelector('p').dataset.model}. ${sName(g.primary)}${NB}: ${deg1(s.now)}, de ${degR(s.min)} à ${degR(s.max)}.`;
  const e = headEl.querySelector('.st');
  e.innerHTML = statusHTML(st) + (culprit(g, s.now, top, S.sensors) ? `, ${esc(S.sensors[top.i].name)} à ${degR(top.v)}` : '');
  e.dataset.s = st ?? '';
  m.lanes.forEach((l, i) => {
    const d = m.laneEls[i], x = stats(lanes[l].s), ls = statusOf(x.now, g.kind);
    d.children[1].textContent = degS(x.now);
    d.children[2].innerHTML = statusHTML(ls);
    d.children[2].dataset.s = ls ?? '';
    d.children[3].textContent = `${degR(x.min)}${NB}à${NB}${degR(x.max)}`;
  });
  if (narrow) return;
  // as many rows as the widest label needs, so that no two ever touch
  // read from the layout, not from the camera: the answer is the same while the view is tilting
  const room = m.lanes.length > 1 ? Math.abs(laneXT[m.lanes[1]] - laneXT[m.lanes[0]]) * frontScale() : 400;
  let w = 0;
  for (const d of m.laneEls) w = Math.max(w, d.offsetWidth);
  if (!w) return; // hidden under the section view
  laneH = m.laneEls[0].offsetHeight;
  laneRows = Math.max(1, Math.ceil((w + 8) / room));
  lanePitch = laneH + 6;
  m.laneEls.forEach((d, i) => { d.style.bottom = `${(i % laneRows) * lanePitch}px`; });
}

/* ---------- all sensors ---------- */
const tableEl = $('#table');
function tableTexts() {
  if (!tableEl.firstChild) {
    const c = document.createElement('div');
    c.className = 'cols';
    groups.forEach((g, n) => {
      const t = document.createElement('table');
      t.innerHTML = `<colgroup><col><col style="width:72px"><col style="width:54px"><col style="width:50px"><col style="width:62px"><col style="width:50px"></colgroup><caption><div class="cap"><span></span><span class="st"></span></div></caption><thead><tr><th scope="col">Capteur</th><th scope="col" class="scale">${SCALE_LO}° à ${SCALE_HI}°</th><th scope="col">Actuel</th><th scope="col">Min</th><th scope="col">Moyenne</th><th scope="col">Max</th></tr></thead><tbody></tbody>`;
      t.caption.querySelector('span').textContent = gName(g);
      t.caption.title = g.name;
      t.dataset.g = n;
      for (const i of [...g.lines, ...g.cores]) {
        const tr = t.tBodies[0].insertRow();
        tr.dataset.i = i;
        const name = tr.insertCell();
        name.innerHTML = '<span></span><span class="mk"></span>';
        name.firstChild.textContent = S.sensors[i].name + (twins.has(i) ? ' · ' + S.sensors[i].sub : '');
        name.title = name.firstChild.textContent;
        tr.insertCell().innerHTML = '<div class="bar" aria-hidden="true"><i class="range"></i><i class="cur"></i></div>';
        for (let k = 0; k < 4; k++) tr.insertCell();
        tr.cells[2].className = 'now';
      }
      c.append(t);
    });
    tableEl.append(c);
    if (hidden) {
      const p = document.createElement('p');
      p.textContent = hidden.short;
      c.append(p);
    }
  }
  for (const t of tableEl.querySelectorAll('table')) {
    const g = groups[+t.dataset.g], st = hottestOf(g, valueNow)?.status, head = t.caption.querySelector('.st');
    head.innerHTML = statusHTML(st);
    head.dataset.s = st ?? '';
    for (const tr of t.tBodies[0].rows) {
      const s = stats(+tr.dataset.i), ls = statusOf(s.now, g.kind), mk = tr.cells[0].lastChild;
      [s.now, s.min, s.avg, s.max].forEach((v, k) => tr.cells[k + 2].textContent = degS(v));
      const html = ls > 0 ? ICON[ls] : '';
      if (mk.dataset.s !== String(ls)) { mk.innerHTML = html; mk.dataset.s = String(ls); mk.title = ls > 0 ? STATUS[ls].label : ''; if (ls > 0) { mk.setAttribute('role', 'img'); mk.setAttribute('aria-label', STATUS[ls].label); } else mk.removeAttribute('role'); }
      const [range, cur] = tr.cells[1].firstChild.children;
      range.hidden = cur.hidden = s.now == null || s.min == null;
      if (cur.hidden) continue;
      const at = v => clamp((v - SCALE_LO) / (SCALE_HI - SCALE_LO), 0, 1) * 100;
      range.style.left = at(s.min) + '%';
      range.style.width = (at(s.max) - at(s.min)) + '%';
      range.style.background = `linear-gradient(90deg,${rampCss(s.min)},${rampCss(mix(s.min, s.max, .5))},${rampCss(s.max)})`;
      cur.style.left = at(s.now) + '%';
      cur.style.background = rampCss(s.now);
    }
  }
}
/* The same incandescence as the rock, readable on a dark page: cold rock is a slate blue. */
const SCALE_LO = 20, SCALE_HI = 105;
const RAMP = [[40, 112, 150, 190], [55, 150, 130, 140], [64, 168, 70, 48], [72, 214, 74, 30], [80, 250, 112, 24], [88, 255, 158, 36], [96, 255, 205, 74], [105, 255, 238, 170]];
function rampCss(t) {
  let i = 1;
  while (i < RAMP.length - 1 && t > RAMP[i][0]) i++;
  const a = RAMP[i - 1], b = RAMP[i], f = clamp((t - a[0]) / (b[0] - a[0]), 0, 1);
  return `rgb(${[1, 2, 3].map(k => Math.round(mix(a[k], b[k], f)))})`;
}

/* ================================================================
   Flat section: the ridges leave the land and become curves
   ================================================================ */
const chart = $('#chart'), cx2 = chart.getContext('2d');
let chartT = null; // cursor time
let hiL = -1; // ridge whose curve is highlighted
function chartRect() {
  const top = narrow ? (focus ? 138 : 24) : headH + (focus ? 118 : 14), bottom = narrow ? VH - 34 : focus ? VH - 44 : VH - 208 + (VH < 780 ? 24 : 0);
  return { l: narrow ? 40 : 66, r: VW - (narrow ? 58 : 250), t: top, b: bottom };
}
/* A processor with its cores is coloured by family, not by rank: warm performance cores, cold and dashed efficiency cores. */
function focusSeries() {
  const families = focus.lanes.map(l => familyOf(S.sensors[lanes[l].s].name)), byCore = focus.main;
  const count = e => families.filter(f => f && (f === 'E') === e).length;
  const seen = [0, 0];
  return focus.lanes.map((l, i) => {
    const s = lanes[l].s, q = { l, s, name: sName(s), color: COLORS[i % COLORS.length], w: i === 0 ? 2.6 : 1.4, dash: i >= COLORS.length ? [5, 3] : [] };
    if (!byCore) return q;
    const f = families[i], raw = S.sensors[s].name;
    q.dash = [];
    if (!f) { q.color = /package/i.test(raw) ? '#fff6e4' : /max/i.test(raw) ? '#ff77c0' : '#63e6a4'; q.w = /package/i.test(raw) ? 3.2 : 2; return q; }
    const e = f === 'E', j = seen[+e]++, u = j / Math.max(1, count(e) - 1);
    q.color = e ? `hsl(${Math.round(188 + 50 * u)} 92% ${j % 2 ? 80 : 63}%)` : `hsl(${Math.round(4 + 50 * u)} 96% ${j % 2 ? 72 : 57}%)`;
    if (e) q.dash = [5, 3];
    return q;
  });
}
function chartSeries() {
  if (focus) return focusSeries();
  return massifs.filter(m => m.g).map(m => {
    const l = m.lanes[m.sensors.indexOf(m.g.primary)];
    return { l, s: m.g.primary, name: gName(m.g), color: colorOfMassif(m), w: 2.2, dash: [] };
  });
}
/* The cursor stands on the points of the curves, never between two of them nor where nothing was measured. */
const nearestPoint = (p, t) => { const k = p.length ? nearestIndex(p.map(a => a.t), t) : -1; return k < 0 ? null : p[k]; };
function cursorTime(t) {
  let best = null;
  for (const p of chart._map.pts) { const a = nearestPoint(p, t); if (a && (best == null || Math.abs(a.t - t) < Math.abs(best - t))) best = a.t; }
  return best != null && Math.abs(best - t) <= chart._map.hole ? best : null;
}
const pointAt = (p, t) => { const a = nearestPoint(p, t); return a && a.t === t ? a.v : null; };
function drawChart(now) {
  const dpr = chart.width / VW;
  cx2.setTransform(dpr, 0, 0, dpr, 0, 0);
  cx2.clearRect(0, 0, VW, VH);
  if (morph <= 0) return;
  const k = easeIO(morph);
  const R = chartRect(), series = chartSeries();
  let lo = Infinity, hi = -Infinity;
  const points = Math.min(600, Math.max(120, R.r - R.l)), hole = Math.max(gapMs(), 2.5 * winMs / points); // no line across a hole in the readings
  const pts = series.map(q => {
    const p = seriesOf(q.s, winMs, points);
    for (const a of p) { if (a.v < lo) lo = a.v; if (a.v > hi) hi = a.v; }
    return p;
  });
  if (!isFinite(lo)) { lo = 30; hi = 60; }
  const nr = { lo: Math.floor((lo - 3) / 10) * 10, hi: Math.ceil((hi + 1) / 10) * 10, step: 10 };
  if (nr.hi - nr.lo < 30) nr.hi = nr.lo + 30;
  const X = t => R.r - (now - t) / winMs * (R.r - R.l);
  const Y = v => R.b - (v - nr.lo) / (nr.hi - nr.lo) * (R.b - R.t);
  chart._map = { X, Y, R, now, series, pts, hole };

  const bg = smooth01((morph - .45) / .5);
  cx2.fillStyle = `rgba(7,10,15,${bg * .93})`;
  cx2.fillRect(0, 0, VW, VH);

  // axes
  const ax = smooth01((morph - .6) / .4);
  cx2.globalAlpha = ax;
  cx2.font = '13px Bahnschrift, "Segoe UI", sans-serif';
  cx2.lineWidth = 1;
  cx2.textBaseline = 'middle';
  cx2.textAlign = 'right';
  for (let v = nr.lo; v <= nr.hi; v += nr.step) {
    const y = Math.round(Y(v)) + .5;
    cx2.strokeStyle = '#ffffff1f'; cx2.beginPath(); cx2.moveTo(R.l, y); cx2.lineTo(R.r, y); cx2.stroke();
    cx2.fillStyle = '#c3ced9'; cx2.fillText(v + '°', R.l - 9, y);
  }
  cx2.textAlign = 'center';
  const step = timeStep(winMs, R.r - R.l);
  for (let t = Math.ceil((now - winMs) / step) * step; t <= now; t += step) {
    const x = Math.round(X(t)) + .5;
    if (x < R.l + 24 || x > R.r - 24) continue;
    cx2.strokeStyle = '#ffffff12'; cx2.beginPath(); cx2.moveTo(x, R.t); cx2.lineTo(x, R.b); cx2.stroke();
    cx2.fillStyle = '#c3ced9'; cx2.fillText(clock(t, step < 60e3), x, R.b + 15);
  }
  cx2.globalAlpha = 1;

  // curves: from the crest of the ridge to their place on the chart
  const ends = [];
  if (hiL >= 0 && !series.some(q => q.l === hiL)) hiL = -1;
  const faded = q => hiL >= 0 && q.l !== hiL;
  // the highlighted curve is drawn last, above the others
  series.map((q, n) => n).sort((a, b) => (series[a].l === hiL) - (series[b].l === hiL)).forEach(n => {
    const q = series[n], p = pts[n];
    if (!p.length) return;
    cx2.strokeStyle = q.color; cx2.lineWidth = q.l === hiL ? q.w + 1.6 : q.w; cx2.setLineDash(q.dash);
    cx2.lineJoin = 'round';
    cx2.globalAlpha = Math.min(1, morph * 3) * (faded(q) ? .16 : 1);
    cx2.beginPath();
    let lx = 0, ly = 0;
    const lk = easeIO(clamp(morph * 1.18 - .18 * (n % 6) / 6, 0, 1));
    p.forEach((a, i) => {
      const t = Math.min(a.t, now), broken = i > 0 && a.t - p[i - 1].t > hole;
      let x = X(Math.max(now - winMs, t)), y = Y(a.v);
      if (lk < 1) {
        const s = project([laneX[q.l], alt(a.v), -(now - t) / winMs * DEPTH]);
        x = mix(s[0], x, lk); y = mix(s[1], y, lk);
      }
      i && !broken ? cx2.lineTo(x, y) : cx2.moveTo(x, y);
      lx = x; ly = y;
    });
    cx2.stroke();
    cx2.setLineDash([]);
    cx2.fillStyle = q.color;
    cx2.beginPath(); cx2.arc(lx, ly, 3, 0, 7); cx2.fill();
    ends.push({ q, y: ly, v: valueNow(q.s), n });
  });
  cx2.globalAlpha = ax;
  // no room for every name: the highlighted curve, the package and its aggregates, then the hottest
  const room = Math.max(1, Math.floor((R.b - R.t) / 12) + 1);
  if (ends.length > room) {
    const rank = e => e.q.l === hiL ? 1e6 : (focus && familyOf(S.sensors[e.q.s].name) ? 0 : 1e3) + (e.v ?? 0);
    ends.sort((a, b) => rank(b) - rank(a)).length = room;
  }
  ends.sort((a, b) => a.n - b.n);
  if (ends.length) {
    const gap = Math.min(narrow ? 17 : focus && ends.length > 14 ? 18 : 20, (R.b - R.t) / Math.max(1, ends.length - 1));
    const ys = spreadLabels(ends.map(e => e.y), gap, R.t, R.b);
    cx2.textAlign = 'left';
    chart._map.ends = ends.map((e, i) => ({ l: e.q.l, y: ys[i] }));
    ends.forEach((e, i) => {
      cx2.globalAlpha = ax * (faded(e.q) ? .35 : 1);
      cx2.strokeStyle = e.q.color; cx2.lineWidth = 1;
      cx2.beginPath(); cx2.moveTo(R.r + 3, e.y); cx2.lineTo(R.r + 11, ys[i]); cx2.stroke();
      cx2.font = `bold ${Math.min(15, Math.floor(gap))}px Bahnschrift, "Segoe UI", sans-serif`;
      cx2.fillStyle = e.q.color;
      const val = degS(e.v);
      cx2.fillText(val, R.r + 14, ys[i]);
      if (!narrow) {
        cx2.font = `${Math.min(13, Math.floor(gap))}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
        cx2.fillStyle = '#e3e9ee';
        cx2.fillText(e.q.name, R.r + 62, ys[i], 180);
      }
    });
    cx2.globalAlpha = ax;
  }
  // cursor
  const ct = $('#ctip');
  const tt = chartT == null ? null : cursorTime(clamp(chartT, now - winMs, now));
  if (tt != null && morph >= 1) {
    const x = X(Math.min(tt, now));
    cx2.strokeStyle = '#ffffffaa'; cx2.lineWidth = 1;
    cx2.beginPath(); cx2.moveTo(x, R.t); cx2.lineTo(x, R.b); cx2.stroke();
    const rows = series.map((q, n) => ({ q, v: pointAt(pts[n], tt) })).sort((a, b) => (b.v ?? -1) - (a.v ?? -1));
    for (const r of rows) {
      if (r.v == null) continue;
      cx2.fillStyle = r.q.color; cx2.strokeStyle = '#000';
      cx2.globalAlpha = faded(r.q) ? .25 : 1;
      cx2.beginPath(); cx2.arc(x, Y(r.v), r.q.l === hiL ? 5 : 3.5, 0, 7); cx2.fill(); cx2.stroke();
    }
    cx2.globalAlpha = 1;
    const shown = focus && rows.length > 10 ? rows.slice(0, 10) : rows.slice();
    const extra = rows.find(r => r.q.l === hiL);
    if (extra && !shown.includes(extra)) shown.push(extra);
    ct.hidden = false;
    // the swatch is the line itself: same colour, same dashes
    const swatch = q => q.dash.length ? `repeating-linear-gradient(90deg,${q.color} 0 4px,transparent 4px 7px)` : q.color;
    ct.innerHTML = `<div class="h">${clock(tt, true)}</div>` + shown.map(r => `<div class="r${hiL < 0 ? '' : r.q.l === hiL ? ' hi' : ' dim'}"><i style="background:${swatch(r.q)}"></i><span>${esc(r.q.name)}</span><b>${degS(r.v)}</b></div>`).join('') + (shown.length < rows.length ? `<div class="r">et ${rows.length - shown.length} autres, moins chauds</div>` : '');
    const sr = chart.getBoundingClientRect();
    const w = ct.offsetWidth, h = ct.offsetHeight;
    ct.style.left = clamp(sr.left + (x + w + 20 < VW ? x + 14 : x - w - 14), 4, innerWidth - w - 4) + 'px';
    ct.style.top = clamp(sr.top + R.t + 8, 4, innerHeight - h - 4) + 'px';
  } else ct.hidden = true;
  cx2.globalAlpha = 1;
}

/* ================================================================
   Things written on the land: values under massifs, scale, times
   ================================================================ */
const rulerEl = $('#ruler'), timesEl = $('#times'), edgesEl = $('#edges');
function fill(el, list) {
  while (el.childElementCount < list.length) { const s = document.createElement('span'); s.className = 'tick'; el.append(s); }
  [...el.children].forEach((s, i) => {
    const d = list[i];
    s.hidden = !d;
    if (!d) return;
    if (s.textContent !== d.text) s.textContent = d.text;
    s.style.left = d.x.toFixed(1) + 'px'; s.style.top = d.y.toFixed(1) + 'px';
  });
}
function placeOverlays(now) {
  const flat = morph > .01;
  if (!narrow) {
    if (!focus) {
      const shown = massifs.filter(m => m.el);
      const slots = shown.map(m => project([m.cx, 0, 0])[0]);
      const flatK = easeIO(morph);
      // widths follow the massifs; in the flat view they share the width evenly
      const edges = [8];
      for (let i = 1; i < slots.length; i++) edges.push((slots[i - 1] + slots[i]) / 2 + (shown[i].weight < shown[i - 1].weight ? 1 : -1) * Math.abs(shown[i - 1].weight - shown[i].weight) * 14);
      edges.push(VW - 8);
      shown.forEach((m, i) => {
        const even = [8 + i * (VW - 16) / shown.length, 8 + (i + 1) * (VW - 16) / shown.length];
        const a = mix(edges[i], even[0], flatK), b = mix(edges[i + 1], even[1], flatK);
        const w = Math.max(90, b - a - 8);
        const c = clamp(mix(slots[i], (a + b) / 2, flatK), a + w / 2, b - w / 2);
        m.el.style.width = w + 'px';
        m.el.style.transform = `translateX(${(c - w / 2).toFixed(1)}px)`;
      });
    } else {
      // each name hangs from its own crest by a thin line: same x, from the top of the ridge down
      focus.lanes.forEach((l, i) => {
        const d = focus.laneEls[i], p = project([laneX[l], alt(nowT[l]) * focus.rise, 0]), x = p[0].toFixed(1) + 'px';
        const foot = (i % laneRows) * lanePitch + laneH + 1;
        d.style.left = x;
        d.lead.style.left = x;
        d.lead.style.bottom = foot + 'px';
        d.lead.style.height = Math.max(0, innerHeight - 26 - foot - p[1] - 2) + 'px';
      });
    }
  }
  if (flat || view === 'table') return;
  // the scale is read on the cut face, so it is placed where that plane is
  const leftX = -worldHalf - .75;
  const ticks = [];
  for (const t of [40, 60, 80, 100]) ticks.push({ text: t + '°', x: 8, y: project([leftX, alt(t), 0])[1] });
  fill(rulerEl, ticks);
  const times = [];
  const step = timeStep(winMs, narrow ? 320 : 620);
  const xr = massifs[massifs.length - 1].x1 + .1, wide = step < 60e3 ? 66 : 50;
  const front = narrow || focus ? project([xr, 0, 0])[1] : Math.min(project([xr, 0, 0])[1], VH - 26 - lastLabelH - 8);
  times.push({ text: 'Maintenant', x: VW - 82, y: front });
  let lastY = front;
  for (let t = Math.floor(now / step) * step; t >= now - winMs; t -= step) {
    const p = project([xr, 0, -(now - t) / winMs * DEPTH]);
    if (lastY - p[1] < 22 || p[1] < headH + 40) continue;
    lastY = p[1];
    times.push({ text: clock(t, step < 60e3), x: VW - wide - 6, y: p[1] });
  }
  fill(timesEl, times);
}

/* ================================================================
   Loop
   ================================================================ */
let view = 'relief';
function setView(v) {
  view = v;
  morphT = v === 'coupe' ? 1 : 0;
  if (calm) morph = morphT;
  host.classList.toggle('coupe', v === 'coupe');
  host.classList.toggle('table', v === 'table');
  tableEl.hidden = v !== 'table';
  chart.classList.toggle('on', v === 'coupe');
  chart.tabIndex = v === 'coupe' ? 0 : -1;
  if (v !== 'coupe') { chartT = null; hiL = -1; $('#ctip').hidden = true; }
  hideTip();
  press('#viewSeg', v);
  texts(); dirty = true;
}
function press(sel, v) { for (const b of root.querySelectorAll(sel + ' button')) b.setAttribute('aria-pressed', String(b.dataset.v === String(v))); }
$('#viewSeg').onclick = e => { const b = e.target.closest('button'); if (b) setView(b.dataset.v); };
$('#winSeg').onclick = e => { const b = e.target.closest('button'); if (!b) return; winT = b.dataset.v * 1000; api.setWindow(winT); if (calm) { winMs = winT; gridDirty = true; } press('#winSeg', b.dataset.v); texts(); dirty = true; };
$('#rateSeg').onclick = e => { const b = e.target.closest('button'); if (!b) return; api.setRate(+b.dataset.v); };
$('#classic').onclick = () => api.classic();
press('#winSeg', ui.win / 1000); press('#rateSeg', S.interval); press('#viewSeg', 'relief');

function layout() {
  const was = narrow;
  // the list takes over when the narrowest massif has no room for its number
  const share = Math.min(...massifs.map(m => m.weight + .5)) / (worldHalf * 2 + .5);
  narrow = innerWidth < 900 || share * (innerWidth - 142) < 100;
  host.classList.toggle('narrow', narrow);
  headH = $('header').offsetHeight;
  host.style.setProperty('--headH', headH + 'px');
  VW = $('#stage').clientWidth; VH = $('#stage').clientHeight;
  hScale = narrow ? 1.75 : VW / VH < 1.45 ? 1.12 : 1;
  const dpr = devicePixelRatio || 1, ratio = Math.min(dpr, 1.5, Math.sqrt(4.2e6 / (VW * VH))); // a 4K screen is not worth four times the work
  chart.width = Math.round(VW * Math.min(dpr, 2)); chart.height = Math.round(VH * Math.min(dpr, 2));
  canvas.width = Math.round(VW * ratio); canvas.height = Math.round(VH * ratio);
  targets(canvas.width, canvas.height);
  if (was !== narrow) for (const m of massifs) { m.el.style.width = ''; m.el.style.transform = ''; }
  dirty = true;
}
addEventListener('resize', () => { layout(); cameraMatrix(easeIO(morph), easeIO(intro)); texts(); }, { signal: gone.signal });
const headObserver = new ResizeObserver(() => { if ($('header').offsetHeight !== headH) { layout(); texts(); } });
headObserver.observe($('header'));
undo.push(() => headObserver.disconnect());

let tickDirty = true, lightAge = 9, lastNow = tNow();

function frame(dt) {
  cam.idle += dt;
  if (calm && cam.idle > 3 && !dragging && (cam.userYaw || cam.userPitch)) { cam.userYaw = cam.userPitch = 0; dirty = true; }
  if (calm && !dirty && !tickDirty) return;
  const now = tNow();
  const k = calm ? 1 : 1 - Math.exp(-dt * 4.2);
  let moving = false;
  if (!calm) time += dt;
  intro = Math.min(1, intro + dt / 1.7);
  readNow();
  mood = mood + (moodT - mood) * (calm ? 1 : 1 - Math.exp(-dt / .9));

  // window: the land stretches or folds
  if (Math.abs(winMs - winT) > 1) {
    winMs = Math.exp(mix(Math.log(winMs), Math.log(winT), k));
    if (Math.abs(winMs - winT) < winT * .004) winMs = winT;
    gridDirty = true; moving = true;
  }
  if (!calm) scroll = (scroll + Math.max(0, now - lastNow) / winMs * DEPTH) % 200; // 200: every noise scale of the shaders is back at its start there; the rock moves with the clock of the land
  lastNow = now;

  for (let l = 0; l < NL; l++) {
    const d = laneXT[l] - laneX[l];
    if (Math.abs(d) > .002) { laneX[l] += d * k; moving = true; } else laneX[l] = laneXT[l];
  }
  massifs.forEach((m, i) => {
    // opening: the massifs rise one after the other
    const rt = m.riseT * (calm ? 1 : smooth01((intro * 1.7 - .12 - i * .11) / .8));
    m.rise += (rt - m.rise) * (calm || intro < 1 ? 1 : k);
    m.flank += (m.flankT - m.flank) * k;
    // on the processor, only the package and the hottest core keep a bright line while the valley is whole
    let top = -1;
    if (m.main && !focus) for (const l of m.lanes) if (familyOf(S.sensors[lanes[l].s].name) && (top < 0 || nowT[l] > nowT[top])) top = l;
    m.lanes.forEach((l, j) => {
      laneRise[l] = lanes[l].s < 0 ? 0 : m.rise;
      laneDip[l] += (laneDipT[l] - laneDip[l]) * k;
      const a = !m.main || focus === m || j === 0 || l === top ? 1 : .14;
      crestA[l] += (a - crestA[l]) * k;
    });
  });
  focusAmt += ((focus ? 1 : 0) - focusAmt) * k;

  if (morph !== morphT) {
    const s = dt / 1.5;
    morph = morphT > morph ? Math.min(1, morph + s) : Math.max(0, morph - s);
    moving = true;
  }
  if (cam.idle > 3 && !dragging && (cam.userYaw || cam.userPitch)) {
    const e = Math.exp(-dt * 1.1);
    cam.userYaw *= e; cam.userPitch *= e;
    if (Math.abs(cam.userYaw) + Math.abs(cam.userPitch) < .002) cam.userYaw = cam.userPitch = 0;
  }
  if (!calm && !dragging) cam.yaw = -.045 + Math.sin(time * .11) * .016;

  const slot = Math.floor(now / (winMs / (NT - 6)));
  let relight = false;
  if (gridDirty || slot !== lastSlot) {
    resample(now); lastSlot = slot; gridDirty = false; relight = true;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, NT, NL, gl.RED, gl.FLOAT, grid);
  }
  lightAge += dt;
  if (moving || intro < 1 || (relight && (calm || lightAge > .25))) { buildLight(now); lightAge = 0; }

  const covered = view === 'table' || morph >= 1;
  if (!covered || dirty) {
    cameraMatrix(easeIO(morph), easeIO(intro));
    if (!calm && morph < .5) particles(dt, now);
    draw(now);
  }
  if (tickDirty) { texts(); tickDirty = false; }
  placeOverlays(now);
  if (morph > 0 || chart._drawn) { drawChart(now); chart._drawn = morph > 0; }
  if (hover) updateTip(now);
  dirty = moving || morph !== morphT;
}

/* ================================================================
   Pointing
   ================================================================ */
const tipEl = $('#tip');
let hover = null, dragging = null;
function hideTip() { hover = null; tipEl.hidden = true; canvas.classList.remove('pick'); }
/* Height of the land at (x, z), without the rock roughness, and which ridge it belongs to. */
function landAt(x, z, now) {
  for (const m of massifs) {
    if (!m.g || m.rise < .5) continue;
    const L = m.lanes, a = laneX[L[0]], b = laneX[L[L.length - 1]];
    if (x < a - m.flank || x > b + m.flank) continue;
    if (x < a) return { m, l: L[0], h: alt(tempAt(L[0], z, now)) * Math.pow(1 - (a - x) / m.flank, 1.55) };
    if (x >= b) return { m, l: L[L.length - 1], h: alt(tempAt(L[L.length - 1], z, now)) * Math.pow(1 - (x - b) / m.flank, 1.55) };
    let i = 0;
    while (i < L.length - 2 && x > laneX[L[i + 1]]) i++;
    const f = (x - laneX[L[i]]) / (laneX[L[i + 1]] - laneX[L[i]]), s = f * f * (3 - 2 * f);
    const t = mix(tempAt(L[i], z, now), tempAt(L[i + 1], z, now), s);
    return { m, l: f < .5 ? L[i] : L[i + 1], h: alt(t) * (1 - laneDip[L[i]] * Math.pow(Math.max(0, Math.sin(Math.PI * f)), .62)) };
  }
  return null;
}
function pick(px, py, now) {
  const inv = inverse(M);
  const un = z => {
    const x = px / VW * 2 - 1, y = 1 - py / VH * 2;
    const w = inv[3] * x + inv[7] * y + inv[11] * z + inv[15];
    return [0, 1, 2].map(i => (inv[i] * x + inv[4 + i] * y + inv[8 + i] * z + inv[12 + i]) / w);
  };
  const o = un(-1), d = norm(un(1).map((v, i) => v - o[i]));
  for (let s = 0; s < 70; s += .045) {
    const x = o[0] + d[0] * s, y = o[1] + d[1] * s, z = o[2] + d[2] * s;
    if (z > .03 || z < -DEPTH) continue;
    const hit = landAt(x, z, now);
    if (hit && y <= hit.h && hit.h > .08) return { l: hit.l, z: Math.min(0, z), m: hit.m };
    if (y < 0) break;
  }
  return null;
}
function updateTip(now) {
  if (view !== 'relief' || morph > 0 || dragging) return hideTip();
  const h = pick(hover.x, hover.y, now);
  if (!h) { tipEl.hidden = true; canvas.classList.remove('pick'); return; }
  canvas.classList.add('pick');
  const t = now + h.z / DEPTH * winMs;
  const a = S.v[lanes[h.l].s], idx = readingAt(S.t, a, t, gridStep, gapMs());
  if (idx < 0) { tipEl.hidden = true; return; }
  const v = a[idx];
  const p = project([laneX[h.l], alt(tempAt(h.l, h.z, now)), h.z]); // the stem stands on the relief, the text gives the measure
  const sr = canvas.getBoundingClientRect();
  tipEl.hidden = false;
  tipEl.style.transform = `translate(${(sr.left + p[0]).toFixed(1)}px, ${(sr.top + p[1]).toFixed(1)}px)`;
  tipEl.querySelector('.stem').style.top = '-54px';
  tipEl.querySelector('.stem').style.bottom = 'auto';
  const box = tipEl.querySelector('.box');
  box.style.bottom = '54px';
  const g = h.m.g;
  box.innerHTML = `<div>${esc(gName(g))}, ${esc(sName(lanes[h.l].s))}</div><strong>${deg1(v)}</strong><div>à ${clock(S.t[idx], true)}</div>`;
  tipEl.classList.toggle('flip', p[0] > VW - 260);
}

canvas.addEventListener('pointerdown', e => {
  dragging = { x: e.clientX, y: e.clientY, yaw: cam.userYaw, pitch: cam.userPitch, moved: false };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', e => {
  const r = canvas.getBoundingClientRect();
  if (dragging) {
    const dx = e.clientX - dragging.x, dy = e.clientY - dragging.y;
    if (Math.hypot(dx, dy) > 5) { dragging.moved = true; canvas.classList.add('drag'); hideTip(); }
    if (dragging.moved) {
      cam.userYaw = clamp(dragging.yaw - dx * .0032, -.3, .3);
      cam.userPitch = clamp(dragging.pitch + dy * .0024, -.2, .36);
      cam.idle = 0; dirty = true;
    }
    return;
  }
  hover = { x: e.clientX - r.left, y: e.clientY - r.top };
  dirty = true;
});
canvas.addEventListener('pointerup', e => {
  const d = dragging;
  dragging = null; canvas.classList.remove('drag');
  if (!d || d.moved) return;
  const r = canvas.getBoundingClientRect();
  const h = pick(e.clientX - r.left, e.clientY - r.top, tNow());
  if (h && !focus) { hideTip(); open(h.m); }
});
/* A swipe taken over by the system, a lost capture: the button is no longer ours. */
for (const type of ['pointercancel', 'lostpointercapture']) canvas.addEventListener(type, () => { dragging = null; canvas.classList.remove('drag'); });
canvas.addEventListener('pointerleave', () => { if (!dragging) { hideTip(); dirty = true; } });
canvas.addEventListener('keydown', e => {
  const k = { ArrowLeft: [.08, 0], ArrowRight: [-.08, 0], ArrowUp: [0, .06], ArrowDown: [0, -.06] }[e.key];
  if (!k) return;
  e.preventDefault();
  cam.userYaw = clamp(cam.userYaw + k[0], -.3, .3);
  cam.userPitch = clamp(cam.userPitch + k[1], -.2, .36);
  cam.idle = 0; dirty = true;
});
chart.addEventListener('pointermove', e => {
  const m = chart._map;
  if (!m) return;
  const box = chart.getBoundingClientRect(), x = e.clientX - box.left, y = e.clientY - box.top;
  chartT = x < m.R.l - 6 || x > m.R.r + 6 ? null : m.now - (m.R.r - x) / (m.R.r - m.R.l) * winMs;
  // highlight: the name pointed at on the right, or the curve under the pointer
  hiL = -1;
  if (x > m.R.r + 6) {
    let best = 11;
    for (const end of m.ends || []) if (Math.abs(end.y - y) < best) { best = Math.abs(end.y - y); hiL = end.l; }
  } else if (chartT != null) {
    const tt = cursorTime(chartT);
    let best = 6;
    if (tt != null) m.series.forEach((q, n) => { const v = pointAt(m.pts[n], tt); if (v != null && Math.abs(m.Y(v) - y) < best) { best = Math.abs(m.Y(v) - y); hiL = q.l; } });
  }
  dirty = true; drawChart(tNow());
});
chart.addEventListener('pointerleave', () => { chartT = null; hiL = -1; drawChart(tNow()); });
chart.addEventListener('keydown', e => {
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && chart._map) {
    // up and down walk through the curves, in the order of the names
    e.preventDefault();
    const list = chart._map.series, at = list.findIndex(q => q.l === hiL), by = e.key === 'ArrowDown' ? 1 : -1;
    hiL = list[((at < 0 ? (by > 0 ? -1 : 0) : at) + by + list.length) % list.length].l;
    $('#say').textContent = list.find(q => q.l === hiL).name;
    drawChart(tNow());
    return;
  }
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault();
  const now = tNow(), step = e.shiftKey ? winMs / 10 : Math.max(S.interval, winMs / 200);
  chartT = clamp((chartT ?? now) + (e.key === 'ArrowLeft' ? -step : step), now - winMs, now);
  drawChart(now);
});
addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === 'c' || e.key === 'C') setView(view === 'coupe' ? 'relief' : 'coupe');
  if (e.key === 'Escape') { if (view !== 'relief') setView('relief'); else close(); }
}, { signal: gone.signal });

/* ================================================================
   Start
   ================================================================ */
layout();
readNow();
mood = moodT;
resample(tNow());
gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTex);
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, NT, NL, gl.RED, gl.FLOAT, grid);
for (const m of massifs) m.rise = 1;
if (!calm) prewarm(tNow());
for (const m of massifs) m.rise = calm ? 1 : 0;
if (resume) {
  intro = 1;
  for (const m of massifs) m.rise = 1;
  const m = massifs.find(q => q.g && q.g.id === resume.group);
  if (m) { open(m, false); laneX.set(laneXT); laneDip.set(laneDipT); focusAmt = 1; for (const q of massifs) { q.rise = q.riseT; q.flank = q.flankT; } }
  if (resume.view !== 'relief') { setView(resume.view); morph = morphT; }
}
buildLight(tNow());
texts();

/* 30 frames a second in front, half of that behind another window, none when hidden.
   A thermometer must not warm the PC it watches. */
let raf = 0, lastFrame = performance.now(), lastRatio = devicePixelRatio;
function loop(t) {
  raf = requestAnimationFrame(loop);
  const due = t - lastFrame;
  if (due < 1000 / (document.hasFocus() ? 30 : 15) - 2) return;
  lastFrame = t;
  // another screen, another scaling: no resize event comes
  if (devicePixelRatio !== lastRatio) { lastRatio = devicePixelRatio; layout(); texts(); }
  const dt = Math.min(.1, due / 1000);
  ease(dt);
  frame(dt);
}
raf = requestAnimationFrame(loop);
undo.push(() => cancelAnimationFrame(raf));

canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); api.lost(); }, { signal: gone.signal });

return {
  /** A new reading arrived in S. */
  tick() { gridDirty = true; tickDirty = true; dirty = true; },
  /** The server changed the measuring rate. */
  rate() { press('#rateSeg', S.interval); },
  live,
  /** A fresh snapshot came: a request for admin rights that led nowhere can be made again. */
  refresh() { const b = root.querySelector('#denied button'); if (b) { b.disabled = false; b.textContent = hidden.action; } },
  state: () => ({ view, group: focus?.g.id ?? null }),
};
}
