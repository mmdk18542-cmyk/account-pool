// Account Pool — background DRIVER RUNTIME (MV3 service-worker module).
//
// Orchestrates live macro replay: it takes an APPROVED brain proposal,
// creates the execution run on the user's own server (which re-checks the
// gates and journals the run), injects content/driver.js into the tab the
// user picked, and runs a faithful port of the brain executor's semantics
// (brain/src/executor.ts) in the background: steps strictly in order, one
// at a time, postcondition verification of the observed action key,
// retries only for driver-reported transient failures, cooperative stop
// between steps, and a complete journal appended to the server as it goes.
//
// Gates (checked client-side AND by the server — defense in depth):
//   1. The driver must be enabled in Options and an API token configured.
//   2. The proposal's state must be exactly 'approved'.
//   3. Elevated-risk proposals need confirmElevated === true, which the
//      popup only sends after the user ticked the explicit confirm box.
//   4. Nothing runs without the user pressing Run in the popup — this
//      module exposes no autostart path of any kind.

const DRV_KEY = 'drvState';
const DRIVER_FILE = 'content/driver.js';

const idleState = () => ({
  status: 'idle', // idle | running | done
  runId: null,
  proposalId: null,
  tabId: null,
  stepIndex: 0,
  totalSteps: 0,
  currentAction: null,
  finalStatus: null,
  error: null,
  startedAt: null,
});

