// Account Pool — content recorder.
// Injected ONLY while the user has explicitly started an operation-recording
// session (via chrome.scripting from the background worker, active tab only).
//
// Privacy rules enforced here:
//  - Password field values are NEVER read.
//  - Other inputs: only field metadata (tag/type/name/id/label, value length)
//    is recorded. The actual content is included ONLY if the user enabled
//    'captureValues' in the extension options (default OFF).
//  - A visible indicator sits in the page corner for the whole session.
//  - Calling window.__AP_RECORDER__.stop() (done by the background worker)
//    removes every listener and the indicator immediately.
(() => {
  if (window.__AP_RECORDER__) return; // already injected for this session

  const cfg = window.__AP_RECORDER_CONFIG__ || { captureValues: false };
  const startedAt = Date.now();
  let buffer = [];
  let flushTimer = null;
  let stopped = false;

  const now = () => Date.now() - startedAt;

  function describeElement(el) {
    if (!el || !(el instanceof Element)) return { tag: null };
    const d = {
      tag: el.tagName ? el.tagName.toLowerCase() : null,
      type: el.getAttribute?.('type') || null,
      id: el.id || null,
      name: el.getAttribute?.('name') || null,
      role: el.getAttribute?.('role') || null,
      ariaLabel: el.getAttribute?.('aria-label') || null,
      text: null,
      classes: typeof el.className === 'string' ? el.className.slice(0, 120) : null,
    };
    // Short visible label helps the AI agent recognise controls; cap it hard.
    const rawText = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    if (rawText) d.text = rawText.slice(0, 80);
    // A stable-ish selector for replay/teaching purposes.
    try {
      const parts = [];
      let node = el;
      for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
        let part = node.tagName.toLowerCase();
        if (node.id) { part += `#${node.id}`; parts.unshift(part); break; }
        if (node.getAttribute?.('name')) part += `[name="${node.getAttribute('name')}"]`;
        parts.unshift(part);
      }
      d.selector = parts.join(' > ');
    } catch { d.selector = null; }
    return d;
  }

  function fieldMeta(el) {
    const meta = {
      tag: el.tagName ? el.tagName.toLowerCase() : null,
      type: (el.getAttribute?.('type') || (el.tagName === 'TEXTAREA' ? 'textarea' : el.tagName === 'SELECT' ? 'select' : 'text')).toLowerCase(),
      name: el.getAttribute?.('name') || null,
      id: el.id || null,
      placeholder: el.getAttribute?.('placeholder') || null,
      label: null,
      valueLength: 0,
      value: undefined, // stays undefined unless captureValues && not password
    };
    try {
      if (el.id) {
        const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lab) meta.label = lab.textContent.trim().slice(0, 80);
      }
    } catch { /* ignore */ }
    const v = typeof el.value === 'string' ? el.value : '';
    meta.valueLength = v.length;
    const isPassword = meta.type === 'password' || el.getAttribute?.('autocomplete')?.includes('password');
    if (cfg.captureValues && !isPassword && v) meta.value = v.slice(0, 500);
    return meta;
  }

  function push(trace) {
    if (stopped) return;
    buffer.push({ t: now(), url: location.href, title: document.title, ...trace });
    if (buffer.length >= 20) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 1500);
  }

  function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!buffer.length) return;
    const traces = buffer; buffer = [];
    chrome.runtime.sendMessage({ type: 'TRACE_BATCH', traces }).catch(() => {});
  }

  const onClick = (e) => push({ kind: 'click', x: e.clientX, y: e.clientY, element: describeElement(e.target) });
  const onInput = (e) => push({ kind: 'input', field: fieldMeta(e.target) });
  const onChange = (e) => {
    if (e.target instanceof HTMLSelectElement || e.target?.type === 'checkbox' || e.target?.type === 'radio') {
      push({ kind: 'change', field: fieldMeta(e.target), checked: !!e.target.checked });
    }
  };
  const onSubmit = (e) => push({ kind: 'submit', element: describeElement(e.target) });
  const onNav = () => push({ kind: 'navigation' });
  const onScroll = (() => {
    let last = 0;
    return () => {
      const t = Date.now();
      if (t - last < 400) return; last = t;
      push({ kind: 'scroll', scrollX: window.scrollX, scrollY: window.scrollY });
    };
  })();

  document.addEventListener('click', onClick, true);
  document.addEventListener('input', onInput, true);
  document.addEventListener('change', onChange, true);
  document.addEventListener('submit', onSubmit, true);
  window.addEventListener('popstate', onNav);
  window.addEventListener('scroll', onScroll, { passive: true });

  // ---- visible indicator (always present while recording) ----
  const indicator = document.createElement('div');
  indicator.id = '__ap_recorder_indicator';
  indicator.textContent = '● Account Pool: recording YOUR actions (click Stop in the extension to end)';
  indicator.setAttribute('style', [
    'position:fixed', 'top:10px', 'right:10px', 'z-index:2147483647',
    'background:#b91c1c', 'color:#fff', 'font:12px/1.4 system-ui,sans-serif',
    'padding:6px 10px', 'border-radius:999px', 'box-shadow:0 2px 8px rgba(0,0,0,.35)',
    'pointer-events:none', 'opacity:.95',
  ].join(';'));
  document.documentElement.appendChild(indicator);

  push({ kind: 'session_tab_start' });

  window.__AP_RECORDER__ = {
    stop() {
      if (stopped) return;
      stopped = true;
      flush();
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('change', onChange, true);
      document.removeEventListener('submit', onSubmit, true);
      window.removeEventListener('popstate', onNav);
      window.removeEventListener('scroll', onScroll);
      indicator.remove();
      delete window.__AP_RECORDER__;
    },
  };
})();
