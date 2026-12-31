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
      if (sql.includes('FROM automatic_backups')) return [];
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
    testHooks.setDatabaseForTests({
      execute: async (sql) => {
        if (sql.includes('FROM automatic_backups')) return [{ status }];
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
    // Rollback with a component still uploading.
    const marked2 = [];
    let rows = {};
    testHooks.setDatabaseForTests({
      getTask: async (id) => rows[id],
      execute: async (sql, params) => {
        if (params[0] === 'automatic_failed') marked2.push(params[1]);
        return { affectedRows: 1 };
      },
      softRemoveTask: async () => ({ affectedRows: 1 }),
    });
    const running = { finishTime: 0, fails: 0, uploaded: 0 };
    const finished = {
      finishTime: 1, fails: 0, uploaded: 1, hash: 'hash-done',
    };
    // Alone, or with nothing lost, the late upload is still a whole backup.
    rows = { 1: running };
    await testHooks.cleanupIncompleteAutomaticBackupTasks([1]);
    rows = { 1: running, 2: running };
    await testHooks.cleanupIncompleteAutomaticBackupTasks([1, 2]);
    assert.deepStrictEqual(marked2, []);
    // A sibling is removed, or a component never registered: it is not.
    rows = { 1: running, 2: finished };
    await testHooks.cleanupIncompleteAutomaticBackupTasks([1, 2]);
    assert.deepStrictEqual(marked2, [1, 2]);
    marked2.length = 0;
    rows = { 1: running };
    await testHooks.cleanupIncompleteAutomaticBackupTasks([1], { missingComponents: true });
    assert.deepStrictEqual(marked2, [1]);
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
