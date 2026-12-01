// server/vercel.ts
import { Readable } from "node:stream";

// server/auth.ts
var SESSION_COOKIE = "memories_session";
var SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
var encoder = new TextEncoder();
function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return bytesToBase64Url(new Uint8Array(signature));
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    out[name] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}
async function createSession(env) {
  const secret = env.SESSION_SECRET ?? "";
  const expires = Date.now() + SESSION_TTL_SECONDS * 1e3;
  const payload = `v1.${expires}`;
  return `${payload}.${await hmac(secret, payload)}`;
}
async function hasValidSession(request, env) {
  if (!env.SESSION_SECRET) return false;
  const token = parseCookies(request.headers.get("cookie"))[SESSION_COOKIE];
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expires = Number(parts[1]);
  if (!Number.isFinite(expires) || expires < Date.now()) return false;
  const expected = await hmac(env.SESSION_SECRET, `${parts[0]}.${parts[1]}`);
  return safeEqual(expected, parts[2]);
}
function sessionCookie(value, secure) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
async function photoToken(env, id) {
  const digest = await hmac(env.SESSION_SECRET ?? "unconfigured", `photo:${id}`);
  return digest.slice(0, 22);
}

// server/drive.ts
var DRIVE_API = "https://www.googleapis.com/drive/v3";
var TOKEN_URL = "https://oauth2.googleapis.com/token";
var SCOPE = "https://www.googleapis.com/auth/drive.readonly";
var LINK_TTL_MS = 25 * 60 * 1e3;
var IMAGE_MIME = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/webp", "image/jpg"]);
var VIDEO_MIME = /* @__PURE__ */ new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
  "video/x-msvideo",
  "video/mpeg",
  "video/3gpp"
]);
var FOLDER_MIME = "application/vnd.google-apps.folder";
var FILE_FIELDS = "id,name,mimeType,md5Checksum,size,modifiedTime,trashed,parents,imageMediaMetadata(width,height)";
var PIXEL_WIDTHS = {
  micro: 128,
  thumb: 320,
  medium: 1e3,
  large: 1600
};
var linkCache = /* @__PURE__ */ new Map();
var tokenState = null;
var DriveError = class extends Error {
  status;
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
};
function pemToDer(pem) {
  const body = pem.replace(/-----BEGIN PRIVATE KEY-----/, "").replace(/-----END PRIVATE KEY-----/, "").replace(/\\n/g, "\n").replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
function base64Url(value) {
  let binary = "";
  const bytes = new TextEncoder().encode(value);
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function accessToken(env) {
  if (tokenState && tokenState.expires > Date.now() + 6e4) return tokenState.value;
  let credentials;
  try {
    credentials = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON ?? "{}");
  } catch {
    throw new DriveError("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON");
  }
  if (!credentials.client_email || !credentials.private_key) {
    throw new DriveError("Service account key is missing client_email or private_key");
  }
  const now = Math.floor(Date.now() / 1e3);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: credentials.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600
    })
  );
  const unsigned = `${header}.${claim}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(credentials.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned))
  );
  let signatureB64 = "";
  for (let i = 0; i < signature.length; i++) signatureB64 += String.fromCharCode(signature[i]);
  signatureB64 = btoa(signatureB64).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signatureB64}`
    })
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new DriveError(`Google token exchange failed (${response.status}) ${detail.slice(0, 200)}`);
  }
  const data = await response.json();
  if (!data.access_token) throw new DriveError("Google token response did not include a token");
  tokenState = {
    value: data.access_token,
    expires: Date.now() + (data.expires_in ?? 3600) * 1e3
  };
  return data.access_token;
}
async function driveGet(env, path, params) {
  const url = new URL(DRIVE_API + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${await accessToken(env)}` }
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new DriveError(
      `Drive request failed (${response.status}) ${detail.slice(0, 200)}`,
      response.status === 404 || response.status === 410 || response.status === 403 ? response.status : 502
    );
  }
  return response.json();
}
async function listFolderPage(env, folderId, pageToken) {
  const safe = folderId.replace(/[^A-Za-z0-9_-]/g, "");
  if (!safe) throw new DriveError("Invalid folder id", 400);
  const params = {
    q: `'${safe}' in parents and trashed = false`,
    fields: `nextPageToken, files(${FILE_FIELDS})`,
    pageSize: "1000",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
    orderBy: "createdTime"
  };
  if (pageToken) params.pageToken = pageToken;
  const data = await driveGet(env, "/files", params);
  return { items: (data.files ?? []).filter((file) => Boolean(file?.id)), nextPageToken: data.nextPageToken };
}
async function getFileMeta(env, id) {
  try {
    const data = await driveGet(env, `/files/${encodeURIComponent(id)}`, {
      fields: FILE_FIELDS,
      supportsAllDrives: "true"
    });
    return data?.id ? data : null;
  } catch (error) {
    if (error instanceof DriveError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}
async function fetchVideo(env, id, range) {
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(id)) throw new DriveError("Unknown video", 404);
  const headers = {
    authorization: `Bearer ${await accessToken(env)}`
  };
  if (range) headers.range = range;
  const response = await fetch(
    `${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`,
    { headers }
  );
  if (!response.ok && response.status !== 206) {
    throw new DriveError(`Video unavailable (${response.status})`, response.status === 404 ? 404 : 502);
  }
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  if (!contentType.startsWith("video/")) throw new DriveError("Not a video", 415);
  return {
    body: response.body,
    status: response.status === 206 ? 206 : 200,
    contentType,
    contentLength: response.headers.get("content-length"),
    contentRange: response.headers.get("content-range")
  };
}
async function getStartPageToken(env) {
  const data = await driveGet(env, "/changes/startPageToken", {
    fields: "startPageToken",
    supportsAllDrives: "true"
  });
  if (!data.startPageToken) throw new DriveError("Drive did not return a start page token");
  return data.startPageToken;
}
async function listChanges(env, pageToken) {
  const data = await driveGet(env, "/changes", {
    pageToken,
    pageSize: "1000",
    fields: `nextPageToken, newStartPageToken, changes(fileId, removed, file(${FILE_FIELDS}))`,
    includeRemoved: "true",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
    restrictToMyDrive: "false"
  });
  return {
    items: (data.changes ?? []).filter((change) => Boolean(change?.fileId)),
    nextPageToken: data.nextPageToken,
    newStartPageToken: data.newStartPageToken
  };
}
function sizedThumbnail(link, width) {
  const match = link.match(/=[swh]\d+(-[a-z]+)*$/);
  if (match?.index !== void 0) return `${link.slice(0, match.index)}=w${width}`;
  return link.includes("=") ? link : `${link}=w${width}`;
}
async function thumbnailLink(env, id) {
  const cached = linkCache.get(id);
  if (cached && Date.now() - cached.at < LINK_TTL_MS) return cached.link;
  try {
    const data = await driveGet(env, `/files/${encodeURIComponent(id)}`, {
      fields: "id,thumbnailLink",
      supportsAllDrives: "true"
    });
    if (!data.thumbnailLink) return null;
    linkCache.set(id, { link: data.thumbnailLink, at: Date.now() });
    return data.thumbnailLink;
  } catch {
    return null;
  }
}
function forgetPhoto(id) {
  linkCache.delete(id);
}
async function edgeCache() {
  try {
    const store = globalThis.caches;
    return store?.default ?? null;
  } catch {
    return null;
  }
}
async function fetchPhoto(env, id, size, version = 1) {
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(id)) throw new DriveError("Unknown photo", 404);
  const cache = await edgeCache();
  const key = new Request(`https://photo-cache.invalid/${id}/${version}/${size}`);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) {
      return {
        body: await hit.arrayBuffer(),
        contentType: hit.headers.get("content-type") ?? "image/jpeg"
      };
    }
  }
  const width = PIXEL_WIDTHS[size];
  const link = await thumbnailLink(env, id);
  let upstream = null;
  if (link) {
    upstream = await fetch(sizedThumbnail(link, width), { cf: { cacheTtl: 3600 } });
  }
  if (!upstream || !upstream.ok) {
    upstream = await fetch(`${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media`, {
      headers: { authorization: `Bearer ${await accessToken(env)}` }
    });
  }
  if (!upstream.ok || !upstream.body) {
    throw new DriveError(`Photo unavailable (${upstream.status})`, upstream.status === 404 ? 404 : 502);
  }
  const contentType = upstream.headers.get("content-type") ?? "image/jpeg";
  if (!contentType.startsWith("image/")) throw new DriveError("Not an image", 415);
  const buffer = await upstream.arrayBuffer();
  if (cache) {
    try {
      await cache.put(
        key,
        new Response(buffer, {
          headers: { "content-type": contentType, "cache-control": "public, max-age=604800" }
        })
      );
    } catch {
    }
  }
  return { body: buffer, contentType };
}

