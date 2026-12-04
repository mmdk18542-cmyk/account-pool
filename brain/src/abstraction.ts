/**
 * abstraction.ts — action abstraction: lift low-level recorded actions
 * into SEMANTIC steps (brain v5, part 1).
 *
 * The recorder produces raw events (`click@input[name="email"]`,
 * `input@input[name="password"]`, `submit@form`, …). Raw mining over
 * those keys is brittle: the same login on two different sites produces
 * completely different raw sequences. This module lifts a raw trace into
 * semantic steps — `navigate`, `login{email,password}`,
 * `form-fill{name,email}`, `search-select`, `compose-send{message}`,
 * `submit`, … — where field identities are normalized to ROLES
 * (email / password / search / username / …) and hosts are stripped from
 * the signature. Semantic patterns therefore generalize across pages and
 * sites, which is what the workflow library (workflowLibrary.ts) stores.
 *
 * Method: a small declarative RULE TABLE, tried in order at each scan
 * position; first match wins; anything unmatched passes through as a
 * `raw` step (never dropped, never guessed). Every semantic step keeps
 * provenance: the raw index range it covers and the raw action keys.
 *
 * Password handling: traces NEVER contain password values (the recorder
 * stores field metadata only). A password field is detected from field
 * METADATA (`field.type === 'password'`) or, when metadata is absent,
 * from the target descriptor (`input[name="password"]`, `input#pwd`,
 * `input[type="password"]`). No value is ever read.
 *
 * Pure functions, zero dependencies, fully deterministic.
 */

import {
  actionKey,
  extractFrequentSequences,
  type FrequentSequence,
  type FrequentSequenceOptions,
  type Trace,
  type TraceEvent,
} from './patterns.js';

// ---------------------------------------------------------------------------
// Event shape: brain TraceEvent + the recorder's optional field/element
// metadata (the server spreads the stored payload into the events it
// returns, so metadata is present when traces come from the server).
// ---------------------------------------------------------------------------

export interface RecordedFieldMeta {
  tag?: string;
  /** Field type as recorded: 'text' | 'password' | 'email' | 'search' | … */
  type?: string;
  name?: string | null;
  id?: string | null;
  label?: string | null;
  placeholder?: string | null;
}

export interface RecordedElementMeta {
  tag?: string;
  id?: string | null;
  name?: string | null;
  selector?: string | null;
}

export interface AbstractableEvent extends TraceEvent {
  field?: RecordedFieldMeta;
  element?: RecordedElementMeta;
}

// ---------------------------------------------------------------------------
// Target descriptor parsing: "input[name=\"email\"]", "input#pwd",
// "input[type=\"password\"]", "button#send", selector paths
// ("html > body > form > input[name=\"q\"]" — the last segment wins).
// ---------------------------------------------------------------------------

export interface TargetDescriptor {
  tag?: string;
  id?: string;
  name?: string;
  /** The descriptor's [type="…"] attribute, when present. */
  typeAttr?: string;
  raw: string;
}

export function parseTargetDescriptor(target: string | undefined): TargetDescriptor {
  if (!target) return { raw: '' };
  const last = target.split('>').map((s) => s.trim()).filter(Boolean).pop() ?? target.trim();
  const out: TargetDescriptor = { raw: last };
  const tagMatch = /^([a-zA-Z][\w-]*)/.exec(last);
  if (tagMatch) out.tag = tagMatch[1].toLowerCase();
  const idMatch = /#([\w-]+)/.exec(last);
  if (idMatch) out.id = idMatch[1];
  const nameMatch = /\[name="([^"]*)"\]/.exec(last) ?? /\[name='([^']*)'\]/.exec(last);
  if (nameMatch) out.name = nameMatch[1];
  const typeMatch = /\[type="([^"]*)"\]/.exec(last) ?? /\[type='([^']*)'\]/.exec(last);
  if (typeMatch) out.typeAttr = typeMatch[1].toLowerCase();
  return out;
}

