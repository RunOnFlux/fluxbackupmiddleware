const assert = require('assert');
const axios = require('axios');
const Vault = require('../src/services/Vault');

const config = require('../config/default');
const log = require('../src/lib/log');
const { testHooks } = require('../src/services/backupService');
const fluxOS = require('../src/services/fluxOsService');
const discordNotifier = require('../src/services/discordNotifier');

const originalLogError = log.error;
const originalLogWarn = log.warn;
const originalLogInfo = log.info;

const candidate = {
  id: 42,
  appname: 'palworld-test',
  status: 'done',
  last_backup_timestamp: 1000,
  is_marketplace: 1,
};

function createDatabase({
  claimResult,
  claimError,
  confirmation = [],
  selectedCandidate = candidate,
  onSelect = null,
}) {
  return {
    async execute(sql) {
      if (sql.includes('SELECT *')) {
        if (onSelect) onSelect(sql);
        return [selectedCandidate];
      }
      if (sql.includes('SET dispatch_token')) {
        if (claimError) throw claimError;
        return claimResult;
      }
      if (sql.includes('SELECT id')) return confirmation;
      throw new Error(`Unexpected SQL in test: ${sql}`);
    },
  };
}

// An app with one running location has no secondary: the first two attempts fail
// to select one, and the last goes to the primary when the profile allows it.
async function testOneLocationGoesToThePrimary(appname, component, repotag, secondary = null, failureStage = undefined) {
  const originals = { ...fluxOS };
  const originalSetTimeout = global.setTimeout;
  const originalNotify = discordNotifier.notifyAutomaticBackupFailure;
  const attempts = [];
  const running = {
    id: 7, appname, components: [component], status: 'done', last_backup_timestamp: 0, is_marketplace: 1,
  };
  let token;
  testHooks.setDatabaseForTests({
    async execute(sql, params = []) {
      if (sql.includes('SELECT *')) return [running];
      if (sql.includes('SET dispatch_token')) { [token] = params; return { affectedRows: 1 }; }
      if (sql.includes('SELECT id')) return [{ id: running.id, dispatch_token: token }];
      if (sql.includes('FROM enterprise_app_discovery')) {
        return [{ components: JSON.stringify([component]), repotags: JSON.stringify([repotag]) }];
      }
      return sql.trim().startsWith('SELECT') ? [] : { affectedRows: 1 };
    },
  });
  try {
    global.setTimeout = (callback) => originalSetTimeout(callback, 0);
    // Every run here ends in a failure: none of them may reach a real webhook.
    discordNotifier.notifyAutomaticBackupFailure = async () => true;
    fluxOS.isAppExpiredInGlobalSpecs = async () => false;
    fluxOS.getSecondaryNodeSelection = async () => ({ node: secondary, reason: 'only the primary is running', diagnostics: [] });
    fluxOS.getPrimaryNodeAddress = async () => '10.0.0.1:16127';
    fluxOS.getAppOwnerDetailed = async () => ({ owner: 'owner', diagnostics: [] });
    fluxOS.createBackupTaskWithTeamCredentials = async (node, name, components, a, b, profiles, options) => {
      attempts.push({
        node, onPrimary: options.onPrimary, profiledOnly: options.profiledOnly, deferFull: options.deferFull,
      });
      return {
        // Nothing but a full backup can be cut.
        status: 'failed', error: 'stop here', failureStage: options.profiledOnly ? 'create_backup' : failureStage, diagnostics: [],
      };
    };
    await testHooks.processAutomaticBackupInternal();
    return attempts;
  } finally {
    global.setTimeout = originalSetTimeout;
    discordNotifier.notifyAutomaticBackupFailure = originalNotify;
    Object.assign(fluxOS, originals);
    testHooks.setDatabaseForTests(null);
  }
}

