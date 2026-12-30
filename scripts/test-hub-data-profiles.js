/* eslint-disable no-await-in-loop */
const assert = require('assert');
const backupProfiles = require('../src/services/utils/backupProfiles');

const OLD = '2026-01-01T00:00:00Z';
const file = (name, size = 10) => ({
  name, size, isFile: true, isDirectory: false, modifiedAt: OLD,
});
const dir = (name, size = 100) => ({
  name, size, isFile: false, isDirectory: true, modifiedAt: OLD,
});

// What every hub image keeps in flux/: state to keep, and what must be left out.
const FLUX = [
  file('state.json'), dir('backups', 5000), dir('uploads'), file('restore-pending.json'),
  file('new-world.json'), dir('.flux-restore-x'), file('flux.log'),
  file('plugin-ops.json'), dir('plugins-pending'), file('pending.json'), file('settings-pending.json'),
  file('admins-pending.json'), file('prospect-choice.json'),
  // quarantined by an image: archived item by item
  dir('corrupt'), dir('unsaved-worlds'),
];

// id, the marketplace component, the image, the volume (folder -> entries) and
// what the archive takes from it, relative to appdata.
const CASES = [
  {
    id: 'tmodloader-data',
    component: 'tmodloadertmodloader',
    repotag: 'runonflux/tmodloader-server-flux',
    volume: { '': [dir('flux', 6000), dir('Worlds'), dir('Mods'), file('banlist.txt')], flux: FLUX, Worlds: [file('a.wld'), file('a.twld'), file('a.wld.bak'), file('a.twld.bak2'), dir('Backups')] },
    sources: [
      'flux/state.json',
      'Worlds/a.wld',
      'Worlds/a.twld',
      'Mods',
      'banlist.txt',
    ],
  },
  {
    id: 'icarus-data',
    component: 'icarusicarus',
    repotag: 'runonflux/icarus-server-flux',
    volume: { '': [dir('flux', 6000), dir('PlayerData'), dir('Config'), dir('Lists'), dir('Mods')], flux: FLUX },
    sources: [
      'flux/state.json',
      'PlayerData',
      'Config',
      'Lists',
      'Mods',
    ],
  },
  {
    id: 'sotf-data',
    component: 'sonsoftheforestsonsoftheforest',
    repotag: 'runonflux/sotf-server-flux',
    volume: { '': [dir('flux', 6000), dir('userdata')], flux: FLUX },
    sources: [
      'flux/state.json',
      'userdata',
    ],
  },
  {
    id: 'dst-data',
    component: 'dontstarvetogetherdontstarvetogether',
    repotag: 'runonflux/dst-server-flux',
    volume: { '': [dir('flux', 6000), dir('Cluster_1')], flux: FLUX },
    sources: [
      'flux/state.json',
      'Cluster_1',
    ],
  },
  {
    id: 'corekeeper-data',
    component: 'corekeepercorekeeper',
    repotag: 'runonflux/corekeeper-server-flux',
    volume: { '': [dir('flux', 6000), dir('DedicatedServer'), dir('Mods'), dir('Mods.disabled')], flux: FLUX },
    sources: [
      'flux/state.json',
      'DedicatedServer',
      'Mods',
      'Mods.disabled',
    ],
  },
  {
    id: 'cs2-data',
    component: 'counterstrike2counterstrike2',
    repotag: 'runonflux/cs2-server-flux',
    volume: { '': [dir('flux', 6000), dir('cfg'), dir('css'), file('banned_user.cfg')], flux: FLUX },
    sources: [
      'flux/state.json',
      'cfg',
      'css',
      'banned_user.cfg',
    ],
  },
  {
    id: 'truckersim-data',
    component: 'eurotrucksimulator2eurotrucksimulator2',
    repotag: 'runonflux/truckersim-server-flux',
    volume: { '': [dir('flux', 6000), dir('Euro Truck Simulator 2')], flux: FLUX },
    sources: [
      'flux/state.json',
      'Euro Truck Simulator 2',
    ],
  },
  {
    id: 'abioticfactor-data',
    component: 'abioticfactorabioticfactor',
    repotag: 'runonflux/abioticfactor-server-flux',
    volume: {
      '': [dir('flux', 6000), dir('SaveGames')], flux: FLUX, SaveGames: [dir('Server')], 'SaveGames/Server/Worlds': [dir('Cascade')], 'SaveGames/Server': [dir('Worlds'), dir('Sandbox'), file('Admin.ini'), dir('Backups')],
    },
    sources: [
      'flux/state.json',
      'SaveGames/Server/Worlds/Cascade',
      'SaveGames/Server/Sandbox',
      'SaveGames/Server/Admin.ini',
    ],
  },
  {
    id: 'beammp-data',
    component: 'beammpbeammp',
    repotag: 'runonflux/beammp-server-flux',
    volume: { '': [dir('flux', 6000), dir('Resources'), file('ServerConfig.toml')], flux: FLUX },
    sources: [
      'flux/state.json',
      'Resources',
      'ServerConfig.toml',
    ],
  },
  {
    id: 'unturned-data',
    component: 'unturnedunturned',
    repotag: 'runonflux/unturned-server-flux',
    volume: { '': [dir('flux', 6000), dir('Default')], flux: FLUX },
    sources: [
      'flux/state.json',
      'Default',
    ],
  },
  {
    id: 'foundry-data',
    component: 'foundryfoundry',
    repotag: 'runonflux/foundry-server-flux',
    volume: { '': [dir('flux', 6000), dir('persistent')], flux: FLUX },
    sources: [
      'flux/state.json',
      'persistent',
    ],
  },
  {
    id: 'theforest-data',
    component: 'theforesttheforest',
    repotag: 'runonflux/theforest-server-flux',
    volume: { '': [dir('flux', 6000), dir('saves'), file('config.cfg')], flux: FLUX },
    sources: [
      'flux/state.json',
      'saves',
      'config.cfg',
    ],
  },
  {
    id: 'barotrauma-data',
    component: 'barotraumabarotrauma',
    repotag: 'runonflux/barotrauma-server-flux',
    volume: { '': [dir('flux', 6000), dir('Config'), dir('Mods'), dir('GameData')], flux: FLUX },
    sources: [
      'flux/state.json',
      'Config',
      'Mods',
      'GameData',
    ],
  },
  {
    id: 'killingfloor2-data',
    component: 'killingfloor2killingfloor2',
    repotag: 'runonflux/killingfloor2-server-flux',
    volume: { '': [dir('flux', 6000), dir('Config')], flux: FLUX },
    sources: [
      'flux/state.json',
      'Config',
    ],
  },
];

