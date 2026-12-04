// Account Pool — popup. All backend traffic goes through the background
// service worker (single API client + token handling there).
const $ = (sel) => document.querySelector(sel);

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ type, ...extra });
}
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  setTimeout(() => { el.hidden = true; }, 3200);
}

const PLATFORM_NAMES = {
  'google-workspace': 'Google Workspace', facebook: 'Facebook', instagram: 'Instagram',
  tiktok: 'TikTok', x: 'X', telegram: 'Telegram',
};

async function renderConnection() {
  try {
    const r = await send('API_HEALTH');
    const ok = r?.ok;
    $('#conn').textContent = ok ? '● server online' : '● server offline';
    $('#conn').className = `conn ${ok ? 'on' : 'off'}`;
    return ok;
  } catch {
    $('#conn').textContent = '● server offline';
    $('#conn').className = 'conn off';
    return false;
  }
}

async function renderAccounts() {
  const main = $('#accounts');
  const r = await send('API_ACCOUNTS').catch(() => null);
  const accounts = r?.data?.accounts || r?.data || [];
  if (!r?.ok || !Array.isArray(accounts) || accounts.length === 0) {
    main.innerHTML = '<p class="empty">No accounts yet — add them in the Account Pool web app.</p>';
    return;
  }
  const groups = new Map();
  for (const a of accounts) {
    const key = a.platformId || a.platform || 'other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  main.innerHTML = '';
  for (const [platform, list] of groups) {
    const h = document.createElement('div');
    h.className = 'platform';
    h.textContent = PLATFORM_NAMES[platform] || platform;
    main.appendChild(h);
    for (const a of list) {
      const row = document.createElement('div');
      row.className = 'account';
      const status = (a.status || 'pending').toLowerCase();
      row.innerHTML = `
        <span class="dot ${status}"></span>
        <div class="who">
          <div class="label"></div>
          <div class="sub"></div>
        </div>
        <button class="small" data-act="open">Open</button>
        <button class="small ghost" data-act="check">Check</button>`;
      row.querySelector('.label').textContent = a.label || a.handle || a.id;
      row.querySelector('.sub').textContent = `${a.handle ? '@' + a.handle + ' · ' : ''}${status}`;
      row.querySelector('[data-act="open"]').addEventListener('click', async () => {
        const res = await send('API_OPEN', { accountId: a.id });
        toast(res?.ok ? 'Opening…' : `Open failed: ${res?.error || 'unknown error'}`);
      });
      row.querySelector('[data-act="check"]').addEventListener('click', async (e) => {
        e.target.textContent = '…';
        const res = await send('API_CHECK', { accountId: a.id });
        toast(res?.ok ? `Status: ${res.data?.status || 'checked'}` : `Check failed: ${res?.error || 'unknown error'}`);
        await renderAccounts();
      });
      main.appendChild(row);
    }
  }
}

async function renderRecording() {
  const r = await send('REC_STATE_GET').catch(() => null);
  const recording = r?.state?.status === 'recording';
  $('#recbar').classList.toggle('active', recording);
  $('#recLabel').textContent = recording ? 'Operation recording: ON (this tab)' : 'Operation recording: off';
  const btn = $('#recBtn');
  btn.textContent = recording ? 'Stop recording' : 'Start recording';
  btn.classList.toggle('stop', recording);
}

// ------------------------------------------------------------ macros
async function renderMacros() {
  const list = $('#macroList');
  const tabRes = await send('DRIVER_TARGET_TAB').catch(() => null);
  $('#macroTab').textContent = tabRes?.tab ? `target tab: ${tabRes.tab.title || tabRes.tab.url || 'current tab'}` : 'target tab: none';
  const r = await send('API_PROPOSALS').catch(() => null);
  const proposals = r?.data?.proposals || (Array.isArray(r?.data) ? r.data : []);
  const approved = proposals.filter((p) => p.state === 'approved');
  if (!r?.ok) { list.innerHTML = '<p class="empty">Could not load macros — is the local server running?</p>'; return; }
  if (!approved.length) { list.innerHTML = '<p class="empty">No approved macros yet — approve a brain proposal first.</p>'; return; }
  list.innerHTML = '';
  for (const p of approved) {
    const elevated = p.risk === 'elevated' || p.requiresApproval === true;
    const steps = Array.isArray(p.steps) ? p.steps : [];
    const row = document.createElement('div');
    row.className = 'macro';
    row.innerHTML = `
      <div class="label"></div>
      <div class="sub"></div>
      <div class="rowline">
        <span class="risk ${elevated ? 'elevated' : ''}">${elevated ? 'elevated risk' : 'standard'}</span>
        <label class="confirmline" ${elevated ? '' : 'hidden'}>
          <input type="checkbox" class="elev-confirm"> I confirm this elevated-risk run
        </label>
        <span style="flex:1"></span>
        <button class="small run">Run</button>
      </div>`;
    row.querySelector('.label').textContent = steps.slice(0, 2).join(' → ') + (steps.length > 2 ? ` → +${steps.length - 2} more` : '') || p.id;
    row.querySelector('.sub').textContent = `${p.kind || 'macro'} · ${steps.length} steps · confidence ${Math.round((p.confidence || 0) * 100)}% · ${p.id}`;
    const runBtn = row.querySelector('.run');
    const confirmBox = row.querySelector('.elev-confirm');
    if (elevated) {
      runBtn.disabled = true;
      runBtn.style.opacity = '.5';
      confirmBox.addEventListener('change', () => {
        runBtn.disabled = !confirmBox.checked;
        runBtn.style.opacity = confirmBox.checked ? '1' : '.5';
      });
    }
    runBtn.addEventListener('click', async () => {
      runBtn.disabled = true;
      const res = await send('DRIVER_RUN', { proposalId: p.id, confirmElevated: elevated ? !!confirmBox.checked : false });
      if (!res?.ok) { toast(`Run refused: ${res?.error || 'unknown error'}`); runBtn.disabled = elevated ? !confirmBox.checked : false; }
      else toast('Macro running — watch the page badge, or Stop here.');
      await renderDriverState();
    });
    list.appendChild(row);
  }
}

async function renderDriverState() {
  const r = await send('DRIVER_STATE_GET').catch(() => null);
  const st = r?.state;
  const bar = $('#macroRun');
  if (!st || st.status === 'idle') { bar.hidden = true; return; }
  bar.hidden = false;
  if (st.status === 'running') {
    $('#macroProgress').textContent = `Running: step ${(st.stepIndex || 0) + 1}/${st.totalSteps || '?'} — ${st.currentAction || '…'}`;
    $('#macroStop').hidden = false;
  } else {
    $('#macroProgress').textContent = `Last run: ${st.finalStatus || 'done'}${st.error ? ` — ${st.error}` : ''}`;
    $('#macroStop').hidden = true;
  }
}

$('#macroStop').addEventListener('click', async () => {
  await send('DRIVER_STOP');
  toast('Stop requested — the macro halts between steps.');
});

$('#recBtn').addEventListener('click', async () => {
  const r = await send('REC_STATE_GET').catch(() => null);
  const recording = r?.state?.status === 'recording';
  const res = await send(recording ? 'REC_STOP' : 'REC_START');
  if (!res?.ok && res?.error) toast(res.error);
  else if (res && !recording && !res.state) toast('Could not start recording — is the local server running?');
  await renderRecording();
});
$('#refresh').addEventListener('click', async () => { await renderConnection(); await renderAccounts(); await renderRecording(); await renderMacros(); await renderDriverState(); });
$('#openOptions').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'REC_STATE') renderRecording();
  if (msg?.type === 'DRV_STATE') { renderDriverState(); if (msg.state?.status === 'done') renderMacros(); }
  if (msg?.type === 'POOL_EVENT') { renderAccounts(); }
});

(async () => {
  await renderConnection();
  await renderAccounts();
  await renderRecording();
  await renderMacros();
  await renderDriverState();
})();
