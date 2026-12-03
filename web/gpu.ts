import type { GpuPayload, GpuResult } from "../shared/protocol";

const PARAM_SLOTS = 16;
const WORKGROUP_SIZE = 64;
const MAX_WORKGROUPS_PER_DISPATCH = 65535;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const MAX_CONCAT_BYTES = 64 * 1024 * 1024;
const MAX_WORDS = 4096;
const FIRST_CHUNK = 4096;
const TARGET_CHUNK_MS = 30;
const EXACT_FLUSH_ROWS = 1 << 20;
const STAGE_COMPUTE = 4;
const USAGE_MAP_READ = 0x0001;
const USAGE_COPY_SRC = 0x0004;
const USAGE_COPY_DST = 0x0008;
const USAGE_STORAGE = 0x0080;
const MAP_READ = 0x0001;

const REFERENCE_ROUNDS = 64;
const REFERENCE_PARAMS = [0, 0, 0x5eed1234, REFERENCE_ROUNDS, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const REFERENCE_WGSL = `
struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;

fn mix32(x: u32) -> u32 {
  var h = x;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) { return; }
  var h = mix32(params.v[2] ^ mix32(params.v[1] + gid.x));
  var acc = 0.0;
  var ones = 0u;
  for (var r = 0u; r < params.v[3]; r++) {
    h = mix32(h + r);
    let u = f32(h >> 8u) * (1.0 / 16777216.0);
    acc = acc * 0.5 + u;
    ones += h >> 31u;
  }
  out[gid.x] = ones + select(0u, 1u, acc > 1.0);
}
`;

type GpuContext = { device: any; name: string; layout: any; pipelineLayout: any };

let contextPromise: Promise<GpuContext | null> | null = null;
const pipelines = new Map<string, Promise<any>>();

function webgpu(): any {
  return typeof navigator !== "undefined" ? (navigator as any).gpu : undefined;
}

async function createContext(): Promise<GpuContext | null> {
  const gpu = webgpu();
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  if (!device) return null;
  const info = adapter.info ?? {};
  const name =
    [info.description, [info.vendor, info.architecture, info.device].filter(Boolean).join(" ")]
      .map((s: unknown) => (typeof s === "string" ? s.trim() : ""))
      .find((s: string) => s.length > 0) ?? "WebGPU";
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: "storage" } },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  device.lost?.then(() => {
    contextPromise = null;
    pipelines.clear();
  });
  return { device, name: `WebGPU ${name}`, layout, pipelineLayout };
}

async function gpuContext(): Promise<GpuContext | null> {
  if (!contextPromise) {
    contextPromise = createContext().catch(() => null);
  }
  const context = await contextPromise;
  if (!context) contextPromise = null;
  return context;
}

export function canonicalWgsl(wgsl: string): string {
  return wgsl.replace(/var\s*<\s*uniform\s*>/g, "var<storage, read>");
}

async function pipelineFor(context: GpuContext, wgsl: string): Promise<any> {
  const code = canonicalWgsl(wgsl);
  let pending = pipelines.get(code);
  if (!pending) {
    pending = (async () => {
      const module = context.device.createShaderModule({ code });
      const info = await module.getCompilationInfo?.();
      const errors = (info?.messages ?? []).filter((m: any) => m.type === "error");
      if (errors.length > 0) {
        throw new Error(
          "WGSL compile failed: " + errors.map((m: any) => `${m.lineNum}:${m.linePos} ${m.message}`).join("; "),
        );
      }
      return context.device.createComputePipelineAsync({
        layout: context.pipelineLayout,
        compute: { module, entryPoint: "main" },
      });
    })();
    pipelines.set(code, pending);
    pending.catch(() => pipelines.delete(code));
  }
  return pending;
}

function roundUpToWorkgroup(value: number): number {
  return Math.ceil(value / WORKGROUP_SIZE) * WORKGROUP_SIZE;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step) as unknown as number[]);
  }
  return btoa(binary);
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  const Stream = (globalThis as { CompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array> }).CompressionStream;
  if (typeof Stream !== "function") return null;
  try {
    const compressed = new Blob([bytes]).stream().pipeThrough(new Stream("deflate-raw"));
    return new Uint8Array(await new Response(compressed).arrayBuffer());
  } catch {
    return null;
  }
}

async function packConcat(bytes: Uint8Array): Promise<GpuResult> {
  const packed = await deflateRaw(bytes);
  if (!packed) return { b64: toBase64(bytes) };
  const result: GpuResult = { z64: toBase64(packed) };
  let pixels: string | undefined;
  Object.defineProperty(result, "b64", { enumerable: false, get: () => (pixels ??= toBase64(bytes)) });
  return result;
}

