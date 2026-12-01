# STEM OCT S'27

A private universe of the class's photographs and videos. Every moment is a small atom drifting in the
dark; drag, scroll, pinch and zoom through the field, carry an atom wherever you like, and click it to see
it full screen.

There is no sign-in, no menu and nothing to configure on the page — it opens straight into the wall. The
photographs come from a Google Drive folder and the folder is the single source of truth: uploads,
replacements, renames and deletions appear on their own.

It is connected already: the folder is read through its public "anyone with the link" listing, so no key
is needed. Add a service account later for exact change tracking (see below).

---

## What is inside

```
src/
  components/     Gallery (the field), Lightbox, Boot
  gallery/        layout (atom field), camera (pan/zoom/momentum), renderer (WebGL2 + Canvas2D), assets (LRU)
  lib/            API client and shared types
  config.ts       site copy (mark, title)
server/
  api.ts          HTTP routes (visit token, photo list, image proxy, sync triggers)
  auth.ts         HttpOnly visit cookies, per-photo tokens
  drive.ts        Google service-account JWT, folder listing, Changes feed, image proxy
  public-drive.ts public-link folder listing + thumbnail streaming (no key needed)
  sync.ts         live index: resumable crawl + Changes API / re-crawl, sliced background runs
  index-store.ts  Drive file index (D1 in production, in-memory during dev)
  fixtures.ts     local-only placeholder atoms when no folder is configured
worker/index.ts   Cloudflare Worker entry (API + static assets + optional cron)
scripts/          worker bundler, Drive credential check, sync + public-mode verification
```

### How the field works

- **Layout**: atoms are placed on a golden-angle spiral with varied radius and depth, so the wall reads as
  a nebula rather than a grid. Every atom drifts on its own slow sine path — a few pixels over seconds —
  so the field breathes without ever pulling attention.
- **Rendering**: WebGL2 draws only the atoms in view, cropped to perfect circles. Anything off-screen is
  skipped, so thousands of photographs cost the same as a screenful. If WebGL2 is unavailable, a Canvas2D
  renderer takes over automatically.
- **Images and videos**: three sizes (`micro`, `thumb`, `medium`) chosen by on-screen atom size; the
  preview requests `large` only when opened and warms its neighbours. Textures live in an LRU budget
  (~170 MB) and off-screen atoms release theirs. Videos are streamed from `/api/video/:id` with byte
  ranges, so playback starts without downloading the whole file first.
- **Camera**: drag empty space to pan; the **mouse wheel, a trackpad scroll and a pinch all zoom around
  the pointer**, so a small atom can be brought up to any size without opening it. The **−/+ buttons in
  the bottom-right corner** do the same for anyone without a wheel. Zoom is applied immediately rather
  than eased, so it never depends on the animation frame (that loop is paused in a background or
  occluded tab, which used to swallow the gesture). Double-click (or double-tap on a phone) dives in.
  Momentum is frame-rate independent, and the opening view drifts in from the edge of the field.
- **Movable**: dragging a photograph itself lifts it and carries it under the pointer; it stays where it
  is dropped, and the positions are remembered in the visitor's browser. A carried photograph is held
  inside the screen, so it can never be lost off the edge. Videos are atoms too — their atom is a frame
  from the video, and opening one plays it in the same frame.
- **Solid bubbles**: every atom is a disc, and two of them may touch but never share the same space.
  Dragging one into another pushes the other aside, and a pushed one pushes its own neighbours, so a pile
  parts in a single gesture. A pushed photograph keeps the place it was pushed to — the shove is written
  into the same remembered offset a drag writes — and a shove stops at the edge of the field. Nothing
  moves on its own: the slow drift is a sine, so the quiet field is never reorganised.
- **Live**: the client polls the index and folds new, replaced and deleted photographs into the field in
  place, keeping the ones you are looking at exactly where they are.
- **Opening and closing**: the preview grows out of the icon that was clicked (a circle that unrolls into
  the photograph) and, on the way out, shrinks back into the very same icon at its exact size and
  position. It is centre-to-centre, so it never drifts to a screen corner.
- **Phones**: the field is measured against the visual viewport (not the layout viewport that runs behind
  the browser toolbars), pinch and double-tap work, and an open photograph is always fitted inside the
  visible screen, re-fitting when the toolbars slide or the device rotates.

---

## 1. Run it locally

```bash
bun install
cp .env.example .env      # then fill in the Drive values
bun run dev               # http://127.0.0.1:5173
```

`bun run typecheck`, `bun run build` and `bun run test:sync` are available too. The build produces `dist/`
(site) and `dist-worker/index.js` (bundled API worker).

Until Drive is connected the app shows placeholder atoms and a small "Drive not connected" badge, so the
field can be exercised without credentials.

