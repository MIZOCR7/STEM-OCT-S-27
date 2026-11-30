import { photoUrl } from '../lib/api';
import type { Photo, Rect } from '../lib/types';
import { AssetCache } from './assets';
import type { Camera } from './camera';
import { atomX, atomY, type UniverseLayout } from './layout';

export interface Renderer {
  readonly mode: 'webgl' | 'canvas';
  setData(photos: Photo[], layout: UniverseLayout): void;
  resize(width: number, height: number, dpr: number): void;
  render(cam: Camera, hovered: number, opacity: number, now: number): void;
  screenRect(index: number, cam: Camera, now?: number): Rect | null;
  dispose(): void;
}

type Level = 0 | 1 | 2;
const LEVEL_SIZE: Array<'micro' | 'thumb' | 'medium'> = ['micro', 'thumb', 'medium'];
const LEVEL_MAX_PX = [60, 320];

function levelFor(px: number): Level {
  if (px <= LEVEL_MAX_PX[0]) return 0;
  if (px <= LEVEL_MAX_PX[1]) return 1;
  return 2;
}

interface TextureEntry {
  texture: WebGLTexture;
  w: number;
  h: number;
}

/** Crops the texture to a square, like `object-fit: cover`. */
function coverUv(aspect: number): [number, number, number, number] {
  if (aspect > 1) {
    const f = 1 / aspect;
    return [(1 - f) / 2, 0, f, 1];
  }
  return [0, (1 - aspect) / 2, 1, aspect];
}

export function atomRect(index: number, layout: UniverseLayout, cam: Camera, now = 0): Rect | null {
  if (index < 0 || index >= layout.n) return null;
  const radius = layout.radius[index] * cam.scale;
  const x = (atomX(layout, index, now) - cam.cx) * cam.scale + cam.vw / 2;
  const y = (atomY(layout, index, now) - cam.cy) * cam.scale + cam.vh / 2;
  return { x: x - radius, y: y - radius, w: radius * 2, h: radius * 2 };
}

