/**
 * pst.ts — Prediction Suffix Tree (brain v4, part 1).
 *
 * A VARIABLE-ORDER Markov predictor. Fixed-order chains (markov2.ts)
 * must pick one context length for every branch: order 1 wastes the
 * branches where three steps of history decide the outcome, order 3
 * starves the branches where a single step is all the evidence there
 * is. A prediction suffix tree instead grows a context tree over the
 * action sequences and marks each node as a STATE (an "informative
 * context") only when the data justifies that much context on that
 * branch:
 *
 *   GROWTH / STATE CRITERION (deterministic, documented):
 *   every context up to `maxDepth` is counted. A node at depth >= 1 is
 *   a state iff
 *     (a) its context was observed at least `minCount` times, AND
 *     (b) its next-action distribution differs enough from its
 *         PARENT's distribution:
 *             delta(node) = max over actions a of
 *                           | P(a | node) - P(a | parent) |
 *         with delta(node) >= `minDelta`.
 *   The root (empty context, the global distribution) is always a
 *   state. Deeper contexts whose parent chain contains no informative
 *   node can still become states themselves — the criterion is judged
 *   per node against its own parent, never inherited.
 *
 * PREDICTION: walk from the root down the branch spelled by the
 * context's suffix (most recent action first) and answer from the
 * DEEPEST STATE on that path — the longest matching informative
 * context. Shorter contexts win automatically on branches where extra
 * history adds nothing, because those deeper nodes never became
 * states. Every prediction explains itself: the context actually
 * used, its depth, its raw counts, and its delta vs its parent.
 *
 * Pure deterministic counting — no ML, no dependencies. The model is
 * a plain JSON-serializable object.
 */

import { toKeySequence, type Trace } from './patterns.js';

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface PstOptions {
  /** Deepest context grown, 1..8. Default 4. */
  maxDepth?: number;
  /** Minimum observations for a context to become a state. Default 3. */
  minCount?: number;
  /**
   * Minimum max-probability delta vs the parent distribution for a
   * context to become a state, in (0, 1]. Default 0.15.
   */
  minDelta?: number;
}

export interface PstNode {
  /** Next-action counts observed after this node's context. */
  counts: Record<string, number>;
  /** Total observations of this context (= sum of counts). */
  total: number;
  /**
   * Children extend the context by ONE EARLIER action: the child under
   * key `x` of the node for context C is the node for [x, ...C].
   */
  children: Record<string, PstNode>;
  /** True when this node passed the state criterion (root: always). */
  isState: boolean;
  /** max_a |P(a|node) - P(a|parent)|; 0 for the root. */
  divergenceFromParent: number;
}

export interface PstModel {
  version: 1;
  maxDepth: number;
  minCount: number;
  minDelta: number;
  root: PstNode;
  /** Distinct action keys seen. */
  vocabSize: number;
  /** Total events trained on. */
  totalTokens: number;
  traceCount: number;
  /** Total context nodes in the tree (states + purely structural nodes). */
  nodeCount: number;
  /** Nodes that passed the state criterion (root included). */
  stateCount: number;
}

function emptyNode(): PstNode {
  return { counts: {}, total: 0, children: {}, isState: false, divergenceFromParent: 0 };
}

export function emptyPstModel(options: PstOptions = {}): PstModel {
  const maxDepth = options.maxDepth ?? 4;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 8) {
    throw new RangeError('pst: maxDepth must be an integer in 1..8');
  }
  const minCount = options.minCount ?? 3;
  if (!Number.isInteger(minCount) || minCount < 1) {
    throw new RangeError('pst: minCount must be a positive integer');
  }
  const minDelta = options.minDelta ?? 0.15;
  if (!(minDelta > 0 && minDelta <= 1)) {
    throw new RangeError('pst: minDelta must be in (0, 1]');
  }
  const root = emptyNode();
  root.isState = true;
  return {
    version: 1,
    maxDepth,
    minCount,
    minDelta,
    root,
    vocabSize: 0,
    totalTokens: 0,
    traceCount: 0,
    nodeCount: 1,
    stateCount: 1,
  };
}

// ---------------------------------------------------------------------------
// Training
// ---------------------------------------------------------------------------

function distributionOf(node: PstNode): Record<string, number> {
  const dist: Record<string, number> = {};
  if (node.total <= 0) return dist;
  for (const [action, count] of Object.entries(node.counts)) {
    dist[action] = count / node.total;
  }
  return dist;
}

function maxDelta(child: PstNode, parentDist: Record<string, number>): number {
  const childDist = distributionOf(child);
  let delta = 0;
  const actions = new Set([...Object.keys(childDist), ...Object.keys(parentDist)]);
  for (const action of actions) {
    const d = Math.abs((childDist[action] ?? 0) - (parentDist[action] ?? 0));
    if (d > delta) delta = d;
  }
  return delta;
}

/** Mark states over the whole tree: criterion judged per node vs its parent. */
function markStates(model: PstModel): void {
  let stateCount = 0;
  const walk = (node: PstNode, parentDist: Record<string, number> | null, depth: number): void => {
    const dist = distributionOf(node);
    if (depth === 0) {
      node.isState = true;
      node.divergenceFromParent = 0;
    } else {
      node.divergenceFromParent = parentDist ? maxDelta(node, parentDist) : 0;
      node.isState = node.total >= model.minCount && node.divergenceFromParent >= model.minDelta;
    }
    if (node.isState) stateCount += 1;
    for (const child of Object.values(node.children)) walk(child, dist, depth + 1);
  };
  walk(model.root, null, 0);
  model.stateCount = stateCount;
}