// server/env.ts
function usingFixtures(env) {
  return env.NODE_ENV === "development" && env.DEV_FIXTURES === "1";
}
function isDriveConfigured(env) {
  return Boolean(env.GOOGLE_DRIVE_FOLDER_ID && env.GOOGLE_SERVICE_ACCOUNT_JSON);
}
var DEFAULT_DRIVE_FOLDER_ID = "1pvMrpogrYejMANnQXyERJj2DOWCBz0aq";
var FALLBACK_SESSION_SECRET = "stem-oct-s-27/default-signing-secret/v1/9f2c4a7e5b8d1063a4c9e7f2b5d8a1c6";
function normalizeEnv(env) {
  return {
    ...env,
    GOOGLE_DRIVE_FOLDER_ID: env.GOOGLE_DRIVE_FOLDER_ID?.trim() || DEFAULT_DRIVE_FOLDER_ID,
    SESSION_SECRET: env.SESSION_SECRET?.trim() || FALLBACK_SESSION_SECRET
  };
}
function photoSource(env) {
  if (env.GOOGLE_DRIVE_FOLDER_ID && env.GOOGLE_SERVICE_ACCOUNT_JSON) return "drive";
  if (env.GOOGLE_DRIVE_FOLDER_ID) return "public";
  if (usingFixtures(env)) return "fixtures";
  return null;
}