---

## 2. Connect the Google Drive folder

The gallery already reads this folder:

`https://drive.google.com/drive/folders/1pvMrpogrYejMANnQXyERJj2DOWCBz0aq`

There are two ways to connect it. Only `GOOGLE_DRIVE_FOLDER_ID` is needed for either.

**A. The link is shared (current setup, nothing else to do).** With the folder shared as *Anyone with the
link → Viewer*, the backend reads the same listing and thumbnails the Drive folder page uses
(`server/public-drive.ts`). No key, no project, no sign-in. Changes are found by re-reading the folder
every `SYNC_INTERVAL_SECONDS` (25s by default), so an upload appears within a minute without a redeploy.
Only the listing is scraped; photos are streamed through the backend.

**B. A service account (optional, more precise).** With a read-only service account the app uses the
official Drive API and its Changes feed, so only changed files are read and replacements are detected by
checksum. Nothing is ever written, shared or deleted from your Drive.

For option B:

1. **Create a project** in the [Google Cloud Console](https://console.cloud.google.com/) and enable the
   **Google Drive API** (APIs & Services → Library).
2. **Create a service account** (IAM & Admin → Service accounts), then open it and add a **JSON key**
   (Keys → Add key → JSON). Download it.
3. **Share the folder with the service account.** Open the folder in Drive, Share, and add the service
   account's email (something like `archive-reader@your-project.iam.gserviceaccount.com`) as **Viewer**.
   The folder can stay otherwise private — do not make it "anyone with the link".
4. Put the values in `.env` (local) or in **Sites → Secrets** (deployed).

| Variable | What it is |
| --- | --- |
| `GOOGLE_DRIVE_FOLDER_ID` | `1pvMrpogrYejMANnQXyERJj2DOWCBz0aq` (required) |
| `SESSION_SECRET` | Random 48+ byte string used to sign visit cookies and photo tokens (`openssl rand -base64 48`). |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Optional: the whole JSON key on one line, wrapped in quotes. When present, the official API is used instead of the public listing. |

The service account is granted only `https://www.googleapis.com/auth/drive.readonly`. No write, delete
or sharing scope is requested, so a leaked key cannot modify the folder.

Verify the setup before opening the site:

```bash
bun run drive:test
```

It prints the service-account email, how many images were found (subfolders included) and whether a
thumbnail can be fetched. It never prints secrets.

Supported files: JPEG, PNG and WebP. Subfolders are traversed. Formats like HEIC or Google Docs are
skipped, and the same photo uploaded twice is shown once (identical MD5 = duplicate).

---

## 3. Live synchronization

The Drive folder is mirrored continuously.

**The index.** Every supported file is stored in a `photos` table keyed by its Drive file id, with its
name, MD5, dimensions, modification time, parent folder and a per-photo `version`. The version is bumped
whenever the bytes or modification time change, which also busts thumbnail caches (URLs carry `v=`).

**First run and recovery.** A resumable crawl walks the tree breadth-first, 1,000 entries per page, and
records every folder it discovers. It is sliced into small runs (`SYNC_BUDGET` Drive requests each) so no
single HTTP request has to index the whole library. Rows that no longer appear are marked deleted at the
end of the crawl.

**Steady state.** With a service account, the Drive **Changes feed** is read from a saved page token: new
uploads, renames, replacements, deletions, folder deletions and files moved out of the folder — including
deep inside subfolders — so only changed files are processed. If the cursor expires (410) the index is
rebuilt from a fresh crawl. Without a service account, the public listing is re-read periodically and
compared against the index: new files are added, changed thumbnails replace the old ones, and files that
no longer appear are pruned.

**When it runs.** There is no cron binding on Sites, so sync work is triggered by:

- gallery traffic: `GET /api/photos` and `GET /api/photos/status` start a background slice with
  `waitUntil` when the index is older than `SYNC_INTERVAL_SECONDS` (default 25s) or a crawl is unfinished;
- an open tab: the client polls `/api/photos/status` (3s while syncing, 15s otherwise, and immediately on
  tab focus or reconnect) and folds changes into the field;
- an external cron, optionally: `curl -H "Authorization: Bearer $SYNC_TRIGGER_TOKEN" https://your-site/api/sync`
  (`?wait=1` runs the slice inline);
- Drive push notifications, if you have a verified domain: `POST /api/drive/hook` validates the
  `X-Goog-Channel-Token` header against `SYNC_TRIGGER_TOKEN` and syncs on `change`. Google requires a
  verified domain for push registration, which the Sites preview domain cannot provide, so the
  traffic-triggered path above is the practical one there.

A short lease stops two visitors from crawling at the same time, API failures keep the last good index and
are retried on the next tick, and `lastError` is exposed to the client for diagnostics.

**Storage.** The index lives in D1 (binding `DB`). During `vite dev`, or if the binding is missing, the
same store API is backed by in-process memory, so the site still works but re-crawls on a cold start.

---

## 4. Privacy and image protection

- There is **no sign-in and no class code**: the link is the invitation. Every visit is issued a private,
  `HttpOnly`, `SameSite=Lax` cookie automatically, and photographs are only served to requests that carry
  it.
- In public-link mode the Drive folder itself is readable by anyone who has its Drive URL. The website is
  still the only place that shows the collection, and it never sends Drive links to the browser, but the
  folder is not private at the Drive level. Switch to a service account (option B) if you need the folder
  itself locked down.
- Images are streamed through `/api/img/:id` and videos through `/api/video/:id`; both require the visit
  cookie and a per-moment HMAC token.
  Drive file ids are the only identifier; no `drive.google.com` URL is ever rendered and no file name,
  owner or timestamp is sent to the browser.
- The wall is drawn into a canvas — there is no `<img>` for any photograph in the DOM — so "save image
  as", drag-to-desktop and long-press saving have nothing to grab. Right-click, drag and the browser
  save/source shortcuts are blocked, and responses are `Content-Disposition: inline`,
  `Cross-Origin-Resource-Policy: same-origin`, `X-Robots-Tag: noindex, noimageindex`.
- The folder itself stays private; only the service account can read it.
- **These are deterrents, not guarantees.** Anyone with the link can view the gallery, and a determined
  visitor can still take screenshots. No website can prevent that. If you need stronger control, keep the
  link inside the class and rotate `SESSION_SECRET` if it leaks.

---

## 5. Deploy to Freebuff Sites

1. `bun run build` — builds the site and bundles the worker.
2. Add a D1 database under **Sites → Storage** and name the binding **`DB`**. Tables are created by the
   worker on first use, so there is no migration step.
3. Add the secrets under **Sites → Secrets**: `SESSION_SECRET`, `GOOGLE_DRIVE_FOLDER_ID`, and
   `GOOGLE_SERVICE_ACCOUNT_JSON` if you are using the official API. Optionally `SYNC_TRIGGER_TOKEN`,
   `SYNC_INTERVAL_SECONDS`, `SYNC_BUDGET`.
4. Deploy `sites.manifest.json` with Sites (entry `dist-worker/index.js`, assets `./dist`), then re-deploy
   after adding bindings so the worker receives them.
5. Open the site; the field loads by itself. Preview and production each need their own secrets and their
   own D1 database.

`NODE_ENV` is only `development` under `vite dev`, so placeholder atoms can never appear in a deployed
build.

### Vercel

1. Push the repository and import it at **vercel.com → Add New → Project**. Keep the detected framework
   **Vite** (build `npm run build`, output `dist`) — `vercel.json` already states both.
2. That is the whole setup. `api/[route].js` is one Node function and serves `/api/session`,
   `/api/photos`, `/api/img?id=…`, `/api/video?id=…` and `/api/status` with the same Drive code the Worker
   uses. Without it only the page is deployed, every photo request answers with HTML, and the gallery can
   only show its "not available" screen — that is what happened before the function existed.
3. The function is **one self-contained bundle** (`npm run build` regenerates it from `server/vercel.ts`
   with `scripts/build-vercel.mjs`). That shape is deliberate: a TypeScript function that imports
   `../server/*` relies on the host resolving those files, which is what made the first deploy answer
   `FUNCTION_INVOCATION_FAILED`. The routes are flat for the same reason — Vercel's file routing matches
   one segment after `/api`, so the browser asks with `?id=`; the Worker and `vite dev` still accept
   `/api/img/<id>`. `engines.node` is pinned to `22.x`.
4. **Nothing has to be configured.** With no environment variables the function reads the class folder
   from `DEFAULT_DRIVE_FOLDER_ID` in `server/env.ts` and signs visit cookies and photo tokens with a
   built-in secret. To point at another folder or rotate the secret, add `SESSION_SECRET` and
   `GOOGLE_DRIVE_FOLDER_ID` (plus `GOOGLE_SERVICE_ACCOUNT_JSON` for the official API) under
   **Settings → Environment Variables**, then redeploy.
5. Vercel has no D1 binding, so the index lives in the function's memory: each fresh instance reads the
   folder once, inline, on its first request (that first visit is never empty), then keeps it fresh on
   the same interval as everywhere else.
6. Vercel Hobby caps a function response at about 4.5 MB, so an unusually long video cannot be streamed
   through it. Photographs are a few hundred kilobytes each and are unaffected.

---

## 6. Customising

- **Copy**: `src/config.ts` (mark, title, blurb) — the title is the header over the field and the page
  title.
- **Field density**: `SPACING` and `ATOM` in `src/gallery/layout.ts` control how far apart and how large
  the atoms are; `src/gallery/camera.ts` sets how far the opening view zooms out and how far you can dive.
- **Drift**: `amplitude` and the sine speeds in `layout.ts` (`atomX` / `atomY`).
- **Live updates**: `SYNC_INTERVAL_SECONDS` and `SYNC_BUDGET`.

---

## 7. What was verified

- `tsc --noEmit`, `vite build` and the worker bundle complete cleanly.
- The Vercel function (`bun run test:vercel`, 18 checks) is the exact file Vercel runs, checked for being
  one self-contained module with a relative-free import list and a default export, then called the way
  Vercel calls it — a Node request/response pair with **no environment variables at all**: `/api/session`
  answers `configured: true` from the public folder, the very first `/api/photos` request already returns
  the folder's photographs, a photo is proxied as `image/*` with a private cache header, the query route
  and the path route serve the same photo, `/api/status` answers, a forged media token is refused with
  `401`, a request without the visit cookie is refused with `401`, and unknown routes answer JSON `404`.
- Public-link connection (`bun run test:public`, 13 checks): listing parse of image/folder/PDF entries,
  recursive subfolders, HEIC included through Drive thumbnails, rename and replacement detected, deleted
  photos pruned, images streamed at three sizes, and a failing crawl keeping the last good index.
- Live synchronization (`bun run test:sync`, 22 checks against a mock Drive API): recursive crawl with
  pagination and nested folders, duplicate content collapsed, PDFs ignored, an upload made *during* the
  initial crawl still indexed, incremental detection of a new upload, rename, replacement (thumbnail
  version bumped), deletion, a deleted folder removing its photos, a photo moved out of the folder
  disappearing, recovery from an expired Changes cursor, and no folder re-listing on incremental syncs.
  Videos are indexed alongside photographs in both modes.
- Image proxy returns the requested resolution only with the visit cookie + per-photo token, and `401`
  without either; unauthenticated `/api/sync` and `/api/drive/hook` return 401.
- In the browser: the atom field renders (WebGL2, 1,200 atoms), atoms are circles with individual drift,
  drag/zoom/pinch/double-click move the camera, clicking opens the preview at that photograph, Escape
  returns to the same view, the Canvas2D fallback draws, `/api/photos/status` polls with no console
  errors, and the visit cookie is issued automatically with no sign-in.
- The header reads `STEM OCT S'27` over the field, and carries the live count of moments.
- Wheel and trackpad zoom applies synchronously, with no animation frame involved: one wheel gesture
  moved the scale `0.230 → 0.320` and back `0.320 → 0.230` while the tab reported itself hidden, and a
  two-finger pinch on the canvas moved it `0.301 → 0.482`. The −/+ buttons move it `0.482 → 0.651` per
  press, and the zoom is anchored on the pointer (world drift `0, 0` px). Maximum zoom is 7×.
- Opening a photograph now starts exactly on its icon (`translate` and `scale` measured from the atom's
  centre) and closing ends on that same centre at the icon's own size (e.g. ended at `197, 398` at
  `27×27 px` for a `27 px` atom), rather than at a screen corner.