function countNodes(node: PstNode): number {
  let n = 1;
  for (const child of Object.values(node.children)) n += countNodes(child);
  return n;
}

function trainSequencesInto(model: PstModel, sequences: string[][]): void {
  const vocab = new Set<string>();
  for (const keys of sequences) {
    model.traceCount += 1;
    for (const key of keys) {
      vocab.add(key);
      model.totalTokens += 1;
    }
    // For each position i (predicting keys[i]), walk down the context
    // path spelled by keys[i-1], keys[i-2], ... and count keys[i] at
    // every depth along it (root = empty context included).
    for (let i = 0; i < keys.length; i++) {
      const target = keys[i];
      let node = model.root;
      node.counts[target] = (node.counts[target] ?? 0) + 1;
      node.total += 1;
      const deepest = Math.min(model.maxDepth, i);
      for (let d = 1; d <= deepest; d++) {
        const earlier = keys[i - d];
        if (!node.children[earlier]) node.children[earlier] = emptyNode();
        node = node.children[earlier];
        node.counts[target] = (node.counts[target] ?? 0) + 1;
        node.total += 1;
      }
    }
  }
  model.vocabSize = vocab.size;
  model.nodeCount = countNodes(model.root);
  markStates(model);
}

/** Train a prediction suffix tree on action-key sequences. */
export function trainPstFromSequences(sequences: string[][], options: PstOptions = {}): PstModel {
  const model = emptyPstModel(options);
  trainSequencesInto(model, sequences);
  return model;
}

/** Train a prediction suffix tree on recorded traces. */
export function trainPst(traces: Trace[], options: PstOptions = {}): PstModel {
  return trainPstFromSequences(traces.map(toKeySequence), options);
}

// ---------------------------------------------------------------------------
// Prediction
// ---------------------------------------------------------------------------

export interface PstExplanation {
  /** The context actually used (chronological order), i.e. the state matched. */
  contextUsed: string[];
  /** Depth of the state used = length of contextUsed. */
  depth: number;
  /** Times that context was observed in training. */
  contextCount: number;
  /** Raw (context -> action) count behind this prediction. */
  count: number;
  /** The state's max-probability delta vs its parent distribution. */
  divergenceFromParent: number;
}

export interface PstPrediction {
  action: string;
  probability: number;
  count: number;
  explanation: PstExplanation;
}

interface ResolvedState {
  node: PstNode;
  /** Context of the state, most-recent-first (tree order). */
  reversedContext: string[];
}

/**
 * Resolve a chronological context to the deepest STATE on its suffix
 * path — the longest matching informative context.
 */
function resolveState(model: PstModel, context: string[]): ResolvedState {
  let node = model.root;
  let best: ResolvedState = { node: model.root, reversedContext: [] };
  const path: string[] = [];
  const deepest = Math.min(model.maxDepth, context.length);
  for (let d = 1; d <= deepest; d++) {
    const earlier = context[context.length - d];
    const child = node.children[earlier];
    if (!child) break;
    node = child;
    path.push(earlier);
    if (node.isState) best = { node, reversedContext: [...path] };
  }
  return best;
}

function explanationFor(state: ResolvedState, count: number): PstExplanation {
  return {
    contextUsed: [...state.reversedContext].reverse(),
    depth: state.reversedContext.length,
    contextCount: state.node.total,
    count,
    divergenceFromParent: state.node.divergenceFromParent,
  };
}

/**
 * Predict the top-k next actions after `context` (action keys,
 * most recent last), from the deepest informative context on its path.
 */
export function predictNextPst(model: PstModel, context: string[], k = 3): PstPrediction[] {
  if (model.totalTokens === 0 || model.root.total === 0) return [];
  const state = resolveState(model, context);
  const node = state.node;
  return Object.entries(node.counts)
    .map(([action, count]) => ({
      action,
      count,
      probability: node.total > 0 ? count / node.total : 0,
      explanation: explanationFor(state, count),
    }))
    .sort(
      (a, b) =>
        b.probability - a.probability || b.count - a.count || a.action.localeCompare(b.action),
    )
    .slice(0, Math.max(0, k));
}

/**
 * The full next-action distribution of the state matched by `context`,
 * plus which state that was — the shape the ensemble consumes.
 */
export function pstDistribution(
  model: PstModel,
  context: string[],
): { probabilities: Record<string, number>; explanation: PstExplanation } {
  const state = resolveState(model, context);
  const probabilities = distributionOf(state.node);
  return { probabilities, explanation: explanationFor(state, 0) };
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/** Serialize a model to a JSON string (store it in the user's own DB). */
export function serializePst(model: PstModel): string {
  return JSON.stringify(model);
}

/** Restore a model serialized with serializePst. */
export function deserializePst(json: string): PstModel {
  const parsed = JSON.parse(json) as PstModel;
  if (
    !parsed ||
    parsed.version !== 1 ||
    !parsed.root ||
    typeof parsed.root.total !== 'number' ||
    typeof parsed.maxDepth !== 'number' ||
    typeof parsed.totalTokens !== 'number'
  ) {
    throw new Error('pst: invalid serialized model');
  }
  return parsed;
}
