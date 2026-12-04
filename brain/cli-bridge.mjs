#!/usr/bin/env node
/**
 * cli-bridge.mjs — the TRUE-brain bridge for poolctl.
 *
 * poolctl (cli/poolctl.mjs) is a zero-dependency plain-JS tool and
 * cannot import the brain's TypeScript sources. This bridge closes
 * that gap WITHOUT re-implementing anything: it imports the COMPILED
 * brain library (brain/dist, produced by `npm --prefix brain run
 * build`) and delegates to the real explain.ts functions —
 * oneAtATime / elementaryEffects / interactionHints for sensitivity
 * and forecastRuns for forecasting. poolctl prefers this bridge and
 * falls back to its built-in ports only when brain/dist is missing
 * or the bridge fails; its JSON output says which engine answered
 * (`implementation: 'brain-library' | 'cli-port'`).
 *
 * Protocol: ONE JSON object on stdin, ONE JSON object on stdout.
 *
 *   In : { "command": "sensitivity", "runs": [{ "params": {...}, "score": n }, ...],
 *          "space": [{ "name": "x", "type": "number" }, ...] }
 *   Out: { "ok": true, "tornado": {...}, "morris": {...}, "interactions": {...} }
 *
 *   In : { "command": "forecast", "runs": [{ "params": {...}, "score": n, "timestamp": ms }, ...],
 *          "horizon": 5 }
 *   Out: { "ok": true, "forecast": { "forecasts": [...], "slopePerStep": n, ... } }
 *
 *   Any failure: { "ok": false, "error": "<message>" } on stdout, exit code 1.
 */
import { readFileSync } from 'node:fs';
import {
  elementaryEffects,
  forecastRuns,
  interactionHints,
  oneAtATime,
} from './dist/explain.js';

function fail(message) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(message) }) + '\n');
  process.exit(1);
}

let request;
try {
  const raw = readFileSync(0, 'utf8');
  request = JSON.parse(raw);
} catch (err) {
  fail(`cli-bridge: cannot parse stdin JSON (${err.message})`);
}

try {
  if (request.command === 'sensitivity') {
    const runs = (request.runs ?? []).map((r) => ({ params: r.params ?? {}, score: r.score }));
    const space = request.space ?? [];
    const opts = request.options ?? {};
    process.stdout.write(
      JSON.stringify({
        ok: true,
        tornado: oneAtATime(runs, space, opts),
        morris: elementaryEffects(runs, space, opts),
        interactions: interactionHints(runs, space, opts),
      }) + '\n',
    );
  } else if (request.command === 'forecast') {
    const runs = (request.runs ?? []).map((r) => ({
      params: r.params ?? {},
      score: r.score,
      timestamp: r.timestamp,
    }));
    const horizon = request.horizon ?? 5;
    process.stdout.write(
      JSON.stringify({ ok: true, forecast: forecastRuns(runs, horizon, request.options ?? {}) }) +
        '\n',
    );
  } else {
    fail(`cli-bridge: unknown command ${JSON.stringify(request.command)} (want "sensitivity" | "forecast")`);
  }
} catch (err) {
  fail(err && err.message ? err.message : err);
}
