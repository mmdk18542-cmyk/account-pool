# poolctl — Account Pool console control

`poolctl` is a zero-dependency Node 20+ CLI for the self-hosted Account Pool
backend. It is built to be driven both by humans and **programmatically by
the user's AI agent** — every command supports `--json` with a stable,
documented output contract (below).

## Setup

```bash
chmod +x cli/poolctl.mjs          # once
./cli/poolctl.mjs status
```

Configuration (first match wins):

| Setting  | Env var              | Config file field | Default                  |
| -------- | -------------------- | ----------------- | ------------------------ |
| Token    | `ACCOUNT_POOL_TOKEN` | `token`           | *(none — requests are sent without auth)* |
| Base URL | `ACCOUNT_POOL_URL`   | `baseUrl`         | `http://localhost:47831` |

Config file: `~/.account-pool-cli.json`

```json
{ "token": "…", "baseUrl": "http://localhost:47831" }
```

The token is sent as `Authorization: Bearer <token>` on every request.
Nothing ever leaves the user's own machine — the CLI only talks to the
configured backend.

## Commands

| Command | Backend calls | Purpose |
| --- | --- | --- |
| `poolctl status` | `GET /api/health`, `GET /api/accounts` | Server health + account counts (by status / platform). Counts are best-effort: health alone is a valid status. |
| `poolctl server backup` | `POST /api/admin/backup` | Snapshot the whole server DB into `data/backups/` on the server (SQLite VACUUM INTO); prints the backup name + size. |
| `poolctl server backups` | `GET /api/admin/backups` | List DB backups stored on the server (name, bytes, created). |
| `poolctl server restore <name>` | `POST /api/admin/restore` | Restore the server DB from a backup. The server takes a `pre-restore` safety backup first, and refuses (HTTP 409, surfaced as `http_error`) while execution runs or recording sessions are in flight. Restoring also rolls back API tokens/brain config to the backup's state. |
| `poolctl accounts list [--platform <id>] [--status <s>]` | `GET /api/accounts?platform=&status=` | List pool accounts, optionally filtered. |
| `poolctl accounts show <id>` | `GET /api/accounts/:id` | Full detail for one account. |
| `poolctl open <id>` | `POST /api/control/open` `{accountId}` | Ask the backend to open/launch the account session; prints the returned launch URL/info. |
| `poolctl check <id>` | `POST /api/control/check` `{accountId}` | Ask the backend to re-check the account's live status. |
| `poolctl recordings list` | `GET /api/recordings` | List recorded workflow sessions. |
| `poolctl patterns list` | `GET /api/patterns` | List mined workflow patterns stored on the server. |
| `poolctl runs list` | `GET /api/algorithms/runs` | List recorded algorithm runs (params + score). |
| `poolctl brain train` | `GET /api/traces`, then `POST /api/brain/model` | Train the local brain (Markov + frequent sequences, same semantics as `brain/`) on recorded traces. If the server has no model endpoint, the model is saved to `cli/brain-model.json`. |
| `poolctl brain suggest "<a,b,c>" [--k 3]` | local model file, else `GET /api/brain/model` | Top-k next-action predictions after the last action in the CSV list. |
| `poolctl brain ai status` | `GET /api/brain/ai` | Show the optional AI advisor config (provider/model/baseUrl, `hasKey` — the key itself is never returned). AI is OFF by default; the deterministic brain is the core. |
| `poolctl brain ai config --provider ollama\|openai --model <m> --base-url <u> [--api-key <k>]` | `POST /api/brain/ai/config` | Configure + enable the AI advisor with the user's own endpoint/key. The key is stored AES-256-GCM encrypted in the server's own DB and never shown again. |
| `poolctl brain ai test` | `POST /api/brain/ai/test` | Ping the configured provider; fails with code `ai_test_failed` and a clear message when it is unreachable/misconfigured. |
| `poolctl brain ai off` | `POST /api/brain/ai/config` `{enabled:false}` | Disable the AI advisor (config and key are kept). |
| `poolctl brain insights` | `GET /api/brain/insights` | Brain v3 aggregate (server port of `BrainV3.insights`): top habits, routines, prediction health, per-algorithm drift status, pending proposals. |
| `poolctl brain plan "<a,b,c>"` | local model file, else `GET /api/brain/model` | Plan the completion of the workflow in progress over the model's frequent sequences (JS port of `planner.ts`): remaining steps + completion % per matching workflow. |
| `poolctl brain proposals list` | `GET /api/brain/proposals` | List decision-layer proposals (macro / completion) with risk flags, state and confidence, plus the pattern trust table. |
| `poolctl brain feedback <id> approve\|reject` | `POST /api/brain/proposals/:id/feedback` | Record a verdict on a proposal. The server updates the proposal state and the pattern's trust score (reject ×0.5, approve ×1.1, clamped [0.05, 1.5]) — the same rule as `brain/src/decisions.ts`. |
| `poolctl brain executions list` | `GET /api/brain/executions` | List macro execution runs (read-only): proposal id, status, journal length, start/end times. |
| `poolctl brain executions show <id>` | `GET /api/brain/executions/:id` | Show one execution run with its full step journal (read-only). |
| `poolctl brain workflows list` | `GET /api/brain/workflows` | List the published Brain v5 semantic workflow library: id, name, current version, support, platforms, semantic steps. `library` is `null` until a BrainV5 publishes. |
| `poolctl brain workflows diff <id> <vA> <vB>` | `GET /api/brain/workflows` | Step-level diff between two versions of one workflow (JS port of `diffWorkflowVersions`): same/added/removed/changed ops, LCS-aligned. Unknown id/version fails with code `not_found`. |
| `poolctl brain sensitivity [algorithm]` | `GET /api/algorithms/runs` | Tornado sensitivity over stored runs (optionally one algorithm): per-parameter predicted-score swing, most influential first, plus Morris screening + interaction hints when the brain library answers. **Engine**: the true brain library via `brain/cli-bridge.mjs` (see below) when `brain/dist` is built; otherwise the built-in IDW **port** (rankings agree, absolute swings are approximations). The JSON field `implementation` says which: `"brain-library"` or `"cli-port"`. |
| `poolctl brain forecast [algorithm] [--horizon 5]` | `GET /api/algorithms/runs` | Score forecast (Theil–Sen trend + MAD 80%/95% prediction intervals + P(beat best)). **Engine**: the true brain library via `brain/cli-bridge.mjs` when `brain/dist` is built (real `forecastRuns`, incl. last-segment-only fitting after a change point); otherwise the built-in **port** (recent window only, no segmentation). `implementation`: `"brain-library"` or `"cli-port"`. |

