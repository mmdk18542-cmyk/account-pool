/**
 * brain.ts — facade for the Account Pool local "brain".
 *
 * v1 core: workflow pattern mining + a first-order Markov next-action
 * predictor (patterns.ts) with statistical assistance for the user's
 * fixed algorithms (mathAssist.ts).
 *
 * v5 (BrainV5, at the very end) composes v4 and adds the semantic
 * layer: raw traces are lifted to host-free semantic steps
 * (abstraction.ts), mined into a VERSIONED workflow library
 * (workflowLibrary.ts) whose entries feed semantic macro proposals
 * through the same decision layer, plus optimizer explainability —
 * tornado/Morris sensitivity, interaction hints and run forecasting
 * with prediction intervals (explain.ts) — and library publishing to
 * the user's server alongside the v5 model.
 *
 * v4 (BrainV4) composes v3 and adds the prediction core
 * upgrade — a variable-order suffix tree (pst.ts) inside a Hedge-weighted
 * ensemble with probability calibration (ensemble.ts) — a session guard
 * that scores how surprising a session is against the user's own
 * behavior (sessionGuard.ts), per-platform sub-brains with global-prior
 * smoothing (platformBrains.ts), macro execution of APPROVED proposals
 * through an abstract driver (executor.ts), model/health publishing to
 * the user's own server, and a templated insights digest (digest.ts).
 *
 * v2 (BrainV2, below) composes the stronger deterministic methods —
 * higher-order Markov with backoff (markov2.ts), association rules
 * (rules.ts), workflow-graph analysis (workflowGraph.ts), robust SPC
 * statistics (robustStats.ts) and a classical parameter optimizer
 * (optimizer.ts) — WITHOUT breaking the v1 API, and adds an OPTIONAL AI
 * advisor hook (ai/): a provider may only name patterns and explain
 * suggestions; the deterministic numbers never change, and with no
 * provider configured the results are identical to the pure core.
 *
 * 100% local, zero dependencies, no external AI services unless the user
 * explicitly plugs a provider in. Trained models are plain
 * JSON-serializable objects so they can be stored in the user's own DB.
 */

import {
  actionKey,
  extractFrequentSequences,
  predictNext,
  summarizeTraces,
  trainMarkov,
  type CorpusSummary,
  type FrequentSequence,
  type FrequentSequenceOptions,
  type MarkovModel,
  type NextActionPrediction,
  type Trace,
  type TraceEvent,
} from './patterns.js';
import {
  detectDrift,
  flagRunAnomalies,
  rankParamSets,
  suggestBestRegion,
  type AlgorithmRun,
  type BestRegion,
  type DriftResult,
  type ParamSetRanking,
  type RunAnomaly,
} from './mathAssist.js';
import {
  emptyMarkov2Model,
  predictNextMarkov2,
  trainMarkov2,
  type Markov2Model,
} from './markov2.js';
import {
  buildRuleSamples,
  describeRule,
  matchAssociationRules,
  mineAssociationRules,
  type AssociationRule,
  type MineRulesOptions,
  type RuleContext,
} from './rules.js';
import {
  buildWorkflowGraph,
  findAutomationCandidates,
  findBottlenecks,
  findLoops,
  type AutomationCandidate,
  type AutomationOptions,
  type LoopPattern,
  type WorkflowGraph,
  type WorkflowNodeStat,
} from './workflowGraph.js';
import {
  cusum,
  ewmaControlChart,
  flagRobustRunAnomalies,
  robustDrift,
  type CusumResult,
  type RobustDriftResult,
  type RobustRunAnomaly,
} from './robustStats.js';
import {
  optimizeFromHistory,
  type HistoryOptimizeOptions,
  type HistoryOptimizeResult,
  type ParamSpec,
} from './optimizer.js';
import { mergeEnhancement, type EnhanceResult } from './ai/merge.js';
import {
  toPatternInput,
  type AIEnrichment,
  type BrainAIProvider,
  type EnhanceInput,
} from './ai/types.js';
import { mean, stdDev } from './mathAssist.js';
import {
  detectDeviations,
  detectRoutines,
  emptyTemporalModel,
  estimateSessionLength,
  predictNextTemporal,
  predictTimeToNext,
  trainTemporalModel,
  type DeviationAlert,
  type DetectDeviationsOptions,
  type DetectRoutinesOptions,
  type GapStats,
  type Routine,
  type TemporalModel,
  type TemporalPrediction,
  type TemporalQuery,
} from './temporal.js';
import {
  buildStepGapModel,
  planWorkflowCompletion,
  type PlanOptions,
  type StepGapModel,
  type WorkflowPlan,
} from './planner.js';
import {
  applyFeedback as applyProposalFeedback,
  generateProposals as generateProposalList,
  type FeedbackDecision,
  type GenerateProposalsOptions,
  type Proposal,
  type ProposalState,
} from './decisions.js';
import {
  autoTune as autoTunePredictor,
  blendedPredictorFactory,
  evaluatePredictor,
  mostFrequentBaselineFactory,
  OnlineMarkov2,
  type AutoTuneOptions,
  type AutoTuneResult,
  type BlendedPredictorConfig,
  type EvaluateOptions,
  type OnlineMarkov2State,
  type PredictorEvaluation,
} from './selfTuning.js';
import {
  attributeChange,
  optimizeMultiObjective,
  segmentRuns,
  suggestNextExperiments,
  type AttributionResult,
  type ExperimentOptions,
  type ExperimentSuggestion,
  type MultiObjectiveOptions,
  type MultiObjectiveResult,
  type MultiRunRecord,
  type SegmentOptions,
  type SegmentationResult,
} from './optimizer2.js';
import {
  emptyPstModel,
  predictNextPst,
  trainPst,
  type PstModel,
  type PstOptions,
  type PstPrediction,
} from './pst.js';
import {
  applyCalibration,
  calibrateEnsemble,
  createEnsemble,
  learnWeights,
  markov2ExpertFactory,
  plannerExpertFactory,
  pstExpertFactory,
  rulesExpertFactory,
  temporalExpertFactory,
  type CalibrationMap,
  type EnsembleContext,
  type ExpertFactory,
  type LearnWeightsOptions,
  type LearnWeightsResult,
} from './ensemble.js';
import {
  assessSession,
  learnBehaviorBand,
  scoreSession as scoreSessionWithGuard,
  trainBehaviorModel,
  type AssessSessionOptions,
  type BehaviorBand,
  type BehaviorModel,
  type SessionAssessment,
  type SessionScore,
} from './sessionGuard.js';
import {
  platformBrainsReport,
  predictPlatformNext,
  trainPlatformBrains,
  type BrainPlatformId,
  type PlatformBrainsModel,
  type PlatformBrainsOptions,
  type PlatformBrainsReport,
  type PlatformPrediction,
} from './platformBrains.js';
import {
  executeMacro,
  type ActionDriver,
  type ExecuteMacroOptions,
  type ExecutionResult,
} from './executor.js';
import { buildDigest, type InsightsDigest } from './digest.js';
import {
  abstractTrace,
  mineSemanticPatterns,
  type AbstractionOptions,
  type SemanticStep,
} from './abstraction.js';
import {
  addMinedSequence,
  createWorkflowLibrary,
  diffWorkflowVersions,
  getWorkflowEntry,
  rankWorkflows,
  type WorkflowEntry,
  type WorkflowLibrary,
  type WorkflowVersionDiff,
} from './workflowLibrary.js';
import {
  elementaryEffects,
  forecastRuns,
  interactionHints,
  oneAtATime,
  type ForecastOptions,
  type ForecastResult,
  type InteractionResult,
  type MorrisResult,
  type SensitivityOptions,
  type TornadoResult,
} from './explain.js';

export * from './patterns.js';
export * from './mathAssist.js';
export * from './markov2.js';
export * from './rules.js';
export * from './workflowGraph.js';
export * from './robustStats.js';
export * from './optimizer.js';
export * from './ai/index.js';
export * from './temporal.js';
export * from './planner.js';
export * from './selfTuning.js';
export * from './optimizer2.js';
export * from './decisions.js';
export * from './pst.js';
export * from './ensemble.js';
export * from './sessionGuard.js';
export * from './platformBrains.js';
export * from './executor.js';
export * from './digest.js';
export * from './explain.js';
export * from './abstraction.js';
export * from './workflowLibrary.js';

export const BRAIN_MODEL_VERSION = 1;

export interface BrainModel {
  version: typeof BRAIN_MODEL_VERSION;
  trainedAt: number;
  markov: MarkovModel;
  patterns: FrequentSequence[];
  corpus: CorpusSummary | null;
}

export function emptyBrainModel(): BrainModel {
  return {
    version: BRAIN_MODEL_VERSION,
    trainedAt: 0,
    markov: { transitions: {}, stateCounts: {}, traceCount: 0, eventCount: 0 },
    patterns: [],
    corpus: null,
  };
}

export interface LearnOptions {
  minSupport?: number;
  maxPatternLength?: number;
}

export interface RunAnalysis {
  /** Parameter set of the single best-scoring run (null when no runs). */
  bestParams: Record<string, number | string> | null;
  bestScore: number | null;
  /** Best-performing region of the parameter grid (null when no runs). */
  bestRegion: BestRegion | null;
  /** All parameter sets ranked by mean score. */
  ranking: ParamSetRanking[];
  /** Anomalous runs by score (and by each metric when `metrics` given). */
  anomalies: RunAnomaly[];
  /**
   * Drift of run scores: recent window vs the earlier baseline.
   * Null when there are too few runs to split (< 4).
   */
  drift: DriftResult | null;
  runCount: number;
}

export interface AnalyzeOptions {
  /** Z-score threshold for anomaly flags. Default 3. */
  anomalyThreshold?: number;
  /** Extra metric names (from run.metrics) to anomaly-scan. */
  metrics?: string[];
  /** Fraction of most-recent runs treated as "recent" for drift. Default 0.3. */
  recentFraction?: number;
  /** Drift-score threshold. Default 1. */
  driftThreshold?: number;
  /** Top fraction of runs defining the best region. Default 0.25. */
  topFraction?: number;
}

export class Brain {
  private model: BrainModel;

  constructor(model?: BrainModel) {
    this.model = model ?? emptyBrainModel();
  }

  /**
   * Learn from recorded traces: (re)train the Markov predictor and mine
   * frequent action sequences. Replaces any previously learned model.
   */
  learnFromTraces(traces: Trace[], options: LearnOptions = {}): BrainModel {
    this.model = {
      version: BRAIN_MODEL_VERSION,
      trainedAt: Date.now(),
      markov: trainMarkov(traces),
      patterns: extractFrequentSequences(traces, {
        minSupport: options.minSupport ?? 2,
        maxLength: options.maxPatternLength ?? 4,
      }),
      corpus: summarizeTraces(traces),
    };
    return this.model;
  }

  /**
   * Suggest the top-k next actions given a context: either a list of
   * action keys / raw action strings, or a list of trace events.
   * First-order: the last element of the context is the current state.
   */
  suggestNextActions(
    context: Array<string | TraceEvent>,
    k = 3,
  ): NextActionPrediction[] {
    if (context.length === 0) return [];
    const last = context[context.length - 1];
    const currentKey = typeof last === 'string' ? last : actionKey(last);
    return predictNext(this.model.markov, currentKey, k);
  }

  /** The frequent sequences mined at learn time. */
  getPatterns(): FrequentSequence[] {
    return this.model.patterns;
  }

  getModel(): BrainModel {
    return this.model;
  }

  /**
   * Analyse recorded runs of the user's fixed algorithms: rank parameter
   * sets, suggest the best-performing region, flag anomalous runs and
   * detect score drift between the recent window and the baseline.
   * Runs are ordered as given (oldest first) for the drift split; when
   * timestamps exist they are sorted by timestamp first.
   */
  analyzeRuns(runs: AlgorithmRun[], options: AnalyzeOptions = {}): RunAnalysis {
    const ordered = runs.some((r) => r.timestamp !== undefined)
      ? [...runs].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      : [...runs];

    const region = suggestBestRegion(ordered, options.topFraction ?? 0.25);
    const threshold = options.anomalyThreshold ?? 3;
    const anomalies = [
      ...flagRunAnomalies(ordered, 'score', threshold),
      ...(options.metrics ?? []).flatMap((m) => flagRunAnomalies(ordered, m, threshold)),
    ];

    let drift: DriftResult | null = null;
    if (ordered.length >= 4) {
      const recentCount = Math.max(
        1,
        Math.floor(ordered.length * (options.recentFraction ?? 0.3)),
      );
      const baseline = ordered.slice(0, ordered.length - recentCount).map((r) => r.score);
      const recent = ordered.slice(ordered.length - recentCount).map((r) => r.score);
      if (baseline.length >= 2 && recent.length >= 1) {
        drift = detectDrift(baseline, recent, options.driftThreshold ?? 1);
      }
    }

    return {
      bestParams: region ? region.bestParams : null,
      bestScore: region ? region.bestScore : null,
      bestRegion: region,
      ranking: rankParamSets(ordered),
      anomalies,
      drift,
      runCount: ordered.length,
    };
  }

  /** Serialize the learned model to a JSON string (store it anywhere). */
  toJSON(): string {
    return JSON.stringify(this.model);
  }

  /** Serialize the learned model to a plain object. */
  toModel(): BrainModel {
    return JSON.parse(JSON.stringify(this.model)) as BrainModel;
  }

  static fromJSON(json: string): Brain {
    const parsed = JSON.parse(json) as BrainModel;
    return Brain.fromModel(parsed);
  }

  static fromModel(model: BrainModel): Brain {
    if (!model || model.version !== BRAIN_MODEL_VERSION || !model.markov) {
      throw new Error(`Unsupported brain model (version ${model?.version ?? 'unknown'})`);
    }
    return new Brain(model);
  }
}

/** The v1 facade, kept under its original name. */
export { Brain as BrainV1 };

// ===========================================================================
// Brain v2
// Brain v2 — composed deterministic intelligence + optional AI advisor
// ===========================================================================

export const BRAIN_MODEL_VERSION_V2 = 2;

export interface BrainModelV2 {
  version: typeof BRAIN_MODEL_VERSION_V2;
  trainedAt: number;
  /** v1 core (kept so every v1 method behaves exactly as before). */
  markov: MarkovModel;
  patterns: FrequentSequence[];
  corpus: CorpusSummary | null;
  /** Higher-order Markov model with backoff (markov2.ts). */
  markov2: Markov2Model;
  /** Mined association rules over action contexts (rules.ts). */
  rules: AssociationRule[];
  /** Workflow graph over the training traces (workflowGraph.ts). */
  graph: WorkflowGraph;
  /**
   * The training traces themselves, retained so automation candidates
   * can be mined on demand with caller-chosen thresholds. (Traces are
   * the user's own recorded sessions — they already live in his DB.)
   */
  traces: Trace[];
}

export type BrainModelAny = BrainModel | BrainModelV2;

export function emptyBrainModelV2(): BrainModelV2 {
  return {
    version: BRAIN_MODEL_VERSION_V2,
    trainedAt: 0,
    markov: { transitions: {}, stateCounts: {}, traceCount: 0, eventCount: 0 },
    patterns: [],
    corpus: null,
    markov2: emptyMarkov2Model(),
    rules: [],
    graph: { nodes: {}, edges: {}, entries: {}, exits: {}, traceCount: 0, eventCount: 0 },
    traces: [],
  };
}

export interface LearnV2Options extends LearnOptions {
  /** Markov2 maximum context order, 1..3. Default 2. */
  maxOrder?: number;
  /** Markov2 add-k smoothing constant. Default 0 (plain frequencies). */
  smoothing?: number;
  /** Options forwarded to the association-rule miner. */
  ruleOptions?: MineRulesOptions;
}

/** Why a smart suggestion was made — every suggestion carries its evidence. */
export interface SmartSuggestionWhy {
  /** 'markov-order-<n>' (n = context order that fired, 0 = unigram backoff) or 'rule'. */
  source: string;
  /** Markov probability, or rule confidence — the number behind the claim. */
  confidence: number;
  /** Raw supporting count (transition count, or rule support). */
  count?: number;
  /** How often the markov context itself was observed (markov sources only). */
  contextCount?: number;
  /** The exact context the markov order matched on (markov sources only). */
  context?: string[];
  /** The association rule that fired (rule sources only). */
  rule?: AssociationRule;
  /** Human-readable one-liner, ready for logs / UI / agent prompts. */
  description: string;
}

export interface SmartSuggestion {
  action: string;
  /**
   * Merged ranking score in [0, 1]: the markov probability when markov
   * fired; 0.9 * rule confidence for rule-only suggestions (so direct
   * transition evidence outranks pure context evidence at equal
   * confidence); min(1, probability + 0.1 * rule confidence) when both
   * fire for the same action.
   */
  score: number;
  /** Markov probability when a markov order produced this action. */
  probability?: number;
  /** Every piece of evidence behind this suggestion. Never empty. */
  why: SmartSuggestionWhy[];
}

