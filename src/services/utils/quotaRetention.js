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

// Recorded as successful, and still holding every file it stored then.
function isConfirmed(batch, confirmed) {
  const key = `automatic:${batch.appname}:${batch.timestamp}`;
  return confirmed.has(key) && batch.tasks.length >= confirmed.get(key);
}

/**
 * The long-term copies of one app: the first confirmed automatic run of each of
 * the most recent periods that have one. It depends only on the timestamps, so
 * a copy is replaced by a newer one and never dropped just for being old.
 *
 * @param {object[]} batches - Runs of a single app, oldest first.
 * @param {Map<string, number>} confirmed - `automatic:<app>:<timestamp>` of good
 *   runs, with the number of files each stored.
 * @returns {Set<object>} The runs to keep beyond the newest ones.
 */
function selectLongTermBatches(batches, { periodDays, periods }, confirmed) {
  if (!Number.isInteger(periodDays) || periodDays < 1) {
    throw new Error('longTermBackupPeriodDays must be a positive integer');
  }
  if (!Number.isInteger(periods) || periods < 0) {
    throw new Error('longTermBackupPeriods must be zero or a positive integer');
  }
  const periodMs = periodDays * 24 * 60 * 60 * 1000;
  const firstOfPeriod = new Map();
  batches
    .filter((batch) => isConfirmed(batch, confirmed)
      && batch.tasks.every((task) => task.backup_type === 'automatic'))
    .forEach((batch) => {
      const period = Math.floor(timestampMs(batch.timestamp) / periodMs);
      if (!firstOfPeriod.has(period)) firstOfPeriod.set(period, batch);
    });
  const newest = Array.from(firstOfPeriod.keys()).sort((first, second) => first - second);
  return new Set(periods ? newest.slice(-periods).map((period) => firstOfPeriod.get(period)) : []);
}

/**
 * Order in which an owner over quota loses automatic runs: ordinary ones oldest
 * first, then the long-term copies, then the newest run of each app, then its
 * newest confirmed run, which is a different one after a half run. Each batch
 * gets its `rank`: the higher, the more it is worth keeping.
 */
function orderBatchesForQuotaPruning(tasks, options, confirmed) {
  const batches = groupBackupTasksByAge(tasks);
  const byApp = new Map();
  const rank = new Map();
  batches.forEach((batch) => {
    if (!byApp.has(batch.appname)) byApp.set(batch.appname, []);
    byApp.get(batch.appname).push(batch);
  });
  byApp.forEach((appBatches) => {
    selectLongTermBatches(appBatches, options, confirmed).forEach((batch) => rank.set(batch, 1));
    const lastConfirmed = appBatches.filter((batch) => isConfirmed(batch, confirmed)).pop();
    rank.set(appBatches[appBatches.length - 1], 2);
    if (lastConfirmed) rank.set(lastConfirmed, 3);
  });
  batches.forEach((batch) => Object.assign(batch, { rank: rank.get(batch) || 0 }));
  // The sort is stable, so each rank stays oldest first.
  return batches.sort((first, second) => first.rank - second.rank);
}

module.exports = {
  groupBackupTasksByAge,
  planBackupPruning,
  selectLongTermBatches,
  orderBatchesForQuotaPruning,
};
