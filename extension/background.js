// Account Pool — background service worker (MV3, ES module)
// Responsibilities:
//  - API client for the user's self-hosted backend (default http://localhost:47831)
//  - Pool event stream: SSE with polling fallback
//  - Recording session state machine: idle <-> recording
//  - Message routing between popup / content recorder / offscreen document
//
// Recording is ALWAYS explicit: a session starts only from a popup click and
// stops on popup click, tab close, or server refusal. Nothing is captured in
// the background on its own. Ever.
// Macro replay is likewise ALWAYS explicit: it starts only from a popup Run
// click on an approved proposal (see driverRuntime.js for the gates).

import { createDriverRuntime } from './driverRuntime.js';

const DEFAULT_API_BASE = 'http://localhost:47831';
const POLL_INTERVAL_MS = 30000;
const OFFSCREEN_PATH = 'offscreen/offscreen.html';

// ---------------------------------------------------------------- settings
async function getSettings() {
  const s = await chrome.storage.local.get({
    apiBase: DEFAULT_API_BASE,
    apiToken: '',
    captureValues: false,
    chunkSeconds: 10,
    driverEnabled: true,
  });
  s.apiBase = String(s.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  return s;
}

// ---------------------------------------------------------------- API
async function api(path, options = {}) {
  const { apiBase, apiToken } = await getSettings();
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  const res = await fetch(`${apiBase}${path}`, { ...options, headers });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.error || ''; } catch { /* ignore */ }
    throw new Error(`API ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

const apiGet = (path) => api(path, { method: 'GET' });
const apiPost = (path, body) => api(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

// Raw binary upload for screen chunks (no JSON content type).
async function apiUploadChunk(recordingId, blob, index) {
  const { apiBase, apiToken } = await getSettings();
  const headers = { 'Content-Type': 'video/webm', 'X-Chunk-Index': String(index) };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  const res = await fetch(`${apiBase}/api/recordings/${encodeURIComponent(recordingId)}/chunk`, {
    method: 'POST', headers, body: blob,
  });
  if (!res.ok) throw new Error(`chunk upload failed: HTTP ${res.status}`);
  return true;
}

// ------------------------------------------------------- macro driver
const driverRuntime = createDriverRuntime({ apiGet, apiPost, getSettings });

// ------------------------------------------------------- recording state
// Persisted in chrome.storage.session so the popup can re-render correctly
// after the service worker restarts.
async function getRecState() {
  const { recState } = await chrome.storage.session.get({ recState: null });
  return recState || { status: 'idle', recordingId: null, tabId: null, startedAt: null };
}
async function setRecState(patch) {
  const next = { ...(await getRecState()), ...patch };
  await chrome.storage.session.set({ recState: next });
  chrome.runtime.sendMessage({ type: 'REC_STATE', state: next }).catch(() => {});
  return next;
}

// Local fallback queue for chunks when the backend is unreachable: they stay
// in memory of the offscreen document and are retried; nothing is ever sent
// anywhere except the user's own backend.

// ------------------------------------------------------- offscreen doc
let offscreenCreating = null;
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['USER_MEDIA'],
      justification: 'Screen capture for an operation-recording session the user explicitly started.',
    }).finally(() => { offscreenCreating = null; });
  }
  await offscreenCreating;
}
async function closeOffscreenIfIdle() {
  const st = await getRecState();
  if (st.status === 'recording') return;
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) await chrome.offscreen.closeDocument().catch(() => {});
}

// ------------------------------------------------------- content recorder
async function injectRecorder(tabId) {
  // Config first (captureValues comes from the user's own options; default off).
  const { captureValues } = await getSettings();
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (cfg) => { window.__AP_RECORDER_CONFIG__ = cfg; },
    args: [{ captureValues: !!captureValues }],
  });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/recorder.js'] });
}
async function stopRecorderInTab(tabId) {
  if (tabId == null) return;
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => { window.__AP_RECORDER__?.stop?.(); },
  }).catch(() => {});
}

// ------------------------------------------------------- session control
async function startRecording() {
  const st = await getRecState();
  if (st.status === 'recording') return st;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab to record.');

  // 1) Create the session in the user's own DB first — no session, no capture.
  const session = await apiPost('/api/recordings', {
    title: tab.title || 'Operation recording',
    tabUrl: tab.url || '',
    startedAt: new Date().toISOString(),
  });
  const recordingId = session?.id ?? session?.recordingId;
  if (!recordingId) throw new Error('Backend did not return a recording id.');

  await setRecState({ status: 'recording', recordingId, tabId: tab.id, startedAt: Date.now() });

  // 2) Action traces: inject the content recorder into THIS tab only.
  await injectRecorder(tab.id).catch((e) => console.warn('recorder inject failed', e));

  // 3) Screen capture: stream id for this tab -> offscreen MediaRecorder.
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  const { chunkSeconds } = await getSettings();
  await ensureOffscreen();
  await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_START', recordingId, streamId, chunkMs: Math.max(3, chunkSeconds) * 1000,
  });
  return getRecState();
}

async function stopRecording() {
  const st = await getRecState();
  if (st.status !== 'recording') return st;
  await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP' }).catch(() => {});
  await stopRecorderInTab(st.tabId);
  await apiPost(`/api/recordings/${encodeURIComponent(st.recordingId)}/stop`, {
    stoppedAt: new Date().toISOString(),
  }).catch(() => {});
  const idle = await setRecState({ status: 'idle', recordingId: null, tabId: null, startedAt: null });
  await closeOffscreenIfIdle();
  return idle;
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const st = await getRecState();
  if (st.status === 'recording' && st.tabId === tabId) await stopRecording();
});

// ------------------------------------------------------- pool events (SSE + polling fallback)
let sseAbort = null;
async function startEventStream() {
  const { apiBase, apiToken } = await getSettings();
  if (!apiToken || sseAbort) return;
  const ctrl = new AbortController();
  sseAbort = ctrl;
  try {
    const res = await fetch(`${apiBase}/api/events`, {
      headers: { Authorization: `Bearer ${apiToken}`, Accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
        if (dataLine) {
          try {
            const event = JSON.parse(dataLine.slice(5).trim());
            chrome.runtime.sendMessage({ type: 'POOL_EVENT', event }).catch(() => {});
          } catch { /* keep-alive frame */ }
        }
      }
    }
  } catch {
    // fall through to polling
  } finally {
    if (sseAbort === ctrl) sseAbort = null;
  }
}
async function pollOnce() {
  try {
    const health = await apiGet('/api/health');
    chrome.runtime.sendMessage({ type: 'POOL_HEALTH', health }).catch(() => {});
  } catch { /* offline — popup shows disconnected */ }
}
setInterval(() => { pollOnce(); if (!sseAbort) startEventStream(); }, POLL_INTERVAL_MS);
chrome.runtime.onStartup.addListener(() => { pollOnce(); startEventStream(); });
chrome.runtime.onInstalled.addListener(() => { pollOnce(); startEventStream(); });

// ------------------------------------------------------- message routing
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg?.type) {
        case 'API_HEALTH': sendResponse({ ok: true, data: await apiGet('/api/health') }); break;
        case 'API_ACCOUNTS': sendResponse({ ok: true, data: await apiGet('/api/accounts') }); break;
        case 'API_OPEN': {
          const r = await apiPost('/api/control/open', { accountId: msg.accountId });
          const url = r?.url || r?.platformUrl;
          if (url) await chrome.tabs.create({ url });
          sendResponse({ ok: true, data: r });
          break;
        }
        case 'API_CHECK': sendResponse({ ok: true, data: await apiPost('/api/control/check', { accountId: msg.accountId }) }); break;
        case 'API_PROPOSALS': sendResponse({ ok: true, data: await apiGet('/api/brain/proposals') }); break;
        case 'DRIVER_RUN': sendResponse(await driverRuntime.startMacro(msg.proposalId, { confirmElevated: !!msg.confirmElevated })); break;
        case 'DRIVER_STOP': sendResponse({ ok: true, state: await driverRuntime.stop() }); break;
        case 'DRIVER_STATE_GET': sendResponse({ ok: true, state: await driverRuntime.getState() }); break;
        case 'DRIVER_TARGET_TAB': {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          sendResponse({ ok: true, tab: tab ? { id: tab.id, title: tab.title || '', url: tab.url || '' } : null });
          break;
        }
        case 'REC_START': sendResponse({ ok: true, state: await startRecording() }); break;
        case 'REC_STOP': sendResponse({ ok: true, state: await stopRecording() }); break;
        case 'REC_STATE_GET': sendResponse({ ok: true, state: await getRecState() }); break;
        case 'TRACE_BATCH': {
          const st = await getRecState();
          if (st.status === 'recording' && st.recordingId && Array.isArray(msg.traces) && msg.traces.length) {
            await apiPost(`/api/recordings/${encodeURIComponent(st.recordingId)}/traces`, { traces: msg.traces }).catch(() => {});
          }
          sendResponse({ ok: true });
          break;
        }
        case 'CHUNK_UPLOAD': {
          // msg.blob is not serializable across contexts; offscreen uploads directly.
          sendResponse({ ok: false, error: 'chunks are uploaded by the offscreen document' });
          break;
        }
        default: sendResponse({ ok: false, error: 'unknown message type' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true; // async response
});

// Offscreen -> background notifications (chunk upload failures etc.)
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'OFFSCREEN_ERROR') console.warn('[account-pool offscreen]', msg.error);
});
