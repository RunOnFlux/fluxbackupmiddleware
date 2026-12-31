function groupBackupTasksByAge(tasks) {
  const batches = [];
  const batchMap = new Map();

  tasks.forEach((task) => {
    const key = `${task.appname}\u0000${task.timestamp}`;
    let batch = batchMap.get(key);
    if (!batch) {
      batch = {
        appname: task.appname,
        timestamp: task.timestamp,
        tasks: [],
        totalBytes: 0,
      };
      batchMap.set(key, batch);
      batches.push(batch);
    }
    batch.tasks.push(task);
    const filesize = Number(task.filesize);
    if (Number.isFinite(filesize) && filesize > 0) {
      batch.totalBytes += filesize;
    }
  });

  return batches.sort((first, second) => {
    const timestampDifference = Number(first.timestamp) - Number(second.timestamp);
    if (timestampDifference !== 0) return timestampDifference;
    return first.appname.localeCompare(second.appname);
  });
}

function planBackupPruning(tasks, bytesNeeded) {
  const normalizedBytesNeeded = Number(bytesNeeded);
  if (!Number.isFinite(normalizedBytesNeeded) || normalizedBytesNeeded <= 0) {
    return { canReclaim: true, batches: [], reclaimableBytes: 0 };
  }

  const batches = groupBackupTasksByAge(tasks);
  const reclaimableBytes = batches.reduce((total, batch) => total + batch.totalBytes, 0);
  if (reclaimableBytes < normalizedBytesNeeded) {
    return { canReclaim: false, batches: [], reclaimableBytes };
  }

  const selectedBatches = [];
  let selectedBytes = 0;
  for (let i = 0; i < batches.length && selectedBytes < normalizedBytesNeeded; i += 1) {
    selectedBatches.push(batches[i]);
    selectedBytes += batches[i].totalBytes;
  }

  return {
    canReclaim: true,
    batches: selectedBatches,
    reclaimableBytes,
    selectedBytes,
  };
}

// Task timestamps are in milliseconds (when the node created the archive). A
// value in seconds is still put in the right period.
function timestampMs(value) {
  const time = Number(value);
  return time < 100000000000 ? time * 1000 : time;
}

/**
 * The long-term copies of one app: the first automatic run of each of the most
 * recent periods that have one. It depends only on the timestamps, so a copy is
 * replaced by a newer one and never dropped just for being old.
 *
 * @param {object[]} batches - Runs of a single app, oldest first.
 * @returns {Set<object>} The runs to keep beyond the newest ones.
 */
function selectLongTermBatches(batches, { periodDays, periods }) {
  if (!Number.isInteger(periodDays) || periodDays < 1) {
    throw new Error('longTermBackupPeriodDays must be a positive integer');
  }
  if (!Number.isInteger(periods) || periods < 0) {
    throw new Error('longTermBackupPeriods must be zero or a positive integer');
  }
  const periodMs = periodDays * 24 * 60 * 60 * 1000;
  const firstOfPeriod = new Map();
  batches
    .filter((batch) => batch.tasks.every((task) => task.backup_type === 'automatic'))
    .forEach((batch) => {
      const period = Math.floor(timestampMs(batch.timestamp) / periodMs);
      if (!firstOfPeriod.has(period)) firstOfPeriod.set(period, batch);
    });
  return new Set(periods ? Array.from(firstOfPeriod.values()).slice(-periods) : []);
}

/**
 * Order in which an owner over quota loses automatic runs: leftovers of failed
 * runs, then ordinary ones oldest first, then the long-term copies, then the
 * latest run of each app. For the
 * apps in `unconfirmed`, the newest run may be incomplete: the one before it is
 * protected as the latest too, and the newest takes no long-term place.
 */
function orderBatchesForQuotaPruning(tasks, options, unconfirmed = new Set()) {
  const batches = groupBackupTasksByAge(tasks);
  const byApp = new Map();
  const rank = new Map();
  batches.forEach((batch) => {
    // A failed run waiting for cleanup is not a backup: it goes first.
    if (batch.tasks.every((task) => task.backup_type === 'automatic_failed')) {
      rank.set(batch, -1);
      return;
    }
    if (!byApp.has(batch.appname)) byApp.set(batch.appname, []);
    byApp.get(batch.appname).push(batch);
  });
  byApp.forEach((allBatches, appname) => {
    // The newest may also be a good backup, after a run that left nothing
    // behind, so it stays protected either way.
    const confirmed = unconfirmed.has(appname) ? allBatches.slice(0, -1) : allBatches;
    selectLongTermBatches(confirmed, options).forEach((batch) => rank.set(batch, 1));
    if (confirmed.length) rank.set(confirmed[confirmed.length - 1], 2);
    rank.set(allBatches[allBatches.length - 1], 2);
  });
  // The sort is stable, so each rank stays oldest first.
  return batches.sort((first, second) => (rank.get(first) || 0) - (rank.get(second) || 0));
}

module.exports = {
  groupBackupTasksByAge,
  planBackupPruning,
  selectLongTermBatches,
  orderBatchesForQuotaPruning,
};