export interface SmartSuggestOptions {
  /** Extra rule context (host / timestamp) when the context is plain keys. */
  ruleContext?: RuleContext;
}

export interface EwmaSummary {
  lambda: number;
  L: number;
  /** Indices whose EWMA left the control limits (sustained small shift). */
  outOfControlIndices: number[];
  firstSignalIndex: number | null;
}

export interface RunAnalysisPro extends RunAnalysis {
  /** MAD-based robust anomalies (a huge outlier cannot hide itself). */
  robustAnomalies: RobustRunAnomaly[];
  /** EWMA control-chart summary over the score series. */
  ewma: EwmaSummary;
  /**
   * CUSUM change detection over the score series, targeted at the
   * baseline mean with allowance/threshold scaled to the baseline
   * spread (0.5 sigma / 5 sigma unless overridden). Null when there is
   * no usable baseline spread.
   */
  cusum: CusumResult | null;
  /** Median/MAD-based drift (robust counterpart of v1's mean drift). */
  robustDrift: RobustDriftResult | null;
}

export interface AnalyzeProOptions extends AnalyzeOptions {
  /** Modified z-score threshold for robust anomalies. Default 3.5. */
  robustThreshold?: number;
  /** EWMA smoothing constant. Default 0.2. */
  ewmaLambda?: number;
  /** EWMA control-limit width in sigmas. Default 3. */
  ewmaL?: number;
  /** CUSUM allowance in raw score units (default: 0.5 * baseline sigma). */
  cusumAllowance?: number;
  /** CUSUM decision threshold in raw units (default: 5 * baseline sigma). */
  cusumThreshold?: number;
  /** Robust-drift score threshold. Default 1. */
  robustDriftThreshold?: number;
}

export type OptimizeParamsOptions = HistoryOptimizeOptions;
export type OptimizeParamsResult = HistoryOptimizeResult;

function contextToKeys(context: Array<string | TraceEvent>): string[] {
  return context.map((c) => (typeof c === 'string' ? c : actionKey(c)));
}

function ruleContextFor(
  context: Array<string | TraceEvent>,
  keys: string[],
  extra?: RuleContext,
): RuleContext {
  const last = context[context.length - 1];
  const ctx: RuleContext = { ...extra };
  if (keys.length > 0) ctx.prevAction = keys[keys.length - 1];
  if (last && typeof last !== 'string') {
    if (last.url) {
      try {
        ctx.host = new URL(last.url).host || ctx.host;
      } catch {
        /* keep extra.host */
      }
    }
    if (ctx.timestamp === undefined) ctx.timestamp = last.timestamp;
    if (context.length === 1) ctx.isFirst = true;
  }
  return ctx;
}

function v1Projection(model: BrainModelV2): BrainModel {
  return {
    version: BRAIN_MODEL_VERSION,
    trainedAt: model.trainedAt,
    markov: model.markov,
    patterns: model.patterns,
    corpus: model.corpus,
  };
}

/**
 * BrainV2 — the v2 facade. It WRAPS a v1 Brain (composition, not
 * inheritance, so the v1 model types stay exactly as they were) and
 * composes the v2 deterministic methods on top. Every v1 method keeps
 * its exact v1 behaviour by delegating to the wrapped core.
 */
export class BrainV2 {
  private core: Brain;
  private model2: BrainModelV2;
  private aiProvider: BrainAIProvider | null = null;

  constructor(model?: BrainModelV2) {
    this.model2 = model ?? emptyBrainModelV2();
    this.core = new Brain(model ? v1Projection(model) : undefined);
  }

  /** The wrapped v1 core (for interop with v1-only consumers). */
  get coreBrain(): Brain {
    return this.core;
  }

  /** The v1 projection of the current model. */
  getV1Model(): BrainModel {
    return v1Projection(this.model2);
  }

  // -------------------------------------------------------------------------
  // v1 API — identical behaviour, delegated to the wrapped core
  // -------------------------------------------------------------------------

  /** v1: first-order Markov next-action suggestions. */
  suggestNextActions(
    context: Array<string | TraceEvent>,
    k = 3,
  ): NextActionPrediction[] {
    return this.core.suggestNextActions(context, k);
  }

  /** v1: the frequent sequences mined at learn time. */
  getPatterns(): FrequentSequence[] {
    return this.core.getPatterns();
  }

  /** v1: run analysis (ranking, best region, z-anomalies, mean drift). */
  analyzeRuns(runs: AlgorithmRun[], options: AnalyzeOptions = {}): RunAnalysis {
    return this.core.analyzeRuns(runs, options);
  }

  // -------------------------------------------------------------------------
  // Learning
  // -------------------------------------------------------------------------

  /**
   * Learn everything v1 learns, plus: the higher-order Markov model,
   * association rules over action contexts, and the workflow graph.
   * The training traces are retained in the model for on-demand
   * automation-candidate mining.
   */
  learnFromTraces(traces: Trace[], options: LearnV2Options = {}): BrainModelV2 {
    const v1 = this.core.learnFromTraces(traces, options);
    this.model2 = {
      version: BRAIN_MODEL_VERSION_V2,
      trainedAt: v1.trainedAt,
      markov: v1.markov,
      patterns: v1.patterns,
      corpus: v1.corpus,
      markov2: trainMarkov2(traces, {
        maxOrder: options.maxOrder ?? 2,
        smoothing: options.smoothing ?? 0,
      }),
      rules: mineAssociationRules(buildRuleSamples(traces), options.ruleOptions),
      graph: buildWorkflowGraph(traces),
      traces: traces.map((t) => t.map((e) => ({ ...e }))),
    };
    return this.model2;
  }

  // -------------------------------------------------------------------------
  // Smart suggestions (markov2 + rules, merged, explained)
  // -------------------------------------------------------------------------

  /**
   * Smart next-action suggestions: higher-order Markov predictions merged
   * with the association rules that fire on the current context. Every
   * suggestion carries a `why` — the source (which markov order, or
   * which rule), its confidence and the raw counts behind it.
   */
  suggestSmart(
    context: Array<string | TraceEvent>,
    k = 3,
    options: SmartSuggestOptions = {},
  ): SmartSuggestion[] {
    if (context.length === 0) return [];
    const keys = contextToKeys(context);
    const merged = new Map<string, SmartSuggestion>();

    const get = (action: string): SmartSuggestion => {
      let s = merged.get(action);
      if (!s) {
        s = { action, score: 0, why: [] };
        merged.set(action, s);
      }
      return s;
    };

    // 1) Higher-order Markov (backoff handled inside predictNextMarkov2).
    const preds = predictNextMarkov2(this.model2.markov2, keys, Math.max(k * 3, k));
    for (const p of preds) {
      const s = get(p.action);
      s.probability = p.probability;
      s.why.push({
        source: `markov-order-${p.explanation.order}`,
        confidence: p.probability,
        count: p.count,
        contextCount: p.explanation.contextCount,
        context: p.explanation.context,
        description:
          p.explanation.order === 0
            ? `unigram backoff: '${p.action}' is a frequent action overall (${p.count} occurrences)`
            : `after [${p.explanation.context.join(' -> ')}] -> '${p.action}' happened ${p.count}/${p.explanation.contextCount} times`,
      });
    }

    // 2) Association rules firing on the current context.
    const ruleCtx = ruleContextFor(context, keys, options.ruleContext);
    const fired = matchAssociationRules(this.model2.rules, ruleCtx);
    const bestRuleConf = new Map<string, number>();
    for (const rule of fired) {
      const s = get(rule.consequent);
      bestRuleConf.set(
        rule.consequent,
        Math.max(bestRuleConf.get(rule.consequent) ?? 0, rule.confidence),
      );
      if (s.why.filter((w) => w.source === 'rule').length < 2) {
        s.why.push({
          source: 'rule',
          confidence: rule.confidence,
          count: rule.support,
          rule,
          description: describeRule(rule),
        });
      }
    }

    // 3) Merge into one ranked list (see SmartSuggestion.score docs).
    for (const s of merged.values()) {
      const ruleConf = bestRuleConf.get(s.action) ?? 0;
      if (s.probability !== undefined && ruleConf > 0) {
        s.score = Math.min(1, s.probability + 0.1 * ruleConf);
      } else if (s.probability !== undefined) {
        s.score = s.probability;
      } else {
        s.score = 0.9 * ruleConf;
      }
    }

    return [...merged.values()]
      .sort((a, b) => b.score - a.score || a.action.localeCompare(b.action))
      .slice(0, Math.max(0, k));
  }

  // -------------------------------------------------------------------------
  // Workflow graph accessors
  // -------------------------------------------------------------------------

  /** The association rules mined at learn time. */
  getRules(): AssociationRule[] {
    return this.model2.rules;
  }

  /** The workflow graph built at learn time. */
  getGraph(): WorkflowGraph {
    return this.model2.graph;
  }

  /** Bottleneck actions: where the recorded time actually goes. */
  bottlenecks(limit = 5): WorkflowNodeStat[] {
    return findBottlenecks(this.model2.graph, limit);
  }

  /** Repeated A->B->A cycles (and self-loops) in the learned workflows. */
  loops(): LoopPattern[] {
    return findLoops(this.model2.graph);
  }

  /**
   * Automation (macro) candidates: frequent step sequences of length
   * >= 3 in the learned workflows, ranked by frequency * length, each
   * with a ready step list. Pass explicit traces to mine a different
   * corpus than the training one.
   */
  automationCandidates(
    options: AutomationOptions = {},
    traces?: Trace[],
  ): AutomationCandidate[] {
    return findAutomationCandidates(traces ?? this.model2.traces, options);
  }

  // -------------------------------------------------------------------------
  // Pro run analysis (v1 + robust SPC)
  // -------------------------------------------------------------------------

  /**
   * v1 run analysis PLUS robust statistics: MAD-based anomalies that a
   * single huge outlier cannot mask, an EWMA control chart for small
   * sustained shifts, CUSUM change detection, and median/MAD drift.
   */
  analyzeRunsPro(runs: AlgorithmRun[], options: AnalyzeProOptions = {}): RunAnalysisPro {
    const base = this.core.analyzeRuns(runs, options);
    const ordered = runs.some((r) => r.timestamp !== undefined)
      ? [...runs].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      : [...runs];
    const scores = ordered.map((r) => r.score);

    const robustThreshold = options.robustThreshold ?? 3.5;
    const robustAnomalies = [
      ...flagRobustRunAnomalies(ordered, 'score', robustThreshold),
      ...(options.metrics ?? []).flatMap((m) =>
        flagRobustRunAnomalies(ordered, m, robustThreshold),
      ),
    ];

    const lambda = options.ewmaLambda ?? 0.2;
    const L = options.ewmaL ?? 3;
    const chart = ewmaControlChart(scores, { lambda, L });
    const outOfControlIndices = chart.filter((p) => p.outOfControl).map((p) => p.index);

    // Same recent/baseline split as v1 drift, reused for CUSUM + robust drift.
    let cusumResult: CusumResult | null = null;
    let robust: RobustDriftResult | null = null;
    if (ordered.length >= 4) {
      const recentCount = Math.max(
        1,
        Math.floor(ordered.length * (options.recentFraction ?? 0.3)),
      );
      const baseline = ordered.slice(0, ordered.length - recentCount).map((r) => r.score);
      const recent = ordered.slice(ordered.length - recentCount).map((r) => r.score);
      if (baseline.length >= 2 && recent.length >= 1) {
        robust = robustDrift(baseline, recent, options.robustDriftThreshold ?? 1);
        const sigma = stdDev(baseline) || stdDev(scores);
        if (sigma > 0 && isFinite(sigma)) {
          cusumResult = cusum(scores, {
            target: mean(baseline),
            allowance: options.cusumAllowance ?? 0.5 * sigma,
            threshold: options.cusumThreshold ?? 5 * sigma,
          });
        }
      }
    }

    return {
      ...base,
      robustAnomalies,
      ewma: {
        lambda,
        L,
        outOfControlIndices,
        firstSignalIndex: outOfControlIndices.length ? outOfControlIndices[0] : null,
      },
      cusum: cusumResult,
      robustDrift: robust,
    };
  }

  // -------------------------------------------------------------------------
  // Parameter optimization (delegates to optimizer.ts)
  // -------------------------------------------------------------------------

  /**
   * Tune the parameters of one of the user's fixed algorithms from its
   * recorded runs: seeds from the best recorded run, then coordinate
   * descent + hill climbing — over the live `objective` when supplied,
   * otherwise over the surrogate fitted on the history (scores then are
   * labelled 'predicted'). Delegates to optimizer.optimizeFromHistory.
   */
  optimizeParams(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: OptimizeParamsOptions = {},
  ): HistoryOptimizeResult {
    return optimizeFromHistory(runs, space, opts);
  }

  // -------------------------------------------------------------------------
  // Optional AI advisor (off unless a provider is plugged in)
  // -------------------------------------------------------------------------

  /**
   * Plug in (or remove, with null) the optional AI advisor. The advisor
   * only names patterns and explains suggestions — core numbers are
   * computed deterministically first and never change.
   */
  setAIProvider(provider: BrainAIProvider | null): void {
    this.aiProvider = provider;
  }

  getAIProvider(): BrainAIProvider | null {
    return this.aiProvider;
  }

  /**
   * Enhance the smart suggestions + mined patterns with the AI advisor:
   * pattern names, per-suggestion explanations, a short summary. With
   * no provider (or an unconfigured/failing one) the deterministic core
   * results are returned unchanged with `aiUsed: false`.
   */
  async enhance(
    context: Array<string | TraceEvent>,
    k = 5,
  ): Promise<EnhanceResult> {
    const keys = contextToKeys(context);
    const smart = this.suggestSmart(context, k);
    const input: EnhanceInput = {
      context: keys,
      suggestions: smart.map((s) => ({
        action: s.action,
        probability: s.probability,
        count: s.why.find((w) => w.source.startsWith('markov'))?.count,
      })),
      patterns: this.model2.patterns.map(toPatternInput),
    };
    const provider = this.aiProvider;
    let enrichment: AIEnrichment | null = null;
    if (provider && provider.isConfigured()) {
      try {
        enrichment = await provider.enhanceSuggestions(input);
      } catch {
        enrichment = null; // a misbehaving provider must never break the core
      }
    }
    return mergeEnhancement(input, enrichment);
  }

  // -------------------------------------------------------------------------
  // Serialization — version 2, with v1 backward-compatible load
  // -------------------------------------------------------------------------

  /** The full v2 model. */
  getModel(): BrainModelV2 {
    return this.model2;
  }

  /** Serialize the v2 model to a JSON string (store it anywhere). */
  toJSON(): string {
    return JSON.stringify(this.model2);
  }

  /** Serialize the v2 model to a plain object (deep copy). */
  toModel(): BrainModelV2 {
    return JSON.parse(JSON.stringify(this.model2)) as BrainModelV2;
  }

  static fromJSON(json: string): BrainV2 {
    return BrainV2.fromModel(JSON.parse(json) as BrainModelAny);
  }

  /**
   * Load a v2 model — or UPGRADE a v1 model: its markov chain, patterns
   * and corpus are preserved (all v1 methods keep working on it) and the
   * v2 layers start empty until the next learnFromTraces.
   */
  static fromModel(model: BrainModelAny): BrainV2 {
    if (!model) throw new Error('Unsupported brain model (version unknown)');
    if (model.version === BRAIN_MODEL_VERSION_V2) {
      const m2 = model as BrainModelV2;
      if (!m2.markov || !m2.markov2 || !m2.graph) {
        throw new Error('Invalid brain model v2 (missing markov/markov2/graph)');
      }
      return new BrainV2(m2);
    }
    if (model.version === BRAIN_MODEL_VERSION) {
      const v1 = Brain.fromModel(model).getModel(); // validates the v1 shape
      const upgraded = emptyBrainModelV2();
      upgraded.trainedAt = v1.trainedAt;
      upgraded.markov = v1.markov;
      upgraded.patterns = v1.patterns;
      upgraded.corpus = v1.corpus;
      return new BrainV2(upgraded);
    }
    const version = (model as { version?: unknown }).version;
    throw new Error(`Unsupported brain model (version ${String(version ?? 'unknown')})`);
  }
}

// ===========================================================================
// Brain v3
// Brain v3 — temporal intelligence, workflow planning, self-evaluation /
// auto-tuning, online learning with decay, multi-objective optimization,
// and a decision layer (proposals + feedback). Composes BrainV2 exactly
// the way BrainV2 composes the v1 Brain: by wrapping it. No v1/v2 API
// or behaviour changes; models upgrade v1 -> v2 -> v3 on load.
// ===========================================================================

