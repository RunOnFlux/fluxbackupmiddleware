const assert = require('assert');
const http = require('http');
const config = require('../config/default');
const Vault = require('../src/services/Vault');
const fluxOS = require('../src/services/fluxOsService');
const log = require('../src/lib/log');
const { testHooks } = require('../src/services/backupService');

// What FluxDrive holds: one file per hash. /rm answers as the real one does.
const stored = new Set();
const rmCalls = [];
let answer = null;

// The tasks table, as far as the removal paths read and write it.
let rows = [];
const listed = (row) => row.uploaded === 1 && row.removedFromFluxdrive === 0;
const row = (taskId, hash, extra = {}) => ({
  taskId,
  hash,
  owner: 'owner-a',
  appname: 'app-a',
  timestamp: taskId,
  filesize: 10,
  backup_type: 'automatic',
  uploaded: 1,
  removedFromFluxdrive: 0,
  appExpireHeight: 0,
  finishTime: 1,
  fails: 0,
  ...extra,
});
const database = {
  execute: async (sql, params) => {
    if (sql.includes('(uploaded = 1 AND hash = ?)')) {
      const [taskId, hash, maxFails, filesize] = params;
      assert(sql.includes('removedFromFluxdrive = 0'));
      assert(!sql.includes('owner'), 'the file is shared whoever owns the other task');
      return rows.filter((task) => task.taskId !== taskId && task.removedFromFluxdrive === 0
        && ((task.uploaded === 1 && task.hash === hash)
          || (task.uploaded === 0 && task.finishTime === 0 && task.fails < maxFails
            && task.filesize === filesize))).slice(0, 1);
    }
    if (sql.includes('FROM automatic_backups') || sql.includes('FROM backup_activity_events')) return [];
    if (sql.includes('SUM(filesize)')) {
      return [{
        totalUsed: rows.filter((task) => task.owner === params[0] && listed(task))
          .reduce((total, task) => total + task.filesize, 0),
      }];
    }
    if (sql.includes('appExpireHeight <')) {
      return rows.filter((task) => listed(task) && task.appExpireHeight > 0).slice(0, 10);
    }
    return rows.filter((task) => task.owner === 'owner-a' && listed(task));
  },
  softRemoveTask: async (id) => {
    Object.assign(rows.find((task) => task.taskId === id), { uploaded: 0, removedFromFluxdrive: 1 });
    return { affectedRows: 1 };
  },
};
const remaining = () => rows.filter(listed).map((task) => task.taskId);
const reset = (next, files = next.map((task) => task.hash)) => {
  rows = next;
  stored.clear();
  files.forEach((hash) => stored.add(hash));
  rmCalls.length = 0;
  answer = null;
};

