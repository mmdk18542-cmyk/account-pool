/**
 * workflowLibrary.ts — a versioned library of named workflows
 * (brain v5, part 1).
 *
 * The semantic miner (abstraction.ts) keeps rediscovering the user's
 * workflows as their habits evolve: a login gains a code field, a form
 * gains a phone field. Storing every mining result as a new workflow
 * would flood the library with near-duplicates. Instead, a mined
 * pattern that is SIMILAR ENOUGH to an existing entry (see
 * sequenceSimilarity) is appended as a new VERSION of that entry, so
 * the library holds one entry per workflow, with its full evolution —
 * and diff() can show exactly what changed between any two versions.
 *
 * Similarity (deterministic, documented): the average of
 *   - Jaccard similarity over step MULTISETS (which steps, how often —
 *     order-blind), and
 *   - LCS ratio: length of the longest common subsequence divided by
 *     the longer sequence's length (order-aware).
 * Both halves are in [0, 1]; identical sequences score exactly 1.
 *
 * Entries the user pins (`canonical: true`) are protected: ranking
 * always places them first, regardless of support.
 *
 * Pure data + pure functions, zero dependencies. All update functions
 * return a NEW library (the input is never mutated).
 */

import type { FrequentSequence } from './patterns.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WorkflowVersion {
  version: number;
  /** Semantic-step signatures of this version, in order. */
  steps: string[];
  /** Support (traces containing the pattern) when this version was mined. */
  support: number;
  updatedAt: number;
  note?: string;
}

export interface WorkflowEntry {
  id: string;
  name: string;
  /** Pinned by the user: ranks first, protected from demotion. */
  canonical: boolean;
  /** Steps of the CURRENT (latest) version. */
  semanticSteps: string[];
  /** Representative raw action-key pattern this workflow was mined from. */
  rawPattern: string[];
  /** Support of the current version. */
  support: number;
  /** Hosts/platforms the workflow was observed on, first-seen order. */
  platforms: string[];
  /** Trace/session ids this workflow was created and updated from. */
  createdFrom: string[];
  createdAt: number;
  updatedAt: number;
  versions: WorkflowVersion[];
}

export interface WorkflowLibrary {
  entries: WorkflowEntry[];
  /** Next numeric id suffix (ids are `wf-<n>`), kept for stable ids. */
  nextId: number;
}

/** A workflow mining result, ready to file into the library. */
export interface MinedWorkflow {
  semanticSteps: string[];
  support: number;
  rawPattern?: string[];
  platforms?: string[];
  traceIds?: string[];
  /** Explicit name for a NEW entry (ignored when updating an existing one). */
  name?: string;
  note?: string;
}

export function createWorkflowLibrary(): WorkflowLibrary {
  return { entries: [], nextId: 1 };
}

export function getWorkflowEntry(
  library: WorkflowLibrary,
  entryId: string,
): WorkflowEntry | undefined {
  return library.entries.find((e) => e.id === entryId);
}

// ---------------------------------------------------------------------------
// Sequence similarity: ½ multiset-Jaccard + ½ LCS ratio.
// ---------------------------------------------------------------------------

export interface SequenceSimilarity {
  /** Combined score in [0, 1] — the average of the two halves. */
  similarity: number;
  /** Multiset Jaccard: Σ min counts / Σ max counts over step signatures. */
  jaccard: number;
  /** |LCS| / max(|a|, |b|). */
  lcsRatio: number;
  lcsLength: number;
}

function lcsLength(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  let curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1]);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

export function sequenceSimilarity(a: string[], b: string[]): SequenceSimilarity {
  if (a.length === 0 && b.length === 0) {
    return { similarity: 1, jaccard: 1, lcsRatio: 1, lcsLength: 0 };
  }
  const counts = new Map<string, { a: number; b: number }>();
  for (const s of a) {
    const c = counts.get(s) ?? { a: 0, b: 0 };
    c.a += 1;
    counts.set(s, c);
  }
  for (const s of b) {
    const c = counts.get(s) ?? { a: 0, b: 0 };
    c.b += 1;
    counts.set(s, c);
  }
  let inter = 0;
  let union = 0;
  for (const c of counts.values()) {
    inter += Math.min(c.a, c.b);
    union += Math.max(c.a, c.b);
  }
  const jaccard = union === 0 ? 1 : inter / union;
  const lcs = lcsLength(a, b);
  const lcsRatio = lcs / Math.max(a.length, b.length);
  return { similarity: (jaccard + lcsRatio) / 2, jaccard, lcsRatio, lcsLength: lcs };
}

