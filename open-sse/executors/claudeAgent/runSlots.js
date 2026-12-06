const MAX_RUNS_PER_CONNECTION = 4;
const MAX_CONCURRENT_RUNS = 8;

let totalRunning = 0;
const runningByConnection = new Map();
const runWaiters = [];

export function canStartRun(connectionId) {
  if (totalRunning >= MAX_CONCURRENT_RUNS) return false;
  return (runningByConnection.get(connectionId) ?? 0) < MAX_RUNS_PER_CONNECTION;
}

export function beginRun(connectionId) {
  totalRunning += 1;
  runningByConnection.set(connectionId, (runningByConnection.get(connectionId) ?? 0) + 1);
}

export function endRun(connectionId) {
  totalRunning -= 1;
  const used = (runningByConnection.get(connectionId) ?? 1) - 1;
  if (used > 0) runningByConnection.set(connectionId, used);
  else runningByConnection.delete(connectionId);
  for (;;) {
    const index = runWaiters.findIndex((waiter) => canStartRun(waiter.connectionId));
    if (index === -1) break;
    const [waiter] = runWaiters.splice(index, 1);
    waiter.detach();
    beginRun(waiter.connectionId);
    waiter.resolve(() => endRun(waiter.connectionId));
  }
}

export function abortError() {
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}

export function acquireRunSlot(connectionId, signal) {
  if (signal?.aborted) throw abortError();
  if (canStartRun(connectionId)) {
    beginRun(connectionId);
    return () => endRun(connectionId);
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      connectionId,
      resolve,
      detach: () => signal?.removeEventListener("abort", onAbort),
    };
    function onAbort() {
      const index = runWaiters.indexOf(waiter);
      if (index >= 0) {
        runWaiters.splice(index, 1);
        reject(abortError());
      }
    }
    runWaiters.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function runningCounts() {
  return {
    total: totalRunning,
    perConnection: Object.fromEntries(runningByConnection),
    queued: runWaiters.length,
  };
}

