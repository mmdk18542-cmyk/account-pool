/**
 * workflowGraph.ts — workflow graph analysis over recorded traces (brain v2).
 *
 * Builds a directed, weighted graph (nodes = action keys, edges =
 * transitions with counts and dwell time) and answers three questions:
 *  (a) BOTTLENECKS — where does the user spend the most time?
 *  (b) LOOPS — which A->B->A cycles keep repeating?
 *  (c) AUTOMATION CANDIDATES — which frequent step sequences (len >= 3)
 *      are worth turning into macros for the user's agent, ranked by
 *      frequency * length, each with a ready step list.
 * Plus entry/exit action statistics. Pure counting — no ML, no deps.
 */

import {
  actionKey,
  extractFrequentSequences,
  type Trace,
} from './patterns.js';

// ---------------------------------------------------------------------------
// Graph construction
// ---------------------------------------------------------------------------

export interface WorkflowNodeStat {
  action: string;
  /** Times this action occurs across all traces. */
  count: number;
  /** Number of outgoing transitions from this action. */
  outgoing: number;
  /** Total ms spent on this action before the next one started. */
  totalDwellMs: number;
  /** totalDwellMs / outgoing (0 when the action is always last). */
  avgDwellMs: number;
}

export interface WorkflowEdgeStat {
  from: string;
  to: string;
  count: number;
  totalDwellMs: number;
  avgDwellMs: number;
}

export interface WorkflowGraph {
  nodes: Record<string, WorkflowNodeStat>;
  /** edges[from][to] = transition stats. */
  edges: Record<string, Record<string, WorkflowEdgeStat>>;
  /** Times each action was the FIRST action of a trace. */
  entries: Record<string, number>;
  /** Times each action was the LAST action of a trace. */
  exits: Record<string, number>;
  traceCount: number;
  eventCount: number;
}

/** Build the workflow graph from recorded traces (order as recorded). */
export function buildWorkflowGraph(traces: Trace[]): WorkflowGraph {
  const nodes: Record<string, WorkflowNodeStat> = {};
  const edges: Record<string, Record<string, WorkflowEdgeStat>> = {};
  const entries: Record<string, number> = {};
  const exits: Record<string, number> = {};
  let eventCount = 0;

  const nodeFor = (action: string): WorkflowNodeStat => {
    if (!nodes[action]) {
      nodes[action] = { action, count: 0, outgoing: 0, totalDwellMs: 0, avgDwellMs: 0 };
    }
    return nodes[action];
  };

  for (const trace of traces) {
    if (trace.length === 0) continue;
    const keys = trace.map(actionKey);
    eventCount += keys.length;
    entries[keys[0]] = (entries[keys[0]] ?? 0) + 1;
    exits[keys[keys.length - 1]] = (exits[keys[keys.length - 1]] ?? 0) + 1;
    for (const key of keys) nodeFor(key).count += 1;
    for (let i = 0; i + 1 < keys.length; i++) {
      const from = keys[i];
      const to = keys[i + 1];
      const dwell = Math.max(0, trace[i + 1].timestamp - trace[i].timestamp);
      const node = nodeFor(from);
      node.outgoing += 1;
      node.totalDwellMs += dwell;
      if (!edges[from]) edges[from] = {};
      if (!edges[from][to]) {
        edges[from][to] = { from, to, count: 0, totalDwellMs: 0, avgDwellMs: 0 };
      }
      edges[from][to].count += 1;
      edges[from][to].totalDwellMs += dwell;
    }
  }

  for (const node of Object.values(nodes)) {
    node.avgDwellMs = node.outgoing > 0 ? node.totalDwellMs / node.outgoing : 0;
  }
  for (const row of Object.values(edges)) {
    for (const edge of Object.values(row)) {
      edge.avgDwellMs = edge.count > 0 ? edge.totalDwellMs / edge.count : 0;
    }
  }

  return { nodes, edges, entries, exits, traceCount: traces.length, eventCount };
}

// ---------------------------------------------------------------------------
// (a) Bottlenecks
// ---------------------------------------------------------------------------

