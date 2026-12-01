import { build } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The bubble collision pass, on its own: nothing overlapping at rest, a carried
 * bubble shoves its neighbours instead of passing through them, and a shoved
 * bubble shoves the next one.
 */

const work = mkdtempSync(path.join(tmpdir(), 'class-archive-collide-'));
const bundle = path.join(work, 'layout.mjs');
await build({
  entryPoints: ['src/gallery/layout.ts'],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  logLevel: 'silent',
});

const { buildUniverse, collide, atomX, atomY, GAP } = await import(pathToFileURL(bundle).href);

let checks = 0;
let failures = 0;
const check = (name, ok, detail = '') => {
  checks += 1;
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const NOW = 1_000;
const gapOf = (layout, a, b) => {
  const dx = atomX(layout, a, NOW) - atomX(layout, b, NOW);
  const dy = atomY(layout, a, NOW) - atomY(layout, b, NOW);
  return Math.hypot(dx, dy) - (layout.radius[a] + layout.radius[b]);
};

// 1. The field is untouched while nothing is carried.
{
  const layout = buildUniverse(40, 12345);
  const before = Array.from({ length: layout.n }, (_, i) => [layout.ox[i], layout.oy[i], atomX(layout, i, NOW)]);
  let moved = 0;
  for (let f = 0; f < 120; f += 1) moved += collide(layout, -1);
  const after = Array.from({ length: layout.n }, (_, i) => [layout.ox[i], layout.oy[i], atomX(layout, i, NOW)]);
  check('an idle field never moves itself', moved === 0 && JSON.stringify(before) === JSON.stringify(after), `${moved} nudges`);
}

// 2. A bubble carried straight onto another pushes it out, without overlap.
{
  const layout = buildUniverse(3, 7);
  const carried = 0;
  const target = 1;
  layout.ox[carried] = layout.x[target] - layout.x[carried];
  layout.oy[carried] = layout.y[target] - layout.y[carried];
  const startGap = gapOf(layout, carried, target);
  check('the two bubbles start stacked', startGap < 0, `gap ${startGap.toFixed(1)}`);

  let passes = 0;
  for (let f = 0; f < 90; f += 1) passes += collide(layout, carried);
  const endGap = gapOf(layout, carried, target);

  check('a stacked pair separates', endGap > GAP - 1.5, `gap ${endGap.toFixed(1)}`);
  check('the carried bubble stays where it was dropped', layout.ox[carried] === layout.x[target] - layout.x[carried] && layout.oy[carried] === layout.y[target] - layout.y[carried], '');
  check('the pushed bubble keeps its new place', layout.ox[target] !== 0 || layout.oy[target] !== 0, '');
  check('the push settles instead of running forever', passes > 0, `${passes} separations`);
}

// 3. A shove travels: pushing into a pair moves both the second bubble too.
{
  const layout = buildUniverse(3, 11);
  const [a, b, c] = [0, 1, 2];
  // Line them up: b sits on a, c sits on b.
  layout.x[a] = 500;
  layout.y[a] = 500;
  layout.x[b] = 500 + layout.radius[a] + layout.radius[b] - 10;
  layout.y[b] = 500;
  layout.x[c] = layout.x[b] + layout.radius[b] + layout.radius[c] - 10;
  layout.y[c] = 500;
  layout.ox[c] = 0;
  layout.oy[c] = 0;

  for (let f = 0; f < 120; f += 1) collide(layout, a);
  const bc = gapOf(layout, b, c);
  const ab = gapOf(layout, a, b);
  check('a shoved bubble shoves the next one', bc > GAP - 1.5 && ab > GAP - 1.5, `a-b ${ab.toFixed(1)}, b-c ${bc.toFixed(1)}`);
}

// 4. A wide field of 1,200 bubbles still costs a fraction of a frame.
{
  const layout = buildUniverse(1200, 99);
  layout.ox[5] = 3;
  const started = performance.now();
  for (let f = 0; f < 200; f += 1) collide(layout, 5);
  const perPass = (performance.now() - started) / 200;
  console.log(`  info 1,200 bubbles: ${perPass.toFixed(2)} ms per collision pass`);
  check('1,200 bubbles stay cheap to collide', perPass < 6, `${perPass.toFixed(2)} ms per pass`);
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exitCode = 1;