// server/fixtures.ts
var PALETTES = [
  ["#101820", "#1d3b4a", "#e8d9b5", "#c98f5a"],
  ["#1a1012", "#452026", "#f0d9c8", "#d97d5b"],
  ["#0c1410", "#1f3a2c", "#dfe7d3", "#8fae7b"],
  ["#12101c", "#2b2447", "#e2def5", "#9f8cd6"],
  ["#161007", "#3a2a12", "#f4e3c1", "#d9a94a"],
  ["#0d0f14", "#232b38", "#e6ecf3", "#7f93ad"]
];
var SHAPES = 2;
function hash(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}
function indexOf(id) {
  const match = id.match(/(\d+)$/);
  return match ? Number(match[1]) : hash(id) % 1e3;
}
function fixtureDimensions(n) {
  const shape = n % 7;
  return {
    w: 900 + shape * 60,
    h: shape % 3 === 0 ? 1200 : shape % 3 === 1 ? 700 : 900
  };
}
function fixturePhotos(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `fx-${String(i).padStart(4, "0")}`,
    ...fixtureDimensions(i)
  }));
}
function fixtureSvg(id) {
  const n = indexOf(id);
  const { w, h } = fixtureDimensions(n);
  const [bg, mid, light, accent] = PALETTES[n % PALETTES.length];
  const angle = n * 37 % 360;
  const drift = n % 11 / 11;
  const shapeKind = n % 3;
  let shapes = "";
  for (let i = 0; i < SHAPES; i++) {
    const r = 120 + n * (i + 3) % 260;
    const cx = 140 + n * (i + 7) % 620;
    const cy = 120 + n * (i + 5) % 760;
    const opacity = 0.18 + (n + i * 13) % 40 / 100;
    if (shapeKind === 0) {
      shapes += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${light}" opacity="${opacity.toFixed(2)}"/>`;
    } else if (shapeKind === 1) {
      shapes += `<rect x="${cx - r / 2}" y="${cy - r / 2}" width="${r}" height="${r * 1.5}" rx="${r / 6}" fill="${accent}" opacity="${opacity.toFixed(2)}" transform="rotate(${angle} ${cx} ${cy})"/>`;
    } else {
      shapes += `<path d="M ${cx - r} ${cy + r * 0.6} Q ${cx} ${cy - r} ${cx + r} ${cy + r * 0.6} Z" fill="${light}" opacity="${opacity.toFixed(2)}"/>`;
    }
  }
  const label = String(n + 1).padStart(3, "0");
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
function fixtureCount(env) {
  const parsed = Number(env.DEV_FIXTURE_COUNT);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(5e3, Math.floor(parsed));
  return 1200;
}

// server/index-store.ts
var SCHEMA = [
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    md5 TEXT,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    modified_ms INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    first_seen_ms INTEGER NOT NULL DEFAULT 0,
    parent TEXT NOT NULL DEFAULT '',
    seen_run TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS photos_active ON photos (deleted, first_seen_ms)`,
  `CREATE INDEX IF NOT EXISTS photos_parent ON photos (parent)`,
  `CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL)`
];
var UPSERT = `INSERT INTO photos
  (id, name, mime, md5, width, height, modified_ms, version, first_seen_ms, parent, seen_run, deleted)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    mime = excluded.mime,
    width = excluded.width,
    height = excluded.height,
    parent = excluded.parent,
    seen_run = excluded.seen_run,
    deleted = 0,
    modified_ms = excluded.modified_ms,
    version = CASE
      WHEN COALESCE(photos.md5, '') = COALESCE(excluded.md5, '')
       AND photos.modified_ms = excluded.modified_ms
      THEN photos.version
      ELSE photos.version + 1
    END,
    md5 = excluded.md5`;
function dedupe(rows) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const row of rows) {
    const key = row.md5 ? `md5:${row.md5}` : `id:${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}
function chunks(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
var D1Store = class {
  constructor(db) {
    this.db = db;
  }
  kind = "d1";
  ready = null;
  schema() {
    if (!this.ready) {
      this.ready = this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql))).then(() => void 0).catch((error) => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }
  async photos() {
    await this.schema();
    const { results } = await this.db.prepare(
      `SELECT id, name, mime, md5, width, height, modified_ms, version, first_seen_ms, parent
         FROM photos WHERE deleted = 0 ORDER BY first_seen_ms ASC, id ASC`
    ).all();
    return dedupe(
      (results ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        mime: row.mime,
        md5: row.md5,
        width: Number(row.width) || 0,
        height: Number(row.height) || 0,
        modifiedMs: Number(row.modified_ms) || 0,
        version: Number(row.version) || 1,
        firstSeenMs: Number(row.first_seen_ms) || 0,
        parent: row.parent
      }))
    );
  }
  async has(id) {
    await this.schema();
    const row = await this.db.prepare("SELECT 1 AS ok FROM photos WHERE id = ? AND deleted = 0").bind(id).first();
    return Boolean(row?.ok);
  }
  async count() {
    await this.schema();
    const row = await this.db.prepare(
      `SELECT COUNT(DISTINCT COALESCE(NULLIF(md5, ''), 'id:' || id)) AS n
         FROM photos WHERE deleted = 0`
    ).first();
    return Number(row?.n) || 0;
  }
  async upsert(rows, run) {
    if (rows.length === 0) return;
    await this.schema();
    for (const group of chunks(rows, 32)) {
      await this.db.batch(
        group.map(
          (row) => this.db.prepare(UPSERT).bind(
            row.id,
            row.name,
            row.mime,
            row.md5,
            row.width,
            row.height,
            row.modifiedMs,
            row.firstSeenMs,
            row.parent,
            run
          )
        )
      );
    }
  }
  async markDeleted(ids) {
    if (ids.length === 0) return;
    await this.schema();
    for (const group of chunks(ids, 60)) {
      const placeholders = group.map(() => "?").join(",");
      await this.db.prepare(`UPDATE photos SET deleted = 1 WHERE id IN (${placeholders})`).bind(...group).run();
    }
  }
  async deleteChildren(parents) {
    if (parents.length === 0) return;
    await this.schema();
    for (const group of chunks(parents, 60)) {
      const placeholders = group.map(() => "?").join(",");
      await this.db.prepare(`UPDATE photos SET deleted = 1 WHERE parent IN (${placeholders})`).bind(...group).run();
    }
  }
  async pruneRun(run) {
    await this.schema();
    await this.db.prepare("UPDATE photos SET deleted = 1 WHERE deleted = 0 AND seen_run <> ?").bind(run).run();
  }
  async folders() {
    await this.schema();
    const { results } = await this.db.prepare("SELECT id FROM folders").all();
    return new Set((results ?? []).map((row) => row.id));
  }
  async addFolders(ids) {
    if (ids.length === 0) return;
    await this.schema();
    for (const group of chunks([...new Set(ids)], 60)) {
      await this.db.batch(
        group.map(
          (id) => this.db.prepare("INSERT INTO folders (id) VALUES (?) ON CONFLICT(id) DO NOTHING").bind(id)
        )
      );
    }
  }
  async removeFolders(ids) {
    if (ids.length === 0) return;
    await this.schema();
    for (const group of chunks([...new Set(ids)], 60)) {
      const placeholders = group.map(() => "?").join(",");
      await this.db.prepare(`DELETE FROM folders WHERE id IN (${placeholders})`).bind(...group).run();
    }
  }
  async state() {
    await this.schema();
    const { results } = await this.db.prepare("SELECT k, v FROM state").all();
    const out = {};
    for (const row of results ?? []) out[row.k] = row.v;
    return out;
  }
  async setState(patch) {
    const entries = Object.entries(patch);
    if (entries.length === 0) return;
    await this.schema();
    await this.db.batch(
      entries.map(
        ([key, value]) => this.db.prepare(
          "INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"
        ).bind(key, value)
      )
    );
  }
  async version() {
    await this.schema();
    const row = await this.db.prepare("SELECT v FROM state WHERE k = 'version'").first();
    return Number(row?.v) || 0;
  }
  async bumpVersion() {
    await this.schema();
    const row = await this.db.prepare(
      `INSERT INTO state (k, v) VALUES ('version', '1')
         ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(state.v AS INTEGER) + 1 AS TEXT)
         RETURNING v`
    ).first();
    return Number(row?.v) || 1;
  }
};
var MemoryStore = class {
  kind = "memory";
  photosById = /* @__PURE__ */ new Map();
  folderSet = /* @__PURE__ */ new Set();
  stateMap = /* @__PURE__ */ new Map();
  indexVersion = 0;
  async photos() {
    return dedupe(
      [...this.photosById.values()].filter((row) => !row.deleted).sort((a, b) => a.firstSeenMs - b.firstSeenMs || a.id.localeCompare(b.id)).map((row) => ({ ...row }))
    );
  }
  async has(id) {
    const row = this.photosById.get(id);
    return Boolean(row && !row.deleted);
  }
  async count() {
    return (await this.photos()).length;
  }
  async upsert(rows, run) {
    for (const row of rows) {
      const existing = this.photosById.get(row.id);
      if (!existing) {
        this.photosById.set(row.id, { ...row, run, deleted: false });
        continue;
      }
      const changed = (existing.md5 ?? "") !== (row.md5 ?? "") || existing.modifiedMs !== row.modifiedMs;
      this.photosById.set(row.id, {
        ...row,
        version: changed ? existing.version + 1 : existing.version,
        firstSeenMs: existing.firstSeenMs,
        run,
        deleted: false
      });
    }
  }
  async markDeleted(ids) {
    for (const id of ids) {
      const row = this.photosById.get(id);
      if (row) row.deleted = true;
    }
  }
  async deleteChildren(parents) {
    const set = new Set(parents);
    for (const row of this.photosById.values()) {
      if (set.has(row.parent)) row.deleted = true;
    }
  }
  async pruneRun(run) {
    for (const row of this.photosById.values()) {
      if (!row.deleted && row.run !== run) row.deleted = true;
    }
  }
  async folders() {
    return new Set(this.folderSet);
  }
  async addFolders(ids) {
    for (const id of ids) this.folderSet.add(id);
  }
  async removeFolders(ids) {
    for (const id of ids) this.folderSet.delete(id);
  }
  async state() {
    return Object.fromEntries(this.stateMap);
  }
  async setState(patch) {
    for (const [key, value] of Object.entries(patch)) this.stateMap.set(key, value);
  }
  async version() {
    return this.indexVersion;
  }
  async bumpVersion() {
    this.indexVersion += 1;
    this.stateMap.set("version", String(this.indexVersion));
    return this.indexVersion;
  }
};
var localStore = null;
function openStore(env) {
  if (env.DB) return new D1Store(env.DB);
  if (!localStore) localStore = new MemoryStore();
  return localStore;
}