export function createDriverRuntime({ apiGet, apiPost, getSettings }) {
  let stopToken = null; // { stopped: boolean } for the active run
  let runningPromise = null;

  // ------------------------------------------------------------ state
  async function getState() {
    const { [DRV_KEY]: s } = await chrome.storage.session.get({ [DRV_KEY]: null });
    return s || idleState();
  }
  async function setState(patch) {
    const next = { ...(await getState()), ...patch };
    await chrome.storage.session.set({ [DRV_KEY]: next });
    chrome.runtime.sendMessage({ type: 'DRV_STATE', state: next }).catch(() => {});
    return next;
  }

  // ------------------------------------------------------------ content driver plumbing
  async function injectDriver(tabId) {
    await chrome.scripting.executeScript({ target: { tabId }, files: [DRIVER_FILE] });
  }
  async function badge(tabId, action, text) {
    await chrome.tabs.sendMessage(tabId, { type: 'DRIVER_BADGE', action, text }).catch(() => {});
  }
  async function performViaContent(tabId, step) {
    try {
      const r = await chrome.tabs.sendMessage(tabId, { type: 'DRIVER_PERFORM', step });
      if (!r || typeof r !== 'object') return { ok: false, transient: false, detail: 'driver returned no result' };
      return r;
    } catch (e) {
      return { ok: false, transient: false, detail: `driver unreachable: ${e?.message || e}` };
    }
  }
  function stepKindOf(step) {
    const key = typeof step === 'string' ? step : String(step?.key || step?.action || '');
    const at = key.indexOf('@');
    return (at >= 0 ? key.slice(0, at) : key).trim().toLowerCase();
  }
  function stepKeyOf(step) {
    return typeof step === 'string' ? step : String(step?.key || step?.action || '');
  }
  function waitForLoad(tabId, timeoutMs = 12000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; chrome.tabs.onUpdated.removeListener(onUpd); resolve(); } };
      const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
      chrome.tabs.onUpdated.addListener(onUpd);
      chrome.tabs.get(tabId).then((t) => { if (t?.status === 'complete') finish(); }).catch(() => {});
      setTimeout(finish, timeoutMs);
    });
  }

  // ------------------------------------------------------------ journal -> server
  async function appendStep(runId, entry) {
    // The server is the journal of record; a failed append is logged but
    // does not kill the run (same policy as recorder trace posting).
    await apiPost(`/api/brain/executions/${encodeURIComponent(runId)}/steps`, { step: entry })
      .catch((e) => console.warn('[account-pool driver] journal append failed', e));
  }
  async function finishRun(runId, status) {
    await apiPost(`/api/brain/executions/${encodeURIComponent(runId)}/finish`, { status })
      .catch((e) => console.warn('[account-pool driver] finish failed', e));
  }

  // ------------------------------------------------------------ executor port
  // Port of brain/src/executor.ts executeMacro(): same gates (already
  // re-checked in startMacro), same journal shape, same halt semantics —
  // mismatch under the default 'abort' policy aborts; a plain driver
  // failure fails the run and skips the rest; stop is checked between
  // steps, never mid-step.
  async function executeLoop({ proposal, runId, tabId, token }) {
    const steps = proposal.steps || [];
    const maxRetries = 0; // brain default; the content driver already polls for elements
    const journal = [];
    let failedStep;
    let runStatus = 'completed';

    const markRemaining = async (from, status, detail) => {
      for (let j = from; j < steps.length; j++) {
        const t = Date.now();
        const entry = { stepIndex: j, action: stepKeyOf(steps[j]), startedAt: t, endedAt: t, attempts: 0, status, detail };
        journal.push(entry);
        await appendStep(runId, entry);
      }
    };

    try {
      for (let i = 0; i < steps.length; i++) {
        if (token.stopped) {
          await markRemaining(i, 'aborted', 'stopped before execution');
          runStatus = 'aborted';
          break;
        }
        const step = steps[i];
        const stepKey = stepKeyOf(step);
        await setState({ stepIndex: i, currentAction: stepKey });
        await badge(tabId, 'show', `▶ Account Pool macro running — step ${i + 1}/${steps.length}: ${stepKey}`);

        const startedAt = Date.now();
        let attempts = 0;
        let stepStatus = 'done';
        let stepDetail;
        let haltMode = null; // 'fail' | 'abort' | null (keep going — unused with abort policy)

        for (;;) {
          attempts += 1;
          const result = await performViaContent(tabId, step);
          if (!result.ok) {
            if (result.transient === true && attempts <= maxRetries) continue;
            stepStatus = 'failed';
            stepDetail = result.detail ?? 'driver reported failure';
            haltMode = 'fail';
            break;
          }
          if (result.observedActionKey !== undefined && result.observedActionKey !== stepKey) {
            stepStatus = 'failed';
            stepDetail = `postcondition mismatch: expected '${stepKey}', observed '${result.observedActionKey}'`;
            haltMode = 'abort'; // default mismatch policy
            break;
          }
          stepDetail = result.detail;
          break;
        }

        const entry = {
          stepIndex: i, action: stepKey, startedAt, endedAt: Date.now(), attempts, status: stepStatus,
          ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
        };
        journal.push(entry);
        await appendStep(runId, entry);

        // A navigation unloads the content driver: wait for the new page,
        // re-inject, and restore the badge before the next step.
        const kind = stepKindOf(step);
        if (stepStatus === 'done' && (kind === 'open' || kind === 'navigation' || kind === 'navigate')) {
          await waitForLoad(tabId);
          await injectDriver(tabId).catch(() => {});
          await badge(tabId, 'show', `▶ Account Pool macro running — step ${i + 1}/${steps.length} done`);
        }

        if (stepStatus === 'failed') {
          if (failedStep === undefined) failedStep = i;
          if (haltMode === 'abort') {
            await markRemaining(i + 1, 'aborted', 'not reached: run aborted on postcondition mismatch');
            runStatus = 'aborted';
          } else {
            await markRemaining(i + 1, 'skipped', 'not reached: run halted');
            runStatus = 'failed';
          }
          break;
        }
      }
    } catch (e) {
      runStatus = 'failed';
      await setState({ error: String(e?.message || e) });
    }

    await finishRun(runId, runStatus);
    await badge(tabId, 'finish', `Account Pool macro ${runStatus} — ${journal.filter((e) => e.status === 'done').length}/${steps.length} steps done`);
    await setState({
      status: 'done', finalStatus: runStatus, currentAction: null,
      stepIndex: steps.length, error: (await getState()).error || null,
    });
    return { status: runStatus, journal, failedStep };
  }

  // ------------------------------------------------------------ public API
  async function listProposals() {
    const r = await apiGet('/api/brain/proposals');
    return Array.isArray(r) ? r : (r?.proposals || []);
  }

  async function startMacro(proposalId, { confirmElevated = false } = {}) {
    try {
      const settings = await getSettings();
      if (settings.driverEnabled === false) throw new Error('The macro driver is disabled in extension Options.');
      if (!settings.apiToken) throw new Error('Configure your API token in extension Options before running macros.');
      const st = await getState();
      if (st.status === 'running') throw new Error('A macro is already running — stop it first.');

      // Fresh copy from the server: the popup's list is never trusted
      // for gate decisions.
      const proposals = await listProposals();
      const proposal = proposals.find((p) => String(p.id) === String(proposalId));
      if (!proposal) throw new Error(`Macro not found on the server: ${proposalId}`);
      if (proposal.state !== 'approved') {
        throw new Error(`Macro is not approved (state: ${proposal.state}). Only approved macros can run.`);
      }
      const elevated = proposal.risk === 'elevated' || proposal.requiresApproval === true;
      if (elevated && confirmElevated !== true) {
        throw new Error('Elevated-risk macro: tick the explicit confirm checkbox in the popup first.');
      }

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('No active tab to run the macro in.');

      // The server re-checks every gate (unknown -> 404, not approved ->
      // 409, elevated without confirm -> 403) and opens the journal.
      const run = await apiPost('/api/brain/executions', { proposalId: proposal.id, confirmElevated: !!confirmElevated });
      const runId = run?.id ?? run?.run?.id ?? run?.execution?.id;
      if (!runId) throw new Error('Backend did not return an execution id.');

      stopToken = { stopped: false };
      await setState({
        ...idleState(),
        status: 'running', runId, proposalId: proposal.id, tabId: tab.id,
        totalSteps: (proposal.steps || []).length, startedAt: Date.now(),
      });
      await injectDriver(tab.id);
      await badge(tab.id, 'show', `▶ Account Pool macro running — ${proposal.id}`);

      runningPromise = executeLoop({ proposal, runId, tabId: tab.id, token: stopToken })
        .catch(async (e) => {
          await finishRun(runId, 'failed').catch(() => {});
          await setState({ status: 'done', finalStatus: 'failed', error: String(e?.message || e), currentAction: null });
        });
      return { ok: true, runId };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  async function stop() {
    const st = await getState();
    if (stopToken) stopToken.stopped = true;
    if (st.tabId != null) {
      await chrome.tabs.sendMessage(st.tabId, { type: 'DRIVER_SET_STOP', stopped: true }).catch(() => {});
      await badge(st.tabId, 'show', '▶ Account Pool macro — stopping…');
    }
    return getState();
  }

  // If the target tab closes mid-run, stop between steps (the next
  // perform() will fail as unreachable and the run ends 'failed').
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    const st = await getState();
    if (st.status === 'running' && st.tabId === tabId && stopToken) stopToken.stopped = true;
  });

  return { getState, listProposals, startMacro, stop };
}
