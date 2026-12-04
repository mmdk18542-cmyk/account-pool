// Account Pool — fake-DOM harness for content/driver.js.
// Runs the REAL driver script in Node against a minimal DOM stub and
// proves the replay contract:
//   1. selector hit performs the click and the observed action key matches
//      the recorder's format (click@button#save)
//   2. text-content fallback finds the element when the selector is stale
//   3. a missing element returns { ok:false, detail:'element-not-found' }
//   4. password input steps are refused ('password-field-refused'), both
//      via the descriptor type and via the located element's type
//   5. a normal input step sets the value (native-setter path) and reports
//      input@input[name="email"]
//   6. the stop flag prevents the next step from acting
//
// Run: node extension/tests/driver.harness.mjs   (exit 1 on any failure)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------ DOM stub
class StubEvent {
  constructor(type, opts = {}) { this.type = type; this.bubbles = !!opts.bubbles; this.cancelable = !!opts.cancelable; }
}
class StubElement {
  constructor(tag, attrs = {}) {
    this.tagName = String(tag).toUpperCase();
    this.attributes = {};
    this.id = '';
    this.className = '';
    this.children = [];
    this.parentElement = null;
    this._text = '';
    this.value = '';
    this.checked = false;
    this.clicked = 0;
    this.focused = 0;
    this.events = [];
    this.listeners = {};
    this.style = {};
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    if (attrs.text !== undefined) { this._text = String(attrs.text); delete this.attributes.text; }
    if (attrs.value !== undefined) this.value = String(attrs.value);
  }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  setAttribute(name, value) {
    const v = String(value);
    if (name === 'id') { this.id = v; return; }
    if (name === 'class') { this.className = v; return; }
    this.attributes[name] = v;
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get innerText() { return this.textContent; }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  remove() {
    if (this.parentElement) {
      const i = this.parentElement.children.indexOf(this);
      if (i >= 0) this.parentElement.children.splice(i, 1);
      this.parentElement = null;
    }
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatchEvent(ev) { this.events.push(ev.type); return true; }
  click() {
    this.clicked += 1;
    this.events.push('click');
    for (const fn of this.listeners.click || []) fn({ type: 'click' });
  }
  focus() { this.focused += 1; }
  requestSubmit() { this.events.push('submit'); }
}

// ---- selector engine: tag, #id, [attr="v"], .class, '>' and ' ' combinators, ',' lists
function parseCompound(s) {
  const c = { tag: null, id: null, attrs: [], classes: [] };
  const re = /([a-zA-Z][a-zA-Z0-9]*)|#([^\s#.\[\]]+)|\[([^\]=]+)(?:="([^"]*)")?\]|\.([^\s#.\[\]]+)/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[1]) c.tag = m[1].toUpperCase();
    else if (m[2]) c.id = m[2];
    else if (m[3]) c.attrs.push([m[3], m[4]]);
    else if (m[5]) c.classes.push(m[5]);
  }
  return c;
}
function matchesCompound(el, c) {
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.id !== c.id) return false;
  for (const [name, v] of c.attrs) {
    const actual = el.getAttribute(name);
    if (actual === null) return false;
    if (v !== undefined && actual !== v) return false;
  }
  for (const cls of c.classes) if (!(el.className || '').split(/\s+/).includes(cls)) return false;
  return true;
}
function* walk(el) { yield el; for (const ch of el.children) yield* walk(ch); }
function queryAll(root, selector) {
  const out = [];
  for (const complex of String(selector).split(',')) {
    const tokens = complex.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    let current = [...walk(root)].filter((el) => matchesCompound(el, parseCompound(tokens[0])));
    for (let i = 1; i < tokens.length; i += 2) {
      const combinator = tokens[i] === '>' ? '>' : ' ';
      const compound = parseCompound(tokens[i + 1] || '');
      const next = [];
      for (const el of current) {
        const pool = combinator === '>' ? el.children : [...walk(el)].slice(1);
        for (const cand of pool) if (matchesCompound(cand, compound) && !next.includes(cand)) next.push(cand);
      }
      current = next;
    }
    for (const el of current) if (!out.includes(el)) out.push(el);
  }
  return out;
}

const html = new StubElement('html');
const body = new StubElement('body');
html.appendChild(body);
const documentStub = {
  documentElement: html,
  body,
  title: 'Harness page',
  querySelector(sel) { return queryAll(html, sel)[0] ?? null; },
  querySelectorAll(sel) { return queryAll(html, sel); },
  createElement(tag) { return new StubElement(tag); },
};

// ------------------------------------------------------------ page fixture
const wrap = new StubElement('div', { id: 'wrap' });
body.appendChild(wrap);
const saveBtn = new StubElement('button', { id: 'save', text: 'Save' });
wrap.appendChild(saveBtn);
const exportBtn = new StubElement('button', { id: 'exp', text: 'Export report' });
wrap.appendChild(exportBtn);
const emailInput = new StubElement('input', { name: 'email', type: 'text' });
wrap.appendChild(emailInput);
const pwdInput = new StubElement('input', { name: 'pwd', type: 'password' });
wrap.appendChild(pwdInput);
const pwd2Input = new StubElement('input', { name: 'pwd2', type: 'password' });
wrap.appendChild(pwd2Input);

