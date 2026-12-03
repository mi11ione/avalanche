enum SkyPrintShaderSource {
    static let text = #"""
#include <metal_stdlib>
using namespace metal;

struct PrintUniforms {
    float4 viewport;
    float4 pole;
    float4 ground;
    float4 finish;
    float4 drift;
    float4 calm[8];
    float4 calmLevel[2];
};

struct RibbonVertex {
    float4 placement;
    float4 params;
};

struct LightInstance {
    float4 placement;
    float4 color;
    float4 extra;
};

struct PrintFullOut {
    float4 position [[position]];
};

struct RibbonOut {
    float4 position [[position]];
    float2 uv;
    float4 params;
};

struct LightOut {
    float4 position [[position]];
    uint index [[flat]];
};

constant float3 kInk = float3(0.0196, 0.0392, 0.1412);
constant float3 kNavy = float3(0.0431, 0.1059, 0.3686);
constant float3 kCobalt = float3(0.1216, 0.2471, 0.7216);
constant float3 kIce = float3(0.6235, 0.7686, 1.0);
constant float3 kSnow = float3(0.9569, 0.9725, 1.0);
constant float3 kMint = float3(0.2863, 0.8902, 0.7059);
constant float3 kTeal = float3(0.0980, 0.7216, 0.6039);
constant float3 kPale = float3(0.7882, 1.0, 0.9412);
constant float3 kInkNavy = float3(0.0314, 0.0706, 0.2471);
constant float3 kUltra = float3(0.0824, 0.1765, 0.5451);
constant float3 kDusk = float3(0.3725, 0.5098, 0.8627);

inline uint printHash(uint v) {
    uint s = v * 747796405u + 2891336453u;
    uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

inline float printHash2(int2 p) {
    return float(printHash(uint(p.x) + printHash(uint(p.y)))) * (1.0 / 4294967296.0);
}

inline float printNoise(float2 p) {
    float2 i = floor(p);
    float2 f = p - i;
    float2 w = f * f * (3.0 - 2.0 * f);
    int2 c = int2(i);
    float a = printHash2(c);
    float b = printHash2(c + int2(1, 0));
    float d = printHash2(c + int2(0, 1));
    float e = printHash2(c + int2(1, 1));
    return mix(mix(a, b, w.x), mix(d, e, w.x), w.y);
}

inline float printFbm(float2 p) {
    float sum = 0.0;
    float amp = 0.5;
    for (int i = 0; i < 4; i++) {
        sum += amp * printNoise(p);
        p = p * 2.03 + float2(17.3, 9.1);
        amp *= 0.5;
    }
    return sum / 0.9375;
}

inline float3 printLinear(float3 c) {
    float3 low = c / 12.92;
    float3 high = pow((c + 0.055) / 1.055, float3(2.4));
    return mix(low, high, step(float3(0.04045), c));
}

inline float3 printEncode(float3 c) {
    c = saturate(c);
    float3 low = c * 12.92;
    float3 high = 1.055 * pow(c, float3(1.0 / 2.4)) - 0.055;
    return mix(low, high, step(float3(0.0031308), c));
}

vertex PrintFullOut printFullVertex(uint vid [[vertex_id]]) {
    PrintFullOut out;
    float2 p = float2(float((vid << 1) & 2), float(vid & 2));
    out.position = float4(p * 2.0 - 1.0, 0.0, 1.0);
    return out;
}

inline float printCalm(float2 px, constant PrintUniforms &u) {
    float2 res = u.viewport.xy;
    float ref = u.drift.y;
    float margin = ref * 0.2;
    float wobble = (printFbm(px / ref * 5.0 + float2(3.1, 8.7)) - 0.5) * ref * 0.11;
    float calm = 0.0;
    int count = int(u.finish.w + 0.5);
    for (int i = 0; i < count; i++) {
        float4 r = u.calm[i];
        float level = u.calmLevel[i / 4][i % 4];
        float2 low = r.xy * res;
        float2 high = r.zw * res;
        float2 d = max(max(low - px, px - high), float2(0.0));
        float reach = saturate((length(d) + wobble) / margin);
        float fall = 1.0 - reach;
        calm = max(calm, level * fall * fall * (3.0 - 2.0 * fall));
    }
    return calm;
}

fragment float4 printBackFragment(PrintFullOut in [[stage_in]], constant PrintUniforms &u [[buffer(0)]]) {
    float dotSize = u.viewport.z;
    float2 px = in.position.xy * dotSize;
    float2 res = u.viewport.xy;
    float t = u.viewport.w;
    float horizon = u.ground.x;
    float ref = u.drift.y;
    float energy = u.ground.z;
    float calm = printCalm(px, u);
    float tone = 0.0;
    float mask = 1.0;
    if (px.y < horizon) {
        float alt = (horizon - px.y) / horizon;
        float2 n = px / ref;
        float cloud = printFbm(n * 2.6 + float2(t * 0.003, 0.0));
        float broad = printFbm(n * 0.85 + float2(7.3, 2.1));
        tone = mix(0.50, 0.24, pow(alt, 0.7));
        tone += (cloud - 0.5) * 0.12 + (broad - 0.5) * 0.14;
        float2 c = (px - float2(res.x * 0.5, horizon * 0.6)) / float2(res.x, horizon);
        tone -= 0.2 * dot(c, c);
        tone = clamp(tone, 0.1, 0.54);

        float rot = u.pole.z;
        float2 q = (px - u.pole.xy) / dotSize;
        float cr = cos(rot);
        float sr = sin(rot);
        q = float2(q.x * cr + q.y * sr, -q.x * sr + q.y * cr);
        float grid = 3.0;
        float2 g = floor(q / grid);
        int2 gi = int2(g);
        float present = printHash2(gi);
        float2 jitter = float2(printHash2(gi + int2(91, 17)), printHash2(gi + int2(-37, 113)));
        float2 star = (g + 0.17 + 0.66 * jitter) * grid;
        float2 dq = q - star;
        float keep = 0.42;
        if (present < keep && dot(dq, dq) < 0.34 && alt > 0.02) {
            float b = printHash2(gi + int2(211, -59));
            float level = b > 0.985 ? 1.0 : (b > 0.93 ? 0.82 : (b > 0.62 ? 0.68 : 0.55));
            level = mix(level, min(level, 0.82), calm);
            tone = max(tone, level);
        }

        float fx = px.x / ref;
        float fell = ref * (0.014 + 0.06 * printFbm(float2(fx * 1.3 + 3.0, 4.0)));
        float height = horizon - px.y;
        if (height < fell) {
            float haze = printNoise(n * 9.0);
            tone = 0.2 + 0.1 * (height / fell) + 0.06 * haze;
            mask = 0.0;
        }
        float treeWidth = max(ref * 0.0065, dotSize * 3.0);
        float treeIndex = floor(px.x / treeWidth);
        float treeFrac = px.x / treeWidth - treeIndex;
        float treeSeed = printHash2(int2(int(treeIndex), 7));
        float ridge = ref * (0.004 + 0.012 * printNoise(float2(fx * 6.0, 9.0)));
        float spruce = ridge + ref * 0.014 * treeSeed * treeSeed * (1.0 - abs(treeFrac - 0.5) * 2.0);
        if (height < spruce) {
            tone = 0.04;
            mask = 0.0;
        }
    } else {
        float depth = px.y - horizon;
        float v = depth / max(res.y - horizon, 1.0);
        float slope = (px.x - u.ground.y) / (depth + ref * 0.002);
        float angle = atan(slope / 1.6);
        float along = log2(depth / ref + 0.012);
        float drift = u.drift.x;
        float s1 = printNoise(float2(angle * 9.0, along * 0.9 - drift));
        float s2 = printNoise(float2(angle * 27.0 + 11.0, along * 1.5 - drift * 1.6));
        float s3 = printNoise(float2(angle * 71.0 + 5.0, along * 2.2 - drift * 2.4));
        float streak = s1 * 0.46 + s2 * 0.34 + s3 * 0.20;
        float side = (px.x - u.ground.y) / (res.x * 0.3);
        float under = exp(-side * side) * smoothstep(0.3, 0.7, v);
        float base = mix(0.93, 0.5, smoothstep(0.0, 0.8, pow(v, 0.8)));
        float amp = mix(0.6, 1.15, smoothstep(0.0, 0.35, v)) * (1.0 - 0.45 * under) * (res.y > res.x ? 0.72 : 1.0);
        tone = base + (streak - 0.56) * amp - 0.07 * under;
        tone = mix(tone, min(tone, 0.42 + 0.15 * streak), smoothstep(0.38, 0.72, v));
        tone *= 0.9 + 0.1 * energy;
        tone = min(tone, mix(1.0, 0.72, calm));
        tone = clamp(tone, 0.3, 1.0);
        mask = 0.0;
    }
    return float4(tone, 0.0, mask, calm);
}

vertex RibbonOut printRibbonVertex(uint vid [[vertex_id]], constant PrintUniforms &u [[buffer(0)]], const device RibbonVertex *vertices [[buffer(1)]]) {
    RibbonVertex v = vertices[vid];
    RibbonOut out;
    float2 ndc = float2(v.placement.x / u.viewport.x * 2.0 - 1.0, 1.0 - v.placement.y / u.viewport.y * 2.0);
    out.position = float4(ndc, 0.0, 1.0);
    out.uv = v.placement.zw;
    out.params = v.params;
    return out;
}

fragment float4 printRibbonFragment(RibbonOut in [[stage_in]], constant PrintUniforms &u [[buffer(0)]]) {
    float t = u.viewport.w;
    float s = in.uv.x;
    float r = in.uv.y;
    float intensity = in.params.x;
    float seed = in.params.z;
    float bundle = printNoise(float2(s * 5.0 + seed * 31.0 - t * 0.06, t * 0.03 + seed));
    float value = 0.0;
    if (in.params.y > 0.5) {
        float edge = 1.0 - smoothstep(0.75, 1.0, abs(r));
        float profile = 0.88 * exp(-6.0 * r * r) + 0.4 * exp(-1.6 * r * r);
        value = intensity * profile * edge * (0.6 + 0.8 * bundle);
    } else {
        float tall = 0.25 + 0.75 * bundle;
        tall *= 0.65 + 0.35 * printNoise(float2(s * 17.0 + seed * 7.0 + t * 0.1, t * 0.05));
        float strandA = printNoise(float2(s * 70.0 + seed * 3.0 + t * 1.05, t * 0.21 + seed * 5.0));
        float strandB = printNoise(float2(s * 33.0 + seed * 11.0 - t * 0.6, t * 0.15 + seed * 2.0));
        float fine = 0.2 + 0.9 * strandA * strandA + 0.55 * strandB;
        float streaky = mix(1.0, fine, smoothstep(0.0, 0.18, r));
        float top = 1.0 - smoothstep(0.7, 1.0, r);
        float up = max(r, 0.0) / max(tall, 0.05);
        value = intensity * (exp(-up * 2.3) * streaky * (0.68 + 0.3 * min(intensity, 1.2)) + 0.1 * exp(-r * 3.0)) * top;
    }
    return float4(0.0, value, 0.0, 0.0);
}

vertex LightOut printLightVertex(uint vid [[vertex_id]], uint iid [[instance_id]], constant PrintUniforms &u [[buffer(0)]], const device LightInstance *lights [[buffer(1)]]) {
    LightInstance light = lights[iid];
    float2 corner = float2(float(vid & 1), float((vid >> 1) & 1)) * 2.0 - 1.0;
    float extent = light.placement.z + u.viewport.z * 1.5;
    float2 px = light.placement.xy + corner * extent;
    LightOut out;
    out.position = float4(px.x / u.viewport.x * 2.0 - 1.0, 1.0 - px.y / u.viewport.y * 2.0, 0.0, 1.0);
    out.index = iid;
    return out;
}

fragment float4 printLightFragment(LightOut in [[stage_in]], constant PrintUniforms &u [[buffer(0)]], const device LightInstance *lights [[buffer(1)]]) {
    LightInstance light = lights[in.index];
    float2 px = in.position.xy * u.viewport.z;
    float2 local = px - light.placement.xy;
    float radius = max(light.placement.z, 0.01);
    int shape = int(light.placement.w + 0.5);
    float2 a = abs(local) / radius;
    bool inside = false;
    if (shape == 0) {
        inside = a.x + a.y <= 1.0;
    } else if (shape == 1) {
        float power = light.extra.x;
        inside = pow(a.x, power) + pow(a.y, power) <= 1.0;
        inside = inside || (a.x + a.y <= light.extra.y);
        if (light.extra.z > 0.0) {
            float2 d = float2(abs(local.x + local.y), abs(local.x - local.y)) * 0.70710678 / (radius * light.extra.z);
            inside = inside || (pow(d.x, power) + pow(d.y, power) <= 1.0);
        }
    } else if (shape == 2) {
        float len = length(local) / radius;
        float ringInner = 1.0 - light.extra.x;
        inside = len <= light.extra.y || (len <= 1.0 && len > ringInner);
        if (light.extra.z > 0.0) {
            float arm = light.extra.w / radius;
            bool gap = len > light.extra.y + arm * 2.0;
            inside = inside || (gap && len <= light.extra.z && min(a.x, a.y) <= arm);
        }
    } else {
        inside = max(a.x, a.y) <= 1.0;
    }
    if (!inside) {
        discard_fragment();
    }
    return light.color;
}

fragment float4 printResolveFragment(PrintFullOut in [[stage_in]], constant PrintUniforms &u [[buffer(0)]], texture2d<float> ink [[texture(0)]], texture2d<float> lightTexture [[texture(1)]], texture2d<float> noise [[texture(2)]]) {
    float dotSize = u.viewport.z;
    uint2 cell = uint2(in.position.xy / dotSize);
    cell = min(cell, uint2(ink.get_width() - 1, ink.get_height() - 1));
    float4 k = ink.read(cell);
    float4 l = lightTexture.read(cell);
    uint2 tile = cell >> 7;
    uint th = printHash(tile.x * 1973u + tile.y * 9277u + 17u);
    uint2 nc = (cell + uint2(th & 127u, (th >> 7) & 127u)) & 127u;
    if ((th & 0x4000u) != 0u) {
        nc = nc.yx;
    }
    float nudge = 0.5 / 16384.0;
    float n1 = noise.read(nc).r + nudge;
    float n2 = noise.read((nc + uint2(47u, 83u)) & 127u).r + nudge;
    float n3 = noise.read((nc + uint2(101u, 29u)) & 127u).r + nudge;
    float headroom = u.finish.x;
    bool linearOut = u.finish.y > 0.5;
    float limit = linearOut ? headroom : 1.0;

    float tone = k.r;
    float aurora = k.g * k.b;
    aurora = mix(aurora, 0.24 * (1.0 - exp(-aurora / 0.24)), k.a);
    float3 color;
    if (l.a > n1) {
        color = l.rgb;
    } else {
        float coverage = 1.0 - exp(-2.3 * aurora);
        if (coverage > n1) {
            float shimmer = aurora > 1.25 ? fract(n3 + u.finish.z) : n3;
            float3 stops[5] = { printLinear(kTeal), printLinear(kMint), printLinear(kPale), float3(1.0), float3(2.4) };
            float edges[5] = { 0.10, 0.5, 1.05, 1.9, 3.2 };
            float a = clamp(aurora, 0.10, 3.199);
            int i = a < 0.5 ? 0 : (a < 1.05 ? 1 : (a < 1.9 ? 2 : 3));
            float f = (a - edges[i]) / (edges[i + 1] - edges[i]);
            color = f > shimmer ? stops[i + 1] : stops[i];
        } else {
            tone = saturate(tone);
            float lifted = tone + (tone < 0.56 ? 0.16 * saturate(aurora * 2.2) * saturate((0.56 - tone) / 0.2) : 0.0);
            float3 stops[8] = { printLinear(kInk), printLinear(kInkNavy), printLinear(kNavy), printLinear(kUltra), printLinear(kCobalt), printLinear(kDusk), printLinear(kIce), printLinear(kSnow) };
            float edges[8] = { 0.0, 0.15, 0.30, 0.43, 0.55, 0.68, 0.82, 1.0 };
            int i = 0;
            for (int j = 1; j < 7; j++) {
                if (lifted >= edges[j]) {
                    i = j;
                }
            }
            float f = (lifted - edges[i]) / (edges[i + 1] - edges[i]);
            color = f > n2 ? stops[i + 1] : stops[i];
        }
    }
    float peak = max(color.r, max(color.g, color.b));
    color *= min(1.0, limit / max(peak, 0.0001));
    if (!linearOut) {
        color = printEncode(color);
    }
    return float4(color, 1.0);
}
"""#
}
