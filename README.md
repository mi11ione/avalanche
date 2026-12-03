# Galaxy Agents

A marketplace for idle consumer devices. Macs, iPhones, iPads and browser tabs join a pool over a WebSocket. Businesses and agents send a task in plain language over HTTP and pay per verified job. A Claude orchestrator turns each task into rounds of small typed jobs. The coordinator sends only work that is cheaper to check than to do, checks every result before anyone is paid, and writes the answer from accepted results only.

Everything in this repository was written during the event on 3 December 2026. Protocol and module details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Flow

```
requester: HTTP API, or the Mac / iPhone app
  │  POST /api/tasks { prompt }
  ▼
coordinator  server/coordinator.ts  (Bun, SQLite ledger)
  │  round 0: acceptable-use gate
  │  each round: orchestrator.step() ──► Claude  server/orchestrator/
  │                                ◄── typed jobs: gpu | read | research
  ▼
scheduler: one lease per device, WebSocket /ws/worker
  ├─ Mac           Metal + Qwen3.5 through Mirai's Uzu    gpu, read, research
  ├─ iPhone, iPad  Metal + Apple's on-device model        gpu, read
  ├─ browser /join WebGPU                                 gpu
  └─ Verda         kind "cloud", DeepSeek, 3x price       read, research
        devices reach the web only through /k/search and /k/fetch
        (the coordinator's Keenable proxy, X-Lease header required)
  ▼
verification  server/verify.ts
  gpu:            two devices must agree within the job's tolerance
  read, research: every quote must be in the page text the proxy served to that lease
  ▼
payment: SQLite ledger, mirrored to Creem as one balanced credit transaction per batch
  ▼
orchestrator writes the answer from accepted results, with sources
```

## Job kinds and how each result is checked

| Kind | What the device does | Runs on | Check |
|---|---|---|---|
| `gpu` | Runs a WGSL compute kernel over a range of invocations and returns a `sum` (64-bit per word position) or the raw output buffer (`concat`) | Mac, iPhone, iPad, browser | The job goes to two different devices. `sum`: every word must agree within the relative `tolerance`. `concat`: at most a `tolerance` fraction of bytes may differ by more than 3 levels. On disagreement a third device is added (up to 6 attempts) and the largest agreeing group, weighted by reputation, wins. |
| `read` | Fetches one URL through the proxy, answers a question, fills named fields, and quotes the page for each claim | Mac, iPhone, iPad, Verda | Every quote (at least 20 characters after lowercasing and whitespace collapsing) must appear in the text the coordinator's proxy served to that lease. A filled field with no quote is rejected. |
| `research` | Searches through the proxy, picks pages, reads up to `maxPages`, answers with quotes | Mac, Verda | Same quote check as `read`. |

Details that matter:

- **One-device acceptance.** If no second GPU-capable device is available within 3 s, a single `gpu` result is accepted on the device's reputation (`server/coordinator.ts`, `soloAcceptMs`). With two or more GPU devices online, every job is run twice.
- **Numbers from tables are read in code.** For the aurora forecast, Kp values and cloud cover are parsed from the checked quotes by column position (`server/orchestrator/sky.ts`: the NOAA 3-day table, the 27-day outlook and the Open-Meteo CSV), not taken from a model's field values.
- **Quotes are checked per finding, not per field.** A finding with fields filled must contain at least one valid quote. Quotes are not matched to individual fields. A finding with every field empty and no quotes is accepted as "nothing found".
- **Rejected work** is unpaid, multiplies the device's reputation by 0.6, and the job is dispatched to another device. After two rejections a `read` or `research` job goes to Verda. A device that goes silent for 12 s, reports `away`, or misses its lease deadline loses the lease without a reputation penalty, and the job moves on.

## The GPU is the sandbox

