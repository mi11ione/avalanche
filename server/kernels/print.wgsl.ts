export const printKernelWgsl = `
struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;

const TAU: f32 = 6.2831853;
const HORIZON: f32 = 0.34;
const SEGMENTS: u32 = 64u;
const INK: u32 = 0u;
const NAVY: u32 = 1u;
const COBALT: u32 = 2u;
const ICE: u32 = 3u;
const SNOW: u32 = 4u;
const MINT: u32 = 5u;
const TEAL: u32 = 6u;
const PALE: u32 = 7u;
const LAMP: u32 = 8u;
const ROSE: u32 = 9u;

struct Ribbon {
  start: vec2<f32>,
  heading: f32,
  bend: f32,
  sway: f32,
  swayRate: f32,
  swayPhase: f32,
  curl: f32,
  curlAt: f32,
  span: f32,
  rays: f32,
  gain: f32,
}

struct Glow {
  body: f32,
  spine: f32,
  rose: f32,
  halo: f32,
}

fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

fn hash2(a: u32, b: u32) -> u32 {
  return pcg(a ^ pcg(b));
}

fn hash3(a: u32, b: u32, c: u32) -> u32 {
  return pcg(a ^ pcg(b ^ pcg(c)));
}

fn unit(h: u32) -> f32 {
  return f32(h >> 8u) * 5.9604645e-8;
}

fn vnoise1(x: f32, s: u32) -> f32 {
  let i = floor(x);
  let f = x - i;
  let c = bitcast<u32>(i32(i));
  let u = f * f * (3.0 - 2.0 * f);
  return mix(unit(hash2(c, s)), unit(hash2(c + 1u, s)), u);
}

fn vnoise2(p: vec2<f32>, s: u32) -> f32 {
  let i = floor(p);
  let f = p - i;
  let cx = bitcast<u32>(i32(i.x));
  let cy = bitcast<u32>(i32(i.y));
  let u = f * f * (3.0 - 2.0 * f);
  let a = unit(hash3(cx, cy, s));
  let b = unit(hash3(cx + 1u, cy, s));
  let c = unit(hash3(cx, cy + 1u, s));
  let d = unit(hash3(cx + 1u, cy + 1u, s));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm2(p: vec2<f32>, s: u32) -> f32 {
  let a = vnoise2(p, s);
  let b = vnoise2(p * 2.07 + vec2<f32>(11.3, 4.1), s + 101u);
  let c = vnoise2(p * 4.3 + vec2<f32>(2.9, 17.7), s + 211u);
  return a * 0.56 + b * 0.29 + c * 0.15;
}

fn inkColor(i: u32) -> u32 {
  var table = array<u32, 10>(
    0xff240a05u, 0xff5e1b0bu, 0xffb83f1fu, 0xffffc49fu, 0xfffff8f4u,
    0xffb4e349u, 0xff9ab819u, 0xfff0ffc9u, 0xffa6e7ffu, 0xffc496f0u
  );
  return table[min(i, 9u)];
}

fn level(a: f32) -> u32 {
  return u32(clamp(a, 0.0, 1.0) * 64.0 + 0.5);
}

fn rampStep(v: f32, t: u32, top: u32) -> u32 {
  let q = u32(clamp(v, 0.0, f32(top)) * 64.0 + 0.5);
  var i = q >> 6u;
  if ((q & 63u) > t) {
    i = i + 1u;
  }
  return min(i, top);
}

fn stippleThreshold(cx: u32, cy: u32, seed: u32) -> u32 {
  let lattice = cx * 0xc13fa9a9u + cy * 0x91e10da5u;
  let jitter = hash3(cx, cy, seed ^ 0x2545f491u) >> 3u;
  return (lattice + jitter + seed * 0x9e3779b9u) >> 26u;
}

fn cross2(a: vec2<f32>, b: vec2<f32>) -> f32 {
  return a.x * b.y - a.y * b.x;
}

fn ribbonFor(r: u32, kp: f32) -> Ribbon {
  let lift = smoothstep(2.0, 4.5, kp);
  let storm = smoothstep(4.5, 7.5, kp);
  var rb: Ribbon;
  if (r == 0u) {
    rb.start = vec2<f32>(-1.0, mix(0.46, 0.47, lift));
    rb.heading = mix(0.08, 0.34, lift);
    rb.bend = mix(-0.18, -0.12, lift);
    rb.sway = mix(0.08, 0.36, lift) + 0.4 * storm;
    rb.swayRate = 1.25;
    rb.swayPhase = 0.0;
    rb.curl = -3.7 * lift;
    rb.curlAt = 0.62;
    rb.span = 2.05;
    rb.rays = mix(0.04, 0.105, lift) + 0.05 * storm;
    rb.gain = mix(0.5, 1.0, lift);
  } else if (r == 1u) {
    rb.start = vec2<f32>(-0.2, 0.34);
    rb.heading = 0.56;
    rb.bend = -0.62;
    rb.sway = 0.2 + 0.5 * storm;
    rb.swayRate = 1.0;
    rb.swayPhase = 0.5;
    rb.curl = 0.9;
    rb.curlAt = 0.75;
    rb.span = 1.35;
    rb.rays = 0.085 + 0.05 * storm;
    rb.gain = 0.9 * smoothstep(2.6, 3.3, kp);
  } else if (r == 2u) {
    rb.start = vec2<f32>(-1.0, 0.8);
    rb.heading = -0.1;
    rb.bend = 0.1;
    rb.sway = 0.7;
    rb.swayRate = 1.8;
    rb.swayPhase = 0.3;
    rb.curl = 2.2;
    rb.curlAt = 0.65;
    rb.span = 1.5;
    rb.rays = 0.14;
    rb.gain = 0.9 * smoothstep(4.3, 5.2, kp);
  } else if (r == 3u) {
    rb.start = vec2<f32>(0.3, 0.33);
    rb.heading = 1.25;
    rb.bend = -0.9;
    rb.sway = 0.7;
    rb.swayRate = 1.6;
    rb.swayPhase = 0.7;
    rb.curl = 2.4;
    rb.curlAt = 0.62;
    rb.span = 1.0;
    rb.rays = 0.15;
    rb.gain = 0.85 * smoothstep(5.2, 6.0, kp);
  } else {
    rb.start = vec2<f32>(1.0, 0.9);
    rb.heading = 3.34;
    rb.bend = 0.4;
    rb.sway = 0.8;
    rb.swayRate = 2.2;
    rb.swayPhase = 0.2;
    rb.curl = -2.6;
    rb.curlAt = 0.55;
    rb.span = 1.4;
    rb.rays = 0.16;
    rb.gain = 0.9 * smoothstep(6.2, 7.2, kp);
  }
  return rb;
}

fn aurora(p: vec2<f32>, kp: f32, time: f32) -> Glow {
  var g: Glow;
  g.body = 0.0;
  g.spine = 0.0;
  g.rose = 0.0;
  g.halo = 0.0;
  let storm = smoothstep(4.5, 7.5, kp);
  let roseGain = smoothstep(5.0, 6.5, kp);
  let zenith = vec2<f32>(0.1, mix(2.5, 1.8, storm));
  let toPixel = p - zenith;
  let reach = length(toPixel);
  let dir = toPixel / reach;
  let count = f32(SEGMENTS);
  for (var r = 0u; r < 5u; r = r + 1u) {
    let rb = ribbonFor(r, kp);
    if (rb.gain <= 0.001) {
      continue;
    }
    let stride = rb.span / count;
    let salt = r * 7919u;
    var q = rb.start;
    var sidePrev = cross2(dir, q - zenith);
    for (var i = 0u; i < SEGMENTS; i = i + 1u) {
      let sm = (f32(i) + 0.5) / count;
      let hook = max(sm - rb.curlAt, 0.0) / (1.0 - rb.curlAt);
      let theta = rb.heading + rb.bend * sm + rb.sway * sin(TAU * (rb.swayRate * sm + rb.swayPhase) + time * 0.11 + f32(r)) + rb.curl * hook;
      let advance = stride * vec2<f32>(cos(theta), sin(theta));
      let qn = q + advance;
      let side = cross2(dir, qn - zenith);
      if ((sidePrev <= 0.0) != (side <= 0.0)) {
        let t = sidePrev / (sidePrev - side);
        let edge = q + advance * t;
        let h = dot(edge - zenith, dir) - reach;
        let along = (f32(i) + t) * stride;
        let sn = (f32(i) + t) / count;
        let taper = smoothstep(0.0, 0.14, sn) * (1.0 - smoothstep(0.8, 1.0, sn));
        let fold = min(stride / max(abs(sidePrev - side), stride * 0.3), 3.3);
        let slow = vnoise1(along * 4.6 + f32(r) * 17.0 - time * 0.035, 0x51a7u + salt);
        let fine = vnoise1(along * 44.0 - time * 0.06, 0x7b3du + salt) * 0.62 + vnoise1(along * 109.0 + time * 0.04, 0x1d2fu + salt) * 0.38;
        let rayLength = rb.rays * (0.45 + 0.8 * slow) * (0.5 + 1.0 * fine);
        let ripple = 0.84 + 0.16 * sin(along * 4.2 - time * 0.45 + f32(r) * 2.1);
        let amp = rb.gain * taper * ripple * pow(fold, 0.6);
        var body = 0.0;
        var halo = 0.0;
        if (h >= 0.0) {
          body = exp(-h / rayLength) * (0.5 + 0.5 * fine);
          halo = exp(-h / (rayLength * 2.2 + 0.07));
        } else {
          body = exp(h / 0.013);
          halo = exp(h / 0.05);
        }
        let spine = exp(-abs(h - 0.004) / 0.008);
        g.body = g.body + amp * body;
        g.spine = g.spine + amp * spine;
        g.halo = g.halo + rb.gain * taper * halo;
        g.rose = g.rose + roseGain * amp * (fold - 0.8) * 0.5 * smoothstep(0.4 * rayLength, 1.3 * rayLength, h) * exp(-h / (rayLength * 2.4));
      }
      q = qn;
      sidePrev = side;
    }
  }
  return g;
}

fn fellCrest(x: f32) -> f32 {
  return HORIZON + 0.02 + 0.085 * vnoise1(x * 1.9 + 7.3, 0x3a1fu) + 0.02 * vnoise1(x * 6.1 + 1.7, 0x9c41u);
}

fn trackY(x: f32) -> f32 {
  return 0.318 - 0.03 * (x + 1.0);
}

fn foxPosition(time: f32) -> vec2<f32> {
  return vec2<f32>(0.95 - fract(time * 0.0035 + 0.43) * 1.9, 0.19);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) {
    return;
  }
  let p = params.v[1] + gid.x;
  let width = max(params.v[3], 1u);
  let height = max(params.v[4], 1u);
  let tileW = max(params.v[7], 1u);
  let px = params.v[5] + p % tileW;
  let py = params.v[6] + p / tileW;
  let seed = params.v[2];
  let kp = clamp(bitcast<f32>(params.v[8]), 0.0, 9.0);
  let cloud = clamp(bitcast<f32>(params.v[9]), 0.0, 1.0);
  let hourRaw = bitcast<f32>(params.v[10]);
  let hour = clamp(select(23.0, hourRaw, hourRaw == hourRaw), 0.0, 24.0);
  let timeRaw = bitcast<f32>(params.v[15]);
  let time = select(0.0, timeRaw, timeRaw == timeRaw && abs(timeRaw) < 1.0e6);
  let fw = f32(width);
  let fh = f32(height);
  let cell = max(1u, (height + 180u) / 360u);
  let cx = px / cell;
  let cy = py / cell;
  let cs = f32(cell);
  let x = ((f32(cx) + 0.5) * cs - 0.5 * fw) / fh;
  let y = 1.0 - (f32(cy) + 0.5) * cs / fh;
  let xp = (f32(px) + 0.5 - 0.5 * fw) / fh;
  let yp = 1.0 - (f32(py) + 0.5) / fh;
  let pixel = 1.0 / fh;
  let t = stippleThreshold(cx, cy, seed);
  var c = INK;

  let evening = select(hour + 24.0, hour, hour >= 12.0);
  let pale = max(1.0 - smoothstep(17.0, 23.0, evening), smoothstep(29.0, 33.0, evening));
  let treeBase = HORIZON - 0.004;
  let fox = foxPosition(time);
  let foxL = 0.055;

  if (yp >= treeBase) {
    let alt = clamp((y - HORIZON) / (1.0 - HORIZON), 0.0, 1.0);
    let low = 1.0 - alt;
    let drift = vnoise2(vec2<f32>(x * 1.4 + 3.0, y * 2.6), 0x77e1u) - 0.5;
    var tone = 0.58 + 0.2 * low + 1.1 * low * low * low + pale * (0.55 * low * low + 0.18) + 0.2 * drift;
    let g = aurora(vec2<f32>(x, y), kp, time);
    tone = min(tone + 0.8 * g.halo, max(tone, 2.12));
    c = rampStep(tone, t, 3u);

    let hs = hash3(cx, cy, seed ^ 0x5bd1e995u);
    let roll = f32(hs & 65535u);
    let starFade = smoothstep(0.0, 0.1, alt);
    if (roll < 950.0 * starFade && c < COBALT) {
      c = COBALT;
    }
    if (roll < 300.0 * starFade) {
      c = ICE;
    }
    if (roll < 70.0 * starFade) {
      c = SNOW;
    }

    let gx = cx / 44u;
    let gy = cy / 44u;
    let hg = hash3(gx, gy, seed ^ 0x1b873593u);
    if ((hg & 255u) < 34u) {
      let sx = gx * 44u + 7u + ((hg >> 8u) % 30u);
      let sy = gy * 44u + 7u + ((hg >> 13u) % 30u);
      let size = 2u + ((hg >> 20u) % 3u);
      let pulse = sin(time * (0.7 + 1.1 * unit(pcg(hg))) + TAU * unit(pcg(hg ^ 0x55u)));
      let arm = size - select(0u, 1u, pulse < -0.35);
      let ax = u32(abs(i32(cx) - i32(sx)));
      let ay = u32(abs(i32(cy) - i32(sy)));
      if ((ax == 0u && ay <= arm) || (ay == 0u && ax <= arm)) {
        c = select(SNOW, ICE, ax + ay == arm && arm > 1u);
      } else if (arm >= 3u && ax == 1u && ay == 1u) {
        c = ICE;
      }
    }

    if (level((g.body - 0.1) * 1.6) > t) {
      c = TEAL;
    }
    if (level(g.rose * 1.3) > t) {
      c = ROSE;
    }
    if (level((g.body - 0.3) * 1.5) > t) {
      c = MINT;
    }
    if (level((g.body - 0.8) * 1.2 + g.spine * 1.25 - 0.22) > t) {
      c = PALE;
    }
    if (level((g.spine - 0.5) * 1.9) > t) {
      c = SNOW;
    }

    if (cloud > 0.01) {
      let field = fbm2(vec2<f32>(x * 1.25 + time * 0.006, (y - HORIZON) * 6.5 + 0.3 * x), 0x4c1du);
      let cloudFloor = mix(0.82, 0.3, cloud);
      let cover = smoothstep(cloudFloor, cloudFloor + 0.16, field);
      if (level(cover) > t) {
        c = COBALT;
      }
      if (level(smoothstep(cloudFloor + 0.2, cloudFloor + 0.36, field) * 0.9) > t) {
        c = NAVY;
      }
      let rim = smoothstep(cloudFloor + 0.03, cloudFloor + 0.1, field) * (1.0 - smoothstep(cloudFloor + 0.1, cloudFloor + 0.2, field));
      if (level(rim * 0.55) > t) {
        c = ICE;
      }
    }

    let crest = fellCrest(x);
    if (y < crest) {
      let depth = crest - y;
      c = NAVY;
      if (level(0.3 - 0.2 * smoothstep(0.02, 0.07, depth)) > t) {
        c = COBALT;
      }
      if (level(0.85 * exp(-depth / 0.011) + 0.16 * exp(-depth / 0.05)) > t) {
        c = ICE;
      }
      if (level(0.5 * exp(-(y - treeBase) / 0.012)) > t) {
        c = INK;
      }
    }

    let treeW = 0.017;
    let clump = 0.45 + 0.85 * vnoise1(xp * 3.7 + 2.0, 0x6d2bu) + 0.75 * exp(-(xp - 0.63) * (xp - 0.63) / 0.008) + 0.8 * exp(-(xp + 0.84) * (xp + 0.84) / 0.012);
    for (var k = -1; k <= 1; k = k + 1) {
      let slot = i32(floor(xp / treeW)) + k;
      let th = hash2(bitcast<u32>(slot), 0x2f6bu);
      let center = (f32(slot) + 0.5 + (unit(th) - 0.5) * 0.6) * treeW;
      let grow = unit(pcg(th));
      let tall = (0.02 + 0.05 * grow * grow) * clump;
      let half = treeW * 0.4 + tall * 0.17;
      let v = (yp - treeBase) / tall;
      let u = (xp - center) / half;
      if (v >= 0.0 && v < 1.0) {
        let tier = fract(v * 4.0);
        let reachW = (1.0 - v) * (0.58 + 0.42 * (1.0 - tier)) + 0.03;
        if (abs(u) < reachW) {
          c = INK;
          if (tier > 0.58 && u < 0.4 * reachW) {
            c = SNOW;
          } else if (tier > 0.34 && u < 0.05 * reachW) {
            c = ICE;
          }
          if (v > 0.86) {
            c = SNOW;
          }
        }
      }
    }
  } else {
    let down = treeBase - y;
    let rel = vec2<f32>(x + 0.04, down + 0.004);
    let angle = atan2(rel.x, rel.y);
    let radial = log2(length(rel));
    let flow = time * 0.14;
    let s1 = vnoise2(vec2<f32>(angle * 44.0, radial * 2.6 - flow), 0x8e21u);
    let s2 = vnoise2(vec2<f32>(angle * 104.0 + 5.0, radial * 5.2 - flow * 1.6), 0x15c9u);
    let streak = smoothstep(0.52, 0.8, s1 * 0.62 + s2 * 0.38);
    let far = exp(-down / 0.014);
    let near = smoothstep(0.2, 0.345, down + 0.05 * (vnoise1(x * 2.3 + 0.7, 0x4411u) - 0.5) + 0.03 * streak);
    var tone = 0.3 + 1.35 * far + 1.75 * near + streak * (1.35 - 0.75 * near);
    let foxAxis = vec2<f32>(0.74, -0.67);
    let foxRel = vec2<f32>(x - fox.x, y - fox.y - 0.012);
    let spot = vec2<f32>(dot(foxRel, foxAxis) / 0.15, cross2(foxAxis, foxRel) / 0.03);
    tone = max(tone, (1.75 + 0.5 * s2) * exp(-dot(spot, spot) * dot(spot, spot)) * (1.0 - smoothstep(0.7, 0.9, abs(fox.x))));
    c = SNOW - rampStep(tone, t, 3u);

    let railY = trackY(xp);
    if (abs(yp - railY) < 0.8 * pixel && level(0.7) > t) {
      c = COBALT;
    }
    let scale = HORIZON - railY;
    let along = log(scale) / 0.03;
    let arrive = clamp(time / 39.0, 0.0, 1.0);
    let coast = (1.0 - arrive) * (1.0 - arrive);
    let headAlong = mix(-127.2, -76.0, 0.558 + 0.05215 * (1.0 - coast * (1.0 - arrive)));
    let beamReach = 3.2 - 2.0 * (1.0 - coast);
    let tv = (yp - railY) / scale;
    let back = headAlong - along;
    let carLength = 1.9;
    if (back >= 0.0 && back < carLength * 3.0 && tv >= 0.0 && tv < 0.5) {
      let car = floor(back / carLength);
      let w = back - car * carLength;
      let lead = car < 0.5;
      let nose = select(1.0, 0.55 + 1.8 * w, lead && w < 0.25);
      if (w > 0.06 || tv < 0.12) {
        if (tv < 0.42 * nose) {
          c = INK;
          if (tv > 0.08 && tv < 0.21) {
            c = TEAL;
          }
          let pane = fract((w - 0.22) / 0.27);
          if (tv >= 0.23 && tv < 0.34 && w > 0.22 && w < 1.78 && pane < 0.56) {
            c = LAMP;
          }
          if (tv >= 0.36) {
            c = NAVY;
          }
          if (lead && w < 0.1 && tv > 0.1 && tv < 0.2) {
            c = LAMP;
          }
        } else if (tv < 0.5 * nose) {
          c = SNOW;
        }
      }
    }
    let ahead = along - headAlong;
    if (ahead > 0.0 && ahead < beamReach && tv < 0.05 && tv > -0.08 - 0.09 * ahead) {
      let beam = 1.0 - ahead / beamReach;
      if (level(1.1 * beam) > t) {
        c = LAMP;
      }
    }

    let fu = (xp - fox.x) / foxL;
    let gait = TAU * fract(time * 1.114085);
    let bob = 0.015 * abs(sin(gait));
    let fv = (yp - fox.y) / foxL - bob;
    if (abs(fu) < 0.9 && fv > -0.1 && fv < 0.8) {
      var inside = false;
      var shade = false;
      let bodyU = fu / 0.3;
      let bodyV = (fv - 0.36) / 0.105;
      if (bodyU * bodyU + bodyV * bodyV < 1.0) {
        inside = true;
        shade = bodyV < -0.25;
      }
      let chest = vec2<f32>(fu + 0.22, fv - 0.385);
      if (dot(chest, chest) < 0.0135) {
        inside = true;
        shade = chest.y < -0.04;
      }
      let neckV = (fv - 0.44 - (fu + 0.3) * -0.55) / 0.07;
      if (fu > -0.42 && fu < -0.24 && abs(neckV) < 1.0) {
        inside = true;
      }
      let head = vec2<f32>(fu + 0.41, fv - 0.5);
      if (dot(head, head) < 0.0072) {
        inside = true;
      }
      if (fu > -0.6 && fu <= -0.41 && abs(fv - 0.47 - (fu + 0.41) * 0.12) < (fu + 0.6) * 0.42) {
        inside = true;
      }
      if (fv >= 0.55 && fv < 0.7 && abs(fu + 0.375) < 0.045 * (1.0 - (fv - 0.55) / 0.15)) {
        inside = true;
      }
      if (fv >= 0.55 && fv < 0.68 && abs(fu + 0.435) < 0.035 * (1.0 - (fv - 0.55) / 0.13)) {
        inside = true;
      }
      let tailU = (fu - 0.5) / 0.27;
      let tailV = (fv - 0.42 - (fu - 0.5) * 0.22) / (0.095 * (1.0 - 0.35 * tailU));
      if (tailU * tailU + tailV * tailV < 1.0) {
        inside = true;
        shade = tailU < -0.2 && tailV < 0.0;
      }
      let trot = sin(gait);
      for (var leg = 0u; leg < 4u; leg = leg + 1u) {
        var hip = -0.21;
        var swing = trot;
        if (leg == 1u) {
          hip = -0.14;
          swing = -trot;
        } else if (leg == 2u) {
          hip = 0.2;
          swing = -trot;
        } else if (leg == 3u) {
          hip = 0.27;
        }
        let drop = clamp(1.0 - (fv + bob) / 0.3, 0.0, 1.0);
        let legU = hip + 0.1 * swing * drop;
        if (fv + bob >= 0.0 && fv < 0.32 && abs(fu - legU) < 0.026) {
          inside = true;
          shade = true;
        }
      }
      if (inside) {
        c = select(SNOW, ICE, shade);
      }
    }

    let lu = xp - 0.52;
    let lv = yp - 0.29;
    if (abs(lu) < 0.11 && lv > -0.035 && lv < 0.09) {
      if (lv < 0.0) {
        let glowA = max(1.0 - abs(lu + 0.048) / 0.016, 1.0 - abs(lu + 0.018) / 0.016);
        let glowB = max(1.0 - abs(lu - 0.044) / 0.016, 1.0 - abs(lu - 0.014) / 0.01);
        if (level(0.7 * max(glowA, glowB) * exp(lv / 0.009)) > t) {
          c = LAMP;
        }
      }
      if (lv >= 0.0 && lv < 0.034 && abs(lu) < 0.075) {
        c = select(NAVY, INK, fract(lv / 0.0056) < 0.3);
        let paneA = min(abs(lu + 0.048), abs(lu + 0.018));
        let pane = min(paneA, abs(lu - 0.044));
        if (pane < 0.008 && lv > 0.01 && lv < 0.025) {
          c = LAMP;
          if (pane < 0.7 * pixel || abs(lv - 0.0175) < 0.7 * pixel) {
            c = INK;
          }
        }
        if (abs(lu - 0.014) < 0.006 && lv < 0.024) {
          c = INK;
        }
        if (abs(lu - 0.027) < 1.5 * pixel && abs(lv - 0.024) < 1.5 * pixel) {
          c = LAMP;
        }
      }
      let roofV = (lv - 0.034) / 0.026;
      if (roofV >= 0.0 && roofV < 1.0 && abs(lu) < mix(0.088, 0.056, roofV)) {
        c = SNOW;
        if (roofV < 0.1) {
          c = INK;
        } else if (roofV < 0.24) {
          c = ICE;
        }
      }
      if (abs(lu - 0.034) < 0.006 && lv >= 0.05 && lv < 0.072) {
        c = select(NAVY, SNOW, lv > 0.067);
      }
    }
  }

  let chimney = vec2<f32>(0.554, 0.362);
  let rise = y - chimney.y;
  if (rise > 0.0 && rise < 0.2) {
    let lean = chimney.x + 1.1 * rise * rise + 0.014 * sin(rise * 40.0 - time * 0.7) * (rise / 0.2);
    let wide = 0.004 + 0.04 * rise;
    let puff = 1.0 - abs(x - lean) / wide;
    if (puff > 0.0 && level(0.75 * puff * (1.0 - rise / 0.2)) > t) {
      c = ICE;
    }
  }

  let tail = vec2<f32>(fox.x + 0.74 * foxL, fox.y + 0.5 * foxL);
  if (x > tail.x - 0.04 && x < tail.x + 0.26 && y > tail.y - 0.02 && y < tail.y + 0.42) {
    let sparkFade = 1.0 - smoothstep(-0.85, -0.55, fox.x);
    let beadRate = time * 2.2;
    let tick = floor(beadRate);
    let phase = beadRate - tick;
    let cellX = i32(cx);
    let cellY = i32(cy);
    for (var b = 0u; b < 120u; b = b + 1u) {
      let tk = (f32(b) + phase) / 120.0;
      let id = hash2(bitcast<u32>(i32(b) - i32(tick)), 0x6b43u);
      if (unit(id) < tk * tk * 0.8 + sparkFade) {
        continue;
      }
      let s = tk * sqrt(sqrt(tk));
      let scatter = (unit(pcg(id)) - 0.5) * (0.003 + 0.016 * s);
      let bx = tail.x + 0.27 * s - 0.13 * s * s + scatter + 0.012 * s * sin(10.0 * s - time * 0.8);
      let by = tail.y + 0.03 * s + 0.35 * s * s + (unit(pcg(id ^ 0x77u)) - 0.5) * (0.003 + 0.008 * s);
      let bcx = i32(floor((bx * fh + 0.5 * fw) / cs));
      let bcy = i32(floor((1.0 - by) * fh / cs));
      let ax = abs(bcx - cellX);
      let ay = abs(bcy - cellY);
      let big = (id & 7u) == 0u && tk > 0.25 && tk < 0.8;
      if ((ax == 0 && ay == 0) || (big && ax + ay == 1)) {
        c = select(MINT, TEAL, (id & 24u) == 0u);
        if (by > HORIZON + 0.03) {
          c = select(PALE, SNOW, big && ax + ay == 0);
        }
        if (tk > 0.8) {
          c = MINT;
        }
      }
    }
  }

  out[gid.x] = inkColor(c);
}
`;
