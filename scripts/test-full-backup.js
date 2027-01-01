const assert = require('assert');
const axios = require('axios');
const log = require('../src/lib/log');
const fluxOS = require('../src/services/fluxOsService');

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

async function adapter(config) {
  const url = decodeURIComponent(config.url);
  requests.push(url);
  if (url.endsWith('/apps/appendbackuptask')) {
    const asked = JSON.parse(config.data).backup.map((entry) => entry.component);
    return reply(config, await creation(asked, config));
  }
  let found = /\/apps\/getfolderinfo\/[^/]+\/([^/]+)\/(.+)$/.exec(url);
  if (found) {
    assert(url.startsWith(PRIMARY), 'emptiness is read on the primary');
    return reply(config, { status: 'success', data: volumes[found[1]]?.[found[2]] ?? [] });
  }
  found = /\/getvolumedataofcomponent\/[^/]+\/([^/]+)\//.exec(url);
  if (found) return reply(config, { status: 'success', data: { mount: `/mnt/${found[1]}` } });
  found = /\/getlocalbackuplist\/\/mnt\/([^/]+)\/backup\/local\//.exec(url);
  if (found) return reply(config, { status: 'success', data: archives(found[1]) });
  if (url.includes('/apps/removeobject/')) return reply(config, { status: 'success' });
  throw new Error(`unexpected request ${url}`);
}

const archive = (component, size = 100, create = 1000) => ({
  name: `backup_${component}.tar.gz`, size, create,
});
const refusal = (summary) => `Refusing to back up an incomplete copy - ${summary}. Back up from a fully synced instance, or repeat with force to archive what is on disk anyway.\n`;
const nothing = (component) => `${component}: nothing in the sync index yet - cannot confirm this copy holds the data`;
const asked = () => requests.filter((url) => url.endsWith('/apps/appendbackuptask')).length;

async function main() {
  const originals = { adapter: axios.defaults.adapter, timer: global.setTimeout, log: { ...log } };
  axios.defaults.adapter = adapter;
  global.setTimeout = (callback) => originals.timer(callback, 0);
  log.info = () => {};
  log.warn = () => {};
  log.error = () => {};
  const reachPrimary = async () => ({ node: PRIMARY, zelidAuth: 'primary' });
  const run = (components, primary = reachPrimary) => {
    requests = [];
    return fluxOS.createBackupTaskOnNode(NODE, 'auth', APP, components, null, primary);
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
  } finally {
    axios.defaults.adapter = originals.adapter;
    global.setTimeout = originals.timer;
    Object.assign(log, originals.log);
  }
  console.log('Full backup tests passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
