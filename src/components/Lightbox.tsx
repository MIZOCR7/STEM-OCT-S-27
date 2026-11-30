import { useCallback, useEffect, useRef, useState } from 'react';
import { photoUrl, videoUrl } from '../lib/api';
import type { Photo, Rect } from '../lib/types';
import { IconChevronLeft, IconChevronRight, IconClose } from './icons';

interface LightboxProps {
  photos: Photo[];
  index: number;
  originFor: (index: number) => Rect | null;
  onChange: (index: number) => void;
  onClose: () => void;
}

function containRect(photo: Photo, width: number, height: number): Rect {
  const aspect =
    photo.w > 0 && photo.h > 0 ? photo.w / photo.h : photo.k === 'video' ? 16 / 9 : 1;
  return frameRect(aspect, width, height);
}

/** The part of the screen actually visible, even with mobile toolbars showing. */
function viewport(): { w: number; h: number } {
  const vv = window.visualViewport;
  return { w: vv?.width ?? window.innerWidth, h: vv?.height ?? window.innerHeight };
}

function frameRect(aspect: number, width: number, height: number): Rect {
  const safe = aspect > 0.05 && Number.isFinite(aspect) ? aspect : 1;
  const compact = width < 700;
  const maxW = Math.min(width * (compact ? 0.92 : 0.88), 1680);
  // Leave room for the close button, the arrows and the counter on a phone.
  const maxH = height * (compact ? 0.72 : 0.84);
  let w = maxW;
  let h = w / safe;
  if (h > maxH) {
    h = maxH;
    w = h * safe;
  }
  return {
    x: Math.max(0, (width - w) / 2),
    y: Math.max(10, (height - h) / 2 - height * 0.012),
    w,
    h,
  };
}

const OPEN_EASE = 'cubic-bezier(.16,1,.3,1)';