/** Nodes ranked by total dwell time (where the user's time actually goes). */
export function findBottlenecks(graph: WorkflowGraph, limit = 5): WorkflowNodeStat[] {
  return Object.values(graph.nodes)
    .filter((n) => n.outgoing > 0)
    .sort(
      (a, b) =>
        b.totalDwellMs - a.totalDwellMs || b.count - a.count || a.action.localeCompare(b.action),
    )
    .slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------------------
// (b) Loops / cycles
// ---------------------------------------------------------------------------

export interface LoopPattern {
  /** [A, B, A] for a two-action cycle, [A, A] for a self-loop. */
  sequence: string[];
  /** Completed cycles: min(count(A->B), count(B->A)); self-loop: count(A->A). */
  count: number;
  /** count(A->B). */
  forwardCount: number;
  /** count(B->A) (equals forwardCount for self-loops). */
  backCount: number;
}

/** Find repeated A->B->A cycles (and A->A self-loops) in the graph. */
export function findLoops(graph: WorkflowGraph): LoopPattern[] {
  const loops: LoopPattern[] = [];
  const actions = Object.keys(graph.edges).sort();
  for (const a of actions) {
    const row = graph.edges[a];
    if (row[a]) {
      loops.push({
        sequence: [a, a],
        count: row[a].count,
        forwardCount: row[a].count,
        backCount: row[a].count,
      });
    }
    for (const b of Object.keys(row).sort()) {
      if (b <= a) continue; // each unordered pair once
      const back = graph.edges[b]?.[a];
      if (!back) continue;
      loops.push({
        sequence: [a, b, a],
        count: Math.min(row[b].count, back.count),
        forwardCount: row[b].count,
        backCount: back.count,
      });
    }
  }
  loops.sort(
    (x, y) => y.count - x.count || x.sequence.join(',').localeCompare(y.sequence.join(',')),
  );
  return loops;
}

// ---------------------------------------------------------------------------
// (c) Automation candidates
// ---------------------------------------------------------------------------

export interface AutomationCandidate {
  /** Ready step list for a macro / agent automation. */
  steps: string[];
  length: number;
  /** Total occurrences across all traces. */
  frequency: number;
  /** Traces containing the sequence at least once. */
  support: number;
  supportRatio: number;
  /** Ranking score: frequency * length. */
  score: number;
}

export interface AutomationOptions {
  /** Minimum sequence length, default 3. */
  minLength?: number;
  /** Maximum sequence length considered, default 6. */
  maxLength?: number;
  /** Minimum total occurrences, default 3. */
  minFrequency?: number;
  /** Cap on candidates returned, default 10. */
  limit?: number;
}

/**
 * Frequent subsequences worth automating: the longer and more frequent a
 * repeated step sequence, the more time a macro saves. Ranked by
 * frequency * length.
 */
export function findAutomationCandidates(
  traces: Trace[],
  options: AutomationOptions = {},
): AutomationCandidate[] {
  const minLength = options.minLength ?? 3;
  const maxLength = options.maxLength ?? 6;
  const minFrequency = options.minFrequency ?? 3;
  const limit = options.limit ?? 10;
  const sequences = extractFrequentSequences(traces, {
    minSupport: 1,
    minLength,
    maxLength,
    limit: Number.MAX_SAFE_INTEGER,
  });
  return sequences
    .filter((s) => s.count >= minFrequency)
    .map((s) => ({
      steps: s.sequence,
      length: s.sequence.length,
      frequency: s.count,
      support: s.support,
      supportRatio: s.supportRatio,
      score: s.count * s.sequence.length,
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.frequency - a.frequency ||
        b.length - a.length ||
        a.steps.join(',').localeCompare(b.steps.join(',')),
    )
    .slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------------------
// Entry / exit statistics
// ---------------------------------------------------------------------------

export interface EntryExitStats {
  entries: { action: string; count: number }[];
  exits: { action: string; count: number }[];
}

/** Most common first (entry) and last (exit) actions across traces. */
export function entryExitStats(graph: WorkflowGraph): EntryExitStats {
  const toList = (rec: Record<string, number>) =>
    Object.entries(rec)
      .map(([action, count]) => ({ action, count }))
      .sort((a, b) => b.count - a.count || a.action.localeCompare(b.action));
  return { entries: toList(graph.entries), exits: toList(graph.exits) };
}
