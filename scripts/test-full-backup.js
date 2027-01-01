const assert = require('assert');
const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { assertCompleteTarGz } = require('../src/services/utils/archiveCheck');
const log = require('../src/lib/log');
const fluxOS = require('../src/services/fluxOsService');
const Vault = require('../src/services/Vault');

const NODE = 'https://203-0-113-10-16127.node.api.runonflux.io';
const PRIMARY = 'https://203-0-113-11-16127.node.api.runonflux.io';
const APP = 'site';

const file = (name, size) => ({
  name, size, isFile: true, isDirectory: false,
});
const dir = (name) => ({
  name, size: 4096, isFile: false, isDirectory: true,
});

let requests = [];
let volumes = {};
let creation;
let archives;

function reply(config, data, status = 200) {
  return {
    data, status, statusText: 'OK', headers: {}, config, request: {},
  };
}

// A profile lists the volume of the node it archives on, which may be any.
let profileListings = false;

async function adapter(config) {
  const url = decodeURIComponent(config.url);
  requests.push(url);
  if (url.endsWith('/apps/appendbackuptask')) {
    const asked = JSON.parse(config.data).backup.map((entry) => entry.component);
    return reply(config, await creation(asked, config));
  }
  let found = /\/apps\/getfolderinfo\/[^/]+\/([^/]+)\/(.+)$/.exec(url);
  if (found) {
    assert(url.startsWith(PRIMARY) || profileListings, 'emptiness is read on the primary');
    return reply(config, { status: 'success', data: volumes[found[1]]?.[found[2]] ?? [] });
  }
  found = /\/getvolumedataofcomponent\/[^/]+\/([^/]+)\//.exec(url);
  if (found) return reply(config, { status: 'success', data: { mount: `/mnt/${found[1]}` } });
  found = /\/getlocalbackuplist\/\/mnt\/([^/]+)\/backup\/local\//.exec(url);
  if (found) {
    const listed = archives(found[1]);
    return reply(config, listed.length
      ? { status: 'success', data: listed }
      : { status: 'error', data: { message: 'No matching mount found' } });
  }
  if (url.includes('/apps/removeobject/')) return reply(config, { status: 'success' });
  throw new Error(`unexpected request ${url}`);
}

const archive = (component, size = 100, create = 1000) => ({
  // As FluxOS lists one: the size a number (`number` is true), the time a string.
  name: `backup_${component}.tar.gz`, size, create: String(create),
});
const refusal = (summary) => `Refusing to back up an incomplete copy - ${summary}. Back up from a fully synced instance, or repeat with force to archive what is on disk anyway.\n`;
// The answer of a node that started writing and lost the connection.
const cut = (config) => {
  const error = new axios.AxiosError('stream has been aborted', 'ERR_BAD_RESPONSE', config, {});
  error.response = { status: 200, config };
  throw error;
};