// ---------------------------------------------------------------------------
// Field roles. A field's identity is normalized to a ROLE so the same
// semantic step is recognized on any site: "login_email", "user_pass",
// "email_address" all become the roles email / password. The role table
// is ordered; first matching rule wins. Matching uses the field metadata
// when present, else the parsed target descriptor.
// ---------------------------------------------------------------------------

export interface FieldInfo {
  /** Normalized role: 'email' | 'password' | 'search' | 'username' | … */
  role: string;
  tag: string;
  inputType: string;
  name?: string;
  isPassword: boolean;
  isSearch: boolean;
  /** checkbox / radio — a toggle, not a text field. */
  isToggle: boolean;
}

interface RoleContext {
  inputType: string;
  tag: string;
  /** `${name} ${id}` lowercased — structural identifiers. */
  ident: string;
  /** `${label} ${placeholder}` lowercased — human-facing hints. */
  hint: string;
}

const FIELD_ROLE_RULES: Array<{ role: string; test: (c: RoleContext) => boolean }> = [
  {
    role: 'password',
    test: (c) =>
      c.inputType === 'password' ||
      /(password|passwd|pwd)/.test(c.ident) ||
      /(^|[\s_-])pass([\s_-]|$)/.test(c.ident),
  },
  { role: 'email', test: (c) => c.inputType === 'email' || /e[-_ ]?mail/.test(`${c.ident} ${c.hint}`) },
  {
    role: 'search',
    test: (c) =>
      c.inputType === 'search' ||
      /(search|query)/.test(c.ident) ||
      /(^|[-_])q([-_]|$)/.test(c.ident),
  },
  { role: 'username', test: (c) => /(user(name)?|login|account|handle)/.test(c.ident) },
  { role: 'code', test: (c) => /(otp|verification|verify|auth[-_]?code|(^|[-_])code($|[-_]))/.test(c.ident) },
  {
    role: 'phone',
    test: (c) => c.inputType === 'tel' || /(phone|mobile|(^|[-_])tel($|[-_]))/.test(c.ident),
  },
  { role: 'message', test: (c) => c.tag === 'textarea' || /(message|comment|compose|body)/.test(c.ident) },
  { role: 'title', test: (c) => /(^|[-_])title($|[-_])/.test(c.ident) },
  { role: 'amount', test: (c) => /(price|amount|cost|total)/.test(c.ident) },
  { role: 'date', test: (c) => c.inputType === 'date' || /(^|[-_])date($|[-_])/.test(c.ident) },
  { role: 'url', test: (c) => c.inputType === 'url' || /(website|(^|[-_])url($|[-_]))/.test(c.ident) },
  { role: 'name', test: (c) => /(^|[-_])name($|[-_])/.test(c.ident) },
];