- On a 390×844 viewport the open frame measured `16, 277, 359×269` — fully inside the screen — and a
  photograph dragged far past the edge stayed inside it on screen.
- Bubble physics (`bun run test:collide`, 8 checks): an idle 40-atom field never moves itself over 120
  passes; a photograph carried straight onto another is separated until nothing overlaps, while the
  carried one stays exactly where it was dropped; a pushed bubble pushes the next one as well; and 1,200
  atoms cost `0.56 ms` per collision pass.
- In the browser, dropping one icon onto another on a fresh field (`31.5 px` apart) left them `20.4 px`
  apart — clear of each other, and clear even at the far end of both drifts — with the pushed icon's new
  position saved next to the carried one's.
- Dragging an atom moves it exactly with the pointer (measured 160×70 px for a 160×70 px drag), leaves the
  preview closed, and writes the new position to `localStorage`; empty space still pans the camera.
- `/api/video/:id` streams a byte range end to end (`206 Partial Content`, `content-range`, matching
  `content-length`) through the Drive download adapter, and rejects unknown ids and missing tokens.
- Videos could not be played from the folder because it currently holds only photographs; the moment one
  is uploaded it is listed, indexed and played like the rest, but that path has not been watched
  end-to-end.
- Not verified: a live Google Drive folder (no credentials were provided), the D1 binding itself (no
  database was provisioned), production deployment, and real two-finger gestures on physical hardware.
  Run `bun run drive:test` with your key to confirm Drive access.
