// Account Pool — options page logic.
const $ = (id) => document.getElementById(id);

async function load() {
  const s = await chrome.storage.local.get({
    apiBase: 'http://localhost:47831', apiToken: '', captureValues: false, chunkSeconds: 10, driverEnabled: true,
  });
  $('apiBase').value = s.apiBase;
  $('apiToken').value = s.apiToken;
  $('captureValues').checked = !!s.captureValues;
  $('chunkSeconds').value = s.chunkSeconds;
  $('driverEnabled').checked = s.driverEnabled !== false;
}

async function save() {
  const chunkSeconds = Math.min(60, Math.max(3, Number($('chunkSeconds').value) || 10));
  await chrome.storage.local.set({
    apiBase: $('apiBase').value.trim().replace(/\/+$/, '') || 'http://localhost:47831',
    apiToken: $('apiToken').value.trim(),
    captureValues: $('captureValues').checked,
    chunkSeconds,
    driverEnabled: $('driverEnabled').checked,
  });
  $('chunkSeconds').value = chunkSeconds;
  const st = $('status');
  st.textContent = 'Saved.';
  st.className = 'ok';
}

async function test() {
  await save();
  const st = $('status');
  st.textContent = 'Testing…'; st.className = '';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'API_HEALTH' });
    if (r?.ok) { st.textContent = 'Connected — server is online.'; st.className = 'ok'; }
    else { st.textContent = `Not reachable: ${r?.error || 'unknown error'}`; st.className = 'bad'; }
  } catch (e) {
    st.textContent = `Not reachable: ${e.message}`; st.className = 'bad';
  }
}

$('save').addEventListener('click', save);
$('test').addEventListener('click', test);
load();
