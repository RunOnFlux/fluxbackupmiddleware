const assert = require('assert');
const { testHooks } = require('../src/services/backupService');
const backupService = require('../src/services/backupService');
const fluxOS = require('../src/services/fluxOsService');
const marketplaceService = require('../src/services/marketplaceService');
const log = require('../src/lib/log');

assert.strictEqual(testHooks.normalizeAppName('dcmsbackend'), 'dcmsbackend');
assert.strictEqual(testHooks.normalizeAppName('DCMSBackend'), 'dcmsbackend');
assert.strictEqual(testHooks.normalizeAppName('  palworld1788433315709  '), 'palworld1788433315709');
assert.strictEqual(testHooks.normalizeAppName(null), '');

const existingApps = [{ appname: 'dcmsbackend' }];
const existingAppsByName = new Map(
  existingApps.map((app) => [testHooks.normalizeAppName(app.appname), app]),
);
const discoveredApps = [
  { appName: 'DCMSBackend' },
  { appName: 'palworld1788433315709' },
];
const newApps = discoveredApps.filter(
  (app) => !existingAppsByName.has(testHooks.normalizeAppName(app.appName)),
);

assert.deepStrictEqual(newApps, [{ appName: 'palworld1788433315709' }]);

async function testIdempotentUpsert() {
  let capturedSql;
  let capturedParams;
  const database = {
    async execute(sql, params) {
      capturedSql = sql;
      capturedParams = params;
      return { affectedRows: 2 };
    },
  };

  const startedAt = Date.now();
  const result = await testHooks.upsertAutomaticBackupApp(database, {
    appName: 'palworld1788433315709',
    componentNames: ['palworld'],
  }, 1);

  assert.strictEqual(result.affectedRows, 2);
  assert.match(capturedSql, /ON DUPLICATE KEY UPDATE/);
  assert.strictEqual(capturedParams.length, 4);
  assert.deepStrictEqual(capturedParams.slice(0, 3), [
    'palworld1788433315709',
    '["palworld"]',
    1,
  ]);
  assert(Number.isSafeInteger(capturedParams[3]));
  assert(capturedParams[3] >= startedAt && capturedParams[3] <= Date.now());
}

async function testRulesWithoutCatalogue() {
  const originalDiscover = fluxOS.discoverAppsWithSyncthing;
  const originalGetTemplates = marketplaceService.getMarketplaceTemplates;
  const originalLogInfo = log.info;
  const originalLogWarn = log.warn;
  const inserted = {};
  const classified = [];
  const listed = (appName) => ({
    appName, componentNames: ['terraria'], repotags: ['ghcr.io/pryaxis/tshock:6'],
  });
  const other = (appName) => ({ appName, componentNames: ['a'], repotags: ['repo:a'] });
  const database = {
    async execute(sql, params = []) {
      if (sql.includes('SELECT appname, components')) {
        return ['terraria1792091497136', 'other-existing']
          .map((appname) => ({ appname, components: '["terraria"]', is_marketplace: null }));
      }
      if (sql.includes('INSERT INTO automatic_backups')) {
        [, , inserted[params[0]]] = params;
        return { affectedRows: 1 };
      }
      if (sql.includes('SET is_marketplace')) classified.push(params[1]);
      return sql.includes('SELECT') ? [] : { affectedRows: 1 };
    },
  };

  try {
    testHooks.setDatabaseForTests(database);
    fluxOS.discoverAppsWithSyncthing = async () => ({
      apps: [
        listed('terraria1792091497136'), other('other-existing'),
        listed('terraria1795000000000'), other('other-new'),
      ],
      cacheUpdates: [],
      currentEnterpriseAppNames: [],
      unresolvedEnterpriseAppNames: new Set(),
    });
    marketplaceService.getMarketplaceTemplates = async () => null;
    log.info = () => {};
    log.warn = () => {};

    await backupService.syncSyncthingApps();

    assert.deepStrictEqual(classified, ['terraria1792091497136']);
    assert.strictEqual(inserted.terraria1795000000000, 1);
    assert.strictEqual(inserted['other-new'], null);
  } finally {
    testHooks.setDatabaseForTests(null);
    fluxOS.discoverAppsWithSyncthing = originalDiscover;
    marketplaceService.getMarketplaceTemplates = originalGetTemplates;
    log.info = originalLogInfo;
    log.warn = originalLogWarn;
  }
}

