# Account Pool

**Your accounts, your database, your machine.** Account Pool links and
manages accounts on **Google Workspace, Facebook, Instagram, TikTok, X and
Telegram** from one place — and the whole system is self-hosted: the
database is a single SQLite file on your own disk, the backend runs on your
own machine, and no company or cloud sits in the middle.

📐 **Full system documentation:** [docs/ACCOUNT_POOL_SYSTEM.md](docs/ACCOUNT_POOL_SYSTEM.md)

## Status — v1.1.0 (2026-12-04)

**Full development release.** The web app now syncs with the self-hosted
backend (server-first, Dexie offline fallback + reconcile, Backend Server
settings card); the server is production-hardened (graceful shutdown,
backup/restore endpoints, auth rate limiting, version endpoint, start
scripts + systemd/launchd service files); the brain is completed
(`learnOnline` rebuilds all layers, compiled `brain/dist` + CLI bridge so
`poolctl` runs the real library, brain-published drift preferred by server
insights); and the extension is packaged with regenerated PNG icons and a
ready-to-sideload `extension.zip`. Verified: web 42/42 tests, brain
240/240 tests, server/CLI/extension smoke all green. Details:
[CHANGELOG.md](CHANGELOG.md).

## Components

| Component | Folder | What it does |
|---|---|---|
| Web app | `src/` | Dashboard to link/manage platform accounts (real OAuth flows, encrypted in-browser vault) |
| Self-hosted backend | `server/` | REST + SSE API on port **47831**, Node + built-in SQLite, zero runtime dependencies |
| Chrome extension | `extension/` | Control the pool from the browser + opt-in recording of your own operation style |
| Console CLI | `cli/` | `poolctl` — human- and AI-agent-friendly control with stable `--json` output |
| Local brain | `brain/` | Deterministic local intelligence, **not** an external LLM: v1 Markov + pattern mining + math-assist, Brain v2 — higher-order Markov with backoff, association rules, workflow-graph automation candidates, robust SPC stats (MAD/EWMA/CUSUM), a classical parameter optimizer, an optional off-by-default AI advisor layer — and Brain v3: time-aware predictions + routines/deviation alerts, workflow-completion planning, walk-forward self-evaluation + auto-tuning, online learning with decay, Pareto multi-objective optimization + active experiment suggestions + change-point attribution, and a proposal/feedback decision layer — and Brain v4: a variable-order suffix tree inside a Hedge-weighted, probability-calibrated expert ensemble, a session guard scoring sessions against your own behavior, per-platform sub-brains with global-prior smoothing, approved-only macro execution with a server journal of record, model/health publishing to your own server, and a deterministic insights digest — and Brain v5: a semantic abstraction layer (host-free steps like `login{email,password}`), a versioned workflow library with step-level diffs, semantic macro proposals through the same decision layer, optimizer explainability (tornado/Morris sensitivity, interaction hints, run forecasting with prediction intervals), library publishing alongside the v5 model, and a live extension driver that replays approved macros in your own tab |

## Quick starts

### 1) Backend server

```bash
cd server
npm install     # dev-only (TypeScript); runtime has zero dependencies
npm start       # builds, then listens on http://127.0.0.1:47831
```

First run prints the **API token once** — save it. Your database is the
single file `server/data/account-pool.db` (SQLite, WAL mode):
**backup = copy that file.** Verify it's up:

```bash
curl http://127.0.0.1:47831/api/health
```

### 2) Web app

```bash
npm install
npm run dev       # Vite dev server
npm run build     # type-check + production build
npm test          # web app test suite (vitest)
```

Linking a platform for real needs that platform's developer-app
credentials (client id/secret) — enter them in **Platform Settings**; they
are stored only as AES-256-GCM ciphertext in the vault. Telegram links with
a bot token from @BotFather.

### 3) Chrome extension (unpacked)

1. Start the backend (above).
2. Open `chrome://extensions`, enable **Developer mode**, click
   **Load unpacked** and select the `extension/` folder.
3. In the extension's **Options**, set the Server URL
   (`http://localhost:47831`) and the API token, then use the popup to view
   accounts, open/check them, and start/stop operation recording.

Recording is **opt-in only** (explicit Start in the popup): password values
are never captured, and input contents stay off unless you enable
`captureValues` in Options. See `extension/README.md` and §5 of the system
doc for the exact rules — including two known gaps (video-chunk upload and
trace upload currently don't land on the server; see §10 of the system
doc).

### 4) Console / AI-agent control (`poolctl`)

```bash
export ACCOUNT_POOL_TOKEN=<your token>     # or ~/.account-pool-cli.json
node cli/poolctl.mjs status --json
node cli/poolctl.mjs accounts list --json
node cli/poolctl.mjs open <account-id> --json
node cli/poolctl.mjs patterns list --json
```

Every command supports `--json` with a stable output contract
(`{ "ok": true, ... }` / `{ "ok": false, "error": {...} }`) — see
`cli/README.md`. Base URL override: `ACCOUNT_POOL_URL`
(default `http://localhost:47831`).

> CLI ↔ server contracts were aligned in the fix pass (details in §10 of
> the system doc): `poolctl check`, `runs list`, `brain train/suggest`,
> `patterns list` and `status` all work against the live server.

### 5) Local brain

```bash
cd brain
npm test          # 149 tests (vitest)
```