// server/public-drive.ts
var LIST_URL = "https://drive.google.com/embeddedfolderview?id=";
var THUMB_URL = "https://drive.google.com/thumbnail?id=";
var DOWNLOAD_URL = "https://drive.usercontent.google.com/download?id=";
var PIXEL_WIDTHS2 = { micro: 128, thumb: 320, medium: 1e3, large: 1600 };
function decode(value) {
  return value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
async function listPublicFolder(folderId, start = 0) {
  const safe = folderId.replace(/[^A-Za-z0-9_-]/g, "");
  if (!safe) throw new DriveError("Invalid folder id", 400);
  const url = `${LIST_URL}${encodeURIComponent(safe)}${start > 0 ? `&start=${start}` : ""}`;
  const response = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; ClassArchive/1.0)" }
  });
  if (!response.ok) {
    throw new DriveError(
      `Drive folder is not readable (${response.status})`,
      response.status === 404 ? 404 : 502
    );
  }
  const html = await response.text();
  if (html.includes("flip-entries-empty")) return [];
  const entries = [];
  for (const block of html.split('<div class="flip-entry"').slice(1)) {
    const id = block.match(/id="entry-([A-Za-z0-9_-]{6,})"/)?.[1];
    if (!id) continue;
    const name = decode(block.match(/class="flip-entry-title">([^<]*)</)?.[1] ?? "");
    const href = block.match(/href="([^"]+)"/)?.[1] ?? "";
    const thumb = block.match(/src="(https:\/\/[^"]*googleusercontent\.com[^"]*)"/)?.[1] ?? "";
    const mime = block.match(/16\/type\/([a-z0-9/+.-]+)"/)?.[1] ?? "";
    const modified = decode(block.match(/flip-entry-last-modified"><div[^>]*>([^<]*)</)?.[1] ?? "");
    const isFolder2 = href.includes("/drive/folders/") || mime === "folder";
    const isImage2 = !isFolder2 && mime.startsWith("image/");
    const isVideo2 = !isFolder2 && mime.startsWith("video/");
    entries.push({
      id,
      name,
      mime,
      kind: isFolder2 ? "folder" : isImage2 ? "image" : isVideo2 ? "video" : "other",
      thumb,
      modified
    });
  }
  return entries;
}
async function fetchPublicPhoto(id, size, version = 1) {
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(id)) throw new DriveError("Unknown photo", 404);
  const cache = edgeCache2();
  const epoch = Math.floor(Date.now() / 18e5);
  const key = new Request(`https://photo-cache.invalid/public/${id}/${version}/${size}/${epoch}`);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) {
      return {
        body: await hit.arrayBuffer(),
        contentType: hit.headers.get("content-type") ?? "image/jpeg"
      };
    }
  }
  const width = PIXEL_WIDTHS2[size];
  const response = await fetch(`${THUMB_URL}${encodeURIComponent(id)}&sz=w${width}`, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; ClassArchive/1.0)" }
  });
  if (!response.ok) {
    throw new DriveError("Photo unavailable", response.status === 404 ? 404 : 502);
  }
  const contentType = response.headers.get("content-type") ?? "image/jpeg";
  if (!contentType.startsWith("image/")) throw new DriveError("Not an image", 415);
  const buffer = await response.arrayBuffer();
  if (cache) {
    try {
      await cache.put(
        key,
        new Response(buffer, {
          headers: { "content-type": contentType, "cache-control": "public, max-age=1800" }
        })
      );
    } catch {
    }
  }
  return { body: buffer, contentType };
}
async function fetchPublicVideo(id, range) {
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(id)) throw new DriveError("Unknown video", 404);
  const headers = {
    "user-agent": "Mozilla/5.0 (compatible; ClassArchive/1.0)"
  };
  if (range) headers.range = range;
  const response = await fetch(
    `${DOWNLOAD_URL}${encodeURIComponent(id)}&export=download&confirm=t`,
    { headers, redirect: "follow" }
  );
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  if (!response.ok && response.status !== 206) {
    throw new DriveError(`Video unavailable (${response.status})`, response.status === 404 ? 404 : 502);
  }
  if (contentType.startsWith("text/html")) {
    throw new DriveError("Video is too large for public streaming", 415);
  }
  return {
    body: response.body,
    status: response.status === 206 ? 206 : 200,
    contentType,
    contentLength: response.headers.get("content-length"),
    contentRange: response.headers.get("content-range")
  };
}
function edgeCache2() {
  try {
    const store = globalThis.caches;
    return store?.default ?? null;
  } catch {
    return null;
  }
}

