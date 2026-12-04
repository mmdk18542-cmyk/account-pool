# Changelog — Account Pool

## [1.1.0] — 2026-12-04 · "Full development"

### Web app ↔ backend sync
- **Server-first sync engine** (`src/core/serverClient.ts`, `src/core/sync.ts`):
  the web app now reads/writes through the self-hosted backend when one is
  configured, with the Dexie store as offline fallback and a reconcile pass
  that merges server and local state on reconnect.
- **Backend Server settings card** (`src/pages/BackendServerCard.tsx`):
  server URL + token configuration with live connection status.
- 12 new sync tests — web suite **30 → 42 tests**, all passing.

### Server production hardening
- **Graceful shutdown** on SIGINT/SIGTERM: in-flight requests drain, the
  SQLite WAL is checkpointed and the database is closed cleanly.
- **Backup / restore**: `POST /api/admin/backup` (snapshot via
  `VACUUM INTO` into `data/backups/`), `GET /api/admin/backups`,
  `POST /api/admin/restore` (takes a safety backup of the current DB
  before swapping).
- **Auth rate limiting**: repeated failed authentication is answered with
  `429` + `retryAfterSec`.
- **Version surface**: `GET /api/version`, and `/api/health` now reports
  version, uptime and database size.
- **Start scripts & service files**: `server/start.sh`, `server/start.bat`,
  a systemd unit (`server/account-pool.service`) and a launchd plist
  (`server/com.accountpool.server.plist`).

### Brain completion
- **`learnOnline` rebuilds the batch v4 layers** (suffix tree, platform
  brains, session guard) after incremental updates — previously they only
  refreshed on the next full learn (7 online-refresh tests).
- **Compiled brain + CLI bridge**: the brain ships a compiled `brain/dist`
  (`tsconfig.build.json`) and `brain/cli-bridge.mjs`, so `poolctl brain
  sensitivity` / `brain forecast` now run the **real brain library**
  instead of the CLI's labelled ports.
- **Published drift wins**: server insights prefers the brain-published
  drift payload (`brain:drift`, `driftSource: 'brain'`) over its own port
  (4 publish-drift tests).
- Brain suite **229 → 240 tests**, all passing; `tsc` clean.

### Packaging
- **Extension icons regenerated** as real PNGs (16/48/128) by
  `extension/make-icons.mjs` — a zero-dependency pure-Node PNG encoder
  (dark rounded tile, three-circle pool glyph). The manifest references
  resolve again.
- **`extension.zip`** distributable: the extension folder (minus `tests/`),
  ready to sideload, with icons included.
- Package versions aligned at **1.1.0** (root, `server/`, `brain/`).

### Verification (this release)
- Web: 42/42 tests, production build passes.
- Brain: 240/240 tests, `tsc` clean (src + build configs).
- Server: `tsc` build clean; live smoke — health/version, 401s, backup
  create+list, execution gates (404/409/403/201), auth rate-limit 429,
  graceful SIGTERM shutdown.
- Extension: all JS syntax-checked; driver harness all-pass.
- CLI: status / brain commands verified against the live server,
  sensitivity + forecast through the real brain bridge.

## [1.0.0] — 2026-12-04

- Initial public snapshot: web app (React + Dexie vault), self-hosted
  Node/SQLite backend (REST + SSE), Chrome MV3 extension with opt-in
  recording and a live macro driver, `poolctl` CLI with a stable `--json`
  contract, and the deterministic local brain v1–v5 (pattern mining,
  Markov/PST prediction, ensemble + calibration, optimizer + explainability,
  decision layer with approved-only execution). Full documentation in
  `docs/ACCOUNT_POOL_SYSTEM.md`.