async function loadImageSource(url: string): Promise<ImageBitmap | HTMLImageElement> {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Image request failed (${response.status})`);
  const blob = await response.blob();
  try {
    return await createImageBitmap(blob);
  } catch {
    const objectUrl = URL.createObjectURL(blob);
    const image = new Image();
    image.decoding = 'async';
    image.src = objectUrl;
    await image.decode();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 20_000);
    return image;
  }
}

const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec2 a_pos;
layout(location = 2) in float a_size;
layout(location = 3) in vec4 a_uv;
uniform mat3 u_view;
uniform float u_scale;
uniform float u_dpr;
out vec2 v_uv;
out vec2 v_local;
out vec2 v_half;
void main() {
  vec2 world = a_pos + (a_corner - 0.5) * a_size;
  vec3 clip = u_view * vec3(world, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
  v_uv = vec2(a_uv.x + a_corner.x * a_uv.z, a_uv.y + a_corner.y * a_uv.w);
  v_local = a_corner;
  v_half = vec2(a_size * 0.5 * u_scale * u_dpr);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform float u_hasTex;
uniform float u_radius;
uniform float u_opacity;
uniform float u_lift;
in vec2 v_uv;
in vec2 v_local;
in vec2 v_half;
out vec4 fragColor;

float roundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2(0.0))) - r;
}

void main() {
  vec2 p = (v_local - 0.5) * 2.0 * v_half;
  float d = roundedBox(p, max(v_half - 0.5, vec2(0.0)), u_radius);
  float alpha = 1.0 - smoothstep(-1.0, 0.5, d);
  if (alpha <= 0.003) discard;

  vec3 color;
  if (u_hasTex > 0.5) {
    color = texture(u_tex, v_uv).rgb;
  } else {
    vec2 g = v_local;
    color = mix(vec3(0.043, 0.045, 0.056), vec3(0.088, 0.09, 0.108), g.y);
    color += 0.02 * (1.0 - length(g - 0.5) * 1.6);
  }
  color = mix(color, vec3(1.0), u_lift);
  fragColor = vec4(color, alpha * u_opacity);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) ?? 'Shader compile failed');
  }
  return shader;
}

function buildProgram(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error('Unable to create program');
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) ?? 'Program link failed');
  }
  return program;
}

function viewMatrix(cam: Camera): Float32Array {
  const a = (2 * cam.scale) / cam.vw;
  const b = (-2 * cam.scale) / cam.vh;
  return new Float32Array([a, 0, 0, 0, b, 0, -cam.cx * a, -cam.cy * b, 1]);
}

interface Tile {
  photoIndex: number;
  slot: number;
  x: number;
  y: number;
  size: number;
  px: number;
  level: Level;
  texture: TextureEntry | null;
  opacity: number;
}

class GlRenderer implements Renderer {
  readonly mode = 'webgl' as const;

  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly quad: WebGLBuffer;
  private readonly instances: WebGLBuffer;
  private readonly blank: WebGLTexture;
  private readonly uniforms: {
    view: WebGLUniformLocation | null;
    scale: WebGLUniformLocation | null;
    dpr: WebGLUniformLocation | null;
    tex: WebGLUniformLocation | null;
    hasTex: WebGLUniformLocation | null;
    radius: WebGLUniformLocation | null;
    opacity: WebGLUniformLocation | null;
    lift: WebGLUniformLocation | null;
  };
  private readonly textures: AssetCache<TextureEntry>;
  private instanceData = new Float32Array(1024);
  private photos: Photo[] = [];
  private layout: UniverseLayout | null = null;
  private visibleKeys = new Set<string>();
  private disposed = false;
  private dpr = 1;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.program = buildProgram(gl);
    this.vao = gl.createVertexArray() as WebGLVertexArrayObject;
    this.quad = gl.createBuffer() as WebGLBuffer;
    this.instances = gl.createBuffer() as WebGLBuffer;

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    for (const location of [1, 2, 3]) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindVertexArray(null);

    this.blank = gl.createTexture() as WebGLTexture;
    gl.bindTexture(gl.TEXTURE_2D, this.blank);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]),
    );

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    const upload = (source: ImageBitmap | HTMLImageElement) => {
      const texture = gl.createTexture();
      if (!texture) throw new Error('Unable to create texture');
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.generateMipmap(gl.TEXTURE_2D);
      const width = 'width' in source ? source.width : 1;
      const height = 'height' in source ? source.height : 1;
      if ('close' in source) source.close();
      return {
        value: { texture, w: width, h: height },
        bytes: Math.max(1, width * height * 4 * 1.34),
      };
    };

    this.textures = new AssetCache<TextureEntry>(
      async (url) => upload(await loadImageSource(url)),
      (entry) => gl.deleteTexture(entry.texture),
      { maxBytes: 170 * 1024 * 1024, maxEntries: 1100, maxActive: 12 },
    );

    this.uniforms = {
      view: gl.getUniformLocation(this.program, 'u_view'),
      scale: gl.getUniformLocation(this.program, 'u_scale'),
      dpr: gl.getUniformLocation(this.program, 'u_dpr'),
      tex: gl.getUniformLocation(this.program, 'u_tex'),
      hasTex: gl.getUniformLocation(this.program, 'u_hasTex'),
      radius: gl.getUniformLocation(this.program, 'u_radius'),
      opacity: gl.getUniformLocation(this.program, 'u_opacity'),
      lift: gl.getUniformLocation(this.program, 'u_lift'),
    };
  }

  setData(photos: Photo[], layout: UniverseLayout): void {
    this.photos = photos;
    this.layout = layout;
  }

  resize(width: number, height: number, dpr: number): void {
    const canvas = this.gl.canvas as HTMLCanvasElement;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    this.dpr = dpr;
  }

  render(cam: Camera, hovered: number, opacity: number, now: number): void {
    if (this.disposed) return;
    const gl = this.gl;
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    gl.clearColor(0.024, 0.025, 0.031, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const layout = this.layout;
    if (!layout || layout.n === 0) return;

    this.textures.frame += 1;
    this.visibleKeys.clear();

    const margin = 64;
    const drawItems: Tile[] = [];
    const vw = cam.vw;
    const vh = cam.vh;

    for (let i = 0; i < layout.n; i += 1) {
      const photo = this.photos[i];
      if (!photo) continue;

      const depth = layout.depth[i];
      const radius = layout.radius[i] * (0.9 + depth * 0.22);
      const x = atomX(layout, i, now);
      const y = atomY(layout, i, now);
      const sx = (x - cam.cx) * cam.scale + vw / 2;
      const sy = (y - cam.cy) * cam.scale + vh / 2;
      const px = radius * 2 * cam.scale;
      if (sx + px / 2 < -margin || sx - px / 2 > vw + margin) continue;
      if (sy + px / 2 < -margin || sy - px / 2 > vh + margin) continue;

      const level = levelFor(px);
      const key = `${photo.id}:${photo.v ?? 1}:${level}`;
      this.visibleKeys.add(key);

      drawItems.push({
        photoIndex: i,
        slot: -1,
        x,
        y,
        size: radius * 2,
        px,
        level,
        texture: this.textures.get(key) ?? null,
        opacity: 0.62 + depth * 0.38,
      });
    }

    // Ask for the images nearest the middle of the screen first.
    for (const item of drawItems) {
      if (item.texture || item.px < 11) continue;
      const photo = this.photos[item.photoIndex];
      if (!photo) continue;
      const key = `${photo.id}:${photo.v ?? 1}:${item.level}`;
      const distance = Math.hypot(item.x - cam.cx, item.y - cam.cy);
      this.textures.request(key, photoUrl(photo, LEVEL_SIZE[item.level]), 2400 - distance);
    }

    this.textures.pump(performance.now());
    if (drawItems.length === 0) return;

    gl.useProgram(this.program);
    gl.uniformMatrix3fv(this.uniforms.view, false, viewMatrix(cam));
    gl.uniform1f(this.uniforms.scale, cam.scale);
    gl.uniform1f(this.uniforms.dpr, this.dpr);
    gl.uniform1i(this.uniforms.tex, 0);
    gl.activeTexture(gl.TEXTURE0);

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    const needed = drawItems.length * 8;
    if (this.instanceData.length < needed) {
      this.instanceData = new Float32Array(Math.ceil(needed * 1.6));
    }

    let count = 0;
    for (const item of drawItems) {
      const photo = this.photos[item.photoIndex];
      if (!photo) continue;
      // Drive folders read without an API key do not report dimensions, so the
      // decoded texture's own aspect is used until it is known.
      const aspect =
        photo.w > 0 && photo.h > 0
          ? photo.w / photo.h
          : item.texture
            ? item.texture.w / item.texture.h
            : 1;
      const [u0, v0, uw, vh2] = coverUv(aspect);
      const size = item.photoIndex === hovered ? item.size * 1.1 : item.size;
      const offset = count * 8;
      this.instanceData[offset] = item.x;
      this.instanceData[offset + 1] = item.y;
      this.instanceData[offset + 2] = size;
      this.instanceData[offset + 3] = size;
      this.instanceData[offset + 4] = u0;
      this.instanceData[offset + 5] = v0;
      this.instanceData[offset + 6] = uw;
      this.instanceData[offset + 7] = vh2;
      item.slot = count;
      count += 1;
    }
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.byteLength, gl.DYNAMIC_DRAW);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.instanceData.subarray(0, count * 8));

    for (let pass = 0; pass < 2; pass += 1) {
      for (const item of drawItems) {
        if (item.slot < 0) continue;
        const isHover = item.photoIndex === hovered && pass === 1;
        if ((pass === 1) !== isHover) continue;

        const byteOffset = item.slot * 32;
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, byteOffset);
        gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 32, byteOffset + 8);
        gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 32, byteOffset + 16);
        gl.bindTexture(gl.TEXTURE_2D, item.texture?.texture ?? this.blank);
        gl.uniform1f(this.uniforms.hasTex, item.texture ? 1 : 0);
        // A radius of half the tile makes the photograph a perfect circle.
        gl.uniform1f(this.uniforms.radius, item.size * 0.5 * cam.scale * this.dpr);
        gl.uniform1f(this.uniforms.opacity, item.opacity * opacity * (isHover ? 1 : 0.96));
        gl.uniform1f(this.uniforms.lift, isHover ? 0.1 : 0);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      }
    }

    gl.bindVertexArray(null);
    this.textures.evict(this.visibleKeys);
  }

  screenRect(index: number, cam: Camera, now = 0): Rect | null {
    if (!this.layout) return null;
    return atomRect(index, this.layout, cam, now);
  }

  dispose(): void {
    this.disposed = true;
    this.textures.clear();
    this.gl.deleteTexture(this.blank);
    this.gl.deleteBuffer(this.instances);
    this.gl.deleteBuffer(this.quad);
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteProgram(this.program);
  }
}

class CanvasRenderer implements Renderer {
  readonly mode = 'canvas' as const;

  private readonly ctx: CanvasRenderingContext2D;
  private readonly images: AssetCache<HTMLImageElement>;
  private photos: Photo[] = [];
  private layout: UniverseLayout | null = null;
  private visibleKeys = new Set<string>();
  private width = 1;
  private height = 1;
  private disposed = false;

  constructor(ctx: CanvasRenderingContext2D) {
    this.ctx = ctx;
    this.images = new AssetCache<HTMLImageElement>(
      async (url) => {
        const image = new Image();
        image.decoding = 'async';
        image.src = url;
        await image.decode();
        return {
          value: image,
          bytes: Math.max(1, image.naturalWidth * image.naturalHeight * 4 * 1.34),
        };
      },
      () => undefined,
      { maxBytes: 110 * 1024 * 1024, maxEntries: 700, maxActive: 7 },
    );
  }

  setData(photos: Photo[], layout: UniverseLayout): void {
    this.photos = photos;
    this.layout = layout;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    const canvas = this.ctx.canvas;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  render(cam: Camera, hovered: number, opacity: number, now: number): void {
    if (this.disposed) return;
    const ctx = this.ctx;
    const layout = this.layout;
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#06060a';
    ctx.fillRect(0, 0, this.width, this.height);
    if (!layout || layout.n === 0) return;

    this.images.frame += 1;
    this.visibleKeys.clear();

    const margin = 64;
    const visible: Array<{ index: number; x: number; y: number; r: number; opacity: number; phase: number }> = [];

    for (let i = 0; i < layout.n; i += 1) {
      const depth = layout.depth[i];
      const radius = layout.radius[i] * (0.9 + depth * 0.22);
      const x = atomX(layout, i, now);
      const y = atomY(layout, i, now);
      const sx = (x - cam.cx) * cam.scale + cam.vw / 2;
      const sy = (y - cam.cy) * cam.scale + cam.vh / 2;
      const px = radius * 2 * cam.scale;
      if (sx + px / 2 < -margin || sx - px / 2 > cam.vw + margin) continue;
      if (sy + px / 2 < -margin || sy - px / 2 > cam.vh + margin) continue;
      visible.push({ index: i, x: sx, y: sy, r: px / 2, opacity: 0.62 + depth * 0.38, phase: 0 });
    }

    for (const atom of visible) {
      const photo = this.photos[atom.index];
      if (!photo) continue;
      const level = levelFor(atom.r * 2);
      const key = `${photo.id}:${photo.v ?? 1}:${level}`;
      this.visibleKeys.add(key);
      if (!this.images.has(key) && atom.r * 2 >= 11) {
        const distance = Math.hypot(atom.x - cam.vw / 2, atom.y - cam.vh / 2);
        this.images.request(key, photoUrl(photo, LEVEL_SIZE[level]), 2400 - distance);
      }
    }

    this.images.pump(performance.now());

    const ordered = visible.filter((atom) => atom.index !== hovered).concat(
      visible.filter((atom) => atom.index === hovered),
    );

    for (const atom of ordered) {
      const photo = this.photos[atom.index];
      if (!photo) continue;
      const isHover = atom.index === hovered;
      const radius = atom.r * (isHover ? 1.12 : 1);
      const level = levelFor(radius * 2);
      const image = this.images.get(`${photo.id}:${photo.v ?? 1}:${level}`);

      ctx.save();
      ctx.globalAlpha = Math.min(1, atom.opacity * opacity * (isHover ? 1 : 0.96));
      ctx.beginPath();
      ctx.arc(atom.x, atom.y, radius, 0, Math.PI * 2);
      ctx.clip();

      if (image && image.complete && image.naturalWidth > 0) {
        const naturalW = image.naturalWidth || 1;
        const naturalH = image.naturalHeight || 1;
        const aspect = naturalW / naturalH;
        let sw = naturalW;
        let sh = naturalH;
        let sx = 0;
        let sy = 0;
        if (aspect > 1) {
          sw = naturalH;
          sx = (naturalW - sw) / 2;
        } else {
          sh = naturalW;
          sy = (naturalH - sh) / 2;
        }
        ctx.drawImage(image, sx, sy, sw, sh, atom.x - radius, atom.y - radius, radius * 2, radius * 2);
      } else {
        ctx.fillStyle = 'rgba(36, 38, 48, 0.85)';
        ctx.fillRect(atom.x - radius, atom.y - radius, radius * 2, radius * 2);
      }
      ctx.restore();
    }

    this.images.evict(this.visibleKeys);
  }

  screenRect(index: number, cam: Camera, now = 0): Rect | null {
    if (!this.layout) return null;
    return atomRect(index, this.layout, cam, now);
  }

  dispose(): void {
    this.disposed = true;
    this.images.clear();
  }
}

export function createRenderer(canvas: HTMLCanvasElement): Renderer {
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (gl) return new GlRenderer(gl);
  } catch {
    /* fall through to canvas */
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot display the gallery.');
  return new CanvasRenderer(ctx);
}
