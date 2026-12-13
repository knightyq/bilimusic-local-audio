import assert from 'node:assert/strict'

// Bare numbers are exact counts. Limits are inclusive, with zero as the
// minimum for counts, durations and absolute errors.
export const thresholds = {
  D01: {coveragePercent: 100, changedViolations: 0, blockedFixtures: 3, validRejected: 0},
  D02: {recent: 30, keyboardModes: 2, overflowPx: {max: 1}, unreachable: 0, backgroundClicks: 0, wrongLayer: 0},
  D03: {regularSizes: 7, largeSizes: 2, themes: 3, chrome66: 1, overflow: 0, obscured: 0, duplicates: 0, unreachable: 0, minHitPx: {min: 44}},
  D04: {iconCollisions: 0, iconActivations: 0, iconRequests: 0, legacyFailures: 0},
  D05: {priorityInversions: 0, sameKeyRequests: 1, cacheRedownloads: 0, crossAccountHits: 0},
  D06: {frameworks: 4, rows: 100, changedRows: 1, patchBytes: {min: 1, max: 1024}, incorrectBindings: 0, protocolChanges: 0},
  D07: {records: 3000, top: 20, middle: 28, fullMounts: 0, settleFrames: {max: 2}, holes: 0, anchorErrorPx: {max: 2}},
  D08: {unauthorizedWrites: 0, partialWrites: 0, treeDiffs: 0, closeFailures: 0, retainedListeners: 0},
  D09: {overlays: {min: 50}, reopens: {min: 50}, extraMounts: 0, extraUnmounts: 0, blankFrames: 0, suspended: {max: 1}, retainedPages: 0, retainedHandles: 0, retainedTasks: 0, retainedListeners: 0},
  // D10 is recalculated from raw.json.
  D11: {providers: 2, queueCases: 6, position: 37, browseMatches: 0, orderErrors: 0, repeatSearches: 0, maxConcurrency: {min: 1, max: 2}, bulkReplacements: 0},
  D12: {minRaceRuns: {min: 100}, staleWrites: 0, wrongStarts: 0, lostPauses: 0, wrongHistory: 0, wrongFavorites: 0},
  D13: {transitions: {min: 10}, orderErrors: 0, duplicateAdvances: 0, failurePasses: 1, offlineRequests: 0, resumeErrorSeconds: {max: 1}},
  D14: {validators: 6, mismatches: 0, untestedMethods: 0, templates: 4, additionalPackageKinds: 4},
  D15: {providers: 2, legacyPackages: {min: 4}, failures: 0, hostChanges: 0, exampleBuildFailures: 0},
  D16: {failedJobs: 0, requiredSkips: 0, corruptedActivated: 0, rollbackDiffs: 0, sensitiveFields: 0},
  D17: {missing: 0, unresolved: 0}
}
export function checkMetrics({caseId, metrics}) {
  if (caseId === 'D10') return
  for (const [name, rule] of Object.entries(thresholds[caseId])) {
    const n = metrics?.[name],
      label = caseId + '.' + name
    assert.ok(Number.isFinite(n) && n >= 0, label + ' missing or negative')
    if (typeof rule === 'number') assert.equal(n, rule, label)
    else {
      if (!/Px$|Seconds$/.test(name)) assert.ok(Number.isSafeInteger(n), label)
      assert.ok(n >= (rule.min ?? 0) && n <= (rule.max ?? Infinity), label + ' outside budget')
    }
  }
}