export const BRAIN_MODEL_VERSION_V3 = 3;

/** The tuned predictor configuration BrainV3 actually runs with. */
export interface BrainV3Config {
  /** Higher-order Markov context order (1..3). */
  maxOrder: number;
  /** Add-k smoothing for the Markov model. */
  smoothing: number;
  /**
   * Rule/markov blend weight used by BrainV3.suggestSmart:
   * score = (1 - w) * markovProbability + w * bestRuleConfidence.
   */
  blendWeight: number;
  /** Half-life (days) for evidence decay in applyDecay / learnOnline. */
  halfLifeDays: number;
}

export const DEFAULT_BRAIN_V3_CONFIG: BrainV3Config = {
  maxOrder: 2,
  smoothing: 0,
  blendWeight: 0.3,
  halfLifeDays: 14,
};

export interface BrainModelV3 {
  version: typeof BRAIN_MODEL_VERSION_V3;
  trainedAt: number;
  /** The full v2 model (v1 core + markov2 + rules + graph + traces). */
  core: BrainModelV2;
  /** Time-conditioned model: slices, gap distributions (temporal.ts). */
  temporal: TemporalModel;
  /** Per-step median-gap model for remaining-time estimates (planner.ts). */
  gapModel: StepGapModel;
  /** Incremental Markov state for online updates + decay (selfTuning.ts). */
  online: OnlineMarkov2State | null;
  /** The predictor configuration in force (autoTune rewrites it). */
  config: BrainV3Config;
  /** Metrics of the last self-evaluation (walk-forward, no leakage). */
  lastEvaluation: PredictorEvaluation | null;
  /** The naive most-frequent baseline from the same evaluation run. */
  lastBaseline: PredictorEvaluation | null;
  /** The last auto-tune outcome (winner + full leaderboard). */
  lastTuning: { result: AutoTuneResult; tunedAt: number } | null;
  /** Decision layer: every proposal ever generated (state persisted). */
  proposals: Proposal[];
  /** Decision layer: per-pattern trust scores (patternKey -> trust). */
  trust: Record<string, number>;
}

export type BrainModelAnyV3 = BrainModel | BrainModelV2 | BrainModelV3;

export function emptyBrainModelV3(): BrainModelV3 {
  return {
    version: BRAIN_MODEL_VERSION_V3,
    trainedAt: 0,
    core: emptyBrainModelV2(),
    temporal: emptyTemporalModel(),
    gapModel: { medianGapAfterMs: {}, defaultMedianGapMs: 0, gapCount: 0 },
    online: null,
    config: { ...DEFAULT_BRAIN_V3_CONFIG },
    lastEvaluation: null,
    lastBaseline: null,
    lastTuning: null,
    proposals: [],
    trust: {},
  };
}

export interface LearnV3Options extends LearnV2Options {
  /** Half-life (days) for the online model; stored into the config. */
  halfLifeDays?: number;
}

export interface SelfEvaluationReport {
  config: BlendedPredictorConfig;
  /** Walk-forward metrics of the configured (blended) predictor. */
  evaluation: PredictorEvaluation;
  /** Walk-forward metrics of the naive most-frequent baseline. */
  baseline: PredictorEvaluation;
  evaluatedAt: number;
}

export interface OptimizeMultiOptions extends MultiObjectiveOptions {
  /** Run metric used as the cost objective. Default 'cost'. */
  costMetric?: string;
}

export interface DriftExplanation {
  segmentation: SegmentationResult;
  /** One attribution per detected change point, in order. */
  explanations: AttributionResult[];
  /** The parameter blamed by the LATEST change point (null if none). */
  primarySuspect: string | null;
}

export interface DriftStatus {
  drift: DriftResult | null;
  robustDrift: RobustDriftResult | null;
  cusumSignalIndex: number | null;
  cusumDirection: 'up' | 'down' | null;
  robustAnomalyCount: number;
  runCount: number;
}

/** The one-call aggregate the server/CLI expose as "insights". */
export interface BrainInsights {
  /** Top mined habits (frequent sequences), best first. */
  topHabits: FrequentSequence[];
  routineCount: number;
  routines: Routine[];
  /** Last self-evaluation metrics (null until selfEvaluate/autoTune ran). */
  predictionHealth: PredictorEvaluation | null;
  /** The naive baseline from the same evaluation (the floor to beat). */
  predictionBaseline: PredictorEvaluation | null;
  /** Drift summary over the supplied run series (null without runs). */
  driftStatus: DriftStatus | null;
  /** Proposals still awaiting a decision. */
  pendingProposals: number;
  proposalsByState: Record<ProposalState, number>;
  config: BrainV3Config;
  trainedAt: number;
  traceCount: number;
}

export class BrainV3 {
  private v2: BrainV2;
  private model3: BrainModelV3;

  constructor(model?: BrainModelV3) {
    this.model3 = model ?? emptyBrainModelV3();
    this.v2 = new BrainV2(this.model3.core);
  }

  /** The wrapped v2 facade (for interop with v2-only consumers). */
  get coreBrainV2(): BrainV2 {
    return this.v2;
  }

  /** The predictor configuration currently in force. */
  getConfig(): BrainV3Config {
    return { ...this.model3.config };
  }

  private blendConfig(): BlendedPredictorConfig {
    const c = this.model3.config;
    return { maxOrder: c.maxOrder, smoothing: c.smoothing, blendWeight: c.blendWeight };
  }

  private traces(): Trace[] {
    return this.model3.core.traces;
  }

  private onlineOrFresh(now: number): OnlineMarkov2 {
    if (this.model3.online) return OnlineMarkov2.fromState(this.model3.online);
    return new OnlineMarkov2({
      maxOrder: this.model3.config.maxOrder,
      smoothing: this.model3.config.smoothing,
      halfLifeDays: this.model3.config.halfLifeDays,
      now,
    });
  }

  /** Push the online model's Markov counts into the v2 core model. */
  private syncOnlineMarkov(online: OnlineMarkov2): void {
    const m = this.v2.getModel();
    m.markov2 = online.getModel();
    this.model3.online = online.getState();
    this.model3.core = m;
  }

  // -------------------------------------------------------------------------
  // v1 + v2 API — identical behaviour, delegated to the wrapped BrainV2
  // -------------------------------------------------------------------------

  suggestNextActions(
    context: Array<string | TraceEvent>,
    k = 3,
  ): NextActionPrediction[] {
    return this.v2.suggestNextActions(context, k);
  }

  getPatterns(): FrequentSequence[] {
    return this.v2.getPatterns();
  }

  analyzeRuns(runs: AlgorithmRun[], options: AnalyzeOptions = {}): RunAnalysis {
    return this.v2.analyzeRuns(runs, options);
  }

  analyzeRunsPro(runs: AlgorithmRun[], options: AnalyzeProOptions = {}): RunAnalysisPro {
    return this.v2.analyzeRunsPro(runs, options);
  }

  automationCandidates(
    options: AutomationOptions = {},
    traces?: Trace[],
  ): AutomationCandidate[] {
    return this.v2.automationCandidates(options, traces);
  }

  bottlenecks(limit = 5): WorkflowNodeStat[] {
    return this.v2.bottlenecks(limit);
  }

  loops(): LoopPattern[] {
    return this.v2.loops();
  }

  getRules(): AssociationRule[] {
    return this.v2.getRules();
  }

  getGraph(): WorkflowGraph {
    return this.v2.getGraph();
  }

  optimizeParams(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: OptimizeParamsOptions = {},
  ): HistoryOptimizeResult {
    return this.v2.optimizeParams(runs, space, opts);
  }

  setAIProvider(provider: BrainAIProvider | null): void {
    this.v2.setAIProvider(provider);
  }

  getAIProvider(): BrainAIProvider | null {
    return this.v2.getAIProvider();
  }

  async enhance(context: Array<string | TraceEvent>, k = 5): Promise<EnhanceResult> {
    return this.v2.enhance(context, k);
  }

  // -------------------------------------------------------------------------
  // Learning (batch) — trains every v3 layer, preserves decision state
  // -------------------------------------------------------------------------

  /**
   * Learn everything v2 learns, plus the temporal model, the step-gap
   * model and a fresh online (incremental) Markov state. The tuned
   * config, self-evaluation history, proposals and trust scores are
   * PRESERVED across retrains — learning new traces never wipes the
   * decision layer. Patterns are mined up to length 6 by default (v3
   * plans over longer workflows than v2's default 4).
   */
  learnFromTraces(traces: Trace[], options: LearnV3Options = {}): BrainModelV3 {
    const prev = this.model3;
    const config: BrainV3Config = {
      maxOrder: options.maxOrder ?? prev.config.maxOrder,
      smoothing: options.smoothing ?? prev.config.smoothing,
      blendWeight: prev.config.blendWeight,
      halfLifeDays: options.halfLifeDays ?? prev.config.halfLifeDays,
    };
    const core = this.v2.learnFromTraces(traces, {
      ...options,
      maxOrder: config.maxOrder,
      smoothing: config.smoothing,
      maxPatternLength: options.maxPatternLength ?? 6,
    });
    const online = new OnlineMarkov2({
      maxOrder: config.maxOrder,
      smoothing: config.smoothing,
      halfLifeDays: config.halfLifeDays,
      now: core.trainedAt,
    });
    online.addTraces(traces, core.trainedAt);
    this.model3 = {
      version: BRAIN_MODEL_VERSION_V3,
      trainedAt: core.trainedAt,
      core,
      temporal: trainTemporalModel(traces),
      gapModel: buildStepGapModel(traces),
      online: online.getState(),
      config,
      lastEvaluation: prev.lastEvaluation,
      lastBaseline: prev.lastBaseline,
      lastTuning: prev.lastTuning,
      proposals: prev.proposals,
      trust: prev.trust,
    };
    return this.model3;
  }

  // -------------------------------------------------------------------------
  // Smart suggestions with the TUNED blend (v3 semantics — see config docs)
  // -------------------------------------------------------------------------

  /**
   * Smart suggestions under the v3 tuned configuration: higher-order
   * Markov (trained with the configured order/smoothing) merged with
   * fired association rules by the configured blend weight —
   * score = (1 - w) * markovProbability + w * bestRuleConfidence.
   * Same `why` evidence shape as BrainV2.suggestSmart. (BrainV2's own
   * suggestSmart keeps its exact v2 merge; this is the v3 surface that
   * autoTune actually steers.)
   */
  suggestSmart(
    context: Array<string | TraceEvent>,
    k = 3,
    options: SmartSuggestOptions = {},
  ): SmartSuggestion[] {
    if (context.length === 0) return [];
    const keys = contextToKeys(context);
    const w = Math.min(1, Math.max(0, this.model3.config.blendWeight));
    const merged = new Map<string, SmartSuggestion>();
    const get = (action: string): SmartSuggestion => {
      let s = merged.get(action);
      if (!s) {
        s = { action, score: 0, why: [] };
        merged.set(action, s);
      }
      return s;
    };

    const preds = predictNextMarkov2(this.model3.core.markov2, keys, Math.max(k * 3, k));
    for (const p of preds) {
      const s = get(p.action);
      s.probability = p.probability;
      s.why.push({
        source: `markov-order-${p.explanation.order}`,
        confidence: p.probability,
        count: p.count,
        contextCount: p.explanation.contextCount,
        context: p.explanation.context,
        description:
          p.explanation.order === 0
            ? `unigram backoff: '${p.action}' is a frequent action overall (${p.count} occurrences)`
            : `after [${p.explanation.context.join(' -> ')}] -> '${p.action}' happened ${p.count}/${p.explanation.contextCount} times`,
      });
    }

    const ruleCtx = ruleContextFor(context, keys, options.ruleContext);
    const fired = matchAssociationRules(this.model3.core.rules, ruleCtx);
    const bestRuleConf = new Map<string, number>();
    for (const rule of fired) {
      const s = get(rule.consequent);
      bestRuleConf.set(
        rule.consequent,
        Math.max(bestRuleConf.get(rule.consequent) ?? 0, rule.confidence),
      );
      if (s.why.filter((x) => x.source === 'rule').length < 2) {
        s.why.push({
          source: 'rule',
          confidence: rule.confidence,
          count: rule.support,
          rule,
          description: describeRule(rule),
        });
      }
    }

    for (const s of merged.values()) {
      const ruleConf = bestRuleConf.get(s.action) ?? 0;
      s.score = (1 - w) * (s.probability ?? 0) + w * ruleConf;
    }
    return [...merged.values()]
      .sort((a, b) => b.score - a.score || a.action.localeCompare(b.action))
      .slice(0, Math.max(0, k));
  }

  // -------------------------------------------------------------------------
  // Temporal intelligence (temporal.ts)
  // -------------------------------------------------------------------------

  /**
   * Time-aware next-action prediction: what the user usually does after
   * the context's last action AT THE GIVEN TIME (epoch ms or an explicit
   * TemporalQuery). Morning and evening answers genuinely differ when
   * the recorded behaviour differs — the temporal model slices by
   * (hour + day-type) with backoff to (hour), then global.
   */
  predictNextTimed(
    context: Array<string | TraceEvent>,
    when: number | TemporalQuery,
    k = 3,
  ): TemporalPrediction[] {
    if (context.length === 0) return [];
    const keys = contextToKeys(context);
    const query: TemporalQuery = typeof when === 'number' ? { timestamp: when } : when;
    return predictNextTemporal(this.model3.temporal, keys[keys.length - 1], query, k);
  }

  /**
   * Expected time until the next action: the gap distribution (median /
   * p25 / p75 / MAD) after `fromAction` — to a specific `toAction` when
   * given, else to ANY next action. Null when never observed.
   */
  expectedTimeToNext(fromAction: string, toAction?: string): GapStats | null {
    return predictTimeToNext(this.model3.temporal, fromAction, toAction);
  }

  /** Expected total/remaining length of a session in progress. */
  expectedSessionLength(partial: Trace) {
    return estimateSessionLength(this.model3.temporal, partial);
  }

  /** The user's detected routines (start hour + dominant platform). */
  getRoutines(options: DetectRoutinesOptions = {}): Routine[] {
    return detectRoutines(this.traces(), options);
  }

  /**
   * Deviation alerts for the given sessions against the learned
   * routines + temporal model: missing routines (checked at `now`,
   * default: the latest timestamp among the sessions), sessions
   * starting at unusual times, and actions improbable for their slice.
   */
  checkDeviations(
    sessions: Trace[],
    now?: number,
    options: DetectDeviationsOptions = {},
  ): DeviationAlert[] {
    return detectDeviations(this.model3.temporal, this.getRoutines(), sessions, {
      ...options,
      now: now ?? options.now,
    });
  }

  // -------------------------------------------------------------------------
  // Workflow planning (planner.ts)
  // -------------------------------------------------------------------------

