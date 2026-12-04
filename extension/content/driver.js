// Account Pool — content macro DRIVER.
// Injected on demand (chrome.scripting, from the background driver runtime)
// into the ONE tab the user chose in the popup, only while an APPROVED brain
// macro is being replayed after the user pressed Run.
//
// It performs one step at a time, sent by the background runtime:
//   perform(step) -> { ok, observedActionKey?, detail?, transient? }
// which is exactly the brain executor's ActionDriver contract
// (brain/src/executor.ts). Steps carry recorder-format action keys
// (click@button#save, input@input[name=email], open@host/path, ...) plus,
// when available, the recorded element descriptor (selector / text hint /
// field name+type) produced by content/recorder.js's describeElement() /
// fieldMeta(). Element lookup reuses that descriptor format exactly.
//
// Safety rules enforced here:
//  - Password fields are REFUSED, always: an input step whose descriptor or
//    whose located element is a password field returns
//    { ok:false, detail:'password-field-refused' } and types nothing.
//  - A visible "macro running" badge with a Stop button sits in the page
//    for the whole run. Stop (badge, popup, or runtime) sets a flag that is
//    honored between steps (and at the start of every perform()).
//  - A step whose element cannot be found returns
//    { ok:false, transient:false, detail:'element-not-found' } — the run's
//    journal shows the failure; nothing is guessed or clicked blindly.
(() => {
  if (window.__AP_DRIVER__) return; // already injected in this page

  const cfg = window.__AP_DRIVER_CONFIG__ || {};
  const FIND_TIMEOUT_MS = Number.isFinite(cfg.findTimeoutMs) ? cfg.findTimeoutMs : 1500;
  const FIND_POLL_MS = 100;
  const hasChrome = typeof chrome !== 'undefined' && !!chrome?.runtime?.sendMessage;

  let stopRequested = false;

  // ---------------------------------------------------------- descriptors
  // Copied semantics from content/recorder.js describeElement() so the
  // observed action keys computed here match the recorder's format exactly
  // (the server's traceTarget() prefers element.selector, then tag#id,
  // then tag[name="..."], then the bare tag).
  function describeElement(el) {
    if (!el || typeof el.tagName !== 'string') return { tag: null };
    const d = {
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute?.('type') || null,
      id: el.id || null,
      name: el.getAttribute?.('name') || null,
      role: el.getAttribute?.('role') || null,
      ariaLabel: el.getAttribute?.('aria-label') || null,
      text: null,
      classes: typeof el.className === 'string' ? el.className.slice(0, 120) : null,
    };
    const rawText = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    if (rawText) d.text = rawText.slice(0, 80);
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

  // Candidate targets for an element, in traceTarget() priority order.
  function elementTargets(d) {
    const out = [];
    if (d.selector) out.push(d.selector);
    if (d.tag) {
      const simple = d.id ? `${d.tag}#${d.id}` : d.name ? `${d.tag}[name="${d.name}"]` : d.tag;
      if (simple && !out.includes(simple)) out.push(simple);
    }
    return out;
  }

  // Candidate targets for a form field (recorder fieldMeta() has no
  // selector chain; traceTarget()'s field branch is tag#id / tag[name]).
  function fieldTargets(el, d) {
    const tag = (el.tagName || 'input').toLowerCase();
    const out = [];
    const id = el.id || d.id;
    const name = el.getAttribute?.('name') || d.name;
    if (id) out.push(`${tag}#${id}`);
    if (name) out.push(`${tag}[name="${name}"]`);
    out.push(tag);
    return out;
  }

  // Pick the observed target: if any candidate IS the expected target (or a
  // selector chain ending in it), the step is confirmed as the expected one
  // and we report the expected target; otherwise report the most specific
  // candidate so the executor's postcondition check fails honestly.
  function pickObservedTarget(candidates, expectedTarget) {
    if (expectedTarget) {
      for (const c of candidates) {
        if (c === expectedTarget || c.endsWith(` > ${expectedTarget}`) || expectedTarget.endsWith(` > ${c}`)) {
          return expectedTarget;
        }
      }
    }
    return candidates[0];
  }

  // ---------------------------------------------------------- step parsing
  // A step is either an action-key string ("click@button#save") or an
  // object { key|action, descriptor|element|field, value, url, ... }.
  function parseTargetIntoDescriptor(target, descriptor) {
    if (!target) return descriptor;
    let m;
    if ((m = /^([a-zA-Z][a-zA-Z0-9]*)#(.+)$/.exec(target))) {
      descriptor.tag = descriptor.tag || m[1].toLowerCase();
      descriptor.id = descriptor.id || m[2];
      descriptor.selector = descriptor.selector || target;
    } else if ((m = /^([a-zA-Z][a-zA-Z0-9]*)\[name="?(.*?)"?\]$/.exec(target))) {
      descriptor.tag = descriptor.tag || m[1].toLowerCase();
      descriptor.name = descriptor.name || m[2];
      descriptor.selector = descriptor.selector || `${descriptor.tag}[name="${descriptor.name}"]`;
    } else if (/^[a-zA-Z][a-zA-Z0-9]*$/.test(target)) {
      descriptor.tag = descriptor.tag || target.toLowerCase();
    } else {
      // Selector chain ("div > button#save"), "#id", ".class", "[attr=...]"
      descriptor.selector = descriptor.selector || target;
    }
    return descriptor;
  }

  function parseStep(step) {
    let key = '';
    let descriptor = {};
    let value;
    let url;
    if (typeof step === 'string') {
      key = step;
    } else if (step && typeof step === 'object') {
      key = String(step.key || step.action || '');
      const src = step.descriptor || step.element || step.field || step;
      descriptor = {
        selector: src.selector || undefined,
        tag: src.tag || undefined,
        id: src.id || undefined,
        name: src.name || undefined,
        text: src.text || src.textHint || undefined,
        ariaLabel: src.ariaLabel || src.aria || undefined,
        placeholder: src.placeholder || undefined,
        type: src.type || undefined,
      };
      if (step.value !== undefined) value = step.value;
      else if (src.value !== undefined) value = src.value;
      if (step.url) url = String(step.url);
    }
    let kind = '';
    let target;
    const at = key.indexOf('@');
    if (at >= 0) { kind = key.slice(0, at); target = key.slice(at + 1); }
    else kind = key;
    kind = kind.trim().toLowerCase();
    if (kind === 'navigate') kind = 'navigation';
    if (kind === 'open' || kind === 'navigation') {
      const raw = url || target || '';
      url = /^https?:\/\//i.test(raw) ? raw : raw ? `https://${raw}` : undefined;
    } else {
      parseTargetIntoDescriptor(target, descriptor);
    }
    return { key, kind, target, descriptor, value, url };
  }

  // ---------------------------------------------------------- element lookup
  // Deterministic fallback order (documented in extension/README.md):
  //   1. the recorded CSS selector (recorder's describeElement selector)
  //   2. #id
  //   3. tag[name="..."] / [name="..."]
  //   4. [aria-label="..."]
  //   5. exact visible-text match (same tag first, then any element)
  //   6. visible-text substring match (same order)
  // First match in document order wins at every stage. The driver's own
  // badge is never a candidate.
  const BADGE_ID = '__ap_driver_badge';
  function inBadge(el) {
    for (let n = el; n; n = n.parentElement) if (n.id === BADGE_ID) return true;
    return false;
  }
  function q(selector) {
    if (!selector) return null;
    try { return document.querySelector(selector); } catch { return null; }
  }
  function normText(el) {
    return (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
  }
  function isDescendantOf(el, ancestor) {
    for (let n = el?.parentElement; n; n = n.parentElement) if (n === ancestor) return true;
    return false;
  }
  function textScan(want, substring, preferTag) {
    let all;
    try { all = document.querySelectorAll('*'); } catch { return null; }
    const matches = [];
    for (const el of all) {
      if (!el || typeof el.tagName !== 'string' || inBadge(el)) continue;
      const t = normText(el);
      if (!t) continue;
      if (substring ? t.includes(want) : t === want) matches.push(el);
    }
    if (!matches.length) return null;
    // Ancestors aggregate their descendants' text, so a wrapper <div>
    // "matches" its button's label too. Prefer the deepest matches (those
    // with no matching descendant), then the recorded tag, then order.
    const leaves = matches.filter((el) => !matches.some((o) => o !== el && isDescendantOf(o, el)));
    const pool = leaves.length ? leaves : matches;
    if (preferTag) {
      const tagged = pool.find((el) => el.tagName.toLowerCase() === preferTag);
      if (tagged) return tagged;
    }
    return pool[0];
  }
  function findElementNow(descriptor) {
    let el = null;
    if (descriptor.selector) el = q(descriptor.selector);
    if (!el && descriptor.id) el = q(`#${descriptor.id}`);
    if (!el && descriptor.name) {
      el = q(descriptor.tag ? `${descriptor.tag}[name="${descriptor.name}"]` : `[name="${descriptor.name}"]`);
    }
    if (!el && descriptor.ariaLabel) el = q(`[aria-label="${descriptor.ariaLabel}"]`);
    if (!el && descriptor.placeholder) el = q(`[placeholder="${descriptor.placeholder}"]`);
    if (!el && descriptor.text) el = textScan(descriptor.text, false, descriptor.tag);
    if (!el && descriptor.text) el = textScan(descriptor.text, true, descriptor.tag);
    if (el && inBadge(el)) return null;
    return el || null;
  }
  async function findElement(descriptor) {
    const deadline = Date.now() + FIND_TIMEOUT_MS;
    for (;;) {
      const el = findElementNow(descriptor);
      if (el) return el;
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, FIND_POLL_MS));
    }
  }

  // ---------------------------------------------------------- page actions
  function fire(el, type) {
    try { el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })); return; } catch { /* fall through */ }
    try {
      const ev = document.createEvent('Event');
      ev.initEvent(type, true, true);
      el.dispatchEvent(ev);
    } catch { /* observability only — the action itself already happened */ }
  }
  function focusEl(el) { try { el.focus?.(); } catch { /* not focusable */ } }
  function setNativeValue(el, value) {
    try {
      let proto = null;
      if (typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement) proto = HTMLTextAreaElement.prototype;
      else if (typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement) proto = HTMLInputElement.prototype;
      const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc?.set) { desc.set.call(el, value); return; }
    } catch { /* fall back to direct assignment */ }
    el.value = value;
  }
  function isPasswordField(el, descriptor) {
    if ((descriptor.type || '').toLowerCase() === 'password') return true;
    if (!el) return false;
    const t = (el.getAttribute?.('type') || '').toLowerCase();
    if (t === 'password') return true;
    const ac = el.getAttribute?.('autocomplete') || '';
    return ac.includes('password');
  }

  // ---------------------------------------------------------- the badge
  let badge = null;
  let badgeText = null;
  function ensureBadge() {
    if (badge) return badge;
    badge = document.createElement('div');
    badge.id = BADGE_ID;
    badge.setAttribute('style', [
      'position:fixed', 'top:10px', 'left:50%', 'transform:translateX(-50%)', 'z-index:2147483647',
      'display:flex', 'align-items:center', 'gap:10px',
      'background:#1d4ed8', 'color:#fff', 'font:12px/1.4 system-ui,sans-serif',
      'padding:6px 8px 6px 12px', 'border-radius:999px', 'box-shadow:0 2px 8px rgba(0,0,0,.35)', 'opacity:.97',
    ].join(';'));
    badgeText = document.createElement('span');
    badgeText.textContent = '▶ Account Pool macro running';
    const btn = document.createElement('button');
    btn.textContent = 'Stop';
    btn.setAttribute('style', [
      'background:#fff', 'color:#1d4ed8', 'border:0', 'border-radius:999px',
      'padding:3px 10px', 'font:600 12px system-ui,sans-serif', 'cursor:pointer',
    ].join(';'));
    btn.addEventListener('click', () => {
      requestStop();
      setBadgeText('▶ Account Pool macro — stopping…');
    });
    badge.appendChild(badgeText);
    badge.appendChild(btn);
    document.documentElement.appendChild(badge);
    return badge;
  }
  function showBadge(text) { ensureBadge(); if (text) setBadgeText(text); badge.style.display = 'flex'; }
  function setBadgeText(text) { ensureBadge(); badgeText.textContent = text; }
  function hideBadge() { if (badge) badge.style.display = 'none'; }
  function finishBadge(text) {
    showBadge(text);
    setTimeout(hideBadge, 5000);
  }
  function requestStop() {
    stopRequested = true;
    if (hasChrome) chrome.runtime.sendMessage({ type: 'DRIVER_STOP' }).catch(() => {});
  }

  // ---------------------------------------------------------- perform()
  async function perform(stepInput) {
    if (stopRequested) return { ok: false, transient: false, detail: 'stopped' };
    const step = parseStep(stepInput);
    showBadge(`▶ Account Pool macro running — ${step.key || step.kind}`);

    // ---- navigation / open ----
    if (step.kind === 'open' || step.kind === 'navigation') {
      if (!step.url) return { ok: false, transient: false, detail: 'no-url' };
      let hostPath = step.url;
      try {
        const u = new URL(step.url);
        hostPath = u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '');
      } catch { /* keep raw target */ }
      const observedActionKey = `${step.kind}@${hostPath}`;
      // Report success BEFORE navigating (the page is about to unload);
      // the background runtime re-injects the driver on the new page.
      setTimeout(() => { try { location.href = step.url; } catch { /* stubbed in tests */ } }, 60);
      return { ok: true, observedActionKey, detail: 'navigating' };
    }

    // ---- input ----
    if (step.kind === 'input') {
      // Password refusal comes FIRST — before any lookup or typing.
      if ((step.descriptor.type || '').toLowerCase() === 'password') {
        return { ok: false, transient: false, detail: 'password-field-refused' };
      }
      const el = await findElement(step.descriptor);
      if (!el) return { ok: false, transient: false, detail: 'element-not-found' };
      if (isPasswordField(el, step.descriptor)) {
        return { ok: false, transient: false, detail: 'password-field-refused' };
      }
      if (step.value === undefined || step.value === null) {
        return { ok: false, transient: false, detail: 'no-value-recorded' };
      }
      focusEl(el);
      setNativeValue(el, String(step.value));
      fire(el, 'input');
      fire(el, 'change');
      const observedActionKey = `input@${pickObservedTarget(fieldTargets(el, step.descriptor), step.target)}`;
      return { ok: true, observedActionKey, detail: 'value set' };
    }

    // ---- click / submit / change ----
    if (step.kind === 'click' || step.kind === 'submit' || step.kind === 'change') {
      const el = await findElement(step.descriptor);
      if (!el) return { ok: false, transient: false, detail: 'element-not-found' };
      focusEl(el);
      const tag = el.tagName.toLowerCase();
      if (step.kind === 'submit' && tag === 'form') {
        if (typeof el.requestSubmit === 'function') el.requestSubmit();
        else fire(el, 'submit');
      } else if (step.kind === 'change' && tag === 'select' && step.value !== undefined) {
        setNativeValue(el, String(step.value));
        fire(el, 'change');
      } else if (typeof el.click === 'function') {
        el.click();
      } else {
        fire(el, 'click');
      }
      const d = describeElement(el);
      const observedActionKey = `${step.kind}@${pickObservedTarget(elementTargets(d), step.target)}`;
      return { ok: true, observedActionKey };
    }

    return { ok: false, transient: false, detail: `unsupported-step-kind:${step.kind || 'empty'}` };
  }

  // ---------------------------------------------------------- messaging
  if (hasChrome && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg?.type === 'DRIVER_PERFORM') {
        perform(msg.step).then(sendResponse, (e) => sendResponse({ ok: false, transient: false, detail: `driver error: ${e?.message || e}` }));
        return true; // async response
      }
      if (msg?.type === 'DRIVER_BADGE') {
        if (msg.action === 'hide') hideBadge();
        else if (msg.action === 'finish') finishBadge(msg.text || 'Account Pool macro finished');
        else showBadge(msg.text);
        sendResponse({ ok: true });
        return false;
      }
      if (msg?.type === 'DRIVER_SET_STOP') {
        stopRequested = !!msg.stopped;
        if (stopRequested) setBadgeText('▶ Account Pool macro — stopping…');
        sendResponse({ ok: true });
        return false;
      }
      return false;
    });
  }

  window.__AP_DRIVER__ = {
    perform,
    parseStep,
    findElementNow,
    describeElement,
    requestStop,
    clearStop() { stopRequested = false; },
    isStopped: () => stopRequested,
    showBadge,
    setBadgeText,
    hideBadge,
    version: 1,
  };
})();
