import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera } from '../gallery/camera';
import { atomAt, atomX, atomY, buildUniverse, collide } from '../gallery/layout';
import { createRenderer, type Renderer } from '../gallery/renderer';
import type { Photo, PhotoSource, Rect } from '../lib/types';
import { SITE } from '../config';
import { Lightbox } from './Lightbox';

const MAX_VELOCITY = 4200;
const SEED_KEY = 'stem.field.seed.v1';
const OFFSET_KEY = 'stem.field.offsets.v1';

/** The field keeps its shape between visits. */
function loadSeed(): number {
  try {
    const raw = localStorage.getItem(SEED_KEY);
    const value = Number(raw);
    if (raw && Number.isFinite(value)) return value >>> 0;
    const seed = Math.floor(Math.random() * 2 ** 31);
    localStorage.setItem(SEED_KEY, String(seed));
    return seed;
  } catch {
    return Math.floor(Math.random() * 2 ** 31);
  }
}

/** Photographs a visitor has carried somewhere keep that place. */
function loadOffsets(): Map<string, [number, number]> {
  const map = new Map<string, [number, number]>();
  try {
    const raw = localStorage.getItem(OFFSET_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [id, value] of Object.entries(parsed)) {
      if (Array.isArray(value) && value.length === 2) {
        const x = Number(value[0]);
        const y = Number(value[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) map.set(id, [x, y]);
      }
    }
  } catch {
    /* a blocked localStorage only costs persistence */
  }
  return map;
}

interface GalleryProps {
  photos: Photo[];
  source: PhotoSource;
  syncing: boolean;
  /** Photographs that arrived from Drive during this visit. */
  arrival: number;
}

export function Gallery({ photos, syncing, arrival }: GalleryProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const cameraRef = useRef<Camera | null>(null);
  // Draws one frame at once. The animation loop is paused in a hidden tab, so
  // direct interactions repaint themselves instead of waiting for it.
  const paintRef = useRef<(() => void) | null>(null);
  /** The bubble currently held by the pointer, if any: it cannot be pushed. */
  const carriedRef = useRef(-1);
  const hoverRef = useRef(-1);
  const nowRef = useRef(0);
  const fadeRef = useRef({ start: 0, duration: 1100 });
  const seedRef = useRef<number>(loadSeed());
  const offsetsRef = useRef<Map<string, [number, number]>>(loadOffsets());
  const photosRef = useRef(photos);
  photosRef.current = photos;

  const [lightboxId, setLightboxId] = useState<string | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  const layout = useMemo(() => {
    const built = buildUniverse(photos.length, seedRef.current);
    photos.forEach((photo, index) => {
      const saved = offsetsRef.current.get(photo.id);
      if (saved) {
        built.ox[index] = saved[0];
        built.oy[index] = saved[1];
      }
    });
    return built;
  }, [photos]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // The preview follows the photograph itself, not its index, so photographs
  // arriving from Drive never swap the picture that is open.
  const lightbox = lightboxId ? photos.findIndex((photo) => photo.id === lightboxId) : -1;
  useEffect(() => {
    if (lightboxId && lightbox === -1) setLightboxId(null);
  }, [lightboxId, lightbox]);

  useEffect(() => {
    rendererRef.current?.setData(photos, layout);
    cameraRef.current?.setWorld(layout.width, layout.height);
  }, [photos, layout]);

  const zoomBy = useCallback((factor: number) => {
    const camera = cameraRef.current;
    if (!camera) return;
    camera.zoomTo(camera.scale * factor, camera.vw / 2, camera.vh / 2);
    paintRef.current?.();
  }, []);

  const originFor = useCallback((index: number): Rect | null => {
    const renderer = rendererRef.current;
    const camera = cameraRef.current;
    if (!renderer || !camera) return null;
    return renderer.screenRect(index, camera, performance.now());
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;

    let renderer: Renderer;
    try {
      renderer = createRenderer(canvas);
    } catch {
      setFatal('This browser cannot display the gallery. Try a recent version of Chrome, Safari or Firefox.');
      return;
    }
    rendererRef.current = renderer;

    const camera = new Camera(layoutRef.current.width, layoutRef.current.height);
    cameraRef.current = camera;
    renderer.setData(photosRef.current, layoutRef.current);

    const paint = () => {
      nowRef.current = performance.now();
      // Bubbles collide on the spot too, so a carried one shoves its neighbours
      // even when the animation frame is paused in a hidden tab.
      for (let pass = 0; pass < 3; pass += 1) {
        collide(layoutRef.current, carriedRef.current);
      }
      renderer.render(camera, hoverRef.current, 1, nowRef.current);
    };
    paintRef.current = paint;

    if (import.meta.env.DEV) {
      (window as unknown as { __archive?: unknown }).__archive = { camera, renderer, layoutRef };
    }

    let initialized = false;
    const resize = () => {
      // On a phone the layout viewport extends behind the browser toolbars, so
      // the field is sized to what is actually visible instead.
      const visual = window.visualViewport;
      const width = Math.round(visual?.width ?? wrap.clientWidth);
      const height = Math.round(visual?.height ?? wrap.clientHeight);
      if (width === 0 || height === 0) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      renderer.resize(width, height, dpr);
      camera.setViewport(width, height);
      if (!initialized) {
        initialized = true;
        camera.intro();
        fadeRef.current.start = performance.now();
      }
    };
    resize();

    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);

    const pointers = new Map<number, { x: number; y: number }>();
    let drag: {
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      moved: boolean;
    } | null = null;
    let pinch: { distance: number; scale: number } | null = null;
    let carry: {
      index: number;
      originX: number;
      originY: number;
      worldX: number;
      worldY: number;
      moved: boolean;
    } | null = null;
    let velocity = { x: 0, y: 0 };
    let lastMove = performance.now();
    let clickTimer = 0;
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const openPhoto = (index: number) => {
      const photo = photosRef.current[index];
      if (!photo) return;
      window.clearTimeout(clickTimer);
      clickTimer = window.setTimeout(() => setLightboxId(photo.id), 200);
    };

    // A carried atom can never be dropped outside the screen, so it can always
    // be found and picked up again.
    const keepOnScreen = (index: number) => {
      const field = layoutRef.current;
      const now = nowRef.current;
      const radius = field.radius[index] * camera.scale;
      const sx = (atomX(field, index, now) - camera.cx) * camera.scale + camera.vw / 2;
      const sy = (atomY(field, index, now) - camera.cy) * camera.scale + camera.vh / 2;
      const margin = Math.max(16, Math.min(radius * 0.6, 52));
      const tx = Math.min(Math.max(sx, margin), camera.vw - margin);
      const ty = Math.min(Math.max(sy, margin), camera.vh - margin);
      if (tx !== sx) field.ox[index] += (tx - sx) / camera.scale;
      if (ty !== sy) field.oy[index] += (ty - sy) / camera.scale;
    };

    // One tap opens a photograph; a quick second tap zooms the field instead.
    const handleTap = (x: number, y: number) => {
      const now = performance.now();
      const doubleTap =
        now - lastTapAt < 340 && Math.hypot(x - lastTapX, y - lastTapY) < 44;
      lastTapAt = doubleTap ? 0 : now;
      lastTapX = x;
      lastTapY = y;
      if (doubleTap) {
        window.clearTimeout(clickTimer);
        camera.animateZoom(2.2, x, y, 420);
        return;
      }
      openPhoto(indexAt(x, y));
    };

    const saveOffsets = () => {
      const field = layoutRef.current;
      const list = photosRef.current;
      const out: Record<string, [number, number]> = {};
      for (let i = 0; i < field.n; i += 1) {
        const photo = list[i];
        if (!photo) continue;
        if (field.ox[i] === 0 && field.oy[i] === 0) continue;
        out[photo.id] = [Math.round(field.ox[i]), Math.round(field.oy[i])];
      }
      offsetsRef.current = new Map(
        Object.entries(out).map(([id, value]) => [id, value] as [string, [number, number]]),
      );
      try {
        localStorage.setItem(OFFSET_KEY, JSON.stringify(out));
      } catch {
        /* a blocked localStorage only costs persistence */
      }
    };

    const position = (event: { clientX: number; clientY: number }) => {
      const bounds = canvas.getBoundingClientRect();
      return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    };

    const indexAt = (x: number, y: number) => {
      const world = camera.screenToWorld(x, y);
      return atomAt(layoutRef.current, world.x, world.y, nowRef.current);
    };

    const onPointerDown = (event: PointerEvent) => {
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        /* capture is best-effort; dragging still works without it */
      }
      pointers.set(event.pointerId, position(event));
      camera.stop();

      if (pointers.size === 1) {
        const point = position(event);
        drag = {
          startX: point.x,
          startY: point.y,
          lastX: point.x,
          lastY: point.y,
          moved: false,
        };
        velocity = { x: 0, y: 0 };
        lastMove = performance.now();

        // A photograph can be lifted and carried; empty space still pans.
        const hit = indexAt(point.x, point.y);
        if (hit >= 0) {
          const world = camera.screenToWorld(point.x, point.y);
          carry = {
            index: hit,
            originX: layoutRef.current.ox[hit],
            originY: layoutRef.current.oy[hit],
            worldX: world.x,
            worldY: world.y,
            moved: false,
          };
          carriedRef.current = hit;
          hoverRef.current = hit;
        }
      } else if (pointers.size === 2) {
        drag = null;
        const [a, b] = [...pointers.values()];
        pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), scale: camera.scale };
      }
      canvas.classList.add('is-dragging');
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!pointers.has(event.pointerId)) {
        const point = position(event);
        const index = indexAt(point.x, point.y);
        if (index !== hoverRef.current) hoverRef.current = index;
        canvas.style.cursor = index >= 0 ? 'pointer' : 'grab';
        return;
      }

      const point = position(event);
      pointers.set(event.pointerId, point);

      if (pointers.size === 2 && pinch) {
        const [a, b] = [...pointers.values()];
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        camera.zoomTo(pinch.scale * (distance / Math.max(1, pinch.distance)), midX, midY);
        paint();
        hoverRef.current = -1;
        return;
      }

      if (pointers.size === 1 && drag) {
        if (carry) {
          const world = camera.screenToWorld(point.x, point.y);
          const field = layoutRef.current;
          field.ox[carry.index] = carry.originX + (world.x - carry.worldX);
          field.oy[carry.index] = carry.originY + (world.y - carry.worldY);
          keepOnScreen(carry.index);
          if (Math.hypot(point.x - drag.startX, point.y - drag.startY) > 3) {
            carry.moved = true;
            drag.moved = true;
          }
          // Collide with whatever it is pressed into, then draw at once.
          paint();
          hoverRef.current = carry.index;
          canvas.style.cursor = 'grabbing';
          return;
        }

        const dx = point.x - drag.lastX;
        const dy = point.y - drag.lastY;
        const now = performance.now();
        const dt = Math.max(8, now - lastMove) / 1000;
        camera.pan(dx, dy);
        paint();
        velocity = { x: -dx / camera.scale / dt, y: -dy / camera.scale / dt };
        lastMove = now;
        if (Math.hypot(point.x - drag.startX, point.y - drag.startY) > 6) drag.moved = true;
        drag.lastX = point.x;
        drag.lastY = point.y;
        hoverRef.current = -1;
        canvas.style.cursor = 'grabbing';
      }
    };

    const endPointer = (event: PointerEvent) => {
      const wasDrag = drag;
      pointers.delete(event.pointerId);

      if (pointers.size === 0) {
        canvas.classList.remove('is-dragging');
        canvas.style.cursor = 'grab';
        if (carry) {
          const carried = carry;
          carry = null;
          carriedRef.current = -1;
          if (carried.moved) saveOffsets();
          else {
            const point = position(event);
            handleTap(point.x, point.y);
          }
        } else if (wasDrag && !wasDrag.moved) {
          const point = position(event);
          handleTap(point.x, point.y);
        } else if (wasDrag && wasDrag.moved) {
          camera.setVelocity(
            Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, velocity.x)),
            Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, velocity.y)),
          );
        }
        drag = null;
        pinch = null;
        carry = null;
        carriedRef.current = -1;
      } else if (pointers.size === 1) {
        const [point] = [...pointers.values()];
        drag = {
          startX: point.x,
          startY: point.y,
          lastX: point.x,
          lastY: point.y,
          moved: true,
        };
        pinch = null;
        carry = null;
      }
    };

    const onPointerLeave = () => {
      if (pointers.size === 0) {
        hoverRef.current = -1;
        canvas.style.cursor = 'grab';
      }
    };

    // The wheel and the trackpad both zoom, around the pointer, so a small
    // photograph can be brought close without opening it. A pinch arrives as
    // ctrl+wheel with tiny deltas and is given a finer step.
    //
    // The zoom is applied immediately rather than tweened: a tween is advanced by
    // the animation frame, and that loop is paused whenever the browser decides
    // the tab is not visible, which would swallow the gesture entirely.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = position(event);
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      const unit = event.ctrlKey || event.metaKey ? 0.006 : 0.0022;
      camera.zoomTo(camera.scale * Math.exp(-delta * unit), point.x, point.y);
      paint();
    };

    const onDoubleClick = (event: MouseEvent) => {
      window.clearTimeout(clickTimer);
      const point = position(event);
      camera.animateZoom(2.3, point.x, point.y, 560);
    };

    const onContextMenu = (event: Event) => event.preventDefault();
    const onDragStart = (event: Event) => event.preventDefault();
    // Saving the page or a canvas is blocked; the images themselves only exist
    // as short-lived, cookie-bound proxy responses.
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && ['s', 'S', 'u', 'U'].includes(event.key)) {
        event.preventDefault();
      }
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);
    canvas.addEventListener('pointerleave', onPointerLeave);
    // On the wrapper, so a wheel anywhere over the field zooms even if a small
    // overlay happens to be under the pointer.
    wrap.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDoubleClick);
    canvas.addEventListener('contextmenu', onContextMenu);
    canvas.addEventListener('dragstart', onDragStart);
    window.addEventListener('keydown', onKeyDown);

    let raf = 0;
    let lastFrame = performance.now();
    const frame = (now: number) => {
      const dt = Math.min(0.064, Math.max(0, (now - lastFrame) / 1000));
      lastFrame = now;
      nowRef.current = now;
      camera.update(now, dt);
      collide(layoutRef.current, carriedRef.current);

      const fade = fadeRef.current;
      let opacity = 1;
      if (fade.start > 0) {
        const t = Math.min(1, (now - fade.start) / fade.duration);
        const eased = 1 - (1 - t) ** 3;
        opacity = eased;
        if (t >= 1) fade.start = 0;
      }

      if (!document.hidden) renderer.render(camera, hoverRef.current, opacity, now);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);

    // `requestAnimationFrame` pauses in background tabs. This slow tick keeps
    // thumbnails arriving so the field is already full when it is looked at again.
    const backgroundTick = window.setInterval(() => {
      if (!document.hidden) return;
      const now = performance.now();
      // A push dropped just before the tab went quiet still finishes separating.
      for (let pass = 0; pass < 4; pass += 1) {
        collide(layoutRef.current, carriedRef.current);
      }
      renderer.render(camera, hoverRef.current, 1, now);
    }, 400);

    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(backgroundTick);
      window.clearTimeout(clickTimer);
      observer.disconnect();
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', endPointer);
      canvas.removeEventListener('pointercancel', endPointer);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      wrap.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDoubleClick);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('dragstart', onDragStart);
      window.removeEventListener('keydown', onKeyDown);
      renderer.dispose();
      rendererRef.current = null;
      cameraRef.current = null;
      paintRef.current = null;
    };
    // The renderer and camera live for the lifetime of the mounted gallery.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (fatal) {
    return (
      <main className="fatal">
        <p>{fatal}</p>
      </main>
    );
  }

  return (
    <div
      className={`gallery${lightbox >= 0 ? ' is-previewing' : ''}`}
      ref={wrapRef}
      onContextMenu={(event) => event.preventDefault()}
    >
      <canvas ref={canvasRef} className="gallery__canvas" aria-label="Our photographs" />

      <header className="gallery__header">
        <div className="gallery__eyebrow">
          <span className="mark__dot" />
          {SITE.mark}
        </div>
        <h1 className="gallery__title">{SITE.title}</h1>
        <p className="gallery__meta">
          {photos.length.toLocaleString()} {photos.length === 1 ? 'memory' : 'memories'}
        </p>
      </header>

      <div className="gallery__nebula" aria-hidden="true" />
      <div className="gallery__vignette" aria-hidden="true" />
      <div className="gallery__grain" aria-hidden="true" />

      {syncing && (
        <div className="sync-pill" role="status">
          <span className="sync-pill__dot" />
          Syncing
        </div>
      )}

      {arrival > 0 && (
        <div className="arrival-pill" role="status">
          +{arrival} new photograph{arrival === 1 ? '' : 's'}
        </div>
      )}

      <div className="zoom" role="group" aria-label="Zoom the field">
        <button
          type="button"
          className="zoom__button"
          onClick={() => zoomBy(1 / 1.35)}
          aria-label="Zoom out"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8h9" />
          </svg>
        </button>
        <button
          type="button"
          className="zoom__button"
          onClick={() => zoomBy(1.35)}
          aria-label="Zoom in"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3.5v9M3.5 8h9" />
          </svg>
        </button>
      </div>

      {lightbox >= 0 && (
        <Lightbox
          photos={photos}
          index={lightbox}
          originFor={originFor}
          onChange={(next) => {
            const photo = photos[next];
            if (photo) setLightboxId(photo.id);
          }}
          onClose={() => setLightboxId(null)}
        />
      )}
    </div>
  );
}