// Retention runs once the success record exists: run earlier, the new backup
// could not yet take its place.
async function testRetentionFollowsTheSuccessRecord() {
  const originals = { ...fluxOS };
  const originalConcurrency = config.maxConcurrentTasks;
  const order = [];
  let token;
  testHooks.setDatabaseForTests({
    async execute(sql, params = []) {
      if (sql.includes('FROM tasks retained')) { order.push('retention'); return []; }
      if (sql.includes('INTO backup_activity_events')) {
        if (params.includes('run') && params.includes('success')) order.push('success record');
        return { affectedRows: 1 };
      }
      if (sql.includes('FROM automatic_backups') && sql.includes('SELECT *')) {
        return [{
          id: 9, appname: 'app-a', components: ['app'], status: 'done', last_backup_timestamp: 0, is_marketplace: 1,
        }];
      }
      if (sql.includes('SET dispatch_token')) { [token] = params; return { affectedRows: 1 }; }
      if (sql.includes('SELECT id')) return [{ id: 9, dispatch_token: token }];
      return sql.trim().startsWith('SELECT') ? [] : { affectedRows: 1 };
    },
    addNewTask: async () => ({ insertId: 1 }),
    getTask: async () => ({
      taskId: 1, owner: 'owner', finishTime: 1, uploaded: 1, fails: 0, status: { state: 'finished' },
    }),
  });
  try {
    config.maxConcurrentTasks = 0;
    fluxOS.isAppExpiredInGlobalSpecs = async () => false;
    fluxOS.getSecondaryNodeSelection = async () => ({ node: '10.0.0.2:16127', diagnostics: [] });
    fluxOS.getAppOwnerDetailed = async () => ({ owner: 'owner', diagnostics: [] });
    fluxOS.getAppExpireHeight = async () => 1;
    fluxOS.verifyAppOwner = async () => true;
    fluxOS.createBackupTaskWithTeamCredentials = async () => ({
      status: 'completed',
      totalComponents: 1,
      diagnostics: [],
      components: [{
        component: 'app',
        host: 'https://10-0-0-2-16127.node.api.runonflux.io/backup/downloadlocalfile/x/app-a',
        backups: { name: 'backup_app.tar.gz', create: '1790000000000', size: '1' },
      }],
    });
    assert.strictEqual(await testHooks.processAutomaticBackupInternal(), true);
    assert.deepStrictEqual(order, ['success record', 'retention']);
  } finally {
    config.maxConcurrentTasks = originalConcurrency;
    Object.assign(fluxOS, originals);
    testHooks.setDatabaseForTests(null);
  }
}

// The dispatcher, the credentials wrapper and the node calls together: the stage
// a cut answer is given has to reach the retry loop.
async function testCutAnswerAsksTheNodeOnce() {
  const originals = { ...fluxOS };
  const originalAdapter = axios.defaults.adapter;
  const originalGetKey = Vault.getKey;
  const originalSetTimeout = global.setTimeout;
  const originalNotify = discordNotifier.notifyAutomaticBackupFailure;
  const asked = [];
  let token;
  testHooks.setDatabaseForTests({
    async execute(sql, params = []) {
      if (sql.includes('FROM automatic_backups') && sql.includes('SELECT *')) {
        return [{
          id: 7, appname: 'wordpress1790000000000', components: ['wp'], status: 'done', last_backup_timestamp: 0, is_marketplace: 1,
        }];
      }
      if (sql.includes('SET dispatch_token')) { [token] = params; return { affectedRows: 1 }; }
      if (sql.includes('SELECT id')) return [{ id: 7, dispatch_token: token }];
      return sql.trim().startsWith('SELECT') ? [] : { affectedRows: 1 };
    },
  });
  try {
    global.setTimeout = (callback) => originalSetTimeout(callback, 0);
    discordNotifier.notifyAutomaticBackupFailure = async () => true;
    Vault.getKey = async (key) => (/^(teamFluxID|teamPK)$/.test(key) ? 'test' : null);
    axios.defaults.adapter = async (config_) => {
      const reply = (data) => ({
        data, status: 200, statusText: 'OK', headers: {}, config: config_, request: {},
      });
      if (config_.url.includes('/apps/appendbackuptask')) {
        asked.push(config_.url);
        const error = new axios.AxiosError('stream has been aborted', 'ERR_BAD_RESPONSE', config_, {});
        error.response = { status: 200, config: config_ };
        throw error;
      }
      if (config_.url.includes('getvolumedataofcomponent')) return reply({ status: 'success', data: { mount: '/mnt/wp' } });
      return reply({ status: 'error', data: { message: 'No matching mount found' } });
    };
    fluxOS.isAppExpiredInGlobalSpecs = async () => false;
    fluxOS.getSecondaryNodeSelection = async () => ({ node: '10.0.0.2:16127', diagnostics: [] });
    fluxOS.getPrimaryNodeAddress = async () => '10.0.0.1:16127';
    fluxOS.getAppOwnerDetailed = async () => ({ owner: 'owner', diagnostics: [] });
    fluxOS.createBackupTaskWithTeamCredentials = (node, name, components, a, b, profiles, options) => originals
      .createBackupTaskWithTeamCredentials(node, name, components, async () => ({ zelidAuth: 'auth', diagnostics: [] }), b, profiles, options);
    await testHooks.processAutomaticBackupInternal();
    assert.strictEqual(asked.length, 1, 'the node was asked for a full backup again');
  } finally {
    axios.defaults.adapter = originalAdapter;
    Vault.getKey = originalGetKey;
    global.setTimeout = originalSetTimeout;
    discordNotifier.notifyAutomaticBackupFailure = originalNotify;
    Object.assign(fluxOS, originals);
    testHooks.setDatabaseForTests(null);
  }
}

