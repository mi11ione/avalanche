import { blueNoise, dotCssPx, noiseSize } from "./stipple";

const vertexSource = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragmentSource = `#version 300 es
precision highp float;
precision highp int;

uniform vec2 uCells;
uniform float uTime;
uniform float uHorizon;
uniform float uEnergy;
uniform float uFlare;
uniform float uWarm;
uniform float uShade;
uniform vec3 uStar;
uniform vec3 uCalm;
uniform float uCalmRight;
uniform highp sampler2D uNoise;

out vec4 outColor;

const vec3 INK = vec3(0.0196, 0.0392, 0.1412);
const vec3 DEEP = vec3(0.0431, 0.1059, 0.3686);
const vec3 COBALT = vec3(0.1216, 0.2471, 0.7216);
const vec3 ICE = vec3(0.6235, 0.7686, 1.0);
const vec3 SNOW = vec3(0.9569, 0.9725, 1.0);
const vec3 TEAL = vec3(0.098, 0.7216, 0.6039);
const vec3 MINT = vec3(0.2863, 0.8902, 0.7059);
const vec3 PALE = vec3(0.7882, 1.0, 0.9412);
const vec3 WARM = vec3(1.0, 0.9059, 0.651);

const vec3 BLUE_RAMP[5] = vec3[5](INK, DEEP, COBALT, ICE, SNOW);
const vec3 AURORA_RAMP[5] = vec3[5](INK, TEAL, MINT, PALE, SNOW);

float hash12(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
}

float blueAt(vec2 cell, vec2 offset) {
  ivec2 q = ivec2(mod(cell + offset, 64.0));
  return texelFetch(uNoise, q, 0).r;
}

int level(float tone, float threshold) {
  return int(clamp(floor(tone + threshold), 0.0, 4.0));
}

float ribbon(vec2 p, vec2 anchor, vec2 dir, float k, float gain, float T) {
  if (gain <= 0.001) return 0.0;
  vec2 r = p - anchor;
  vec2 across = vec2(-dir.y, dir.x);
  float s = dot(r, dir);
  float d = dot(r, across);
  d += 0.045 * sin(s * 5.2 + T * 0.06 + k * 1.7);
  d += 0.05 * (noise(vec2(s * 2.4 - T * 0.022, k * 3.1)) - 0.5);
  d += 0.01 * sin(s * 19.0 - T * 0.1 + k);
  float envelope = smoothstep(-0.7, -0.4, s) * smoothstep(0.7, 0.36, s);
  envelope *= 0.45 + 0.55 * smoothstep(0.15, 0.6, noise(vec2(s * 2.3 + T * 0.016, k * 11.0)));
  float rays = noise(vec2(s * 52.0 + T * 0.14, k * 7.0 + d * 2.0));
  rays = 0.25 + 0.75 * rays * rays;
  float coarseRays = noise(vec2(s * 13.0 - T * 0.05, k * 5.0));
  float spine = exp(-pow(d / 0.008, 2.0));
  float reach = 0.04 + 0.07 * coarseRays;
  float body = d > 0.0 ? exp(-pow(d / reach, 1.4)) * rays : exp(-pow(d / 0.012, 2.0));
  return envelope * gain * (0.95 * spine + 1.15 * body);
}

void main() {
  vec2 cell = floor(gl_FragCoord.xy);
  vec2 p = (cell + 0.5) / uCells.y;
  float aspect = uCells.x / uCells.y;
  float T = uTime;
  float horizon = uHorizon;
  float t0 = blueAt(cell, vec2(0.0));
  float t1 = blueAt(cell, vec2(23.0, 41.0));
  float t2 = blueAt(cell, vec2(47.0, 13.0));
  vec3 color;

  if (p.y > horizon) {
    float u = (p.y - horizon) / max(0.001, 1.0 - horizon);
    float tone = mix(1.3, 0.3, pow(smoothstep(0.0, 1.0, u), 0.7));
    float cloudBand = exp(-(p.y - horizon) / 0.016);
    float cloud = smoothstep(0.5, 0.82, noise(vec2(p.x * 9.0 + T * 0.006, p.y * 70.0)) * 0.7 + noise(vec2(p.x * 24.0 - T * 0.01, p.y * 140.0)) * 0.3) * cloudBand;
    tone += cloud * 2.1;

    vec2 star = uStar.xy;
    float r = length(p - star);
    float halo = uStar.z * (0.75 * exp(-r / 0.02) + uFlare * 1.4 * exp(-r / 0.045));
    tone += halo * 2.4;
    color = BLUE_RAMP[level(tone, t0)];

    float h = hash12(cell * 1.37 + 11.0);
    float density = 0.01 + 0.03 * u * u;
    bool isStar = h < density && cloud < 0.2;
    if (isStar) {
      float mag = hash12(cell + 17.3);
      float twinkleSeed = hash12(cell + 3.7);
      float b = 1.7 + 2.7 * pow(mag, 5.0);
      b += 0.8 * sin(T * (0.5 + 1.8 * twinkleSeed) + twinkleSeed * 40.0) * step(0.6, twinkleSeed);
      color = BLUE_RAMP[max(2, level(b, t2))];
    }

    float energy = uEnergy;
    float a = 0.0;
    float g0 = smoothstep(0.0, 0.25, energy) * (0.55 + 0.6 * energy);
    float g1 = smoothstep(0.3, 0.6, energy) * (0.45 + 0.55 * energy);
    float g2 = smoothstep(0.72, 0.95, energy) * (0.4 + 0.4 * energy);
    a += ribbon(p, vec2(aspect * 0.5, 0.76), normalize(vec2(1.0, -0.5)), 0.0, g0, T);
    a += ribbon(p, vec2(aspect * 0.42, 0.6), normalize(vec2(1.0, -0.3)), 1.0, g1, T);
    a += ribbon(p, vec2(aspect * 0.6, 0.9), normalize(vec2(1.0, -0.15)), 2.0, g2, T);
    a *= smoothstep(horizon + 0.01, horizon + 0.12, p.y);
    a *= 1.0 - uCalm.z * (1.0 - smoothstep(uCalm.x + 0.005, uCalm.x + 0.075, p.y)) * (1.0 - smoothstep(uCalmRight, uCalmRight + 0.1, p.x));
    a *= 1.0 - uCalm.z * smoothstep(uCalm.y - 0.035, uCalm.y + 0.01, p.y);
    int auroraLevel = level(a * 2.5 - 0.3, t1);
    if (auroraLevel >= 1 && !(isStar && auroraLevel == 1)) color = AURORA_RAMP[auroraLevel];

    if (uWarm > 0.0 && r < 0.06 && t2 < uWarm * uStar.z * 0.9 * exp(-r / 0.013)) color = WARM;
  } else {
    float vanishX = aspect * 0.5;
    float depthGap = horizon - p.y + 0.0012;
    float near = smoothstep(0.0, horizon, depthGap);
    float z = 0.04 / depthGap;
    float lateral = (p.x - vanishX) / depthGap * 0.04;
    float coarse = noise(vec2(lateral * 260.0, z * 2.6 + T * 0.3));
    float fine = noise(vec2(lateral * 640.0 + 7.0, z * 4.0 + T * 0.4));
    float drift = noise(vec2(lateral * 60.0 + 3.0, z * 1.1 + T * 0.3));
    float fade = smoothstep(0.004, 0.06, depthGap);
    float streak = smoothstep(0.6, 0.85, coarse) * fade;
    float thin = smoothstep(0.68, 0.9, fine) * fade;
    float tone = mix(3.3, 2.85, near);
    tone -= streak * (0.8 + 0.4 * near);
    tone -= thin * (0.55 + 0.35 * near);
    tone -= smoothstep(0.6, 0.9, drift) * 0.4 * fade;
    tone -= uShade * 1.75 * smoothstep(0.002, 0.045, depthGap);
    if (depthGap < 0.0042) tone = 2.45;
    color = BLUE_RAMP[level(tone, t0)];

    float horizonRow = floor(horizon * uCells.y);
    float lodgeX = floor(uCells.x * 0.27);
    if (uShade < 0.5 && cell.y >= horizonRow - 1.0 && cell.y <= horizonRow && cell.x >= lodgeX && cell.x <= lodgeX + 6.0) color = DEEP;
    if (uShade < 0.5 && cell.y == horizonRow && (cell.x == lodgeX + 1.0 || cell.x == lodgeX + 4.0)) color = WARM;
  }
  outColor = vec4(color, 1.0);
}`;

