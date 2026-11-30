/**
 * The universe layout.
 *
 * Photographs are scattered on a golden-angle spiral, each with its own radius
 * and depth, so the wall reads as an organic field of small atoms rather than a
 * grid. Positions are deterministic for a given seed and count, and every atom
 * drifts very slowly so the field is alive without ever being distracting.
 */

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const TAU = Math.PI * 2;

/** Distance between atom centres on the spiral, in world units. */
export const SPACING = 112;
/** Base atom radius; each atom scales this between 0.62x and 1.5x. */
export const ATOM = 46;
export const PADDING = 220;

export interface UniverseLayout {
  n: number;
  width: number;
  height: number;
  x: Float32Array;
  y: Float32Array;
  /** Where a visitor has carried the photograph, in world units. */
  ox: Float32Array;
  oy: Float32Array;
  radius: Float32Array;
  phase: Float32Array;
  amplitude: Float32Array;
  depth: Float32Array;
  seed: number;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildUniverse(n: number, seed: number): UniverseLayout {
  const count = Math.max(0, Math.floor(n));
  const random = mulberry32((seed ^ 0x9e3779b9) >>> 0);

  const x = new Float32Array(count);
  const y = new Float32Array(count);
  const ox = new Float32Array(count);
  const oy = new Float32Array(count);
  const radius = new Float32Array(count);
  const phase = new Float32Array(count);
  const amplitude = new Float32Array(count);
  const depth = new Float32Array(count);

  const spread =
    Math.sqrt(Math.max(1, count) * (SPACING * SPACING) / Math.PI) + SPACING * 1.8;
  const centre = PADDING + spread;

  for (let i = 0; i < count; i += 1) {
    const t = count === 1 ? 0.3 : (i + 0.5) / count;
    // sqrt keeps the density even all the way out to the edge of the field.
    const distance = spread * Math.sqrt(t) * (0.86 + random() * 0.3);
    const angle = i * GOLDEN_ANGLE + random() * 1.1;
    const warp = 1 + Math.sin(i * 0.021) * 0.06;

    x[i] = centre + Math.cos(angle) * distance * warp;
    y[i] = centre + Math.sin(angle) * distance * 0.93 * warp;
    radius[i] = ATOM * (0.62 + random() * 0.88);
    phase[i] = random() * TAU;
    amplitude[i] = 2 + random() * 7;
    depth[i] = random();
  }

  return {
    n: count,
    width: centre * 2,
    height: centre * 2,
    x,
    y,
    ox,
    oy,
    radius,
    phase,
    amplitude,
    depth,
    seed,
  };
}

export function atomX(layout: UniverseLayout, i: number, now: number): number {
  return (
    layout.x[i] +
    layout.ox[i] +
    Math.sin(now * 0.00022 + layout.phase[i]) * layout.amplitude[i]
  );
}

export function atomY(layout: UniverseLayout, i: number, now: number): number {
  return (
    layout.y[i] +
    layout.oy[i] +
    Math.cos(now * 0.00017 + layout.phase[i] * 1.7) * layout.amplitude[i] * 0.8
  );
}

/** The atom under a world point, preferring the one nearest the point. */
export function atomAt(layout: UniverseLayout, x: number, y: number, now: number): number {
  let best = -1;
  let bestDistance = Infinity;

  for (let i = 0; i < layout.n; i += 1) {
    const dx = x - atomX(layout, i, now);
    const dy = y - atomY(layout, i, now);
    if (Math.abs(dx) > layout.radius[i] * 1.25 || Math.abs(dy) > layout.radius[i] * 1.25) continue;
    const distance = dx * dx + dy * dy;
    const reach = layout.radius[i] * 1.12;
    if (distance <= reach * reach && distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}