// ------------------------------------------------------------ load the driver
globalThis.window = globalThis;
globalThis.document = documentStub;
globalThis.Element = StubElement;
globalThis.Event = StubEvent;
globalThis.location = { href: 'https://app.example.com/start' };
globalThis.__AP_DRIVER_CONFIG__ = { findTimeoutMs: 0 }; // no polling waits in tests
// chrome is intentionally undefined: the driver must load and run without it.

const driverSrc = readFileSync(join(here, '..', 'content', 'driver.js'), 'utf8');
vm.runInThisContext(driverSrc, { filename: 'content/driver.js' });
const driver = globalThis.__AP_DRIVER__;
if (!driver) { console.error('FAIL driver did not expose window.__AP_DRIVER__'); process.exit(1); }

// ------------------------------------------------------------ assertions
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`PASS ${name}`);
  else { failures += 1; console.log(`FAIL ${name} ${extra}`); }
}

// 1. selector hit performs + observed key matches recorder format
{
  const r = await driver.perform('click@button#save');
  check('selector hit: ok', r.ok === true, JSON.stringify(r));
  check('selector hit: clicked once', saveBtn.clicked === 1, `clicked=${saveBtn.clicked}`);
  check('selector hit: observed key is click@button#save', r.observedActionKey === 'click@button#save', `observed=${r.observedActionKey}`);
}

// 2. text fallback hit (recorded selector is stale)
{
  const r = await driver.perform({
    key: 'click@button#exportBtn',
    descriptor: { selector: '#exportBtn', tag: 'button', text: 'Export report' },
  });
  check('text fallback: ok', r.ok === true, JSON.stringify(r));
  check('text fallback: clicked the Export button', exportBtn.clicked === 1, `clicked=${exportBtn.clicked}`);
  check('text fallback: observed key in recorder format', r.observedActionKey === 'click@button#exp', `observed=${r.observedActionKey}`);
}

// 3. missing element
{
  const r = await driver.perform('click@button#ghost');
  check('missing element: not ok', r.ok === false, JSON.stringify(r));
  check('missing element: detail element-not-found', r.detail === 'element-not-found', `detail=${r.detail}`);
  check('missing element: not transient', r.transient === false, `transient=${r.transient}`);
}

// 4a. password refused via descriptor type (before any lookup/typing)
{
  const r = await driver.perform({
    key: 'input@input[name="pwd"]',
    descriptor: { tag: 'input', name: 'pwd', type: 'password' },
    value: 'should-never-be-typed',
  });
  check('password (descriptor): refused', r.ok === false && r.detail === 'password-field-refused', JSON.stringify(r));
  check('password (descriptor): field untouched', pwdInput.value === '', `value=${JSON.stringify(pwdInput.value)}`);
}

// 4b. password refused via the located element's type
{
  const r = await driver.perform({
    key: 'input@input[name="pwd2"]',
    descriptor: { tag: 'input', name: 'pwd2', type: 'text' },
    value: 'should-never-be-typed',
  });
  check('password (element): refused', r.ok === false && r.detail === 'password-field-refused', JSON.stringify(r));
  check('password (element): field untouched', pwd2Input.value === '', `value=${JSON.stringify(pwd2Input.value)}`);
}

// 5. normal input step sets the value and reports the recorder-format key
{
  const r = await driver.perform({
    key: 'input@input[name="email"]',
    descriptor: { tag: 'input', name: 'email', type: 'text' },
    value: 'user@example.com',
  });
  check('input: ok', r.ok === true, JSON.stringify(r));
  check('input: value set', emailInput.value === 'user@example.com', `value=${emailInput.value}`);
  check('input: input+change events fired', emailInput.events.includes('input') && emailInput.events.includes('change'), `events=${emailInput.events}`);
  check('input: observed key is input@input[name="email"]', r.observedActionKey === 'input@input[name="email"]', `observed=${r.observedActionKey}`);
}

// 6. stop flag prevents the next step
{
  driver.requestStop();
  const before = saveBtn.clicked;
  const r = await driver.perform('click@button#save');
  check('stop: perform refused', r.ok === false && r.detail === 'stopped', JSON.stringify(r));
  check('stop: element not clicked again', saveBtn.clicked === before, `clicked=${saveBtn.clicked} before=${before}`);
  driver.clearStop();
  const r2 = await driver.perform('click@button#save');
  check('stop cleared: performs again', r2.ok === true && saveBtn.clicked === before + 1, JSON.stringify(r2));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL HARNESS TESTS PASSED');
process.exit(failures ? 1 : 0);
