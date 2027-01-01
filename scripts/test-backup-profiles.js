const assert = require('assert');

// fluxOsService calls axios(config) directly, so the mock replaces the module
// itself before anything requires it.
const calls = [];
let routes = [];
// Asked by every profiled archive before it writes; absent unless a test says otherwise.
const markerAbsent = {
  match: (r) => r.method === 'get' && /\/apps\/getfolderinfo\/[^/]+\/[^/]+\/appdata%2F\.flux-backup$/.test(r.url),
  reply: () => ({
    status: 200,
    headers: {},
    data: { status: 'error', data: { code: 'ENOENT', message: "ENOENT: no such file or directory, realpath '/x'" } },
  }),
};
// Clearing a partial archive's own slot before a fallback: removeobject
// answers success whether or not the file was there.
const profileSlotCleared = {
  match: (r) => r.method === 'get' && /\/apps\/removeobject\/[^/]+\/[^/]+\/backup%2Flocal%2Fflux-profile_[^/]+\.tar\.gz$/.test(r.url),
  reply: () => ({ status: 200, headers: {}, data: { status: 'success', data: {} } }),
};
async function axiosMock(request) {
  if (request.url === 'https://api.runonflux.io/fluxstatistics;csv') {
    return { status: 200, data: '# pxname,svname,status\napirunonfluxiobackend,server1_203.0.113.11,UP\napirunonfluxiobackend,server2_203.0.113.12,UP\napirunonfluxiobackend,server3_203.0.113.13,UP' };
  }
  const registryRequest = /^https:\/\/203-0-113-1[123]-16127\.node\.api\.runonflux\.io/.test(request.url);
  const routedRequest = registryRequest ? { ...request, url: request.url.replace(/^https:\/\/[^/]+/, 'https://api.runonflux.io') } : request;

  if (request.headers?.zelidauth) {
    assert.strictEqual(request.maxRedirects, 0, 'Authenticated node requests must not follow redirects');
    assert.strictEqual(request.httpsAgent.options.rejectUnauthorized, true, 'Authenticated HTTPS requests must verify certificates');
  }
  calls.push(routedRequest);
  const route = routes.find((candidate) => candidate.match(routedRequest))
    || (markerAbsent.match(routedRequest) ? markerAbsent : null)
    || (profileSlotCleared.match(routedRequest) ? profileSlotCleared : null);
  if (!route) throw new Error(`Unexpected routedRequest in test: ${routedRequest.method} ${routedRequest.url}`);
  const response = await route.reply(routedRequest);
  if (registryRequest && routedRequest.url.includes('/apps/appspecifications/') && response.data?.status === 'success') {
    response.data.data = {
      owner: 'owner', height: 1000000, expire: 1000, ...response.data.data,
    };
  }
  return response;
}
axiosMock.get = async (url, options) => axiosMock({ method: 'get', url, ...options });
axiosMock.post = async (url, data, options) => axiosMock({
  method: 'post', url, data, ...options,
});
require.cache[require.resolve('axios')] = {
  id: require.resolve('axios'), filename: require.resolve('axios'), loaded: true, exports: axiosMock,
};

// Vault reads the gitignored secrets.json, which a checkout without credentials
// does not have; nothing here signs anything.
const Module = require('module');
const path = require('path');

const fakeSecrets = path.resolve(__dirname, '../secrets.test-stub.json');
// eslint-disable-next-line no-underscore-dangle
const originalResolve = Module._resolveFilename;
// eslint-disable-next-line no-underscore-dangle
Module._resolveFilename = function resolveWithSecretsStub(request, parent, ...rest) {
  if (request === '../../secrets') return fakeSecrets;
  return originalResolve.call(this, request, parent, ...rest);
};
require.cache[fakeSecrets] = {
  id: fakeSecrets, filename: fakeSecrets, loaded: true, exports: {},
};

const log = require('../src/lib/log');
const backupProfiles = require('../src/services/utils/backupProfiles');
const allProfiles = require('../config/backupProfiles');
const idService = require('../src/services/idService');
const fluxOS = require('../src/services/fluxOsService');
const registryConsensus = require('../src/services/utils/registryConsensus');
const enterpriseCrypto = require('../src/services/enterpriseCrypto');
const backupService = require('../src/services/backupService');

const { testHooks: backupHooks } = backupService;

const NODE = 'https://10.0.0.2:16127';

const APP = 'dragonwilds1790000000000';
const COMPONENT = 'dragonwilds';
const IMAGE = 'indifferentbroccoli/runescape-dragonwilds-server-docker:latest';
const profile = backupProfiles.profileForComponent({
  appname: APP, component: COMPONENT, repotag: IMAGE, componentCount: 1,
});
const success = (data) => ({ status: 200, headers: {}, data: { status: 'success', data } });
const missing = () => ({
  status: 200,
  headers: {},
  data: { status: 'error', data: { code: 'ENOENT', message: "ENOENT: no such file or directory, realpath '/x'" } },
});
const folderRoute = (folder, reply) => ({
  match: (r) => r.method === 'get' && r.url === `${NODE}/apps/getfolderinfo/${APP}/${COMPONENT}/${encodeURIComponent(folder)}`,
  reply,
});
const anyCreateFolder = {
  match: (r) => r.url.startsWith(`${NODE}/apps/createfolder/`),
  reply: () => ({ status: 200, headers: {}, data: { status: 'error', data: { code: 'EEXIST', message: 'already exists' } } }),
};

// The layout of a real Dragonwilds volume (backup taken 2026-09-17).
const worldFolders = (saveGames = [{ name: 'Vanhiem.sav', isFile: true, size: 122727 }]) => [
  folderRoute('appdata/RSDragonwilds/Saved/SaveGames', () => success(saveGames)),
  folderRoute('appdata/RSDragonwilds/Saved/Config', () => success([{ name: 'LinuxServer', isDirectory: true, size: 9912 }])),
  folderRoute('appdata/RSDragonwilds/Content/Paks/~mods', missing),
];

function compressRoute(jobStatuses, statusUrl) {
  let polls = 0;
  return [
    {
      match: (r) => r.method === 'post' && r.url === `${NODE}/apps/compressobject`,
      reply: () => ({ status: 202, headers: {}, data: { status: 'success', data: { jobId: 'job-1', statusUrl } } }),
    },
    {
      match: (r) => r.method === 'get' && r.url === `${NODE}/apps/operations/job-1`,
      reply: () => {
        const status = jobStatuses[Math.min(polls, jobStatuses.length - 1)];
        polls += 1;
        return {
          status: 200,
          headers: {},
          data: { status: 'success', data: { status, ...(status === 'Failed' ? { error: { detail: 'tar: disk full' } } : {}) } },
        };
      },
    },
  ];
}