async function main() {
  for (let i = 0; i < CASES.length; i += 1) {
    const {
      id, component, repotag, volume, sources,
    } = CASES[i];
    const appname = `${component}1790000000000`;
    const byName = backupProfiles.profileForComponent({
      appname, component, repotag: null, componentCount: 1,
    });
    assert.strictEqual(byName?.id, id, `${component} by component`);
    const byImage = backupProfiles.profileForComponent({
      appname: 'x1', component: 'server', repotag: `${repotag}:1.0.0`, componentCount: 1,
    });
    assert.strictEqual(byImage?.id, id, `${repotag} by image`);

    const plan = async (tree) => backupProfiles.planProfiledArchive(
      byName,
      await backupProfiles.collectProfileListings(byName, async (folder) => tree[folder] || null),
    );
    const planned = await plan(volume);
    assert.strictEqual(planned.fits, true, `${id}: ${planned.reason}`);
    assert.deepStrictEqual(
      planned.sources.slice(1).map((source) => source.replace(/^appdata\//, '')).sort(),
      [...sources].sort(),
      id,
    );
    // A volume without the image's flux/ folder is another layout: full backup.
    const other = { ...volume, '': volume[''].filter((item) => item.name !== 'flux'), flux: null };
    assert.strictEqual((await plan(other)).fits, false, `${id} without flux/`);
    // A sync caught half-way is listed again, not archived.
    const arriving = { ...volume, '': [...volume[''], { ...file('.syncthing.save.tmp'), modifiedAt: new Date().toISOString() }] };
    assert.strictEqual((await plan(arriving)).unsettled, true, `${id} while syncing`);
    // The same inside every folder an entry of its own lists.
    const temp = { ...file('.syncthing.save.tmp'), modifiedAt: new Date().toISOString() };
    const listed = byName.include.filter((entry) => entry.path && entry.path !== 'flux' && !entry.latest);
    for (let j = 0; j < listed.length; j += 1) {
      const { path } = listed[j];
      if (volume[path]) {
        const inside = { ...volume, [path]: [...volume[path], temp] };
        assert.strictEqual((await plan(inside)).unsettled, true, `${id} while syncing ${path}`);
      }
    }
    // Nothing asked of the next start after the backup is left to run after a restore.
    const [rule] = byName.restoreClear;
    assert.strictEqual(rule.folder, 'flux', id);
    ['restore-request', 'restore-pending.json', 'new-world.json', 'plugin-ops.json', 'pending.json', 'admins-pending.json']
      .forEach((name) => assert(rule.name.test(name), `${id} clears ${name}`));
    ['state.json', 'settings.json', 'worlds-seen.json', 'mods.json']
      .forEach((name) => assert(!rule.name.test(name), `${id} keeps ${name}`));
  }
  const ats = backupProfiles.profileForComponent({
    appname: 'americantrucksimulator1790000000000', component: 'americantrucksimulatoramericantrucksimulator', repotag: null, componentCount: 1,
  });
  assert.strictEqual(ats?.id, 'truckersim-data', 'American Truck Simulator by component');
  const kf2 = CASES.find((item) => item.id === 'killingfloor2-data');
  const profile = backupProfiles.profileForComponent({
    appname: 'x1', component: kf2.component, repotag: null, componentCount: 1,
  });
  const emptyFlux = { ...kf2.volume, flux: [dir('backups'), file('restore-pending.json')] };
  const listed = await backupProfiles.collectProfileListings(profile, async (folder) => emptyFlux[folder] || null);
  assert.strictEqual(backupProfiles.planProfiledArchive(profile, listed).fits, false, 'nothing to restore into flux/');
  // An image that takes requests cannot be planned without something to restore
  // into flux/, or they would never be cleared.
  CASES.forEach(({ id, component }) => {
    const found = backupProfiles.profileForComponent({
      appname: 'x1', component, repotag: null, componentCount: 1,
    });
    const flux = found.include.find((entry) => entry.path === 'flux');
    assert.strictEqual(flux.required, id !== 'unturned-data', `${id} flux/ required`);
  });
  // A log that grew while the archive was written does not send it back to the full backup.
  const logs = { 'truckersim-data': ['Euro Truck Simulator 2', 'server.log.txt'] };
  Object.entries(logs).forEach(([id, [home, name]]) => {
    const { component } = CASES.find((item) => item.id === id);
    const found = backupProfiles.profileForComponent({
      appname: 'x1', component, repotag: null, componentCount: 1,
    });
    const listing = (size) => ({ '': [{ ...dir(home), children: [file(name, size)] }] });
    assert.strictEqual(backupProfiles.sameListings(listing(10), listing(20), found.ignoreChanges), true, `${id} ${name}`);
  });
  // What an image quarantined goes in item by item, however many there are, so a
  // restore leaves what was quarantined after the backup where it is.
  const many = Array.from({ length: 25 }, (_, n) => dir(`World-${n}`));
  const abiotic = CASES.find((item) => item.id === 'abioticfactor-data');
  const quarantine = backupProfiles.profileForComponent({
    appname: 'x1', component: abiotic.component, repotag: null, componentCount: 1,
  });
  const held = { ...abiotic.volume, 'flux/unsaved-worlds': many, 'flux/corrupt': [file('a.json')] };
  const planned = backupProfiles.planProfiledArchive(
    quarantine,
    await backupProfiles.collectProfileListings(quarantine, async (folder) => held[folder] || null),
  );
  assert.strictEqual(planned.fits, true, planned.reason);
  assert(planned.sources.includes('appdata/flux/unsaved-worlds/World-24'));
  assert(planned.sources.includes('appdata/flux/corrupt/a.json'));
  assert(!planned.sources.includes('appdata/flux/unsaved-worlds'));
  console.log(`Hub data profile tests passed (${CASES.length} games)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