// server/sync.ts
var LOCK_MS = 9e4;
var DEFAULT_INTERVAL_SECONDS = 25;
var DEFAULT_BUDGET = 12;
var MAX_ANCESTRY_DEPTH = 24;
var MAX_ANCESTRY_LOOKUPS = 6;
function positive(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
function intervalMs(env) {
  return positive(env.SYNC_INTERVAL_SECONDS, DEFAULT_INTERVAL_SECONDS) * 1e3;
}
function modifiedMs(file) {
  const value = file.modifiedTime ? Date.parse(file.modifiedTime) : NaN;
  return Number.isFinite(value) ? value : 0;
}
function toRow(file, parent, now) {
  return {
    id: file.id,
    name: file.name ?? "",
    mime: file.mimeType ?? "",
    md5: file.md5Checksum ?? null,
    width: Math.max(0, file.imageMediaMetadata?.width ?? 0),
    height: Math.max(0, file.imageMediaMetadata?.height ?? 0),
    modifiedMs: modifiedMs(file),
    version: 1,
    firstSeenMs: now,
    parent
  };
}
function isImage(file) {
  return Boolean(file.mimeType && IMAGE_MIME.has(file.mimeType));
}
function isVideo(file) {
  return Boolean(file.mimeType && VIDEO_MIME.has(file.mimeType));
}
function isMedia(file) {
  return isImage(file) || isVideo(file);
}
function isFolder(file) {
  return file.mimeType === FOLDER_MIME;
}
function isGone(change) {
  return Boolean(change.removed || change.file?.trashed);
}
function parseQueue(state) {
  try {
    const parsed = JSON.parse(state.queue ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}
function isCrawling(state) {
  return state.phase === "listing" || state.phase === "changes";
}
function fingerprint(entry) {
  const value = `${entry.id}|${entry.name}|${entry.mime}|${entry.modified}`;
  let hash2 = 5381;
  for (let i = 0; i < value.length; i += 1) hash2 = (hash2 << 5) + hash2 + value.charCodeAt(i) >>> 0;
  return `p${hash2.toString(36)}`;
}
async function runPublicSync(env, options) {
  const root = env.GOOGLE_DRIVE_FOLDER_ID;
  if (!root) return { ran: false, version: 0, crawling: false, changed: 0, error: "not_configured" };
  const store = openStore(env);
  const state = await store.state();
  const now = Date.now();
  if (!options.force && Number(state.startedMs ?? 0) + LOCK_MS > now) {
    return { ran: false, version: await store.version(), crawling: isCrawling(state), changed: 0 };
  }
  await store.setState({ startedMs: String(now), lastError: "" });
  const budget = Math.max(1, options.budget ?? positive(env.SYNC_BUDGET, DEFAULT_BUDGET) * 4);
  let changed = 0;
  try {
    const folders = await store.folders();
    const known = new Map((await store.photos()).map((row) => [row.id, row]));
    const queue = parseQueue(state);
    let run = state.run || String(now);
    if (queue.length === 0 && !state.folder) {
      run = String(now);
      queue.push(root);
      await store.setState({
        run,
        phase: "listing",
        queue: JSON.stringify(queue),
        folder: "",
        prune: "1"
      });
    }
    let spent = 0;
    while (spent < budget && queue.length > 0) {
      const folder = queue.shift();
      const entries = await listPublicFolder(folder);
      spent += 1;
      const rows = [];
      const discovered = [];
      for (const entry of entries) {
        if (entry.kind === "folder") {
          if (!folders.has(entry.id)) {
            folders.add(entry.id);
            discovered.push(entry.id);
            queue.push(entry.id);
          }
          continue;
        }
        if (entry.kind !== "image" && entry.kind !== "video") continue;
        rows.push({
          id: entry.id,
          name: entry.name,
          mime: entry.mime,
          md5: fingerprint(entry),
          width: 0,
          height: 0,
          modifiedMs: 0,
          version: 1,
          firstSeenMs: now,
          parent: folder
        });
      }
      if (discovered.length > 0) await store.addFolders(discovered);
      let fresh = 0;
      for (const row of rows) {
        const previous = known.get(row.id);
        if (!previous || previous.md5 !== row.md5 || previous.name !== row.name) fresh += 1;
        known.set(row.id, row);
      }
      if (rows.length > 0) {
        await store.upsert(rows, run);
        changed += fresh;
      }
      await store.setState({ queue: JSON.stringify(queue), folder: "" });
    }
    const done = queue.length === 0;
    if (done) {
      await store.pruneRun(run);
      await store.setState({
        phase: "idle",
        queue: "[]",
        folder: "",
        prune: "0",
        lastSyncMs: String(Date.now())
      });
    } else {
      await store.setState({ phase: "listing", queue: JSON.stringify(queue) });
    }
    const version = changed > 0 ? await store.bumpVersion() : await store.version();
    return { ran: true, version, crawling: !done, changed };
  } catch (error) {
    const message = error instanceof DriveError ? error.message : error instanceof Error ? error.message : "Drive listing failed";
    await store.setState({ lastError: message.slice(0, 300) });
    return { ran: true, version: await store.version(), crawling: true, changed, error: message };
  } finally {
    await store.setState({ startedMs: "0" }).catch(() => void 0);
  }
}
async function belongsToTree(env, root, folders, file) {
  const stack = [...file.parents ?? []];
  const seen = /* @__PURE__ */ new Set();
  let lookups = MAX_ANCESTRY_LOOKUPS;
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id) continue;
    if (id === root || folders.has(id)) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    if (seen.size > MAX_ANCESTRY_DEPTH || lookups <= 0) return false;
    lookups -= 1;
    let parent = null;
    try {
      parent = await getFileMeta(env, id);
    } catch {
      return false;
    }
    if (!parent || parent.trashed) continue;
    for (const next of parent.parents ?? []) stack.push(next);
  }
  return false;
}
async function runSync(env, options = {}) {
  const root = env.GOOGLE_DRIVE_FOLDER_ID;
  if (!root) {
    return { ran: false, version: 0, crawling: false, changed: 0, error: "not_configured" };
  }
  if (!isDriveConfigured(env)) return runPublicSync(env, options);
  const store = openStore(env);
  const state = await store.state();
  const now = Date.now();
  if (!options.force && Number(state.startedMs ?? 0) + LOCK_MS > now) {
    return {
      ran: false,
      version: await store.version(),
      crawling: isCrawling(state),
      changed: 0
    };
  }
  await store.setState({ startedMs: String(now), lastError: "" });
  let budget = Math.max(1, options.budget ?? positive(env.SYNC_BUDGET, DEFAULT_BUDGET));
  let changed = 0;
  try {
    if (!state.token) {
      const token = await getStartPageToken(env);
      budget -= 1;
      state.token = token;
      state.phase = "listing";
      state.queue = JSON.stringify([root]);
      state.folder = "";
      state.page = "";
      state.run = String(now);
      state.prune = "1";
      await store.setState({
        token,
        phase: "listing",
        queue: state.queue,
        folder: "",
        page: "",
        run: state.run,
        prune: "1"
      });
    }
    if (!state.phase) {
      state.phase = "listing";
      state.queue = JSON.stringify([root]);
      state.folder = "";
      state.page = "";
      state.run = String(now);
      state.prune = "1";
      await store.setState({
        phase: "listing",
        queue: state.queue,
        folder: "",
        page: "",
        run: state.run,
        prune: "1"
      });
    }
    if (state.phase !== "listing" && state.phase !== "changes") {
      state.phase = "changes";
      await store.setState({ phase: "changes" });
    }
    const folders = await store.folders();
    const run = state.run || String(now);
    if (state.phase === "listing") {
      const queue = parseQueue(state);
      if (queue.length === 0 && !state.folder) queue.push(root);
      while (budget > 0 && (queue.length > 0 || state.folder)) {
        if (!state.folder) {
          state.folder = queue[0];
          state.page = "";
        }
        const folder = state.folder;
        let page;
        try {
          page = await listFolderPage(env, folder, state.page || void 0);
        } catch (error) {
          if (error instanceof DriveError && error.status === 404) {
            queue.shift();
            state.folder = "";
            state.page = "";
            await store.setState({ queue: JSON.stringify(queue), folder: "", page: "" });
            continue;
          }
          throw error;
        }
        budget -= 1;
        const rows = [];
        const discovered = [];
        for (const file of page.items) {
          if (!file?.id) continue;
          if (file.trashed) continue;
          if (isFolder(file)) {
            if (file.id !== root && !folders.has(file.id)) {
              folders.add(file.id);
              discovered.push(file.id);
              queue.push(file.id);
            }
            continue;
          }
          if (!isMedia(file)) continue;
          rows.push(toRow(file, folder, now));
        }
        if (rows.length > 0) {
          await store.upsert(rows, run);
          changed += rows.length;
        }
        if (discovered.length > 0) await store.addFolders(discovered);
        if (page.nextPageToken) {
          state.page = page.nextPageToken;
        } else {
          queue.shift();
          state.folder = "";
          state.page = "";
        }
        await store.setState({
          queue: JSON.stringify(queue),
          folder: state.folder,
          page: state.page
        });
      }
      if (queue.length === 0 && !state.folder) {
        if (state.prune === "1") {
          await store.pruneRun(run);
          state.prune = "0";
        }
        state.phase = "changes";
        await store.setState({ phase: "changes", prune: "0" });
      }
    }
    if (state.phase === "changes") {
      const pending = [];
      while (budget > 0 && state.token) {
        const page = await listChanges(env, state.token);
        budget -= 1;
        const removed = [];
        const left = [];
        const leftFolders = [];
        const rows = [];
        const newFolders = [];
        for (const change of page.items) {
          const file = change.file;
          if (isGone(change)) {
            removed.push(change.fileId);
            continue;
          }
          if (!file?.id) continue;
          if (isFolder(file)) {
            if (file.id === root) continue;
            const ours2 = await belongsToTree(env, root, folders, file);
            if (!ours2) {
              leftFolders.push(file.id);
              continue;
            }
            if (!folders.has(file.id)) {
              folders.add(file.id);
              newFolders.push(file.id);
              pending.push(file.id);
            }
            continue;
          }
          if (!isMedia(file)) continue;
          const ours = await belongsToTree(env, root, folders, file);
          if (!ours) {
            left.push(file.id);
            continue;
          }
          forgetPhoto(file.id);
          rows.push(toRow(file, file.parents?.[0] ?? "", now));
        }
        if (removed.length > 0) {
          await store.markDeleted(removed);
          await store.deleteChildren(removed);
          await store.removeFolders(removed);
          changed += removed.length;
        }
        if (left.length > 0) {
          await store.markDeleted(left);
          changed += left.length;
        }
        if (leftFolders.length > 0) {
          await store.deleteChildren(leftFolders);
          await store.removeFolders(leftFolders);
          changed += leftFolders.length;
        }
        if (newFolders.length > 0) await store.addFolders(newFolders);
        if (rows.length > 0) {
          await store.upsert(rows, run);
          changed += rows.length;
        }
        if (page.newStartPageToken) {
          state.token = page.newStartPageToken;
          state.phase = "idle";
          state.lastSyncMs = String(now);
          await store.setState({
            token: state.token,
            phase: "idle",
            lastSyncMs: state.lastSyncMs
          });
          break;
        }
        if (!page.nextPageToken) {
          state.phase = "idle";
          state.lastSyncMs = String(now);
          await store.setState({ phase: "idle", lastSyncMs: state.lastSyncMs });
          break;
        }
        state.token = page.nextPageToken;
        await store.setState({ token: state.token });
      }
      if (pending.length > 0) {
        const queue = parseQueue(state).concat(pending);
        state.phase = "listing";
        state.queue = JSON.stringify(queue);
        await store.setState({ phase: "listing", queue: state.queue, prune: "0" });
      }
    }
    const version = changed > 0 ? await store.bumpVersion() : await store.version();
    const phase = (await store.state()).phase ?? "idle";
    return {
      ran: true,
      version,
      crawling: phase === "listing" || phase === "changes",
      changed
    };
  } catch (error) {
    const message = error instanceof DriveError ? error.message : error instanceof Error ? error.message : "Drive synchronization failed";
    if (error instanceof DriveError && error.status === 410) {
      await store.setState({
        token: "",
        phase: "listing",
        queue: JSON.stringify([root]),
        folder: "",
        page: "",
        run: String(now),
        prune: "1",
        lastError: "Changes cursor expired; rebuilding the index"
      });
      return { ran: true, version: await store.version(), crawling: true, changed, error: message };
    }
    await store.setState({ lastError: message.slice(0, 300) });
    return { ran: true, version: await store.version(), crawling: true, changed, error: message };
  } finally {
    await store.setState({ startedMs: "0" }).catch(() => void 0);
  }
}
async function ensureFresh(env, waitUntil) {
  if (!env.GOOGLE_DRIVE_FOLDER_ID) return;
  const store = openStore(env);
  const state = await store.state();
  const now = Date.now();
  if (Number(state.startedMs ?? 0) + LOCK_MS > now) return;
  const crawling = isCrawling(state);
  const last = Number(state.lastSyncMs ?? 0);
  const needsToken = isDriveConfigured(env) && !state.token;
  const size = isDriveConfigured(env) ? 0 : await store.count();
  const interval = intervalMs(env) * (size > 2e3 ? 24 : size > 800 ? 12 : size > 300 ? 4 : 1);
  const stale = needsToken || !last || now - last > interval;
  if (!crawling && !stale) return;
  const task = runSync(env).catch((error) => {
    console.error("[sync]", error instanceof Error ? error.message : error);
  });
  if (waitUntil) waitUntil(task);
  else ;
}
async function syncStatus(env) {
  const store = openStore(env);
  const state = await store.state();
  return {
    version: await store.version(),
    total: await store.count(),
    syncing: isCrawling(state),
    lastSyncMs: Number(state.lastSyncMs ?? 0),
    lastError: state.lastError ? state.lastError : null
  };
}
async function drainSync(env, limit = 200) {
  let outcome = { ran: false, version: 0, crawling: false, changed: 0 };
  for (let i = 0; i < limit; i += 1) {
    outcome = await runSync(env, { force: true });
    if (!outcome.ran || !outcome.crawling) break;
  }
  return outcome;
}

// server/api.ts
var PAGE_SIZE = 600;
var MAX_PAGE_SIZE = 1e3;
var SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin"
};
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...extra
    }
  });
}
function mediaId(path, prefix, url) {
  if (path === prefix) return url.searchParams.get("id") ?? "";
  return decodeURIComponent(path.slice(prefix.length + 1));
}
function isMediaPath(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}
async function ensureIndexed(env, id) {
  const store = openStore(env);
  if (await store.has(id)) return;
  await Promise.race([
    drainSync(env, 3).catch(() => void 0),
    new Promise((resolve) => setTimeout(resolve, 5e3))
  ]);
}
function isSecure(request) {
  return new URL(request.url).protocol === "https:";
}
function bearer(request) {
  const header = request.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}
