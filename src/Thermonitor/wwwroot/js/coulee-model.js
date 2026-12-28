// What the land shows, without drawing it: which ridges stand where, how high, and the sentence in
// the sky. No DOM, no WebGL: tested under Node.

import { statusOf, coreLabel, shortName, lowerBound, degR } from './domain.js';

export const DEPTH = 14;            // world units covered by the time window
export const T0 = 20, HMAX = 3.6;   // altitude: T0 °C is the ground, 100 °C is HMAX
export const NT = 320;              // time steps of the relief
export const MAX_LANES = 96;        // size of the shader arrays
export const HIDDEN_T = 25.5;       // flat rubble under the fog, below any real reading
const GAP = .5;                     // between two massifs
const MAX_STEP = 7;                 // degrees between two time steps, on the relief only
const NB = String.fromCharCode(160);   // no-break space

const mix = (a, b, t) => a + (b - a) * t;

/** 'P', 'E' or 'C' for a core sensor, '' for the others. */
export const familyOf = name => /core #/i.test(name) ? coreLabel(name)[0] : '';

/* Where each ridge stands inside its massif (0..1) and how deep the valley after it is.
   A processor with many cores gets a hierarchy: a broad main summit (package and its
   aggregates), a deep valley, then one cluster per core family, unevenly spaced. */
function shape(main, families) {
  const n = families.length, gap = [], dips = [];
  for (let i = 1; i < n; i++) {
    let w = 1, d = n > 8 ? .2 : .34;
    if (main) {
      const a = families[i - 1], b = families[i];
      if (!b && i === 1) { w = 1.5; d = .05; }
      else if (!b) { w = 1.4; d = .14; }
      else if (!a) { w = 3.2; d = .62; }
      else if (a !== b) { w = 2.6; d = .55; }
      else { w = (b === 'E' ? .8 : 1.1) * (1 + .36 * Math.sin(i * 2.3)); d = (b === 'E' ? .06 : .09) + .05 * Math.sin(i * 1.9); }
    }
    gap.push(w); dips.push(d);
  }
  const total = gap.reduce((a, b) => a + b, 0) || 1;
  let c = 0;
  return { u: n > 1 ? [0, ...gap.map(w => (c += w) / total)] : [.5], dips: [...dips, 0] };
}

/**
 * One massif per component, one ridge (lane) per sensor. `hidden` adds a stretch of fog for the
 * components Windows does not let us read: no group, no sensor (-1).
 * More than MAX_LANES sensors: the longest massifs lose their last ridges (`left` counts them).
 */
export function buildLand(groups, sensors, hidden) {
  const massifs = [], lanes = [];
  if (hidden) massifs.push({ g: null, main: false, weight: 4.6, sensors: [-1, -1, -1, -1, -1, -1], left: 0 });
  for (const g of groups) {
    const list = [...g.lines, ...g.cores], main = g.kind === 'cpu' && list.length > 8;
    massifs.push({ g, main, weight: main ? 6 : g.kind === 'cpu' ? 4.2 : g.kind === 'gpu' ? 2.5 : 2.3, sensors: list, left: 0 });
  }
  let total = massifs.reduce((n, m) => n + m.sensors.length, 0);
  for (; total > MAX_LANES; total--) {
    const m = massifs.reduce((a, b) => b.sensors.length > a.sensors.length ? b : a);
    m.sensors.pop(); m.left++;
  }
  let x = 0;
  for (const m of massifs) {
    m.x0 = x; m.x1 = x + m.weight; x = m.x1 + GAP;
    m.lanes = m.sensors.map(s => { lanes.push({ s, m }); return lanes.length - 1; });
    Object.assign(m, shape(m.main, m.sensors.map(s => s < 0 ? '' : familyOf(sensors[s].name))));
  }
  const half = (x - GAP) / 2;
  for (const m of massifs) { m.x0 -= half; m.x1 -= half; m.cx = (m.x0 + m.x1) / 2; }
  return { massifs, lanes };
}

