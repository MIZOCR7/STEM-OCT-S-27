interface FixturePhoto {
  id: string;
  w: number;
  h: number;
}

/**
 * Development-only placeholder tiles.
 *
 * These exist purely so the interaction layer can be exercised locally without
 * Google credentials (thousands of tiles, infinite canvas, zoom levels). They
 * are never enabled in a production build and are clearly labelled in the UI.
 */

const PALETTES: Array<[string, string, string, string]> = [
  ['#101820', '#1d3b4a', '#e8d9b5', '#c98f5a'],
  ['#1a1012', '#452026', '#f0d9c8', '#d97d5b'],
  ['#0c1410', '#1f3a2c', '#dfe7d3', '#8fae7b'],
  ['#12101c', '#2b2447', '#e2def5', '#9f8cd6'],
  ['#161007', '#3a2a12', '#f4e3c1', '#d9a94a'],
  ['#0d0f14', '#232b38', '#e6ecf3', '#7f93ad'],
];

const SHAPES = 2;

function hash(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function indexOf(id: string): number {
  const match = id.match(/(\d+)$/);
  return match ? Number(match[1]) : hash(id) % 1000;
}

export function fixtureDimensions(n: number): { w: number; h: number } {
  const shape = n % 7;
  return {
    w: 900 + shape * 60,
    h: shape % 3 === 0 ? 1200 : shape % 3 === 1 ? 700 : 900,
  };
}

export function fixturePhotos(count: number): FixturePhoto[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `fx-${String(i).padStart(4, '0')}`,
    ...fixtureDimensions(i),
  }));
}

export function fixtureSvg(id: string): string {
  const n = indexOf(id);
  const { w, h } = fixtureDimensions(n);
  const [bg, mid, light, accent] = PALETTES[n % PALETTES.length];
  const angle = (n * 37) % 360;
  const drift = (n % 11) / 11;
  const shapeKind = n % 3;

  let shapes = '';
  for (let i = 0; i < SHAPES; i++) {
    const r = 120 + ((n * (i + 3)) % 260);
    const cx = 140 + ((n * (i + 7)) % 620);
    const cy = 120 + ((n * (i + 5)) % 760);
    const opacity = 0.18 + ((n + i * 13) % 40) / 100;
    if (shapeKind === 0) {
      shapes += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${light}" opacity="${opacity.toFixed(2)}"/>`;
    } else if (shapeKind === 1) {
      shapes += `<rect x="${cx - r / 2}" y="${cy - r / 2}" width="${r}" height="${r * 1.5}" rx="${r / 6}" fill="${accent}" opacity="${opacity.toFixed(2)}" transform="rotate(${angle} ${cx} ${cy})"/>`;
    } else {
      shapes += `<path d="M ${cx - r} ${cy + r * 0.6} Q ${cx} ${cy - r} ${cx + r} ${cy + r * 0.6} Z" fill="${light}" opacity="${opacity.toFixed(2)}"/>`;
    }
  }

  const label = String(n + 1).padStart(3, '0');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 900 1125" preserveAspectRatio="none">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="${bg}"/>
        <stop offset="0.55" stop-color="${mid}"/>
        <stop offset="1" stop-color="${bg}"/>
      </linearGradient>
      <radialGradient id="glow" cx="${0.2 + drift * 0.6}" cy="${0.25 + drift * 0.4}" r="0.8">
        <stop offset="0" stop-color="${accent}" stop-opacity="0.35"/>
        <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="900" height="1125" fill="url(#g)"/>
    <rect width="900" height="1125" fill="url(#glow)"/>
    ${shapes}
    <rect x="0" y="0" width="900" height="1125" fill="none" stroke="${light}" stroke-opacity="0.08" stroke-width="2"/>
    <text x="60" y="1030" font-family="Georgia, 'Times New Roman', serif" font-size="76" fill="${light}" opacity="0.55">${label}</text>
    <text x="62" y="1068" font-family="Helvetica, Arial, sans-serif" font-size="20" letter-spacing="6" fill="${light}" opacity="0.4">PREVIEW TILE</text>
  </svg>`;
}

export function fixtureCount(env: { DEV_FIXTURE_COUNT?: string }): number {
  const parsed = Number(env.DEV_FIXTURE_COUNT);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(5000, Math.floor(parsed));
  return 1200;
}
