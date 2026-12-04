# Account Pool — Self-Hosted Backend

Your pool, your database, your machine. **Zero cloud, zero third-party
companies, zero runtime dependencies** — the server is plain Node.js
(`node:http`) with the built-in `node:sqlite` engine.

## Run it

```bash
cd server
npm install        # dev-only: typescript + node types (nothing at runtime)
npm start          # compiles, then listens on http://127.0.0.1:47831
```

Or from the project root: `npm run server`. Or use the packaged starters
(`start.sh` / `start.bat`) — they check Node ≥ 20, install + build on
first run, and start the server.

- **Port:** `47831` by default, override with `PORT=...`.
- **Host:** `127.0.0.1` by default, override with `HOST=...`.
- **Data dir:** `server/data` by default, override with
  `ACCOUNT_POOL_DATA_DIR=/path/to/dir` (DB, key file, backups and logs
  all live there).
- **First run** creates everything and prints the API token **once** —
  save it. Only its SHA-256 hash is stored in the database.
- Every endpoint except `GET /api/health` and `GET /api/version` needs
  `Authorization: Bearer <token>`. Callers may add `X-Pool-Actor: extension|cli|brain`
  so the audit log shows who did what.
- **Shutdown:** `SIGINT`/`SIGTERM` (Ctrl-C, `systemctl stop`) trigger a
  graceful shutdown — SSE streams end, the WAL is checkpointed into the
  main DB file, the database closes, exit code 0.

## Install as a background service

**Linux (systemd, per-user — no root):**

```bash
cd server && npm install && npm run build
cp account-pool.service ~/.config/systemd/user/   # adjust paths inside first
systemctl --user daemon-reload
systemctl --user enable --now account-pool
journalctl --user -u account-pool -f              # logs
# optional: loginctl enable-linger $USER          # keep running after logout
```

**Windows:** run `start.bat` manually, or register it with Task
Scheduler ("At log on" trigger → `server\start.bat`).

**macOS (launchd):** edit the paths in `com.accountpool.server.plist`,
copy it to `~/Library/LaunchAgents/`, then
`launchctl load -w ~/Library/LaunchAgents/com.accountpool.server.plist`.

## Backup & restore (built in)

- `POST /api/admin/backup` snapshots the whole database with SQLite
  `VACUUM INTO` into `data/backups/account-pool-backup-<timestamp>.db`
  and returns `{ name, sizeBytes }`. `GET /api/admin/backups` lists them.
- `POST /api/admin/restore {"name": "<backup file name>"}` restores:
  it first takes a `pre-restore` safety backup of the current DB, then
  swaps the file and reopens. It is **refused (409)** while execution
  runs are active or recording sessions are open. Backup names are
  strictly validated (no paths/traversal). All admin calls are
  Bearer-authed and written to the audit log.
- Via the CLI: `poolctl server backup`, `poolctl server backups`,
  `poolctl server restore <name>`.
- Note: a restore also restores that backup's API tokens and brain
  config — it is a full point-in-time rollback of the database.
- Manual backup still works too: copy `account-pool.db` (stop the
  server first, or use the endpoint above for a consistent snapshot).

## Hardening notes

- **Token comparison is constant-time** (`timingSafeEqual` over the
  SHA-256 hashes; tokens are never stored in plaintext).
- **Failed-auth rate limit:** 10 failed attempts from one IP → that IP
  is blocked for 60 s (`429 {"error":"rate_limited","retryAfterSec":…}`).
  A successful login resets the counter. In-memory by design (a restart
  clears it) — it blunts token guessing on a localhost service.
- **JSON body cap:** 2 MiB (`413` above that). Raw screen-chunk uploads
  use a separate route and are exempt.
- **Request log:** `data/server.log`, one JSON line per request
  (`at, ip, method, path, status, ms`), rotated at ~5 MB keeping 3
  files. It never contains Authorization headers, bodies, or credential
  values.

## Your database

- One single file: **`server/data/account-pool.db`** (SQLite, WAL mode).
- **Backup = copy that one file** (plus `account-pool.db-wal` if the server
  is running; safest is to stop the server first, or copy all three files).
- Restore = put the file back. That's it — no company holds your data.
- Tables: `accounts`, `platform_credentials` (AES-256-GCM ciphertext only),
  `audit_log`, `recording_sessions`, `action_traces`, `workflow_patterns`,
  `algorithm_runs`, `api_tokens` (hashes only), `kv` (brain model JSON).
- Recording screen chunks live as files in `data/recordings/<sessionId>.webm`.

## Secrets

Platform credentials sent to `POST /api/platforms/:id/credentials` are stored
**only as AES-256-GCM ciphertext**. The encryption key comes from:

1. env `ACCOUNT_POOL_KEY` (64 hex chars / base64 of 32 bytes), or
2. `server/data/.key` — generated on first run, file mode `0600`.

`GET` on the credentials endpoint never returns values, only
`{ configured, updatedAt }`.

## API surface (JSON only)

| Method | Path | What |
| --- | --- | --- |
| GET | `/api/health` | Liveness + `version`, `uptimeSec`, `dbSizeBytes`, `accounts` (no auth) |
| GET | `/api/version` | Server + Node version, start time, uptime (no auth) |
| POST | `/api/admin/backup` | Snapshot the DB into `data/backups/` (VACUUM INTO) |
| GET | `/api/admin/backups` | List DB backups |
| POST | `/api/admin/restore` | Restore from a backup (safety backup first; refused while runs/recordings are in flight) |
| GET | `/api/platforms` | 6 platforms + credential/account status |
| GET/POST | `/api/platforms/:id/credentials` | Check / store encrypted developer credentials |
| GET/POST | `/api/accounts` | List (filter `?platform=&status=&includeArchived=1`) / create |
| GET/PATCH | `/api/accounts/:id` | Read / update |
| POST | `/api/accounts/:id/archive` | Soft-delete (never hard delete) |
| POST | `/api/accounts/:id/status-check` | Stamp a health check (browser/extension verifies live and PATCHes the real status back) |
| POST | `/api/control/open` | Launch info (platform URL + account) for browser/extension control |
| POST | `/api/control/check` | Alias of `/api/accounts/:id/status-check` with body `{accountId}` (CLI + extension) |
| GET | `/api/audit` | Audit log (newest first) |
| GET/POST | `/api/recordings` | Opt-in operation-recording sessions (`{title, tabUrl}` or `{label}`) |
| GET/POST | `/api/recordings/:id/traces` | Read / bulk-insert recorded action events (`{traces}` or `{events}`) |
| POST | `/api/recordings/:id/chunk` | Append a raw `video/webm` screen chunk (`X-Chunk-Index` header) to `data/recordings/<id>.webm` |
| POST | `/api/recordings/:id/stop` | End a recording session (sets `ended_at`) |
| GET | `/api/traces` | All action traces grouped per session (brain training input; `?sessionId=` filter) |
| GET/POST | `/api/brain/model` | Read / store the trained brain model JSON (kv store) |
| GET/POST | `/api/patterns` | Mined workflow patterns (local brain) |
| GET/POST | `/api/algorithms/runs` | Log / read runs of your fixed math algorithms |
| GET | `/api/events` | **SSE live stream** of every pool change (extension/console follow along) |

CORS is limited to `chrome-extension://*` and `http://localhost` /
`http://127.0.0.1` origins.