Requesters never upload code. The orchestrator writes WGSL compute kernels with one fixed interface: a read-only `array<u32, 16>` of parameters and one read-write `array<u32>` output buffer. Before any kernel is dispatched, the coordinator checks it with [naga](https://github.com/gfx-rs/wgpu/tree/trunk/naga) in a small Rust binary (`server/gpu/translator`):

- exactly one `@compute fn main` with `@workgroup_size(64)`;
- exactly those two bindings, no `override`;
- naga validation with no extra capabilities;
- translation to Metal Shading Language 2.4 with bounds checks (out-of-range reads return zero, out-of-range writes are skipped) and loop bounding.

Native apps compile the Metal version and the browser runs the WGSL through WebGPU. A compute shader has no file, socket or system-call API, so the code runs at full GPU speed and still cannot touch the device's files or network. A kernel that fails validation is sent back to the model for up to two repairs, and is otherwise dropped. A kernel that copies 30% or more of its lines from the prompt is refused.

## What is prepared and what is planned

- **The demo question is a prepared playbook.** A "forecast and render the aurora" task is recognised by `isSkyTask()` in `server/orchestrator/index.ts` and runs `server/orchestrator/sky.ts`. The kernels were written in advance by the team (`server/orchestrator/kernels.ts`, `server/kernels/`). A small fast model (`claude-haiku-5-5`) only extracts the place and night, applies the use gate, and writes a few sentences. The jobs are fixed:
  - round 0 reads NOAA Kp and Open-Meteo cloud cover;
  - round 1 runs an aurora Monte Carlo and renders the sky as image tiles;
  - round 2 assembles the answer in code.
- **Every other task goes through the general planner.** Claude (`claude-sonnet-5-5` by default, set with `ORCH_MODEL`) plans jobs with structured output. It can use the library kernels (`gbm_paths`, `runway_mc`, `pnl_mc`, `price_sweep`, `fan_image`) or write its own WGSL, which is validated before dispatch. The orchestrator forces a final answer by round 3.

## Keenable

Keenable is every device's only access to the web. Devices never hold a key. They call `POST /k/search` and `POST /k/fetch` on the coordinator with the `X-Lease` header of a running lease, and anything else gets a 403. The coordinator calls `https://api.keenable.ai/v1/search` and `/fetch` with:

- `retrieval.max_age_hours: 1`, so pages are at most an hour old;
- the task id as `X-Keenable-Session-Id`.

The coordinator records exactly the text it served to each lease, cut to the lease's `maxChars`, and that text is what quotes are checked against. A device cannot make up a page it was never served. Results and pages are cached for 10 minutes. Pages used recently are refetched every 8 minutes. URLs of new `read` jobs are prefetched. The orchestrator's own searches go to Keenable directly.

## Creem

All of this lives in `server/creem/`.

- **Credit packs** are Creem products with a customer-credits feature:
  - Starter: $5 for 5,000,000 credits;
  - Builder: $20 for 21,000,000 credits;
  - Fleet: $100 for 110,000,000 credits.

  `POST /api/billing/checkout` creates a Creem checkout, and the return URL's signature is verified before credits are applied once per checkout.
- **Accounts are Creem customers with credit wallets.** The requester account, the platform and every device that earns are Creem customers with customer-credits accounts:
  - `credits` to spend;
  - `earned_credits` for device earnings;
  - `platform_fee_credits` for the platform.

  The wallets hold the same integer the interface shows: one credit is one millionth of a dollar.
- **Settlement.** Every accepted job is written to the local SQLite ledger first. Every 2 s, each requester's queued charges (up to 250) are sent to Creem as one `customer-credits` transaction under one idempotency key: one debit from the requester and one credit per device earnings wallet and the platform, balanced to zero.
- **Usage meters.** Each job is also sent as a usage event to two Creem meters (credits and job count).
- **Webhooks.** These are verified with the `creem-signature` HMAC:
  - a polling relay, always on;
  - an HTTP hook when `PUBLIC_URL` is https.

  Only `checkout.completed` changes balances. Refunds and disputes are logged for manual review.
- **Without `CREEM_API_KEY`** the ledger still works. Checkout returns 503. `POST /api/billing/dev-topup` is a development route for local testing.

## Prices

The prices are in `server/pricing.ts`. One credit is one millionth of a dollar (`CREDITS_PER_MICRO = 1`).

| Job | Requester pays | Device gets | Platform gets |
|---|---|---|---|
| `gpu` | 50 credits per accepted device attempt, normally 2 attempts | 40 per accepted attempt | 10 per accepted attempt |
| `read` | 200 credits | 160 | 40 |
| `research` | 600 + 100 per page (the planner asks for 3 pages: 900) | 80% | 20% |
| on Verda | 3x the pool price | 80% to the `device:verda` ledger account | 20% |

`POST /api/tasks` needs a positive balance. Charges are made per accepted job. The orchestrator's own Claude cost is shown on the task but is not charged.

## Verda, the guaranteed tier

Verda appears in the pool as one device of kind `cloud` with 8 concurrent slots. It calls Verda's OpenAI-compatible inference API with `deepseek-4-1-flash-1017`, falls back to `glm-5-4`, and uses the same Keenable proxy and quote check as every other device. It takes `read` and `research` jobs, never `gpu`, when one of these is true:

- no capable pool device is online;
- the job has waited 4 s without a device (`VERDA_AFTER_MS`);
- the pool has returned two rejected results for it;
- a pool device is slow on it (see the next section).

It costs three times the pool price because it is always there and answers in seconds. Without `VERDA_API_KEY` the tier is off.

## Backup execution

A `read` or `research` attempt still running after 5 s (`BACKUP_AFTER_MS`) gets a second copy, sent to Verda first and otherwise to the fastest free device. A `gpu` attempt gets one after the greater of 2 s and four times the median duration of the task's finished GPU attempts. The first result that passes verification wins. The other attempt is cancelled as "finished elsewhere first", unpaid and without penalty. The slow device is not given more jobs of that kind for the rest of the task. `server/e2e.ts` tests both cases.

## Acceptable-use gate

In round 0 the orchestrator classifies the task as part of its structured plan (`server/orchestrator/gate.ts`). The categories are credential cracking, crypto mining, attacks, personal data about private people, access evasion, illegal content and confidential data. A declined task ends with a one-line explanation and runs no jobs. For the prepared aurora playbook, the gate is part of the fast model's extraction call. If that call fails, the task is allowed.

## Repository layout

| Path | What |
|---|---|
| `shared/protocol.ts` | Wire protocol and shared types, mirrored in Swift in `NightshiftCore/Models.swift` |
| `server/coordinator.ts` | WebSocket hub, scheduler, leases, backups, verification calls, ledger, Keenable proxy, HTTP routes |
| `server/verify.ts` | GPU agreement and quote checking |
| `server/pricing.ts` | Prices and splits |
| `server/keenable.ts` | Keenable client and cache |
| `server/orchestrator/` | Claude planner (`index.ts`, `prompt.ts`, `llm.ts`), use gate, kernel library, aurora playbook (`sky.ts`). `try.ts`, `devgpu.ts` and `gpu-selftest.ts` are developer tools that are not loaded by the server |
| `server/creem/` | Billing and every `/api/billing/*` route |
| `server/verda/` | Verda device: inference client, `read` and `research` executors |
| `server/gpu/` | WGSL check and translation (`index.ts`), Rust translator source (`translator/`) |
| `server/kernels/` | Picture kernels for image tiles; `harness/` renders tiles locally with Metal for testing |
| `server/e2e.ts`, `server/sim.ts` | End-to-end test with simulated devices |
| `web/` | The `/join` page: WebGPU kernel runner (`gpu.ts`) and the live sky (`src/`), built to `web/dist` |
| `apple/NightshiftKit/` | Swift package: protocol client, Metal kernel runner, Mirai and Apple model engines, sky renderer, `nightshift-cli` headless worker |
| `apple/Nightshift/`, `apple/project.yml` | SwiftUI app for macOS, iOS and iPadOS (XcodeGen project) |
| `scripts/` | Start, stop, build and install scripts, and `check-publish` |

## Running it

You need macOS 26.4 or later on Apple silicon, Xcode 26.4 or later, [Bun](https://bun.sh) 1.3 or later, Rust (rustup), `jq`, and `cloudflared` for phones on another network. XcodeGen is only needed after changing `apple/project.yml`.

```sh
cp .env.example .env
```

| Variable | Needed for |
|---|---|
| `ANTHROPIC_API_KEY` | required: the orchestrator |
| `KEENABLE_API_KEY` | required: every `read` and `research` job |
| `SEED_WALLET_MICROS` | optional: start the requester wallet with this many credits (otherwise top up first) |
| `CREEM_API_KEY`, `CREEM_WEBHOOK_SECRET` | optional: Creem test-mode key; without it the local ledger is used alone |
| `VERDA_API_KEY` | optional: the guaranteed tier |
| `PORT`, `PUBLIC_URL`, `DB_PATH` | optional: defaults are 8790, `http://localhost:8790`, `data/nightshift.sqlite` |
| `NIGHTSHIFT_HOSTNAME`, `NIGHTSHIFT_TUNNEL_NAME` | optional: a named Cloudflare tunnel; otherwise a random quick-tunnel URL |
| `NIGHTSHIFT_TEAM`, `NIGHTSHIFT_IOS_BUNDLE_ID` | optional: Apple team id and bundle id for device builds; by default the first Apple Development identity in the keychain is used |

**Server and join page, public URL.** This builds the WGSL translator if it is missing, builds `web/`, starts the coordinator on port 8790 behind a Cloudflare tunnel, and prints a QR code for `/join`:

```sh
scripts/up
scripts/status
scripts/down          # add --all to stop the tunnel too
```

**Server only, on localhost:**

```sh
cargo build --release --locked --manifest-path server/gpu/translator/Cargo.toml
mkdir -p server/gpu/bin && cp server/gpu/translator/target/release/nightshift-wgsl server/gpu/bin/
(cd server && bun install) && (cd web && bun run build)
bun run server        # bun --env-file=.env server/index.ts
```

Open `http://localhost:8790/join` in a browser with WebGPU to lend that tab's GPU. To submit a task:

```sh
curl -s localhost:8790/api/tasks -H 'content-type: application/json' -d '{"prompt":"..."}'
```

`GET /api/tasks/<id>` returns the task's progress and answer.

**Mac app.** This builds the app with the current public URL and launches it:

```sh
scripts/mac
```

`scripts/mac --package` makes a Developer ID-signed zip for other Macs. The app joins the pool on launch.

**iPhone and iPad.** This builds, installs and launches the app on every paired device with Developer Mode on:

```sh
scripts/ios
```

**Headless workers.** This starts N `nightshift-cli` workers on this Mac:

```sh
scripts/pool-cli 4
```

**Tests:**

```sh
bun --env-file=.env server/e2e.ts
```

This uses simulated devices, a stand-in kernel toolchain and cloud runner, and real Keenable. On 3 December it ran 115 checks in 19 s and passed, with `CREEM_API_KEY` empty. `bun server/gpu/smoke.ts` exercises the real translator. `bun --env-file=.env server/creem/smoke.ts` runs against Creem test mode.

`scripts/check-publish` checks everything `git add .` would add for keys, personal identifiers, build output and binaries.

## What is real and what is not

- **Earnings are credits, not cash.** A device earns credits it can spend on the pool. A payout moves them from the earnings wallet to the same owner's spendable wallet. There is no cash withdrawal.
- **One requester.** This build has a single requester account (`requester:demo`). Devices get one account each, keyed by device id rather than by owner.
- **Payment routes are not authenticated.** `dev-topup`, `payout` and `sync` are not authenticated. This is a demo server, not a deployment.
- **iPhones and iPads work only while the app is in the foreground.** iOS does not allow sustained background GPU or model work.
- **Agreement is not proof against collusion.** Two agreeing devices catch faulty or lazy devices. They do not stop two new devices controlled by the same person from returning the same wrong answer. Reputation weighting is the only counter-measure, and new devices start equal. When only one GPU device is online, its result is accepted on reputation alone.
- **A quote proves the text is on the page, not that the answer follows from it.** Quotes are checked per finding, not per field.
- **Prepared and planned work differ.** The aurora task is a prepared playbook (see above). Other tasks are planned by the model.
- **Verda cost is not reconciled.** Verda's own inference cost is logged but not reconciled against the 3x price.
- **Test doubles.** `server/sim.ts` and `nightshift-cli --echo` produce fake results for testing. They must not be pointed at a server that pays real credits.
- **Everything was built in one day** by a team working in parallel. `scripts/up`, the e2e test and the device builds were run on the team's machines. Nothing has been load-tested.

## License

MIT, see [LICENSE](LICENSE). Third-party libraries, models and services are listed in [CREDITS.md](CREDITS.md).
