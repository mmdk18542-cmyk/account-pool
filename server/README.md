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

Or from the project root: `npm run server`.

- **Port:** `47831` by default, override with `PORT=...`.
- **First run** creates everything and prints the API token **once** —
  save it. Only its SHA-256 hash is stored in the database.
- Every endpoint except `GET /api/health` needs
  `Authorization: Bearer <token>`. Callers may add `X-Pool-Actor: extension|cli|brain`
  so the audit log shows who did what.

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
| GET | `/api/health` | Liveness (no auth) |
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
