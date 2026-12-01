/**
 * The universe layout.
 *
 * Photographs are scattered on a golden-angle spiral, each with its own radius
 * and depth, so the wall reads as an organic field of small atoms rather than a
 * grid. Positions are deterministic for a given seed and count, and every atom
 * drifts very slowly so the field is alive without ever being distracting.
 */

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/** Distance between atom centres on the spiral, in world units. */
export const SPACING = 112;
/** Base atom radius; each atom scales this between 0.62x and 1.5x. */
export const ATOM = 46;
export const PADDING = 220;

/** Air kept between two bubbles, so touching reads as touching, not merging. */
export const GAP = 8;
/** Broadphase cell; wider than the largest possible contact. */
const CELL = 160;
/** The most one bubble may be nudged in a single frame, in world units. */
const MAX_NUDGE = 9;
/** How many frames a crowded pair may keep settling before it is left alone. */
const SETTLE_FRAMES = 120;
const TAU = Math.PI * 2;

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
  /** The largest atom radius, which bounds a collision. */
  maxRadius: number;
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
  let maxRadius = 0;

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
    if (radius[i] > maxRadius) maxRadius = radius[i];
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
    maxRadius: maxRadius || ATOM,
  };
}

interface CollisionGrid {
  cols: number;
  rows: number;
  /** Prefix sums into `items`, so one cell's occupants are a slice. */
  start: Int32Array;
  items: Int32Array;
  cursor: Int32Array;
}

interface CollisionState {
  grid: CollisionGrid | null;
  active: Uint8Array;
  queue: Int32Array;
  /** Bubbles touched during the previous pass, revisited until they settle. */
  recent: Int32Array;
  recentCount: number;
  /** True while a pair still needs another frame to finish separating. */
  pending: boolean;
  frames: number;
}

/** A pushed bubble stops at the edge of the field instead of leaving it. */
function keepInWorld(layout: UniverseLayout, i: number): void {
  const r = layout.radius[i];
  const lowX = r - layout.x[i];
  const highX = layout.width - r - layout.x[i];
  const lowY = r - layout.y[i];
  const highY = layout.height - r - layout.y[i];
  if (layout.ox[i] < lowX) layout.ox[i] = lowX;
  else if (layout.ox[i] > highX) layout.ox[i] = highX;
  if (layout.oy[i] < lowY) layout.oy[i] = lowY;
  else if (layout.oy[i] > highY) layout.oy[i] = highY;
}

const collisionStates = new WeakMap<UniverseLayout, CollisionState>();

function collisionState(layout: UniverseLayout): CollisionState {
  let state = collisionStates.get(layout);
  if (!state) {
    state = {
      grid: null,
      active: new Uint8Array(layout.n),
      queue: new Int32Array(layout.n),
      recent: new Int32Array(Math.min(256, layout.n)),
      recentCount: 0,
      pending: false,
      frames: 0,
    };
    collisionStates.set(layout, state);
  }
  return state;
}

function gridFor(layout: UniverseLayout, state: CollisionState): CollisionGrid {
  const cols = Math.max(1, Math.ceil(layout.width / CELL) + 2);
  const rows = Math.max(1, Math.ceil(layout.height / CELL) + 2);
  const cells = cols * rows;
  if (
    !state.grid ||
    state.grid.cols !== cols ||
    state.grid.rows !== rows ||
    state.grid.items.length !== layout.n
  ) {
    state.grid = {
      cols,
      rows,
      start: new Int32Array(cells + 1),
      items: new Int32Array(layout.n),
      cursor: new Int32Array(cells),
    };
  }
  return state.grid;
}

/**
 * A soft collision pass.
 *
 * Every bubble is a solid disc: two of them may touch but never share the same
 * space. A bubble that is being carried is immovable and shoves everything it
 * is pushed into; a bubble that has been shoved becomes a shover too, so a pile
 * can be pushed apart in one gesture. Pushes are written into the same offsets
 * a drag writes, so a bubble that was pushed keeps the place it was pushed to.
 *
 * Nothing moves at rest — the pass returns immediately unless something was
 * carried — so the layout and its slow drift are untouched until a visitor
 * pushes a bubble into another.
 *
 * Returns the number of pairs that still had to be separated.
 */