async function hasSyncToken(request, env) {
  const expected = env.SYNC_TRIGGER_TOKEN;
  if (!expected) return false;
  const provided = bearer(request) || request.headers.get("x-goog-channel-token") || "";
  if (!provided) return false;
  return safeEqual(provided, expected);
}
async function handleRequest(request, rawEnv, ctx) {
  const env = normalizeEnv(rawEnv);
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const waitUntil = ctx ? (task) => ctx.waitUntil(task) : void 0;
  try {
    if (path === "/api/session" && method === "GET") {
      const source = photoSource(env);
      if (!source) return json({ configured: false, source: null });
      if (!env.SESSION_SECRET) return json({ configured: false, source: null });
      const headers = {};
      if (!await hasValidSession(request, env)) {
        headers["set-cookie"] = sessionCookie(await createSession(env), isSecure(request));
      }
      return json({ configured: true, source }, 200, headers);
    }
    if (path === "/api/drive/hook" && (method === "POST" || method === "GET")) {
      if (!await hasSyncToken(request, env)) return json({ error: "unauthorized" }, 401);
      const resourceState = request.headers.get("x-goog-resource-state") ?? "";
      const stopped = request.headers.get("x-goog-resource-state") === "sync";
      if (!stopped && resourceState !== "sync") {
        const task = runSync(env, { force: true }).catch(() => void 0);
        if (waitUntil) waitUntil(task);
        else ;
      }
      return json({ ok: true });
    }
    if ((path === "/api/sync" || path === "/api/drive/sync") && (method === "POST" || method === "GET")) {
      const allowed = await hasSyncToken(request, env) || await hasValidSession(request, env);
      if (!allowed) return json({ error: "unauthorized" }, 401);
      if (url.searchParams.get("wait") === "1") {
        const outcome = await runSync(env, { force: true });
        return json({ ...outcome, ...await syncStatus(env) });
      }
      const task = runSync(env, { force: true }).catch(() => void 0);
      if (waitUntil) waitUntil(task);
      else ;
      return json({ ok: true, scheduled: true });
    }
    if (!await hasValidSession(request, env)) {
      return json({ error: "unauthorized" }, 401);
    }
    if ((path === "/api/photos/status" || path === "/api/status") && method === "GET") {
      if (photoSource(env) === "fixtures") {
        const total = fixtureCount(env);
        return json({
          version: 1,
          total,
          syncing: false,
          lastSyncMs: 0,
          lastError: null,
          source: "fixtures"
        });
      }
      await ensureFresh(env, waitUntil);
      const status = await syncStatus(env);
      return json({ ...status, source: photoSource(env) ?? "public" });
    }
    if (path === "/api/photos" && method === "GET") {
      const limit = Math.min(
        MAX_PAGE_SIZE,
        Math.max(1, Number(url.searchParams.get("limit")) || PAGE_SIZE)
      );
      const offset = Math.max(0, Number(url.searchParams.get("cursor")) || 0);
      const fixtures = photoSource(env) === "fixtures";
      if (!fixtures) {
        const existing = openStore(env);
        const state2 = await existing.state();
        const cold = !state2.lastSyncMs && !state2.startedMs && await existing.count() === 0;
        if (cold) {
          await Promise.race([
            drainSync(env, 4).catch(() => void 0),
            new Promise((resolve) => setTimeout(resolve, 8e3))
          ]);
        } else {
          await ensureFresh(env, waitUntil);
        }
      }
      const store = fixtures ? null : openStore(env);
      const all = fixtures ? fixturePhotos(fixtureCount(env)) : (await store.photos()).map((row) => ({
        id: row.id,
        w: row.width,
        h: row.height,
        v: row.version,
        mime: row.mime
      }));
      const slice = all.slice(offset, offset + limit);
      const photos = await Promise.all(
        slice.map(async (photo) => ({
          id: photo.id,
          w: photo.w,
          h: photo.h,
          v: photo.v ?? 1,
          k: photo.mime?.startsWith("video/") ? "video" : "image",
          t: await photoToken(env, photo.id)
        }))
      );
      const next = offset + slice.length < all.length ? String(offset + slice.length) : null;
      const state = store ? await store.state() : null;
      return json({
        photos,
        total: all.length,
        nextCursor: next,
        source: fixtures ? "fixtures" : photoSource(env) ?? "drive",
        version: state ? Number(await store.version() || 0) : 1,
        syncing: state ? state.phase === "listing" || state.phase === "changes" : false,
        lastSyncMs: state ? Number(state.lastSyncMs ?? 0) : 0
      });
    }
    if (isMediaPath(path, "/api/video") && (method === "GET" || method === "HEAD")) {
      const id = mediaId(path, "/api/video", url);
      const token = url.searchParams.get("t") ?? "";
      const expected = await photoToken(env, id);
      if (!safeEqual(token, expected)) return json({ error: "unauthorized" }, 401);
      if (photoSource(env) === "fixtures") return json({ error: "not_found" }, 404);
      await ensureIndexed(env, id);
      const range = request.headers.get("range");
      const media = photoSource(env) === "drive" ? await fetchVideo(env, id, range) : await fetchPublicVideo(id, range);
      const headers = {
        "content-type": media.contentType,
        "accept-ranges": "bytes",
        "cache-control": "private, max-age=3600",
        "content-disposition": "inline",
        ...SECURITY_HEADERS
      };
      if (media.contentLength) headers["content-length"] = media.contentLength;
      if (media.contentRange) headers["content-range"] = media.contentRange;
      return new Response(method === "HEAD" ? null : media.body, {
        status: media.status,
        headers
      });
    }
    if (isMediaPath(path, "/api/img") && method === "GET") {
      const id = mediaId(path, "/api/img", url);
      const token = url.searchParams.get("t") ?? "";
      const expected = await photoToken(env, id);
      if (!safeEqual(token, expected)) return json({ error: "unauthorized" }, 401);
      const requested = url.searchParams.get("size");
      const size = requested === "large" ? "large" : requested === "medium" ? "medium" : requested === "micro" ? "micro" : "thumb";
      const version = Math.max(1, Number(url.searchParams.get("v")) || 1);
      if (photoSource(env) === "fixtures") {
        if (!/^fx-\d+$/.test(id)) return json({ error: "not_found" }, 404);
        return new Response(fixtureSvg(id), {
          headers: {
            "content-type": "image/svg+xml; charset=utf-8",
            "cache-control": "private, max-age=86400",
            "content-disposition": "inline",
            ...SECURITY_HEADERS
          }
        });
      }
      await ensureIndexed(env, id);
      const publicMode = photoSource(env) !== "drive";
      const image = publicMode ? await fetchPublicPhoto(id, size, version) : await fetchPhoto(env, id, size, version);
      return new Response(image.body, {
        headers: {
          "content-type": image.contentType,
          // Public listings have no checksum, so they revalidate sooner.
          "cache-control": publicMode ? "private, max-age=1800" : "private, max-age=604800, immutable",
          "content-disposition": "inline",
          ...SECURITY_HEADERS
        }
      });
    }
    return json({ error: "not_found" }, 404);
  } catch (error) {
    if (error instanceof DriveError) {
      console.error("[drive]", error.message);
      return json({ error: "drive_error", message: "The photo library is unavailable right now." }, error.status);
    }
    console.error("[api]", error instanceof Error ? error.message : error);
    return json({ error: "server_error" }, 500);
  }
}