async function main() {
  log.info = () => {};
  log.warn = () => {};
  log.error = () => {};
  // Every wait in the node code is a setTimeout; none of them matters here.
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    // --- matching ------------------------------------------------------------
    // The games hub's rule: the game is named by the app, the component or the
    // image, and any one is enough.
    assert.strictEqual(profile.id, 'dragonwilds-world');
    const byComponent = (component, extra = {}) => backupProfiles.profileForComponent({
      appname: 'x1', component, repotag: null, componentCount: 1, ...extra,
    });
    assert.strictEqual(byComponent('dragonwilds'), profile, 'hub plan component');
    assert.strictEqual(byComponent('DragonwildsDragonwilds'), profile, 'marketplace component, any case');
    assert.strictEqual(byComponent('web', { repotag: 'runonflux/dragonwilds-server:2.0' }), profile, 'our own image would still match');
    assert.strictEqual(byComponent('web', { appname: 'dragonwilds1790000000000' }), profile, 'app name, single component');
    assert.strictEqual(byComponent('web', { appname: 'dragonwilds1790000000000', componentCount: 2 }), null, 'app name says nothing about which of several components');
    assert.strictEqual(byComponent('mydragonwilds'), null, 'component rule is anchored, as in the hub');
    assert.strictEqual(byComponent('enshrouded', { repotag: 'mornedhels/enshrouded-server:latest', appname: 'enshrouded1' }), null);

    // No image needed: an enterprise spec read from the chain has none.
    const resolved = backupProfiles.resolveComponentProfiles(APP, [COMPONENT]);
    assert.deepStrictEqual(Object.keys(resolved), [COMPONENT]);
    assert.strictEqual(backupProfiles.resolveComponentProfiles(APP, [COMPONENT, 'db']), null, 'all components need a profile');
    assert.strictEqual(backupProfiles.resolveComponentProfiles('dragonwilds1', ['web'], { componentCount: 3 }), null);
    assert.strictEqual(backupProfiles.resolveComponentProfiles(APP, []), null);

    // --- planning ------------------------------------------------------------
    const plan = backupProfiles.planProfiledArchive(profile, {
      'RSDragonwilds/Saved/SaveGames': [{ name: 'W.sav', isFile: true, size: 10 }],
      'RSDragonwilds/Saved/Config': [],
      'RSDragonwilds/Content/Paks/~mods': null,
    });
    assert.deepStrictEqual(plan, {
      fits: true,
      sources: ['appdata/.flux-backup', 'appdata/RSDragonwilds/Saved/SaveGames', 'appdata/RSDragonwilds/Saved/Config'],
      bytes: 10,
    });
    assert.strictEqual(backupProfiles.planProfiledArchive(profile, { 'RSDragonwilds/Saved/SaveGames': null }).fits, false);
    assert.strictEqual(backupProfiles.planProfiledArchive(profile, {
      'RSDragonwilds/Saved/SaveGames': [{ name: 'W.sav', isFile: true, size: 0 }],
    }).fits, false, 'an empty .sav is no world');
    assert.strictEqual(backupProfiles.planProfiledArchive(profile, {
      'RSDragonwilds/Saved/SaveGames': [{ name: 'notes.txt', isFile: true, size: 9 }],
    }).fits, false);

    // --- the archive on the node ----------------------------------------------
    calls.length = 0;
    routes = [...worldFolders(), anyCreateFolder, ...compressRoute(['Running', 'Succeeded'], '/apps/operations/job-1')];
    let outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, []);
    assert.deepStrictEqual(outcome, { fits: true });
    const compress = calls.find((r) => r.url.endsWith('/apps/compressobject'));
    const listed = calls.filter((r) => r.url.includes('/apps/getfolderinfo/'));
    assert(listed.length && listed.every((r) => r.timeout === 60 * 1000), 'a listing has a minute');
    assert.deepStrictEqual(compress.data, {
      appname: APP,
      component: COMPONENT,
      source: ['appdata/.flux-backup', 'appdata/RSDragonwilds/Saved/SaveGames', 'appdata/RSDragonwilds/Saved/Config'],
      destination: `backup/local/flux-profile_${COMPONENT}.tar.gz`,
      overwrite: true,
    });
    const created = calls.filter((r) => r.url.includes('/apps/createfolder/')).map((r) => decodeURIComponent(r.url.split('/').pop()));
    assert.deepStrictEqual(created, ['appdata/.flux-backup', 'backup', 'backup/local']);

    // A copy with no world is not archived.
    calls.length = 0;
    routes = [...worldFolders([]), anyCreateFolder, ...compressRoute(['Succeeded'])];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, []);
    assert.strictEqual(outcome.fits, false);
    assert(!calls.some((r) => r.url.endsWith('/apps/compressobject')));

    // A node that cannot list is a failure to retry elsewhere, never "missing".
    routes = [folderRoute('appdata/RSDragonwilds/Saved/SaveGames', () => ({ status: 200, headers: {}, data: { status: 'error', data: { message: 'Application volume not found' } } }))];
    await assert.rejects(
      fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, []),
      /Could not list/,
    );

    // A failed job is a failure even though every response was a 200, and it
    // sends the backup to the full archive rather than failing it.
    routes = [...worldFolders(), anyCreateFolder, ...compressRoute(['Running', 'Failed'])];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, []);
    assert.deepStrictEqual(outcome, { fits: false, archiveFailed: true, reason: 'compressobject Failed: tar: disk full' });

    // A FluxOS older than 8.18 has no compressobject: the same.
    routes = [...worldFolders(), anyCreateFolder, {
      match: (r) => r.url === `${NODE}/apps/compressobject`,
      reply: () => ({ status: 404, headers: {}, data: 'Cannot POST /apps/compressobject' }),
    }];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, []);
    assert.strictEqual(outcome.archiveFailed, true);
    assert(/older than 8\.18/.test(outcome.reason));

    // An offered statusUrl on another host is never followed.
    calls.length = 0;
    routes = [...worldFolders(), anyCreateFolder, ...compressRoute(['Succeeded'], 'https://evil.example/steal')];
    await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, []);
    assert(!calls.some((r) => r.url.includes('evil.example')));

    // --- the whole node step ----------------------------------------------------
    const mount = `/var/lib/fluxos/flux-apps/flux${COMPONENT}_${APP}`;
    const listingRoutes = [
      {
        match: (r) => r.url === `${NODE}/backup/getvolumedataofcomponent/${APP}/${COMPONENT}/B/0/mount`,
        reply: () => success({ mount }),
      },
      {
        match: (r) => r.url.startsWith(`${NODE}/backup/getlocalbackuplist/`),
        // The partial archive under its own name, and the owner's own local
        // backup where the full one goes, newer.
        reply: () => success([
          { name: `flux-profile_${COMPONENT}.tar.gz`, create: 1760000000000, size: 74125 },
          { name: `backup_${COMPONENT}.tar.gz`, create: 1760000009999, size: 9990000 },
          { name: `my_backup_${COMPONENT}.tar.gz.old`, create: 1760000099999, size: 1 },
        ]),
      },
    ];
    // Clearing the archive slot before a fallback: removeobject answers success
    // whether or not the file was there.
    const stalePath = `backup/local/backup_${COMPONENT}.tar.gz`;
    const removeRoute = (reply = () => success({})) => ({
      match: (r) => r.method === 'get' && r.url === `${NODE}/apps/removeobject/${APP}/${COMPONENT}/${encodeURIComponent(stalePath)}`,
      reply,
    });
    const clearedBeforeFullBackup = () => {
      const removed = calls.findIndex((r) => r.url.includes('/apps/removeobject/'));
      const full = calls.findIndex((r) => r.url.endsWith('/apps/appendbackuptask'));
      return removed !== -1 && full !== -1 && removed < full;
    };

    calls.length = 0;
    routes = [...worldFolders(), anyCreateFolder, ...compressRoute(['Succeeded']), ...listingRoutes];
    let result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile });
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.components[0].profile, 'dragonwilds-world');
    assert.strictEqual(result.components[0].backups.size, 74125, 'the partial archive, by its own name');
    assert(!calls.some((r) => r.url.endsWith('/apps/appendbackuptask')), 'a profiled backup never stops the app for a full archive');
    assert(!calls.some((r) => r.url.includes('/apps/removeobject/')), 'a profiled backup keeps its archive');

    // Layout mismatch -> the full backup, exactly as before.
    calls.length = 0;
    const fullBackupRoute = {
      match: (r) => r.url === `${NODE}/apps/appendbackuptask`,
      reply: () => ({ status: 200, headers: {}, data: 'Finalizing...\n' }),
    };
    routes = [...worldFolders([]), removeRoute(), fullBackupRoute, ...listingRoutes];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile });
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.components[0].profile, null);
    assert.strictEqual(result.components[0].backups.name, `backup_${COMPONENT}.tar.gz`, 'the full archive, by its exact name');
    const full = calls.find((r) => r.url.endsWith('/apps/appendbackuptask'));
    assert.deepStrictEqual(full.data, { appname: APP, backup: [{ component: COMPONENT, backup: true }] });
    assert(result.diagnostics.some((d) => d.outcome === 'skipped' && /dragonwilds-world does not fit/.test(d.detail)));
    assert(clearedBeforeFullBackup(), 'the archive slot is cleared before the full backup');

    const refusal = 'Refusing to back up an incomplete copy - operator: nothing in the sync index yet';
    const backupFailures = [
      [refusal.concat('\\n\n'), refusal],
      ['Starting application...\r\nRefused: volume busy\r\n', 'Refused: volume busy'],
      ['Finalizing...\\n\nError: backup stopped', 'Error: backup stopped'],
      ['Creating backup archive for wp...\\n\n', 'Creating backup archive for wp...'],
      [{ status: 'error', data: { message: 'Unauthorized' } }, 'Unauthorized'],
      ['', 'Flux node did not confirm backup completion'],
    ];
    const creationUrl = NODE.concat('/apps/appendbackuptask');
    for (let i = 0; i < backupFailures.length; i += 1) {
      const [data, detail] = backupFailures[i];
      calls.length = 0;
      routes = [{ ...fullBackupRoute, reply: () => ({ status: 200, data }) }];
      // eslint-disable-next-line no-await-in-loop
      result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, ['wp', 'mysql', 'operator']);
      assert.strictEqual(result.status, 'failed');
      assert(result.error.includes(detail));
      assert(result.diagnostics.some((d) => d.outcome === 'failed' && d.httpStatus === 200
        && d.endpoint === creationUrl && d.detail.includes(detail)));
      // Looked for the archive already there, then asked, and nothing after.
      assert.strictEqual(calls.findIndex((r) => r.url === creationUrl), calls.length - 1);
    }

    calls.length = 0;
    routes = [{ ...fullBackupRoute, reply: () => success({}) }, ...listingRoutes];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT]);
    assert.strictEqual(result.status, 'completed', 'structured success responses remain supported');

    // The slot cannot be cleared -> this attempt fails, never a partial archive
    // uploaded as a full one.
    calls.length = 0;
    routes = [
      ...worldFolders([]),
      removeRoute(() => ({ status: 200, headers: {}, data: { status: 'error', data: { message: 'Refused: volume busy' } } })),
      fullBackupRoute,
      ...listingRoutes,
    ];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile });
    assert.notStrictEqual(result && result.status, 'completed');
    assert(!calls.some((r) => r.url.endsWith('/apps/appendbackuptask')));
    assert(!calls.some((r) => r.url.startsWith(`${NODE}/backup/getlocalbackuplist/`)));
    const removeEndpoint = `${NODE}/apps/removeobject/${APP}/${COMPONENT}/${encodeURIComponent(stalePath)}`;
    assert(result.diagnostics.some((d) => d.outcome === 'failed' && d.endpoint === removeEndpoint && /removeobject refused: Refused: volume busy/.test(d.detail || d.error || JSON.stringify(d))), 'the failure names removeobject, not appendbackuptask');

    // removeobject answers like the other file operations: a 503 while another
    // operation holds the volume is waited out, a 202 job is followed to its end.
    const removeJob = (statuses) => {
      let polls = 0;
      return {
        match: (r) => r.method === 'get' && r.url === `${NODE}/apps/operations/rm-1`,
        reply: () => { const status = statuses[Math.min(polls, statuses.length - 1)]; polls += 1; return success({ status, error: status === 'Failed' ? { detail: 'rm: Permission denied' } : undefined }); },
      };
    };
    const sequence = (...replies) => { let served = 0; return () => { const reply = replies[Math.min(served, replies.length - 1)]; served += 1; return reply(); }; };
    const busy = () => ({ status: 503, headers: { 'retry-after': '1' }, data: { status: 'error', data: { message: 'busy' } } });
    const accepted = () => ({ status: 202, headers: {}, data: { status: 'success', data: { jobId: 'rm-1' } } });

    calls.length = 0;
    routes = [...worldFolders([]), removeRoute(sequence(busy, () => success({}))), fullBackupRoute, ...listingRoutes];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile });
    assert.strictEqual(result.status, 'completed', 'a busy volume is waited out');
    assert.strictEqual(calls.filter((r) => r.url === removeEndpoint).length, 2);

    calls.length = 0;
    routes = [...worldFolders([]), removeRoute(accepted), removeJob(['Running', 'Succeeded']), fullBackupRoute, ...listingRoutes];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile });
    assert.strictEqual(result.status, 'completed', 'a slow removal is followed to its end');
    assert(clearedBeforeFullBackup());
    const removalDone = calls.map((r) => r.url).lastIndexOf(`${NODE}/apps/operations/rm-1`);
    assert(removalDone < calls.findIndex((r) => r.url.endsWith('/apps/appendbackuptask')), 'the full backup waits for the removal');

    calls.length = 0;
    routes = [...worldFolders([]), removeRoute(accepted), removeJob(['Failed']), fullBackupRoute, ...listingRoutes];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile });
    assert.notStrictEqual(result && result.status, 'completed', 'a removal job that fails fails the attempt');
    assert.match(result.error, /removeobject Failed: rm: Permission denied/);
    assert(!calls.some((r) => r.url.endsWith('/apps/appendbackuptask')));

    // The node cannot write the partial archive -> the full backup, not no backup.
    calls.length = 0;
    routes = [
      ...worldFolders(),
      anyCreateFolder,
      {
        match: (r) => r.url === `${NODE}/apps/compressobject`,
        reply: () => ({ status: 404, headers: {}, data: 'Cannot POST /apps/compressobject' }),
      },
      removeRoute(),
      fullBackupRoute,
      ...listingRoutes,
    ];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile });
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.components[0].profile, null);
    assert(calls.some((r) => r.url.endsWith('/apps/appendbackuptask')));
    assert(result.diagnostics.some((d) => d.outcome === 'skipped' && /dragonwilds-world archive failed: .*older than 8\.18/.test(d.detail)));
    assert(clearedBeforeFullBackup());

    // No profile -> unchanged behaviour.
    calls.length = 0;
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT]);
    assert.strictEqual(result.components[0].profile, null);
    assert(!calls.some((r) => r.url.includes('/apps/getfolderinfo/')));

    // The team-credentials wrapper hands the profiles on to the node call.
    Object.assign(require.cache[fakeSecrets].exports, { teamFluxID: 'team-id', teamPK: 'team-key' });
    const seen = [];
    await fluxOS.createBackupTaskWithTeamCredentials(
      NODE,
      APP,
      [COMPONENT],
      async () => ({ zelidAuth: 'auth', diagnostics: [] }),
      async (...args) => { seen.push(args); return { status: 'completed', components: [] }; },
      { [COMPONENT]: profile },
    );
    assert.strictEqual(seen[0][4][COMPONENT].id, 'dragonwilds-world');
    assert.strictEqual(typeof seen[0][5], 'function', 'a standby can still reach the primary for its marker');

    // --- the last attempt, on the primary ---------------------------------------
    const freeSpace = (available) => ({
      match: (r) => r.url === `${NODE}/backup/getvolumedataofcomponent/${APP}/${COMPONENT}/B/0/available`,
      reply: () => success({ available }),
    });
    // The profiled archive is taken while the server runs.
    calls.length = 0;
    routes = [...worldFolders(), anyCreateFolder, ...compressRoute(['Succeeded']), freeSpace(20 * 1024 ** 3), ...listingRoutes];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile }, null, { onPrimary: true });
    assert.strictEqual(result.status, 'completed');
    assert.strictEqual(result.components[0].profile, 'dragonwilds-world');
    assert(!calls.some((r) => r.url.endsWith('/apps/appendbackuptask')));

    // A profile that cannot be used fails the attempt: the full backup would
    // stop the server. The partial archive slot is still cleared.
    const failingOnPrimary = [
      [...worldFolders([]), removeRoute(), fullBackupRoute, ...listingRoutes],
      [...worldFolders(), anyCreateFolder, ...compressRoute(['Failed']), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes],
      // A volume with too little room beside the running game: not written.
      [...worldFolders(), anyCreateFolder, ...compressRoute(['Succeeded']), freeSpace(1024 ** 3 + 1000), removeRoute(), fullBackupRoute, ...listingRoutes],
    ];
    for (let i = 0; i < failingOnPrimary.length; i += 1) {
      calls.length = 0;
      routes = failingOnPrimary[i];
      // eslint-disable-next-line no-await-in-loop
      result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: profile }, null, { onPrimary: true });
      assert.strictEqual(result.status, 'failed');
      assert.match(result.error, /could not be used on the primary \(dragonwilds-world .*\); the full backup would stop the server/);
      assert(!calls.some((r) => r.url.endsWith('/apps/appendbackuptask')), 'never the full backup on the primary');
      assert(calls.some((r) => profileSlotCleared.match(r)), 'its own partial archive is cleared');
      assert(!calls.some((r) => r.url === removeEndpoint), "the owner's local backup is never touched on the primary");
      assert(!calls.some((r) => r.url.startsWith(`${NODE}/backup/getlocalbackuplist/`)));
    }

    assert(!calls.some((r) => r.url.endsWith('/apps/compressobject')), 'no room: nothing is written');
    assert.match(result.error, /no room on the primary/);

    // --- primaryDeep: everything archived is compared, however deep ----------
    const long = () => new Date(Date.now() - 3600 * 1000).toISOString();
    const aFileItem = (name, extra = {}) => ({
      name, size: 10, isFile: true, isDirectory: false, modifiedAt: long(), ...extra,
    });
    const dirItem = (name, extra = {}) => aFileItem(name, { isFile: false, isDirectory: true, ...extra });
    const deepSave = aFileItem('player.sav', { modifiedAt: '2026-01-01T00:00:00.000Z' });
    const tree = {
      'appdata/RSDragonwilds/Saved': [dirItem('SaveGames'), dirItem('Config')],
      'appdata/RSDragonwilds/Saved/SaveGames': [aFileItem('world.sav', { size: 100 }), dirItem('Players'), dirItem('link', { isSymbolicLink: true })],
      'appdata/RSDragonwilds/Saved/SaveGames/Players': [dirItem('one')],
      'appdata/RSDragonwilds/Saved/SaveGames/Players/one': [deepSave],
      'appdata/RSDragonwilds/Saved/Config': [dirItem('LinuxServer')],
      'appdata/RSDragonwilds/Saved/Config/LinuxServer': [aFileItem('Game.ini')],
    };
    const asked = [];
    const treeRoute = {
      match: (r) => r.method === 'get' && r.url.startsWith(`${NODE}/apps/getfolderinfo/`) && !r.url.includes('.flux-backup'),
      reply: (r) => {
        const dirPath = decodeURIComponent(r.url.split('/').pop());
        asked.push(dirPath);
        return tree[dirPath] ? success(JSON.parse(JSON.stringify(tree[dirPath]))) : missing();
      },
    };
    // Each time the node writes the archive, `meanwhile` is what happens on the volume.
    const takeOnPrimary = async (chosen, { meanwhile = () => {}, options = { onPrimary: true } } = {}) => {
      calls.length = 0;
      asked.length = 0;
      const [start, poll] = compressRoute(['Succeeded']);
      const sources = [];
      routes = [treeRoute, anyCreateFolder, {
        ...start,
        reply: (r) => {
          sources.push((typeof r.data === 'string' ? JSON.parse(r.data) : r.data).source);
          meanwhile();
          return start.reply(r);
        },
      }, poll, freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
      const run = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: chosen }, null, options);
      assert(!options.onPrimary || !calls.some((r) => r.url.endsWith('/apps/appendbackuptask')));
      return { run, sources };
    };
    const shallowProfile = { ...profile, primarySafe: true };
    // With the default number of attempts; the profile's own is tested further on.
    const deepProfile = {
      ...profile, primarySafe: false, primaryDeep: true, archiveAttempts: undefined,
    };
    const rewrite = () => { deepSave.modifiedAt = new Date(Date.parse(deepSave.modifiedAt) + 1000).toISOString(); };

    const shallow = await takeOnPrimary(shallowProfile, { meanwhile: rewrite });
    assert.strictEqual(shallow.run.status, 'completed', 'the listings alone do not see a deep same-size rewrite');
    const calm = await takeOnPrimary(deepProfile);
    assert.strictEqual(calm.run.status, 'completed');
    assert.deepStrictEqual(calm.sources, shallow.sources, 'comparing deeper changes nothing that is archived');
    assert(asked.includes('appdata/RSDragonwilds/Saved/SaveGames/Players/one'));
    assert(!asked.some((dirPath) => dirPath.endsWith('/link')), 'a symbolic link is not followed');

    const busyWorld = await takeOnPrimary(deepProfile, { meanwhile: rewrite });
    assert.strictEqual(busyWorld.run.status, 'failed');
    assert.match(busyWorld.run.error, /files changed while archiving/);
    assert.strictEqual(busyWorld.sources.length, 2, 'written again once');
    const ignoring = await takeOnPrimary({ ...deepProfile, ignoreChanges: /player\.sav/ }, { meanwhile: rewrite });
    assert.strictEqual(ignoring.run.status, 'failed', 'ignoreChanges is not applied on the primary');

    deepSave.modifiedAt = new Date().toISOString();
    const justWritten = await takeOnPrimary(deepProfile);
    assert.strictEqual(justWritten.run.status, 'failed');
    assert.match(justWritten.run.error, /written in the last 10s/);
    assert.strictEqual(justWritten.sources.length, 0, 'nothing is written while a save may be going on');
    const database = await takeOnPrimary({ ...deepProfile, primaryQuiet: false });
    assert.strictEqual(database.run.status, 'completed', 'a single database does not wait for quiet');

    // A write caught by the first archive: the retry waits for the files to go
    // quiet again, rather than finding the same write and giving up.
    const clocked = async (run) => {
      const realNow = Date.now;
      const immediate = global.setTimeout;
      const waits = [];
      let ahead = 0;
      Date.now = () => realNow() + ahead;
      global.setTimeout = (fn, ms) => { waits.push(ms); ahead += ms || 0; fn(); return 0; };
      try {
        return { ...(await run()), waits };
      } finally {
        Date.now = realNow;
        global.setTimeout = immediate;
      }
    };
    deepSave.modifiedAt = long();
    let writes = 0;
    const once = await clocked(() => takeOnPrimary(deepProfile, {
      meanwhile: () => {
        writes += 1;
        if (writes === 1) deepSave.modifiedAt = new Date(Date.now()).toISOString();
      },
    }));
    assert.strictEqual(once.run.status, 'completed', 'one write during the archive is waited out');
    assert.strictEqual(once.sources.length, 2);
    assert(once.waits.includes(90 * 1000), 'the retry waits first');

    // The node's tar fails on a file that changes while it is read: on the
    // primary that is the files changing, so the archive is written again.
    const tarSays = (details) => {
      let written = 0;
      return [{
        match: (r) => r.method === 'post' && r.url === `${NODE}/apps/compressobject`,
        reply: () => {
          written += 1;
          return { status: 202, headers: {}, data: { status: 'success', data: { jobId: `tar-${written}` } } };
        },
      }, {
        match: (r) => r.method === 'get' && r.url.startsWith(`${NODE}/apps/operations/tar-`),
        reply: () => {
          const detail = details[Math.min(written, details.length) - 1];
          return { status: 200, headers: {}, data: { status: 'success', data: detail ? { status: 'Failed', error: { detail } } : { status: 'Succeeded' } } };
        },
      }];
    };
    const takeWithTar = async (details, chosen = deepProfile) => {
      calls.length = 0;
      routes = [treeRoute, anyCreateFolder, ...tarSays(details), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
      const run = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: chosen }, null, { onPrimary: true });
      return { run, written: calls.filter((r) => r.url.endsWith('/apps/compressobject')).length };
    };
    deepSave.modifiedAt = long();
    const CHANGED = 'File operation failed (exit 1): tar: world.sav: file changed as we read it';
    let tar = await takeWithTar([CHANGED, null]);
    assert.strictEqual(tar.run.status, 'completed');
    assert.strictEqual(tar.written, 2);
    tar = await takeWithTar([CHANGED]);
    assert.strictEqual(tar.run.status, 'failed');
    assert.match(tar.run.error, /kept changing: the files changed while archiving/);
    assert.strictEqual(tar.written, 2);
    tar = await takeWithTar(['File operation failed (exit 2): tar: No space left on device']);
    assert.match(tar.run.error, /archive failed/);
    assert.strictEqual(tar.written, 1, 'any other failure is not retried');

    const lost = [
      ['removed', 'File operation failed (exit 1): tar: world.sav: File removed before we read it'],
      ['shrank', 'File operation failed (exit 1): tar: world.sav: File shrank by 10 bytes; padding with zeros'],
      ['gone under tar', 'File operation failed (exit 1): tar: world.sav: Cannot stat: No such file or directory'],
      ['gone before tar', 'appdata/RSDragonwilds/Saved/SaveGames/world.sav does not exist'],
    ];
    for (let i = 0; i < lost.length; i += 1) {
      const [said, detail] = lost[i];
      // eslint-disable-next-line no-await-in-loop
      tar = await takeWithTar([detail, null]);
      assert.strictEqual(tar.run.status, 'completed', said);
      assert.strictEqual(tar.written, 2, said);
    }
    // On a standby it is sync bringing files in: waited for, then written again.
    const takeOnStandby = async (details) => {
      calls.length = 0;
      routes = [treeRoute, anyCreateFolder, ...tarSays(details), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
      const taken = await clocked(async () => ({
        run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: deepProfile }),
      }));
      return {
        waited: taken.waits.filter((ms) => ms === 90 * 1000).length,
        written: calls.filter((r) => r.url.endsWith('/apps/compressobject')).length,
        full: calls.some((r) => r.url.endsWith('/apps/appendbackuptask')),
      };
    };
    assert.deepStrictEqual(await takeOnStandby([CHANGED, null]), { waited: 1, written: 2, full: false });
    // Still changing after that: the full backup, as before.
    assert.deepStrictEqual(await takeOnStandby([CHANGED]), { waited: 1, written: 2, full: true });
    assert.deepStrictEqual(
      await takeOnStandby(['File operation failed (exit 2): tar: No space left on device']),
      { waited: 0, written: 1, full: true },
      'any other failure is not retried',
    );
    // A profile may ask for more attempts before the full backup, each waited for.
    const patient = { ...deepProfile, archiveAttempts: 3 };
    const takePatient = async (details) => {
      calls.length = 0;
      routes = [treeRoute, anyCreateFolder, ...tarSays(details), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
      const taken = await clocked(async () => ({
        run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: patient }),
      }));
      return {
        waited: taken.waits.filter((ms) => ms === 90 * 1000).length,
        written: calls.filter((r) => r.url.endsWith('/apps/compressobject')).length,
        full: calls.some((r) => r.url.endsWith('/apps/appendbackuptask')),
      };
    };
    assert.deepStrictEqual(await takePatient([CHANGED, CHANGED, null]), { waited: 2, written: 3, full: false });
    assert.deepStrictEqual(await takePatient([CHANGED]), { waited: 2, written: 3, full: true });
    // The listing changing under the archive: rewritten at once the first time,
    // and only an extra attempt waits.
    const plain = { ...patient, archiveAttempts: undefined };
    const takeChanging = async (times, chosen = patient, options = undefined) => {
      let listings = 0;
      const changing = {
        match: (r) => treeRoute.match(r) && decodeURIComponent(r.url).endsWith('Saved/SaveGames'),
        reply: async (r) => {
          const saves = await treeRoute.reply(r);
          saves.data.data[0].size += Math.min(listings, times);
          listings += 1;
          return saves;
        },
      };
      calls.length = 0;
      routes = [changing, treeRoute, anyCreateFolder, ...tarSays([null]), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
      const taken = await clocked(async () => ({
        run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: chosen }, null, options),
      }));
      return {
        waited: taken.waits.filter((ms) => ms === 90 * 1000).length,
        written: calls.filter((r) => r.url.endsWith('/apps/compressobject')).length,
        full: calls.filter((r) => r.url.endsWith('/apps/appendbackuptask')).length,
      };
    };
    assert.deepStrictEqual(await takeChanging(1), { waited: 0, written: 2, full: 0 });
    assert.deepStrictEqual(await takeChanging(2), { waited: 1, written: 3, full: 0 });
    // Settled during the wait: only a listing taken after it can tell.
    assert.deepStrictEqual(await takeChanging(3), { waited: 1, written: 3, full: 0 });
    assert.deepStrictEqual(await takeChanging(99), { waited: 1, written: 3, full: 1 });
    assert.deepStrictEqual(await takeChanging(99, plain), { waited: 0, written: 2, full: 1 });
    // On the primary: the third attempt too, no wait added and never the full one.
    const primary = { ...profile, archiveAttempts: 3 };
    assert.deepStrictEqual(await takeChanging(2, primary, { onPrimary: true }), { waited: 0, written: 3, full: 0 });
    assert.deepStrictEqual(await takeChanging(99, primary, { onPrimary: true }), { waited: 0, written: 3, full: 0 });

    // A profile without the option whose new listing fails still leaves the
    // attempt to another node, as before.
    let checked = 0;
    const unsettling = {
      ...plain,
      include: plain.include.map((entry, i) => (i ? entry : {
        ...entry,
        validate: () => {
          checked += 1;
          return checked === 2 ? { reason: 'still arriving', unsettled: true } : null;
        },
      })),
    };
    let listedSaves = 0;
    const changedThenGone = {
      match: (r) => treeRoute.match(r) && decodeURIComponent(r.url).endsWith('Saved/SaveGames'),
      reply: async (r) => {
        listedSaves += 1;
        if (listedSaves > 2) return { status: 200, headers: {}, data: { status: 'error', data: { message: 'socket hang up' } } };
        const saves = await treeRoute.reply(r);
        saves.data.data[0].size += listedSaves;
        return saves;
      },
    };
    calls.length = 0;
    routes = [changedThenGone, treeRoute, anyCreateFolder, ...tarSays([null]), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
    const left = await clocked(async () => ({
      run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: unsettling }),
    }));
    assert.strictEqual(left.run.status, 'failed');
    assert(!calls.some((r) => r.url.endsWith('/apps/appendbackuptask')));

    // Right after the first or second archive, a listing that fails leaves the
    // attempt to another node, whatever the profile.
    const takeUnlistableFrom = async (from, chosen, details) => {
      let listings = 0;
      const gone = {
        match: (r) => treeRoute.match(r) && decodeURIComponent(r.url).endsWith('Saved/SaveGames'),
        reply: async (r) => {
          listings += 1;
          if (listings >= from) return { status: 200, headers: {}, data: { status: 'error', data: { message: 'socket hang up' } } };
          return treeRoute.reply(r);
        },
      };
      calls.length = 0;
      routes = [gone, treeRoute, anyCreateFolder, ...tarSays(details), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
      const taken = await clocked(async () => ({
        run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: chosen }),
      }));
      return { status: taken.run.status, full: calls.filter((r) => r.url.endsWith('/apps/appendbackuptask')).length };
    };
    const leftToAnotherNode = { status: 'failed', full: 0 };
    assert.deepStrictEqual(await takeUnlistableFrom(2, patient, [null]), leftToAnotherNode);
    assert.deepStrictEqual(await takeUnlistableFrom(2, plain, [null]), leftToAnotherNode);
    assert.deepStrictEqual(await takeUnlistableFrom(3, patient, [CHANGED, null]), leftToAnotherNode);
    assert.deepStrictEqual(await takeUnlistableFrom(3, plain, [CHANGED, null]), leftToAnotherNode);

    // A listing that fails after that wait still ends in the full backup.
    let savesListed = 0;
    const changedThenUnlistable = {
      match: (r) => treeRoute.match(r) && decodeURIComponent(r.url).endsWith('Saved/SaveGames'),
      reply: async (r) => {
        savesListed += 1;
        if (savesListed > 3) return { status: 200, headers: {}, data: { status: 'error', data: { message: 'socket hang up' } } };
        const saves = await treeRoute.reply(r);
        saves.data.data[0].size += savesListed - 1;
        return saves;
      },
    };
    calls.length = 0;
    routes = [changedThenUnlistable, treeRoute, anyCreateFolder, ...tarSays([null]), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
    await clocked(async () => ({
      run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: patient }),
    }));
    assert.strictEqual(savesListed, 4, 'listed, compared twice, listed again after the wait');
    assert(calls.some((r) => r.url.endsWith('/apps/appendbackuptask')), 'the full backup is still taken');
    // So does one that fails after the extra archive.
    savesListed = 0;
    const unlistableAtLast = {
      ...changedThenUnlistable,
      reply: async (r) => {
        savesListed += 1;
        // The plan, then a listing after each of two failed tars, then this one.
        return savesListed > 3
          ? { status: 200, headers: {}, data: { status: 'error', data: { message: 'socket hang up' } } }
          : treeRoute.reply(r);
      },
    };
    calls.length = 0;
    routes = [unlistableAtLast, treeRoute, anyCreateFolder, ...tarSays([CHANGED, CHANGED, null]), freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
    await clocked(async () => ({
      run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: patient }),
    }));
    assert.strictEqual(savesListed, 4);
    assert(calls.some((r) => r.url.endsWith('/apps/appendbackuptask')), 'the full backup is still taken');
    assert.deepStrictEqual(
      allProfiles.filter((entry) => entry.archiveAttempts).map((entry) => [entry.id, entry.archiveAttempts]),
      [['dragonwilds-world', 3]],
    );
    // A listing that fails after the wait still ends in the full backup.
    let failed = false;
    const unlistable = {
      match: (r) => failed && treeRoute.match(r),
      reply: () => ({ status: 200, headers: {}, data: { status: 'error', data: { message: 'socket hang up' } } }),
    };
    const [tarJob, operation] = tarSays([CHANGED]);
    calls.length = 0;
    routes = [unlistable, treeRoute, anyCreateFolder, tarJob, {
      ...operation, reply: (r) => { failed = true; return operation.reply(r); },
    }, freeSpace(20 * 1024 ** 3), removeRoute(), fullBackupRoute, ...listingRoutes];
    await clocked(async () => ({
      run: await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: deepProfile }),
    }));
    assert(failed, 'the tar failed first');
    assert(calls.some((r) => r.url.endsWith('/apps/appendbackuptask')), 'the full backup is still taken');

    // More folders than a comparison walks: said as such, and nothing written.
    const config = 'appdata/RSDragonwilds/Saved/Config';
    const configItems = tree[config];
    const crowd = Array.from({ length: 501 }, (unused, index) => dirItem(`d${index}`));
    tree[config] = crowd;
    crowd.forEach((folder) => { tree[`${config}/${folder.name}`] = []; });
    const huge = await takeOnPrimary(deepProfile);
    assert.match(huge.run.error, /holds too much to compare/);
    assert.strictEqual(huge.sources.length, 0);
    tree[config] = configItems;
    crowd.forEach((folder) => { delete tree[`${config}/${folder.name}`]; });

    // A folder renamed away while it is walked is a change, not the end of it.
    const playersDir = 'appdata/RSDragonwilds/Saved/SaveGames/Players';
    const stored = tree[playersDir];
    let gaps = 1;
    Object.defineProperty(tree, playersDir, {
      configurable: true,
      enumerable: true,
      get: () => { gaps -= 1; return gaps >= 0 ? undefined : stored; },
    });
    const vanished = await takeOnPrimary(deepProfile);
    Object.defineProperty(tree, playersDir, {
      configurable: true, enumerable: true, writable: true, value: stored,
    });
    assert.strictEqual(vanished.run.status, 'completed', vanished.run.error);

    // Gone only when walked after the archive: that one is not accepted. The
    // route reads the tree twice a request, so the third read is that walk's.
    let reads = 0;
    Object.defineProperty(tree, playersDir, {
      configurable: true,
      enumerable: true,
      get: () => { reads += 1; return reads === 3 ? undefined : stored; },
    });
    const lateGone = await takeOnPrimary(deepProfile);
    Object.defineProperty(tree, playersDir, {
      configurable: true, enumerable: true, writable: true, value: stored,
    });
    assert.strictEqual(lateGone.run.status, 'completed', lateGone.run.error);
    assert.strictEqual(lateGone.sources.length, 2, 'the unverified archive is written again');

    // A listing that fails once the archive is written leaves none behind on
    // the running server's volume.
    let broken = false;
    calls.length = 0;
    const [startJob, pollJob] = compressRoute(['Succeeded']);
    routes = [{
      match: (r) => broken && r.method === 'get' && r.url.startsWith(`${NODE}/apps/getfolderinfo/`),
      reply: () => ({ status: 200, headers: {}, data: { status: 'error', data: { message: 'Application volume not found' } } }),
    }, treeRoute, anyCreateFolder, {
      ...startJob,
      reply: (r) => { broken = true; return startJob.reply(r); },
    }, pollJob, freeSpace(20 * 1024 ** 3), removeRoute(), ...listingRoutes];
    const unlisted = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], { [COMPONENT]: deepProfile }, null, { onPrimary: true });
    assert.strictEqual(unlisted.status, 'failed');
    assert(calls.some((r) => r.url.includes('/apps/removeobject/') && decodeURIComponent(r.url).endsWith(`backup/local/flux-profile_${COMPONENT}.tar.gz`)), 'the partial archive is removed');

    deepSave.modifiedAt = new Date(Date.now() + 86400 * 1000).toISOString();
    const future = await takeOnPrimary(deepProfile);
    assert.strictEqual(future.run.status, 'completed', 'a file dated ahead does not block the profile for good');
    tree['appdata/RSDragonwilds/Saved/Config/LinuxServer'][0].modifiedAt = new Date().toISOString();
    const beside = await takeOnPrimary(deepProfile);
    assert.match(beside.run.error, /written in the last 10s/, 'nor hides a file just written beside it');
    tree['appdata/RSDragonwilds/Saved/Config/LinuxServer'][0].modifiedAt = long();

    const standby = await takeOnPrimary(deepProfile, { options: {} });
    assert.strictEqual(standby.run.status, 'completed');
    assert(!asked.some((dirPath) => dirPath.endsWith('/Players/one')), 'a standby is listed as before');

    const limited = await backupProfiles.collectDeepSnapshot(
      ['appdata/RSDragonwilds/Saved/SaveGames'],
      async (dirPath) => tree[dirPath ? `appdata/${dirPath}` : 'appdata'] || [dirItem('SaveGames')],
      { folders: 1 },
    );
    assert.strictEqual(limited.complete, false, 'past the limit nothing is claimed');
    assert.strictEqual(limited.tooLarge, true, 'and it is told apart from a change');
    // A walk longer than the quiet wait: a file written as its folder is
    // listed is still seen as just written.
    const realNow = Date.now;
    let clock = realNow();
    try {
      Date.now = () => clock;
      const slow = await backupProfiles.collectDeepSnapshot(['appdata/world'], async (dirPath) => {
        clock += 30 * 1000;
        if (!dirPath) return [dirItem('world')];
        if (dirPath === 'world') return [dirItem('late')];
        return [aFileItem('r.sav', { modifiedAt: new Date(clock - 200).toISOString() })];
      });
      assert.strictEqual(slow.quietFor, 200);
    } finally {
      Date.now = realNow;
    }
    const gone = await backupProfiles.collectDeepSnapshot(['appdata/gone'], async () => []);
    assert.strictEqual(gone.complete, false, 'nor about what cannot be found');

    // With no profile there is nothing to take on the primary.
    calls.length = 0;
    routes = [fullBackupRoute, ...listingRoutes];
    result = await fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, [COMPONENT], null, null, { onPrimary: true });
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(calls.length, 0);

    // The wrapper hands the option on, with no primary to reach: it is the primary.
    seen.length = 0;
    await fluxOS.createBackupTaskWithTeamCredentials(
      NODE,
      APP,
      [COMPONENT],
      async () => ({ zelidAuth: 'auth', diagnostics: [] }),
      async (...args) => { seen.push(args); return { status: 'completed', components: [] }; },
      { [COMPONENT]: profile },
      { onPrimary: true },
    );
    assert.strictEqual(seen[0][5], null);
    assert.deepStrictEqual(seen[0][6], { onPrimary: true });

    // Which failures send the last attempt to the primary.
    const primaryProfiles = { [COMPONENT]: profile };
    const { canRetryOnPrimary } = backupHooks;
    ['node_selection', 'node_auth', 'create_backup'].forEach((stage) => {
      assert.strictEqual(canRetryOnPrimary(primaryProfiles, { stage, taskFailures: [] }), true, stage);
    });
    assert.strictEqual(canRetryOnPrimary(null, { stage: 'create_backup', taskFailures: [] }), false, 'no profile, no primary');
    assert.strictEqual(canRetryOnPrimary(primaryProfiles, null), false);
    assert.strictEqual(canRetryOnPrimary(primaryProfiles, { stage: 'app_owner', taskFailures: [] }), false);
    assert.strictEqual(
      canRetryOnPrimary(primaryProfiles, { stage: 'create_backup', taskFailures: [{ component: COMPONENT, message: "Data too long for column 'host'" }] }),
      false,
      'a file that could not be queued fails on the primary too',
    );
    assert.strictEqual(
      canRetryOnPrimary(primaryProfiles, { stage: 'create_backup', taskFailures: [{ component: COMPONENT, message: 'Backup file was not found on the Flux node after creation', nodeSide: true }] }),
      true,
      'a file the node never made is the node failing',
    );
    const taken = (id) => canRetryOnPrimary({ c: allProfiles.find((candidate) => candidate.id === id) }, { stage: 'node_selection', taskFailures: [] });
    assert.strictEqual(taken('ark-evolved-world'), true, 'ARK: Survival Evolved is taken on the primary');
    // Where a secondary exists and failed, a deep-compared profile stays on it.
    const deepOnly = { c: allProfiles.find((candidate) => candidate.id === 'conan-exiles-world') };
    assert.strictEqual(canRetryOnPrimary(deepOnly, { stage: 'create_backup', taskFailures: [] }), false);
    assert.strictEqual(canRetryOnPrimary(deepOnly, { stage: 'node_auth', taskFailures: [] }), false);
    const none = { stage: 'node_selection', taskFailures: [] };
    assert.strictEqual(canRetryOnPrimary(deepOnly, none, [{ stage: 'create_backup' }, none]), false, 'a secondary was tried');
    assert.strictEqual(canRetryOnPrimary(deepOnly, none, [none, none]), true);
    // Taken there with every file compared.
    ['soulmask-world', 'conan-exiles-world', 'scum-world', 'unturned-data', 'foundry-data', 'dst-data', 'windrose-world'].forEach((id) => assert.strictEqual(taken(id), true, id));
    // Games whose saves a listing cannot see change on a running server.
    ['zomboid-world', '7dtd-world', 'hytale-world', 'minecraft-java-world', 'minecraft-bedrock-world'].forEach((id) => {
      const unsafe = allProfiles.find((candidate) => candidate.id === id);
      assert(unsafe, id);
      assert.strictEqual(canRetryOnPrimary({ c: unsafe }, { stage: 'create_backup', taskFailures: [] }), false, `${id} is not taken on the primary`);
      assert.strictEqual(canRetryOnPrimary({ [COMPONENT]: profile, c: unsafe }, { stage: 'create_backup', taskFailures: [] }), false, `${id} beside a safe one`);
    });

    // --- the marker on a standby that refuses writes (FluxOS 8.21+) -----------------
    const PRIMARY = 'https://10-0-0-1-16137.node.api.runonflux.io';
    const markerListing = (node, present) => ({
      match: (r) => r.method === 'get' && r.url === `${node}/apps/getfolderinfo/${APP}/${COMPONENT}/${encodeURIComponent('appdata/.flux-backup')}`,
      reply: () => (present() ? success([]) : missing()),
    });
    const readOnlyRefusal = {
      match: (r) => r.url === `${NODE}/apps/createfolder/${APP}/${COMPONENT}/${encodeURIComponent('appdata/.flux-backup')}`,
      reply: () => ({
        status: 409,
        headers: {},
        data: { status: 'error', data: { code: 409, name: 'ReadOnlyCopy', message: "This node holds a read-only copy of this app's data, which follows the node running the app. Make changes on that node." } },
      }),
    };
    let synced = false;
    let primaryCreated = [];
    const primaryCreateFolder = {
      match: (r) => r.url.startsWith(`${PRIMARY}/apps/createfolder/`),
      reply: (r) => {
        primaryCreated.push(decodeURIComponent(r.url.split('/').pop()));
        return success({});
      },
    };
    const standbyRoutes = (extra = []) => [
      markerListing(NODE, () => synced),
      readOnlyRefusal,
      primaryCreateFolder,
      ...extra,
      ...worldFolders(),
      anyCreateFolder,
      ...compressRoute(['Succeeded']),
    ];

    // Already on the standby: nothing is written there, the primary is never asked.
    calls.length = 0;
    synced = true;
    routes = standbyRoutes();
    let primaryAsked = 0;
    const reachPrimary = async () => { primaryAsked += 1; return { node: PRIMARY, zelidAuth: 'primary-auth' }; };
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, [], reachPrimary);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.strictEqual(primaryAsked, 0);
    assert(!calls.some((r) => r.url.includes(`createfolder/${APP}/${COMPONENT}/${encodeURIComponent('appdata/.flux-backup')}`)));

    // Refused on the standby: made on the primary, waited for, then archived.
    calls.length = 0;
    synced = false;
    primaryCreated = [];
    let looks = 0;
    routes = standbyRoutes();
    routes[0] = markerListing(NODE, () => { looks += 1; return looks >= 3; });
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, [], reachPrimary);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.deepStrictEqual(primaryCreated, ['appdata/.flux-backup'], 'only the marker is written on the primary');
    assert.strictEqual(calls.find((r) => r.url.startsWith(`${PRIMARY}/`)).headers.zelidauth, 'primary-auth');
    assert(calls.some((r) => r.url === `${NODE}/apps/compressobject`));

    // Never arrives: the full backup, not a partial archive without its marker.
    calls.length = 0;
    synced = false;
    routes = standbyRoutes();
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, [], reachPrimary);
    assert.strictEqual(outcome.archiveFailed, true);
    assert.match(outcome.reason, /made on the primary https:\/\/10-0-0-1-16137\.node\.api\.runonflux\.io but had not reached this node/);
    assert(!calls.some((r) => r.url.endsWith('/apps/compressobject')));

    // No way to the primary, or the primary refuses: the same.
    routes = standbyRoutes();
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, []);
    assert.strictEqual(outcome.archiveFailed, true);
    assert.match(outcome.reason, /read-only copy/);
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, [], async () => {
      throw new Error('could not log in on the primary');
    });
    assert.strictEqual(outcome.archiveFailed, true);
    assert.match(outcome.reason, /could not log in on the primary/);

    // Any other refusal is not sent to the primary.
    primaryAsked = 0;
    routes = standbyRoutes();
    routes[1] = { ...readOnlyRefusal, reply: () => ({ status: 200, headers: {}, data: { status: 'error', data: { message: 'No free space on the application volume' } } }) };
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', APP, COMPONENT, profile, [], reachPrimary);
    assert.strictEqual(outcome.archiveFailed, true);
    assert.strictEqual(primaryAsked, 0);

    // The primary's address: its IP from appips, its port from the locations.
    const appips = (ips) => ({
      match: (r) => r.url.endsWith(`/api/appips/${APP}`),
      reply: () => success({ ips }),
    });
    const locations = (ips) => ({
      match: (r) => r.url === `https://api.runonflux.io/apps/location/${APP}`,
      reply: () => success(ips.map((ip) => ({ name: APP, ip }))),
    });
    registryConsensus.testHooks.clearCaches();
    routes = [appips(['10.0.0.1']), locations(['10.0.0.2:16127', '10.0.0.1:16137'])];
    assert.strictEqual(await fluxOS.testHooks.getPrimaryNodeAddress(APP, []), '10.0.0.1:16137');
    registryConsensus.testHooks.clearCaches();
    routes = [appips(['10.0.0.1']), locations(['10.0.0.1:16127', '10.0.0.1:16137'])];
    assert.strictEqual(await fluxOS.testHooks.getPrimaryNodeAddress(APP, []), null, 'two instances on one IP: no guessing');
    registryConsensus.testHooks.clearCaches();
    routes = [appips(['10.0.0.9']), locations(['10.0.0.2:16127'])];
    assert.strictEqual(await fluxOS.testHooks.getPrimaryNodeAddress(APP, []), null);

    // The wrapper logs in on the primary with the credential the standby took, once,
    // and only when the node step asks.
    registryConsensus.testHooks.clearCaches();
    routes = [appips(['10.0.0.1']), locations(['10.0.0.2:16127', '10.0.0.1:16137'])];
    const logins = [];
    const reached = [];
    await fluxOS.createBackupTaskWithTeamCredentials(
      NODE,
      APP,
      [COMPONENT],
      async (zelid, key, node) => { logins.push(node); return { zelidAuth: `auth@${node}`, diagnostics: [] }; },
      async (node, auth, app, components, profiles, reach) => {
        reached.push(await reach(), await reach());
        return { status: 'completed', components: [] };
      },
      { [COMPONENT]: profile },
    );
    assert.deepStrictEqual(logins, [NODE, PRIMARY]);
    assert.deepStrictEqual(reached[0], { node: PRIMARY, zelidAuth: `auth@${PRIMARY}` });
    assert.strictEqual(reached[1], reached[0]);
    // No profiles: the primary is there for a refused empty component, unasked.
    seen.length = 0;
    await fluxOS.createBackupTaskWithTeamCredentials(
      NODE,
      APP,
      [COMPONENT],
      async () => ({ zelidAuth: 'auth', diagnostics: [] }),
      async (...args) => { seen.push(args); return { status: 'completed', components: [] }; },
    );
    assert.strictEqual(typeof seen[0][5], 'function');

    // --- Valheim -------------------------------------------------------------------
    const VAPP = 'valheim1790000000000';
    const VCOMP = 'valheimvalheim';
    const valheim = backupProfiles.profileForComponent({
      appname: VAPP, component: VCOMP, repotag: null, componentCount: 1,
    });
    assert.strictEqual(valheim.id, 'valheim-world', 'marketplace component');
    assert.strictEqual(byComponent('valheim').id, 'valheim-world', 'hub plan component');
    assert.strictEqual(byComponent('web', { repotag: 'lloesche/valheim-server:latest' }).id, 'valheim-world');
    assert.strictEqual(byComponent('dragonwildsdragonwilds'), profile, 'Dragonwilds still its own');

    const file = (name, size, minutesAgo = 60) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: new Date(Date.now() - minutesAgo * 60000).toISOString(),
    });
    const dir = (name, size, children) => ({
      name, size, isFile: false, isDirectory: true, ...(children ? { children } : {}),
    });
    // A committed 1.0 world (valheim1790392831101, generation 260), and the
    // half-synced one (valheim1789657999079: .ok and .fwl2 at 852, .db2 and
    // .chunks still at 851).
    const committed = [
      file('00_00__0_1.chunk', 183), file('1e_1e__1_46.chunk', 1142295),
      file('_main.260.chunks', 197), file('_main.260.db2', 149852), file('_main.260.fwl2', 1563), file('_main.260.ok', 4),
      file('_main.259.sync-conflict-20260930-165322-XUVBXFM.db2', 149852),
    ];
    const halfSynced = [
      file('_main.851.chunks', 681), file('_main.851.db2', 164003), file('_main.852.fwl2', 2998), file('_main.852.ok', 4),
    ];
    const worlds = valheim.include[0];
    // Every refusal but "no world" is a sync caught half-way: unsettled.
    const unsettledReason = (problem) => {
      assert.strictEqual(problem && problem.unsettled, true, `unsettled: ${JSON.stringify(problem)}`);
      return problem.reason;
    };
    assert.strictEqual(worlds.validate([dir('localhost', 7800000, committed)]), null);
    assert.match(unsettledReason(worlds.validate([dir('Vally2026', 170000, halfSynced)])), /_main\.852\.ok but no _main\.852\.db2 \(a half-synced save\)/);
    assert.match(unsettledReason(worlds.validate([dir('W', 10, [file('_main.1.db2', 9)])])), /no _main\.N\.ok/, 'a first save in progress');
    assert.strictEqual(worlds.validate([file('Old.db', 9000), file('Old.fwl', 40)]), null, 'a pre-1.0 world');
    assert.match(unsettledReason(worlds.validate([file('Old.db', 9000)])), /Old\.db has no Old\.fwl/);
    // A copy left there for weeks (valheim1777035136949) blocked every backup.
    const day = 24 * 60;
    const leftover = file('Dedicated_backup_20260909-133752.db', 9000, 100 * day);
    assert.strictEqual(worlds.validate([dir('localhost', 1, committed), leftover]), null);
    assert.strictEqual(worlds.validate([leftover]), 'no world', 'a leftover is not a world');
    assert.match(unsettledReason(worlds.validate([file('New.db', 9000, day - 5)])), /New\.db has no New\.fwl/);
    const oldHalf = dir('Dedicated_backup_20260909-133752', 9, [file('_main.1.db2', 9, 2 * day)]);
    assert.strictEqual(worlds.validate([dir('localhost', 1, committed), oldHalf]), null);
    assert.match(unsettledReason(worlds.validate([dir('W', 9, [file('_main.1.db2', 9, 2 * day), file('_main.1.fwl2', 9, 1)])])), /no _main\.N\.ok/);
    // A world of the owner's, however old its half: it may still be arriving.
    assert.match(unsettledReason(worlds.validate([dir('localhost', 1, committed), file('Second.db', 9000, 100 * day)])), /Second\.db has no/);
    assert.match(unsettledReason(worlds.validate([dir('localhost', 1, committed), dir('Second', 9, [file('_main.7.db2', 9, 100 * day)])])), /no _main\.N\.ok/);
    const undated = { ...leftover, modifiedAt: undefined };
    assert.match(unsettledReason(worlds.validate([undated])), /has no/, 'no time, no leftover');
    assert.strictEqual(worlds.validate([]), 'no world');
    assert.strictEqual(worlds.validate([dir('empty', 0, [])]), 'no world');
    assert.strictEqual(worlds.validate([dir('localhost', 1, committed), dir('Vally2026', 1, halfSynced)]) !== null, true, 'every world must be committed');
    // The next save half-arrived: a chunk newer than the committed .ok. Its
    // .ok is at 60 minutes ago; a chunk written a minute later is not this save.
    assert.match(
      unsettledReason(worlds.validate([dir('localhost', 1, [...committed, file('20_1e__1_2.chunk', 593380, 59)])])),
      /localhost\/20_1e__1_2\.chunk is newer than _main\.260\.ok/,
    );
    assert.strictEqual(worlds.validate([dir('localhost', 1, [...committed.slice(0, -1), file('1f_1e__1_1.chunk', 900, 59.95)])]), null, 'within the tolerance of one save');
    assert.strictEqual(worlds.validate([dir('localhost', 1, [...committed, file('_main.261.sync-conflict-20261014-071000-AAAAAAA.db2', 9, 1)])]), null, 'a newer conflict copy is not a save');
    const timeless = committed.map((entry) => ({ ...entry, modifiedAt: undefined }));
    assert.strictEqual(worlds.validate([dir('localhost', 1, timeless)]), null, 'no modifiedAt: the generation check alone');
    // Syncthing still writing a file, inside a world folder or beside it.
    assert.match(unsettledReason(worlds.validate([dir('localhost', 1, [...committed, file('.syncthing._main.261.db2.tmp', 9, 0)])])), /localhost\/\.syncthing\._main\.261\.db2\.tmp is still being synced/);
    assert.match(unsettledReason(worlds.validate([dir('localhost', 1, [...committed, file('~syncthing~1e_1e__1_46.chunk.tmp', 9, 0)])])), /still being synced/);
    assert.match(unsettledReason(worlds.validate([file('Old.db', 9000), file('Old.fwl', 40), file('.syncthing.Old.db.tmp', 9000, 0)])), /\.syncthing\.Old\.db\.tmp is still being synced/);
    // planProfiledArchive carries the flag; a plain-string refusal does not.
    const vPlan = (worldsListing) => backupProfiles.planProfiledArchive(valheim, {
      worlds_local: worldsListing, backups: null, bepinex: null, valheimplus: null, prefs: null, 'adminlist.txt': null, 'bannedlist.txt': null, 'permittedlist.txt': null,
    });
    assert.deepStrictEqual(vPlan([dir('Vally2026', 1, halfSynced)]), {
      fits: false, reason: 'worlds_local: Vally2026 has _main.852.ok but no _main.852.db2 (a half-synced save)', unsettled: true,
    });
    assert.deepStrictEqual(vPlan([]), { fits: false, reason: 'worlds_local: no world' });

    // sameListings: by name, kind, size and modifiedAt, inside listed folders too.
    const listingsA = { worlds_local: [dir('localhost', 1, committed)], prefs: file('prefs', 775), bepinex: null };
    assert(backupProfiles.sameListings(listingsA, JSON.parse(JSON.stringify(listingsA))));
    assert(!backupProfiles.sameListings(listingsA, { ...listingsA, worlds_local: [dir('localhost', 1, [...committed.slice(1), { ...committed[0], size: 184 }])] }), 'a chunk rewritten');
    assert(!backupProfiles.sameListings(listingsA, { ...listingsA, worlds_local: [dir('localhost', 1, [...committed, file('x.chunk', 1)])] }), 'a chunk added');
    assert(!backupProfiles.sameListings(listingsA, { ...listingsA, bepinex: [] }), 'a folder appeared');
    assert(!backupProfiles.sameListings(listingsA, { ...listingsA, prefs: { ...listingsA.prefs, modifiedAt: new Date().toISOString() } }), 'a file touched');

    // The volume: a committed world beside Valheim's own automatic backup, the
    // hourly zips (the newest still being written), BepInEx and the lists.
    const vRoute = (folder, entries) => ({
      match: (r) => r.method === 'get' && r.url === `${NODE}/apps/getfolderinfo/${VAPP}/${VCOMP}/${encodeURIComponent(folder)}`,
      reply: () => (entries ? success(entries) : missing()),
    });
    const valheimVolume = (world = committed, extraWorlds = []) => [
      vRoute('appdata', [
        dir('worlds_local', 0), dir('backups', 0), dir('bepinex', 0), file('prefs', 775),
        file('adminlist.txt', 39), file('bannedlist.txt', 40), file('permittedlist.txt', 42), dir('sync-conflicts', 0),
      ]),
      vRoute('appdata/worlds_local', [
        dir('localhost', 7800000), dir('localhost_backup_auto-20261013120000', 7800000), ...extraWorlds,
      ]),
      vRoute('appdata/worlds_local/localhost', world),
      vRoute('appdata/backups', [
        file('worlds-20261013-160501.zip', 4644289, 125),
        file('worlds-20261013-170502.zip', 4650000, 65),
        file('worlds-20261013-180503.zip', 4700000, 2),
        file('README.txt', 10, 1),
      ]),
      vRoute('appdata/bepinex', [dir('plugins', 120000), file('BepInEx.cfg', 900)]),
      vRoute('appdata/valheimplus', null),
      {
        match: (r) => r.url.startsWith(`${NODE}/apps/createfolder/`),
        reply: () => ({ status: 200, headers: {}, data: { status: 'success', data: {} } }),
      },
      {
        match: (r) => r.method === 'post' && r.url === `${NODE}/apps/compressobject`,
        reply: () => ({ status: 202, headers: {}, data: { status: 'success', data: { jobId: 'job-v' } } }),
      },
      {
        match: (r) => r.url === `${NODE}/apps/operations/job-v`,
        reply: () => success({ status: 'Succeeded' }),
      },
    ];

    calls.length = 0;
    routes = valheimVolume();
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.deepStrictEqual(calls.find((r) => r.url.endsWith('/apps/compressobject')).data, {
      appname: VAPP,
      component: VCOMP,
      source: [
        'appdata/.flux-backup',
        'appdata/worlds_local/localhost',
        'appdata/backups/worlds-20261013-170502.zip',
        'appdata/bepinex',
        'appdata/prefs',
        'appdata/adminlist.txt',
        'appdata/bannedlist.txt',
        'appdata/permittedlist.txt',
      ],
      destination: `backup/local/flux-profile_${VCOMP}.tar.gz`,
      overwrite: true,
    });
    const listedFolders = calls.filter((r) => r.url.includes('/apps/getfolderinfo/')).map((r) => decodeURIComponent(r.url.split('/').pop()));
    assert(!listedFolders.some((folder) => folder.includes('_backup_auto')), "Valheim's own backups are never listed");
    assert.strictEqual(listedFolders.filter((folder) => folder === 'appdata').length, 2, 'appdata is listed once for every file entry, before and after the archive');
    assert.strictEqual(calls.filter((r) => r.url.endsWith('/apps/compressobject')).length, 1, 'nothing changed: one archive');
    // A world folder whose listing answers each time with the next of `replies`
    // (the last one repeats), in front of the volume above.
    const worldListedAs = (...replies) => {
      let served = 0;
      return {
        match: (r) => r.method === 'get' && r.url === `${NODE}/apps/getfolderinfo/${VAPP}/${VCOMP}/${encodeURIComponent('appdata/worlds_local/localhost')}`,
        reply: () => { const entries = replies[Math.min(served, replies.length - 1)]; served += 1; return success(entries); },
      };
    };
    const compressions = () => calls.filter((r) => r.url.endsWith('/apps/compressobject')).length;
    const worldListings = () => calls.filter((r) => r.url.endsWith(encodeURIComponent('appdata/worlds_local/localhost'))).length;
    const nextSave = [...committed, file('1e_1e__1_47.chunk', 1142295, 1)];
    const nextSaveCommitted = [...nextSave.filter((entry) => !/^_main\.260\./.test(entry.name)),
      file('_main.261.chunks', 197, 1), file('_main.261.db2', 149852, 1), file('_main.261.fwl2', 1563, 1), file('_main.261.ok', 4, 1)];

    // Caught half-way, whole when listed again after the wait: the profile still.
    calls.length = 0;
    routes = [worldListedAs(halfSynced, committed), ...valheimVolume()];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.strictEqual(worldListings(), 3, 'half-synced, listed again after the wait, then after the archive');
    assert.strictEqual(compressions(), 1);

    // A save arrived while the archive was being written: written again from the
    // new listing, and kept once a listing after it matches.
    calls.length = 0;
    routes = [worldListedAs(committed, nextSaveCommitted), ...valheimVolume()];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.strictEqual(compressions(), 2, 'the first archive may hold half a save');
    assert.strictEqual(worldListings(), 3);

    // The volume changes under every attempt: the full backup.
    calls.length = 0;
    const touched = (minutesAgo) => committed.map((entry) => (entry.name === '_main.260.ok' ? file(entry.name, 4, minutesAgo) : entry));
    routes = [worldListedAs(committed, touched(50), touched(40)), ...valheimVolume()];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.deepStrictEqual(outcome, { fits: false, changing: true, reason: 'the files changed while archiving, on attempt 2 of 2' });
    assert.strictEqual(compressions(), 2);

    // What arrived while archiving is a save half-way: waited for like the first
    // listing, then archived again once it is whole.
    calls.length = 0;
    routes = [worldListedAs(committed, nextSave, nextSaveCommitted), ...valheimVolume()];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.strictEqual(compressions(), 2);
    assert.strictEqual(worldListings(), 4, 'before, after the archive (half a save), after the wait, after the second archive');

    // ... and when it is still half-way after the wait: the full backup, no third archive.
    calls.length = 0;
    routes = [worldListedAs(committed, nextSave), ...valheimVolume()];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.strictEqual(outcome.fits, false);
    assert.strictEqual(outcome.unsettled, true);
    assert.match(outcome.reason, /1e_1e__1_47\.chunk is newer than _main\.260\.ok/);
    assert.strictEqual(compressions(), 1);

    // The standby caught half-way through a save -> the full backup.
    calls.length = 0;
    routes = valheimVolume(halfSynced);
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.strictEqual(outcome.fits, false);
    assert.match(outcome.reason, /^worlds_local: localhost has _main\.852\.ok but no _main\.852\.db2/);
    assert.strictEqual(outcome.unsettled, true);
    assert.strictEqual(worldListings(), 2, 'listed again after the wait before giving up');
    assert(!calls.some((r) => r.url.endsWith('/apps/compressobject')));

    // More world folders than are worth checking -> the full backup.
    const many = Array.from({ length: backupProfiles.MAX_CHILD_FOLDERS }, (_, i) => dir(`w${i}`, 1));
    routes = [...many.map((d) => vRoute(`appdata/worlds_local/${d.name}`, committed)), ...valheimVolume(committed, many)];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', VAPP, VCOMP, valheim, []);
    assert.match(outcome.reason, /more than 20 folders/);

    // No settled hourly zip yet (a new server): the worlds alone.
    const plan2 = backupProfiles.planProfiledArchive(valheim, {
      worlds_local: [dir('localhost', 1, committed)],
      backups: [file('worlds-20261013-180503.zip', 4700000, 2)],
      bepinex: null,
      valheimplus: null,
      prefs: null,
      'adminlist.txt': null,
      'bannedlist.txt': null,
      'permittedlist.txt': null,
    });
    assert.deepStrictEqual(plan2, { fits: true, sources: ['appdata/.flux-backup', 'appdata/worlds_local/localhost'], bytes: 1 });

    // --- Palworld -------------------------------------------------------------------
    const PAPP = 'palworld1790000000000';
    const PCOMP = 'palworldpalworld';
    const palworld = backupProfiles.profileForComponent({
      appname: PAPP, component: PCOMP, repotag: null, componentCount: 1,
    });
    assert.strictEqual(palworld.id, 'palworld-world', 'marketplace component');
    assert.strictEqual(byComponent('palworld').id, 'palworld-world', 'hub plan component');
    assert.strictEqual(byComponent('web', { repotag: 'runonflux/palworld-server-flux:latest' }).id, 'palworld-world');
    assert.strictEqual(byComponent('valheimvalheim').id, 'valheim-world', 'Valheim still its own');

    // One save: every file of Players/ and the two Level files in the same second
    // (palworld1788788877472, 2026-10-14). `ago` in minutes.
    const SAVED = 3;
    const listingTime = Date.now();
    const at = (minutesAgo, seconds = 0) => new Date(listingTime - minutesAgo * 60000 + seconds * 1000).toISOString();
    const pFile = (name, size, modifiedAt) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt,
    });
    const pDir = (name, size, extra = {}) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(SAVED), ...extra,
    });
    const players = [
      pFile('0F150E1B000000000000000000000000.sav', 14133, at(SAVED)),
      pFile('488F5019000000000000000000000000_dps.sav', 33554, at(SAVED, 0.4)),
    ];
    const worldFiles = (playerFiles = players, extra = []) => [
      pFile('Level.sav', 4587627, at(SAVED, 1)), pFile('LevelMeta.sav', 1931, at(SAVED, 1)),
      pFile('LocalData.sav', 50327, at(40)), pDir('Players', 667270, { children: playerFiles }), ...extra,
    ];
    const pWorld = (files = worldFiles(), excluded = [pDir('backup', 129857180)]) => pDir('C52D1EBB4AE561E5C1BF519CB56B3101', 134795822, {
      children: files, excludedChildren: excluded,
    });
    const pWorlds = palworld.include[0];
    assert.strictEqual(pWorlds.validate([pWorld()]), null);
    assert.strictEqual(pWorlds.validate([pWorld(), pDir('14ADF22A4F2E4A0B9F2D3E5E6A7B8C9D', 0, { children: [], excludedChildren: [] })]), null, 'an empty GUID folder is not checked');
    assert.strictEqual(pWorlds.validate([]), 'no world');
    assert.strictEqual(pWorlds.validate([pDir('E', 0, { children: [], excludedChildren: [] })]), 'no world');
    // Mid-save on the primary, or arriving on the standby.
    assert.match(unsettledReason(pWorlds.validate([pWorld(worldFiles(), [pDir('backup', 1), pFile('Level.sav.new_tmp', 4578572, at(2))])])), /Level\.sav\.new_tmp: a save is still being written or synced/);
    assert.match(unsettledReason(pWorlds.validate([pWorld(worldFiles(), [pDir('world_save_temp', 4914137, { modifiedAt: at(2) })])])), /world_save_temp/);
    assert.match(unsettledReason(pWorlds.validate([pWorld(worldFiles(), [pFile('.syncthing..atomic_save_update_manifest_world.json.tmp', 582, at(SAVED, 30))])])), /atomic_save_update_manifest/);
    // ... but not one a sync gave up on hours ago (64.235.94.187: 06:37 and 09:02
    // beside a Level.sav of 10:28).
    assert.strictEqual(pWorlds.validate([pWorld(worldFiles(), [
      pFile('.syncthing.Level.sav.new_tmp.tmp', 3032089, at(230)), pFile('.syncthing..atomic_save_update_manifest_world.json.tmp', 582, at(90)),
    ])]), null, 'abandoned temporary files');
    assert.match(unsettledReason(pWorlds.validate([pWorld(worldFiles(players.map((f) => ({ ...f, modifiedAt: at(SAVED - 1) }))))])), /Players\/0F150E1B.* is not from the same save/, 'the next save half-arrived');
    assert.match(unsettledReason(pWorlds.validate([pWorld(worldFiles([...players, pFile('A008CC54000000000000000000000000.sav', 6332, at(SAVED + 1))]))])), /A008CC54.* is not from the same save/, 'a player from the save before');
    assert.strictEqual(pWorlds.validate([pWorld(worldFiles([...players, pFile('DB2C1001000000000000000000000000.sav', 30604, at(SAVED + 1088))]))]), null, 'a character the world no longer rewrites');
    assert.match(unsettledReason(pWorlds.validate([pWorld(worldFiles([...players, pFile('.syncthing.DB2C1001000000000000000000000000.sav.tmp', 9, at(1))]))])), /Players\/\.syncthing\..* is still being synced/);
    assert.match(unsettledReason(pWorlds.validate([pWorld([pFile('Level.sav', 9, at(SAVED)), pFile('LevelMeta.sav', 1931, at(SAVED + 1))])])), /LevelMeta\.sav is not from the same save/);
    assert.match(unsettledReason(pWorlds.validate([pWorld([pFile('Level.sav', 9, at(SAVED))])])), /no LevelMeta\.sav/);
    // A world nothing in which has changed for 15 minutes is not mid-save:
    // waiting would not change it. All three were refused for good before.
    const quiet = (minutesAgo, extra = [], playerFiles = []) => pWorld([
      pFile('Level.sav', 4587627, at(minutesAgo)), pFile('LevelMeta.sav', 1931, at(minutesAgo, 10)),
      pDir('Players', 1, { children: playerFiles, modifiedAt: at(minutesAgo) }), ...extra,
    ]);
    assert.strictEqual(pWorlds.validate([quiet(24000)]), null, 'a final save whose LevelMeta.sav landed 10 s later');
    assert.match(unsettledReason(pWorlds.validate([quiet(3)])), /LevelMeta\.sav is not from the same save/, 'the same, still being saved');
    assert.strictEqual(pWorlds.validate([quiet(300, [pDir('world_save_temp', 4914137, { modifiedAt: at(300, -2) })])]), null, 'a save that died hours ago');
    assert.strictEqual(pWorlds.validate([quiet(600, [], [pFile('16B1C9F3000000000000000000000000.sav', 9, at(605))])]), null, 'a world set aside');
    assert.match(unsettledReason(pWorlds.validate([quiet(600, [], [pFile('16B1C9F3000000000000000000000000.sav', 9, at(1))])])), /not from the same save/, 'quiet is every file, players too');
    assert.match(unsettledReason(pWorlds.validate([quiet(600)], Date.now() - 590 * 60000)), /LevelMeta/, 'measured from `now`');

    // The volume, as listed on a standby.
    const W = 'C52D1EBB4AE561E5C1BF519CB56B3101';
    const pRoute = (folder, entries) => ({
      match: (r) => r.method === 'get' && r.url === `${NODE}/apps/getfolderinfo/${PAPP}/${PCOMP}/${encodeURIComponent(folder)}`,
      reply: () => (entries ? success(entries) : missing()),
    });
    const strip = (entries) => entries.map(({ children, ...rest }) => rest);
    const palworldVolume = (files = worldFiles()) => [
      pRoute('appdata', [
        pDir('Config', 9832), pDir('Crashes', 25304), pDir('ImGui', 61), pDir('SaveGames', 134795822),
        pFile('flux-guard.log', 75994, at(1)), pFile('flux-guard.sync-conflict-20260920-190406-U3XHAR2.log', 9000, at(9000)),
        pDir('Mods', 41030000), pFile('1717_AA9DD0E543D84265BF2E2947A1F66406.zip', 115000, at(9000)),
      ]),
      pRoute('appdata/Mods', [pFile('PalBoxGate.pak', 41030000, at(9000))]),
      pRoute('appdata/SaveGames/0', [pDir(W, 134795822), pDir('backup', 3862)]),
      pRoute(`appdata/SaveGames/0/${W}`, [...strip(files), pDir('backup', 129857180), pDir('world_save_bak', 4727876),
        pFile('.syncthing.Level.sav.new_tmp.tmp', 3032089, at(230))]),
      pRoute(`appdata/SaveGames/0/${W}/Players`, players),
      pRoute(`appdata/SaveGames/0/${W}/backup/world`, [
        pDir('2026.10.07-16.16.49', 4900000, { modifiedAt: at(10000) }),
        pDir('2026.10.14-11.49.42', 4900000, { modifiedAt: at(34) }),
        pDir('2026.10.14-11.59.42', 4900000, { modifiedAt: at(24) }),
        pDir('2026.10.14-12.21.42', 4900000, { modifiedAt: at(2) }),
      ]),
      pRoute('appdata/Config/LinuxServer', [pFile('PalWorldSettings.ini', 3588, at(400)), pFile('GameUserSettings.ini', 1859, at(400))]),
      {
        match: (r) => r.url.startsWith(`${NODE}/apps/createfolder/`),
        reply: () => ({ status: 200, headers: {}, data: { status: 'success', data: {} } }),
      },
      {
        match: (r) => r.method === 'post' && r.url === `${NODE}/apps/compressobject`,
        reply: () => ({ status: 202, headers: {}, data: { status: 'success', data: { jobId: 'job-p' } } }),
      },
      {
        match: (r) => r.url === `${NODE}/apps/operations/job-p`,
        reply: () => success({ status: 'Succeeded' }),
      },
    ];
    calls.length = 0;
    routes = palworldVolume();
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', PAPP, PCOMP, palworld, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.deepStrictEqual(calls.find((r) => r.url.endsWith('/apps/compressobject')).data.source, [
      'appdata/.flux-backup',
      `appdata/SaveGames/0/${W}/Level.sav`,
      `appdata/SaveGames/0/${W}/LevelMeta.sav`,
      `appdata/SaveGames/0/${W}/LocalData.sav`,
      `appdata/SaveGames/0/${W}/Players`,
      // The newest restore point at least ten minutes old.
      `appdata/SaveGames/0/${W}/backup/world/2026.10.14-11.59.42`,
      'appdata/Config/LinuxServer',
      // What the owner put in Pal/Saved; not the crash reports, ImGui or logs.
      'appdata/Mods',
      'appdata/1717_AA9DD0E543D84265BF2E2947A1F66406.zip',
    ]);
    const pListed = calls.filter((r) => r.url.includes('/apps/getfolderinfo/')).map((r) => decodeURIComponent(r.url.split('/').pop()));
    assert(!pListed.includes('appdata/SaveGames/0/backup'), 'the stray restore point folder is not a world');
    assert(!pListed.some((folder) => folder.endsWith('world_save_bak')));
    assert(!pListed.some((folder) => /^appdata\/(Crashes|ImGui|SaveGames)$/.test(folder)), 'left out at the top, never listed');
    assert.strictEqual(compressions(), 1, 'nothing changed: one archive');

    // The game writes a restore point every minute: a new one, or one more
    // pruned, between the listing and the check after the archive, is not a
    // change to what was archived.
    const listingsP = await backupProfiles.collectProfileListings(palworld, (folder) => {
      const route = palworldVolume().find((r) => r.match({ method: 'get', url: `${NODE}/apps/getfolderinfo/${PAPP}/${PCOMP}/${encodeURIComponent(`appdata/${folder}`)}` }));
      return route ? route.reply().data.data || null : null;
    });
    const later = JSON.parse(JSON.stringify(listingsP));
    later['SaveGames/0'][0].size += 4900000;
    later['SaveGames/0'][0].modifiedAt = at(0);
    later['SaveGames/0'][0].excludedChildren[1].size += 4900000;
    later['SaveGames/0'][0].latestCandidates.push(pDir('2026.10.14-12.22.42', 4900000, { modifiedAt: at(1) }));
    assert(backupProfiles.sameListings(listingsP, later), 'only the restore points changed');
    const resaved = JSON.parse(JSON.stringify(listingsP));
    resaved['SaveGames/0'][0].children[0].modifiedAt = at(0);
    assert(!backupProfiles.sameListings(listingsP, resaved), 'a new save is a change');

    // Mid-save on the standby -> waited for, then archived.
    calls.length = 0;
    let served = 0;
    // Built once: worldFiles() stamps its files from Date.now(), and two
    // listings a millisecond apart would read as a save in between.
    const settledWorld = strip(worldFiles());
    routes = [{
      match: (r) => r.method === 'get' && r.url === `${NODE}/apps/getfolderinfo/${PAPP}/${PCOMP}/${encodeURIComponent(`appdata/SaveGames/0/${W}`)}`,
      reply: () => {
        served += 1;
        return success(served === 1 ? [...settledWorld, pFile('.syncthing.LevelMeta.sav.new_tmp.tmp', 1931, at(0))] : settledWorld);
      },
    }, ...palworldVolume()];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', PAPP, PCOMP, palworld, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.strictEqual(served, 3, 'mid-save, listed again after the wait, then after the archive');

    // A world with more folders inside than are worth listing -> the full backup.
    const crowded = Array.from({ length: backupProfiles.MAX_CHILD_FOLDERS + 1 }, (_, i) => pDir(`Players.pre-restore-${i}`, 1));
    const crowdedListings = await backupProfiles.collectProfileListings(palworld, async (folder) => {
      if (folder === 'SaveGames/0') return [pDir(W, 1)];
      if (folder === `SaveGames/0/${W}`) return [...strip(worldFiles()), ...crowded];
      return [];
    });
    assert.match(backupProfiles.planProfiledArchive(palworld, crowdedListings).reason, /more than 20 folders/);

    // --- ARK: Survival Ascended ---------------------------------------------------
    const AAPP = 'arksurvivalascended1790000000000';
    const ACOMP = 'arksurvivalascended';
    const ark = backupProfiles.profileForComponent({
      appname: AAPP, component: ACOMP, repotag: null, componentCount: 1,
    });
    assert.strictEqual(ark.id, 'ark-ascended-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'acekorneya/asa_server:2_1_latest' }).id, 'ark-ascended-world', 'by image');
    assert.strictEqual(backupProfiles.profileForComponent({
      appname: 'arksurvivalevolved1790000000000', component: 'arksurvivalevolved', repotag: 'runonflux/ase-server-flux:latest', componentCount: 1,
    }).id, 'ark-evolved-world', 'ARK: Survival Evolved has a profile of its own, not this one');

    // A save on the local ASA 94.15 run (2026-10-05): the world, a player and a
    // tribe, the game's copies of the last saves and the anti-corruption copy.
    const aFile = (name, size, minutesAgo) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const aDir = (name, size, extra = {}) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(3), ...extra,
    });
    const MAP = 'TheIsland_WP';
    const arkWorld = [
      aFile(`${MAP}.ark`, 148897792, 3),
      aFile('00025d8a8e154f73a1b29a5bfbc8c3f1.arkprofile', 61440, 3),
      aFile('1415497718.arktribe', 4096, 3),
    ];
    const arkCopies = [
      aFile(`${MAP}_AntiCorruptionBackup.bak`, 148897792, 900),
      aFile(`${MAP}_18.10.2026_15.05.12.arkrbf`, 147849216, 48),
      aFile(`${MAP}_18.10.2026_15.20.12.arkrbf`, 148373504, 33),
      aFile(`${MAP}_18.10.2026_15.35.12.arkrbf`, 148635648, 18),
      aFile(`${MAP}_18.10.2026_15.50.12.arkrbf`, 148897792, 3),
      aFile(`${MAP}_17.10.2026_21.19.11.ark`, 146800640, 1100),
      aFile(`${MAP}_18.10.2026_13.35.12.ark`, 148635648, 138),
    ];
    const aWorlds = ark.include[0];
    const mapFolder = (kept = arkWorld, leftOut = arkCopies) => aDir(MAP, 1000000000, { children: kept, excludedChildren: leftOut });
    assert.strictEqual(aWorlds.validate([mapFolder()]), null);
    assert.strictEqual(aWorlds.validate([]), 'no world');
    assert.strictEqual(aWorlds.validate([mapFolder(arkWorld.slice(1))]), 'no world', 'profiles without a world');
    assert.strictEqual(aWorlds.validate([mapFolder([aFile(`${MAP}.ark`, 0, 3)])]), 'no world', 'an empty .ark');
    assert.strictEqual(aWorlds.validate([mapFolder([arkCopies[6]], [])]), 'no world', 'only a dated copy');
    assert.match(unsettledReason(aWorlds.validate([mapFolder(arkWorld, [...arkCopies, aFile(`.syncthing.${MAP}.ark.tmp`, 9, 1)])])), /\.syncthing\..* is still being synced/);
    assert.strictEqual(aWorlds.validate([mapFolder(arkWorld, [...arkCopies, aFile(`.syncthing.${MAP}.ark.tmp`, 9, 600)])]), null, 'a sync given up on hours ago');

    // The volume, as listed on a standby.
    const aRoute = (folder, entries) => ({
      match: (r) => r.method === 'get' && r.url === `${NODE}/apps/getfolderinfo/${AAPP}/${ACOMP}/${encodeURIComponent(folder)}`,
      reply: () => (entries ? success(entries) : missing()),
    });
    const arkVolume = (copies = arkCopies) => [
      aRoute('appdata', [
        aDir('Config', 21000), aDir('Logs', 9000000), aDir('Crashes', 300000), aDir('SavedArks', 1000000000),
        aDir('webcache_6613', 2000000), aFile('notes.txt', 120, 9000),
      ]),
      aRoute('appdata/Config', [aDir('WindowsServer', 20000), aDir('FirstLaunchFlags', 10)]),
      aRoute('appdata/Config/WindowsServer', [aFile('GameUserSettings.ini', 9000, 60), aFile('Game.ini', 11000, 60)]),
      aRoute('appdata/Config/FirstLaunchFlags', [aFile('done', 1, 9000)]),
      aRoute('appdata/SavedArks', [aDir(MAP, 1000000000)]),
      aRoute(`appdata/SavedArks/${MAP}`, [...arkWorld, ...copies]),
      {
        match: (r) => r.url.startsWith(`${NODE}/apps/createfolder/`),
        reply: () => ({ status: 200, headers: {}, data: { status: 'success', data: {} } }),
      },
      {
        match: (r) => r.method === 'post' && r.url === `${NODE}/apps/compressobject`,
        reply: () => ({ status: 202, headers: {}, data: { status: 'success', data: { jobId: 'job-a' } } }),
      },
      {
        match: (r) => r.url === `${NODE}/apps/operations/job-a`,
        reply: () => success({ status: 'Succeeded' }),
      },
    ];
    calls.length = 0;
    routes = arkVolume();
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', AAPP, ACOMP, ark, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.deepStrictEqual(calls.find((r) => r.url.endsWith('/apps/compressobject')).data.source, [
      'appdata/.flux-backup',
      `appdata/SavedArks/${MAP}/${MAP}.ark`,
      `appdata/SavedArks/${MAP}/00025d8a8e154f73a1b29a5bfbc8c3f1.arkprofile`,
      `appdata/SavedArks/${MAP}/1415497718.arktribe`,
      // The newest copy at least five minutes old, not the one written 3 minutes ago.
      `appdata/SavedArks/${MAP}/${MAP}_18.10.2026_15.35.12.arkrbf`,
      'appdata/Config',
      'appdata/notes.txt',
    ]);
    const aListed = calls.filter((r) => r.url.includes('/apps/getfolderinfo/')).map((r) => decodeURIComponent(r.url.split('/').pop()));
    assert(!aListed.some((folder) => /^appdata\/(Logs|Crashes|webcache)/.test(folder)), 'left out at the top, never listed');
    assert.strictEqual(aListed.filter((folder) => folder === `appdata/SavedArks/${MAP}`).length, 2, 'the map folder: once before, once after the archive; its copies come from the same listing');

    // A server that has not written a copy yet still archives its world.
    const firstSave = await backupProfiles.collectProfileListings(ark, async (folder) => {
      if (folder === 'SavedArks') return [aDir(MAP, 1)];
      if (folder === `SavedArks/${MAP}`) return [...arkWorld, arkCopies[4]];
      return folder === '' ? [aDir('SavedArks', 1)] : [];
    });
    assert.deepStrictEqual(backupProfiles.planProfiledArchive(ark, firstSave).sources, [
      'appdata/.flux-backup', ...arkWorld.map((saved) => `appdata/SavedArks/${MAP}/${saved.name}`),
    ]);

    // A new save adds a copy and prunes one: not a change to what was archived.
    const arkListings = await backupProfiles.collectProfileListings(ark, (folder) => {
      const route = arkVolume().find((r) => r.match({ method: 'get', url: `${NODE}/apps/getfolderinfo/${AAPP}/${ACOMP}/${encodeURIComponent(folder ? `appdata/${folder}` : 'appdata')}` }));
      return route ? route.reply().data.data || null : null;
    });
    const nextCopy = JSON.parse(JSON.stringify(arkListings));
    nextCopy.SavedArks[0].excludedChildren.splice(1, 1, aFile(`${MAP}_18.10.2026_16.05.12.arkrbf`, 1, 0));
    nextCopy.SavedArks[0].latestCandidates.push(aFile(`${MAP}_18.10.2026_16.05.12.arkrbf`, 1, 0));
    assert(backupProfiles.sameListings(arkListings, nextCopy), 'only the copies changed');
    const resavedArk = JSON.parse(JSON.stringify(arkListings));
    resavedArk.SavedArks[0].children[0].modifiedAt = at(0);
    assert(!backupProfiles.sameListings(arkListings, resavedArk), 'a new save is a change');

    // More players than compressobject takes in one list -> the full backup.
    const crowdedArk = await backupProfiles.collectProfileListings(ark, async (folder) => {
      if (folder === 'SavedArks') return [aDir(MAP, 1)];
      if (folder === `SavedArks/${MAP}`) {
        return [arkWorld[0], ...Array.from({ length: backupProfiles.MAX_ARCHIVE_SOURCES }, (_, i) => aFile(`${String(i).padStart(32, '0')}.arkprofile`, 1, 3))];
      }
      return [];
    });
    assert.match(backupProfiles.planProfiledArchive(ark, crowdedArk).reason, /more than compressobject takes \(1000\)/);

    // --- Project Zomboid -----------------------------------------------------------
    const ZAPP = 'projectzomboid1790000000000';
    const zomboid = backupProfiles.profileForComponent({
      appname: ZAPP, component: 'projectzomboid', repotag: null, componentCount: 1,
    });
    assert.strictEqual(zomboid.id, 'zomboid-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'danixu86/project-zomboid-dedicated-server:42.20.0-release' }).id, 'zomboid-world', 'by image');

    // The volume of the B42 image after two starts (local run, 2026-10-18).
    const zFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const zDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const zWorld = [
      zFile('players.db', 16384), zFile('vehicles.db', 16384), zFile('WorldDictionary.bin', 51200),
      zDir('map', 900000), zDir('chunkdata', 4000), zDir('zpop', 2000), zDir('isoregiondata', 1000),
    ];
    const zomboidVolume = (world = zWorld, extra = []) => async (folder) => {
      if (folder === '') {
        return [
          zDir('Saves', 2200000), zDir('Server', 72000), zDir('db', 88000), zDir('backups', 900000000),
          zDir('Logs', 40000000), zDir('Lua', 4000), zDir('Crafting', 28000), zDir('messaging', 44000),
          zDir('Workshop', 0), zDir('Recording', 0), zFile('options.ini', 3432), zFile('server-console.txt', 248000),
        ];
      }
      if (folder === 'Saves/Multiplayer') return [zDir('projectzomboid', 2200000)];
      if (folder === 'Saves/Multiplayer/projectzomboid') return [...world, ...extra];
      return [];
    };
    const zPlan = backupProfiles.planProfiledArchive(zomboid, await backupProfiles.collectProfileListings(zomboid, zomboidVolume()));
    assert.deepStrictEqual(zPlan.sources, [
      'appdata/.flux-backup',
      'appdata/Saves/Multiplayer/projectzomboid',
      'appdata/Server', 'appdata/db', 'appdata/Lua', 'appdata/Crafting', 'appdata/messaging',
      'appdata/Workshop', 'appdata/Recording', 'appdata/options.ini',
    ]);
    const zPlanOf = async (world, extra) => backupProfiles.planProfiledArchive(zomboid, await backupProfiles.collectProfileListings(zomboid, zomboidVolume(world, extra)));
    assert.match((await zPlanOf(zWorld.slice(1))).reason, /no world/, 'a world folder without players.db');
    assert.match((await zPlanOf([zFile('players.db', 0), ...zWorld.slice(1)])).reason, /no world/, 'an empty players.db');
    const zArriving = await zPlanOf(zWorld, [zFile('.syncthing.players.db.tmp', 9, 1)]);
    assert(zArriving.unsettled && /still being synced/.test(zArriving.reason), 'a sync arriving');
    assert(!(await zPlanOf(zWorld, [zFile('.syncthing.players.db.tmp', 9, 600)])).reason, 'a sync given up on hours ago');
    const noSaves = await backupProfiles.collectProfileListings(zomboid, async (folder) => (folder === '' ? [zDir('Server', 1)] : null));
    assert.strictEqual(backupProfiles.planProfiledArchive(zomboid, noSaves).fits, false, 'a server that never made a world');

    // --- Rust ------------------------------------------------------------------------
    const rust = backupProfiles.profileForComponent({
      appname: 'rustserver1790000000000', component: 'rust', repotag: null, componentCount: 1,
    });
    assert.strictEqual(rust.id, 'rust-world', 'marketplace component');
    assert.strictEqual(byComponent('rustcarbon', { repotag: 'runonflux/rust-carbon-server:latest' }).id, 'rust-world', 'Carbon');
    assert.strictEqual(byComponent('server', { repotag: 'pfeiffermax/rust-game-server:latest' }).id, 'rust-world', 'by image');

    // A Carbon server on the network (2026-10-18) a wipe after its first, as
    // its standby lists it.
    const rFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const rDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const RMAP = 'proceduralmap.4500.1337';
    const rustKept = [
      rFile(`${RMAP}.289.map`, 46500000), rFile(`${RMAP}.289.sav`, 6800000, 3), rFile(`${RMAP}.288.sav`, 6800000, 23000),
      rFile('sv.files.289.db', 5900000), rFile('sv.files.289.db-wal', 6600000), rFile('player.states.289.db', 4096),
      rFile('player.states.289.db-wal', 12392), rFile('player.tokens.db', 4096), rFile('carbon.id', 36),
      rDir('cfg', 2000), rDir('command_history', 200000), rDir('serveremoji', 0),
    ];
    const rustLeftOut = [
      rFile(`${RMAP}.289.navmesh`, 199600000, 3), rFile(`${RMAP}.288.navmesh`, 159000000, 23000),
      rFile(`${RMAP}.289_occlusion_3.dat`, 15400000), rFile(`${RMAP}.288_occlusion_3.dat`, 15400000, 60000),
      rFile(`${RMAP}.289.sav.1`, 6800000, 13), rFile(`${RMAP}.289.sav.2`, 6800000, 23), rFile(`${RMAP}.289.sav.new`, 6800000, 3),
      rFile('sv.files.289.sync-conflict-20261008-224504-XWI5FWK.db-wal', 200000, 15000),
    ];
    const rPlanOf = async (top) => backupProfiles.planProfiledArchive(
      rust,
      await backupProfiles.collectProfileListings(rust, async (folder) => (folder === '' ? top : [])),
    );
    assert.deepStrictEqual((await rPlanOf([...rustKept, ...rustLeftOut])).sources, [
      'appdata/.flux-backup', ...rustKept.map((kept) => `appdata/${kept.name}`),
    ]);
    assert.match((await rPlanOf([rFile(`${RMAP}.289.map`, 46500000), ...rustLeftOut, rDir('cfg', 2000)])).reason, /no world/, 'a server still generating its map, or only the saves before it');
    assert.match((await rPlanOf([...rustKept.filter((kept) => !/\.sav$/.test(kept.name)), rFile(`${RMAP}.289.sav`, 0)])).reason, /no world/, 'an empty save');
    const rArriving = await rPlanOf([...rustKept, rFile(`.syncthing.${RMAP}.289.sav.tmp`, 9, 1)]);
    assert(rArriving.unsettled && /still being synced/.test(rArriving.reason), 'a save arriving');
    assert.deepStrictEqual((await rPlanOf([...rustKept, rFile(`.syncthing.${RMAP}.289.sav.tmp`, 9, 600)])).sources.length, rustKept.length + 1, 'a sync given up on hours ago, left out');
    // littlestache/rust-server: the volume is the whole install, the world deep inside it.
    assert.match((await rPlanOf([rDir('RustDedicated_Data', 1), rFile('RustDedicated', 1), rDir('server', 1)])).reason, /no world/, 'a whole install');

    // --- Terraria --------------------------------------------------------------------
    const terraria = backupProfiles.profileForComponent({
      appname: 'terraria1790000000000', component: 'terrariaterraria', repotag: null, componentCount: 1,
    });
    assert.strictEqual(terraria.id, 'terraria-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'ghcr.io/pryaxis/tshock:6' }).id, 'terraria-world', 'official image');
    assert.strictEqual(byComponent('server', { repotag: 'ryshe/terraria:tshock-latest' }).id, 'terraria-world', 'legacy image');

    // A server on the network (2026-10-18), as its standby lists it.
    const tFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const tDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const terrariaKept = [
      tFile('Chinese_Trading_Market (3).wld', 12300000, 600), tFile('FluxWorld.wld', 12200000, 2), tFile('FluxWorld.wld.bak', 12200000, 2),
      tFile('config.json', 4911), tFile('motd.txt', 386), tFile('rules.txt', 34), tFile('setup.lock', 1),
      tFile('sscconfig.json', 598), tFile('tshock.sqlite', 77824), tFile('whitelist.txt', 121),
    ];
    const terrariaLeftOut = [
      tDir('backups', 158800000), tDir('logs', 200000), tDir('crashes', 0), tFile('tshock.pid', 1),
      tFile('FluxWorld.wld.bak2', 12200000, 12), tFile('config.sync-conflict-20261003-144230-ABCDEFG.json', 4911, 20000),
    ];
    const tPlanOf = async (top) => backupProfiles.planProfiledArchive(
      terraria,
      await backupProfiles.collectProfileListings(terraria, async (folder) => (folder === '' ? top : [])),
    );
    assert.deepStrictEqual((await tPlanOf([...terrariaKept, ...terrariaLeftOut])).sources, [
      'appdata/.flux-backup', ...terrariaKept.map((kept) => `appdata/${kept.name}`),
    ]);
    assert.match((await tPlanOf(terrariaKept.filter((kept) => !/\.wld$/.test(kept.name)))).reason, /no world/, 'only the save before the last');
    assert.match((await tPlanOf([tFile('FluxWorld.wld', 0), tFile('config.json', 4911)])).reason, /no world/, 'an empty world');
    const tArriving = await tPlanOf([...terrariaKept, tFile('.syncthing.FluxWorld.wld.tmp', 9, 1)]);
    assert(tArriving.unsettled && /still being synced/.test(tArriving.reason), 'a world arriving');
    assert.deepStrictEqual((await tPlanOf([...terrariaKept, tFile('.syncthing.FluxWorld.wld.tmp', 9, 600)])).sources.length, terrariaKept.length + 1, 'a sync given up on hours ago, left out');
    // beardedio/terraria keeps its worlds below /config, not at its top.
    assert.match((await tPlanOf([tFile('serverconfig.txt', 300), tFile('banlist.txt', 0)])).reason, /no world/, 'another image');

    // --- Hytale ----------------------------------------------------------------------
    const hytale = backupProfiles.profileForComponent({
      appname: 'hytale1790000000000', component: 'hytale', repotag: null, componentCount: 1,
    });
    assert.strictEqual(hytale.id, 'hytale-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'indifferentbroccoli/hytale-server-docker:latest' }).id, 'hytale-world', 'by image');

    // A modded server on the network (2026-10-18), as its standby lists it.
    const hFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const hDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const hytaleTopKept = [
      hDir('.machine-id', 200), hFile('auth.enc', 4000), hFile('bans.json', 2), hFile('bans.json.bak', 2),
      hFile('config.json', 1500), hFile('config.json.bak', 1500), hDir('earlyplugins', 0), hFile('hstats-server-uuid.txt', 36),
      hDir('mods', 15400000), hFile('permissions.json', 300),
    ];
    const hytaleTopLeftOut = [
      hFile('Assets.zip', 3942800000), hDir('Server', 231700000), hDir('backups', 859100000), hDir('.cache', 53400000),
      hDir('downloader', 17600000), hDir('logs', 3500000), hDir('telemetry', 200000), hFile('start.sh', 2000), hFile('start.bat', 2000),
      hFile('.server-version', 30), hFile('game.zip', 1200000000), hFile('config.sync-conflict-20261017-182622-ABCDEFG.json', 1500, 2000),
    ];
    const hytaleVolume = ({ hWorlds = [hDir('default', 107400000)], extra = [] } = {}) => async (folder) => {
      switch (folder) {
        case '': return [hDir('universe', 107500000), ...hytaleTopKept, ...hytaleTopLeftOut];
        case 'universe': return [hFile('events.json', 20), hFile('events.json.bak', 20), hDir('players', 100000), hDir('resources', 10000), hDir('worlds', 107400000), ...extra];
        case 'universe/worlds': return hWorlds;
        case 'universe/players': return [hFile('96f82292-00bd-4112-b81b-041d0361b363.json', 9000)];
        case 'universe/resources': return [hFile('GameFlags.json', 100), hDir('Instances', 500)];
        default: return [];
      }
    };
    const hPlanOf = async (options) => backupProfiles.planProfiledArchive(
      hytale,
      await backupProfiles.collectProfileListings(hytale, hytaleVolume(options)),
    );
    assert.deepStrictEqual((await hPlanOf()).sources, [
      'appdata/.flux-backup',
      'appdata/universe/events.json', 'appdata/universe/events.json.bak', 'appdata/universe/players', 'appdata/universe/resources', 'appdata/universe/worlds',
      ...hytaleTopKept.map((kept) => `appdata/${kept.name}`),
    ]);
    assert.match((await hPlanOf({ hWorlds: [] })).reason, /no world/, 'a server that has not made its world');
    assert.match((await hPlanOf({ hWorlds: [hDir('default', 0)] })).reason, /no world/, 'an empty world folder');
    const hArriving = await hPlanOf({ extra: [hFile('.syncthing.events.json.tmp', 9, 1)] });
    assert(hArriving.unsettled && /still being synced/.test(hArriving.reason), 'a sync arriving');
    assert(!(await hPlanOf({ extra: [hFile('.syncthing.events.json.tmp', 9, 600)] })).reason, 'a sync given up on hours ago');
    // An owner who never approved the downloader's code: no universe.
    const hNoUniverse = await backupProfiles.collectProfileListings(hytale, async (folder) => (folder === '' ? [hDir('downloader', 17600000), hDir('.machine-id', 200)] : null));
    assert(backupProfiles.planProfiledArchive(hytale, hNoUniverse).reason, 'never installed');

    // --- V Rising --------------------------------------------------------------------
    const vrising = backupProfiles.profileForComponent({
      appname: 'vrising1790000000000', component: 'vrisingvrising', repotag: null, componentCount: 1,
    });
    assert.strictEqual(vrising.id, 'vrising-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'runonflux/vrising-server-flux:latest' }).id, 'vrising-world', 'by image');

    // A server on the network (2026-10-18), as its standby lists it: an
    // autosave every 2 minutes, the game keeping 20 of them.
    const vFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const vDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const vSaves = [
      vFile('AutoSave_383.save.gz', 8300000, 9300), vFile('AutoSave_5108.save.gz', 11500000, 11),
      vFile('AutoSave_5112.save.gz', 11500000, 3), vFile('AutoSave_5113.save.gz', 11500000, 1),
    ];
    const vrisingVolume = ({ saves = vSaves, vWorlds = ['world1'] } = {}) => async (folder) => {
      switch (folder) {
        case '': return [
          vDir('Saves', 224300000), vDir('Settings', 20000), vDir('flux', 100), vFile('archive.zip', 100000),
          vFile('20261017-070019-VRisingServer.log', 500000), vFile('20261018-070021-VRisingServer.log', 300000, 1),
        ];
        case 'Saves/v4': return vWorlds.map((world) => vDir(world, 224300000));
        case 'Settings': return [vFile('ServerHostSettings.json', 2000), vFile('ServerGameSettings.json', 9000), vFile('adminlist.txt', 20)];
        case 'flux': return [vFile('restart.json', 100)];
        default:
          if (/^Saves\/v4\/[^/]+$/.test(folder)) {
            return [vDir('.TEMP', 0), vFile('SessionId.json', 60), vFile('StartDate.json', 40), ...saves];
          }
          return [];
      }
    };
    const vPlanOf = async (options) => backupProfiles.planProfiledArchive(
      vrising,
      await backupProfiles.collectProfileListings(vrising, vrisingVolume(options)),
    );
    assert.deepStrictEqual((await vPlanOf()).sources, [
      'appdata/.flux-backup',
      'appdata/Saves/v4/world1/SessionId.json', 'appdata/Saves/v4/world1/StartDate.json', 'appdata/Saves/v4/world1/AutoSave_5112.save.gz',
      'appdata/Settings', 'appdata/flux', 'appdata/archive.zip',
    ], 'the newest autosave that has settled');
    assert.deepStrictEqual((await vPlanOf({ vWorlds: ['world1', 'old'] })).sources.filter((source) => /AutoSave/.test(source)), [
      'appdata/Saves/v4/world1/AutoSave_5112.save.gz', 'appdata/Saves/v4/old/AutoSave_5112.save.gz',
    ], 'every world');
    assert.match((await vPlanOf({ saves: [] })).reason, /no world/, 'a server that has not saved');
    assert.match((await vPlanOf({ saves: [vFile('AutoSave_1.save.gz', 0, 60)] })).reason, /no world/, 'an empty save');
    const vYoung = await vPlanOf({ saves: [vFile('AutoSave_1.save.gz', 900000, 1)] });
    assert(vYoung.unsettled && /no settled autosave/.test(vYoung.reason), 'a world made a minute ago');
    const vArriving = await vPlanOf({ saves: [...vSaves, vFile('.syncthing.AutoSave_5114.save.gz.tmp', 9, 1)] });
    assert(vArriving.unsettled && /still being synced/.test(vArriving.reason), 'a save arriving');
    assert(!(await vPlanOf({ saves: [...vSaves, vFile('.syncthing.AutoSave_5114.save.gz.tmp', 9, 600)] })).reason, 'a sync given up on hours ago');

    // --- 7 Days to Die ---------------------------------------------------------------
    const sdtd = backupProfiles.profileForComponent({
      appname: '7daystodie1790000000000', component: '7daystodie7daystodie', repotag: null, componentCount: 1,
    });
    assert.strictEqual(sdtd.id, '7dtd-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'runonflux/7dtd-server-flux:latest' }).id, '7dtd-world', 'by image');

    // A server on the network (2026-10-18), as its standby lists it.
    const dFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const dDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const WORLD = 'Nataroha Territory';
    const dGame = [
      dFile('main.ttw', 1600000, 1), dFile('main.ttw.bak', 1600000, 2), dFile('players.xml', 900), dFile('power.dat', 40),
      dDir('Region', 230000000), dDir('Player', 6400000), dDir('ConfigsDump', 16500000),
    ];
    const dBackups = [
      dFile('20261011-050026-world.tar.gz', 221100000, 11000), dFile('20261012-091803-world.tar.gz', 223200000, 9000),
      dFile('20261018-210000-world.tar.gz.part', 90000000, 1),
    ];
    const sdtdVolume = ({ game = dGame, extra = [], backups = dBackups } = {}) => async (folder) => {
      switch (folder) {
        case '': return [
          dDir('Saves', 278600000), dDir('GeneratedWorlds', 156700000), dDir('backups', 1082600000), dDir('logs', 9300000),
          dDir('flux', 100), dDir('titlestorage', 0), dDir('RfsCache', 0), dFile('serverconfig.xml', 9000),
        ];
        case 'Saves': return [dDir(WORLD, 259400000), dFile('sdcs_profiles.sdf', 100), dFile('serveradmin.xml', 900)];
        case `Saves/${WORLD}`: return [dDir('MyGame', 259400000), ...extra];
        case `Saves/${WORLD}/MyGame`: return game;
        case 'backups': return backups;
        case 'GeneratedWorlds': return [dDir(WORLD, 156700000)];
        default: return [];
      }
    };
    const dPlanOf = async (options) => backupProfiles.planProfiledArchive(
      sdtd,
      await backupProfiles.collectProfileListings(sdtd, sdtdVolume(options)),
    );
    assert.deepStrictEqual((await dPlanOf()).sources, [
      'appdata/.flux-backup',
      ...dGame.map((entry) => `appdata/Saves/${WORLD}/MyGame/${entry.name}`), 'appdata/Saves/sdcs_profiles.sdf', 'appdata/Saves/serveradmin.xml',
      'appdata/backups/20261012-091803-world.tar.gz',
      'appdata/GeneratedWorlds', 'appdata/flux', 'appdata/titlestorage', 'appdata/RfsCache', 'appdata/serverconfig.xml',
    ]);
    assert.deepStrictEqual((await dPlanOf({ backups: [] })).sources.filter((source) => /backups/.test(source)), [], 'backups turned off');
    assert.match((await dPlanOf({ game: dGame.filter((entry) => entry.name !== 'main.ttw') })).reason, /no world/, 'no main.ttw');
    assert.match((await dPlanOf({ game: [dFile('main.ttw', 0)] })).reason, /no world/, 'an empty main.ttw');
    const dArriving = await dPlanOf({ game: [...dGame, dFile('.syncthing.main.ttw.tmp', 9, 1)] });
    assert(dArriving.unsettled && /still being synced/.test(dArriving.reason), 'a save arriving');
    const dGivenUp = await dPlanOf({ game: [...dGame, dFile('.syncthing.main.ttw.tmp', 9, 600)] });
    assert(!dGivenUp.reason && !dGivenUp.sources.some((source) => /syncthing/.test(source)), 'a sync given up on hours ago, left out');

    // main.ttw every 30 seconds, with nobody on: not a change. A region is.
    const dListings = await backupProfiles.collectProfileListings(sdtd, sdtdVolume());
    const dTicked = await backupProfiles.collectProfileListings(sdtd, sdtdVolume({
      game: [dFile('main.ttw', 1600100, 0), dFile('main.ttw.bak', 1600000, 1), ...dGame.slice(2)],
    }));
    assert(!backupProfiles.sameListings(dListings, dTicked), 'a change without ignoreChanges');
    assert(backupProfiles.sameListings(dListings, dTicked, sdtd.ignoreChanges), 'only main.ttw ticked');
    const dPlayed = await backupProfiles.collectProfileListings(sdtd, sdtdVolume({
      game: [...dGame.filter((entry) => entry.name !== 'Region'), dDir('Region', 230100000)],
    }));
    assert(!backupProfiles.sameListings(dListings, dPlayed, sdtd.ignoreChanges), 'a region saved');

    // --- Windrose --------------------------------------------------------------------
    const windrose = backupProfiles.profileForComponent({
      appname: 'windrose1790000000000', component: 'windrosewindrose', repotag: null, componentCount: 1,
    });
    assert.strictEqual(windrose.id, 'windrose-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'indifferentbroccoli/windrose-server-docker:latest' }).id, 'windrose-world', 'by image');

    // A Windrose+ server on the network (2026-10-18), as its standby lists it.
    const wFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const wDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const windroseTopKept = [
      wDir('windrose_plus', 60500000), wDir('windrose_plus_data', 30200000), wDir('windrose_plus_mods', 0), wDir('WindrosePlus', 300000),
      wDir('config', 200000), wDir('cpp-mods', 500000), wDir('docs', 7900000), wDir('server', 44300000), wDir('tools', 19800000),
      wFile('windrose_plus.json', 259), wFile('install.ps1', 9000), wFile('UE4SS-settings.ini', 3000), wFile('README.md', 2000),
    ];
    const windroseTopLeftOut = [
      wDir('R5', 3077100000), wDir('Engine', 70000000), wDir('linux64', 52900000), wDir('.DepotDownloader', 200000),
      wFile('steamclient.so', 47400000), wFile('steamclient64.dll', 26300000), wFile('steamclient.dll', 21400000),
      wFile('steamwebrtc64.dll', 13000000), wFile('steamwebrtc.dll', 4800000), wFile('libsteamwebrtc.so', 7600000),
      wFile('tier0_s64.dll', 900000), wFile('tier0_s.dll', 400000), wFile('vstdlib_s64.dll', 500000), wFile('vstdlib_s.dll', 600000),
      wFile('Manifest_UFSFiles_Win64.txt', 6700000), wFile('Manifest_NonUFSFiles_Win64.txt', 9000), wFile('Manifest_DebugFiles_Win64.txt', 9000),
      wFile('WindroseServer.exe', 300000), wFile('R5WorldDescriptionUpdater.exe', 400000), wFile('DedicatedServer.md', 9000),
      wFile('SaveWorkflow.md', 9000), wFile('StartServerForeground.bat', 300), wFile('.windroseplus_version', 8),
    ];
    const windroseVolume = ({ profileFolder = [wDir('RocksDB_v2', 22683654), wDir('RocksDB_v2_Backups', 24190077)], extra = [] } = {}) => async (folder) => {
      switch (folder) {
        case '': return [...windroseTopKept, ...windroseTopLeftOut];
        case 'R5': return [wDir('Binaries', 308400000), wDir('Content', 2513500000), wDir('Saved', 93400000), wFile('ServerDescription.json', 673)];
        case 'R5/Saved/SaveProfiles': return [wDir('Default', 46873731), ...extra];
        case 'R5/Saved/SaveProfiles/Default': return profileFolder;
        case 'R5/Saved/Config': return [wDir('CrashReportClient', 494)];
        default: return [];
      }
    };
    const wPlanOf = async (options) => backupProfiles.planProfiledArchive(
      windrose,
      await backupProfiles.collectProfileListings(windrose, windroseVolume(options)),
    );
    assert.deepStrictEqual((await wPlanOf()).sources, [
      'appdata/.flux-backup',
      'appdata/R5/Saved/SaveProfiles/Default', 'appdata/R5/ServerDescription.json', 'appdata/R5/Saved/Config',
      ...windroseTopKept.map((kept) => `appdata/${kept.name}`),
    ]);
    assert.match((await wPlanOf({ profileFolder: [] })).reason, /no world/, 'a server that has not made its world');
    assert.match((await wPlanOf({ profileFolder: [wDir('RocksDB_v2', 0)] })).reason, /no world/, 'an empty database');
    assert.match((await wPlanOf({ profileFolder: [wDir('RocksDB_v2_Backups', 24190077)] })).reason, /no world/, 'only the copies');
    const wArriving = await wPlanOf({ profileFolder: [wDir('RocksDB_v2', 22683654), wFile('.syncthing.x.tmp', 9, 1)] });
    assert(wArriving.unsettled && /still being synced/.test(wArriving.reason), 'a sync arriving');
    assert(!(await wPlanOf({ profileFolder: [wDir('RocksDB_v2', 22683654), wFile('.syncthing.x.tmp', 9, 600)] })).reason, 'a sync given up on hours ago');

    // --- ARK: Survival Evolved ------------------------------------------------------
    const ase = backupProfiles.profileForComponent({
      appname: 'arksurvivalevolved1790000000000', component: 'arksurvivalevolvedarksurvivalevolved', repotag: null, componentCount: 1,
    });
    assert.strictEqual(ase.id, 'ark-evolved-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'runonflux/ase-server-flux:1.0.4' }).id, 'ark-evolved-world', 'by image');
    assert.strictEqual(byComponent('arksurvivalascended').id, 'ark-ascended-world', 'Ascended keeps its own profile');
    assert.strictEqual(byComponent('server', { repotag: 'acekorneya/asa_server:2_1_latest' }).id, 'ark-ascended-world');

    const eFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const eDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const EMAP = 'Ragnarok';
    const aseWorld = [
      eFile(`${EMAP}.ark`, 61000000), eFile('1415497718.arkprofile', 9000), eFile('2.arktribe', 4096),
    ];
    const aseCopies = [
      eFile(`${EMAP}.ark.bak`, 61000000, 900), eFile('1415497718.profilebak', 9000), eFile('2.tribebak', 4096),
      eFile(`${EMAP}_17.10.2026_21.19.11.ark`, 60000000, 1100),
      eFile(`${EMAP}_18.10.2026_13.35.12.ark`, 60500000, 138),
      eFile(`${EMAP}_18.10.2026_15.50.12.ark`, 60900000, 2),
    ];
    const aseVolume = ({
      maps = [eDir(EMAP, 244000000), eDir('clusters', 100), eDir('.flux-premigration', 300000000)], mapFiles = [...aseWorld, ...aseCopies],
    } = {}) => async (folder) => {
      switch (folder) {
        case '': return [eDir('Saved', 900000000), eDir('flux', 400000000), eFile('.flux-backup', 1)];
        case 'Saved': return [eDir('SavedArks', 700000000), eDir('Config', 21000), eDir('Logs', 9000000), eDir('Crashes', 3000)];
        case 'Saved/SavedArks': return maps;
        case `Saved/SavedArks/${EMAP}`: return mapFiles;
        case 'Saved/SavedArks/clusters': return [];
        case 'flux': return [
          eDir('backups', 300000000), eDir('tmp', 10), eFile('state.json', 900), eFile('mods.json', 300), eFile('admin.secret', 20),
          eFile('restore-pending', 1), eFile('update-check.json', 200), eFile('restore-result.json', 90), eFile('flux.log', 5000000),
          eDir('.flux-before-restore-1', 700000000), eFile('.flux-x.tmp', 3),
        ];
        default: return [];
      }
    };
    const asePlanOf = async (options) => backupProfiles.planProfiledArchive(
      ase,
      await backupProfiles.collectProfileListings(ase, aseVolume(options)),
    );
    assert.deepStrictEqual((await asePlanOf()).sources, [
      'appdata/.flux-backup',
      ...aseWorld.map((kept) => `appdata/Saved/SavedArks/${EMAP}/${kept.name}`),
      // The newest dated copy that has settled, not the one written 2 minutes ago.
      `appdata/Saved/SavedArks/${EMAP}/${EMAP}_18.10.2026_13.35.12.ark`,
      'appdata/Saved/Config',
      'appdata/flux/state.json', 'appdata/flux/mods.json', 'appdata/flux/admin.secret',
    ]);
    assert.match((await asePlanOf({ mapFiles: [eFile(`${EMAP}_18.10.2026_13.35.12.ark`, 60500000)] })).reason, /no world/, 'only a dated copy');
    assert.match((await asePlanOf({ mapFiles: [eFile(`${EMAP}.ark`, 0)] })).reason, /no world/, 'an empty world');
    const aseSyncing = await asePlanOf({ mapFiles: [...aseWorld, eFile(`.syncthing.${EMAP}.ark.tmp`, 9, 1)] });
    assert(aseSyncing.unsettled && /still being synced/.test(aseSyncing.reason), 'a sync arriving');
    // The 1.0.0/1.0.1 layout, worlds loose in SavedArks, and an older image's
    // volume (no Saved/SavedArks at the top) both take the full backup.
    assert.match((await asePlanOf({ maps: [eFile(`${EMAP}.ark`, 61000000)] })).reason, /no world/, 'worlds not yet in a folder per map');
    const aseLegacy = backupProfiles.planProfiledArchive(
      ase,
      await backupProfiles.collectProfileListings(ase, async (folder) => (folder === '' ? [eDir('ShooterGame', 23000000000), eDir('steamapps', 1000)] : null)),
    );
    assert.match(aseLegacy.reason, /Saved\/SavedArks does not exist/, 'a volume that is the whole install');

    // --- Soulmask -------------------------------------------------------------------
    const soulmask = backupProfiles.profileForComponent({
      appname: 'soulmask1790000000000', component: 'soulmasksoulmask', repotag: null, componentCount: 1,
    });
    assert.strictEqual(soulmask.id, 'soulmask-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'runonflux/soulmask-server-flux:1.0.2' }).id, 'soulmask-world', 'by image');

    // Cloud Mist Forest on image 1.0.2 (2026-10-23): the world, SQLite's
    // sidecars while it runs, the game's hourly copies.
    const smFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const smDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const SMAP = 'Level01_Main';
    const soulWorld = [smFile('world.db', 40000000), smFile('world.db-wal', 4000000), smFile('world.db-shm', 32768)];
    const soulCopies = [
      smFile('2026102310.db', 39000000, 1500), smFile('2026102312.db', 39500000, 800), smFile('2026102314.db', 39900000, 2),
      smFile('world.db.flux-unusable-20261024', 39000000, 3000),
    ];
    const soulVolume = ({ mapFiles = [...soulWorld, ...soulCopies], dedicated = [smDir(SMAP, 120000000)], saved = null } = {}) => async (folder) => {
      switch (folder) {
        case '': return [smDir('Saved', 130000000), smDir('flux', 9000000), smFile('.flux-backup', 1)];
        case 'Saved': return saved || [
          smDir('Worlds', 120000000), smDir('GameplaySettings', 4000), smDir('Logs', 0), smDir('Crashes', 0), smFile('WhiteAccountList.txt', 40),
        ];
        case 'Saved/Worlds': return [smDir('Dedicated', 120000000), smDir('Creative', 5000)];
        case 'Saved/Worlds/Dedicated': return dedicated;
        case `Saved/Worlds/Dedicated/${SMAP}`: return mapFiles;
        case 'flux/backups': return [
          smFile('20261024-090000-soulmask.tar.gz', 8600000, 900), smFile('20261025-030000-soulmask.tar.gz', 8700000, 200),
          smFile('20261025-090000-soulmask.tar.gz', 8700000, 2), smFile('index.json', 900, 2),
        ];
        case 'flux': return [
          smDir('backups', 8600000), smDir('.flux-backup-ab12', 40000000), smFile('flux.log', 5000000), smDir('uploads', 40000000), smDir('sync-conflicts', 10), smFile('state.json', 700), smFile('worlds.json', 90),
          smFile('gameplay.json', 300), smFile('whitelist.json', 20), smFile('restore-pending.json', 80), smFile('update-state.json', 80),
        ];
        default: return [];
      }
    };
    const soulPlanOf = async (options) => backupProfiles.planProfiledArchive(
      soulmask,
      await backupProfiles.collectProfileListings(soulmask, soulVolume(options)),
    );
    assert.deepStrictEqual((await soulPlanOf()).sources, [
      'appdata/.flux-backup',
      ...soulWorld.map((kept) => `appdata/Saved/Worlds/Dedicated/${SMAP}/${kept.name}`),
      // The newest hourly copy at least five minutes old, not the one from 2 minutes ago.
      `appdata/Saved/Worlds/Dedicated/${SMAP}/2026102312.db`,
      'appdata/Saved/Worlds/Creative',
      'appdata/Saved/GameplaySettings', 'appdata/Saved/WhiteAccountList.txt',
      'appdata/flux/state.json', 'appdata/flux/worlds.json', 'appdata/flux/gameplay.json', 'appdata/flux/whitelist.json',
      // The image's own consistent copy of the world: the newest settled one.
      'appdata/flux/backups/20261025-030000-soulmask.tar.gz',
    ]);
    assert.match((await soulPlanOf({ mapFiles: soulCopies })).reason, /no world/, 'only the game\'s hourly copies');
    assert.match((await soulPlanOf({ mapFiles: [smFile('world.db', 0)] })).reason, /no world/, 'an empty world');
    assert.match((await soulPlanOf({ dedicated: [] })).reason, /no world/, 'a server that has not made its world');
    const soulSyncing = await soulPlanOf({ mapFiles: [...soulWorld, smFile('.syncthing.world.db.tmp', 9, 1)] });
    assert(soulSyncing.unsettled && /still being synced/.test(soulSyncing.reason), 'a sync arriving');
    assert(!(await soulPlanOf({ mapFiles: [...soulWorld, smFile('.syncthing.world.db.tmp', 9, 600)] })).reason, 'a sync given up on hours ago');
    // An earlier community image kept the world elsewhere: the full backup.
    const soulLegacy = backupProfiles.planProfiledArchive(
      soulmask,
      await backupProfiles.collectProfileListings(soulmask, async (folder) => (folder === '' ? [smDir('WS', 9000000000), smDir('steamcmd', 1000)] : null)),
    );
    assert.match(soulLegacy.reason, /Saved\/Worlds\/Dedicated does not exist/, 'sknnr layout');

    // --- Conan Exiles ---------------------------------------------------------------
    const conan = backupProfiles.profileForComponent({
      appname: 'conanexiles1790000000000', component: 'conanexilesconanexiles', repotag: null, componentCount: 1,
    });
    assert.strictEqual(conan.id, 'conan-exiles-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'runonflux/conanexiles-server-flux:1.0.2' }).id, 'conan-exiles-world', 'by image');
    assert.strictEqual(byComponent('server', { repotag: 'alinmear/docker-conanexiles:latest' }).id, 'conan-exiles-world', 'the earlier image is matched too');
    assert.deepStrictEqual(backupProfiles.restoreClearRules(conan).map((rule) => rule.folder), ['Saved']);
    assert(new RegExp(backupProfiles.restoreClearRules(conan)[0].name).test('game_0.db-wal'));
    const conanClear = new RegExp(backupProfiles.restoreClearRules(conan)[0].name);
    assert(conanClear.test('game.db-journal') && conanClear.test('game.db') && conanClear.test('game_0.db'), 'what put_world replaces');
    assert(!conanClear.test('game_0_backup_1.db') && !conanClear.test('game_0.db.flux-unusable-1'), 'not the copies');
    assert.deepStrictEqual(backupProfiles.restoreClearRules(soulmask).map((rule) => rule.folder), ['Saved/Worlds/Dedicated/*']);

    const cFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const cDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const conanSaved = [
      cFile('game_0.db', 180000000), cFile('game_0.db-wal', 4000000, 1), cFile('game_0.db-shm', 32768, 1),
      cDir('Config', 21000), cFile('blacklist.txt', 40),
    ];
    const conanCopies = [
      cFile('game_0_backup_1.db', 179000000, 700), cFile('game_0_backup_2.db', 178000000, 1400), cFile('game_0.db.flux-unusable-20261024', 180000000, 2000),
      cFile('game_0.db.flux-new', 180000000, 1),
    ];
    const conanVolume = ({ saved = [...conanSaved, ...conanCopies] } = {}) => async (folder) => {
      switch (folder) {
        case '': return [cDir('Saved', 540000000), cDir('flux', 190000000), cFile('.flux-backup', 1)];
        case 'Saved': return [...saved, cDir('Logs', 0), cDir('Crashes', 0), cDir('ExtractedMods', 0)];
        case 'flux/backups': return [
          cFile('20261025-030000-conan.tar.gz', 40000000, 200), cFile('20261025-090000-conan.tar.gz', 40000000, 2), cFile('index.json', 900, 2),
        ];
        case 'flux': return [
          cDir('backups', 180000000), cFile('flux.log', 5000000), cDir('.flux-restore-x', 9), cDir('import', 9000000), cDir('sync-conflicts', 10), cFile('state.json', 700), cFile('worlds.json', 90),
          cFile('mods.json', 300), cFile('rcon-password', 20), cFile('bans-pending.json', 20), cFile('settings-pending.json', 80),
          cFile('restore-pending.json', 80), cFile('update-target.json', 80), cFile('mods-update-target.json', 80),
        ];
        default: return [];
      }
    };
    const conanPlanOf = async (options) => backupProfiles.planProfiledArchive(
      conan,
      await backupProfiles.collectProfileListings(conan, conanVolume(options)),
    );
    assert.deepStrictEqual((await conanPlanOf()).sources, [
      'appdata/.flux-backup',
      ...conanSaved.map((kept) => `appdata/Saved/${kept.name}`),
      'appdata/flux/state.json', 'appdata/flux/worlds.json', 'appdata/flux/mods.json', 'appdata/flux/rcon-password',
      'appdata/flux/bans-pending.json', 'appdata/flux/settings-pending.json',
      'appdata/flux/backups/20261025-030000-conan.tar.gz',
    ]);
    assert.match((await conanPlanOf({ saved: conanCopies })).reason, /no world/, 'only the game\'s rotating copies');
    assert.match((await conanPlanOf({ saved: [cFile('game_0.db', 0)] })).reason, /no world/, 'an empty world');
    assert.strictEqual((await conanPlanOf({ saved: [cFile('game.db', 90000000)] })).reason, undefined, 'an imported pre-Enhanced world');
    const conanSyncing = await conanPlanOf({ saved: [...conanSaved, cFile('.syncthing.game_0.db.tmp', 9, 1)] });
    assert(conanSyncing.unsettled && /still being synced/.test(conanSyncing.reason), 'a sync arriving');
    // The Wine server of docker-conanexiles keeps its saves inside the install.
    const conanLegacy = backupProfiles.planProfiledArchive(
      conan,
      await backupProfiles.collectProfileListings(conan, async (folder) => (folder === '' ? [cDir('ConanSandbox', 9000000000), cDir('Engine', 1000)] : null)),
    );
    assert.match(conanLegacy.reason, /Saved does not exist/, 'the earlier image\'s layout');

    // --- SCUM -----------------------------------------------------------------------
    const scum = backupProfiles.profileForComponent({
      appname: 'scum1790000000000', component: 'scumscum', repotag: null, componentCount: 1,
    });
    assert.strictEqual(scum.id, 'scum-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'runonflux/scum-server-flux:1.0.1' }).id, 'scum-world', 'by image');
    // The save snapshot is whole, so its sidecars are cleared, never the snapshot itself
    // (the archive replaces that), the backups, nor anything in another folder.
    assert.deepStrictEqual(backupProfiles.restoreClearRules(scum).map((rule) => rule.folder), ['SaveFiles']);
    const scumClear = new RegExp(backupProfiles.restoreClearRules(scum)[0].name);
    assert(scumClear.test('SCUM.db-wal') && scumClear.test('SCUM.db-shm') && scumClear.test('SCUM.db-journal') && scumClear.test('SCUM.db.part'), 'stale sidecars');
    assert(!scumClear.test('SCUM.db') && !scumClear.test('snapshot.json'), 'the snapshot pair is restored, not cleared');

    // The volume of image 1.0.0 (2026-10-29): the snapshot pair, the config, the
    // image's state, 8 tar.gz of the save, an import in uploads, and the scratch
    // folders an image before 1.0.1 leaves on the synced volume.
    const uFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const uDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const scumSaveFiles = [uFile('SCUM.db', 4700000, 3), uFile('snapshot.json', 80, 3)];
    const scumSaveJunk = [
      uFile('SCUM.db.part', 2000000, 0), uFile('SCUM.db-wal', 400000, 3), uFile('SCUM.db-shm', 32768, 3),
      uFile('SCUM.db.sync-conflict-20261029-101500-ABCDEFG', 4700000, 600),
    ];
    const scumConfig = [
      uFile('ServerSettings.ini', 28000), uFile('AdminUsers.ini', 40), uFile('BannedUsers.ini', 0), uFile('WhitelistedUsers.ini', 0),
      uFile('ExclusiveUsers.ini', 0), uFile('SilencedUsers.ini', 0), uFile('ServerSettingsAdminUsers.ini', 0),
      uFile('RaidTimes.json', 300), uFile('EconomyOverride.json', 9000), uFile('Notifications.json', 900),
    ];
    const scumVolume = ({ saveFiles = [...scumSaveFiles, ...scumSaveJunk] } = {}) => async (folder) => {
      switch (folder) {
        case '': return [
          uDir('Config', 40000), uDir('SaveFiles', 4800000), uDir('flux', 4100000000), uFile('.flux-backup', 1),
          uDir('.flux-backup-ab12cd', 4700000), uDir('.flux-restore-ef34gh', 4700000),
        ];
        case 'Config': return [uDir('WindowsServer', 40000)];
        case 'Config/WindowsServer': return scumConfig;
        case 'SaveFiles': return saveFiles;
        case 'flux/backups': return [
          uFile('20261029-030000-scum.tar.gz', 1200000, 400), uFile('20261029-090000-scum.tar.gz', 1200000, 120),
          uFile('20261029-150000-scum.tar.gz', 1200000, 2), uFile('20261029-150000-scum.tar.gz.part', 300000, 0), uFile('index.json', 900, 2),
        ];
        case 'flux': return [
          uDir('backups', 9600000), uDir('uploads', 4000000000), uDir('sync-conflicts', 10), uDir('.flux-restore-x', 9), uFile('flux.log', 5000000),
          uFile('state.json', 700), uFile('env-applied.json', 200), uFile('db-seen.json', 20), uFile('last-restore.json', 90),
          uFile('restore-pending.json', 80), uFile('update-target.json', 80), uFile('update-failed.json', 80),
        ];
        default: return [];
      }
    };
    const scumPlanOf = async (options) => backupProfiles.planProfiledArchive(
      scum,
      await backupProfiles.collectProfileListings(scum, scumVolume(options)),
    );
    assert.deepStrictEqual((await scumPlanOf()).sources, [
      'appdata/.flux-backup',
      'appdata/SaveFiles/SCUM.db', 'appdata/SaveFiles/snapshot.json',
      'appdata/Config/WindowsServer',
      'appdata/flux/state.json', 'appdata/flux/env-applied.json', 'appdata/flux/db-seen.json',
      // The image's own consistent copy of the save: the newest settled one.
      'appdata/flux/backups/20261029-090000-scum.tar.gz',
    ]);
    assert.match((await scumPlanOf({ saveFiles: scumSaveJunk })).reason, /no world/, 'only sidecars and a half-written snapshot');
    assert.match((await scumPlanOf({ saveFiles: [uFile('SCUM.db', 0)] })).reason, /no world/, 'an empty snapshot');
    assert.match((await scumPlanOf({ saveFiles: [uFile('snapshot.json', 80)] })).reason, /no world/, 'metadata without a snapshot');
    const scumSyncing = await scumPlanOf({ saveFiles: [...scumSaveFiles, uFile('.syncthing.SCUM.db.tmp', 9, 1)] });
    assert(scumSyncing.unsettled && /still being synced/.test(scumSyncing.reason), 'a sync arriving');
    // A volume with no SaveFiles (a server that has not made its first snapshot, or another
    // image): the full backup.
    const scumLegacy = backupProfiles.planProfiledArchive(
      scum,
      await backupProfiles.collectProfileListings(scum, async (folder) => (folder === '' ? [uDir('SCUM', 9000000000), uDir('steamcmd', 1000)] : null)),
    );
    assert.match(scumLegacy.reason, /SaveFiles does not exist/, 'a volume that is the whole install');

    // --- Garry's Mod ----------------------------------------------------------------
    const gmod = backupProfiles.profileForComponent({
      appname: 'garrysmod1790000000000', component: 'garrysmodgarrysmod', repotag: null, componentCount: 1,
    });
    assert.strictEqual(gmod.id, 'garrysmod-data', 'marketplace component');
    assert.strictEqual(byComponent('garrysmod').id, 'garrysmod-data', 'hub plan component');
    assert.strictEqual(byComponent('server', { repotag: 'ich777/steamcmd:garrysmod' }).id, 'garrysmod-data', 'the earlier image is matched too');

    // The folder as the image lists it (2026-10-08): the stock .vpk files, the
    // owner's folders, sv.db with the addons' data, the console logs.
    const gFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const gDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    // The stock folders are the depot manifests' of 2026.09.17 (app 4020).
    const gmodKept = [
      gDir('cfg', 9000), gDir('data', 120000), gDir('addons', 4000000), gDir('gamemodes', 3000000), gDir('maps', 92100000),
      gDir('lua', 1300000), gFile('sv.db', 24576), gDir('settings', 800000), gDir('resource', 37700000), gDir('scenes', 2700000),
      gDir('particles', 700000), gFile('gameinfo.txt', 800),
    ];
    const gmodLeftOut = [
      gFile('garrysmod_dir.vpk', 330000), gFile('garrysmod_000.vpk', 1000000000), gFile('fallbacks_dir.vpk', 900), gFile('fallbacks_000.vpk', 90000000),
      gFile('garrysmod.ver', 40), gFile('steam.inf', 80), gDir('bin', 28600000), gDir('flux', 200000000), gDir('cache', 0), gFile('.flux-backup', 1),
    ];
    const gmodPlanOf = async (listing) => backupProfiles.planProfiledArchive(
      gmod,
      await backupProfiles.collectProfileListings(gmod, async (folder) => (folder === '' ? listing : [])),
    );
    const gmodPlan = await gmodPlanOf([...gmodKept, ...gmodLeftOut]);
    assert.strictEqual(gmodPlan.reason, undefined, 'the stock folder fits');
    assert.deepStrictEqual(gmodPlan.sources, [
      'appdata/.flux-backup', ...gmodKept.map((kept) => `appdata/${kept.name}`),
    ]);
    // The stock folder count is the game's, and the owner adds more: past the 20 an entry lists one level deeper, a `shallow` entry has no limit.
    const manyFolders = Array.from({ length: 40 }, (_, i) => gDir(`folder${i}`, 1000));
    assert.strictEqual((await gmodPlanOf([...manyFolders, ...gmodLeftOut])).reason, undefined, '40 folders');
    // The same through the node: 40 folders reach compressobject with the right sources.
    const GAPP = 'garrysmod1790000000000';
    const GCOMP = 'garrysmodgarrysmod';
    const gRoute = (folder, entries) => ({
      match: (r) => r.method === 'get' && r.url === `${NODE}/apps/getfolderinfo/${GAPP}/${GCOMP}/${encodeURIComponent(folder)}`,
      reply: () => success(entries),
    });
    calls.length = 0;
    routes = [
      gRoute('appdata', [...manyFolders, ...gmodKept.slice(-1), ...gmodLeftOut]),
      {
        match: (r) => r.url.startsWith(`${NODE}/apps/createfolder/`),
        reply: () => ({ status: 200, headers: {}, data: { status: 'success', data: {} } }),
      },
      {
        match: (r) => r.method === 'post' && r.url === `${NODE}/apps/compressobject`,
        reply: () => ({ status: 202, headers: {}, data: { status: 'success', data: { jobId: 'job-g' } } }),
      },
      {
        match: (r) => r.url === `${NODE}/apps/operations/job-g`,
        reply: () => success({ status: 'Succeeded' }),
      },
    ];
    outcome = await fluxOS.testHooks.createProfiledArchiveOnNode(NODE, 'auth', GAPP, GCOMP, gmod, []);
    assert.deepStrictEqual(outcome, { fits: true });
    assert.deepStrictEqual(calls.find((r) => r.url.endsWith('/apps/compressobject')).data.source, [
      'appdata/.flux-backup', ...manyFolders.map((folder) => `appdata/${folder.name}`), 'appdata/gameinfo.txt',
    ]);
    assert(!calls.some((r) => r.url.includes('/apps/getfolderinfo/') && /folder\d/.test(decodeURIComponent(r.url))), 'a shallow entry never lists its folders');
    // A shallow entry is compared by its folders' own size and time.
    const gmodBefore = await backupProfiles.collectProfileListings(gmod, async (folder) => (folder === '' ? [...gmodKept, ...gmodLeftOut] : []));
    assert(backupProfiles.sameListings(gmodBefore, JSON.parse(JSON.stringify(gmodBefore))));
    const gmodAfter = JSON.parse(JSON.stringify(gmodBefore));
    gmodAfter[''].find((item) => item.name === 'data').size += 1;
    assert(!backupProfiles.sameListings(gmodBefore, gmodAfter), 'a folder that grew');
    // `shallow` does not widen the limit of the other entries: 21 folders in Soulmask's Saved are still refused.
    const soulManyFolders = Array.from({ length: 21 }, (_, i) => smDir(`f${i}`, 10));
    assert.match((await soulPlanOf({ saved: soulManyFolders })).reason, /holds more than 20 folders to check/);
    // And it is not allowed with the options that need those listings.
    assert.match(backupProfiles.planProfiledArchive(
      {
        include: [{
          path: '', children: true, shallow: true, excludeWithin: /x/,
        }],
      },
      {
        '': [gDir('a', 1)],
      },
    ).reason, /shallow cannot be combined/);
    const gmodSyncing = await gmodPlanOf([...gmodKept, ...gmodLeftOut, gFile('.syncthing.sv.db.tmp', 9, 1)]);
    assert(gmodSyncing.unsettled && /still being synced/.test(gmodSyncing.reason), 'a sync arriving');
    // ich777/steamcmd:garrysmod: the volume is serverfiles, with the game folder one level down.
    const gmodLegacy = await gmodPlanOf([gDir('garrysmod', 6000000000), gDir('bin', 300000000), gFile('srcds_run', 20000), gFile('srcds_linux', 90000)]);
    assert.match(gmodLegacy.reason, /no stock garrysmod_dir\.vpk/, 'the earlier image\'s layout');
    assert.match((await gmodPlanOf([...gmodKept, gFile('garrysmod_dir.vpk', 0)])).reason, /no stock garrysmod_dir\.vpk/, 'a game folder with no stock files yet');

    // --- The games of the hub with no profile (2026-10-25) --------------------------
    // Their data volumes are saves and settings already (the install is on a
    // local mount, or in the image), so none of them may fall under a profile
    // written for another game: each marketplace component and image is checked.
    const withoutProfile = [
      ['factorio', 'factoriotools/factorio:stable'],
      // These two can keep nothing in flux/, so a restore could not clear a queued request.
      ['theisletheisle', 'runonflux/theisle-server-flux:1.1.2'],
      ['teamfortress2teamfortress2', 'runonflux/tf2-server-flux:1.0.2'],
      ['vintagestoryvintagestory', 'runonflux/vintagestory-server-flux:1.0.3'],
      ['armareforgerarmareforger', 'runonflux/arma-reforger:latest'],
    ];
    withoutProfile.forEach(([component, repotag]) => {
      assert.strictEqual(byComponent(component, { appname: `${component}1790000000000` }), null, `${component} by component`);
      assert.strictEqual(byComponent('server', { repotag, appname: 'x1' }), null, `${repotag} by image`);
    });
    // And the four that have one do not resolve to each other, nor to a neighbour.
    [
      ['arksurvivalevolvedarksurvivalevolved', 'ark-evolved-world'], ['arksurvivalascendedarksurvivalascended', 'ark-ascended-world'],
      ['soulmasksoulmask', 'soulmask-world'], ['conanexilesconanexiles', 'conan-exiles-world'], ['scumscum', 'scum-world'], ['garrysmodgarrysmod', 'garrysmod-data'],
      ['terrariaterraria', 'terraria-world'], ['rustrust', 'rust-world'],
    ].forEach(([component, id]) => assert.strictEqual(byComponent(component, { appname: `${component}1790000000000` }).id, id, component));

    // --- Satisfactory ---------------------------------------------------------------
    const satisfactory = backupProfiles.profileForComponent({
      appname: 'satisfactory1790000000000', component: 'satisfactory', repotag: null, componentCount: 1,
    });
    assert.strictEqual(satisfactory.id, 'satisfactory-world', 'marketplace component');
    assert.strictEqual(byComponent('server', { repotag: 'wolveix/satisfactory-server:latest' }).id, 'satisfactory-world', 'by image');

    // A modded server on the network (2026-10-18), as its standby lists it.
    const sFile = (name, size, minutesAgo = 30) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: at(minutesAgo),
    });
    const sDir = (name, size) => ({
      name, size, isFile: false, isDirectory: true, modifiedAt: at(30),
    });
    const sSaves = [
      sFile('FluxManualSave.sav', 84236), sFile('FluxManualSave_continue.sav', 84492), sFile('probe_autosave_0.sav', 84212),
    ];
    const satisfactoryVolume = ({ saves = sSaves, extra = [], mods = true } = {}) => async (folder) => {
      switch (folder) {
        case '': return [sDir('backups', 252932), sDir('flux', 20), sDir('gamefiles', 2893128873), sDir('logs', 27403), sDir('saved', 258078)];
        case 'saved': return [sFile('ServerSettings.64804.sav', 5138), sDir('blueprints', 0), sDir('server', 252940)];
        case 'saved/server': return [...saves, ...extra];
        case 'saved/blueprints': return [];
        case 'gamefiles/FactoryGame/Saved/Config': return [sDir('CrashReportClient', 407), sDir('LinuxServer', 6909)];
        case 'gamefiles/FactoryGame/Mods': return mods ? [sDir('SML', 3482527), sDir('InfiniteZoop', 335416)] : null;
        case 'gamefiles/FactoryGame/Configs': return mods ? [sFile('InfiniteZoop.cfg', 130)] : null;
        default: return [];
      }
    };
    const sPlanOf = async (options) => backupProfiles.planProfiledArchive(
      satisfactory,
      await backupProfiles.collectProfileListings(satisfactory, satisfactoryVolume(options)),
    );
    assert.deepStrictEqual((await sPlanOf()).sources, [
      'appdata/.flux-backup',
      'appdata/saved/ServerSettings.64804.sav', 'appdata/saved/blueprints', 'appdata/saved/server',
      'appdata/gamefiles/FactoryGame/Saved/Config',
      'appdata/gamefiles/FactoryGame/Mods',
      'appdata/gamefiles/FactoryGame/Configs',
      'appdata/flux',
    ]);
    assert.deepStrictEqual((await sPlanOf({ mods: false })).sources, [
      'appdata/.flux-backup',
      'appdata/saved/ServerSettings.64804.sav', 'appdata/saved/blueprints', 'appdata/saved/server',
      'appdata/gamefiles/FactoryGame/Saved/Config',
      'appdata/flux',
    ], 'an unmodded server');
    assert.match((await sPlanOf({ saves: [] })).reason, /no world/, 'a server nobody has created a session on');
    assert.match((await sPlanOf({ saves: [sFile('FluxManualSave.sav', 0)] })).reason, /no world/, 'an empty save');
    const sArriving = await sPlanOf({ extra: [sFile('.syncthing.probe_autosave_1.sav.tmp', 9, 1)] });
    assert(sArriving.unsettled && /still being synced/.test(sArriving.reason), 'a save arriving');
    assert(!(await sPlanOf({ extra: [sFile('.syncthing.probe_autosave_1.sav.tmp', 9, 600)] })).reason, 'a sync given up on hours ago');

    // --- Minecraft -----------------------------------------------------------------
    const mcProfile = (component, repotag = null, appname = 'minecraftserver1790000000000') => backupProfiles.profileForComponent({
      appname, component, repotag, componentCount: 1,
    });
    assert.strictEqual(mcProfile('minecraft').id, 'minecraft-java-world', 'hub plan component');
    assert.strictEqual(mcProfile('minecraftserver').id, 'minecraft-java-world');
    assert.strictEqual(mcProfile('Minecraft', 'itzg/minecraft-server:java17', 'MinecraftPurePwnage').id, 'minecraft-java-world');
    assert.strictEqual(mcProfile('minecraftbedrock', 'itzg/minecraft-bedrock-server:latest').id, 'minecraft-bedrock-world', 'Bedrock before Java');
    assert.strictEqual(mcProfile('minecraftbedrockserver', null, 'minecraftbedrockserver1790000000000').id, 'minecraft-bedrock-world');
    assert.strictEqual(mcProfile('web', 'itzg/minecraft-bedrock-server:latest', 'x').id, 'minecraft-bedrock-world', 'by image');

    // What the Java image installs, from names seen on the fleet (2026-10-14), and
    // what is the owner's.
    const javaRoot = mcProfile('minecraft').include[0];
    const installed = [
      'libraries', 'versions', '.fabric', 'cache', '.cache', 'logs', 'crash-reports', 'debug',
      '.fabric-manifest.json', '.forge-manifest.json', '.papermc-manifest.json', '.vanilla-manifest.json', '.neoforge-manifest.json', '.purpur-manifest.json',
      '.install-fabric.env', '.install-vanilla.env', '.run-forge.env', '.run-neoforge.env', '.paper.env', '.purpur.env',
      'run.sh', 'run.bat', 'user_jvm_args.txt', '.rcon-cli.env', '.rcon-cli.yaml', 'hs_err_pid297.log',
      'minecraft_server.1.21.10.jar', 'minecraft_server.1.21.4.jar.download', 'paper-1.21.10-133.jar', 'paper-1.21.8-132.jar.download',
      'purpur-1.21.8-2648.jar', 'fabric-server-mc.1.21.10-loader.0.17.3-launcher.1.1.0.jar',
      'forge-1.20.1-47.4.10-installer.jar', 'forge-1.20.1-47.4.10-installer.jar.log', 'forge-26.3-66.0.11-shim.jar', 'forge-1.21.1-52.1.0-shim.jar',
      '.papermc-manifest.sync-conflict-20260108-165032-EQDP3QP.json', '.rcon-cli.sync-conflict-20260907-095640-LR5NJ4S.env',
      '.rcon-cli.sync-conflict-20260130-123102-4TFEYDV.yaml', '.mixin.out',
    ];
    installed.forEach((name) => assert(javaRoot.excludeChildren.test(name), `${name} is the install`));
    const owners = [
      'world', 'world_nether', 'world_the_end', 'season', 'Forever WOrld', 'trashcan', 'mods', 'plugins', 'config', 'datapacks', 'backup', 'cloud-backup',
      'server.properties', 'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json', 'usercache.json', 'eula.txt', 'server-icon.png',
      'bukkit.yml', 'spigot.yml', 'purpur.yml', 'log4j2.xml', 'Parties-3.2.18.jar', 'server.jar', 'paper.jar', 'playit', 'options.txt',
      '.flux-empty-files-1791590881511.zip', 'server.sync-conflict-20260907-080318-LR5NJ4S.properties', '.paper', 'forge-installer-1.15.1-30.0.51.jar',
    ];
    owners.forEach((name) => assert(!javaRoot.excludeChildren.test(name), `${name} is kept`));
    const bedrockRoot = mcProfile('minecraftbedrock').include[0];
    ['bedrock_server-1.21.111.1', 'backup-pre-1.21.111.1', '.flux-backup'].forEach((name) => assert(bedrockRoot.excludeChildren.test(name), name));
    ['worlds', 'behavior_packs', 'resource_packs', 'server.properties', 'allowlist.json', 'permissions.json', 'bedrock_server_how_to.html']
      .forEach((name) => assert(!bedrockRoot.excludeChildren.test(name), name));

    const mFile = (name, size, minutesAgo = 60) => ({
      name, size, isFile: true, isDirectory: false, modifiedAt: new Date(Date.now() - minutesAgo * 60000).toISOString(),
    });
    const mDir = (name, size, children) => ({
      name, size, isFile: false, isDirectory: true, ...(children ? { children } : {}),
    });
    const levelDat = mFile('level.dat', 2700);
    assert.strictEqual(javaRoot.validate([mDir('Forever WOrld', 8e9, [levelDat, mDir('region', 1)]), mFile('server.properties', 1500)]), null, 'any level-name');
    assert.strictEqual(javaRoot.validate([mDir('mods', 1, [mFile('a.jar', 9)]), mFile('server.properties', 1500)]), 'no world', 'not generated yet');
    assert.strictEqual(javaRoot.validate([mDir('world', 1, [mFile('level.dat', 0)])]), 'no world', 'an empty level.dat');
    assert.deepStrictEqual(javaRoot.validate([mDir('world', 1, [levelDat, mFile('.syncthing.level.dat.tmp', 9, 1)])]), {
      reason: '.syncthing.level.dat.tmp is still being synced', unsettled: true,
    });
    assert.strictEqual(javaRoot.validate([mDir('world', 1, [levelDat, mFile('.syncthing.session.lock.tmp', 9, 600)])]), null, 'a sync given up on hours ago');
    assert.strictEqual(bedrockRoot.validate([mDir('worlds', 9e6, [mDir('Bedrock level', 9e6)]), mDir('behavior_packs', 1, [])]), null);
    assert.strictEqual(bedrockRoot.validate([mDir('worlds', 0, [])]), 'no world');

    // The plan over appdata itself: the owner's entries, one by one.
    const mcListing = await backupProfiles.collectProfileListings(mcProfile('minecraft'), async (folder) => {
      if (folder === '') {
        return [
          mDir('world', 900e6), mDir('libraries', 120e6), mDir('versions', 50e6), mDir('mods', 300e6), mDir('config', 1e6), mDir('logs', 2e6),
          mFile('server.properties', 1500), mFile('.forge-manifest.json', 900), mFile('run.sh', 300), mFile('.rcon-cli.env', 80),
          mFile('forge-1.20.1-47.4.10-shim.jar', 30000), mFile('ops.json', 200),
        ];
      }
      if (folder === 'world') return [levelDat, mDir('region', 900e6)];
      if (folder === 'mods') return [mFile('create-1.20.1.jar', 15e6)];
      if (folder === 'config') return [mFile('create-common.toml', 9000)];
      throw new Error(`${folder} is left out and never listed`);
    });
    assert.deepStrictEqual(backupProfiles.planProfiledArchive(mcProfile('minecraft'), mcListing), {
      fits: true,
      sources: ['appdata/.flux-backup', 'appdata/world', 'appdata/mods', 'appdata/config', 'appdata/server.properties', 'appdata/ops.json'],
      bytes: 1201001700,
    });
    assert(!Object.keys(mcListing['']).includes('leftOut'), 'what is left out is not compared by sameListings');
    assert(backupProfiles.sameListings(mcListing, { '': [...mcListing['']] }), 'nor does it count as a difference');

    // A world so large that the install is a rounding error: the full backup,
    // which pauses Syncthing (minecraftj1785625568533: 230 MB of 40 GB).
    const bigWorld = await backupProfiles.collectProfileListings(mcProfile('minecraft'), async (folder) => {
      if (folder === '') return [mDir('season', 35e9), mDir('libraries', 200e6), mDir('versions', 30e6), mFile('server.properties', 1500)];
      return [levelDat];
    });
    assert.deepStrictEqual(backupProfiles.planProfiledArchive(mcProfile('minecraft'), bigWorld), {
      fits: false, reason: 'it would leave out only 1% of the volume',
    });

    // --- backupService ----------------------------------------------------------
    backupHooks.setDatabaseForTests({
      async execute(sql, params) {
        if (sql.includes('FROM enterprise_app_discovery')) {
          return params[0] === APP ? [{ components: JSON.stringify([COMPONENT]), repotags: JSON.stringify([IMAGE]) }] : [];
        }
        throw new Error(`Unexpected SQL in test: ${sql}`);
      },
    });
    const profiles = await backupHooks.resolveBackupProfiles(APP, [COMPONENT]);
    assert.strictEqual(profiles[COMPONENT].id, 'dragonwilds-world');

    // Not in the discovery cache, and the chain's enterprise spec has an empty
    // compose: the names alone still resolve it.
    routes = [{
      match: (r) => r.url.startsWith('https://api.runonflux.io/apps/appspecifications/'),
      reply: () => success({ name: 'dragonwilds1790000000001', version: 8, compose: [] }),
    }];
    const fromNames = await backupHooks.resolveBackupProfiles('dragonwilds1790000000001', ['dragonwildsdragonwilds']);
    assert.strictEqual(fromNames.dragonwildsdragonwilds.id, 'dragonwilds-world');

    routes = [{
      match: (r) => r.url.startsWith('https://api.runonflux.io/apps/appspecifications/'),
      reply: () => success({ name: 'other', version: 8, compose: [{ name: 'web', repotag: 'nginx:latest' }] }),
    }];
    assert.strictEqual(await backupHooks.resolveBackupProfiles('other', ['web']), null);

    assert.deepStrictEqual(backupHooks.checkpointComponent({
      component: COMPONENT, hash: 'Qm1', filesize: 74125, backup_profile: 'dragonwilds-world',
    }), {
      component: COMPONENT,
      file_url: 'https://jetpack2_38080.app.runonflux.io/ipfs/Qm1',
      file_size: 74125,
      profile: 'dragonwilds-world',
    });
    assert.strictEqual('profile' in backupHooks.checkpointComponent({ component: COMPONENT, hash: 'Qm2', filesize: 1 }), false);

    // --- what a partial restore clears ------------------------------------------
    const vrisingProfile = allProfiles.find((candidate) => candidate.id === 'vrising-world');
    const [vrisingRule] = backupProfiles.restoreClearRules(vrisingProfile);
    assert.deepStrictEqual({ folder: vrisingRule.folder, flags: vrisingRule.flags }, { folder: 'Saves/v4/*', flags: 'i' });
    assert(new RegExp(vrisingRule.name, vrisingRule.flags).test('AutoSave_5400.save.gz'));
    assert(!new RegExp(vrisingRule.name, vrisingRule.flags).test('SessionId.json'));
    assert.deepStrictEqual(backupProfiles.restoreClearRules(profile), []);

    const realVerifySession = idService.verifyUserSession;
    const realVerifyOwner = fluxOS.verifyAppOwner;
    idService.verifyUserSession = async (headers) => (headers.zelidauth ? 'owner' : false);
    fluxOS.verifyAppOwner = async (owner, appname) => owner === 'owner' && appname !== 'notyours1790000000000';
    backupHooks.setDatabaseForTests({
      async execute(sql, params) {
        if (sql.includes('FROM enterprise_app_discovery')) {
          if (params[0] === 'vrising1790000000000') return [{ components: '["vrisingvrising"]', repotags: '["runonflux/vrising-server-flux:latest"]' }];
          if (params[0] === APP) return [{ components: JSON.stringify([COMPONENT]), repotags: JSON.stringify([IMAGE]) }];
          return [];
        }
        throw new Error(`Unexpected SQL in test: ${sql}`);
      },
    });
    const askRules = async (appname, headers = { zelidauth: 'auth' }) => {
      let body = null;
      const res = { headersSent: false, set() {}, json(data) { body = data; } };
      await backupService.getRestoreRules({ query: { appname }, body: {}, headers }, res);
      return body;
    };
    try {
      let rules = await askRules('vrising1790000000000');
      assert.strictEqual(rules.status, 'success');
      assert.strictEqual(rules.data.vrisingvrising.profile, 'vrising-world');
      assert.strictEqual(rules.data.vrisingvrising.clear[0].folder, 'Saves/v4/*');
      rules = await askRules(APP);
      assert.deepStrictEqual(rules.data, { [COMPONENT]: { profile: 'dragonwilds-world', clear: [] } });
      assert.strictEqual((await askRules(APP, {})).status, 'error', 'no session, no rules');
      assert.strictEqual((await askRules('notyours1790000000000')).status, 'error', 'only the owner');
      // An app whose components cannot be read is an error, never "nothing to clear".
      routes = [{
        match: (r) => r.url.startsWith('https://api.runonflux.io/apps/appspecifications/'),
        reply: () => ({ status: 200, headers: {}, data: { status: 'error', data: { message: 'down' } } }),
      }];
      assert.strictEqual((await askRules('vrising1790000000001')).status, 'error');

      // An enterprise app registered since the last discovery sync is not in the
      // cache and the chain's spec hides its compose: it is decrypted on demand
      // (dragonwilds1792414545286, "Could not read the components").
      const NEW_APP = 'dragonwilds1792414545286';
      routes = [{
        match: (r) => r.url.startsWith('https://api.runonflux.io/apps/appspecifications/'),
        reply: () => success({
          name: NEW_APP, version: 8, owner: 'owner', hash: 'h1', enterprise: 'payload', compose: [],
        }),
      }];
      const realDecrypt = enterpriseCrypto.decryptEnterpriseSpecWithSas;
      const decrypted = [];
      enterpriseCrypto.decryptEnterpriseSpecWithSas = async (spec) => {
        decrypted.push(spec.name);
        return { compose: [{ name: COMPONENT, repotag: IMAGE }], contacts: [] };
      };
      try {
        rules = await askRules(NEW_APP);
        assert.strictEqual(rules.status, 'success');
        assert.deepStrictEqual(rules.data, { [COMPONENT]: { profile: 'dragonwilds-world', clear: [] } });
        assert.deepStrictEqual(decrypted, [NEW_APP]);
        const decryptedProfiles = await backupHooks.resolveBackupProfiles(NEW_APP, [COMPONENT]);
        assert.strictEqual(decryptedProfiles[COMPONENT].id, 'dragonwilds-world');

        // SAS down: still an error, never "nothing to clear".
        enterpriseCrypto.decryptEnterpriseSpecWithSas = async () => { throw new Error('SAS down'); };
        rules = await askRules(NEW_APP);
        assert.strictEqual(rules.status, 'error');
        assert(/Could not read the components/.test(rules.data.message));
      } finally {
        enterpriseCrypto.decryptEnterpriseSpecWithSas = realDecrypt;
      }
    } finally {
      idService.verifyUserSession = realVerifySession;
      fluxOS.verifyAppOwner = realVerifyOwner;
    }
  } finally {
    global.setTimeout = realSetTimeout;
  }

  console.log('backup profile tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
