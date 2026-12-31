const assert = require('assert');
const config = require('../config/default');
const fluxDrive = require('../src/services/fluxDrive');
const log = require('../src/lib/log');
const { testHooks } = require('../src/services/backupService');

async function main() {
  const originalRemove = fluxDrive.removeFileVerified;
  const originalInfo = log.info;
  const originalWarn = log.warn;
  const originalLimit = config.maxUploadedBackupsPerApp;
  const originalQuota = config.quotaPerUser;
  const removed = [];
  const marked = [];
  let failRemoval = false;
  let tasks = [];
  for (let timestamp = 1; timestamp <= 9; timestamp += 1) {
    tasks.push({
      taskId: timestamp * 2, appname: 'app-a', timestamp, hash: `hash-${timestamp}-a`,
    });
    tasks.push({
      taskId: timestamp * 2 + 1, appname: 'app-a', timestamp, hash: `hash-${timestamp}-b`,
    });
  }
  testHooks.setDatabaseForTests({
    execute: async (sql, params) => {
      if (/FROM (automatic_backups|backup_activity_events)/.test(sql)) return [];
      assert.deepStrictEqual(params, ['owner-a', 'app-a']);
      assert(sql.includes('pending.owner = retained.owner'));
      assert(sql.includes('pending.timestamp = retained.timestamp'));
      assert(sql.includes('pending.uploaded = 0 OR pending.finishTime = 0'));
      // Old rows have no type and still count.
      assert(sql.includes("(retained.backup_type IS NULL OR retained.backup_type <> 'automatic_failed')"));
      return tasks;
    },
    softRemoveTask: async (id) => { marked.push(id); return { affectedRows: 1 }; },
  });
  fluxDrive.removeFileVerified = async (hash) => {
    if (failRemoval) throw new Error('FluxDrive unavailable');
    removed.push(hash);
    return { status: 'success' };
  };
  log.info = () => {};
  log.warn = () => {};
  try {
    config.maxUploadedBackupsPerApp = 7;
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(marked, [2, 3, 4, 5]);
    assert.strictEqual(removed.length, 4);
    tasks = tasks.filter((task) => task.timestamp >= 3);
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.strictEqual(removed.length, 4);
    config.maxUploadedBackupsPerApp = 6;
    failRemoval = true;
    await assert.rejects(testHooks.enforceAppBackupRetention('owner-a', 'app-a'), /unavailable/);
    assert.deepStrictEqual(marked, [2, 3, 4, 5]);
    failRemoval = false;
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(marked, [2, 3, 4, 5, 6, 7]);
    // A year of daily automatic runs, one task per day, pruned after each run.
    failRemoval = false;
    config.maxUploadedBackupsPerApp = 7;
    const day = 24 * 60 * 60;
    const start = 1767225600;
    tasks = [];
    let status = 'done';
    const unrecorded = new Set();
    testHooks.setDatabaseForTests({
      execute: async (sql) => {
        if (sql.includes('FROM automatic_backups')) return [{ status }];
        if (sql.includes('FROM backup_activity_events')) {
          return tasks.filter((task) => !unrecorded.has(task.taskId))
            .map((task) => ({ batch_key: `automatic:app-a:${task.timestamp}`, file_count: 1 }));
        }
        assert(sql.includes('retained.backup_type'));
        return tasks;
      },
      softRemoveTask: async (id) => {
        tasks = tasks.filter((task) => task.taskId !== id);
        return { affectedRows: 1 };
      },
    });
    for (let index = 0; index < 365; index += 1) {
      tasks.push({
        taskId: index,
        appname: 'app-a',
        timestamp: start + index * day,
        hash: `hash-${index}`,
        backup_type: 'automatic',
      });
      // eslint-disable-next-line no-await-in-loop
      await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
      const oldestAge = index - Math.min(...tasks.map((task) => task.taskId));
      assert(tasks.length <= 9);
      assert(oldestAge < 30, `oldest is ${oldestAge} days on day ${index}`);
      if (index >= 30) assert(oldestAge >= 15, `oldest is ${oldestAge} days on day ${index}`);
      for (let age = 0; age < Math.min(7, index + 1); age += 1) {
        assert(tasks.some((task) => task.taskId === index - age));
      }
    }
    // Backups stop: repeated sweeps never remove anything for being old.
    const kept = tasks.length;
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.strictEqual(tasks.length, kept);
    // Half a run that opens a new period: one component is up, the other never
    // registered. Nothing may make way for it, and it is rolled back later.
    const run = (dayNumber) => ({
      taskId: dayNumber,
      appname: 'app-a',
      timestamp: (1364 * 15 + dayNumber) * day, // day 0 opens a 15 day period
      hash: `hash-${dayNumber}`,
      backup_type: 'automatic',
    });
    const before = [0, 15, 23, 24, 25, 26, 27, 28, 29];
    tasks = [...before, 30].map(run);
    status = 'pending';
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(tasks.map((task) => task.taskId), [...before, 30]);
    tasks = before.map(run);
    status = 'failing';
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(tasks.map((task) => task.taskId), before);
    // The same run once it is confirmed takes its place.
    tasks = [...before, 30].map(run);
    status = 'done';
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(tasks.map((task) => task.taskId), [15, 24, 25, 26, 27, 28, 29, 30]);
    // A half run that stayed behind, with a later good run: it counts among the
    // newest but never becomes the copy of its period.
    unrecorded.add(30);
    tasks = [...before, 30, 31].map(run);
    for (let dayNumber = 32; dayNumber <= 44; dayNumber += 1) {
      tasks.push(run(dayNumber));
      // eslint-disable-next-line no-await-in-loop
      await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    }
    assert(tasks.some((task) => task.taskId === 31));
    assert(!tasks.some((task) => task.taskId === 30));
    // Over quota: the events table also holds file rows under the same batch key,
    // which must not pass for a successful run.
    const GiB = 1024 ** 3;
    const at = (dayNumber) => (1364 * 15 + dayNumber) * day;
    let stored = [];
    let events = [];
    let failLookup = false;
    const quotaRemoved = [];
    const automatic = (dayNumber, component = 'x') => ({
      taskId: `${dayNumber}${component}`,
      appname: 'app-a',
      timestamp: at(dayNumber),
      hash: `hash-${dayNumber}${component}`,
      filesize: 5 * GiB,
      backup_type: 'automatic',
    });
    const event = (dayNumber, kind, outcome, files) => ({
      batch_key: `automatic:app-a:${at(dayNumber)}`, event_kind: kind, outcome, file_count: files,
    });
    testHooks.setDatabaseForTests({
      execute: async (sql, params) => {
        if (sql.includes('SUM(filesize)')) {
          return [{ totalUsed: stored.reduce((total, task) => total + task.filesize, 0) }];
        }
        if (sql.includes('FROM backup_activity_events')) {
          if (failLookup) throw new Error('lookup timed out');
          return events.filter((row) => params.includes(row.batch_key)
            && (!sql.includes("event_kind = 'run'") || row.event_kind === 'run')
            && (!sql.includes("outcome = 'success'") || row.outcome === 'success'))
            .map((row) => (sql.includes('file_count') ? row : { batch_key: row.batch_key }));
        }
        assert(sql.includes("retained_task.backup_type = 'automatic'"));
        assert(sql.includes('retained_task.backup_type\n'));
        return stored;
      },
      softRemoveTask: async (id) => {
        quotaRemoved.push(id);
        stored = stored.filter((task) => task.taskId !== id);
        return { affectedRows: 1 };
      },
    });
    // Days 1 and 16 are long-term, day 17 is ordinary, day 18 is the last good
    // run and day 19 a half run that only left a file event.
    const seed = () => {
      stored = [1, 16, 17, 18, 19].map((dayNumber) => automatic(dayNumber));
      events = [1, 16, 17, 18].map((dayNumber) => event(dayNumber, 'run', 'success', 1));
      events.push(event(19, 'file', 'success', 1), event(19, 'run', 'failed', 0));
      quotaRemoved.length = 0;
    };
    const upload = {
      taskId: 'new', owner: 'owner-a', appname: 'app-b', timestamp: at(20), filesize: 1,
    };
    const prune = async (quota) => {
      seed();
      config.quotaPerUser = quota;
      assert.strictEqual(await testHooks.ensureUserQuotaForDownloadedTask(upload), true);
      return quotaRemoved.slice();
    };
    assert.deepStrictEqual(await prune(20), ['17x']);
    assert.deepStrictEqual(await prune(10), ['17x', '1x', '16x']);
    // Down to the last two, the half run goes before the last good one.
    assert.deepStrictEqual(await prune(5), ['17x', '1x', '16x', '19x']);
    // One removal fails: no long-term copy is given up in its place.
    fluxDrive.removeFileVerified = async (hash) => {
      if (hash === 'hash-17x') return { status: 'error', message: 'FluxDrive unavailable' };
      return { status: 'success' };
    };
    await assert.rejects(prune(20), (error) => error.deferWithoutFailure === true);
    assert.deepStrictEqual(quotaRemoved, []);
    // A failure does not stop pruning among runs worth the same.
    const seedAll = seed;
    const twoOrdinary = () => {
      seedAll();
      stored.splice(1, 0, automatic(2));
      events.push(event(2, 'run', 'success', 1));
    };
    fluxDrive.removeFileVerified = async (hash) => (hash === 'hash-2x'
      ? { status: 'error', message: 'FluxDrive unavailable' } : { status: 'success' });
    twoOrdinary();
    config.quotaPerUser = 25;
    assert.strictEqual(await testHooks.ensureUserQuotaForDownloadedTask(upload), true);
    assert.deepStrictEqual(quotaRemoved, ['17x']);
    fluxDrive.removeFileVerified = async (hash) => (hash === 'hash-17x'
      ? { status: 'error', message: 'FluxDrive unavailable' } : { status: 'success' });
    // The limit runs from the first deferral of an upload, not from each retry.
    const slow = { ...upload, taskId: 'slow' };
    const realNow = Date.now;
    const startedAt = realNow();
    try {
      seed();
      config.quotaPerUser = 20;
      // eslint-disable-next-line no-restricted-syntax
      for (const minutes of [0, 2, 4]) {
        Date.now = () => startedAt + minutes * 60000;
        // eslint-disable-next-line no-await-in-loop
        await assert.rejects(
          testHooks.ensureUserQuotaForDownloadedTask(slow),
          (error) => error.deferWithoutFailure === true,
        );
      }
      Date.now = () => startedAt + 6 * 60000;
      assert.strictEqual(await testHooks.ensureUserQuotaForDownloadedTask(slow), true);
      assert.deepStrictEqual(quotaRemoved, ['1x']);
    } finally {
      Date.now = realNow;
    }
    // Nothing can be removed: the upload waits, and is refused only after the limit.
    const removeOne = fluxDrive.removeFileVerified;
    fluxDrive.removeFileVerified = async () => ({ status: 'error', message: 'FluxDrive unavailable' });
    const stuck = { ...upload, taskId: 'stuck' };
    const single = { ...upload, taskId: 'single' };
    try {
      seed();
      config.quotaPerUser = 20;
      // eslint-disable-next-line no-restricted-syntax
      for (const minutes of [0, 10, 44]) {
        Date.now = () => startedAt + minutes * 60000;
        // eslint-disable-next-line no-await-in-loop
        await assert.rejects(
          testHooks.ensureUserQuotaForDownloadedTask(stuck),
          (error) => error.deferWithoutFailure === true,
        );
      }
      Date.now = () => startedAt + 46 * 60000;
      assert.strictEqual(await testHooks.ensureUserQuotaForDownloadedTask(stuck), false);
      assert.deepStrictEqual(quotaRemoved, []);
      // A single run to give up, with no other to turn to, waits as well.
      stored = [automatic(1)];
      config.quotaPerUser = 4;
      Date.now = () => startedAt;
      await assert.rejects(
        testHooks.ensureUserQuotaForDownloadedTask(single),
        (error) => error.deferWithoutFailure === true,
      );
      fluxDrive.removeFileVerified = async () => ({ status: 'success' });
      Date.now = () => startedAt + 30 * 60000;
      assert.strictEqual(await testHooks.ensureUserQuotaForDownloadedTask(single), true);
      assert.deepStrictEqual(quotaRemoved, ['1x']);
    } finally {
      Date.now = realNow;
      fluxDrive.removeFileVerified = removeOne;
    }
    // A fault that lasts does not cost the new backup: pruning goes on.
    const originalDeferralLimit = config.quotaDeferralLimitMs;
    config.quotaDeferralLimitMs = 0;
    assert.deepStrictEqual(await prune(20), ['1x']);
    fluxDrive.removeFileVerified = async () => ({ status: 'success' });
    failLookup = true;
    assert.deepStrictEqual(await prune(20), ['1x']);
    failLookup = false;
    config.quotaDeferralLimitMs = originalDeferralLimit;
    // A failed lookup removes nothing and does not count against the upload.
    seed();
    failLookup = true;
    config.quotaPerUser = 20;
    await assert.rejects(
      testHooks.ensureUserQuotaForDownloadedTask(upload),
      (error) => error.deferWithoutFailure === true,
    );
    assert.deepStrictEqual(quotaRemoved, []);
    // Nothing to reclaim: the lookup is not even made.
    stored = [];
    testHooks.setDatabaseForTests({
      execute: async (sql) => {
        assert(!sql.includes('backup_activity_events'));
        return sql.includes('SUM(filesize)') ? [{ totalUsed: 30 * GiB }] : [];
      },
    });
    assert.strictEqual(await testHooks.ensureUserQuotaForDownloadedTask(upload), false);
    config.maxUploadedBackupsPerApp = 0;
    await assert.rejects(testHooks.enforceAppBackupRetention('owner-a', 'app-a'), /positive integer/);
  } finally {
    config.maxUploadedBackupsPerApp = originalLimit;
    config.quotaPerUser = originalQuota;
    fluxDrive.removeFileVerified = originalRemove;
    log.info = originalInfo;
    log.warn = originalWarn;
    testHooks.setDatabaseForTests(null);
  }
  console.log('App backup retention tests passed');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