**The brain bridge (`brain/cli-bridge.mjs`):** poolctl itself stays
zero-dependency plain JS, so for `sensitivity`/`forecast` it spawns
`brain/cli-bridge.mjs`, a small Node script that imports the COMPILED
brain library (`brain/dist/`, built with `npm --prefix brain run
build`) and delegates to the real `explain.ts` functions — nothing is
re-implemented. The bridge speaks one JSON object in on stdin, one
JSON object out on stdout. If `brain/dist` is missing or the bridge
fails, poolctl silently falls back to its ports and labels the output
`implementation: "cli-port"`; rebuild the brain
(`npm --prefix brain run build`) to get `"brain-library"` back.

**Run-score convention for `sensitivity` / `forecast`:** a stored run is
usable when its `inputs` are non-empty (sensitivity only) and its score —
`outputs.score`, else `metrics.score`, else `outputs.value` /
`metrics.value` — is a finite number. When no usable runs exist, both
commands fail with the documented error shape
`{ "ok": false, "error": { "code": "insufficient_data", "message": "...found N run(s), M usable..." } }`
(exit 1) instead of printing empty tables.

**Macro execution is never driven by poolctl.** Approved proposals are
executed by the user's own agent/extension through the brain executor
library (`brain/src/executor.ts`): the agent implements an `ActionDriver`
over its own browser session, the executor walks the approved steps with
postcondition verification, transient-only retries and a cooperative
stop, and the client records the run on the server
(`POST /api/brain/executions` → `/steps` → `/finish`). The server is the
journal of record only — it never performs steps itself, and these two
commands only display that journal.

## `--json` output contract (stable)

The contract below is **stable**: fields are never renamed or removed
within a major version; new fields may be added. Parse `ok` first.

### Success

Exit code `0`, stdout is a single JSON object:

```jsonc
{ "ok": true, /* …command-specific fields… */ }
```

Command-specific fields:

- `status` → `{ server, health, counts: { accounts, byStatus, byPlatform } }`
- `accounts list` → `{ accounts: [ …account objects as returned by the API… ] }`
- `accounts show` → `{ account: { … } }`
- `open` / `check` → the backend's response fields merged at top level
  (e.g. `{ ok: true, launchUrl, … }` / `{ ok: true, status, checkedAt, … }`).
- `recordings list` → `{ recordings: [ … ] }`
- `patterns list` → `{ patterns: [ { sequence: string[], support, count, supportRatio } ] }`
- `runs list` → `{ runs: [ … ] }`
- `brain train` → `{ traces, events, savedTo: "server" | "<path>", topPatterns: [ … ], model: { version: 1, trainedAt, markov, patterns } }`
- `brain suggest` → `{ current, suggestions: [ { action, probability, count } ] }`
  (`probability` in [0, 1], sorted descending.)
- `brain ai status` / `brain ai config` / `brain ai off` → the server's AI
  status object `{ enabled, provider, model, baseUrl, hasKey, configured }`
  (never the key). `brain ai test` → `{ provider, model, latencyMs, reply }`.
- `brain insights` → the server's insights object `{ topHabits, routineCount,
  routines, predictionHealth, driftStatus, pendingProposals, sessionCount }`.
- `brain plan` → `{ partial, plans: [ { workflow, matchMode, completionPercent,
  remainingSteps, nextStep, support } ] }`.
- `brain proposals list` → `{ proposals: [ … ], trust: { patternKey: number } }`.
- `brain feedback` → `{ proposal: { …, state }, trust: number }` (the pattern's
  updated trust score).
- `brain executions list` → `{ executions: [ { id, proposalId, status,
  startedAt, endedAt, journal: [ … ], actor } ] }`.
- `brain executions show` → the execution run object merged at top level
  (`{ ok: true, id, proposalId, status, startedAt, endedAt, journal, actor }`).

### Failure

Exit code `1`, stdout is still a single JSON object in `--json` mode:

```jsonc
{ "ok": false, "error": { "code": "unreachable" | "http_error" | "no_model" | "usage" | "insufficient_data" | "not_found" | "error",
                          "message": "human-readable explanation",
                          "status": 404 /* only for http_error */ } }
```

Exit code `2` means a usage error (unknown/missing command); the usage
text is printed to stderr and no JSON is emitted.

### Notes for agent callers

- Always pass `--json` and check both the exit code and `ok`.
- `brain suggest` works fully offline once a model exists in
  `cli/brain-model.json`.
- Human (non-`--json`) output is tabular and may change cosmetically;
  do not parse it.
