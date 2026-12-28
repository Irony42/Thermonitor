import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLand, resampleLane, readingAt, familyOf, hottestOf, culprit, weather, NT, T0, MAX_LANES } from '../../src/Thermonitor/wwwroot/js/coulee-model.js';
import { buildGroups } from '../../src/Thermonitor/wwwroot/js/domain.js';

const NB = String.fromCharCode(160);
const cpu = name => ({ id: '/cpu/' + name, name, hw: '/cpu', hwName: 'CPU', hwType: 'Cpu', sub: null, index: 0 });
const gpu = name => ({ id: '/gpu/' + name, name, hw: '/gpu', hwName: 'GPU', hwType: 'GpuNvidia', sub: null, index: 0 });
const sensors = [cpu('CPU Package'), cpu('Core Max'), ...Array.from({ length: 8 }, (_, i) => cpu(`P-Core #${i + 1}`)), ...Array.from({ length: 8 }, (_, i) => cpu(`E-Core #${i + 9}`)),
  gpu('GPU Core'), gpu('GPU Hot Spot')];
const groups = buildGroups(sensors, sensors.map(() => true));

test('every sensor gets one ridge, inside its own massif', () => {
  const { massifs, lanes } = buildLand(groups, sensors, false);
  assert.equal(massifs.length, 2);
  assert.deepEqual(lanes.map(l => l.s).sort((a, b) => a - b), sensors.map((_, i) => i));
  for (const m of massifs) {
    assert.equal(m.u.length, m.sensors.length);
    assert.equal(m.dips.length, m.sensors.length);
    assert.ok(m.u.every((u, i) => u >= 0 && u <= 1 && (i === 0 || u > m.u[i - 1])), 'ridges in order');
  }
  assert.ok(massifs[0].x1 < massifs[1].x0, 'a valley between two massifs');
  assert.ok(Math.abs(massifs[0].x0 + massifs[1].x1) < 1e-9, 'centred');
  assert.ok(massifs[0].main, 'a processor with its cores is the main massif');
});

test('hidden components are a stretch without sensors', () => {
  const { massifs, lanes } = buildLand(groups, sensors, true);
  assert.equal(massifs[0].g, null);
  assert.ok(massifs[0].lanes.every(l => lanes[l].s === -1));
});

test('more sensors than the shaders can hold: the longest massif is cut and says so', () => {
  const many = Array.from({ length: 140 }, (_, i) => cpu(`P-Core #${i + 1}`)).concat(gpu('GPU Core'));
  const { massifs, lanes } = buildLand(buildGroups(many, many.map(() => true)), many, false);
  assert.equal(lanes.length, MAX_LANES);
  assert.equal(massifs[0].left, 141 - MAX_LANES);
  assert.equal(massifs[1].lanes.length, 1);
});

test('families of cores', () => {
  assert.equal(familyOf('P-Core #3'), 'P');
  assert.equal(familyOf('E-Core #12'), 'E');
  assert.equal(familyOf('CPU Package'), '');
});

const lane = (times, a, first, step, gap = 5000) => { const out = new Float32Array(NT); resampleLane(out, 0, times, a, first, step, gap); return out; };

test('relief: a peak keeps its height whatever the window', () => {
  const times = Array.from({ length: 3200 }, (_, i) => i * 1000), a = times.map((_, i) => i === 1503 ? 97 : 40);
  const out = lane(times, a, 0, 10000);
  assert.equal(Math.max(...out), 97);
});

test('relief: nothing before the first reading, nothing in a long hole', () => {
  const times = [100000, 101000, 102000, 200000, 201000], a = [60, 60, 60, 60, 60];
  const out = lane(times, a, 0, 1000);
  assert.equal(out[50], T0);
  assert.equal(out[101], 60);
  assert.equal(out[150], T0, 'PC asleep: no invented land');
  assert.equal(out[201], 60);
});

test('relief: a missing reading between two others is bridged', () => {
  const out = lane([0, 1000, 2000, 3000], [50, null, 54, 54], 0, 1000);
  assert.equal(out[1], 52);
});

test('relief: a sensor that went silent leaves the land', () => {
  const times = Array.from({ length: 100 }, (_, i) => i * 1000), a = times.map((_, i) => i < 40 ? 60 : null);
  const out = lane(times, a, 0, 1000);
  assert.equal(out[41], 60, 'the last reading holds for a moment');
  assert.equal(out[80], T0);
});

test('pointing at a peak gives the reading that made it, wherever on its slope', () => {
  const step = 11500, times = Array.from({ length: 3600 }, (_, i) => i * 1000), a = times.map((_, i) => i === 1800 ? 95 : 40);
  const out = lane(times, a, 0, step);
  for (let k = 0; k < NT - 10; k++) {
    const v = a[readingAt(times, a, k * step, step, 5000)];
    if (out[k] > 55) assert.equal(v, 95, `step ${k}, relief ${out[k]}`);
    if (Math.abs(k * step - 1800e3) > 20 * step) assert.equal(v, 40);
  }
  assert.equal(readingAt([0, 1000, 900000], [50, 51, 52], 450000, 1000, 5000), -1, 'nothing measured there');
  assert.equal(readingAt([0, 1000, 2000], [50, 58, 50], 1950, 190, 5000), 2, 'short window: the nearest reading');
});

test('the number, the place and the words of the sky agree', () => {
  const v = sensors.map(() => 40), now = i => v[i];
  assert.equal(weather(groups, now, false), 'Petit matin sur le champ de lave. Tout dort.');
  assert.match(weather(groups, now, true), /brouillard/);
  v[5] = 101;
  assert.equal(weather(groups, now, true), `Éruption en cours${NB}: 101° au processeur.`);
  assert.equal(weather(groups, () => null, false), 'Aucune mesure pour l’instant.');
});

test('the culprit is named only when the big number does not explain the status', () => {
  const v = sensors.map(() => 40), g = groups[0], now = i => v[i];
  assert.equal(culprit(g, 40, hottestOf(g, now), sensors), '');
  v[5] = 101;
  const why = culprit(g, 40, hottestOf(g, now), sensors);
  assert.match(why, / à 101°$/);
  assert.equal(culprit(g, 101, hottestOf(g, now), sensors), '');
  assert.equal(hottestOf(g, () => null), null);
});
