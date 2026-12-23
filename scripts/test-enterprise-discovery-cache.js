const assert = require('assert');
const {
  normalizeCacheRows,
  buildCacheUpdate,
  getReusableDiscovery,
} = require('../src/services/utils/enterpriseDiscoveryCache');

const appSpec = { name: 'enterprise-app', hash: 'hash-v1' };
const cache = normalizeCacheRows([{
  appname: appSpec.name,
  spec_hash: appSpec.hash,
  has_syncthing: 1,
  components: '["database","web"]',
  repotags: '["mysql:8","wordpress:latest"]',
}]);

const cached = getReusableDiscovery(appSpec, cache, new Map());
assert.strictEqual(cached.source, 'cache');
assert.deepStrictEqual(cached.entry.componentNames, ['database', 'web']);
assert.deepStrictEqual(cached.entry.repotags, ['mysql:8', 'wordpress:latest']);

const mixedCaseSpec = { name: 'Enterprise-App', hash: appSpec.hash };
const mixedCaseCache = normalizeCacheRows([{
  appname: 'enterprise-app',
  spec_hash: appSpec.hash,
  has_syncthing: 1,
  components: '["database"]',
  repotags: '["mysql:8"]',
}]);
assert.strictEqual(
  getReusableDiscovery(mixedCaseSpec, mixedCaseCache, new Map()).source,
  'cache',
);

const negativeCache = normalizeCacheRows([{
  appname: appSpec.name,
  spec_hash: appSpec.hash,
  has_syncthing: 0,
  components: [],
  repotags: [],
}]);
assert.strictEqual(getReusableDiscovery(appSpec, negativeCache, new Map()).entry, null);

const changedSpec = { ...appSpec, hash: 'hash-v2' };
assert.strictEqual(getReusableDiscovery(changedSpec, cache, new Map()), null);

const knownApps = new Map([[appSpec.name, {
  appname: appSpec.name,
  components: '["database"]',
  is_marketplace: 1,
}]]);
const bootstrapped = getReusableDiscovery(appSpec, new Map(), knownApps);
assert.strictEqual(bootstrapped.source, 'bootstrap');
assert.deepStrictEqual(bootstrapped.entry.componentNames, ['database']);
assert.strictEqual(bootstrapped.cacheUpdate.specHash, appSpec.hash);

const normalizedKnownApps = new Map([['enterprise-app', {
  appname: 'enterprise-app',
  components: '["database"]',
  is_marketplace: 1,
}]]);
assert.strictEqual(
  getReusableDiscovery(mixedCaseSpec, new Map(), normalizedKnownApps).source,
  'bootstrap',
);

const unclassifiedApps = new Map([[appSpec.name, {
  appname: appSpec.name,
  components: '["database"]',
  is_marketplace: null,
}]]);
assert.strictEqual(getReusableDiscovery(appSpec, new Map(), unclassifiedApps), null);

const positiveUpdate = buildCacheUpdate(appSpec, {
  appName: appSpec.name,
  componentNames: ['web'],
  repotags: ['wordpress:latest'],
});
assert.strictEqual(positiveUpdate.hasSyncthing, true);
assert.deepStrictEqual(positiveUpdate.componentNames, ['web']);

const negativeUpdate = buildCacheUpdate(appSpec, null);
assert.strictEqual(negativeUpdate.hasSyncthing, false);
assert.deepStrictEqual(negativeUpdate.componentNames, []);
assert.strictEqual(buildCacheUpdate({ name: appSpec.name }, null), null);

const withContainerData = buildCacheUpdate(appSpec, {
  appName: appSpec.name,
  componentNames: ['web'],
  repotags: ['wordpress:latest'],
  containerData: ['r:/var/www/html'],
});
assert.deepStrictEqual(withContainerData.containerData, ['r:/var/www/html']);

// A row stored before containerData was cached, for an app holding an image a
// rule may leave out of the backup, is decrypted again.
const sharedDbRow = {
  appname: appSpec.name,
  spec_hash: appSpec.hash,
  has_syncthing: 1,
  components: '["wp","mysql","operator"]',
  repotags: '["runonflux/wp-nginx:latest","mysql:8.3.0","runonflux/shared-db:latest"]',
};
assert.strictEqual(getReusableDiscovery(appSpec, normalizeCacheRows([sharedDbRow]), new Map()), null);
assert.strictEqual(getReusableDiscovery(
  appSpec,
  normalizeCacheRows([{ ...sharedDbRow, container_data: null }]),
  new Map(),
), null);

const judged = getReusableDiscovery(appSpec, normalizeCacheRows([{
  ...sharedDbRow,
  container_data: '["r:/var/www/html/","/var/lib/mysql","s:/app/dumps"]',
}]), new Map());
assert.strictEqual(judged.source, 'cache');
assert.deepStrictEqual(judged.entry.containerData, ['r:/var/www/html/', '/var/lib/mysql', 's:/app/dumps']);

// Without such an image, a row without containerData is reused as it is.
assert.strictEqual(cached.entry.containerData.length, 0);
// A row without any images (one bootstrapped from the stored components) cannot
// be judged either, with containerData null or the empty list it was stored with.
const bootstrappedRow = { ...sharedDbRow, repotags: '[]' };
assert.strictEqual(getReusableDiscovery(appSpec, normalizeCacheRows([bootstrappedRow]), new Map()), null);
assert.strictEqual(getReusableDiscovery(
  appSpec,
  normalizeCacheRows([{ ...bootstrappedRow, container_data: '[]' }]),
  new Map(),
), null);
// A row for an app with nothing synced is reused whatever its images.
assert.strictEqual(getReusableDiscovery(appSpec, normalizeCacheRows([{
  ...sharedDbRow,
  has_syncthing: 0,
}]), new Map()).entry, null);

console.log('enterprise discovery cache tests passed');
