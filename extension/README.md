# Account Pool — Chrome Extension

Controls your **self-hosted** Account Pool backend from the browser, and — only
when you explicitly start it — records **your own** operation style (screen +
action traces) into **your own** database, so your AI agent can learn how you work.

No build step: plain JavaScript, Manifest V3.

## Load it in Chrome (unpacked)

1. Start your Account Pool backend (it listens on `http://localhost:47831`).
2. Open `chrome://extensions`, enable **Developer mode** (top right).
3. Click **Load unpacked** and select this `extension/` folder.
4. Click the extension icon → **Options & privacy**:
   - Server URL: `http://localhost:47831` (default)
   - API token: the Bearer token of your backend (stored only in
     `chrome.storage.local` on this machine).
   - **Test connection** should say the server is online.
5. Click the toolbar icon to use the popup.

## What the popup does

- Shows backend connection status.
- Lists pool accounts grouped by platform with live status.
- **Open**: asks the backend (`POST /api/control/open`) for the account's URL
  and opens it in a new tab. **Check**: asks the backend to re-check status.
- **Start/Stop recording**: starts/stops an operation-recording session on the
  current tab (see “Recording” below).

## Recording (opt-in, explicit, local-only)

- A session starts **only** when you click **Start recording**, and the backend
  session is created first (`POST /api/recordings`) — no session, no capture.
- While recording:
  - An offscreen document captures the tab's screen via
    `chrome.tabCapture` + `MediaRecorder` and uploads WebM chunks to
    `POST /api/recordings/:id/chunk` on **your** server. If the server is
    unreachable, chunks are parked in the extension's local IndexedDB and
    uploaded later — still only to your server.
  - A content script (injected into the recorded tab only) streams action
    traces — clicks with element descriptors, field metadata, navigations,
    scrolls — to `POST /api/recordings/:id/traces`.
  - A red indicator is visible in the page corner the whole time.
- **Passwords are never captured.** Other inputs are recorded as metadata
  (field name/type + value length) only, unless you turn on “Capture input
  contents” in Options (off by default) — and even then, never passwords.
- Stop any time from the popup; closing the recorded tab also ends the session.
  There is **no autostart and no background capture of any kind**.

## Permissions, one by one

| Permission | Why |
|---|---|
| `storage` | Save your server URL, API token, and recording preferences locally. |
| `activeTab` | Access the current tab only when you click Start recording / use the popup. |
| `tabs` | Open platform URLs in new tabs (Open action) and detect when the recorded tab closes (ends the session). |
| `scripting` | Inject the action recorder into the recorded tab — only while a session you started is on. |
| `tabCapture` | Get a stream of the recorded tab's screen for the session you started. |
| `offscreen` | Run the offscreen document that hosts `MediaRecorder` (MV3 service workers cannot record media directly). |
| host: `http://localhost:47831/*` | The ONLY site the extension talks to by default: your own backend. |
| optional hosts (facebook/instagram/tiktok/x/twitter/telegram/google) | Not granted by default. Chrome will ask you per-origin only if a future feature needs in-page help on a platform site; the pool itself works without them. |

There is deliberately **no `<all_urls>` host permission**.

## Backend API used

```
GET  /api/health
GET  /api/accounts
POST /api/control/open            { accountId }
POST /api/control/check           { accountId }
GET  /api/events                  (SSE; polling fallback every 30s)
POST /api/recordings              -> { id }
POST /api/recordings/:id/traces   { traces: [...] }
POST /api/recordings/:id/chunk    (video/webm body, X-Chunk-Index header)
POST /api/recordings/:id/stop
```

All requests carry `Authorization: Bearer <token>` from Options.

## Macro driver (live replay of approved brain macros)

The recorder captured your actions with element descriptors; the driver
(`content/driver.js` + the background runtime in `driverRuntime.js`) replays
them. The loop is closed entirely inside your own browser and your own
server — the brain proposes, you approve, the extension executes.

**How replay works**

1. The popup's **Approved macros** section lists proposals from
   `GET /api/brain/proposals` filtered to state `approved`, and shows the
   target tab (the current active tab) by name.
2. You press **Run** on one macro. The background runtime re-fetches the
   proposal from the server (the popup's copy is never trusted for gate
   decisions), re-checks the gates, then creates the execution run with
   `POST /api/brain/executions` — the server re-checks everything again
   (unknown proposal → 404, not approved → 409, elevated risk without
   confirmation → 403) and opens the journal.