export interface SkyLayout {
  starX: number;
  starY: number;
  horizonFromBottom: number;
  shade: number;
  typeTop: number;
  typeRight: number;
  headerBottom: number;
}

const uniformNames = ["uCells", "uTime", "uHorizon", "uEnergy", "uFlare", "uWarm", "uShade", "uStar", "uCalm", "uCalmRight", "uNoise"] as const;
type UniformName = (typeof uniformNames)[number];

export class Sky {
  private gl: WebGL2RenderingContext | null = null;
  private uniforms = new Map<UniformName, WebGLUniformLocation | null>();
  private readonly startedAt = performance.now();
  private lastFrameAt = 0;
  private lastTickAt = 0;
  private flare = 0;
  private warm = 0;
  private energy = 0.55;
  private busyTarget = 0;
  private dim = false;
  private starVisible = 1;
  private starTarget = 1;
  private cols = 0;
  private rows = 0;
  private horizon = -1;
  private shade = 0;
  private typeTop = -1;
  private headBottom = -1;
  paused = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly layout: () => SkyLayout,
  ) {
    this.setup();
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.gl = null;
    });
    canvas.addEventListener("webglcontextrestored", () => this.setup());
  }

  get running(): boolean {
    return this.gl !== null;
  }

  setBusy(busy: boolean): void {
    this.busyTarget = busy ? 1 : 0;
  }

  setDim(dim: boolean): void {
    this.dim = dim;
  }

  setStarHalo(visible: boolean): void {
    this.starTarget = visible ? 1 : 0;
  }

  flareUp(): void {
    this.flare = Math.min(1.6, this.flare + 1);
    this.warm = 1;
  }

  tick(now: number): void {
    const elapsed = this.lastTickAt ? Math.min(0.25, (now - this.lastTickAt) / 1000) : 0;
    this.lastTickAt = now;
    this.flare *= Math.exp(-elapsed / 1.1);
    this.warm *= Math.exp(-elapsed / 0.45);
    const energyTarget = this.starTarget === 0 ? 0 : this.dim ? 0.2 : 0.58 + 0.34 * Math.max(this.busyTarget, Math.min(1, this.flare));
    this.energy += (energyTarget - this.energy) * (1 - Math.exp(-elapsed / (this.starTarget === 0 ? 0.35 : 1.6)));
    this.starVisible += (this.starTarget * (this.dim ? 0.4 : 1) - this.starVisible) * (1 - Math.exp(-elapsed / 0.4));
    const view = this.layout();
    const settle = 1 - Math.exp(-elapsed / 0.45);
    this.horizon = this.horizon < 0 ? view.horizonFromBottom : this.horizon + (view.horizonFromBottom - this.horizon) * settle;
    this.shade += (view.shade - this.shade) * settle;
    this.headBottom = this.headBottom < 0 ? view.headerBottom : this.headBottom + (view.headerBottom - this.headBottom) * settle;
    this.typeTop = this.typeTop < 0 ? view.typeTop : this.typeTop + (view.typeTop - this.typeTop) * settle;
    const gl = this.gl;
    if (!gl || this.paused) return;
    const moving = Math.abs(view.horizonFromBottom - this.horizon) > 0.002 || Math.abs(view.typeTop - this.typeTop) > 2 || Math.abs(view.headerBottom - this.headBottom) > 2;
    const lively = this.flare > 0.05 || this.warm > 0.05 || moving;
    const interval = this.busyTarget > 0 && !lively ? 1000 / 8 : 1000 / 20;
    if (now - this.lastFrameAt < interval - 4) return;
    this.lastFrameAt = now;
    this.resize();
    const set = (name: UniformName) => this.uniforms.get(name) ?? null;
    gl.viewport(0, 0, this.cols, this.rows);
    gl.uniform2f(set("uCells"), this.cols, this.rows);
    gl.uniform1f(set("uTime"), (now - this.startedAt) / 1000);
    gl.uniform1f(set("uHorizon"), this.horizon);
    gl.uniform1f(set("uShade"), this.shade);
    gl.uniform1f(set("uEnergy"), this.energy);
    gl.uniform1f(set("uFlare"), this.flare);
    gl.uniform1f(set("uWarm"), this.warm > 0.03 ? this.warm : 0);
    gl.uniform3f(set("uStar"), view.starX / dotCssPx / this.rows, (this.rows - view.starY / dotCssPx) / this.rows, this.starVisible);
    const tall = Math.max(1, this.rows * dotCssPx);
    gl.uniform3f(set("uCalm"), 1 - this.typeTop / tall, 1 - this.headBottom / tall, 0.92);
    gl.uniform1f(set("uCalmRight"), view.typeRight / tall);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private resize(): void {
    const root = document.documentElement;
    const cols = Math.max(1, Math.ceil(root.clientWidth / dotCssPx));
    const rows = Math.max(1, Math.ceil(root.clientHeight / dotCssPx));
    if (cols === this.cols && rows === this.rows) return;
    this.cols = this.canvas.width = cols;
    this.rows = this.canvas.height = rows;
    this.canvas.style.width = `${cols * dotCssPx}px`;
    this.canvas.style.height = `${rows * dotCssPx}px`;
  }

  private setup(): void {
    const gl = this.canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    });
    if (!gl) return;
    const program = this.link(gl);
    if (!program) return;
    gl.useProgram(program);
    gl.bindVertexArray(gl.createVertexArray());
    for (const name of uniformNames) this.uniforms.set(name, gl.getUniformLocation(program, name));
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, noiseSize, noiseSize, 0, gl.RED, gl.UNSIGNED_BYTE, blueNoise);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.uniform1i(this.uniforms.get("uNoise") ?? null, 0);
    this.cols = this.rows = 0;
    this.gl = gl;
  }

  private link(gl: WebGL2RenderingContext): WebGLProgram | null {
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.error(gl.getShaderInfoLog(shader));
        return null;
      }
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, vertexSource);
    const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
    if (!vertex || !fragment) return null;
    const program = gl.createProgram()!;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error(gl.getProgramInfoLog(program));
      return null;
    }
    return program;
  }
}
