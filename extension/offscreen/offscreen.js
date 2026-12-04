// Account Pool — offscreen document: screen capture for an explicitly
// started recording session ONLY.
//
// Flow: background obtains a tabCapture stream id (user clicked Start) and
// sends OFFSCREEN_START. We open the stream with getUserMedia, record with
// MediaRecorder, and upload webm chunks to the user's OWN backend
// (POST /api/recordings/:id/chunk). If the backend is unreachable, chunks are
// parked in this document's IndexedDB and retried — never sent anywhere else.
// No autostart: without an OFFSCREEN_START message this document does nothing.

let recorder = null;
let stream = null;
let recordingId = null;
let chunkIndex = 0;
let pendingUploads = [];

async function getSettings() {
  const s = await chrome.storage.local.get({ apiBase: 'http://localhost:47831', apiToken: '' });
  return { apiBase: String(s.apiBase).replace(/\/+$/, ''), apiToken: s.apiToken || '' };
}

// ---------------------------------------------------------- local parking (IndexedDB)
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('account-pool-chunks', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('chunks', { autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function parkChunk(rid, index, blob) {
  const db = await idb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('chunks', 'readwrite');
    tx.objectStore('chunks').add({ recordingId: rid, index, blob, parkedAt: Date.now() });
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
}
async function drainParked() {
  const db = await idb();
  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction('chunks', 'readonly');
    const out = [];
    const cur = tx.objectStore('chunks').openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) { out.push({ key: c.key, ...c.value }); c.continue(); } else resolve(out);
    };
    cur.onerror = () => reject(cur.error);
  });
  for (const row of rows) {
    const ok = await uploadChunk(row.recordingId, row.index, row.blob).catch(() => false);
    if (ok) {
      await new Promise((resolve) => {
        const tx = db.transaction('chunks', 'readwrite');
        tx.objectStore('chunks').delete(row.key);
        tx.oncomplete = resolve; tx.onerror = resolve;
      });
    }
  }
}

// ---------------------------------------------------------- upload
async function uploadChunk(rid, index, blob) {
  const { apiBase, apiToken } = await getSettings();
  const headers = { 'Content-Type': 'video/webm', 'X-Chunk-Index': String(index) };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  const res = await fetch(`${apiBase}/api/recordings/${encodeURIComponent(rid)}/chunk`, {
    method: 'POST', headers, body: blob,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return true;
}
async function handleChunk(blob) {
  if (!recordingId || !blob || blob.size === 0) return;
  const index = chunkIndex++;
  try {
    await uploadChunk(recordingId, index, blob);
    drainParked().catch(() => {});
  } catch {
    await parkChunk(recordingId, index, blob).catch(() => {});
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_ERROR', error: 'chunk parked locally (backend unreachable)' }).catch(() => {});
  }
}

// ---------------------------------------------------------- capture control
async function startCapture(msg) {
  await stopCapture();
  recordingId = msg.recordingId;
  chunkIndex = 0;
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: msg.streamId,
      },
    },
  });
  const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
  recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
  recorder.ondataavailable = (e) => { pendingUploads.push(handleChunk(e.data)); };
  recorder.start(msg.chunkMs || 10000);
}
async function stopCapture() {
  if (recorder && recorder.state !== 'inactive') {
    await new Promise((resolve) => { recorder.onstop = resolve; recorder.stop(); });
  }
  recorder = null;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  await Promise.allSettled(pendingUploads);
  pendingUploads = [];
  recordingId = null;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === 'OFFSCREEN_START') { await startCapture(msg); sendResponse({ ok: true }); }
      else if (msg?.type === 'OFFSCREEN_STOP') { await stopCapture(); sendResponse({ ok: true }); }
      else sendResponse({ ok: false });
    } catch (e) {
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_ERROR', error: String(e?.message || e) }).catch(() => {});
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});