type RunOptions = { fixedChunk?: number; stopped?: () => boolean };

async function execute(
  wgsl: string,
  n: number,
  words: number,
  params: number[],
  reduce: "sum" | "concat",
  onProgress?: (note: string) => void,
  options: RunOptions = {},
): Promise<GpuResult> {
  if (!Number.isInteger(n) || n < 0) throw new Error("invalid gpu payload: n must be a non-negative integer");
  if (!Number.isInteger(words) || words < 1 || words > MAX_WORDS) {
    throw new Error(`invalid gpu payload: words must be between 1 and ${MAX_WORDS}`);
  }
  const bytesPerItem = words * 4;
  if (reduce === "concat" && n * bytesPerItem > MAX_CONCAT_BYTES) {
    throw new Error(`invalid gpu payload: concat output of ${n * bytesPerItem} bytes exceeds ${MAX_CONCAT_BYTES}`);
  }
  const context = await gpuContext();
  if (!context) throw new Error("WebGPU is unavailable");
  const { device } = context;
  const pipeline = await pipelineFor(context, wgsl);

  const slots = new Uint32Array(PARAM_SLOTS);
  params.slice(0, PARAM_SLOTS).forEach((value, index) => {
    slots[index] = value >>> 0;
  });
  const baseOffset = slots[1];

  const byteLimitedChunk = Math.max(
    WORKGROUP_SIZE,
    Math.floor(MAX_CHUNK_BYTES / bytesPerItem / WORKGROUP_SIZE) * WORKGROUP_SIZE,
  );
  const maxChunk = Math.min(MAX_WORKGROUPS_PER_DISPATCH * WORKGROUP_SIZE, byteLimitedChunk);
  const capacity = Math.max(WORKGROUP_SIZE, Math.min(maxChunk, roundUpToWorkgroup(n)));

  const paramBuffer = device.createBuffer({ size: PARAM_SLOTS * 4, usage: USAGE_STORAGE | USAGE_COPY_DST });
  const output = device.createBuffer({ size: capacity * bytesPerItem, usage: USAGE_STORAGE | USAGE_COPY_SRC | USAGE_COPY_DST });
  const readback = device.createBuffer({ size: capacity * bytesPerItem, usage: USAGE_MAP_READ | USAGE_COPY_DST });

  const exactSums: bigint[] = reduce === "sum" ? new Array(words).fill(BigInt(0)) : [];
  const partial = new Float64Array(reduce === "sum" ? words : 0);
  const concat = reduce === "concat" ? new Uint8Array(n * bytesPerItem) : null;
  let chunk = Math.min(options.fixedChunk ? roundUpToWorkgroup(options.fixedChunk) : FIRST_CHUNK, maxChunk);
  let done = 0;
  let lastNote = performance.now();

  try {
    while (done < n) {
      if (options.stopped?.()) throw new Error("cancelled");
      const count = Math.min(chunk, n - done);
      const length = count * bytesPerItem;
      slots[0] = count;
      slots[1] = (baseOffset + done) >>> 0;
      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");
      device.queue.writeBuffer(paramBuffer, 0, slots);
      const bindGroup = device.createBindGroup({
        layout: context.layout,
        entries: [
          { binding: 0, resource: { buffer: paramBuffer } },
          { binding: 1, resource: { buffer: output, offset: 0, size: length } },
        ],
      });
      const encoder = device.createCommandEncoder();
      encoder.clearBuffer(output, 0, length);
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP_SIZE));
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, length);
      const started = performance.now();
      device.queue.submit([encoder.finish()]);
      const validationError = await device.popErrorScope();
      const memoryError = await device.popErrorScope();
      const scopeError = validationError ?? memoryError;
      if (scopeError) throw new Error(`gpu execution failed: ${scopeError.message}`);
      await readback.mapAsync(MAP_READ, 0, length);
      const elapsed = performance.now() - started;
      const mapped = readback.getMappedRange(0, length);
      if (concat) {
        concat.set(new Uint8Array(mapped), done * bytesPerItem);
      } else {
        const values = new Uint32Array(mapped);
        for (let row = 0; row < count; row += EXACT_FLUSH_ROWS) {
          const end = Math.min(count, row + EXACT_FLUSH_ROWS);
          partial.fill(0);
          if (words === 1) {
            let total = 0;
            for (let i = row; i < end; i++) total += values[i];
            partial[0] = total;
          } else {
            for (let i = row; i < end; i++) {
              const base = i * words;
              for (let w = 0; w < words; w++) partial[w] += values[base + w];
            }
          }
          for (let w = 0; w < words; w++) exactSums[w] += BigInt(partial[w]);
        }
      }
      readback.unmap();
      done += count;

      if (!options.fixedChunk) {
        const scale = elapsed > 0 ? TARGET_CHUNK_MS / elapsed : 4;
        const grown = Math.floor(count * Math.min(4, Math.max(0.25, scale)));
        chunk = Math.max(WORKGROUP_SIZE, Math.min(maxChunk, Math.floor(grown / WORKGROUP_SIZE) * WORKGROUP_SIZE));
      }
      if (onProgress && done < n && performance.now() - lastNote > 1000) {
        lastNote = performance.now();
        onProgress(`gpu ${Math.floor((done * 100) / Math.max(n, 1))}% (${done}/${n} invocations)`);
      }
    }
  } finally {
    paramBuffer.destroy();
    output.destroy();
    readback.destroy();
  }

  if (concat) return packConcat(concat);
  return { sum: exactSums.map((value) => Number(value)) };
}