function sanitizeIdent(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function deriveRole(ctx: RoleContext, rawName?: string, rawId?: string): string {
  for (const rule of FIELD_ROLE_RULES) {
    if (rule.test(ctx)) return rule.role;
  }
  if (rawName && sanitizeIdent(rawName)) return sanitizeIdent(rawName);
  if (rawId && sanitizeIdent(rawId)) return sanitizeIdent(rawId);
  if (ctx.tag === 'textarea') return 'message';
  return ctx.inputType && ctx.inputType !== 'text' ? ctx.inputType : 'text';
}

/**
 * Field information for an event, or null when the event does not touch
 * a form field. Covers typing events (`input` / `change` with field
 * metadata or a field target descriptor) and focus clicks on fields.
 */
export function fieldInfoOf(event: AbstractableEvent): FieldInfo | null {
  const type = event.type;
  const isTyping = type === 'input' || type === 'change';
  if (!isTyping && type !== 'click') return null;

  const desc = parseTargetDescriptor(event.target);
  const f = event.field;
  const el = event.element;

  const tag = (f?.tag ?? el?.tag ?? desc.tag ?? '').toLowerCase();
  const isFieldTag = tag === 'input' || tag === 'textarea' || tag === 'select';
  if (!f && !isFieldTag) return null;

  const inputType = (
    f?.type ??
    desc.typeAttr ??
    (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : 'text')
  ).toLowerCase();
  const name = f?.name ?? desc.name ?? el?.name ?? undefined;
  const id = f?.id ?? desc.id ?? el?.id ?? undefined;
  const ident = [name, id].filter((v): v is string => !!v).join(' ').toLowerCase();
  const hint = [f?.label, f?.placeholder].filter((v): v is string => !!v).join(' ').toLowerCase();

  const role = deriveRole({ inputType, tag, ident, hint }, name, id);
  return {
    role,
    tag: tag || 'input',
    inputType,
    name,
    isPassword: role === 'password',
    isSearch: role === 'search',
    isToggle: inputType === 'checkbox' || inputType === 'radio',
  };
}

/** The normalized role of the field an event touches (null if none). */
export function fieldRoleOf(event: AbstractableEvent): string | null {
  return fieldInfoOf(event)?.role ?? null;
}

// ---------------------------------------------------------------------------
// Semantic steps
// ---------------------------------------------------------------------------

export type SemanticStepKind =
  | 'navigate'
  | 'login'
  | 'form-fill'
  | 'search-select'
  | 'compose-send'
  | 'submit'
  | 'select'
  | 'toggle'
  | 'scroll'
  | 'raw';

export interface SemanticStep {
  kind: SemanticStepKind;
  /**
   * Canonical signature used for mining: roles normalized, host-free.
   * e.g. "login{email,password}", "form-fill{name,email}", "navigate".
   */
  signature: string;
  /** Field roles covered, in first-use order ([] when not applicable). */
  fields: string[];
  /** URL host of the step's first event that has one (provenance only —
   * deliberately NOT part of the signature, so patterns generalize). */
  host?: string;
  /** Name of the rule that produced this step ('raw-passthrough' if none). */
  rule: string;
  /** Raw index range covered: [rawStart, rawEnd). */
  rawStart: number;
  rawEnd: number;
  /** The raw action keys covered, in order. */
  rawKeys: string[];
}

export interface AbstractionOptions {
  /** Max timestamp gap inside one field cluster, ms. Default 60_000. */
  clusterGapMs?: number;
  /** Events scanned after a field cluster for its submit. Default 3. */
  submitWindow?: number;
  /** Events scanned after a search cluster for the result click. Default 5. */
  resultWindow?: number;
  /** Events scanned after a compose cluster for the send click. Default 5. */
  sendWindow?: number;
  /** Override the rule table (default ABSTRACTION_RULES). */
  rules?: AbstractionRule[];
}

interface ResolvedOptions {
  clusterGapMs: number;
  submitWindow: number;
  resultWindow: number;
  sendWindow: number;
}

const DEFAULTS: ResolvedOptions = {
  clusterGapMs: 60_000,
  submitWindow: 3,
  resultWindow: 5,
  sendWindow: 5,
};

// ---------------------------------------------------------------------------
// Event classification helpers (deterministic descriptor heuristics,
// documented per rule below).
// ---------------------------------------------------------------------------

function hostOf(event: AbstractableEvent): string | undefined {
  if (!event.url) return undefined;
  try {
    return new URL(event.url).host || undefined;
  } catch {
    return undefined;
  }
}

function isNavigateEvent(e: AbstractableEvent): boolean {
  return e.type === 'navigation' || e.type === 'open';
}

/** A form submit: a `submit` event, or a click on a submit-ish target. */
function isSubmitLike(e: AbstractableEvent): boolean {
  if (e.type === 'submit') return true;
  if (e.type !== 'click') return false;
  const desc = parseTargetDescriptor(e.target);
  if (desc.typeAttr === 'submit') return true;
  const hay = `${e.target ?? ''} ${e.element?.selector ?? ''}`.toLowerCase();
  return /submit/.test(hay);
}

/** A click on a search RESULT: result/suggestion/option-flavoured target, or a list item. */
function isResultLikeClick(e: AbstractableEvent): boolean {
  if (e.type !== 'click') return false;
  const desc = parseTargetDescriptor(e.target);
  if (desc.tag === 'li') return true;
  const hay = `${e.target ?? ''} ${e.element?.selector ?? ''}`.toLowerCase();
  return /(result|suggestion|option|autocomplete)/.test(hay);
}

/** A narrower standalone "pick from a list" click (the `select` rule). */
function isOptionLikeClick(e: AbstractableEvent): boolean {
  if (e.type !== 'click') return false;
  const desc = parseTargetDescriptor(e.target);
  if (desc.tag === 'li') return true;
  const hay = `${e.target ?? ''} ${e.element?.selector ?? ''}`.toLowerCase();
  return /(result|suggestion|option|autocomplete)/.test(hay);
}

/** A click on a send-ish target (the tail of compose-send). */
function isSendLikeClick(e: AbstractableEvent): boolean {
  if (e.type !== 'click') return false;
  const hay = `${e.target ?? ''} ${e.element?.selector ?? ''}`.toLowerCase();
  return /send/.test(hay);
}

function isScrollEvent(e: AbstractableEvent): boolean {
  return e.type === 'scroll';
}

function isToggleEvent(e: AbstractableEvent): boolean {
  const info = fieldInfoOf(e);
  return !!info && info.isToggle && (e.type === 'change' || e.type === 'click');
}

// ---------------------------------------------------------------------------
// Field clusters: a maximal run of field activity — typing (`input` /
// non-toggle `change`) and focus clicks on fields, allowing toggle
// changes inside the range (e.g. "remember me") without taking a role
// from them. Bounded by clusterGapMs between consecutive events.
// ---------------------------------------------------------------------------

interface FieldCluster {
  /** Index one past the last cluster event. */
  end: number;
  /** Ordered unique field roles from typing events. */
  fields: string[];
  hasPassword: boolean;
  typingCount: number;
}

function parseFieldCluster(
  events: AbstractableEvent[],
  start: number,
  opts: ResolvedOptions,
): FieldCluster | null {
  let end = start;
  let lastTs = -Infinity;
  const fields: string[] = [];
  let hasPassword = false;
  let typingCount = 0;

  for (let i = start; i < events.length; i++) {
    const e = events[i];
    const info = fieldInfoOf(e);
    const isTyping = (e.type === 'input' || e.type === 'change') && !!info && !info.isToggle;
    const isFocusClick = e.type === 'click' && !!info && !info.isToggle;
    const isInnerToggle = !!info && info.isToggle && (e.type === 'change' || e.type === 'click');
    if (!isTyping && !isFocusClick && !isInnerToggle) break;
    if (end > start && e.timestamp - lastTs > opts.clusterGapMs) break;
    if (isTyping && info) {
      typingCount += 1;
      if (!fields.includes(info.role)) fields.push(info.role);
      if (info.isPassword) hasPassword = true;
    }
    lastTs = e.timestamp;
    end = i + 1;
  }

  if (typingCount === 0) return null;
  return { end, fields, hasPassword, typingCount };
}

/**
 * Scan forward from `from` for a target event, skipping only benign
 * events (focus clicks on fields, scrolls, plus a rule-specific
 * `extraSkippable`, e.g. the Enter-submit inside a search flow).
 * Returns its index or -1.
 */
function scanFor(
  events: AbstractableEvent[],
  from: number,
  window: number,
  predicate: (e: AbstractableEvent) => boolean,
  extraSkippable?: (e: AbstractableEvent) => boolean,
): number {
  for (let i = from; i < Math.min(events.length, from + window); i++) {
    const e = events[i];
    if (predicate(e)) return i;
    const info = fieldInfoOf(e);
    const benign =
      isScrollEvent(e) || (e.type === 'click' && !!info) || (extraSkippable ? extraSkippable(e) : false);
    if (!benign) return -1;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// The rule table. Ordered; first match wins at each scan position.
// Each rule documents exactly what it recognizes.
// ---------------------------------------------------------------------------

export interface AbstractionRule {
  name: string;
  description: string;
  match: (
    events: AbstractableEvent[],
    at: number,
    opts: ResolvedOptions,
  ) => { length: number; kind: SemanticStepKind; signature: string; fields: string[] } | null;
}

function braceList(fields: string[]): string {
  return fields.length ? `{${fields.join(',')}}` : '';
}

export const ABSTRACTION_RULES: AbstractionRule[] = [
  {
    name: 'navigate',
    description:
      'A navigation / open event becomes a `navigate` step. The host is kept as provenance on the step but excluded from the signature.',
    match: (events, at) =>
      isNavigateEvent(events[at])
        ? { length: 1, kind: 'navigate', signature: 'navigate', fields: [] }
        : null,
  },
  {
    name: 'login',
    description:
      'A field cluster containing a password-role field, followed within the submit window by a submit, becomes one `login{roles}` step covering the cluster AND the submit. Password detection uses field metadata (type=password) or descriptor heuristics — never a value.',
    match: (events, at, opts) => {
      const cluster = parseFieldCluster(events, at, opts);
      if (!cluster || !cluster.hasPassword) return null;
      const submitAt = scanFor(events, cluster.end, opts.submitWindow, isSubmitLike);
      if (submitAt < 0) return null;
      return {
        length: submitAt + 1 - at,
        kind: 'login',
        signature: `login${braceList(cluster.fields)}`,
        fields: cluster.fields,
      };
    },
  },
  {
    name: 'search-select',
    description:
      'A field cluster of exactly one search-role field, followed (optionally via a submit) within the result window by a click on a result-like target, becomes one `search-select` step covering everything through that click.',
    match: (events, at, opts) => {
      const cluster = parseFieldCluster(events, at, opts);
      if (!cluster || cluster.fields.length !== 1 || cluster.fields[0] !== 'search') return null;
      // The Enter-key shape (input -> submit -> results -> click) is
      // covered by letting the scan skip one submit-like event.
      const resultAt = scanFor(
        events,
        cluster.end,
        opts.resultWindow,
        (e) => isResultLikeClick(e),
        (e) => isSubmitLike(e),
      );
      if (resultAt < 0) return null;
      return { length: resultAt + 1 - at, kind: 'search-select', signature: 'search-select', fields: cluster.fields };
    },
  },
  {
    name: 'compose-send',
    description:
      'A field cluster followed within the send window by a click on a send-like target becomes one `compose-send{roles}` step covering the cluster and the send click.',
    match: (events, at, opts) => {
      const cluster = parseFieldCluster(events, at, opts);
      if (!cluster) return null;
      const sendAt = scanFor(events, cluster.end, opts.sendWindow, isSendLikeClick);
      if (sendAt < 0) return null;
      return {
        length: sendAt + 1 - at,
        kind: 'compose-send',
        signature: `compose-send${braceList(cluster.fields)}`,
        fields: cluster.fields,
      };
    },
  },
  {
    name: 'form-fill',
    description:
      'Any remaining field cluster (one or more typed fields, no password+submit login shape, no search/send tail) becomes one `form-fill{roles}` step covering the cluster only; a following submit is its own step.',
    match: (events, at, opts) => {
      const cluster = parseFieldCluster(events, at, opts);
      if (!cluster) return null;
      return {
        length: cluster.end - at,
        kind: 'form-fill',
        signature: `form-fill${braceList(cluster.fields)}`,
        fields: cluster.fields,
      };
    },
  },
  {
    name: 'submit',
    description: 'A standalone submit event (or click on a submit target) becomes a `submit` step.',
    match: (events, at) =>
      isSubmitLike(events[at])
        ? { length: 1, kind: 'submit', signature: 'submit', fields: [] }
        : null,
  },
  {
    name: 'select',
    description:
      'A click on an option/result-like target outside a search flow (list item, suggestion, option) becomes a `select` step.',
    match: (events, at) =>
      isOptionLikeClick(events[at])
        ? { length: 1, kind: 'select', signature: 'select', fields: [] }
        : null,
  },
  {
    name: 'toggle',
    description: 'A change/click on a checkbox or radio field becomes a `toggle` step.',
    match: (events, at) =>
      isToggleEvent(events[at])
        ? { length: 1, kind: 'toggle', signature: 'toggle', fields: [] }
        : null,
  },
  {
    name: 'scroll',
    description: 'A maximal run of consecutive scroll events coalesces into one `scroll` step.',
    match: (events, at) => {
      if (!isScrollEvent(events[at])) return null;
      let length = 1;
      while (at + length < events.length && isScrollEvent(events[at + length])) length += 1;
      return { length, kind: 'scroll', signature: 'scroll', fields: [] };
    },
  },
];

// ---------------------------------------------------------------------------
// The abstractor
// ---------------------------------------------------------------------------

/**
 * Lift one raw trace into semantic steps. Rules are tried in table
 * order at each position; unmatched events pass through as `raw` steps
 * (signature = their raw action key), so coverage is always total:
 * concatenating the steps' raw ranges reproduces the whole trace.
 */
export function abstractTrace(trace: Trace, options: AbstractionOptions = {}): SemanticStep[] {
  const events = trace as AbstractableEvent[];
  const opts: ResolvedOptions = {
    clusterGapMs: options.clusterGapMs ?? DEFAULTS.clusterGapMs,
    submitWindow: options.submitWindow ?? DEFAULTS.submitWindow,
    resultWindow: options.resultWindow ?? DEFAULTS.resultWindow,
    sendWindow: options.sendWindow ?? DEFAULTS.sendWindow,
  };
  const rules = options.rules ?? ABSTRACTION_RULES;

  const steps: SemanticStep[] = [];
  let i = 0;
  while (i < events.length) {
    let matched: { length: number; kind: SemanticStepKind; signature: string; fields: string[] } | null =
      null;
    let ruleName = 'raw-passthrough';
    for (const rule of rules) {
      const m = rule.match(events, i, opts);
      if (m && m.length > 0) {
        matched = m;
        ruleName = rule.name;
        break;
      }
    }
    const length = matched ? matched.length : 1;
    const slice = events.slice(i, i + length);
    steps.push({
      kind: matched ? matched.kind : 'raw',
      signature: matched ? matched.signature : actionKey(events[i]),
      fields: matched ? matched.fields : [],
      host: slice.map(hostOf).find((h) => h !== undefined),
      rule: ruleName,
      rawStart: i,
      rawEnd: i + length,
      rawKeys: slice.map(actionKey),
    });
    i += length;
  }
  return steps;
}

/** Abstract every trace; result[i] is the semantic step list of traces[i]. */
export function abstractTraces(traces: Trace[], options: AbstractionOptions = {}): SemanticStep[][] {
  return traces.map((t) => abstractTrace(t, options));
}

/** Just the signature sequence of a trace's semantic steps. */
export function semanticSignatureSequence(trace: Trace, options: AbstractionOptions = {}): string[] {
  return abstractTrace(trace, options).map((s) => s.signature);
}

// ---------------------------------------------------------------------------
// Semantic-level frequent sequences: mine over the abstracted signature
// sequences (reusing patterns.ts machinery on pseudo-events whose type
// IS the signature). Because signatures are role-normalized and
// host-free, the same workflow on different sites merges into one
// pattern with combined support.
// ---------------------------------------------------------------------------

export function mineSemanticPatterns(
  traces: Trace[],
  options: AbstractionOptions & FrequentSequenceOptions = {},
): FrequentSequence[] {
  const pseudoTraces: Trace[] = traces.map((trace) => {
    const steps = abstractTrace(trace, options);
    return steps.map((step) => ({
      type: step.signature,
      timestamp: trace[step.rawStart]?.timestamp ?? 0,
    }));
  });
  return extractFrequentSequences(pseudoTraces, options);
}