export function Lightbox({ photos, index, originFor, onChange, onClose }: LightboxProps) {
  const photo = photos[index];
  const isVideo = photo.k === 'video';
  const [target, setTarget] = useState<Rect>(() => {
    const vp = viewport();
    return containRect(photo, vp.w, vp.h);
  });
  const [loaded, setLoaded] = useState(false);
  const [leaving, setLeaving] = useState<{ photo: Photo; dir: number } | null>(null);

  const frameRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const previousPhoto = useRef<Photo>(photo);
  const directionRef = useRef(1);
  const pointerStart = useRef<{ x: number; y: number; time: number } | null>(null);
  const drag = useRef<{ x: number; y: number; dx: number; dy: number; mode: '' | 'x' | 'y' } | null>(
    null,
  );

  // A photograph can finish decoding before React attaches onLoad.
  useEffect(() => {
    setLoaded(false);
    const vp = viewport();
    setTarget(containRect(photo, vp.w, vp.h));
    const image = imageRef.current;
    if (image?.complete && image.naturalWidth > 0) {
      setLoaded(true);
      setTarget(frameRect(image.naturalWidth / image.naturalHeight, vp.w, vp.h));
    }
  }, [photo]);

  // Crossfade the outgoing photograph out of the frame while the new one drifts in.
  useEffect(() => {
    const outgoing = previousPhoto.current;
    if (outgoing && outgoing.id !== photo.id) {
      setLeaving({ photo: outgoing, dir: directionRef.current });
      const timer = window.setTimeout(() => setLeaving(null), 640);
      previousPhoto.current = photo;
      return () => window.clearTimeout(timer);
    }
    previousPhoto.current = photo;
    return undefined;
  }, [photo]);

  useEffect(() => {
    const onResize = () => {
      const vp = viewport();
      setTarget(containRect(photo, vp.w, vp.h));
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      vv?.removeEventListener('resize', onResize);
    };
  }, [photo]);

  // Grow the frame out of the atom that was clicked: it starts as a circle and
  // settles into a rounded rectangle.
  useEffect(() => {
    const frame = frameRef.current;
    const origin = originFor(index);
    if (frame && origin) {
      // Centre-to-centre, so the frame grows out of the icon itself rather than
      // appearing offset by half its own width.
      const dx = origin.x + origin.w / 2 - (target.x + target.w / 2);
      const dy = origin.y + origin.h / 2 - (target.y + target.h / 2);
      frame.animate(
        [
          {
            transform: `translate(${dx}px, ${dy}px) scale(${origin.w / target.w}, ${origin.h / target.h})`,
            borderRadius: '50%',
            opacity: 0.55,
            filter: 'blur(3px)',
          },
          { transform: 'translate(0, 0) scale(1, 1)', borderRadius: '10px', opacity: 1, filter: 'blur(0px)' },
        ],
        { duration: 700, easing: OPEN_EASE, fill: 'both' },
      );
    }
    backdropRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 420,
      easing: 'ease-out',
      fill: 'both',
    });
    // Opening transition only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Warm the neighbours so a swipe never waits for a download.
  useEffect(() => {
    const total = photos.length;
    if (total < 2) return;
    for (const offset of [1, -1]) {
      const neighbour = photos[(index + offset + total) % total];
      if (!neighbour) continue;
      const image = new Image();
      image.src = photoUrl(neighbour, 'large');
    }
  }, [index, photos]);

  const go = useCallback(
    (delta: number) => {
      if (photos.length < 2) return;
      directionRef.current = delta;
      setLeaving(null);
      onChange((index + delta + photos.length) % photos.length);
    },
    [index, onChange, photos.length],
  );

  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;

    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      onClose();
    };
    const fallback = window.setTimeout(finish, 460);

    const frame = frameRef.current;
    if (frame) frame.style.transform = 'none';
    const origin = originFor(index);
    backdropRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 320,
      easing: 'ease-in',
      fill: 'forwards',
    });

    if (frame && origin) {
      const dx = origin.x + origin.w / 2 - (target.x + target.w / 2);
      const dy = origin.y + origin.h / 2 - (target.y + target.h / 2);
      const animation = frame.animate(
        [
          { transform: 'translate(0, 0) scale(1, 1)', opacity: 1, borderRadius: '10px', filter: 'blur(0px)' },
          {
            transform: `translate(${dx}px, ${dy}px) scale(${origin.w / target.w}, ${origin.h / target.h})`,
            opacity: 0.35,
            borderRadius: '50%',
            filter: 'blur(2px)',
          },
        ],
        { duration: 420, easing: 'cubic-bezier(.4,0,.72,1)', fill: 'both' },
      );
      animation.onfinish = () => {
        window.clearTimeout(fallback);
        finish();
      };
      animation.oncancel = () => {
        window.clearTimeout(fallback);
        finish();
      };
      return;
    }

    window.setTimeout(() => {
      window.clearTimeout(fallback);
      finish();
    }, 220);
  }, [index, onClose, originFor, target.h, target.w, target.x, target.y]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'ArrowRight' || event.key === ' ') {
        event.preventDefault();
        go(1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        go(-1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, go]);

  // Wheel / trackpad scrubbing between photographs.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let total = 0;
    let last = 0;
    let lockedUntil = 0;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const now = performance.now();
      total += event.deltaY + event.deltaX;
      if (now < lockedUntil || now - last > 240) {
        total = event.deltaY + event.deltaX;
      }
      last = now;
      if (now < lockedUntil || Math.abs(total) < 48) return;
      lockedUntil = now + 420;
      total = 0;
      go(Math.sign(event.deltaY + event.deltaX) || 1);
    };

    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [go]);

  const resetFrame = () => {
    const frame = frameRef.current;
    if (!frame) return;
    frame.animate([{ transform: frame.style.transform || 'none' }, { transform: 'none' }], {
      duration: 380,
      easing: OPEN_EASE,
    });
    frame.style.transform = 'none';
    if (backdropRef.current) {
      backdropRef.current.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 280,
        easing: 'ease-out',
      });
    }
  };

  return (
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`Photograph ${index + 1} of ${photos.length}`}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="lightbox__backdrop" ref={backdropRef} />
      <div
        className="lightbox__stage"
        ref={stageRef}
        onPointerDown={(event) => {
          if (closing.current) return;
          pointerStart.current = { x: event.clientX, y: event.clientY, time: performance.now() };
          drag.current = null;
        }}
        onPointerMove={(event) => {
          const start = pointerStart.current;
          if (!start || closing.current) return;
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          if (!drag.current) {
            if (Math.hypot(dx, dy) < 12) return;
            drag.current = { x: start.x, y: start.y, dx, dy, mode: Math.abs(dx) > Math.abs(dy) ? 'x' : 'y' };
          }
          const state = drag.current;
          state.dx = dx;
          state.dy = dy;
          const frame = frameRef.current;
          if (!frame) return;

          if (state.mode === 'x') {
            frame.style.transform = `translate(${dx * 0.42}px, 0) scale(0.99)`;
          } else {
            const pull = Math.min(1, Math.abs(dy) / 900);
            frame.style.transform = `translate(0, ${dy * 0.85}px) scale(${1 - pull * 0.12})`;
            if (backdropRef.current) {
              backdropRef.current.style.opacity = String(1 - Math.min(0.62, Math.abs(dy) / 520));
            }
          }
        }}
        onPointerUp={(event) => {
          const start = pointerStart.current;
          const state = drag.current;
          pointerStart.current = null;
          drag.current = null;
          if (!start) return;

          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          const elapsed = Math.max(1, performance.now() - start.time);
          const velocityX = dx / elapsed;

          if (state?.mode === 'x' && (Math.abs(dx) > 56 || Math.abs(velocityX) > 0.45)) {
            go(dx < 0 ? 1 : -1);
            resetFrame();
            return;
          }
          if (state?.mode === 'y' && (Math.abs(dy) > 110 || Math.abs(dy) / elapsed > 0.7)) {
            close();
            return;
          }
          if (state) resetFrame();
          else if (Math.abs(dx) < 6 && Math.abs(dy) < 6 && event.target === stageRef.current) {
            close();
          }
        }}
        onPointerCancel={() => {
          pointerStart.current = null;
          drag.current = null;
          resetFrame();
        }}
      >
        <div
          className="lightbox__frame"
          ref={frameRef}
          style={{ left: target.x, top: target.y, width: target.w, height: target.h }}
        >
          {leaving && (
            <img
              className={`lightbox__ghost${leaving.dir > 0 ? ' is-left' : ' is-right'}`}
              src={photoUrl(leaving.photo, 'large')}
              alt=""
              aria-hidden="true"
              draggable={false}
            />
          )}
          <img
            className={`lightbox__thumb${loaded ? ' is-hidden' : ''}`}
            src={photoUrl(photo, 'thumb')}
            alt=""
            aria-hidden="true"
            draggable={false}
            decoding="async"
          />
          {isVideo ? (
            <video
              key={photo.id}
              className={`lightbox__image is-video${loaded ? ' is-loaded' : ''} ${directionRef.current > 0 ? 'is-right' : 'is-left'}`}
              src={videoUrl(photo)}
              poster={photoUrl(photo, 'large')}
              controls
              autoPlay
              playsInline
              preload="metadata"
              onLoadedMetadata={(event) => {
                setLoaded(true);
                const video = event.currentTarget;
                if (video.videoWidth > 0 && video.videoHeight > 0) {
                  const vp = viewport();
                  setTarget(frameRect(video.videoWidth / video.videoHeight, vp.w, vp.h));
                }
              }}
              onLoadedData={() => setLoaded(true)}
            />
          ) : (
            <img
              key={photo.id}
              ref={imageRef}
              className={`lightbox__image${loaded ? ' is-loaded' : ''} ${directionRef.current > 0 ? 'is-right' : 'is-left'}`}
              src={photoUrl(photo, 'large')}
              alt=""
              draggable={false}
              decoding="async"
              onLoad={(event) => {
                setLoaded(true);
                const image = event.currentTarget;
                if (image.naturalWidth > 0 && image.naturalHeight > 0) {
                  const vp = viewport();
                  setTarget(frameRect(image.naturalWidth / image.naturalHeight, vp.w, vp.h));
                }
              }}
              onError={() => setLoaded(false)}
            />
          )}
        </div>
      </div>

      <button type="button" className="lightbox__close" onClick={close} aria-label="Close preview">
        <IconClose />
      </button>

      {photos.length > 1 && (
        <>
          <button
            type="button"
            className="lightbox__nav lightbox__nav--prev"
            onClick={() => go(-1)}
            aria-label="Previous photograph"
          >
            <IconChevronLeft />
          </button>
          <button
            type="button"
            className="lightbox__nav lightbox__nav--next"
            onClick={() => go(1)}
            aria-label="Next photograph"
          >
            <IconChevronRight />
          </button>
        </>
      )}

      <div className="lightbox__counter" key={index} aria-live="polite">
        {String(index + 1).padStart(3, '0')}
        <span> / {photos.length.toLocaleString()}</span>
      </div>
    </div>
  );
}