  /**
   * Plan the completion of the workflows the user appears to be in the
   * middle of, over the facade's OWN mined workflows (frequent patterns
   * + automation candidates): for each match — remaining steps, the
   * completion %, the follow-through rate and a remaining-time estimate
   * from the step-gap model. Duplicate workflows mined by both sources
   * are returned once (the better-ranked plan wins).
   */
  planCompletion(
    currentSequence: Array<string | TraceEvent>,
    options: PlanOptions = {},
  ): WorkflowPlan[] {
    const workflows: Array<FrequentSequence | AutomationCandidate> = [
      ...this.v2.getPatterns(),
      ...this.v2.automationCandidates({ minLength: 3, maxLength: 8, minFrequency: 2, limit: 50 }),
    ];
    const plans = planWorkflowCompletion(currentSequence, {
      workflows,
      traces: this.traces(),
      gapModel: this.model3.gapModel,
    }, options);
    const seen = new Set<string>();
    return plans.filter((p) => {
      const key = p.workflow.join('\u0001');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * The single most likely next step towards completing a known
   * workflow: the top plan's next step when a plan matches, else the
   * top smart suggestion, else null.
   */
  completionNextStep(
    currentSequence: Array<string | TraceEvent>,
    options: PlanOptions = {},
  ): { action: string; source: 'plan' | 'suggest'; plan?: WorkflowPlan } | null {
    const plans = this.planCompletion(currentSequence, options);
    const top = plans.find((p) => p.nextStep !== null);
    if (top && top.nextStep !== null) return { action: top.nextStep, source: 'plan', plan: top };
    const smart = this.suggestSmart(currentSequence, 1);
    return smart.length ? { action: smart[0].action, source: 'suggest' } : null;
  }

  // -------------------------------------------------------------------------
  // Self-evaluation + auto-tuning (selfTuning.ts)
  // -------------------------------------------------------------------------

  /**
   * Grade the brain honestly: walk-forward evaluation (train on earlier
   * sessions only, score every prediction inside later ones — no
   * leakage) of the configured blended predictor AND of the naive
   * most-frequent baseline. Both are persisted in the model and surface
   * in insights() as predictionHealth / predictionBaseline.
   */
  selfEvaluate(options: EvaluateOptions = {}): SelfEvaluationReport {
    const traces = this.traces();
    const evaluation = evaluatePredictor(traces, blendedPredictorFactory(this.blendConfig()), options);
    const baseline = evaluatePredictor(traces, mostFrequentBaselineFactory, options);
    this.model3.lastEvaluation = evaluation;
    this.model3.lastBaseline = baseline;
    return { config: this.blendConfig(), evaluation, baseline, evaluatedAt: Date.now() };
  }

  /**
   * Auto-tune (order, smoothing, blend weight) by walk-forward MRR on
   * the validation split, then APPLY the winner: the model config is
   * rewritten, the Markov model is retrained with the winning
   * order/smoothing (so suggestSmart defaults change immediately), the
   * online state is rebuilt under the new config, and the winner's
   * metrics become the last self-evaluation. Returns the full result
   * including the leaderboard.
   */
  autoTune(options: AutoTuneOptions = {}): AutoTuneResult {
    const traces = this.traces();
    const result = autoTunePredictor(traces, options);
    const best = result.bestConfig;
    this.model3.config = {
      ...this.model3.config,
      maxOrder: best.maxOrder,
      smoothing: best.smoothing,
      blendWeight: best.blendWeight,
    };
    const m = this.v2.getModel();
    m.markov2 = trainMarkov2(traces, { maxOrder: best.maxOrder, smoothing: best.smoothing });
    this.model3.core = m;
    const online = new OnlineMarkov2({
      maxOrder: best.maxOrder,
      smoothing: best.smoothing,
      halfLifeDays: this.model3.config.halfLifeDays,
      now: Date.now(),
    });
    online.addTraces(traces, Date.now());
    this.model3.online = online.getState();
    this.model3.lastTuning = { result, tunedAt: Date.now() };
    this.model3.lastEvaluation = result.bestMetrics;
    return result;
  }

  // -------------------------------------------------------------------------
  // Online learning with decay (selfTuning.ts OnlineMarkov2)
  // -------------------------------------------------------------------------

  /**
   * Fold NEW sessions into the brain without a from-scratch retrain of
   * the Markov core: the incremental model absorbs them (decaying old
   * evidence first when a half-life is configured), the batch layers
   * (patterns / rules / graph / temporal) are refreshed over the full
   * corpus, and the Markov core is then synced from the incremental
   * model — so decay applied online is never lost to a batch refresh.
   */
  learnOnline(newTraces: Trace[], now: number = Date.now()): BrainModelV3 {
    if (newTraces.length === 0) return this.model3;
    const online = this.onlineOrFresh(now);
    online.addTraces(newTraces, now);
    const all = [...this.traces(), ...newTraces.map((t) => t.map((e) => ({ ...e })))];
    this.learnFromTraces(all);
    this.syncOnlineMarkov(online);
    return this.model3;
  }

  /**
   * Decay old evidence by half-life: a context last updated
   * `halfLifeDays` before `now` keeps half its counts, so recent habits
   * outweigh stale ones. The decayed counts are synced into the core
   * Markov model (suggestSmart sees them immediately) and the half-life
   * becomes the configured default. Returns the evidence totals
   * before/after so the effect is auditable.
   */
  applyDecay(
    now: number = Date.now(),
    halfLifeDays: number = this.model3.config.halfLifeDays,
  ): { halfLifeDays: number; totalTokensBefore: number; totalTokensAfter: number } {
    const online = this.onlineOrFresh(now);
    const totalTokensBefore = online.getModel().totalTokens;
    online.applyDecay(halfLifeDays, now);
    this.model3.config = { ...this.model3.config, halfLifeDays };
    this.syncOnlineMarkov(online);
    return {
      halfLifeDays,
      totalTokensBefore,
      totalTokensAfter: online.getModel().totalTokens,
    };
  }

  // -------------------------------------------------------------------------
  // Optimizer v2 (optimizer2.ts)
  // -------------------------------------------------------------------------

  /**
   * Multi-objective optimization over recorded runs: maximise score,
   * minimise cost (run metric `costMetric`, default 'cost', falling
   * back to durationMs / runtime metrics, then 1). Returns the Pareto
   * front over recorded + surrogate-predicted points and the single
   * recommended point under the optional cost budget.
   */
  optimizeMulti(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: OptimizeMultiOptions = {},
  ): MultiObjectiveResult {
    const costMetric = opts.costMetric ?? 'cost';
    const mapped: MultiRunRecord[] = runs.map((r) => ({
      params: r.params,
      objectives: {
        score: r.score,
        cost: r.metrics?.[costMetric] ?? r.metrics?.durationMs ?? r.metrics?.runtime ?? 1,
      },
    }));
    return optimizeMultiObjective(mapped, space, opts);
  }

  /**
   * Active experiment design: the next `n` parameter sets whose runs
   * would teach the most — ranked by uncertainty (unexplored distance +
   * disagreement between the two surrogate fits) times promise, each
   * with its rationale.
   */
  suggestExperiments(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    n = 3,
    opts: ExperimentOptions = {},
  ): ExperimentSuggestion[] {
    return suggestNextExperiments(
      runs.map((r) => ({ params: r.params, score: r.score })),
      space,
      n,
      opts,
    );
  }

  /**
   * Explain a drift: segment the run history at its change points
   * (binary segmentation over the score series) and attribute EACH
   * change to the parameter shifts that best explain it (Cohen's d /
   * distribution distance, ranked). `primarySuspect` is the parameter
   * blamed by the latest change point.
   */
  explainDrift(
    runs: AlgorithmRun[],
    space?: ParamSpec[],
    opts: SegmentOptions = {},
  ): DriftExplanation {
    const ordered = runs.some((r) => r.timestamp !== undefined)
      ? [...runs].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      : [...runs];
    const records = ordered.map((r) => ({ params: r.params, score: r.score }));
    const segmentation = segmentRuns(records, opts);
    const explanations = segmentation.changePoints.map((cp) =>
      attributeChange(records, cp, space),
    );
    return {
      segmentation,
      explanations,
      primarySuspect: explanations.length
        ? explanations[explanations.length - 1].primarySuspect
        : null,
    };
  }

  // -------------------------------------------------------------------------
  // Decision layer (decisions.ts) — proposals + feedback, persisted in-model
  // -------------------------------------------------------------------------

  /**
   * Generate proposals from the mined automation candidates (kind
   * 'macro') and from completion plans over the known workflows (kind
   * 'completion', steps = what remains to do). Ranking already reflects
   * the trust table, so previously rejected patterns sink. Generated
   * proposals are persisted into the model (already-decided ones keep
   * their state — regeneration never resurrects a verdict as pending).
   */
  generateProposals(
    options: GenerateProposalsOptions & { automation?: AutomationOptions } = {},
  ): Proposal[] {
    const candidates = this.v2.automationCandidates(
      options.automation ?? { minLength: 3, maxLength: 8, minFrequency: 2, limit: 50 },
    );
    const plans: WorkflowPlan[] = [];
    for (const pattern of this.v2.getPatterns()) {
      if (pattern.sequence.length < 3) continue;
      const prefixLength = Math.max(1, Math.floor(pattern.sequence.length / 2));
      const plan = this.planCompletion(pattern.sequence.slice(0, prefixLength)).find(
        (p) => p.workflow.join('\u0001') === pattern.sequence.join('\u0001'),
      );
      if (plan && plan.remainingSteps.length > 0) plans.push(plan);
    }
    const generated = generateProposalList(
      { candidates, plans },
      { ...options, trust: this.model3.trust },
    );
    const byId = new Map(this.model3.proposals.map((p) => [p.id, p]));
    for (const p of generated) {
      const existing = byId.get(p.id);
      if (!existing || existing.state === 'proposed') byId.set(p.id, p);
    }
    this.model3.proposals = [...byId.values()];
    return generated;
  }

  /** All persisted proposals, optionally filtered by state. */
  listProposals(state?: ProposalState): Proposal[] {
    return state
      ? this.model3.proposals.filter((p) => p.state === state)
      : [...this.model3.proposals];
  }

  /** The per-pattern trust table (patternKey -> trust). */
  getTrust(): Record<string, number> {
    return { ...this.model3.trust };
  }

  /**
   * Record a verdict on a proposal: approve / reject / execute. The
   * proposal's state is persisted in the model and the pattern's trust
   * score is updated multiplicatively (reject halves it, approve /
   * execute raise it by 1.1x, bounded — see decisions.ts), so future
   * generateProposals() rankings learn from the verdict.
   */
  recordFeedback(
    proposalId: string,
    decision: FeedbackDecision,
    now: number = Date.now(),
  ): Proposal {
    const existing = this.model3.proposals.find((p) => p.id === proposalId);
    if (!existing) throw new Error(`Unknown proposal: ${proposalId}`);
    const { proposal, trust } = applyProposalFeedback(existing, decision, this.model3.trust, now);
    this.model3.proposals = this.model3.proposals.map((p) =>
      p.id === proposalId ? proposal : p,
    );
    this.model3.trust = trust;
    return proposal;
  }

  // -------------------------------------------------------------------------
  // Insights — the one-call aggregate
  // -------------------------------------------------------------------------

  /**
   * One aggregate snapshot: top habits, the routine count + list, the
   * prediction health from the last self-evaluation (hit@1 / hit@3 /
   * MRR, with the naive baseline beside it), a drift status for the
   * supplied run series, and how many proposals are still pending.
   */
  insights(runs: AlgorithmRun[] = [], options: AnalyzeProOptions = {}): BrainInsights {
    const routines = this.getRoutines();
    let driftStatus: DriftStatus | null = null;
    if (runs.length >= 4) {
      const pro = this.v2.analyzeRunsPro(runs, options);
      driftStatus = {
        drift: pro.drift,
        robustDrift: pro.robustDrift,
        cusumSignalIndex: pro.cusum?.signalIndex ?? null,
        cusumDirection: pro.cusum?.direction ?? null,
        robustAnomalyCount: pro.robustAnomalies.length,
        runCount: runs.length,
      };
    }
    const proposalsByState: Record<ProposalState, number> = {
      proposed: 0,
      approved: 0,
      rejected: 0,
      executed: 0,
    };
    for (const p of this.model3.proposals) proposalsByState[p.state] += 1;
    return {
      topHabits: this.v2.getPatterns().slice(0, 5),
      routineCount: routines.length,
      routines,
      predictionHealth: this.model3.lastEvaluation,
      predictionBaseline: this.model3.lastBaseline,
      driftStatus,
      pendingProposals: proposalsByState.proposed,
      proposalsByState,
      config: { ...this.model3.config },
      trainedAt: this.model3.trainedAt,
      traceCount: this.traces().length,
    };
  }

  // -------------------------------------------------------------------------
  // Serialization — version 3, with v1/v2 upgrade paths
  // -------------------------------------------------------------------------

  /** The full v3 model. */
  getModel(): BrainModelV3 {
    return this.model3;
  }

  /** Serialize the v3 model to a JSON string (store it anywhere). */
  toJSON(): string {
    return JSON.stringify(this.model3);
  }

  /** Serialize the v3 model to a plain object (deep copy). */
  toModel(): BrainModelV3 {
    return JSON.parse(JSON.stringify(this.model3)) as BrainModelV3;
  }

  static fromJSON(json: string): BrainV3 {
    return BrainV3.fromModel(JSON.parse(json) as BrainModelAnyV3);
  }

  /**
   * Load a v3 model — or UPGRADE a v1/v2 model: the older model is
   * first upgraded through BrainV2.fromModel (v1 markov/patterns are
   * preserved), then the v3 layers are built from the traces the v2
   * model retained (temporal model, gap model, online state) — an
   * upgraded brain is immediately fully functional, not an empty shell.
   */
  static fromModel(model: BrainModelAnyV3): BrainV3 {
    if (!model) throw new Error('Unsupported brain model (version unknown)');
    if (model.version === BRAIN_MODEL_VERSION_V3) {
      const m3 = model as BrainModelV3;
      if (!m3.core || !m3.temporal || !m3.config) {
        throw new Error('Invalid brain model v3 (missing core/temporal/config)');
      }
      return new BrainV3(m3);
    }
    if (model.version === BRAIN_MODEL_VERSION_V2 || model.version === BRAIN_MODEL_VERSION) {
      const v2 = BrainV2.fromModel(model as BrainModelAny);
      const core = v2.getModel();
      const upgraded = emptyBrainModelV3();
      upgraded.trainedAt = core.trainedAt;
      upgraded.core = core;
      if (core.traces.length > 0) {
        upgraded.temporal = trainTemporalModel(core.traces);
        upgraded.gapModel = buildStepGapModel(core.traces);
        const online = new OnlineMarkov2({
          maxOrder: upgraded.config.maxOrder,
          smoothing: upgraded.config.smoothing,
          halfLifeDays: upgraded.config.halfLifeDays,
          now: core.trainedAt,
        });
        online.addTraces(core.traces, core.trainedAt);
        upgraded.online = online.getState();
      }
      return new BrainV3(upgraded);
    }
    const version = (model as { version?: unknown }).version;
    throw new Error(`Unsupported brain model (version ${String(version ?? 'unknown')})`);
  }
}

// ===========================================================================
// Brain v4 — prediction-core upgrade + session guard + platform brains +
// macro execution + server publishing + insights digest
// ===========================================================================
//
// BrainV4 composes BrainV3 exactly the way BrainV3 composed BrainV2: it
// WRAPS a BrainV3 (which wraps a BrainV2, which wraps the v1 Brain) and
// delegates — every v1/v2/v3 method keeps its exact behavior, and the
// model is version 4 with a full v1/v2/v3 upgrade path.
//
// What v4 adds:
//  - suggestEnsemble(): the flagship predictor. A linear pool of five
//    experts (higher-order Markov, association rules, temporal, planner,
//    and the variable-order prediction suffix tree) whose weights are
//    learned by Hedge over a walk-forward stream (trainEnsemble) and
//    whose probabilities are rewritten through a reliability calibration
//    map. Until trainEnsemble() has run, suggestEnsemble falls back to
//    BrainV3.suggestSmart and SAYS SO in the result (`source`).
//  - A session guard: sessions are scored for surprise against the
//    user's OWN behavior model and judged against the band his own
//    history defines (normal / unusual / anomalous, with evidence).
//  - Per-platform sub-brains with global-prior (m-estimate) smoothing:
//    a data-starved platform visibly borrows from the global model.
//  - executeProposal(): runs an APPROVED proposal's macro through an
//    abstract ActionDriver (executor.ts enforces the approval and
//    elevated-confirmation gates), journals the run in the model, and
//    on completion feeds the decision layer's 'execute' verdict back,
//    so trust learns from real executions.
//  - publishToServer()/loadFromServer(): the serialized v4 model and
//    the latest self-eval health are stored in the user's own server
//    (kv keys 'brain:model:v4' and 'brain:health') — this is the
//    publisher the v3 server insights endpoint always expected: it
//    reads kv 'brain:health', which nothing wrote until now.
//  - digest(): a deterministic, templated insights digest with deltas
//    against a previous digest (digest.ts — no AI).

export const BRAIN_MODEL_VERSION_V4 = 4;

/** The persisted outcome of trainEnsemble(): weights + calibration. */
export interface EnsembleTrainingState {
  /** Hedge-learned expert weights, normalized to sum to 1. */
  weights: Record<string, number>;
  /** Full weight-learning result (eta, rounds, solo + online metrics). */
  result: LearnWeightsResult;
  /** Reliability map the pooled probabilities are rewritten through. */
  calibration: CalibrationMap;
  /** ECE of the raw pooled probabilities on the validation stream. */
  eceBefore: number;
  /** ECE after the calibration map (in-sample, see ensemble.ts). */
  eceAfter: number;
  trainedAt: number;
}

/**
 * Default cap (in sessions) of the v4 model's bounded raw-trace tail.
 * learnOnline rebuilds the batch layers (suffix tree, platform brains,
 * session guard) from this tail, so their memory footprint — and their
 * rebuild cost — stay bounded no matter how long the brain runs: the
 * batch layers are always a function of at most the most recent
 * `traceTailCap` sessions. (The v2/v3 core keeps its own full history;
 * the tail bounds only the v4 batch-layer refresh.)
 */
export const DEFAULT_TRACE_TAIL_CAP = 200;

export interface BrainModelV4 {
  version: typeof BRAIN_MODEL_VERSION_V4;
  trainedAt: number;
  /** The full v3 model (v2 core + temporal + online + decisions). */
  core: BrainModelV3;
  /** Variable-order prediction suffix tree over all traces. */
  pst: PstModel;
  /** Learned ensemble state; null until trainEnsemble() runs. */
  ensemble: EnsembleTrainingState | null;
  /** Session-guard state: behavior model + the user's own normal band. */
  behavior: { model: BehaviorModel; band: BehaviorBand } | null;
  /** Per-platform sub-brains with the global prior. */
  platforms: PlatformBrainsModel | null;
  /** Journal of every macro execution run through this facade. */
  executions: ExecutionResult[];
  /**
   * Bounded raw-trace tail: the most recent sessions (oldest first,
   * deep copies), capped at `traceTailCap`. learnFromTraces seeds it
   * with the last sessions of the training corpus; learnOnline appends
   * the new sessions, trims to the cap, and rebuilds the batch layers
   * (pst / behavior / platforms) from it — so an online update never
   * needs the caller to resend history, and the layers reflect recent
   * behavior even between full retrains.
   */
  traceTail: Trace[];
  /** Cap in force for `traceTail` (sessions). */
  traceTailCap: number;
}

export type BrainModelAnyV4 = BrainModel | BrainModelV2 | BrainModelV3 | BrainModelV4;

export function emptyBrainModelV4(): BrainModelV4 {
  return {
    version: BRAIN_MODEL_VERSION_V4,
    trainedAt: 0,
    core: emptyBrainModelV3(),
    pst: emptyPstModel(),
    ensemble: null,
    behavior: null,
    platforms: null,
    executions: [],
    traceTail: [],
    traceTailCap: DEFAULT_TRACE_TAIL_CAP,
  };
}

export interface LearnV4Options extends LearnV3Options {
  /** Suffix-tree options (depth cap, min count, smoothing). */
  pst?: PstOptions;
  /** Per-platform brain options (prior strength m, starved threshold). */
  platforms?: PlatformBrainsOptions;
  /**
   * Cap (sessions) for the model's bounded raw-trace tail, the buffer
   * learnOnline rebuilds the v4 batch layers from. Default: the cap
   * already in force (DEFAULT_TRACE_TAIL_CAP on a fresh brain).
   */
  tailCap?: number;
}

/** Options for BrainV4/BrainV5 learnOnline. */
export interface LearnOnlineV4Options {
  /** Override the trace-tail cap (sessions) for this and later updates. */
  tailCap?: number;
  /** Suffix-tree options for the tail rebuild. */
  pst?: PstOptions;
  /** Per-platform brain options for the tail rebuild. */
  platforms?: PlatformBrainsOptions;
}

/** One ensemble (or fallback) suggestion. */
export interface EnsembleSuggestion {
  action: string;
  /** Final probability (calibrated when the ensemble answered). */
  probability: number;
  /** Pooled probability before calibration (== probability on the fallback path). */
  rawProbability: number;
  /** Each expert's own probability for this action ({} on the fallback path). */
  expertProbabilities: Record<string, number>;
}

export interface EnsembleSuggestResult {
  suggestions: EnsembleSuggestion[];
  /** Which path produced the answer: the trained ensemble, or the v3 fallback. */
  source: 'ensemble' | 'suggestSmart-fallback';
  /** The weights in force (null on the fallback path). */
  weights: Record<string, number> | null;
  /** True when probabilities were rewritten through the calibration map. */
  calibrated: boolean;
}

/** The report trainEnsemble() returns (also persisted in the model). */
export interface EnsembleTrainingReport {
  weights: Record<string, number>;
  eta: number;
  rounds: number;
  /** Each expert's solo walk-forward metrics over the same stream. */
  expertMetrics: Record<string, PredictorEvaluation>;
  /** The ensemble's online (prequential) metrics from weight learning. */
  ensembleMetrics: PredictorEvaluation;
  eceBefore: number;
  eceAfter: number;
  calibrationSamples: number;
  trainedAt: number;
}

// ---------------------------------------------------------------------------
// Server publishing — a minimal kv client contract
// ---------------------------------------------------------------------------

/**
 * The minimal client publishToServer/loadFromServer need: get/put one
 * JSON value by key, against the user's own Account Pool server. The
 * HTTP implementation below talks to the server's generic brain-kv
 * endpoints with the server's Bearer token; tests (and the CLI) can
 * supply any object with this shape.
 */
export interface BrainServerClient {
  /** The stored JSON value for `key`, or null when absent. */
  get(key: string): Promise<unknown>;
  /** Store `value` (any JSON-serializable object) under `key`. */
  put(key: string, value: unknown): Promise<void>;
}

export interface BrainServerClientOptions {
  /** Server base URL, e.g. http://localhost:47831 (no trailing slash needed). */
  baseUrl: string;
  /** The server's API token (sent as Authorization: Bearer). */
  token: string;
  /** Injectable fetch (tests). Default: the global fetch. */
  fetchFn?: typeof fetch;
}

/** The kv key the serialized v4 model is published under. */
export const BRAIN_MODEL_KV_KEY = 'brain:model:v4';
/** The kv key the latest self-eval health is published under (the key the v3 server insights port reads). */
export const BRAIN_HEALTH_KV_KEY = 'brain:health';
/**
 * The kv key the latest drift explanation is published under.
 * GET /api/brain/insights PREFERS this brain-computed payload
 * (driftSource: 'brain') over its own mean-shift port
 * (driftSource: 'server-port') whenever it is present.
 */
export const BRAIN_DRIFT_KV_KEY = 'brain:drift';

/** Optional extras for publishToServer (v4 + v5 facades). */
export interface PublishOptions {
  /**
   * Algorithm runs to explain drift for: when provided, the facade
   * publishes explainDrift(runs) under kv 'brain:drift' so the server
   * insights endpoint can serve the brain's own drift analysis. When
   * omitted, no drift key is written and publishing behaves exactly
   * as before.
   */
  runs?: AlgorithmRun[];
}

/** HTTP BrainServerClient against the Account Pool server's /api/brain/kv/:key endpoints. */
export function createHttpBrainServerClient(options: BrainServerClientOptions): BrainServerClient {
  const base = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetchFn ?? fetch;
  const headers = {
    Authorization: `Bearer ${options.token}`,
    'Content-Type': 'application/json',
  };
  const urlFor = (key: string) => `${base}/api/brain/kv/${encodeURIComponent(key)}`;
  return {
    async get(key: string): Promise<unknown> {
      const res = await doFetch(urlFor(key), { headers });
      if (!res.ok) throw new Error(`brain server GET ${key} failed: HTTP ${res.status}`);
      const body = (await res.json()) as { value?: unknown };
      return body.value ?? null;
    },
    async put(key: string, value: unknown): Promise<void> {
      const res = await doFetch(urlFor(key), {
        method: 'PUT',
        headers,
        body: JSON.stringify({ value }),
      });
      if (!res.ok) throw new Error(`brain server PUT ${key} failed: HTTP ${res.status}`);
    },
  };
}

/** The health snapshot published to kv 'brain:health' (what server insights surfaces). */
export interface BrainHealthSnapshot {
  hitRateAt1: number;
  hitRateAt3: number;
  mrr: number;
  predictions: number;
  /** Where the numbers came from: a v3 selfEvaluate() run, or ensemble training. */
  source: 'selfEvaluate' | 'ensemble';
  evaluatedAt: number;
}

export interface PublishResult {
  modelKey: typeof BRAIN_MODEL_KV_KEY;
  healthKey: typeof BRAIN_HEALTH_KV_KEY;
  /** The health snapshot published (null when no evaluation exists to publish). */
  health: BrainHealthSnapshot | null;
  /** The kv key drift is published under (written only when runs were provided). */
  driftKey: typeof BRAIN_DRIFT_KV_KEY;
  /** The drift explanation published (null when no runs were provided). */
  drift: DriftExplanation | null;
  publishedAt: number;
}

export interface DigestOptions {
  /** Algorithm runs for the insights' drift status. */
  runs?: AlgorithmRun[];
  /** Anomalous-session count from the guard, when the caller scored sessions. */
  anomalies?: number | null;
  routinesKept?: number | null;
  routinesMissed?: number | null;
  /** Injectable clock. Default Date.now. */
  now?: number;
}

/** The tail cap in force: an explicit positive option wins, else the model's current cap. */
function resolveTailCap(option: number | undefined, current: number | undefined): number {
  if (typeof option === 'number' && Number.isFinite(option) && option > 0) return Math.floor(option);
  if (typeof current === 'number' && Number.isFinite(current) && current > 0) return Math.floor(current);
  return DEFAULT_TRACE_TAIL_CAP;
}

/** Deep-copy the last `cap` sessions of a corpus into a trace tail. */
function copyTraceTail(traces: Trace[], cap: number): Trace[] {
  const tail = cap > 0 ? traces.slice(-cap) : [];
  return tail.map((t) => t.map((e) => ({ ...e })));
}

export class BrainV4 {
  private v3: BrainV3;
  private model4: BrainModelV4;

  constructor(model?: BrainModelV4) {
    this.model4 = model ?? emptyBrainModelV4();
    // Models serialized before the trace tail existed lack the fields;
    // normalize so every code path can rely on them.
    if (!Array.isArray(this.model4.traceTail)) this.model4.traceTail = [];
    if (
      typeof this.model4.traceTailCap !== 'number' ||
      !Number.isFinite(this.model4.traceTailCap) ||
      this.model4.traceTailCap <= 0
    ) {
      this.model4.traceTailCap = DEFAULT_TRACE_TAIL_CAP;
    }
    this.v3 = new BrainV3(this.model4.core);
  }

  /** The wrapped v3 facade (for interop with v3-only consumers). */
  get coreBrainV3(): BrainV3 {
    return this.v3;
  }

  /** The wrapped v2 facade. */
  get coreBrainV2(): BrainV2 {
    return this.v3.coreBrainV2;
  }

  /** The predictor configuration in force (owned by the v3 core). */
  getConfig(): BrainV3Config {
    return this.v3.getConfig();
  }

  /** Keep model4.core pointing at the v3 facade's CURRENT model object
   *  (v3 learn-type operations replace their model object). */
  private syncCore(): void {
    this.model4.core = this.v3.getModel();
  }

  private traces(): Trace[] {
    return this.v3.getModel().core.traces;
  }

  // -------------------------------------------------------------------------
  // v1 + v2 + v3 API — identical behaviour, delegated to the wrapped BrainV3
  // -------------------------------------------------------------------------

  suggestNextActions(context: Array<string | TraceEvent>, k = 3): NextActionPrediction[] {
    return this.v3.suggestNextActions(context, k);
  }

  getPatterns(): FrequentSequence[] {
    return this.v3.getPatterns();
  }

  analyzeRuns(runs: AlgorithmRun[], options: AnalyzeOptions = {}): RunAnalysis {
    return this.v3.analyzeRuns(runs, options);
  }

  analyzeRunsPro(runs: AlgorithmRun[], options: AnalyzeProOptions = {}): RunAnalysisPro {
    return this.v3.analyzeRunsPro(runs, options);
  }

  automationCandidates(options: AutomationOptions = {}, traces?: Trace[]): AutomationCandidate[] {
    return this.v3.automationCandidates(options, traces);
  }

  bottlenecks(limit = 5): WorkflowNodeStat[] {
    return this.v3.bottlenecks(limit);
  }

  loops(): LoopPattern[] {
    return this.v3.loops();
  }

  getRules(): AssociationRule[] {
    return this.v3.getRules();
  }

  getGraph(): WorkflowGraph {
    return this.v3.getGraph();
  }

  optimizeParams(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: OptimizeParamsOptions = {},
  ): HistoryOptimizeResult {
    return this.v3.optimizeParams(runs, space, opts);
  }

  setAIProvider(provider: BrainAIProvider | null): void {
    this.v3.setAIProvider(provider);
  }

  getAIProvider(): BrainAIProvider | null {
    return this.v3.getAIProvider();
  }

  async enhance(context: Array<string | TraceEvent>, k = 5): Promise<EnhanceResult> {
    return this.v3.enhance(context, k);
  }

  suggestSmart(
    context: Array<string | TraceEvent>,
    k = 3,
    options: SmartSuggestOptions = {},
  ): SmartSuggestion[] {
    return this.v3.suggestSmart(context, k, options);
  }

  predictNextTimed(
    context: Array<string | TraceEvent>,
    when: number | TemporalQuery,
    k = 3,
  ): TemporalPrediction[] {
    return this.v3.predictNextTimed(context, when, k);
  }

  expectedTimeToNext(fromAction: string, toAction?: string): GapStats | null {
    return this.v3.expectedTimeToNext(fromAction, toAction);
  }

  expectedSessionLength(partial: Trace) {
    return this.v3.expectedSessionLength(partial);
  }

  getRoutines(options: DetectRoutinesOptions = {}): Routine[] {
    return this.v3.getRoutines(options);
  }

  checkDeviations(
    sessions: Trace[],
    now?: number,
    options: DetectDeviationsOptions = {},
  ): DeviationAlert[] {
    return this.v3.checkDeviations(sessions, now, options);
  }

  planCompletion(
    currentSequence: Array<string | TraceEvent>,
    options: PlanOptions = {},
  ): WorkflowPlan[] {
    return this.v3.planCompletion(currentSequence, options);
  }

  completionNextStep(
    currentSequence: Array<string | TraceEvent>,
    options: PlanOptions = {},
  ): { action: string; source: 'plan' | 'suggest'; plan?: WorkflowPlan } | null {
    return this.v3.completionNextStep(currentSequence, options);
  }

  selfEvaluate(options: EvaluateOptions = {}): SelfEvaluationReport {
    return this.v3.selfEvaluate(options);
  }

  autoTune(options: AutoTuneOptions = {}): AutoTuneResult {
    const result = this.v3.autoTune(options);
    this.syncCore();
    return result;
  }

  applyDecay(
    now: number = Date.now(),
  ): { halfLifeDays: number; totalTokensBefore: number; totalTokensAfter: number } {
    return this.v3.applyDecay(now);
  }

  optimizeMulti(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: OptimizeMultiOptions = {},
  ): MultiObjectiveResult {
    return this.v3.optimizeMulti(runs, space, opts);
  }

  suggestExperiments(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    n = 3,
    opts: ExperimentOptions = {},
  ): ExperimentSuggestion[] {
    return this.v3.suggestExperiments(runs, space, n, opts);
  }

  explainDrift(runs: AlgorithmRun[], space?: ParamSpec[], opts: SegmentOptions = {}): DriftExplanation {
    return this.v3.explainDrift(runs, space, opts);
  }

  generateProposals(
    options: GenerateProposalsOptions & { automation?: AutomationOptions } = {},
  ): Proposal[] {
    return this.v3.generateProposals(options);
  }

  listProposals(state?: ProposalState): Proposal[] {
    return this.v3.listProposals(state);
  }

  getTrust(): Record<string, number> {
    return this.v3.getTrust();
  }

  recordFeedback(proposalId: string, decision: FeedbackDecision, now: number = Date.now()): Proposal {
    return this.v3.recordFeedback(proposalId, decision, now);
  }

  insights(runs: AlgorithmRun[] = [], options: AnalyzeProOptions = {}): BrainInsights {
    return this.v3.insights(runs, options);
  }

  // -------------------------------------------------------------------------
  // Training — v3 core + the v4 layers
  // -------------------------------------------------------------------------

  /**
   * Full (re)train: the v3 core learns as before (proposals, trust and
   * evaluations are preserved by the v3 facade), then the v4 layers are
   * rebuilt from the same traces — suffix tree, per-platform brains,
   * session-guard behavior model + band. Ensemble weights are RESET:
   * they were learned against the old experts, so suggestEnsemble falls
   * back to suggestSmart until trainEnsemble() runs again. The
   * execution journal is history and is preserved.
   */
  learnFromTraces(traces: Trace[], options: LearnV4Options = {}): BrainModelV4 {
    const executions = this.model4.executions;
    const tailCap = resolveTailCap(options.tailCap, this.model4.traceTailCap);
    const core = this.v3.learnFromTraces(traces, options);
    const behaviorModel = trainBehaviorModel(traces);
    this.model4 = {
      version: BRAIN_MODEL_VERSION_V4,
      trainedAt: core.trainedAt,
      core,
      pst: trainPst(traces, options.pst),
      ensemble: null,
      behavior: { model: behaviorModel, band: learnBehaviorBand(behaviorModel, traces) },
      platforms: trainPlatformBrains(traces, options.platforms),
      executions,
      traceTail: copyTraceTail(traces, tailCap),
      traceTailCap: tailCap,
    };
    return this.model4;
  }

  /**
   * Rebuild the v4 batch layers (suffix tree, session-guard behavior
   * model + band, per-platform brains) from the model's bounded trace
   * tail. No-op on an empty tail (the lazily-built fallbacks in
   * behaviorOrBuild/platformsOrBuild then still apply).
   */
  private rebuildBatchLayers(options: { pst?: PstOptions; platforms?: PlatformBrainsOptions } = {}): void {
    const tail = this.model4.traceTail;
    if (!tail || tail.length === 0) return;
    const behaviorModel = trainBehaviorModel(tail);
    this.model4.pst = trainPst(tail, options.pst);
    this.model4.behavior = { model: behaviorModel, band: learnBehaviorBand(behaviorModel, tail) };
    this.model4.platforms = trainPlatformBrains(tail, options.platforms);
  }

  /**
   * Online update: the v3 core absorbs the new sessions as before
   * (incremental Markov + decay state), then the new sessions are
   * appended to the model's bounded trace tail (trimmed to the cap in
   * force) and the v4 batch layers — suffix tree, platform brains,
   * session guard — are REBUILT from that tail. So platformPredict and
   * scoreSession/guardVerdict reflect online data immediately, without
   * the caller resending history and without a full learnFromTraces.
   * The batch layers now describe the most recent `traceTailCap`
   * sessions (default 200) — the documented memory bound. Ensemble
   * weights are untouched (they were learned against the experts, and
   * the experts are rebuilt from the retained traces at prediction
   * time, so suggestEnsemble stays fresh regardless).
   */
  learnOnline(
    newTraces: Trace[],
    now: number = Date.now(),
    options: LearnOnlineV4Options = {},
  ): BrainModelV4 {
    if (newTraces.length === 0) return this.model4;
    this.v3.learnOnline(newTraces, now);
    this.syncCore();
    this.model4.trainedAt = this.model4.core.trainedAt;
    const tailCap = resolveTailCap(options.tailCap, this.model4.traceTailCap);
    this.model4.traceTailCap = tailCap;
    const merged = [
      ...(this.model4.traceTail ?? []),
      ...newTraces.map((t) => t.map((e) => ({ ...e }))),
    ];
    this.model4.traceTail = tailCap > 0 ? merged.slice(-tailCap) : [];
    this.rebuildBatchLayers(options);
    return this.model4;
  }

  // -------------------------------------------------------------------------
  // Ensemble — Hedge-learned expert pool with calibration (ensemble.ts)
  // -------------------------------------------------------------------------

  /** The expert factories in force: the four classic experts + the suffix tree. */
  private expertFactories(): ExpertFactory[] {
    const config = this.v3.getConfig();
    return [
      markov2ExpertFactory({ maxOrder: config.maxOrder, smoothing: config.smoothing }),
      rulesExpertFactory(),
      temporalExpertFactory(),
      plannerExpertFactory(),
      pstExpertFactory(),
    ];
  }

  /**
   * Learn the ensemble: Hedge weight learning over a walk-forward stream
   * (experts trained on the earliest sessions only), then probability
   * calibration of the fixed-weight pool over the same stream. Both the
   * weights and the calibration map are persisted in the model, along
   * with ECE before/after.
   */
  trainEnsemble(options: LearnWeightsOptions & { binCount?: number } = {}): EnsembleTrainingReport {
    const traces = this.traces();
    const factories = this.expertFactories();
    const learned = learnWeights(traces, factories, options);
    const calibration = calibrateEnsemble(traces, factories, learned.weights, {
      trainFraction: options.trainFraction,
      binCount: options.binCount,
    });
    const trainedAt = Date.now();
    this.model4.ensemble = {
      weights: learned.weights,
      result: learned,
      calibration: calibration.map,
      eceBefore: calibration.before.ece,
      eceAfter: calibration.after.ece,
      trainedAt,
    };
    return {
      weights: learned.weights,
      eta: learned.eta,
      rounds: learned.rounds,
      expertMetrics: learned.expertMetrics,
      ensembleMetrics: learned.ensembleMetrics,
      eceBefore: calibration.before.ece,
      eceAfter: calibration.after.ece,
      calibrationSamples: calibration.samples.length,
      trainedAt,
    };
  }

  /** The persisted ensemble state (null until trainEnsemble() ran). */
  getEnsembleState(): EnsembleTrainingState | null {
    return this.model4.ensemble;
  }

  /**
   * The flagship v4 prediction. When the ensemble is trained, the five
   * experts (rebuilt from the retained traces) are pooled with the
   * Hedge-learned weights and every probability is rewritten through
   * the calibration map (then renormalized). When it is NOT trained,
   * the answer comes from BrainV3.suggestSmart instead — and `source`
   * says which path answered, so callers never mistake one for the
   * other.
   */
  suggestEnsemble(
    context: Array<string | TraceEvent>,
    when?: number,
    k = 5,
  ): EnsembleSuggestResult {
    const trained = this.model4.ensemble;
    const traces = this.traces();
    if (!trained || Object.keys(trained.weights).length === 0 || traces.length === 0) {
      const smart = this.v3.suggestSmart(context, k);
      return {
        suggestions: smart.map((s) => ({
          action: s.action,
          probability: s.probability ?? s.score,
          rawProbability: s.probability ?? s.score,
          expertProbabilities: {},
        })),
        source: 'suggestSmart-fallback',
        weights: null,
        calibrated: false,
      };
    }
    const keys = contextToKeys(context);
    const last = context[context.length - 1];
    const lastEvent = last && typeof last !== 'string' ? last : undefined;
    const ctx: EnsembleContext = {
      keys,
      lastEvent,
      timestamp: when ?? lastEvent?.timestamp,
    };
    const experts = this.expertFactories().map((f) => f(traces));
    const ensemble = createEnsemble(experts, trained.weights);
    const pooled = ensemble.predict(ctx, k);
    const remapped = pooled.map((p) => ({
      action: p.action,
      rawProbability: p.probability,
      probability: applyCalibration(trained.calibration, p.probability),
      expertProbabilities: p.expertProbabilities,
    }));
    const total = remapped.reduce((a, p) => a + p.probability, 0);
    const suggestions: EnsembleSuggestion[] =
      total > 0
        ? remapped.map((p) => ({ ...p, probability: p.probability / total }))
        : remapped.map((p) => ({ ...p, probability: p.rawProbability }));
    return {
      suggestions,
      source: 'ensemble',
      weights: { ...trained.weights },
      calibrated: true,
    };
  }

  /** Direct suffix-tree predictions from the persisted PST model. */
  pstPredict(context: string[], k = 3): PstPrediction[] {
    return predictNextPst(this.model4.pst, context, k);
  }

  // -------------------------------------------------------------------------
  // Session guard — surprise against the user's OWN behavior (sessionGuard.ts)
  // -------------------------------------------------------------------------

  private behaviorOrBuild(): { model: BehaviorModel; band: BehaviorBand } {
    if (this.model4.behavior) return this.model4.behavior;
    const traces = this.traces();
    if (traces.length === 0) {
      throw new Error('BrainV4: no behavior model — call learnFromTraces first');
    }
    const model = trainBehaviorModel(traces);
    this.model4.behavior = { model, band: learnBehaviorBand(model, traces) };
    return this.model4.behavior;
  }

  /** Surprise score of a session against the user's own behavior model. */
  scoreSession(session: Trace): SessionScore {
    const { model } = this.behaviorOrBuild();
    return scoreSessionWithGuard(model, session);
  }

  /**
   * Score + verdict: the session judged against the band the user's own
   * history defines — 'normal' | 'unusual' | 'anomalous', with the
   * highest-surprise steps as evidence (SessionAssessment.topEvidence).
   */
  guardVerdict(session: Trace, options: AssessSessionOptions = {}): SessionAssessment {
    const { model, band } = this.behaviorOrBuild();
    return assessSession(model, band, session, options);
  }

  // -------------------------------------------------------------------------
  // Per-platform brains (platformBrains.ts)
  // -------------------------------------------------------------------------

  private platformsOrBuild(): PlatformBrainsModel {
    if (this.model4.platforms) return this.model4.platforms;
    const traces = this.traces();
    if (traces.length === 0) {
      throw new Error('BrainV4: no platform brains — call learnFromTraces first');
    }
    this.model4.platforms = trainPlatformBrains(traces);
    return this.model4.platforms;
  }

  /**
   * Next-action predictions for one platform: the platform's own
   * sub-brain blended toward the global model by the m-estimate — each
   * prediction carries `priorWeight`, so a data-starved platform's
   * reliance on the global prior is visible, not hidden.
   */
  platformPredict(context: string[], platform: BrainPlatformId, k = 5): PlatformPrediction[] {
    return predictPlatformNext(this.platformsOrBuild(), platform, context, k);
  }

  /** Sample sizes + starved flags per platform. */
  platformReport(): PlatformBrainsReport {
    return platformBrainsReport(this.platformsOrBuild());
  }

  // -------------------------------------------------------------------------
  // Macro execution (executor.ts) — approved proposals only
  // -------------------------------------------------------------------------

  /**
   * Execute one of this brain's proposals through the given driver.
   * The executor's gates apply unchanged: the proposal must be in state
   * 'approved' (anything else throws ExecutionRefusedError before any
   * driver call) and elevated-risk proposals need
   * `opts.confirmElevated === true`. The run's journal is appended to
   * the model's execution journal; on a 'completed' run the decision
   * layer is told ('execute' verdict), so the pattern's trust rises and
   * the proposal's persisted state becomes 'executed'.
   */
  async executeProposal(
    proposalId: string,
    driver: ActionDriver,
    opts: ExecuteMacroOptions = {},
  ): Promise<ExecutionResult> {
    const proposal = this.v3.listProposals().find((p) => p.id === proposalId);
    if (!proposal) throw new Error(`Unknown proposal: ${proposalId}`);
    const result = await executeMacro(proposal, driver, opts);
    this.model4.executions = [...this.model4.executions, result];
    if (result.status === 'completed') {
      this.v3.recordFeedback(proposalId, 'execute');
      this.syncCore();
    }
    return result;
  }

  /** Every execution run through this facade, oldest first. */
  listExecutions(): ExecutionResult[] {
    return [...this.model4.executions];
  }

  // -------------------------------------------------------------------------
  // Server publishing — model + health to the user's own server
  // -------------------------------------------------------------------------

  /** The health snapshot that would be published (null when nothing was evaluated). */
  healthSnapshot(): BrainHealthSnapshot | null {
    const model3 = this.v3.getModel();
    if (model3.lastEvaluation) {
      const ev = model3.lastEvaluation;
      return {
        hitRateAt1: ev.hitRateAt1,
        hitRateAt3: ev.hitRateAt3,
        mrr: ev.mrr,
        predictions: ev.predictions,
        source: 'selfEvaluate',
        evaluatedAt: model3.trainedAt,
      };
    }
    if (this.model4.ensemble) {
      const m = this.model4.ensemble.result.ensembleMetrics;
      return {
        hitRateAt1: m.hitRateAt1,
        hitRateAt3: m.hitRateAt3,
        mrr: m.mrr,
        predictions: m.predictions,
        source: 'ensemble',
        evaluatedAt: this.model4.ensemble.trainedAt,
      };
    }
    return null;
  }

  /**
   * Publish the brain to the user's own server: the serialized v4
   * model under kv 'brain:model:v4' and the latest self-eval health
   * under kv 'brain:health' — the key the server's insights endpoint
   * reads as predictionHealth (until now, nothing published it).
   * When `options.runs` is provided, explainDrift(runs) is also
   * published under kv 'brain:drift', which the insights endpoint
   * prefers over its own drift port (driftSource: 'brain').
   */
  async publishToServer(
    client: BrainServerClient,
    options: PublishOptions = {},
  ): Promise<PublishResult> {
    await client.put(BRAIN_MODEL_KV_KEY, this.toModel());
    const health = this.healthSnapshot();
    if (health) await client.put(BRAIN_HEALTH_KV_KEY, health);
    let drift: DriftExplanation | null = null;
    if (options.runs) {
      drift = this.explainDrift(options.runs);
      await client.put(BRAIN_DRIFT_KV_KEY, drift);
    }
    return {
      modelKey: BRAIN_MODEL_KV_KEY,
      healthKey: BRAIN_HEALTH_KV_KEY,
      health,
      driftKey: BRAIN_DRIFT_KV_KEY,
      drift,
      publishedAt: Date.now(),
    };
  }

  /**
   * Load a published v4 model back from the server (any older published
   * version is upgraded through the normal fromModel path). Returns a
   * NEW BrainV4; this instance is not mutated. Null when nothing is
   * stored under the model key.
   */
  async loadFromServer(client: BrainServerClient): Promise<BrainV4 | null> {
    const raw = await client.get(BRAIN_MODEL_KV_KEY);
    if (!raw || typeof raw !== 'object') return null;
    return BrainV4.fromModel(raw as BrainModelAnyV4);
  }

  // -------------------------------------------------------------------------
  // Insights digest (digest.ts)
  // -------------------------------------------------------------------------

  /**
   * The deterministic insights digest for this brain: headline numbers
   * from insights() + the facade's execution journal, templated lines,
   * and — when `previous` is given — deltas against that digest.
   */
  digest(previous: InsightsDigest | null = null, options: DigestOptions = {}): InsightsDigest {
    const now = options.now ?? Date.now();
    return buildDigest(
      {
        insights: this.insights(options.runs ?? []),
        executions: this.model4.executions,
        anomalies: options.anomalies,
        routinesKept: options.routinesKept,
        routinesMissed: options.routinesMissed,
        period:
          this.model4.trainedAt > 0 ? { from: this.model4.trainedAt, to: now } : null,
        now,
      },
      previous,
    );
  }

  // -------------------------------------------------------------------------
  // Serialization — version 4, with v1/v2/v3 upgrade paths
  // -------------------------------------------------------------------------

  /** The full v4 model. */
  getModel(): BrainModelV4 {
    this.syncCore();
    return this.model4;
  }

  /** Serialize the v4 model to a JSON string (store it anywhere). */
  toJSON(): string {
    this.syncCore();
    return JSON.stringify(this.model4);
  }

  /** Serialize the v4 model to a plain object (deep copy). */
  toModel(): BrainModelV4 {
    this.syncCore();
    return JSON.parse(JSON.stringify(this.model4)) as BrainModelV4;
  }

  static fromJSON(json: string): BrainV4 {
    return BrainV4.fromModel(JSON.parse(json) as BrainModelAnyV4);
  }

  /**
   * Load a v4 model — or UPGRADE a v1/v2/v3 model: the older model is
   * first upgraded through BrainV3.fromModel (all history preserved),
   * then the v4 layers are built from the traces the core retained
   * (suffix tree, platform brains, guard model + band) — an upgraded
   * brain is immediately fully functional; only the ensemble starts
   * untrained, as after any full retrain.
   */
  static fromModel(model: BrainModelAnyV4): BrainV4 {
    if (!model) throw new Error('Unsupported brain model (version unknown)');
    if (model.version === BRAIN_MODEL_VERSION_V4) {
      const m4 = model as BrainModelV4;
      if (!m4.core || !m4.pst) {
        throw new Error('Invalid brain model v4 (missing core/pst)');
      }
      return new BrainV4(m4);
    }
    if (
      model.version === BRAIN_MODEL_VERSION_V3 ||
      model.version === BRAIN_MODEL_VERSION_V2 ||
      model.version === BRAIN_MODEL_VERSION
    ) {
      const v3 = BrainV3.fromModel(model as BrainModelAnyV3);
      const core = v3.getModel();
      const upgraded = emptyBrainModelV4();
      upgraded.trainedAt = core.trainedAt;
      upgraded.core = core;
      const traces = core.core.traces;
      if (traces.length > 0) {
        upgraded.pst = trainPst(traces);
        upgraded.platforms = trainPlatformBrains(traces);
        const behaviorModel = trainBehaviorModel(traces);
        upgraded.behavior = {
          model: behaviorModel,
          band: learnBehaviorBand(behaviorModel, traces),
        };
        // Seed the bounded tail from the retained history so the first
        // learnOnline after an upgrade can rebuild the batch layers.
        upgraded.traceTail = copyTraceTail(traces, upgraded.traceTailCap);
      }
      return new BrainV4(upgraded);
    }
    const version = (model as { version?: unknown }).version;
    throw new Error(`Unsupported brain model (version ${String(version ?? 'unknown')})`);
  }
}

// ===========================================================================
// Brain v5 — semantic abstraction + versioned workflow library + semantic
// proposals + optimizer explainability + library publishing
// ===========================================================================
//
// BrainV5 composes BrainV4 exactly the way BrainV4 composed BrainV3: it
// WRAPS a BrainV4 (which wraps BrainV3 -> BrainV2 -> the v1 Brain) and
// delegates — every v1-v4 method keeps its exact behavior, and the model
// is version 5 with a full v1/v2/v3/v4 upgrade path.
//
// What v5 adds:
//  - A SEMANTIC layer over the raw traces: abstraction.ts lifts each
//    trace to host-free semantic steps (roles normalized —
//    "login{email,password}" on ANY site), mineSemanticPatterns finds
//    the recurring semantic workflows across hosts, and
//    workflowLibrary.ts files them into a VERSIONED library: a mined
//    pattern similar enough to an existing entry becomes its next
//    VERSION instead of a duplicate entry, and any two versions can be
//    diffed step by step. learnFromTraces files into the EXISTING
//    library, so the library is the brain's long-term memory of how the
//    user's workflows evolve.
//  - Semantic proposals: generateSemanticProposals() turns library
//    entries into decision-layer macro proposals whose steps ARE the
//    semantic signatures, ranked and risk-flagged by the exact same
//    machinery (decisions.ts) as raw proposals — they live in the same
//    persisted proposal store, so approve / reject / execute and the
//    trust feedback loop apply unchanged, and executeProposal() runs
//    them through any ActionDriver.
//  - Optimizer explainability (explain.ts): sensitivity() — one-at-a-
//    time tornado ranking + Morris-lite screening + interaction hints
//    over the recorded runs' surrogate — and forecast() — Theil-Sen
//    trend forecasting of future run scores with 80%/95% prediction
//    intervals. The latest forecast headline is kept in the model and
//    surfaces in insights() and digest().
//  - Publishing: publishToServer() stores the v5 model under
//    kv 'brain:model:v5', the workflow library under kv
//    'brain:workflows' (the key the server's /api/brain/workflows
//    endpoints serve), AND keeps the legacy kv 'brain:model:v4' model
//    written for older consumers. loadFromServer() prefers v5 and
//    falls back to v4.

export const BRAIN_MODEL_VERSION_V5 = 5;

/** The kv key the serialized v5 model is published under. */
export const BRAIN_MODEL_V5_KV_KEY = 'brain:model:v5';
/** The kv key the workflow library is published under (server /api/brain/workflows). */
export const BRAIN_WORKFLOWS_KV_KEY = 'brain:workflows';

/** The headline of the most recent forecast() call, kept in the model. */
export interface ForecastHeadline {
  /** Point forecast for the very next run. */
  nextPoint: number;
  lower80: number;
  upper80: number;
  lower95: number;
  upper95: number;
  /** Theil–Sen slope, score per step. */
  slopePerStep: number;
  /** Empirical probability the next run beats the best recorded score. */
  probBeatBest: number;
  /** Runs the forecast was fitted on. */
  basedOnPoints: number;
  note: string;
  computedAt: number;
}

export interface BrainModelV5 {
  version: typeof BRAIN_MODEL_VERSION_V5;
  trainedAt: number;
  /** The full v4 model (v3 core + PST + ensemble + guard + platforms + executions). */
  core: BrainModelV4;
  /** The versioned semantic workflow library (workflowLibrary.ts). */
  library: WorkflowLibrary;
  /** Headline of the latest forecast() (null until one is computed). */
  lastForecast: ForecastHeadline | null;
}

export type BrainModelAnyV5 =
  | BrainModel
  | BrainModelV2
  | BrainModelV3
  | BrainModelV4
  | BrainModelV5;

export function emptyBrainModelV5(): BrainModelV5 {
  return {
    version: BRAIN_MODEL_VERSION_V5,
    trainedAt: 0,
    core: emptyBrainModelV4(),
    library: createWorkflowLibrary(),
    lastForecast: null,
  };
}

export interface LearnV5Options extends LearnV4Options {
  /** Abstraction + semantic-mining options for the library filing. */
  semanticMining?: AbstractionOptions & FrequentSequenceOptions;
  /** Similarity needed for a mined pattern to become a new VERSION of an existing entry (default 0.6). */
  librarySimilarityThreshold?: number;
}

/** A semantic-level automation candidate: a mined semantic pattern, joined with its library entry when filed. */
export interface SemanticCandidate {
  /** Semantic-step signatures, in order. */
  sequence: string[];
  /** Traces containing the pattern. */
  support: number;
  supportRatio: number;
  /** Total occurrences across traces. */
  count: number;
  /** Ranking score (count * length, as in patterns.ts). */
  score: number;
  /** Hosts the pattern was observed on (union over containing traces). */
  platforms: string[];
  /** Library entry this pattern is filed as (null when not filed / below filing support). */
  entryId: string | null;
  /** The entry's current version (null when entryId is null). */
  entryVersion: number | null;
}

/** The full sensitivity report: tornado + Morris screening + interactions. */
export interface SensitivityReport {
  tornado: TornadoResult;
  morris: MorrisResult;
  interactions: InteractionResult;
}

/** One library entry as surfaced in insights (compact). */
export interface SemanticWorkflowSummary {
  id: string;
  name: string;
  /** Current version number. */
  version: number;
  /** Total versions recorded (the workflow's evolution depth). */
  versions: number;
  support: number;
  steps: string[];
  platforms: string[];
  canonical: boolean;
}

/** BrainInsights extended with the v5 semantic layer + forecast headline. */
export interface BrainInsightsV5 extends BrainInsights {
  /** Semantic workflows currently in the library. */
  librarySize: number;
  /** Top library entries (canonical first, then support), best first. */
  topSemanticWorkflows: SemanticWorkflowSummary[];
  /** Headline of the latest forecast for the supplied runs (null without runs). */
  forecastHeadline: ForecastHeadline | null;
}

export interface PublishResultV5 {
  modelKey: typeof BRAIN_MODEL_V5_KV_KEY;
  /** The legacy v4 model key, also written so older consumers keep working. */
  legacyModelKey: typeof BRAIN_MODEL_KV_KEY;
  workflowsKey: typeof BRAIN_WORKFLOWS_KV_KEY;
  healthKey: typeof BRAIN_HEALTH_KV_KEY;
  /** Workflows in the published library. */
  workflowCount: number;
  /** The health snapshot published (null when no evaluation exists). */
  health: BrainHealthSnapshot | null;
  /** The kv key drift is published under (written only when runs were provided). */
  driftKey: typeof BRAIN_DRIFT_KV_KEY;
  /** The drift explanation published (null when no runs were provided). */
  drift: DriftExplanation | null;
  publishedAt: number;
}

export class BrainV5 {
  private v4: BrainV4;
  private model5: BrainModelV5;

  constructor(model?: BrainModelV5) {
    this.model5 = model ?? emptyBrainModelV5();
    this.v4 = new BrainV4(this.model5.core);
  }

  /** The wrapped v4 facade (for interop with v4-only consumers). */
  get coreBrainV4(): BrainV4 {
    return this.v4;
  }

  /** The wrapped v3 facade. */
  get coreBrainV3(): BrainV3 {
    return this.v4.coreBrainV3;
  }

  /** The wrapped v2 facade. */
  get coreBrainV2(): BrainV2 {
    return this.v4.coreBrainV2;
  }

  /** The predictor configuration in force (owned by the v3 core). */
  getConfig(): BrainV3Config {
    return this.v4.getConfig();
  }

  /** Keep model5.core pointing at the v4 facade's CURRENT model object
   *  (v4 learn-type operations replace their model object). */
  private syncCore(): void {
    this.model5.core = this.v4.getModel();
  }

  private traces(): Trace[] {
    return this.model5.core.core.core.traces;
  }

  /** The v3 model object (proposal store + trust live there), by reference. */
  private model3(): BrainModelV3 {
    this.syncCore();
    return this.model5.core.core;
  }

  // -------------------------------------------------------------------------
  // v1 + v2 + v3 + v4 API — identical behaviour, delegated to the wrapped BrainV4
  // -------------------------------------------------------------------------

  suggestNextActions(context: Array<string | TraceEvent>, k = 3): NextActionPrediction[] {
    return this.v4.suggestNextActions(context, k);
  }

  getPatterns(): FrequentSequence[] {
    return this.v4.getPatterns();
  }

  analyzeRuns(runs: AlgorithmRun[], options: AnalyzeOptions = {}): RunAnalysis {
    return this.v4.analyzeRuns(runs, options);
  }

  analyzeRunsPro(runs: AlgorithmRun[], options: AnalyzeProOptions = {}): RunAnalysisPro {
    return this.v4.analyzeRunsPro(runs, options);
  }

  automationCandidates(options: AutomationOptions = {}, traces?: Trace[]): AutomationCandidate[] {
    return this.v4.automationCandidates(options, traces);
  }

  bottlenecks(limit = 5): WorkflowNodeStat[] {
    return this.v4.bottlenecks(limit);
  }

  loops(): LoopPattern[] {
    return this.v4.loops();
  }

  getRules(): AssociationRule[] {
    return this.v4.getRules();
  }

  getGraph(): WorkflowGraph {
    return this.v4.getGraph();
  }

  optimizeParams(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: OptimizeParamsOptions = {},
  ): HistoryOptimizeResult {
    return this.v4.optimizeParams(runs, space, opts);
  }

  setAIProvider(provider: BrainAIProvider | null): void {
    this.v4.setAIProvider(provider);
  }

  getAIProvider(): BrainAIProvider | null {
    return this.v4.getAIProvider();
  }

  async enhance(context: Array<string | TraceEvent>, k = 5): Promise<EnhanceResult> {
    return this.v4.enhance(context, k);
  }

  suggestSmart(
    context: Array<string | TraceEvent>,
    k = 3,
    options: SmartSuggestOptions = {},
  ): SmartSuggestion[] {
    return this.v4.suggestSmart(context, k, options);
  }

  predictNextTimed(
    context: Array<string | TraceEvent>,
    when: number | TemporalQuery,
    k = 3,
  ): TemporalPrediction[] {
    return this.v4.predictNextTimed(context, when, k);
  }

  expectedTimeToNext(fromAction: string, toAction?: string): GapStats | null {
    return this.v4.expectedTimeToNext(fromAction, toAction);
  }

  expectedSessionLength(partial: Trace) {
    return this.v4.expectedSessionLength(partial);
  }

  getRoutines(options: DetectRoutinesOptions = {}): Routine[] {
    return this.v4.getRoutines(options);
  }

  checkDeviations(
    sessions: Trace[],
    now?: number,
    options: DetectDeviationsOptions = {},
  ): DeviationAlert[] {
    return this.v4.checkDeviations(sessions, now, options);
  }

  planCompletion(
    currentSequence: Array<string | TraceEvent>,
    options: PlanOptions = {},
  ): WorkflowPlan[] {
    return this.v4.planCompletion(currentSequence, options);
  }

  completionNextStep(
    currentSequence: Array<string | TraceEvent>,
    options: PlanOptions = {},
  ): { action: string; source: 'plan' | 'suggest'; plan?: WorkflowPlan } | null {
    return this.v4.completionNextStep(currentSequence, options);
  }

  selfEvaluate(options: EvaluateOptions = {}): SelfEvaluationReport {
    return this.v4.selfEvaluate(options);
  }

  autoTune(options: AutoTuneOptions = {}): AutoTuneResult {
    const result = this.v4.autoTune(options);
    this.syncCore();
    return result;
  }

  applyDecay(
    now: number = Date.now(),
  ): { halfLifeDays: number; totalTokensBefore: number; totalTokensAfter: number } {
    return this.v4.applyDecay(now);
  }

  optimizeMulti(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: OptimizeMultiOptions = {},
  ): MultiObjectiveResult {
    return this.v4.optimizeMulti(runs, space, opts);
  }

  suggestExperiments(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    n = 3,
    opts: ExperimentOptions = {},
  ): ExperimentSuggestion[] {
    return this.v4.suggestExperiments(runs, space, n, opts);
  }

  explainDrift(runs: AlgorithmRun[], space?: ParamSpec[], opts: SegmentOptions = {}): DriftExplanation {
    return this.v4.explainDrift(runs, space, opts);
  }

  generateProposals(
    options: GenerateProposalsOptions & { automation?: AutomationOptions } = {},
  ): Proposal[] {
    return this.v4.generateProposals(options);
  }

  listProposals(state?: ProposalState): Proposal[] {
    return this.v4.listProposals(state);
  }

  getTrust(): Record<string, number> {
    return this.v4.getTrust();
  }

  recordFeedback(proposalId: string, decision: FeedbackDecision, now: number = Date.now()): Proposal {
    return this.v4.recordFeedback(proposalId, decision, now);
  }

  trainEnsemble(options: LearnWeightsOptions & { binCount?: number } = {}): EnsembleTrainingReport {
    return this.v4.trainEnsemble(options);
  }

  getEnsembleState(): EnsembleTrainingState | null {
    return this.v4.getEnsembleState();
  }

  suggestEnsemble(context: Array<string | TraceEvent>, when?: number, k = 5): EnsembleSuggestResult {
    return this.v4.suggestEnsemble(context, when, k);
  }

  pstPredict(context: string[], k = 3): PstPrediction[] {
    return this.v4.pstPredict(context, k);
  }

  scoreSession(session: Trace): SessionScore {
    return this.v4.scoreSession(session);
  }

  guardVerdict(session: Trace, options: AssessSessionOptions = {}): SessionAssessment {
    return this.v4.guardVerdict(session, options);
  }

  platformPredict(context: string[], platform: BrainPlatformId, k = 5): PlatformPrediction[] {
    return this.v4.platformPredict(context, platform, k);
  }

  platformReport(): PlatformBrainsReport {
    return this.v4.platformReport();
  }

  async executeProposal(
    proposalId: string,
    driver: ActionDriver,
    opts: ExecuteMacroOptions = {},
  ): Promise<ExecutionResult> {
    const result = await this.v4.executeProposal(proposalId, driver, opts);
    this.syncCore();
    return result;
  }

  listExecutions(): ExecutionResult[] {
    return this.v4.listExecutions();
  }

  healthSnapshot(): BrainHealthSnapshot | null {
    return this.v4.healthSnapshot();
  }

  // -------------------------------------------------------------------------
  // Training — v4 core + semantic library filing
  // -------------------------------------------------------------------------

  /**
   * Full (re)train: the v4 core learns exactly as before (proposals,
   * trust, evaluations and the execution journal are preserved by the
   * wrapped facades), then the traces' semantic workflows are filed
   * into the EXISTING library — a pattern similar enough to a known
   * entry becomes its next version, so retraining is how the library
   * records the user's workflows EVOLVING. Only maximal mined patterns
   * are filed (a pattern that is a contiguous part of a longer mined
   * pattern with at least the same support is the same workflow's
   * prefix, not a separate workflow).
   */
  learnFromTraces(traces: Trace[], options: LearnV5Options = {}): BrainModelV5 {
    const core = this.v4.learnFromTraces(traces, options);
    this.syncCore();
    this.fileMinedWorkflows(traces, options, core.trainedAt);
    this.model5.trainedAt = core.trainedAt;
    return this.getModel();
  }

  /**
   * Online update through the v4 core: the new sessions are absorbed
   * incrementally AND the v4 batch layers (suffix tree, platform
   * brains, session guard) are rebuilt from the v4 model's bounded
   * trace tail — see BrainV4.learnOnline. The workflow LIBRARY is NOT
   * re-filed by an online update (semantic mining is a batch
   * operation) — it refreshes on the next learnFromTraces().
   */
  learnOnline(
    newTraces: Trace[],
    now: number = Date.now(),
    options: LearnOnlineV4Options = {},
  ): BrainModelV5 {
    this.v4.learnOnline(newTraces, now, options);
    this.syncCore();
    this.model5.trainedAt = this.model5.core.trainedAt;
    return this.getModel();
  }

  /** Mine the maximal semantic patterns of a trace set (no filing). */
  private mineMaximalSemantic(
    traces: Trace[],
    options: LearnV5Options,
  ): Array<{ pattern: FrequentSequence; stepsPerTrace: SemanticStep[][] }> {
    const mining = options.semanticMining ?? {};
    const patterns = mineSemanticPatterns(traces, {
      minSupport: mining.minSupport ?? 2,
      minLength: mining.minLength ?? 2,
      maxLength: mining.maxLength ?? 6,
      limit: mining.limit ?? 50,
      ...mining,
    });
    const maximal = patterns.filter(
      (p) =>
        !patterns.some(
          (q) =>
            q !== p &&
            q.sequence.length > p.sequence.length &&
            q.support >= p.support &&
            containsSubsequence(q.sequence, p.sequence),
        ),
    );
    const stepsPerTrace = traces.map((t) => abstractTrace(t, mining));
    return maximal.map((pattern) => ({ pattern, stepsPerTrace }));
  }

  /** File the maximal mined semantic patterns of `traces` into the library. */
  private fileMinedWorkflows(traces: Trace[], options: LearnV5Options, now: number): void {
    const mined = this.mineMaximalSemantic(traces, options);
    let library = this.model5.library;
    for (const { pattern, stepsPerTrace } of mined) {
      const provenance = patternProvenance(traces, stepsPerTrace, pattern.sequence);
      const result = addMinedSequence(
        library,
        pattern,
        {
          rawPattern: provenance.rawPattern,
          platforms: provenance.platforms,
          traceIds: provenance.traceIds,
        },
        { now, similarityThreshold: options.librarySimilarityThreshold },
      );
      library = result.library;
    }
    this.model5.library = library;
  }

  // -------------------------------------------------------------------------
  // Semantic layer — candidates, library access, diff
  // -------------------------------------------------------------------------

  /**
   * Semantic-level automation candidates over the CURRENT traces: the
   * maximal mined semantic patterns (host-free signatures), each joined
   * with the library entry it is filed as (id + current version) when
   * one matches its steps exactly.
   */
  abstractWorkflows(options: LearnV5Options = {}): SemanticCandidate[] {
    const traces = this.traces();
    if (traces.length === 0) return [];
    const mined = this.mineMaximalSemantic(traces, options);
    return mined.map(({ pattern, stepsPerTrace }) => {
      const provenance = patternProvenance(traces, stepsPerTrace, pattern.sequence);
      const entry = this.model5.library.entries.find(
        (e) =>
          e.semanticSteps.length === pattern.sequence.length &&
          e.semanticSteps.every((s, i) => s === pattern.sequence[i]),
      );
      return {
        sequence: pattern.sequence,
        support: pattern.support,
        supportRatio: pattern.supportRatio,
        count: pattern.count,
        score: pattern.count * pattern.sequence.length,
        platforms: provenance.platforms,
        entryId: entry ? entry.id : null,
        entryVersion: entry ? entry.versions[entry.versions.length - 1]?.version ?? null : null,
      };
    });
  }

  /** The versioned workflow library (deep copy — mutating it changes nothing). */
  getWorkflowLibrary(): WorkflowLibrary {
    return JSON.parse(JSON.stringify(this.model5.library)) as WorkflowLibrary;
  }

  /** Ranked library entries (canonical first, then support). */
  listWorkflows(): WorkflowEntry[] {
    return rankWorkflows(this.getWorkflowLibrary());
  }

  /** One library entry by id (undefined when unknown). */
  getWorkflow(id: string): WorkflowEntry | undefined {
    const entry = getWorkflowEntry(this.model5.library, id);
    return entry ? (JSON.parse(JSON.stringify(entry)) as WorkflowEntry) : undefined;
  }

  /** Step-level diff between two versions of one library entry. */
  workflowDiff(id: string, versionA: number, versionB: number): WorkflowVersionDiff {
    return diffWorkflowVersions(this.model5.library, id, versionA, versionB);
  }

  /**
   * Build decision-layer macro proposals from the LIBRARY: each entry's
   * current version becomes a proposal whose steps are the SEMANTIC
   * signatures, with the same confidence / risk / trust machinery as
   * raw proposals (decisions.ts). Evidence is stamped with its library
   * provenance (`workflow-library:<id>@v<version>`). Generated proposals
   * are persisted into the shared proposal store — already-decided ones
   * keep their state, exactly as in generateProposals().
   */
  generateSemanticProposals(options: GenerateProposalsOptions = {}): Proposal[] {
    const m3 = this.model3();
    const traceCount = this.traces().length;
    const entries = rankWorkflows(this.model5.library);
    const candidates: AutomationCandidate[] = entries.map((e) => ({
      steps: e.semanticSteps,
      length: e.semanticSteps.length,
      frequency: e.support,
      support: e.support,
      supportRatio: traceCount > 0 ? e.support / traceCount : 0,
      score: e.support * e.semanticSteps.length,
    }));
    const generated = generateProposalList(
      { candidates },
      { ...options, trust: m3.trust },
    );
    const entryBySteps = new Map(entries.map((e) => [JSON.stringify(e.semanticSteps), e]));
    for (const p of generated) {
      const entry = entryBySteps.get(JSON.stringify(p.steps));
      if (entry) {
        p.evidence = {
          ...p.evidence,
          source: `workflow-library:${entry.id}@v${entry.versions[entry.versions.length - 1]?.version ?? 1}`,
        };
      }
    }
    const byId = new Map(m3.proposals.map((p) => [p.id, p]));
    for (const p of generated) {
      const existing = byId.get(p.id);
      if (!existing || existing.state === 'proposed') byId.set(p.id, p);
    }
    m3.proposals = [...byId.values()];
    this.syncCore();
    return generated;
  }

  // -------------------------------------------------------------------------
  // Optimizer explainability (explain.ts) — sensitivity + forecasting
  // -------------------------------------------------------------------------

  /**
   * Why the optimizer believes what it believes about these runs:
   * one-at-a-time tornado ranking (surrogate sweep swings), Morris-lite
   * screening (mu-star / sigma per parameter), and interaction hints.
   * Throws (RangeError from explain.ts) when the runs carry no usable
   * parameter/score data — the error is the documented signal.
   */
  sensitivity(
    runs: AlgorithmRun[],
    space: ParamSpec[],
    opts: SensitivityOptions = {},
  ): SensitivityReport {
    const records = runs.map((r) => ({ params: r.params, score: r.score }));
    return {
      tornado: oneAtATime(records, space, opts),
      morris: elementaryEffects(records, space, opts),
      interactions: interactionHints(records, space, opts),
    };
  }

  /**
   * Forecast future run scores (Theil–Sen trend, MAD prediction
   * intervals that widen with the horizon). The headline (next step) is
   * persisted into the model and surfaces in insights()/digest().
   */
  forecast(runs: AlgorithmRun[], horizon = 5, opts: ForecastOptions = {}): ForecastResult {
    const result = forecastRuns(
      runs.map((r) => ({ params: r.params, score: r.score, timestamp: r.timestamp })),
      horizon,
      opts,
    );
    const next = result.forecasts[0];
    if (next) {
      this.model5.lastForecast = {
        nextPoint: next.point,
        lower80: next.lower80,
        upper80: next.upper80,
        lower95: next.lower95,
        upper95: next.upper95,
        slopePerStep: result.slopePerStep,
        probBeatBest: next.probBeatBest,
        basedOnPoints: result.basedOnPoints,
        note: result.note,
        computedAt: Date.now(),
      };
    }
    return result;
  }

  /** The persisted forecast headline (null until forecast() ran or runs were supplied to insights()). */
  getForecastHeadline(): ForecastHeadline | null {
    return this.model5.lastForecast ? { ...this.model5.lastForecast } : null;
  }

  // -------------------------------------------------------------------------
  // Insights + digest — extended with the semantic layer
  // -------------------------------------------------------------------------

  /**
   * The v4 insights aggregate, extended: library size, the top semantic
   * workflows, and — when `runs` are supplied — a fresh forecast
   * headline for them (also persisted as the model's last forecast).
   */
  insights(runs: AlgorithmRun[] = [], options: AnalyzeProOptions = {}): BrainInsightsV5 {
    const base = this.v4.insights(runs, options);
    let forecastHeadline = this.model5.lastForecast;
    if (runs.length >= 2) {
      try {
        const result = forecastRuns(
          runs.map((r) => ({ params: r.params, score: r.score, timestamp: r.timestamp })),
          1,
        );
        const next = result.forecasts[0];
        if (next) {
          forecastHeadline = {
            nextPoint: next.point,
            lower80: next.lower80,
            upper80: next.upper80,
            lower95: next.lower95,
            upper95: next.upper95,
            slopePerStep: result.slopePerStep,
            probBeatBest: next.probBeatBest,
            basedOnPoints: result.basedOnPoints,
            note: result.note,
            computedAt: Date.now(),
          };
          this.model5.lastForecast = forecastHeadline;
        }
      } catch {
        // Fewer than two finite scores etc. — the headline stays as it was.
      }
    }
    const topSemanticWorkflows: SemanticWorkflowSummary[] = rankWorkflows(this.model5.library)
      .slice(0, 5)
      .map((e) => ({
        id: e.id,
        name: e.name,
        version: e.versions[e.versions.length - 1]?.version ?? 1,
        versions: e.versions.length,
        support: e.support,
        steps: [...e.semanticSteps],
        platforms: [...e.platforms],
        canonical: e.canonical,
      }));
    return {
      ...base,
      librarySize: this.model5.library.entries.length,
      topSemanticWorkflows,
      forecastHeadline: forecastHeadline ? { ...forecastHeadline } : null,
    };
  }

  /**
   * The v4 deterministic digest, extended with the library size, the
   * top semantic workflow and the latest forecast headline (when runs
   * are supplied via options or a forecast was computed before).
   */
  digest(previous: InsightsDigest | null = null, options: DigestOptions = {}): InsightsDigest {
    const now = options.now ?? Date.now();
    const ins = this.insights(options.runs ?? []);
    const top = ins.topSemanticWorkflows[0] ?? null;
    const fh = ins.forecastHeadline;
    return buildDigest(
      {
        insights: ins,
        executions: this.v4.listExecutions(),
        anomalies: options.anomalies,
        routinesKept: options.routinesKept,
        routinesMissed: options.routinesMissed,
        period: this.model5.trainedAt > 0 ? { from: this.model5.trainedAt, to: now } : null,
        now,
        librarySize: ins.librarySize,
        topSemanticWorkflow: top ? `${top.name} — ${top.steps.join(' → ')}` : null,
        forecast: fh
          ? { point: fh.nextPoint, lower95: fh.lower95, upper95: fh.upper95, slopePerStep: fh.slopePerStep }
          : null,
      },
      previous,
    );
  }

  // -------------------------------------------------------------------------
  // Server publishing — v5 model + workflow library (+ legacy v4 model)
  // -------------------------------------------------------------------------

  /**
   * Publish the brain to the user's own server: the serialized v5
   * model under kv 'brain:model:v5', the workflow library under kv
   * 'brain:workflows' (served by /api/brain/workflows), the v4 core
   * model under the legacy kv 'brain:model:v4' (older consumers keep
   * working), and the latest self-eval health under kv 'brain:health'.
   * When `options.runs` is provided, explainDrift(runs) is also
   * published under kv 'brain:drift' — GET /api/brain/insights prefers
   * it over its own drift port and marks it driftSource: 'brain'.
   * Without runs, publishing behaves exactly as before.
   */
  async publishToServer(
    client: BrainServerClient,
    options: PublishOptions = {},
  ): Promise<PublishResultV5> {
    await client.put(BRAIN_MODEL_V5_KV_KEY, this.toModel());
    await client.put(BRAIN_MODEL_KV_KEY, this.v4.toModel());
    await client.put(BRAIN_WORKFLOWS_KV_KEY, this.getWorkflowLibrary());
    const health = this.healthSnapshot();
    if (health) await client.put(BRAIN_HEALTH_KV_KEY, health);
    let drift: DriftExplanation | null = null;
    if (options.runs) {
      drift = this.explainDrift(options.runs);
      await client.put(BRAIN_DRIFT_KV_KEY, drift);
    }
    return {
      modelKey: BRAIN_MODEL_V5_KV_KEY,
      legacyModelKey: BRAIN_MODEL_KV_KEY,
      workflowsKey: BRAIN_WORKFLOWS_KV_KEY,
      healthKey: BRAIN_HEALTH_KV_KEY,
      workflowCount: this.model5.library.entries.length,
      health,
      driftKey: BRAIN_DRIFT_KV_KEY,
      drift,
      publishedAt: Date.now(),
    };
  }

  /**
   * Load a published brain back from the server: prefers the v5 model
   * (kv 'brain:model:v5'), falls back to the v4 model (kv
   * 'brain:model:v4', upgraded through the normal path). When the v5
   * model is absent but a published library exists under kv
   * 'brain:workflows', it is merged into the loaded brain. Returns a
   * NEW BrainV5; this instance is not mutated. Null when nothing is
   * stored under either model key.
   */
  async loadFromServer(client: BrainServerClient): Promise<BrainV5 | null> {
    const raw5 = await client.get(BRAIN_MODEL_V5_KV_KEY);
    if (raw5 && typeof raw5 === 'object') {
      return BrainV5.fromModel(raw5 as BrainModelAnyV5);
    }
    const raw4 = await client.get(BRAIN_MODEL_KV_KEY);
    if (raw4 && typeof raw4 === 'object') {
      const brain = BrainV5.fromModel(raw4 as BrainModelAnyV5);
      const rawLib = await client.get(BRAIN_WORKFLOWS_KV_KEY);
      if (rawLib && typeof rawLib === 'object' && Array.isArray((rawLib as WorkflowLibrary).entries)) {
        brain.model5.library = rawLib as WorkflowLibrary;
      }
      return brain;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Serialization — version 5, with v1/v2/v3/v4 upgrade paths
  // -------------------------------------------------------------------------

  /** The full v5 model. */
  getModel(): BrainModelV5 {
    this.syncCore();
    return this.model5;
  }

  /** Serialize the v5 model to a JSON string (store it anywhere). */
  toJSON(): string {
    this.syncCore();
    return JSON.stringify(this.model5);
  }

  /** Serialize the v5 model to a plain object (deep copy). */
  toModel(): BrainModelV5 {
    this.syncCore();
    return JSON.parse(JSON.stringify(this.model5)) as BrainModelV5;
  }

  static fromJSON(json: string): BrainV5 {
    return BrainV5.fromModel(JSON.parse(json) as BrainModelAnyV5);
  }

  /**
   * Load a v5 model — or UPGRADE a v1/v2/v3/v4 model: the older model
   * is first upgraded through BrainV4.fromModel (all history
   * preserved), then the workflow library is built from the traces the
   * core retained (mined + filed exactly as in learnFromTraces) — an
   * upgraded brain is immediately fully functional; only the forecast
   * headline starts empty.
   */
  static fromModel(model: BrainModelAnyV5): BrainV5 {
    if (!model) throw new Error('Unsupported brain model (version unknown)');
    if (model.version === BRAIN_MODEL_VERSION_V5) {
      const m5 = model as BrainModelV5;
      if (!m5.core || !m5.library || !Array.isArray(m5.library.entries)) {
        throw new Error('Invalid brain model v5 (missing core/library)');
      }
      return new BrainV5(m5);
    }
    if (
      model.version === BRAIN_MODEL_VERSION_V4 ||
      model.version === BRAIN_MODEL_VERSION_V3 ||
      model.version === BRAIN_MODEL_VERSION_V2 ||
      model.version === BRAIN_MODEL_VERSION
    ) {
      const v4 = BrainV4.fromModel(model as BrainModelAnyV4);
      const core = v4.getModel();
      const upgraded = emptyBrainModelV5();
      upgraded.trainedAt = core.trainedAt;
      upgraded.core = core;
      const brain = new BrainV5(upgraded);
      const traces = core.core.core.traces;
      if (traces.length > 0) {
        brain.fileMinedWorkflows(traces, {}, core.trainedAt);
      }
      return brain;
    }
    const version = (model as { version?: unknown }).version;
    throw new Error(`Unsupported brain model (version ${String(version ?? 'unknown')})`);
  }
}

// ---------------------------------------------------------------------------
// BrainV5 helpers — semantic pattern provenance over abstracted traces
// ---------------------------------------------------------------------------

/** True when `needle` occurs as a contiguous run inside `haystack`. */
function containsSubsequence(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (needle.every((s, j) => haystack[i + j] === s)) return true;
  }
  return false;
}

/**
 * Provenance of a mined semantic pattern: the hosts of its matched
 * steps across every containing trace (first-seen order), a
 * representative raw action-key pattern (from the first containing
 * trace), and the containing traces' session ids when recorded.
 */
function patternProvenance(
  traces: Trace[],
  stepsPerTrace: SemanticStep[][],
  sequence: string[],
): { platforms: string[]; rawPattern: string[]; traceIds: string[] } {
  const platforms: string[] = [];
  const traceIds: string[] = [];
  let rawPattern: string[] = [];
  for (let ti = 0; ti < traces.length; ti++) {
    const steps = stepsPerTrace[ti];
    const signatures = steps.map((s) => s.signature);
    // Find the first contiguous occurrence of the pattern in this trace.
    let start = -1;
    for (let i = 0; i + sequence.length <= signatures.length; i++) {
      if (sequence.every((s, j) => signatures[i + j] === s)) {
        start = i;
        break;
      }
    }
    if (start < 0) continue;
    const matched = steps.slice(start, start + sequence.length);
    for (const step of matched) {
      if (step.host && !platforms.includes(step.host)) platforms.push(step.host);
    }
    if (rawPattern.length === 0) rawPattern = matched.flatMap((s) => s.rawKeys);
    const sid = traces[ti].find((e) => e.sessionId)?.sessionId;
    if (sid && !traceIds.includes(sid)) traceIds.push(sid);
  }
  return { platforms, rawPattern, traceIds };
}
