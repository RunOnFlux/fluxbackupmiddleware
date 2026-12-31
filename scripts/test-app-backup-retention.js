const assert = require('assert');
const config = require('../config/default');
const fluxDrive = require('../src/services/fluxDrive');
const log = require('../src/lib/log');
const { testHooks } = require('../src/services/backupService');

async function main() {
  const originalRemove = fluxDrive.removeFileVerified;
  const originalInfo = log.info;
  const originalLimit = config.maxUploadedBackupsPerApp;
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
            .map((task) => ({ batch_key: `automatic:app-a:${task.timestamp}` }));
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
    config.maxUploadedBackupsPerApp = 0;
    await assert.rejects(testHooks.enforceAppBackupRetention('owner-a', 'app-a'), /positive integer/);
  } finally {
    config.maxUploadedBackupsPerApp = originalLimit;
    fluxDrive.removeFileVerified = originalRemove;
    log.info = originalInfo;
    testHooks.setDatabaseForTests(null);
  }
  console.log('App backup retention tests passed');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
