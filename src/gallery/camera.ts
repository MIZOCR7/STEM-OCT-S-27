const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

interface Tween {
  fromCx: number;
  fromCy: number;
  fromScale: number;
  cx: number;
  cy: number;
  scale: number;
  start: number;
  duration: number;
}

export class Camera {
  cx: number;
  cy: number;
  scale = 1;
  vx = 0;
  vy = 0;
  vw = 1;
  vh = 1;
  minScale = 0.04;
  maxScale = 4.6;
  defaultScale = 1;

  private tween: Tween | null = null;
  private worldW: number;
  private worldH: number;
  private touched = false;

  constructor(worldW: number, worldH: number) {
    this.worldW = Math.max(1, worldW);
    this.worldH = Math.max(1, worldH);
    this.cx = this.worldW / 2;
    this.cy = this.worldH / 2;
  }

  /** The field grows or shrinks when photographs arrive or leave. */
  setWorld(worldW: number, worldH: number): void {
    this.worldW = Math.max(1, worldW);
    this.worldH = Math.max(1, worldH);
    this.recomputeLimits();
    this.clamp();
  }

  setViewport(width: number, height: number): void {
    this.vw = Math.max(1, width);
    this.vh = Math.max(1, height);
    this.recomputeLimits();
    if (!this.touched) {
      this.cx = this.worldW / 2;
      this.cy = this.worldH / 2;
      this.scale = this.defaultScale;
    }
    this.scale = clamp(this.scale, this.minScale, this.maxScale);
    this.clamp();
  }

  private recomputeLimits(): void {
    const fit = Math.min(this.vw / this.worldW, this.vh / this.worldH);
    this.minScale = Math.max(0.012, fit * 0.6);
    // Open close enough that each atom is a readable little photograph, with the
    // rest of the universe spreading past the edges.
    this.defaultScale = clamp(fit * 1.45, this.minScale, 2.2);
  }

  get defaultCenter(): { x: number; y: number } {
    return { x: this.worldW / 2, y: this.worldH / 2 };
  }

  home(): void {
    this.cx = this.worldW / 2;
    this.cy = this.worldH / 2;
    this.scale = this.defaultScale;
    this.tween = null;
    this.vx = 0;
    this.vy = 0;
    this.clamp();
  }

  /** A slow drift in from the edge of the field when the gallery opens. */
  intro(): void {
    const centre = this.defaultCenter;
    this.cx = centre.x;
    this.cy = centre.y;
    this.scale = this.minScale;
    this.tween = null;
    this.vx = 0;
    this.vy = 0;
    this.flyTo(centre.x, centre.y, this.defaultScale, 1600);
  }

  pan(dxScreen: number, dyScreen: number): void {
    this.touched = true;
    this.tween = null;
    this.cx -= dxScreen / this.scale;
    this.cy -= dyScreen / this.scale;
    this.clamp();
  }

  setVelocity(vx: number, vy: number): void {
    this.vx = vx;
    this.vy = vy;
  }

  stop(): void {
    this.vx = 0;
    this.vy = 0;
    this.tween = null;
  }

  screenToWorld(x: number, y: number): { x: number; y: number } {
    return {
      x: this.cx + (x - this.vw / 2) / this.scale,
      y: this.cy + (y - this.vh / 2) / this.scale,
    };
  }

  worldToScreen(x: number, y: number): { x: number; y: number } {
    return {
      x: (x - this.cx) * this.scale + this.vw / 2,
      y: (y - this.cy) * this.scale + this.vh / 2,
    };
  }

  zoomTo(scale: number, screenX: number, screenY: number): void {
    this.touched = true;
    this.tween = null;
    const before = this.screenToWorld(screenX, screenY);
    this.scale = clamp(scale, this.minScale, this.maxScale);
    this.cx = before.x - (screenX - this.vw / 2) / this.scale;
    this.cy = before.y - (screenY - this.vh / 2) / this.scale;
    this.clamp();
  }

  animateZoom(factor: number, screenX: number, screenY: number, duration = 240): void {
    this.touched = true;
    const before = this.screenToWorld(screenX, screenY);
    const scale = clamp(this.scale * factor, this.minScale, this.maxScale);
    this.flyTo(
      before.x - (screenX - this.vw / 2) / scale,
      before.y - (screenY - this.vh / 2) / scale,
      scale,
      duration,
    );
  }

  flyTo(cx: number, cy: number, scale: number, duration = 600): void {
    this.touched = true;
    this.vx = 0;
    this.vy = 0;
    this.tween = {
      fromCx: this.cx,
      fromCy: this.cy,
      fromScale: this.scale,
      cx,
      cy,
      scale: clamp(scale, this.minScale, this.maxScale),
      start: performance.now(),
      duration,
    };
  }

  update(now: number, dt = 0.016): boolean {
    if (this.tween) {
      const t = clamp((now - this.tween.start) / Math.max(1, this.tween.duration), 0, 1);
      const eased = easeInOutCubic(t);
      this.cx = this.tween.fromCx + (this.tween.cx - this.tween.fromCx) * eased;
      this.cy = this.tween.fromCy + (this.tween.cy - this.tween.fromCy) * eased;
      this.scale = this.tween.fromScale + (this.tween.scale - this.tween.fromScale) * eased;
      if (t >= 1) this.tween = null;
      this.clamp();
      return this.tween !== null;
    }

    if (Math.abs(this.vx) > 12 || Math.abs(this.vy) > 12) {
      this.cx += this.vx * dt;
      this.cy += this.vy * dt;
      const friction = Math.exp(-6 * dt);
      this.vx *= friction;
      this.vy *= friction;
      this.clamp();
      return true;
    }

    this.vx = 0;
    this.vy = 0;
    return false;
  }

  private clamp(): void {
    const halfW = this.vw / (2 * this.scale);
    const halfH = this.vh / (2 * this.scale);
    this.cx =
      this.worldW <= halfW * 2
        ? this.worldW / 2
        : clamp(this.cx, halfW, this.worldW - halfW);
    this.cy =
      this.worldH <= halfH * 2
        ? this.worldH / 2
        : clamp(this.cy, halfH, this.worldH - halfH);
  }
}