async function testPerRecordFailureIsolation() {
  const originalDiscover = fluxOS.discoverAppsWithSyncthing;
  const originalGetTemplates = marketplaceService.getMarketplaceTemplates;
  const originalLogInfo = log.info;
  const originalLogError = log.error;
  const completedOperations = [];
  const errors = [];
  let cacheInsert = 0;

  const database = {
    async execute(sql, params = []) {
      if (sql.includes('SELECT appname, components')) {
        return [
          { appname: 'existing-present-a', components: '["a"]', is_marketplace: null },
          { appname: 'existing-present-b', components: '["b"]', is_marketplace: null },
          { appname: 'expired-fail', components: '["old"]', is_marketplace: 0 },
          { appname: 'expired-success', components: '["old"]', is_marketplace: 0 },
        ];
      }
      if (sql.includes('SELECT appname, spec_hash')) return [];
      if (sql.includes('INSERT INTO enterprise_app_discovery')) {
        cacheInsert += 1;
        if (cacheInsert === 1) throw new Error('cache row failed');
        completedOperations.push('cache-success');
        return { affectedRows: 1 };
      }
      if (sql.includes('DELETE FROM enterprise_app_discovery')) {
        throw new Error('cache cleanup failed');
      }
      if (sql.includes('INSERT INTO automatic_backups')) {
        if (params[0] === 'new-fail') throw new Error('new app failed');
        completedOperations.push(`insert:${params[0]}`);
        return { affectedRows: 1 };
      }
      if (sql.includes('SET is_marketplace')) {
        if (params[1] === 'existing-present-a') throw new Error('classification failed');
        completedOperations.push(`classification:${params[1]}`);
        return { affectedRows: 1 };
      }
      if (sql.includes('SET expire_counter')) {
        if (params[0] === 'expired-fail') throw new Error('expiration failed');
        completedOperations.push(`expiration:${params[0]}`);
        return { affectedRows: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  try {
    testHooks.setDatabaseForTests(database);
    fluxOS.discoverAppsWithSyncthing = async () => ({
      apps: [
        { appName: 'existing-present-a', componentNames: ['a'], repotags: ['repo:a'] },
        { appName: 'existing-present-b', componentNames: ['b'], repotags: ['repo:b'] },
        { appName: 'new-fail', componentNames: ['new'], repotags: ['repo:new'] },
        { appName: 'new-success', componentNames: ['new'], repotags: ['repo:new'] },
      ],
      cacheUpdates: [
        {
          appname: 'cache-fail', specHash: 'one', hasSyncthing: true, componentNames: [], repotags: [],
        },
        {
          appname: 'cache-success', specHash: 'two', hasSyncthing: true, componentNames: [], repotags: [],
        },
      ],
      currentEnterpriseAppNames: ['enterprise-current'],
      unresolvedEnterpriseAppNames: new Set(),
    });
    marketplaceService.getMarketplaceTemplates = async () => [
      { repotags: ['repo:a'] },
      { repotags: ['repo:b'] },
      { repotags: ['repo:new'] },
    ];
    log.info = () => {};
    log.error = (message) => { errors.push(String(message)); };

    await backupService.syncSyncthingApps();

    assert(completedOperations.includes('cache-success'));
    assert(completedOperations.includes('insert:new-success'));
    assert(completedOperations.includes('classification:existing-present-b'));
    assert(completedOperations.includes('expiration:expired-success'));
    assert(errors.some((message) => message.includes('cache-fail')));
    assert(errors.some((message) => message.includes('new-fail')));
    assert(errors.some((message) => message.includes('existing-present-a')));
    assert(errors.some((message) => message.includes('expired-fail')));
    assert(!errors.some((message) => message.includes('Error syncing Syncthing apps')));
  } finally {
    testHooks.setDatabaseForTests(null);
    fluxOS.discoverAppsWithSyncthing = originalDiscover;
    marketplaceService.getMarketplaceTemplates = originalGetTemplates;
    log.info = originalLogInfo;
    log.error = originalLogError;
  }
}

async function testManualSyncOverlapProtection() {
  let releaseFirstRun;
  const firstRunGate = new Promise((resolve) => { releaseFirstRun = resolve; });
  const firstRun = testHooks.runSyncthingSyncNow(async () => {
    await firstRunGate;
    return { success: true, discoveredApps: 1 };
  });

  const overlappingRun = await testHooks.runSyncthingSyncNow(async () => ({
    success: true,
  }));
  assert.deepStrictEqual(overlappingRun, {
    started: false,
    reason: 'Syncthing discovery is already running',
  });

  releaseFirstRun();
  assert.deepStrictEqual(await firstRun, {
    started: true,
    result: { success: true, discoveredApps: 1 },
  });

  await assert.rejects(
    testHooks.runSyncthingSyncNow(async () => { throw new Error('forced failure'); }),
    /forced failure/,
  );
  const runAfterFailure = await testHooks.runSyncthingSyncNow(async () => ({ success: true }));
  assert.strictEqual(runAfterFailure.started, true);
}

const WORDPRESS = {
  appName: 'wordpress1794104881549',
  componentNames: ['wp', 'mysql', 'operator'],
  repotags: ['runonflux/wp-nginx:latest', 'mysql:8.3.0', 'runonflux/shared-db:latest'],
  containerData: ['r:/var/www/html/', '/var/lib/mysql', 's:/app/dumps'],
};

async function testNewAppTakesTheComponentsItBacksUp() {
  let capturedParams;
  const database = {
    async execute(sql, params) {
      capturedParams = params;
      return { affectedRows: 1 };
    },
  };
  await testHooks.upsertAutomaticBackupApp(database, WORDPRESS, 1);
  assert.strictEqual(capturedParams[1], '["wp","mysql"]');
}

async function testExistingAppComponentsFollowTheRules() {
  const originalDiscover = fluxOS.discoverAppsWithSyncthing;
  const originalGetTemplates = marketplaceService.getMarketplaceTemplates;
  const originalLogInfo = log.info;
  const componentUpdates = [];
  const marketplaceUpdates = [];

  const database = {
    async execute(sql, params = []) {
      if (sql.includes('SELECT appname, components')) {
        return [
          { appname: WORDPRESS.appName, components: '["wp","mysql","operator"]', is_marketplace: 1 },
          { appname: 'unchanged', components: '["a"]', is_marketplace: 0 },
        ];
      }
      if (sql.includes('SELECT appname, spec_hash')) return [];
      if (sql.includes('DELETE FROM enterprise_app_discovery')) return { affectedRows: 0 };
      if (sql.includes('SET components')) {
        componentUpdates.push(params);
        return { affectedRows: 1 };
      }
      if (sql.includes('SET is_marketplace')) {
        marketplaceUpdates.push(params);
        return { affectedRows: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  try {
    testHooks.setDatabaseForTests(database);
    fluxOS.discoverAppsWithSyncthing = async () => ({
      apps: [
        WORDPRESS,
        { appName: 'unchanged', componentNames: ['a'], repotags: ['repo:a'] },
      ],
      cacheUpdates: [],
      currentEnterpriseAppNames: [],
      unresolvedEnterpriseAppNames: new Set(),
    });
    marketplaceService.getMarketplaceTemplates = async () => [{ repotags: WORDPRESS.repotags }];
    log.info = () => {};

    const result = await backupService.syncSyncthingApps();

    assert.deepStrictEqual(componentUpdates, [['["wp","mysql"]', WORDPRESS.appName]]);
    assert.strictEqual(result.refreshedComponents, 1);
    assert.strictEqual(result.componentRefreshFailures, 0);
    // The whole image list still matches the marketplace template.
    assert.deepStrictEqual(marketplaceUpdates, []);
    assert.strictEqual(result.classificationFailures, 0);
  } finally {
    testHooks.setDatabaseForTests(null);
    fluxOS.discoverAppsWithSyncthing = originalDiscover;
    marketplaceService.getMarketplaceTemplates = originalGetTemplates;
    log.info = originalLogInfo;
  }
}

Promise.all([
  testIdempotentUpsert(),
  testNewAppTakesTheComponentsItBacksUp(),
  testPerRecordFailureIsolation(),
  testManualSyncOverlapProtection(),
]).then(() => testExistingAppComponentsFollowTheRules()).then(() => testRulesWithoutCatalogue()).then(() => {
  console.log('Syncthing app sync normalization and idempotency tests passed');
})
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