3. The runtime injects `content/driver.js` into the target tab and walks
   the steps strictly in order (a faithful port of `brain/src/executor.ts`):
   one step at a time is messaged to the content driver, which locates the
   element, acts, and reports the action key it actually observed. The
   runtime verifies that observed key against the expected step
   (postcondition) before continuing, appends every journal entry to
   `POST /api/brain/executions/:id/steps`, and closes the run with
   `/finish`. After a navigation step the driver waits for the new page to
   load and re-injects itself.

**The gates (all of them, every run)**

- **Approved only.** Proposed / rejected / executed proposals are refused
  before any page action, client-side and server-side.
- **Explicit Run press per run.** There is no autostart, no scheduling, no
  replay triggered by anything except the Run button in the popup.
- **Elevated-risk confirm.** A macro whose steps trip the brain's risk
  flags (delete / pay / send / publish / …) shows an “I confirm this
  elevated-risk run” checkbox in the popup; Run stays disabled until it is
  ticked, and the confirmation is forwarded to the server, which enforces
  it independently.
- **Password fields are always refused.** An input step aimed at a
  password field (by recorded type or by the located element's type)
  returns `password-field-refused` and types nothing.
- **Stop anytime.** The popup's Stop button and the in-page badge's Stop
  button both set a cooperative stop flag, honored between steps; the
  remaining steps are journaled `aborted`.
- **Driver toggle.** Options → “Macro driver” can disable the driver
  entirely (on by default, and unusable until an API token is configured).
  A visible blue badge sits in the page for the whole run.

**How a step finds its element** — deterministic fallback order, first
match in document order wins at each stage: (1) the recorded CSS selector
from the recorder's `describeElement()`, (2) `#id`, (3) `tag[name="…"]`,
(4) `[aria-label="…"]` / `[placeholder="…"]`, (5) exact visible-text match
(deepest element, recorded tag preferred), (6) visible-text substring
match. The driver polls for the element for up to ~1.5 s before declaring
`element-not-found`. Observed keys are computed with the recorder's own
descriptor rules, so they compare cleanly against the recorded step keys.
Input values are set through the native value setter plus `input`/`change`
events, so framework-controlled fields (React etc.) register the change.

**Known limits**

- Pages whose DOM changed since recording may fail steps — the step is
  journaled `element-not-found` (or a postcondition mismatch aborts the
  run) instead of clicking something guessed. Re-record the flow to heal it.
- Input steps need a recorded value. The recorder only stores input
  contents when you enabled “Capture input contents” in Options (and never
  for passwords), so a macro mined from a metadata-only recording fails
  its input steps with `no-value-recorded` rather than typing nothing
  silently.
- One macro runs at a time, in one tab. Closing the target tab stops the
  run between steps.
- A step is verified by the action key the driver observed; a page that
  performs a *different* action than recorded (e.g. a button that became a
  link) fails the postcondition check and aborts the run by design.

Driver endpoints used:

```
GET  /api/brain/proposals
POST /api/brain/executions                 { proposalId, confirmElevated }
POST /api/brain/executions/:id/steps       { step: { stepIndex, action, startedAt, endedAt, attempts, status, detail? } }
POST /api/brain/executions/:id/finish      { status: completed | aborted | failed }
```

A Node fake-DOM harness for the content driver lives in
`tests/driver.harness.mjs` (`node tests/driver.harness.mjs`): selector hit
+ observed-key format, text fallback, `element-not-found`, password
refusal (both paths), a real input set, and the stop flag.

## Files

```
manifest.json          MV3 manifest (permissions above)
background.js          Service worker: API client, SSE/polling, recording state machine, message routing
driverRuntime.js       Background macro-replay orchestration (executor port, server journaling, stop)
popup/                 Popup UI (status, accounts, quick actions, recording toggle, Approved macros + Run)
content/recorder.js    Injected action recorder (session-only, privacy rules inside)
content/driver.js      Injected macro driver (replays approved steps via recorded descriptors, badge + Stop)
tests/                 Fake-DOM harness for the content driver
offscreen/             Screen capture via tabCapture + MediaRecorder, chunk upload + local parking
options/               Server/token settings, recording preferences, privacy panel
icons/                 Toolbar icons
```
