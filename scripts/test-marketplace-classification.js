const assert = require('assert');
const marketplaceService = require('../src/services/marketplaceService');
const enterpriseCrypto = require('../src/services/enterpriseCrypto');

const templates = marketplaceService.extractMarketplaceTemplates({
  data: [
    {
      name: 'Template A',
      redirectUrl: 'https://example.com',
      compose: [{ repotag: 'repo/a:1' }, { repotag: 'repo/b:2' }],
    },
    {
      name: 'Terraria',
      enabled: true,
      compose: [{ repotag: 'ryshe/terraria:tshock-latest' }],
    },
    {
      name: 'Disabled template',
      enabled: false,
      compose: [{ repotag: 'repo/disabled:1' }],
    },
    {
      name: 'Missing image tag',
      compose: [{ name: 'component-without-repotag' }],
    },
  ],
});

assert.deepStrictEqual(templates, [
  { name: 'Template A', repotags: ['repo/a:1', 'repo/b:2'] },
  { name: 'Terraria', repotags: ['ryshe/terraria:tshock-latest'] },
]);
assert.strictEqual(
  marketplaceService.matchesMarketplaceRepotags(['repo/a:1', 'repo/b:2'], templates),
  true,
);
assert.strictEqual(
  marketplaceService.matchesMarketplaceRepotags(['repo/b:2', 'repo/a:1'], templates),
  false,
);
assert.strictEqual(
  marketplaceService.matchesMarketplaceRepotags(['repo/a:1'], templates),
  false,
);
assert.strictEqual(
  marketplaceService.matchesMarketplaceRepotags(
    ['ryshe/terraria:tshock-latest'],
    templates,
  ),
  true,
);
const hubTemplates = marketplaceService.extractMarketplaceTemplates([
  { name: 'MinecraftServer', compose: [{ repotag: 'itzg/minecraft-server:latest' }] },
  { name: 'PalWorld', compose: [{ repotag: 'runonflux/palworld-server-flux:latest' }] },
]);
const daily = (appName, ...repotags) => marketplaceService.matchesMarketplaceApp(
  { appName, repotags },
  hubTemplates,
);
// Another tag of the template's image, under the hub's deployment name.
assert.strictEqual(daily('minecraftserver1795714483275', 'itzg/minecraft-server:java21'), true);
assert.strictEqual(daily('MinecraftServer1795714483275', 'itzg/minecraft-server'), true);
// The same image under a name the hub does not give, or another product's name.
assert.strictEqual(daily('myserver', 'itzg/minecraft-server:java21'), false);
assert.strictEqual(daily('palworld1795714483275', 'itzg/minecraft-server:java21'), false);
assert.strictEqual(daily('minecraftserver1795714483275', 'other/minecraft-server:java21'), false);
// An exact template match needs no name.
assert.strictEqual(daily('myserver', 'itzg/minecraft-server:latest'), true);
// Images no template lists.
assert.strictEqual(daily('palworld1784368268346', 'runonflux/palworld-server-flux-wine:latest'), true);
assert.strictEqual(daily(
  'wordpress1691169388403',
  'runonflux/wp-nginx:latest',
  'mysql:8.3.0',
  'runonflux/shared-db:latest',
), true);
assert.strictEqual(daily('wordpress1691169388403', 'runonflux/wp-nginx:latest'), false);
assert.strictEqual(daily('terraria1792091497136', 'ghcr.io/pryaxis/tshock:6'), true);
// An image that serves several games is matched with its tag.
assert.strictEqual(daily('unturned1792091497136', 'ich777/steamcmd:unturned'), true);
assert.strictEqual(daily('unturned1792091497136', 'ich777/steamcmd:latest'), false);
assert.strictEqual(daily('unturned1792091497136', 'ich777/steamcmd:unturned@sha256:abc123'), true);
assert.strictEqual(daily('valheim1791000000000', 'lloesche/valheim-server'), true);
assert.strictEqual(daily('myvalheim', 'lloesche/valheim-server'), false);
// A product name that ends in a digit keeps it: the timestamp is 13 digits.
assert.strictEqual(marketplaceService.matchesMarketplaceApp(
  { appName: 'teamspeak61791000000000', repotags: ['teamspeaksystems/teamspeak6-server:6.0'] },
  [{ name: 'Teamspeak6', repotags: ['teamspeaksystems/teamspeak6-server:latest'] }],
), true);
// Without the catalogue the rules still apply.
assert.strictEqual(marketplaceService.matchesMarketplaceApp(
  { appName: 'terraria1792091497136', repotags: ['ghcr.io/pryaxis/tshock:6'] },
  null,
), true);

assert.strictEqual(marketplaceService.getMarketplaceClassificationUpdate(null, false), 0);
assert.strictEqual(marketplaceService.getMarketplaceClassificationUpdate(0, true), 1);
assert.strictEqual(marketplaceService.getMarketplaceClassificationUpdate(1, false), null);
assert.strictEqual(marketplaceService.getMarketplaceClassificationUpdate(0, false), null);
assert.strictEqual(marketplaceService.extractMarketplaceTemplates({ invalid: [] }), null);

const syncthingEntry = enterpriseCrypto.buildSyncthingAppEntry({
  name: 'deployed-app-name',
  compose: [
    { name: 'first', repotag: 'repo/a:1', containerData: 's:/data' },
    { name: 'second', repotag: 'repo/b:2', containerData: 'none' },
  ],
});
assert.deepStrictEqual(syncthingEntry, {
  appName: 'deployed-app-name',
  componentNames: ['first', 'second'],
  repotags: ['repo/a:1', 'repo/b:2'],
  containerData: ['s:/data', 'none'],
});

console.log('Marketplace classification tests passed');
