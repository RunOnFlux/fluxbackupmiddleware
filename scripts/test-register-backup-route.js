const assert = require('assert');
const backupService = require('../src/services/backupService');
const registerRoutes = require('../src/routes');

async function main() {
  const routes = {};
  const app = new Proxy({}, {
    get: (target, method) => (path, ...handlers) => {
      if (typeof path === 'string') routes[`${method.toUpperCase()} ${path}`] = handlers;
    },
  });
  registerRoutes(app);

  const handlers = routes['POST /registerbackupfile'];
  assert.ok(handlers, 'POST /registerbackupfile is registered');
  const route = handlers[handlers.length - 1];

  const calls = [];
  const original = backupService.registerBackupTask;
  backupService.registerBackupTask = async (...args) => { calls.push(args); };
  try {
    const req = { body: { appname: 'app', component: 'comp' }, headers: {}, query: {} };
    const res = {};
    await route(req, res, () => { throw new Error('next must not be called'); });

    assert.strictEqual(calls.length, 1, 'the route calls registerBackupTask once');
    assert.strictEqual(calls[0][0], req);
    assert.strictEqual(calls[0][1], res);
    assert.strictEqual(calls[0][2], undefined, 'a browser request is never passed a task object');
  } finally {
    backupService.registerBackupTask = original;
  }

  console.log('register backup route tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