export function collide(layout: UniverseLayout, carried = -1): number {
  if (layout.n < 2) return 0;

  const state = collisionState(layout);
  if (carried < 0 && !state.pending) return 0;

  const grid = gridFor(layout, state);
  const { cols, rows, start, items, cursor } = grid;
  const cells = cols * rows;
  const cellOf = (value: number, span: number) =>
    Math.min(span - 1, Math.max(0, Math.floor(value / CELL) + 1));

  // Counting sort of every bubble into its cell, in the settled positions the
  // offsets describe (drift is handled by the margin below, so a contact does
  // not flicker as the field breathes).
  start.fill(0);
  for (let i = 0; i < layout.n; i += 1) {
    const index = cellOf(layout.y[i] + layout.oy[i], rows) * cols + cellOf(layout.x[i] + layout.ox[i], cols);
    start[index + 1] += 1;
  }
  for (let c = 0; c < cells; c += 1) start[c + 1] += start[c];
  cursor.set(start.subarray(0, cells));
  for (let i = 0; i < layout.n; i += 1) {
    const index = cellOf(layout.y[i] + layout.oy[i], rows) * cols + cellOf(layout.x[i] + layout.ox[i], cols);
    items[cursor[index]] = i;
    cursor[index] += 1;
  }

  const { active, queue } = state;
  let count = 0;
  const mark = (i: number) => {
    if (active[i]) return;
    active[i] = 1;
    queue[count] = i;
    count += 1;
  };

  if (carried >= 0) mark(carried);
  // Only the bubbles that were actually pushed last frame are revisited: the
  // rest of the field never moves on its own.
  for (let k = 0; k < state.recentCount; k += 1) mark(state.recent[k]);

  let separated = 0;
  // Three passes: carry shoves a neighbour, the neighbour shoves the next one.
  for (let pass = 0; pass < 3 && count > 0; pass += 1) {
    const upto = count;
    for (let k = 0; k < upto; k += 1) {
      const a = queue[k];
      const ax = layout.x[a] + layout.ox[a];
      const ay = layout.y[a] + layout.oy[a];
      const cx = cellOf(ax, cols);
      const cy = cellOf(ay, rows);

      for (let oy = -1; oy <= 1; oy += 1) {
        const row = cy + oy;
        if (row < 0 || row >= rows) continue;
        for (let ox = -1; ox <= 1; ox += 1) {
          const col = cx + ox;
          if (col < 0 || col >= cols) continue;
          const cell = row * cols + col;

          for (let s = start[cell]; s < start[cell + 1]; s += 1) {
            const b = items[s];
            if (b === a) continue;

            const bx = layout.x[b] + layout.ox[b];
            const by = layout.y[b] + layout.oy[b];
            // Each bubble wanders by its own amplitude, so the margin keeps the
            // two apart at the far end of both drifts as well as at rest.
            const reach =
              layout.radius[a] + layout.radius[b] + GAP + layout.amplitude[a] + layout.amplitude[b];
            let nx = bx - ax;
            let ny = by - ay;
            const distance = Math.hypot(nx, ny);
            if (distance >= reach) continue;

            if (distance < 0.0001) {
              // Perfectly stacked: pick a stable direction from the pair itself.
              const angle = ((a * 7 + b * 13) % 360) * (TAU / 360);
              nx = Math.cos(angle);
              ny = Math.sin(angle);
            } else {
              nx /= distance;
              ny /= distance;
            }

            const overlap = Math.min(reach - distance, MAX_NUDGE * 2);
            const aFixed = a === carried;
            const bFixed = b === carried;
            const moveA = aFixed ? 0 : bFixed ? overlap : overlap / 2;
            const moveB = bFixed ? 0 : aFixed ? overlap : overlap / 2;

            if (moveA > 0) {
              layout.ox[a] -= nx * moveA;
              layout.oy[a] -= ny * moveA;
              keepInWorld(layout, a);
            }
            if (moveB > 0) {
              layout.ox[b] += nx * moveB;
              layout.oy[b] += ny * moveB;
              keepInWorld(layout, b);
            }
            // The shover stays a shover on the next pass, so piles come apart.
            mark(b);
            separated += 1;
          }
        }
      }
    }
  }

  for (let k = 0; k < count; k += 1) active[queue[k]] = 0;

  if (separated > 0) {
    state.frames += 1;
    state.pending = state.frames < SETTLE_FRAMES;
  } else {
    state.frames = 0;
    state.pending = false;
  }

  state.recentCount = Math.min(count, state.recent.length);
  for (let k = 0; k < state.recentCount; k += 1) state.recent[k] = queue[k];

  return separated;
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
