const assert = require('assert');
const {
  groupBackupTasksByAge,
  planBackupPruning,
  selectLongTermBatches,
  orderBatchesForQuotaPruning,
} = require('../src/services/utils/quotaRetention');

const tasks = [
  {
    taskId: 4, appname: 'app-b', timestamp: 200, filesize: 40,
  },
  {
    taskId: 2, appname: 'app-a', timestamp: 100, filesize: 20,
  },
  {
    taskId: 3, appname: 'app-b', timestamp: 200, filesize: 30,
  },
  {
    taskId: 1, appname: 'app-a', timestamp: 100, filesize: 10,
  },
  {
    taskId: 5, appname: 'app-a', timestamp: 300, filesize: 50,
  },
];

const batches = groupBackupTasksByAge(tasks);
assert.deepStrictEqual(
  batches.map((batch) => [batch.appname, Number(batch.timestamp), batch.totalBytes]),
  [['app-a', 100, 30], ['app-b', 200, 70], ['app-a', 300, 50]],
);

const plan = planBackupPruning(tasks, 80);
assert.strictEqual(plan.canReclaim, true);
assert.strictEqual(plan.selectedBytes, 100);
assert.deepStrictEqual(plan.batches.map((batch) => batch.timestamp), [100, 200]);
assert.strictEqual(plan.batches[0].tasks.length, 2);

const impossiblePlan = planBackupPruning(tasks, 151);
assert.strictEqual(impossiblePlan.canReclaim, false);
assert.strictEqual(impossiblePlan.batches.length, 0);
assert.strictEqual(impossiblePlan.reclaimableBytes, 150);

assert.deepStrictEqual(planBackupPruning(tasks, 0).batches, []);

const day = 24 * 60 * 60;
const start = 118 * 15 * day; // first second of a 15 day period
const options = { periodDays: 15, periods: 2 };
const run = (appname, dayNumber, type = 'automatic', scale = 1) => ({
  appname, timestamp: (start + dayNumber * day) * scale, backup_type: type, filesize: 1,
});
const dayOf = (batch) => (Number(batch.timestamp) - start) / day;
// Every run is on record as successful unless a test says otherwise.
const all = { has: () => true, get: () => 1 };

const history = [run('app-a', 0, 'manual'), run('app-a', 1), run('app-a', 2), run('app-a', 16), run('app-a', 17), run('app-a', 31)];
assert.deepStrictEqual(
  Array.from(selectLongTermBatches(groupBackupTasksByAge(history), options, all)).map(dayOf),
  [16, 31],
);
const inMilliseconds = [run('app-a', 1, 'automatic', 1000), run('app-a', 2, 'automatic', 1000), run('app-a', 16, 'automatic', 1000)];
assert.deepStrictEqual(
  Array.from(selectLongTermBatches(groupBackupTasksByAge(inMilliseconds), options, all))
    .map((batch) => batch.timestamp),
  [inMilliseconds[0].timestamp, inMilliseconds[2].timestamp],
);
assert.strictEqual(selectLongTermBatches(groupBackupTasksByAge(history), { periodDays: 15, periods: 0 }, all).size, 0);
assert.throws(() => selectLongTermBatches([], { periodDays: 0, periods: 2 }, all), /positive integer/);

assert.deepStrictEqual(
  orderBatchesForQuotaPruning([
    run('app-a', 1), run('app-a', 2), run('app-a', 16), run('app-a', 17), run('app-a', 18),
    run('app-b', 0),
  ], options, all).map((batch) => [batch.appname, dayOf(batch)]),
  [['app-a', 2], ['app-a', 17], ['app-a', 1], ['app-a', 16], ['app-b', 0], ['app-a', 18]],
);

// The newest run has no success record: the last confirmed one is kept with it.
const notDay30 = { has: (key) => !key.endsWith(`:${start + 30 * day}`), get: () => 1 };
assert.deepStrictEqual(
  orderBatchesForQuotaPruning([
    run('app-a', 0), run('app-a', 15), run('app-a', 28), run('app-a', 29), run('app-a', 30),
  ], options, notDay30).map(dayOf),
  [28, 0, 15, 29, 30],
);
// A run that has since lost a file takes no long-term place.
const twoFiles = { has: () => true, get: (key) => (key.endsWith(`:${start + day}`) ? 2 : 1) };
assert.deepStrictEqual(
  Array.from(selectLongTermBatches(groupBackupTasksByAge(history), options, twoFiles)).map(dayOf),
  [16, 31],
);
assert.deepStrictEqual(
  Array.from(selectLongTermBatches(
    groupBackupTasksByAge([run('app-a', 1), run('app-a', 2)]),
    options,
    twoFiles,
  )).map(dayOf),
  [2],
);
// Mixed units still keep the most recent periods.
const mixed = [run('app-a', 31, 'automatic', 1000), run('app-a', 1), run('app-a', 16)];
assert.deepStrictEqual(
  Array.from(selectLongTermBatches(groupBackupTasksByAge(mixed), options, all))
    .map((batch) => batch.timestamp).sort((a, b) => a - b),
  [mixed[2].timestamp, mixed[0].timestamp],
);

// A run with no success record takes no long-term place.
const onlyDay16 = new Map([[`automatic:app-a:${start + 16 * day}`, 1]]);
assert.deepStrictEqual(
  Array.from(selectLongTermBatches(groupBackupTasksByAge(history), options, onlyDay16)).map(dayOf),
  [16],
);

console.log('Quota retention tests passed');
