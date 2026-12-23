const assert = require('assert');
const { buildSyncthingAppEntry } = require('../src/services/enterpriseCrypto');
const {
  ruleLeavingOut,
  anyImageMayBeLeftOut,
  componentsToBackUp,
} = require('../src/services/utils/componentsNotBackedUp');

const operator = (containerData, repotag = 'runonflux/shared-db:latest') => ({ repotag, containerData });

// The operator's synced snapshot folder, alone, is left out.
assert.strictEqual(ruleLeavingOut(operator('s:/app/dumps')).id, 'shared-db-snapshots');
assert.strictEqual(ruleLeavingOut(operator('r:/app/dumps')).id, 'shared-db-snapshots');
assert.strictEqual(ruleLeavingOut(operator('/app/dumps')).id, 'shared-db-snapshots');
assert.strictEqual(ruleLeavingOut(operator('s:/app/dumps', 'runonflux/shared-db')).id, 'shared-db-snapshots');
assert.strictEqual(ruleLeavingOut(operator('s:/app/dumps', 'RunOnFlux/Shared-DB:latest-mysql')).id, 'shared-db-snapshots');

// The bundled image holds the database itself in /app/db.
assert.strictEqual(ruleLeavingOut(operator('s:/app/dumps|/app/db')), null);
// The operator laid out without the snapshot folder.
assert.strictEqual(ruleLeavingOut(operator('/var/lib/operator')), null);
// Another image's /app/dumps is that image's data.
assert.strictEqual(ruleLeavingOut(operator('s:/app/dumps', 'someone/dumper:1')), null);
assert.strictEqual(ruleLeavingOut(operator('s:/app/dumps', 'runonflux/shared-db-tools:1')), null);
assert.strictEqual(ruleLeavingOut({}), null);

assert.strictEqual(anyImageMayBeLeftOut(['runonflux/wp-nginx:latest', 'runonflux/shared-db:latest']), true);
assert.strictEqual(anyImageMayBeLeftOut(['runonflux/wp-nginx:latest', 'mysql:8.3.0']), false);
assert.strictEqual(anyImageMayBeLeftOut(undefined), false);

// The WordPress template as registered on the network.
const wordpress = buildSyncthingAppEntry({
  name: 'wordpress1794104881549',
  version: 8,
  compose: [
    { name: 'wp', repotag: 'runonflux/wp-nginx:latest', containerData: 'r:/var/www/html/' },
    { name: 'mysql', repotag: 'mysql:8.3.0', containerData: '/var/lib/mysql' },
    { name: 'operator', repotag: 'runonflux/shared-db:latest', containerData: 's:/app/dumps' },
  ],
});
assert.deepStrictEqual(componentsToBackUp(wordpress), ['wp', 'mysql']);
// Marketplace classification compares the whole image list, so it stays whole.
assert.deepStrictEqual(wordpress.componentNames, ['wp', 'mysql', 'operator']);
assert.deepStrictEqual(wordpress.repotags, ['runonflux/wp-nginx:latest', 'mysql:8.3.0', 'runonflux/shared-db:latest']);
assert.deepStrictEqual(wordpress.containerData, ['r:/var/www/html/', '/var/lib/mysql', 's:/app/dumps']);

const bundled = buildSyncthingAppEntry({
  name: 'shareddb-bundled',
  version: 8,
  compose: [
    { name: 'operator', repotag: 'runonflux/shared-db:latest-mysql', containerData: 's:/app/dumps|/app/db' },
  ],
});
assert.deepStrictEqual(componentsToBackUp(bundled), ['operator']);

// A component whose containerData is not known is backed up.
assert.deepStrictEqual(componentsToBackUp({
  componentNames: ['wp', 'mysql', 'operator'],
  repotags: [],
  containerData: [],
}), ['wp', 'mysql', 'operator']);
assert.deepStrictEqual(componentsToBackUp({ componentNames: ['main'] }), ['main']);

// An app is never left with nothing to back up.
assert.deepStrictEqual(componentsToBackUp({
  componentNames: ['operator'],
  repotags: ['runonflux/shared-db:latest'],
  containerData: ['s:/app/dumps'],
}), ['operator']);
assert.deepStrictEqual(componentsToBackUp({ componentNames: [] }), []);

// A single-component app reads its containerData from the spec itself.
const legacy = buildSyncthingAppEntry({ name: 'legacy', version: 3, containerData: 's:/data' });
assert.deepStrictEqual(legacy.containerData, ['s:/data']);
assert.deepStrictEqual(componentsToBackUp(legacy), ['main']);

console.log('components not backed up tests passed');