// ---------------------------------------------------------------------------
// Auto-naming: deterministic from the semantic signature. The first
// non-navigate step names the workflow; up to two following step kinds
// are appended as a "→ kind" tail.
// ---------------------------------------------------------------------------

function stepKind(signature: string): string {
  const brace = signature.indexOf('{');
  return brace >= 0 ? signature.slice(0, brace) : signature;
}

function stepFields(signature: string): string[] {
  const m = /\{([^}]*)\}/.exec(signature);
  return m ? m[1].split(',').filter(Boolean) : [];
}

function kindLabel(kind: string): string {
  const words = kind.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function stepLabel(signature: string): string {
  const kind = stepKind(signature);
  const fields = stepFields(signature);
  if (kind === 'login') return fields.length ? `Login (${fields.join(' + ')})` : 'Login';
  if (kind === 'form-fill') return fields.length ? `Form fill (${fields.join(' + ')})` : 'Form fill';
  if (kind === 'search-select') return 'Search & select';
  if (kind === 'compose-send') return 'Compose & send';
  return kindLabel(kind);
}

export function suggestWorkflowName(semanticSteps: string[]): string {
  if (semanticSteps.length === 0) return 'Empty workflow';
  const meaningful = semanticSteps.filter((s) => stepKind(s) !== 'navigate');
  const head = meaningful.length ? meaningful[0] : semanticSteps[0];
  const headIdx = semanticSteps.indexOf(head);
  const tail = semanticSteps
    .slice(headIdx + 1)
    .filter((s) => stepKind(s) !== 'navigate')
    .slice(0, 2)
    .map((s) => kindLabel(stepKind(s)));
  return [stepLabel(head), ...tail].join(' → ');
}

// ---------------------------------------------------------------------------
// addOrUpdate: file a mined pattern as a new entry or a new VERSION.
// ---------------------------------------------------------------------------

export interface AddOrUpdateOptions {
  /**
   * Minimum sequenceSimilarity to file as a new version of an existing
   * entry instead of a new entry. Default 0.6.
   */
  similarityThreshold?: number;
  /** Timestamp for createdAt/updatedAt (injectable for tests). Default Date.now(). */
  now?: number;
}

export interface AddOrUpdateResult {
  library: WorkflowLibrary;
  entry: WorkflowEntry;
  /** True when a brand-new entry was created. */
  created: boolean;
  /** The entry's current version number after the update. */
  version: number;
  /** Similarity against the matched entry (0 when a new entry was created without any candidate). */
  similarity: number;
  /**
   * True when the mined steps were IDENTICAL to the current version:
   * stats (support/platforms/sources) were refreshed but no new version
   * was minted — re-observing the same pattern is not an evolution.
   */
  refreshed: boolean;
}

function cloneLibrary(library: WorkflowLibrary): WorkflowLibrary {
  return JSON.parse(JSON.stringify(library)) as WorkflowLibrary;
}

function unionInto(target: string[], additions: string[] | undefined): string[] {
  const out = [...target];
  for (const v of additions ?? []) if (!out.includes(v)) out.push(v);
  return out;
}

function sameSteps(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((s, i) => s === b[i]);
}

export function addOrUpdateWorkflow(
  library: WorkflowLibrary,
  mined: MinedWorkflow,
  options: AddOrUpdateOptions = {},
): AddOrUpdateResult {
  const threshold = options.similarityThreshold ?? 0.6;
  const now = options.now ?? Date.now();
  const next = cloneLibrary(library);

  // Find the best-matching existing entry (ties: higher support, then
  // earlier creation — fully deterministic).
  let best: WorkflowEntry | undefined;
  let bestSim = 0;
  for (const entry of next.entries) {
    const sim = sequenceSimilarity(mined.semanticSteps, entry.semanticSteps).similarity;
    if (!best || sim > bestSim || (sim === bestSim && entry.support > best.support)) {
      best = entry;
      bestSim = sim;
    }
  }

  if (best && bestSim >= threshold) {
    if (sameSteps(mined.semanticSteps, best.semanticSteps)) {
      // Identical re-observation: refresh stats, no new version.
      best.support = mined.support;
      best.platforms = unionInto(best.platforms, mined.platforms);
      best.createdFrom = unionInto(best.createdFrom, mined.traceIds);
      if (mined.rawPattern) best.rawPattern = [...mined.rawPattern];
      best.updatedAt = now;
      const current = best.versions[best.versions.length - 1];
      if (current) current.support = mined.support;
      return {
        library: next,
        entry: best,
        created: false,
        version: current ? current.version : best.versions.length,
        similarity: bestSim,
        refreshed: true,
      };
    }
    const version = (best.versions[best.versions.length - 1]?.version ?? 0) + 1;
    best.versions.push({
      version,
      steps: [...mined.semanticSteps],
      support: mined.support,
      updatedAt: now,
      note: mined.note,
    });
    best.semanticSteps = [...mined.semanticSteps];
    best.support = mined.support;
    best.platforms = unionInto(best.platforms, mined.platforms);
    best.createdFrom = unionInto(best.createdFrom, mined.traceIds);
    if (mined.rawPattern) best.rawPattern = [...mined.rawPattern];
    best.updatedAt = now;
    return { library: next, entry: best, created: false, version, similarity: bestSim, refreshed: false };
  }

  const entry: WorkflowEntry = {
    id: `wf-${next.nextId}`,
    name: mined.name ?? suggestWorkflowName(mined.semanticSteps),
    canonical: false,
    semanticSteps: [...mined.semanticSteps],
    rawPattern: mined.rawPattern ? [...mined.rawPattern] : [],
    support: mined.support,
    platforms: [...(mined.platforms ?? [])],
    createdFrom: [...(mined.traceIds ?? [])],
    createdAt: now,
    updatedAt: now,
    versions: [
      { version: 1, steps: [...mined.semanticSteps], support: mined.support, updatedAt: now, note: mined.note },
    ],
  };
  next.nextId += 1;
  next.entries.push(entry);
  return { library: next, entry, created: true, version: 1, similarity: best ? bestSim : 0, refreshed: false };
}

/** Convenience: file a patterns.ts FrequentSequence mined over semantic signatures. */
export function addMinedSequence(
  library: WorkflowLibrary,
  sequence: FrequentSequence,
  extra: Omit<MinedWorkflow, 'semanticSteps' | 'support'> = {},
  options: AddOrUpdateOptions = {},
): AddOrUpdateResult {
  return addOrUpdateWorkflow(
    library,
    { semanticSteps: sequence.sequence, support: sequence.support, ...extra },
    options,
  );
}

// ---------------------------------------------------------------------------
// Entry maintenance
// ---------------------------------------------------------------------------

export function renameWorkflow(
  library: WorkflowLibrary,
  entryId: string,
  name: string,
): WorkflowLibrary {
  const next = cloneLibrary(library);
  const entry = getWorkflowEntry(next, entryId);
  if (!entry) throw new Error(`unknown workflow entry: ${entryId}`);
  entry.name = name;
  return next;
}

/** Pin (canonical) or unpin an entry. Pinned entries rank first. */
export function setWorkflowCanonical(
  library: WorkflowLibrary,
  entryId: string,
  canonical: boolean,
): WorkflowLibrary {
  const next = cloneLibrary(library);
  const entry = getWorkflowEntry(next, entryId);
  if (!entry) throw new Error(`unknown workflow entry: ${entryId}`);
  entry.canonical = canonical;
  return next;
}

/**
 * Ranking for display/picking: pinned (canonical) entries first, then
 * support desc, then most recently updated, then name — deterministic.
 */
export function rankWorkflows(library: WorkflowLibrary): WorkflowEntry[] {
  return [...library.entries].sort(
    (a, b) =>
      Number(b.canonical) - Number(a.canonical) ||
      b.support - a.support ||
      b.updatedAt - a.updatedAt ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}

// ---------------------------------------------------------------------------
// Version diff: step-level, LCS-aligned. Between two LCS anchors, removed
// and added steps are paired positionally as `changed`; leftovers are
// plain removed/added. Output ops are in sequence order.
// ---------------------------------------------------------------------------

export interface WorkflowStepDiffOp {
  type: 'same' | 'added' | 'removed' | 'changed';
  /** Index into version A's steps (same/removed/changed). */
  aIndex?: number;
  /** Index into version B's steps (same/added/changed). */
  bIndex?: number;
  a?: string;
  b?: string;
}

export interface WorkflowVersionDiff {
  entryId: string;
  fromVersion: number;
  toVersion: number;
  ops: WorkflowStepDiffOp[];
  added: string[];
  removed: string[];
  changed: Array<{ from: string; to: string }>;
  identical: boolean;
}

function lcsPairs(a: string[], b: string[]): Array<[number, number]> {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      pairs.push([i - 1, j - 1]);
      i -= 1;
      j -= 1;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return pairs.reverse();
}

export function diffWorkflowVersions(
  library: WorkflowLibrary,
  entryId: string,
  versionA: number,
  versionB: number,
): WorkflowVersionDiff {
  const entry = getWorkflowEntry(library, entryId);
  if (!entry) throw new Error(`unknown workflow entry: ${entryId}`);
  const a = entry.versions.find((v) => v.version === versionA);
  const b = entry.versions.find((v) => v.version === versionB);
  if (!a) throw new Error(`workflow ${entryId} has no version ${versionA}`);
  if (!b) throw new Error(`workflow ${entryId} has no version ${versionB}`);

  const ops: WorkflowStepDiffOp[] = [];
  const anchors = lcsPairs(a.steps, b.steps);
  let prevA = 0;
  let prevB = 0;

  const emitGap = (aFrom: number, aTo: number, bFrom: number, bTo: number) => {
    const removedIdx: number[] = [];
    for (let x = aFrom; x < aTo; x++) removedIdx.push(x);
    const addedIdx: number[] = [];
    for (let y = bFrom; y < bTo; y++) addedIdx.push(y);
    const paired = Math.min(removedIdx.length, addedIdx.length);
    for (let k = 0; k < paired; k++) {
      ops.push({
        type: 'changed',
        aIndex: removedIdx[k],
        bIndex: addedIdx[k],
        a: a.steps[removedIdx[k]],
        b: b.steps[addedIdx[k]],
      });
    }
    for (let k = paired; k < removedIdx.length; k++) {
      ops.push({ type: 'removed', aIndex: removedIdx[k], a: a.steps[removedIdx[k]] });
    }
    for (let k = paired; k < addedIdx.length; k++) {
      ops.push({ type: 'added', bIndex: addedIdx[k], b: b.steps[addedIdx[k]] });
    }
  };

  for (const [ai, bi] of anchors) {
    emitGap(prevA, ai, prevB, bi);
    ops.push({ type: 'same', aIndex: ai, bIndex: bi, a: a.steps[ai], b: b.steps[bi] });
    prevA = ai + 1;
    prevB = bi + 1;
  }
  emitGap(prevA, a.steps.length, prevB, b.steps.length);

  return {
    entryId,
    fromVersion: versionA,
    toVersion: versionB,
    ops,
    added: ops.filter((o) => o.type === 'added').map((o) => o.b as string),
    removed: ops.filter((o) => o.type === 'removed').map((o) => o.a as string),
    changed: ops
      .filter((o) => o.type === 'changed')
      .map((o) => ({ from: o.a as string, to: o.b as string })),
    identical: ops.every((o) => o.type === 'same'),
  };
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export function serializeWorkflowLibrary(library: WorkflowLibrary): string {
  return JSON.stringify(library);
}

export function deserializeWorkflowLibrary(json: string): WorkflowLibrary {
  const parsed = JSON.parse(json) as WorkflowLibrary;
  if (!parsed || !Array.isArray(parsed.entries) || typeof parsed.nextId !== 'number') {
    throw new Error('invalid workflow library payload');
  }
  for (const entry of parsed.entries) {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      !Array.isArray(entry.semanticSteps) ||
      !Array.isArray(entry.versions)
    ) {
      throw new Error('invalid workflow library entry');
    }
  }
  return parsed;
}