const kernelSources = new Map<string, string>();

async function kernelSource(payload: GpuPayload): Promise<string> {
  if (payload.wgsl) {
    if (payload.kernel) kernelSources.set(payload.kernel, payload.wgsl);
    return payload.wgsl;
  }
  if (!payload.kernel) throw new Error("gpu job has no kernel source");
  const cached = kernelSources.get(payload.kernel);
  if (cached) return cached;
  const response = await fetch(new URL(`api/kernels/${encodeURIComponent(payload.kernel)}?form=wgsl`, location.origin + "/"));
  const body = response.ok ? ((await response.json()) as { wgsl?: string }) : {};
  if (!body.wgsl) throw new Error(`unknown kernel ${payload.kernel}`);
  kernelSources.set(payload.kernel, body.wgsl);
  return body.wgsl;
}

export async function runGpuJob(payload: GpuPayload, onProgress?: (note: string) => void, stopped?: () => boolean): Promise<GpuResult> {
  const wgsl = await kernelSource(payload);
  return execute(wgsl, payload.n, payload.words, payload.params, payload.reduce, onProgress, { stopped });
}

export async function runGpuJobWithChunk(payload: GpuPayload, chunk: number): Promise<GpuResult> {
  return execute(payload.wgsl, payload.n, payload.words, payload.params, payload.reduce, undefined, { fixedChunk: chunk });
}

const SCORE_INVOCATIONS = 1 << 21;
const SCORE_RUNS = 5;

async function timedReferenceDispatch(context: GpuContext, pipeline: any, bindGroup: any, count: number): Promise<number> {
  const { device } = context;
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP_SIZE));
  pass.end();
  const commands = encoder.finish();
  const started = performance.now();
  device.queue.submit([commands]);
  await device.queue.onSubmittedWorkDone();
  return (performance.now() - started) / 1000;
}

export async function probeGpu(): Promise<{ name: string; score: number } | null> {
  let paramBuffer: any = null;
  let output: any = null;
  try {
    const context = await gpuContext();
    if (!context) return null;
    const { device } = context;
    const pipeline = await pipelineFor(context, REFERENCE_WGSL);
    const count = SCORE_INVOCATIONS;
    const slots = new Uint32Array(PARAM_SLOTS);
    REFERENCE_PARAMS.forEach((value, index) => {
      slots[index] = value >>> 0;
    });
    slots[0] = count;
    paramBuffer = device.createBuffer({ size: PARAM_SLOTS * 4, usage: USAGE_STORAGE | USAGE_COPY_DST });
    output = device.createBuffer({ size: count * 4, usage: USAGE_STORAGE });
    device.queue.writeBuffer(paramBuffer, 0, slots);
    const bindGroup = device.createBindGroup({
      layout: context.layout,
      entries: [
        { binding: 0, resource: { buffer: paramBuffer } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    await timedReferenceDispatch(context, pipeline, bindGroup, count);
    let best = Infinity;
    for (let run = 0; run < SCORE_RUNS; run++) {
      best = Math.min(best, await timedReferenceDispatch(context, pipeline, bindGroup, count));
    }
    return { name: context.name, score: Math.round((count / Math.max(1e-6, best) / 1e6) * 10) / 10 };
  } catch {
    return null;
  } finally {
    paramBuffer?.destroy();
    output?.destroy();
  }
}

export const referenceKernel = { wgsl: REFERENCE_WGSL, params: REFERENCE_PARAMS };
