/**
 * publish-drift.test.ts — publishToServer's optional drift publish
 * (Brain v5-completion item 3, facade half).
 *
 * publishToServer(client, { runs }) additionally publishes
 * explainDrift(runs) under kv 'brain:drift' — the payload
 * GET /api/brain/insights prefers over its own mean-shift port
 * (driftSource: 'brain'). Without runs, publishing is byte-for-byte
 * the old behavior: no drift key is written.
 */
import { describe, expect, it } from 'vitest';
import {
  BrainV4,
  BrainV5,
  type AlgorithmRun,
  type BrainServerClient,
} from '../brain.js';

function memoryClient(): BrainServerClient & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    async get(key: string) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key: string, value: unknown) {
      store.set(key, JSON.parse(JSON.stringify(value)) as unknown);
    },
  };
}

/** The established drift corpus: level shift at index 12, param x jumps 1 -> 9. */
const driftRuns = (): AlgorithmRun[] => [
  ...Array.from({ length: 12 }, (_, i) => ({
    params: { x: 1 },
    score: 10 + (i % 3) * 0.1,
    timestamp: 1_700_000_000_000 + i * 1000,
  })),
  ...Array.from({ length: 8 }, (_, i) => ({
    params: { x: 9 },
    score: 5 + (i % 3) * 0.1,
    timestamp: 1_700_000_100_000 + i * 1000,
  })),
];

describe('publishToServer drift publish (BrainV4)', () => {
  it('writes brain:drift with the explainDrift payload when runs are provided', async () => {
    const brain = new BrainV4();
    const client = memoryClient();
    const result = await brain.publishToServer(client, { runs: driftRuns() });
    expect(result.driftKey).toBe('brain:drift');
    expect(result.drift).not.toBeNull();
    expect(result.drift?.primarySuspect).toBe('x');
    expect(result.drift?.segmentation.changePoints.length).toBeGreaterThanOrEqual(1);
    expect(result.drift?.segmentation.changePoints[0]).toBeGreaterThanOrEqual(9);
    expect(result.drift?.segmentation.changePoints[0]).toBeLessThanOrEqual(15);
    // The stored payload is exactly what the result reports.
    expect(client.store.get('brain:drift')).toEqual(JSON.parse(JSON.stringify(result.drift)));
  });

  it('without runs, no drift key is written (previous behavior unchanged)', async () => {
    const brain = new BrainV4();
    const client = memoryClient();
    const result = await brain.publishToServer(client);
    expect(result.drift).toBeNull();
    expect(result.driftKey).toBe('brain:drift');
    expect(client.store.has('brain:drift')).toBe(false);
    expect(client.store.has('brain:model:v4')).toBe(true);
  });
});

describe('publishToServer drift publish (BrainV5)', () => {
  it('writes brain:drift alongside the v5 model, workflows and health keys', async () => {
    const brain = new BrainV5();
    const client = memoryClient();
    const result = await brain.publishToServer(client, { runs: driftRuns() });
    expect(result.driftKey).toBe('brain:drift');
    expect(result.drift?.primarySuspect).toBe('x');
    const stored = client.store.get('brain:drift') as { primarySuspect?: string } | undefined;
    expect(stored?.primarySuspect).toBe('x');
    expect(client.store.has('brain:model:v5')).toBe(true);
    expect(client.store.has('brain:workflows')).toBe(true);
  });

  it('without runs, BrainV5 publishing stays exactly as before', async () => {
    const brain = new BrainV5();
    const client = memoryClient();
    const result = await brain.publishToServer(client);
    expect(result.drift).toBeNull();
    expect(client.store.has('brain:drift')).toBe(false);
  });
});