/**
 * Puts one sensor on the relief's time grid: out[at + k] is the hottest reading of the step ending at
 * first + k * step. Before the first reading, and in a hole longer than gapMs (PC asleep, server
 * stopped), there is no land: nothing was measured.
 */
export function resampleLane(out, at, times, a, first, step, gapMs, start = 0) {
  const n = times.length;
  let j = start, p = -1, q = start;   // p: last reading at or before the step, q: first one after it
  for (let k = 0; k < NT; k++) {
    const t = first + k * step;
    let v = null;
    for (; j < n && times[j] <= t; j++) {
      if (a[j] == null) continue;
      p = j;
      if (times[j] > t - step && (v == null || a[j] > v)) v = a[j];
    }
    if (v == null && p >= 0) {
      if (q < j) q = j;
      while (q < n && a[q] == null) q++;
      if (q < n) { if (times[q] - times[p] <= gapMs) v = mix(a[p], a[q], (t - times[p]) / (times[q] - times[p])); }
      else if (t - times[p] <= gapMs) v = a[p];   // the step being measured
    }
    out[at + k] = v ?? T0;
  }
  // a sudden jump becomes a slope over a few steps, peaks keep their height
  for (let k = 1; k < NT; k++) out[at + k] = Math.max(out[at + k], out[at + k - 1] - MAX_STEP);
  for (let k = NT - 2; k >= 0; k--) out[at + k] = Math.max(out[at + k], out[at + k + 1] - MAX_STEP);
}

/**
 * The reading that made the relief what it is at time t: the hottest of the time step, or the peak whose
 * slope passes there. Index in `times`, or -1 where nothing was measured.
 */
export function readingAt(times, a, t, step, gapMs) {
  const reach = Math.max(gapMs, step * (2 + 90 / MAX_STEP));
  let best = -1, score = -Infinity;
  for (let k = lowerBound(times, t - reach); k < times.length && times[k] <= t + reach; k++) {
    if (a[k] == null) continue;
    const s = a[k] - MAX_STEP * Math.max(0, Math.abs(times[k] - t) / step - 1);
    if (s > score) { score = s; best = k; }
  }
  return best;
}

/** Hottest reading of a group now: { i, v, status }, or null when it is silent. `now(i)` gives a sensor's value. */
export function hottestOf(g, now) {
  let i = -1, v = null;
  for (const s of g.all) { const x = now(s); if (x != null && (v == null || x > v)) { i = s; v = x; } }
  return v == null ? null : { i, v, status: statusOf(v, g.kind) };
}

/** When the status comes from another sensor than the big number: which one, how hot ("Hot Spot à 97°"). */
export function culprit(g, shown, top, sensors) {
  if (!top || !(top.status > 0) || statusOf(shown, g.kind) === top.status) return '';
  return `${shortName(sensors[top.i].name)} à ${degR(top.v)}`;
}

const WHERE = { cpu: 'au processeur', gpu: 'sur la carte graphique', board: 'sur la carte mère', mem: 'sur la mémoire', disk: 'sur un disque', other: 'dans le PC' };
/** The line in the sky. The component is chosen by status first, then by temperature, so the number, the place and the words agree. */
export function weather(groups, now, hidden) {
  let hot = null, where = '';
  for (const g of groups) {
    const h = hottestOf(g, now);
    if (h && (!hot || h.status > hot.status || (h.status === hot.status && h.v > hot.v))) { hot = h; where = WHERE[g.kind]; }
  }
  if (!hot) return 'Aucune mesure pour l’instant.';
  if (hot.status >= 3) return `Éruption en cours${NB}: ${degR(hot.v)} ${where}.`;
  if (hot.status === 2) return `La roche rougit${NB}: ${degR(hot.v)} ${where}.`;
  if (hot.status === 1) return `Ça se réchauffe${NB}: ${degR(hot.v)} ${where}.`;
  if (hidden) return 'Matin de brouillard. On ne voit qu’une partie de la vallée.';
  return hot.v > 55 ? 'La croûte tiédit. Rien à signaler.' : 'Petit matin sur le champ de lave. Tout dort.';
}