// server/vercel.ts
var MAX_BODY_BYTES = 256 * 1024;
var BACKGROUND_BUDGET_MS = 2e4;
function readBody(req) {
  if (req.method === "GET" || req.method === "HEAD") return Promise.resolve(void 0);
  return new Promise((resolve, reject) => {
    const chunks2 = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks2.push(chunk);
    });
    req.on("end", () => resolve(chunks2.length === 0 ? void 0 : Buffer.concat(chunks2)));
    req.on("error", reject);
  });
}
function requestHeaders(req) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === void 0) continue;
    if (key === "connection" || key === "keep-alive" || key === "transfer-encoding") continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}
function originOf(req) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim();
  const forwardedHost = String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim();
  const host = forwardedHost || req.headers.host || "localhost";
  const local = host.startsWith("localhost") || host.startsWith("127.0.0.1");
  const protocol = forwardedProto || (local ? "http" : "https");
  return `${protocol}://${host}`;
}
function setCookies(response) {
  const fromHeaders = response.headers.getSetCookie?.();
  if (fromHeaders && fromHeaders.length > 0) return fromHeaders;
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}
async function send(req, res, response) {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key === "set-cookie" || key === "content-length") return;
    res.setHeader(key, value);
  });
  const cookies = setCookies(response);
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  if (!response.body || req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(
    response.body
  );
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
  await new Promise((resolve) => {
    res.on("finish", resolve);
    res.on("close", resolve);
  });
}
async function handler(req, res) {
  const background = [];
  try {
    const url = new URL(req.url ?? "/", originOf(req));
    if (!url.pathname.startsWith("/api/")) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const ctx = {
      waitUntil: (task) => {
        background.push(task.catch((error) => console.error("[api:background]", error)));
      }
    };
    const response = await handleRequest(
      new Request(url.toString(), {
        method: req.method,
        headers: requestHeaders(req),
        body: await readBody(req)
      }),
      normalizeEnv(process.env),
      ctx
    );
    await send(req, res, response);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.error("[api]", message);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "server_error", message }));
    } else {
      res.end();
    }
    return;
  }
  if (background.length > 0) {
    await Promise.race([
      Promise.allSettled(background),
      new Promise((resolve) => setTimeout(resolve, BACKGROUND_BUDGET_MS))
    ]);
  }
}
export {
  handler as default
};