/** Only a whole tar.gz passes: gzip alone accepts what a killed tar leaves. */
async function completeness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-archive-'));
  try {
    const source = path.join(root, 'source');
    fs.mkdirSync(source);
    // A long name takes an extra entry; zeros inside a file are not the end.
    fs.writeFileSync(path.join(source, 'a'.repeat(150)), Buffer.alloc(300000, 7));
    fs.writeFileSync(path.join(source, 'zeros'), Buffer.alloc(200000));
    const target = path.join(root, 'out.tar.gz');
    execFileSync('tar', ['-czf', target, '-C', source, '.']);
    await assertCompleteTarGz(target);
    const whole = fs.readFileSync(target);
    const tar = zlib.gunzipSync(whole);
    const rejected = [
      whole.subarray(0, whole.length - 20),
      zlib.gzipSync(tar.subarray(0, 150000)),
      zlib.gzipSync(tar.subarray(0, 512)),
      zlib.gzipSync(Buffer.alloc(0)),
      Buffer.from('not an archive'),
    ];
    for (let i = 0; i < rejected.length; i += 1) {
      fs.writeFileSync(target, rejected[i]);
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(assertCompleteTarGz(target), /not complete/, `case ${i}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const nothing = (component) => `${component}: nothing in the sync index yet - cannot confirm this copy holds the data`;
const asked = () => requests.filter((url) => url.endsWith('/apps/appendbackuptask')).length;

async function main() {
  const originals = { adapter: axios.defaults.adapter, timer: global.setTimeout, log: { ...log } };
  axios.defaults.adapter = adapter;
  Vault.getKey = async (key) => (/^teamFluxID$|^teamPK$/.test(key) ? 'test' : null);
  global.setTimeout = (callback) => originals.timer(callback, 0);
  log.info = () => {};
  log.warn = () => {};
  log.error = () => {};
  const reachPrimary = async () => ({ node: PRIMARY, zelidAuth: 'primary' });
  let had = [];
  const hadData = async (component) => had.includes(component);
  const run = (components, primary = reachPrimary) => {
    requests = [];
    return fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, components, null, primary, { hadData });
  };
  const names = (result) => result.components.filter((entry) => entry.host).map((entry) => entry.component);
  try {
    archives = (component) => [archive(component)];
    creation = async (components) => (components.includes('ddns') ? refusal(nothing('ddns')) : 'Finalizing...\n');
    volumes = { ddns: { appdata: [dir('.stfolder'), dir('cache'), file('.stignore', 20)], 'appdata/cache': [file('empty', 0)] } };
    let result = await run(['web', 'ddns', 'db']);
    assert.deepStrictEqual(names(result), ['web', 'db'], result.error);
    assert.strictEqual(asked(), 2);
    assert(!requests.some((url) => url.includes('force')));

    // An earlier backup held data of it: emptied since, which has to be seen.
    had = ['ddns'];
    result = await run(['web', 'ddns']);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(asked(), 1);
    had = [];

    // Anything on the primary, however deep, is data: the refusal stands.
    volumes.ddns['appdata/cache'] = [file('records', 1)];
    result = await run(['web', 'ddns']);
    assert.strictEqual(result.status, 'failed');
    assert.match(result.error, /nothing in the sync index/);
    assert.strictEqual(asked(), 1);

    // No primary to ask, the only component, or a copy that is merely behind.
    volumes.ddns = { appdata: [] };
    result = await run(['web', 'ddns'], async () => { throw new Error('no primary'); });
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(asked(), 1);
    result = await run(['ddns']);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(asked(), 1);
    creation = async () => refusal(`${nothing('ddns')}; web: 98.02% synced (1/2 bytes)`);
    result = await run(['web', 'ddns']);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(asked(), 1);

    // A cut answer: the archive is waited for, and marked to be proven whole.
    let listings = 0;
    creation = async (components, config) => { listings = 0; return cut(config); };
    const growing = [null, 10, 20, 30, 30, 30];
    archives = (component) => {
      const size = growing[Math.min(listings, growing.length - 1)];
      listings += 1;
      return size ? [archive(component, size, 2000)] : [];
    };
    result = await run(['web']);
    assert.deepStrictEqual(names(result), ['web'], result.error);
    assert.strictEqual(result.components[0].verify, true);
    assert.strictEqual(result.components[0].backups.size, 30);
    assert.strictEqual(asked(), 1);

    // An older run's archive, there before the request, is never taken for it.
    archives = (component) => [archive(component)];
    result = await run(['web']);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.failureStage, 'backup_interrupted');
    assert.strictEqual(asked(), 1);

    // Every component has to have its new one.
    creation = async (components, config) => cut(config);
    let asking = false;
    archives = (component) => (component === 'web' && asking ? [archive(component, 5, 3000)] : []);
    creation = async (components, config) => { asking = true; return cut(config); };
    result = await run(['web', 'db']);
    assert.strictEqual(result.failureStage, 'backup_interrupted');

    // Nothing listed before the request, as after any uploaded backup; the
    // second archive takes far longer than the five minutes a stall gets.
    let polls = 0;
    creation = async (components, config) => { polls = 0; return cut(config); };
    archives = (component) => {
      if (!asked()) return [];
      if (component === 'web') return [archive(component, 50, 4000)];
      polls += 1;
      return [archive(component, Math.min(polls, 40), 4000)];
    };
    result = await run(['web', 'db']);
    assert.deepStrictEqual(names(result), ['web', 'db'], result.error);
    assert.strictEqual(result.components[1].backups.size, 40);

    // After a cut, a profile that cannot be used must not fall back to it.
    creation = async () => 'Finalizing...\n';
    requests = [];
    profileListings = true;
    const profiledOnly = await fluxOS.createBackupTaskOnNode(
      NODE,
      'auth',
      APP,
      ['web'],
      { web: { id: 'missing', include: ['appdata/save'], exclude: [] } },
      null,
      { profiledOnly: true },
    );
    assert.strictEqual(profiledOnly.status, 'failed');
    assert.match(profiledOnly.error, /already cut once/);
    assert.strictEqual(asked(), 0);
    assert(!requests.some((url) => url.includes('backup_web.tar.gz')), "the cut backup's archive is left alone");
    profileListings = false;

    // A listing that fails every other time neither loses the archive nor, once
    // before the request, the chance to pick it up.
    let calls = 0;
    creation = async (components, config) => cut(config);
    archives = (component) => {
      calls += 1;
      if (calls % 2) throw new Error('listing failed');
      return asked() ? [archive(component, 60, 5000)] : [];
    };
    result = await run(['web']);
    assert.deepStrictEqual(names(result), ['web'], result.error);

    // An archive past what FluxDrive takes is not waited on to its end.
    creation = async (components, config) => cut(config);
    archives = (component) => (asked() ? [archive(component, 6 * (1024 ** 3), 6000)] : []);
    result = await run(['web']);
    assert.match(result.error, /over FluxDrive's 5120 MB limit/);
    assert.strictEqual(result.failureStage, 'backup_interrupted');
    assert.strictEqual(requests.filter((url) => url.includes('getlocalbackuplist')).length, 2);

    // The stage survives the credentials wrapper the dispatcher calls.
    creation = async (components, config) => cut(config);
    archives = () => [];
    const wrapped = await fluxOS.createBackupTaskWithTeamCredentials(
      NODE,
      APP,
      ['web'],
      async () => ({ zelidAuth: 'auth', diagnostics: [] }),
    );
    assert.strictEqual(wrapped.failureStage, 'backup_interrupted', wrapped.error);

    // An answer that never came is no sign the node took the request.
    creation = async () => { throw new axios.AxiosError('connect ECONNREFUSED', 'ECONNREFUSED'); };
    result = await run(['web']);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.failureStage, undefined);

    // A confirmed backup is not re-read.
    creation = async () => 'Finalizing...\n';
    archives = (component) => [archive(component)];
    result = await run(['web']);
    assert.strictEqual(result.components[0].verify, undefined);

    await completeness();
  } finally {
    axios.defaults.adapter = originals.adapter;
    global.setTimeout = originals.timer;
    Object.assign(log, originals.log);
  }
  console.log('Full backup tests passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