```ts
import { Brain, BrainV2 } from './brain/src/brain.ts';

// v1 — unchanged API
const brain = new Brain();
brain.learnFromTraces(recordedTraces);                 // Markov + frequent sequences
brain.suggestNextActions(['click@accounts']);          // top-k next actions
brain.analyzeRuns(algorithmRuns);                      // best params / region / drift

// v2 — smarter, still 100% deterministic (no AI)
const smart = new BrainV2();
smart.learnFromTraces(recordedTraces);
smart.suggestSmart(['open@dashboard', 'click@accounts']); // merged markov2 + rules, each with a `why`
smart.automationCandidates();                             // repeated workflows -> ready macro step lists
smart.analyzeRunsPro(algorithmRuns);                      // v1 + MAD anomalies + EWMA + CUSUM + robust drift
smart.optimizeParams(algorithmRuns, paramSpace);          // classical optimizer over run history

// v3 — time, planning, self-tuning, decisions (still deterministic)
import { BrainV3 } from './brain/src/brain.ts';
const brain3 = new BrainV3();
brain3.learnFromTraces(recordedTraces);
brain3.predictNextTimed(['open@inbox'], Date.now());      // next action AT this time of day
brain3.planCompletion(['open@dashboard', 'click@accounts']); // remaining steps + completion %
brain3.selfEvaluate();                                    // walk-forward hit@1/@3/MRR vs naive baseline
brain3.autoTune();                                        // grid-search winner, applied to the live config
brain3.generateProposals();                               // macro/completion proposals w/ risk flags
brain3.recordFeedback(proposalId, 'reject');              // trust halves -> pattern sinks next round
brain3.insights(algorithmRuns);                           // one aggregate: habits, routines, health, drift, proposals

// v4 — ensemble prediction, session guard, platform brains, execution, publishing
import { BrainV4, createHttpBrainServerClient } from './brain/src/brain.ts';
const brain4 = new BrainV4();
brain4.learnFromTraces(recordedTraces);
brain4.trainEnsemble();                                   // Hedge weights + calibration, persisted in the model
brain4.suggestEnsemble(['open@dashboard', 'click@accounts'], Date.now()); // flagship prediction (says if it fell back)
brain4.guardVerdict(someSession);                         // normal | unusual | anomalous vs YOUR OWN behavior, with evidence
brain4.platformPredict(['open@inbox'], 'telegram');       // per-platform brain; priorWeight shows global borrowing
await brain4.executeProposal(proposalId, yourDriver);     // APPROVED proposals only; elevated risk needs confirmElevated
await brain4.publishToServer(createHttpBrainServerClient({ baseUrl, token })); // model -> kv brain:model:v4, health -> kv brain:health
brain4.digest(previousDigest);                            // deterministic digest + deltas (no AI)

// v5 — semantic workflows, versioned library, semantic proposals, explainability
import { BrainV5 } from './brain/src/brain.ts';
const brain5 = new BrainV5();
brain5.learnFromTraces(recordedTraces);                   // + files semantic workflows into the library
brain5.abstractWorkflows();                               // semantic candidates, joined with library entries
brain5.getWorkflowLibrary();                              // versioned entries (steps, support, platforms, versions)
brain5.workflowDiff('wf-1', 1, 2);                        // step-level diff as a workflow evolves
brain5.generateSemanticProposals();                       // library -> decision-layer macros (semantic steps)
brain5.sensitivity(algorithmRuns, paramSpace);            // tornado + Morris + interactions: which params matter
brain5.forecast(algorithmRuns, 5);                        // Theil–Sen trend + 80%/95% prediction intervals
await brain5.publishToServer(client);                     // model -> kv brain:model:v5 (+ legacy v4), library -> kv brain:workflows
```

The trained model is plain JSON (`BrainModel v1` / `BrainModelV2` /
`BrainModelV3` / `BrainModelV4` / `BrainModelV5` — each version loads and upgrades the previous ones) —
store it in your own database or a file. The
deterministic core never calls any external service. An **optional AI
advisor** (off by default; providers: local Ollama or any
OpenAI-compatible endpoint *you* configure, key stored AES-256-GCM
encrypted in your own DB) can name patterns and explain suggestions via
`smart.setAIProvider(...)` + `smart.enhance(ctx)`,
`POST /api/brain/enhance`, or `poolctl brain ai …` — it only adds words,
never changes a number, and any failure degrades gracefully to the core
results. Macro candidates are also served directly by the backend:
`GET /api/brain/automation-candidates`.

## Repository layout

```
src/          Web app (React 19 + TS + Tailwind v4 + Dexie)
server/       Self-hosted backend (Node, node:sqlite, port 47831)
extension/    Chrome MV3 extension (no build step)
cli/          poolctl console tool (zero-dependency Node)
brain/        Local pattern-mining + math-assist library
docs/         System documentation
```

## Privacy & ownership summary

- Server binds `127.0.0.1` only; every API route except `/api/health`
  requires a Bearer token (only its SHA-256 hash is stored).
- Platform credentials are stored **only** as AES-256-GCM ciphertext —
  on the server (`server/data/.key` or `ACCOUNT_POOL_KEY`) and in the web
  app's vault (PBKDF2 + AES-GCM, key in memory only).
- Accounts are soft-deleted (`archived`) — never hard-deleted.
- Recording captures your actions only when you explicitly start it, in
  the one tab you started it on, with a visible on-page indicator.