async function main() {
  log.error = () => {};
  log.warn = () => {};
  log.info = () => {};

  assert.strictEqual(config.automaticBackupSchedule.dispatcherIntervalMinutes, 1);
  assert.strictEqual(config.automaticBackupSchedule.maxConcurrentAutomaticBackups, 6);

  const ase = await testOneLocationGoesToThePrimary('arksurvivalevolved1790000000000', 'arksurvivalevolved', 'runonflux/ase-server-flux:latest');
  assert.strictEqual(ase.length, 1, 'no node was asked before the primary');
  assert.strictEqual(ase[0].onPrimary, true);
  assert(ase[0].node.includes('10-0-0-1'), ase[0].node);
  const withSecondary = await testOneLocationGoesToThePrimary('arksurvivalevolved1790000000000', 'arksurvivalevolved', 'runonflux/ase-server-flux:latest', '10.0.0.2:16127');
  assert.deepStrictEqual(withSecondary.map((attempt) => attempt.onPrimary), [false, false, false], 'a secondary that fails keeps the last attempt');
  assert.deepStrictEqual(withSecondary.map((attempt) => attempt.deferFull), [true, false, false], 'only the first attempt may put the full backup off');
  const zomboid = await testOneLocationGoesToThePrimary('projectzomboid1790000000000', 'projectzomboid', 'danixu86/project-zomboid-dedicated-server:latest');
  assert.deepStrictEqual(zomboid, [], 'a profile that is not safe there never reaches the primary');

  // A cut backup that never appeared is not asked for again: that would stop the
  // customer's server a second time. A profiled one stops nothing, and is tried.
  const cut = await testOneLocationGoesToThePrimary('projectzomboid1790000000000', 'projectzomboid', 'danixu86/project-zomboid-dedicated-server:latest', '10.0.0.2:16127', 'backup_interrupted');
  assert.deepStrictEqual(cut.map((attempt) => attempt.profiledOnly), [false, true, true]);
  assert.deepStrictEqual(cut.map((attempt) => attempt.onPrimary), [false, false, false]);
  const cutSafe = await testOneLocationGoesToThePrimary('dragonwilds1790000000000', 'dragonwildsdragonwilds', 'runonflux/dragonwilds-server-flux:latest', '10.0.0.2:16127', 'backup_interrupted');
  assert.deepStrictEqual(cutSafe.map((attempt) => attempt.onPrimary), [false, false, true]);
  const cutUnprofiled = await testOneLocationGoesToThePrimary('wordpress1790000000000', 'wp', 'wordpress:latest', '10.0.0.2:16127', 'backup_interrupted');
  assert.strictEqual(cutUnprofiled.length, 1);

  await testCutAnswerAsksTheNodeOnce();
  await testRetentionFollowsTheSuccessRecord();

  const now = Date.parse('2026-08-21T10:00:00.000Z');
  const claimed = await testHooks.claimNextAutomaticBackup(
    createDatabase({ claimResult: { affectedRows: 1 } }),
    now,
    'claim-token',
  );
  assert.strictEqual(claimed.id, candidate.id);
  assert.strictEqual(claimed.dispatch_token, 'claim-token');
  assert.strictEqual(claimed.last_backup_timestamp, now);
  assert(claimed.dispatch_lease_until > now);

  const staleCandidate = {
    ...candidate,
    status: 'pending',
    dispatch_token: 'expired-token',
    dispatch_lease_until: now - 1,
    last_backup_timestamp: now - (60 * 60 * 1000),
  };
  let staleSelectionSql = '';
  const reclaimed = await testHooks.claimNextAutomaticBackup(
    createDatabase({
      claimResult: { affectedRows: 1 },
      selectedCandidate: staleCandidate,
      onSelect: (sql) => { staleSelectionSql = sql; },
    }),
    now,
    'replacement-token',
  );
  assert(staleSelectionSql.includes("status = 'pending' AND dispatch_token IS NOT NULL"));
  assert.strictEqual(reclaimed.reclaimed_stale_lease, true);
  assert.strictEqual(reclaimed.dispatch_token, 'replacement-token');

  const lost = await testHooks.claimNextAutomaticBackup(
    createDatabase({ claimResult: { affectedRows: 0 } }),
    now,
    'lost-token',
  );
  assert.strictEqual(lost, null);

  const timeout = new Error('Query inactivity timeout');
  const recovered = await testHooks.claimNextAutomaticBackup(
    createDatabase({ claimError: timeout, confirmation: [{ id: candidate.id }] }),
    now,
    'recovered-token',
  );
  assert.strictEqual(recovered.dispatch_token, 'recovered-token');

  const unconfirmed = await testHooks.claimNextAutomaticBackup(
    createDatabase({ claimError: timeout, confirmation: [] }),
    now,
    'unconfirmed-token',
  );
  assert.strictEqual(unconfirmed, null);

  const automaticBackup = {
    ...candidate,
    dispatch_token: 'completion-token',
  };
  const completionTasks = [10, 11];
  const completed = await testHooks.persistAutomaticBackupCompletion({
    execute: async (sql) => {
      assert(sql.includes('UPDATE automatic_backups'));
      return { affectedRows: 1 };
    },
  }, automaticBackup, completionTasks, 0);
  assert.deepStrictEqual(completed, {
    canonicalTaskIds: completionTasks,
    duplicateTaskIds: [],
  });

  let completionCalls = 0;
  const confirmedAfterTimeout = await testHooks.persistAutomaticBackupCompletion({
    execute: async (sql) => {
      completionCalls += 1;
      if (sql.includes('UPDATE automatic_backups')) throw timeout;
      return [{ status: 'done', backup_tasks: '[10,11]', dispatch_token: null }];
    },
  }, automaticBackup, completionTasks, 0);
  assert.deepStrictEqual(confirmedAfterTimeout, {
    canonicalTaskIds: completionTasks,
    duplicateTaskIds: [],
  });
  assert.strictEqual(completionCalls, 2);

  let retryUpdateCalls = 0;
  const completedOnDatabaseRetry = await testHooks.persistAutomaticBackupCompletion({
    execute: async (sql) => {
      if (sql.includes('UPDATE automatic_backups')) {
        retryUpdateCalls += 1;
        if (retryUpdateCalls === 1) throw timeout;
        return { affectedRows: 1 };
      }
      return [{
        status: 'pending',
        backup_tasks: null,
        dispatch_token: 'completion-token',
        last_backup_timestamp: automaticBackup.last_backup_timestamp,
      }];
    },
  }, automaticBackup, completionTasks, 0);
  assert.strictEqual(retryUpdateCalls, 2);
  assert.deepStrictEqual(completedOnDatabaseRetry, {
    canonicalTaskIds: completionTasks,
    duplicateTaskIds: [],
  });

  const priorAttemptCompleted = await testHooks.persistAutomaticBackupCompletion({
    execute: async (sql) => {
      if (sql.includes('UPDATE automatic_backups')) return { affectedRows: 0 };
      return [{
        status: 'done',
        backup_tasks: '[7]',
        dispatch_token: null,
        last_backup_timestamp: automaticBackup.last_backup_timestamp,
      }];
    },
  }, automaticBackup, completionTasks, 0);
  assert.deepStrictEqual(priorAttemptCompleted, {
    canonicalTaskIds: [7],
    duplicateTaskIds: completionTasks,
  });

  await assert.rejects(
    testHooks.persistAutomaticBackupCompletion({
      execute: async (sql) => {
        if (sql.includes('UPDATE automatic_backups')) throw timeout;
        return [{ status: 'pending', backup_tasks: null, dispatch_token: 'completion-token' }];
      },
    }, automaticBackup, completionTasks, 0),
    /Backup files uploaded, but completion could not be confirmed/,
  );

  let releaseDispatcher;
  let dispatcherRuns = 0;
  const activeDispatcher = testHooks.runAutomaticBackupDispatcher(async () => {
    dispatcherRuns += 1;
    await new Promise((resolve) => { releaseDispatcher = resolve; });
    return true;
  }, 1);
  assert.strictEqual(
    await testHooks.runAutomaticBackupDispatcher(async () => {
      dispatcherRuns += 1;
      return true;
    }, 1),
    false,
  );
  assert.strictEqual(dispatcherRuns, 1);
  releaseDispatcher();
  assert.strictEqual(await activeDispatcher, true);
  assert.strictEqual(
    await testHooks.runAutomaticBackupDispatcher(async () => {
      dispatcherRuns += 1;
      return true;
    }, 1),
    true,
  );
  assert.strictEqual(dispatcherRuns, 2);

  const concurrentReleases = [];
  const concurrentRuns = [1, 2, 3].map(() => testHooks.runAutomaticBackupDispatcher(
    async () => new Promise((resolve) => { concurrentReleases.push(resolve); }),
    3,
  ));
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.strictEqual(concurrentReleases.length, 3);
  assert.strictEqual(
    await testHooks.runAutomaticBackupDispatcher(async () => true, 3),
    false,
  );
  concurrentReleases.forEach((release) => { release(true); });
  assert.deepStrictEqual(await Promise.all(concurrentRuns), [true, true, true]);

  let releaseScheduledJob;
  let scheduledRuns = 0;
  const activeScheduledJob = testHooks.launchScheduledJob(
    'test-non-overlapping-job',
    async () => {
      scheduledRuns += 1;
      await new Promise((resolve) => { releaseScheduledJob = resolve; });
      return true;
    },
  );
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.strictEqual(
    await testHooks.launchScheduledJob('test-non-overlapping-job', async () => true),
    false,
  );
  assert.strictEqual(scheduledRuns, 1);
  releaseScheduledJob();
  assert.strictEqual(await activeScheduledJob, true);
  assert.strictEqual(
    await testHooks.launchScheduledJob('test-failing-job', async () => {
      throw new Error('scheduled failure');
    }),
    false,
  );
  assert.strictEqual(
    await testHooks.launchScheduledJob('test-failing-job', async () => true),
    true,
  );
  let overlappingScheduledRuns = 0;
  await Promise.all([
    testHooks.launchScheduledJob('test-overlapping-job', async () => {
      overlappingScheduledRuns += 1;
    }, false),
    testHooks.launchScheduledJob('test-overlapping-job', async () => {
      overlappingScheduledRuns += 1;
    }, false),
  ]);
  assert.strictEqual(overlappingScheduledRuns, 2);

  assert.strictEqual(testHooks.inferFailureStage(timeout), 'database');
  assert.strictEqual(
    testHooks.inferFailureStage(new Error('Database operation timed out after 20000ms')),
    'database',
  );

  const payload = {
    stage: 'database',
    reason: 'Query inactivity timeout',
    taskFailures: [{ component: 'palworld', message: 'timeout' }],
  };
  assert.strictEqual(
    testHooks.buildAutomaticFailureFingerprint(payload),
    testHooks.buildAutomaticFailureFingerprint({ ...payload }),
  );

  let notificationReservations = 0;
  let discordMessages = 0;
  const dedupeDatabase = {
    execute: async () => {
      notificationReservations += 1;
      return { affectedRows: notificationReservations === 1 ? 1 : 0 };
    },
  };
  const notifier = {
    notifyAutomaticBackupFailure: async () => {
      discordMessages += 1;
      return true;
    },
  };
  await testHooks.notifyAutomaticBackupFailureOnce(
    automaticBackup,
    payload,
    dedupeDatabase,
    notifier,
    new Map(),
  );
  await testHooks.notifyAutomaticBackupFailureOnce(
    automaticBackup,
    payload,
    dedupeDatabase,
    notifier,
    new Map(),
  );
  assert.strictEqual(discordMessages, 1);

  discordMessages = 0;
  const fallbackCache = new Map();
  const unavailableDatabase = { execute: async () => { throw timeout; } };
  await testHooks.notifyAutomaticBackupFailureOnce(
    automaticBackup,
    payload,
    unavailableDatabase,
    notifier,
    fallbackCache,
  );
  await testHooks.notifyAutomaticBackupFailureOnce(
    automaticBackup,
    payload,
    unavailableDatabase,
    notifier,
    fallbackCache,
  );
  assert.strictEqual(discordMessages, 1);

  console.log('automatic backup dispatch tests passed');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    log.error = originalLogError;
    log.warn = originalLogWarn;
    log.info = originalLogInfo;
  });