async function main() {
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const { hash } = JSON.parse(body);
      rmCalls.push(hash);
      let [status, payload] = stored.delete(hash)
        ? [200, { status: 'success' }] : [404, { message: 'File not found' }];
      if (answer) [status, payload] = answer;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });

  const originals = {
    getKey: Vault.getKey,
    height: fluxOS.getBlockHeight,
    specs: fluxOS.getAppSpecs,
    log: { ...log },
    limit: config.maxUploadedBackupsPerApp,
    quota: config.quotaPerUser,
  };
  Vault.getKey = async (key) => (key === 'fluxDriveServer' ? `127.0.0.1:${server.address().port}` : 'test-secret');
  log.info = () => {};
  log.warn = () => {};
  log.error = () => {};
  testHooks.setDatabaseForTests(database);
  try {
    config.maxUploadedBackupsPerApp = 1;

    // A server nobody played on: every run is the same file. The old copies go,
    // the file stays for the one that is kept.
    reset([row(1, 'idle'), row(2, 'idle'), row(3, 'idle')]);
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(remaining(), [3]);
    assert.deepStrictEqual(rmCalls, []);
    assert(stored.has('idle'));

    // Nothing kept shares the file: two identical excess copies, one /rm.
    reset([row(1, 'old'), row(2, 'old'), row(3, 'new')]);
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(remaining(), [3]);
    assert.deepStrictEqual(rmCalls, ['old']);
    assert(!stored.has('old'));

    // Another owner's listed copy holds the file too.
    reset([row(1, 'x'), row(2, 'y'), row(9, 'x', { owner: 'owner-b', appname: 'app-b' })]);
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(remaining(), [2, 9]);
    assert.deepStrictEqual(rmCalls, []);

    // An upload of the same size is in progress: it may be this very file, whose
    // hash is not on record until the upload returns.
    const uploading = {
      uploaded: 0, finishTime: 0, hash: null, appname: 'app-b',
    };
    reset([row(1, 'same'), row(2, 'kept'), row(9, null, uploading)], ['same', 'kept']);
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(rmCalls, []);
    assert(stored.has('same'));

    // The same copies removed at the same moment by two owners: one /rm.
    reset([row(1, 'twin'), row(2, 'one'), row(3, 'twin', { owner: 'owner-b' }), row(4, 'two', { owner: 'owner-b' })]);
    database.execute = ((execute) => async (sql, params) => (sql.includes('retained.backup_type')
      ? rows.filter((task) => task.owner === params[0] && listed(task)) : execute(sql, params)))(database.execute);
    await Promise.all([
      testHooks.enforceAppBackupRetention('owner-a', 'app-a'),
      testHooks.enforceAppBackupRetention('owner-b', 'app-a'),
    ]);
    assert.deepStrictEqual(rmCalls, ['twin']);
    assert(!stored.has('twin'));

    // FluxDrive no longer has the file: the task is marked and the next one follows.
    reset([row(1, 'gone'), row(2, 'there'), row(3, 'new')], ['there', 'new']);
    await testHooks.enforceAppBackupRetention('owner-a', 'app-a');
    assert.deepStrictEqual(remaining(), [3]);
    assert.deepStrictEqual(rmCalls, ['gone', 'there']);

    // Any other failure leaves the task listed, a bare 404 included.
    // eslint-disable-next-line no-restricted-syntax
    for (const failure of [[500, { message: 'File not found' }], [404, 'Not Found'], [404, {}]]) {
      reset([row(1, 'a'), row(2, 'b')]);
      answer = failure;
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(testHooks.enforceAppBackupRetention('owner-a', 'app-a'), /App retention removal failed/);
      assert.deepStrictEqual(remaining(), [1, 2], JSON.stringify(failure));
    }

    // Over quota with nineteen copies FluxDrive has already dropped: they stop
    // counting and the new backup goes up.
    const ghosts = Array.from({ length: 19 }, (_, index) => row(index + 1, `ghost-${index}`));
    reset([...ghosts, row(20, 'fresh', { uploaded: 0, finishTime: 0, filesize: 11 })], []);
    database.execute = ((execute) => async (sql, params) => (sql.includes("retained_task.backup_type = 'automatic'")
      ? rows.filter(listed) : execute(sql, params)))(database.execute);
    config.quotaPerUser = 51 / (1024 ** 3);
    assert.strictEqual(await testHooks.ensureUserQuotaForDownloadedTask(rows[19]), true);
    assert.strictEqual(remaining().length, 5);
    // An upload of another size is not taken for any of them.
    assert.strictEqual(rmCalls.length, 14);

    // Expired apps are taken ten at a time: the first ten no longer block the rest.
    fluxOS.getBlockHeight = async () => 3000000;
    fluxOS.getAppSpecs = async () => 'Application not found';
    reset(Array.from({ length: 12 }, (_, index) => row(index + 1, `e-${index}`, { appExpireHeight: 1 })), ['e-10', 'e-11']);
    await testHooks.checkExpiredApps();
    assert.deepStrictEqual(remaining(), [11, 12]);
    await testHooks.checkExpiredApps();
    assert.deepStrictEqual(remaining(), []);
    assert.strictEqual(stored.size, 0);
  } finally {
    Vault.getKey = originals.getKey;
    fluxOS.getBlockHeight = originals.height;
    fluxOS.getAppSpecs = originals.specs;
    Object.assign(log, originals.log);
    config.maxUploadedBackupsPerApp = originals.limit;
    config.quotaPerUser = originals.quota;
    testHooks.setDatabaseForTests(null);
    server.close();
  }
  console.log('Shared hash removal tests passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
