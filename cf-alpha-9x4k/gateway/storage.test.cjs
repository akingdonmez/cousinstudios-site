'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createHash } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { open, inspectOffline, rehearse } = require('./storage.cjs');
const { spawnSync } = require('node:child_process');

const url = 'postgres://test:never-log-this@invalid.invalid/test';
const hash = 'a'.repeat(64);
const id = 'b'.repeat(32);
const scope = 'dedicated-17777/' + hash + '/';
const player = scope + 'player-' + id + '.json';
const account = scope + 'accounts/' + id + '.json';
const realm = scope + 'realm-' + hash.slice(0, 16) + '.json';
const clan = scope + 'clan-' + 'c'.repeat(32);

async function location(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-storage-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, '.config', 'unity3d', 'DefaultCompany', 'Chibi Frontier Survival', 'FrontierServers');
  return {
    home, root,
    async write(name, value) {
      const target = path.join(root, name);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, value);
    },
    read: name => fs.readFile(path.join(root, name), 'utf8'),
  };
}

// An in-memory pg session with an exclusive lock and a staged transaction.
// None of the tests need pg, a TCP connection, real accounts or a Unity build.
function session(db) {
  const client = new EventEmitter();
  let staged;
  client.connect = async () => {};
  client.end = async () => {
    if (db.owner === client) db.owner = null;
    client.emit('end');
  };
  client.query = async (sql, args) => {
    if (sql.includes('pg_try_advisory_lock')) {
      db.owner ??= client;
      if (db.owner !== client) client.emit('waiting');
      return { rows: [{ owned: db.owner === client }] };
    }
    if (sql.includes('pg_locks')) return { rows: [{ owned: db.owner === client }] };
    assert.equal(db.owner, client);
    if (sql.startsWith('CREATE')) return {};
    if (sql.startsWith('SELECT digest')) return { rows: db.row ? [db.row] : [] };
    if (sql === 'BEGIN') { staged = null; return {}; }
    if (sql.startsWith('INSERT') || sql.startsWith('UPDATE')) {
      assert.equal(staged, null);
      if (args[2] !== db.row?.digest) return { rowCount: 0 };
      staged = { digest: args[0], payload: args[1] };
      if (db.beforeWrite) await db.beforeWrite();
      return { rowCount: 1 };
    }
    if (sql === 'COMMIT') {
      assert.ok(staged);
      db.row = staged;
      db.commits = (db.commits ?? 0) + 1;
      staged = undefined;
      return {};
    }
    if (sql === 'ROLLBACK') { staged = undefined; db.rolledBack = true; return {}; }
    assert.fail('Unexpected SQL');
  };
  const runtime = {
    client,
    setInterval(callback, ms) {
      assert.equal(ms, 10000);
      runtime.tick = callback;
      return {};
    },
  };
  return runtime;
}

function snapshot(entries) {
  const raw = Buffer.from(JSON.stringify(entries));
  return { payload: gzipSync(raw), digest: createHash('sha256').update(raw).digest('hex') };
}

test('isolated rehearsal restores all bytes without accepting damaged archives', async () => {
  const row = snapshot([account, player, player + '.bak', realm, realm + '.bak', clan,
    scope + 'epoch-recovery/0-to-1/player-' + id + '.json'].sort().map(name =>
      [name, Buffer.from(name).toString('base64')]));
  assert.deepEqual(await rehearse(row), gunzipSync(row.payload));
  await assert.rejects(rehearse({ ...row, digest: '0'.repeat(64) }));
});

test('duo copy changes only a legacy epoch and leaves parcel resolution to Unity', () => {
  const { validate } = require('./recovery.cjs');
  const other = 'c'.repeat(32), owners = new Set([id, other]);
  const character = { version: 1, commanderLevel: 5, currentQuestIndex: 4, playerParcelIndex: 7 };
  const legacy = { account: id, savedAt: 23, character };
  const current = { ...legacy, account: other, character: { ...character, resetEpoch: 1 } };
  const state = { version: 1, resetEpoch: 1, snapshot: { startUtc: 345, era: 1, milestone: 11 } };
  const enc = obj => Buffer.from(JSON.stringify(obj)).toString('base64');
  const input = (record = legacy, prior = legacy, world = state) => Buffer.from(JSON.stringify([
    [player, enc(record)], [player + '.bak', enc(prior)], [player.replace(id, other), enc(current)], [realm, enc(world)]
  ]));
  const start = input();
  const copy = validate(start, owners, true);
  assert.deepEqual(copy.failures, []);
  assert.equal(copy.collision, true);
  assert.deepEqual(start, input());
  assert.deepEqual(validate(copy.data, owners, false).failures, []);
  const rows = new Map(JSON.parse(copy.data));
  const carried = JSON.parse(Buffer.from(rows.get(player), 'base64'));
  assert.equal(carried.character.resetEpoch, 1);
  delete carried.character.resetEpoch;
  assert.deepEqual(carried, legacy);
  for (const [name, data] of JSON.parse(start)) if (name !== player) assert.equal(rows.get(name), data);
  for (const invalid of [input(legacy, { ...legacy, savedAt: 24 }), input(legacy, current),
    input({ ...legacy, milestoneFloor: 70 }), input(legacy, legacy, { ...state, pending: [{ account: id }] }),
    input({ ...legacy, character: { ...character, clanTag: 'TEST' } })])
    assert.ok(validate(invalid, owners, true).failures.length);
  assert.ok(validate(start, owners, false).failures.length);
});

test('handover runs under the exclusive lease and failure never launches a writer', async t => {
  const db = {}, dest = await location(t), runtime = session(db);
  let checked = false;
  runtime.handover = async client => {
    checked = db.owner === client && client === runtime.client;
    throw new Error('restore refused');
  };
  await assert.rejects(open(dest.home, url, runtime), /Profile storage unavailable/);
  assert.ok(checked);
  assert.equal(db.owner, null);
  assert.equal(runtime.tick, undefined);
  assert.equal(db.row, undefined);
  await assert.rejects(fs.stat(dest.root), { code: 'ENOENT' });
});

test('only Unity dedicated data round-trips, unchanged ticks do not write', async t => {
  const db = {}, src = await location(t), dest = await location(t), first = session(db);
  const store = await open(src.home, url, first);
  await first.tick();
  assert.equal(db.row, undefined);
  const expected = new Map([
    [player, '{"name":"Çağrı"}'], [player + '.bak', '{"gold":1}'],
    [account, '{"id":1}'], [realm, '{"version":1}'], [realm + '.bak', '{"version":1}'], [clan, id],
  ]);
  for (const [file, value] of expected) await src.write(file, value);
  for (const file of [player + '.tmp', account + '.tmp', player + '.damaged', scope + 'debug.log',
    scope + 'accounts/test.json', 'ChibiTests/' + player, 'host-17777/' + hash + '/player-' + id + '.json',
    player.replace('17777', '65536')]) await src.write(file, 'ignored');
  await first.tick();
  assert.equal(db.commits, 1);
  assert.equal(JSON.parse(gunzipSync(db.row.payload)).length, expected.size);
  await first.tick();
  await store.stop();
  assert.equal(db.commits, 1);
  assert.equal(store.healthy(), false);
  assert.equal(db.owner, null);

  await dest.write(player, '{"gold":999}');
  const leftover = scope + 'player-' + 'd'.repeat(32) + '.json';
  await dest.write(leftover, '{}');
  const reading = await open(dest.home, url, session(db));
  for (const [file, value] of expected) assert.equal(await dest.read(file), value);
  await assert.rejects(dest.read(leftover), { code: 'ENOENT' });
  await reading.stop();
  assert.equal(db.commits, 1);
});

test('handover waits for former writer and restores its last flush', { timeout: 5000 }, async t => {
  const db = {}, a = await location(t), b = await location(t);
  const first = await open(a.home, url, session(db));
  await a.write(player, '{"gold":11}');
  const second = session(db);
  const blocked = once(second.client, 'waiting');
  const pending = open(b.home, url, second);
  await blocked;
  assert.equal(second.tick, undefined);
  await first.stop();
  const next = await pending;
  assert.equal(await b.read(player), '{"gold":11}');
  assert.equal(next.healthy(), true);
  await next.stop();
  assert.equal(db.commits, 1);
});

test('serializes final flush behind an in-flight snapshot', async t => {
  const db = {}, loc = await location(t), driver = session(db);
  const store = await open(loc.home, url, driver);
  await loc.write(player, '{"gold":1}');
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  db.beforeWrite = () => { started.resolve(); return proceed.promise; };
  const tick = driver.tick();
  await started.promise;
  await loc.write(player, '{"gold":2}');
  const final = store.stop();
  assert.equal(store.stop(), final);
  proceed.resolve();
  await Promise.all([tick, final]);
  assert.equal(db.commits, 2);
  const files = JSON.parse(gunzipSync(db.row.payload));
  assert.equal(Buffer.from(files[0][1], 'base64').toString(), '{"gold":2}');
});

for (const reason of ['disconnect', 'lost ownership', 'write failed', 'generation changed', 'file missing']) {
  test('fails closed after ' + reason, async t => {
    const db = {}, loc = await location(t), driver = session(db);
    const store = await open(loc.home, url, driver);
    await loc.write(player, '{"gold":1}');
    await driver.tick();
    await loc.write(player, '{"gold":2}');
    if (reason === 'disconnect') driver.client.emit('error', new Error(url));
    if (reason === 'lost ownership') db.owner = null;
    if (reason === 'write failed') db.beforeWrite = async () => { throw new Error(url); };
    if (reason === 'generation changed') db.row.digest = 'another-generation';
    if (reason === 'file missing') await fs.unlink(path.join(loc.root, player));
    await driver.tick();
    assert.equal(store.healthy(), false);
    await assert.rejects(store.stop(), { message: 'Profile snapshot could not be saved' });
    if (['write failed', 'generation changed'].includes(reason)) assert.equal(db.rolledBack, true);
    assert.equal(db.commits, 1);
    assert.equal(db.owner, null);
  });
}

test('rejects corrupt rows, unsafe names and oversize data before any restore', async t => {
  const loc = await location(t);
  const data = Buffer.from('{}').toString('base64');
  for (const row of [
    { ...snapshot([[player, data]]), digest: 'corrupt' },
    snapshot([['../escape', data]]), snapshot([[scope + '..\\escape', data]]),
    snapshot([[account, data], [player + '.tmp', data]]),
    snapshot([[player, data], [player, data]]),
    snapshot([[player, Buffer.alloc((2 << 20) + 1).toString('base64')]]),
  ]) {
    const db = { row };
    await assert.rejects(open(loc.home, url, session(db)), { message: 'Profile storage unavailable' });
    await assert.rejects(loc.read(account), { code: 'ENOENT' });
    assert.equal(db.owner, null);
  }
});

test('never traverses a linked realm for capture or restore', async t => {
  const src = await location(t), other = await location(t), db = {};
  // scope ends in "/" for file names. POSIX symlink destinations must not.
  const linked = path.dirname(path.join(src.root, player));
  await fs.mkdir(path.dirname(linked), { recursive: true });
  await other.write(player, '{}');
  await fs.symlink(path.dirname(path.join(other.root, player)), linked, process.platform === 'win32' ? 'junction' : 'dir');
  const first = await open(src.home, url, session(db));
  await first.stop();
  assert.equal(db.row, undefined);
  db.row = snapshot([[player, Buffer.from('{"gold":2}').toString('base64')]]);
  await assert.rejects(open(src.home, url, session(db)), { message: 'Profile storage unavailable' });
  assert.equal(await other.read(player), '{}');
  assert.equal(db.owner, null);
});

const archive = scope + 'epoch-recovery/0-to-1/';
const recovery = name => archive + name.slice(scope.length);
const encoded = value => Buffer.from(value).toString('base64');

function checkOfflineCommand(expected, ...args) {
  const run = spawnSync(process.execPath, [require.resolve('./storage.cjs'), ...args],
    {encoding: 'utf8', env: {}, windowsHide: true, timeout: 15000});
  assert.equal(run.status, expected[0]);
  assert.ok(run.stderr === '' && run.stdout.trim() === expected.join(' '));
}

test('offline capacity requires an explicit local root and prints aggregate numbers only', async t => {
  const disk = await location(t);
  const inspect = (...numbers) => checkOfflineCommand(numbers, '--check-offline', disk.root);
  checkOfflineCommand([2]);
  checkOfflineCommand([2], '--check-offline', '.');
  checkOfflineCommand([2], '--check-offline', disk.root, 'extra');
  checkOfflineCommand([2], '--check-offline', path.parse(disk.root).root);
  inspect(2);
  await assert.rejects(fs.lstat(disk.root), {code:'ENOENT'});
  await fs.mkdir(disk.root, {recursive:true});
  inspect(1, 0, 0, 16 << 20);
  assert.deepEqual(await fs.readdir(disk.root), []);
  await disk.write('ignored.txt', 'unrelated');
  inspect(2);
  checkOfflineCommand([2], '--check-offline', path.join(disk.root, 'ignored.txt'));
  await disk.write(player, 'synthetic');
  await disk.write(recovery(realm), 'abc');
  await disk.write(player + '.bak', '01');
  const before = await fs.readdir(disk.root, {recursive:true});
  inspect(0, 3, 14, 16 << 20);
  assert.deepEqual(await fs.readdir(disk.root, {recursive:true}), before);
  assert.equal(await disk.read(player), 'synthetic');
  assert.equal(await disk.read(recovery(realm)), 'abc');
  assert.equal(await disk.read(player + '.bak'), '01');
  await disk.write(player, Buffer.alloc((2 << 20) + 1));
  inspect(3);
});

test('offline capacity rejects an ancestor link without scanning its target', async t => {
  const disk = await location(t), other = await location(t);
  await other.write(player, 'outside');
  const linked = path.join(disk.home, 'linked');
  await fs.symlink(other.home, linked, process.platform === 'win32' ? 'junction' : 'dir');
  checkOfflineCommand([2], '--check-offline', path.join(linked, path.relative(other.home, other.root)));
  assert.equal(await other.read(player), 'outside');
});

test('offline capacity reports unstable captures separately from limits and invalid paths', async t => {
  const disk = await location(t);
  await disk.write(player, 'initial');
  const original = fs.open;
  let changes = 0;
  const hook = t.mock.method(fs, 'open', async (name, ...args) => {
    if (name === path.join(disk.root, player)) await disk.write(player, String(++changes));
    return original(name, ...args);
  });
  assert.deepEqual(await inspectOffline(disk.root), [4]);
  hook.mock.restore();
  assert.equal(changes, 3);
  assert.deepEqual(await inspectOffline(disk.root), [0, 1, 1, 16 << 20]);
});

test('offline capacity keeps an oversized target intact and permits a clean restore or exactly 16 MiB', async t => {
  const disk = await location(t), clean = await location(t);
  const saved = [[clan, 'owner'], [recovery(realm), 'archive'], [player, 'saved']];
  const db = {row: snapshot(saved.map(([name, value]) => [name, encoded(value)]))};
  const original = {digest: db.row.digest, payload: Buffer.from(db.row.payload)};
  const files = Array.from({length: 8}, (_, i) => scope + 'player-' + String(i).repeat(32) + '.json');
  for (const [i, name] of files.entries()) await disk.write(name, Buffer.alloc(2 << 20, i + 1));
  await disk.write(clan, 'x');
  async function unchanged() {
    assert.deepEqual(db.row, original);
    assert.equal(db.commits, undefined);
    assert.equal(await disk.read(clan), 'x');
    const dir = path.dirname(path.join(disk.root, clan));
    assert.deepEqual((await fs.readdir(dir)).sort(), [...files, clan].map(n => path.basename(n)).sort());
    for (const [i, name] of files.entries())
      assert.ok((await fs.readFile(path.join(disk.root, name))).equals(Buffer.alloc(2 << 20, i + 1)));
  }
  async function restoreTo(target) {
    const store = await open(target.home, url, session(db));
    for (const [name, value] of saved) assert.equal(await target.read(name), value);
    await store.stop();
    assert.deepEqual(db.row, original);
    assert.equal(db.commits, undefined);
  }
  checkOfflineCommand([3], '--check-offline', disk.root);
  await assert.rejects(open(disk.home, url, session(db)), /Profile storage unavailable/);
  assert.equal(db.owner, null);
  await unchanged();
  await restoreTo(clean);
  await unchanged();
  // Drop only the synthetic one-byte fixture to exercise the inclusive boundary.
  await fs.unlink(path.join(disk.root, clan));
  checkOfflineCommand([0, 8, 16 << 20, 16 << 20], '--check-offline', disk.root);
  await restoreTo(disk);
});

for (const fault of ['second write', 'second rename', 'quarantine']) {
  test('cold restore retries after ' + fault + ' failure without adopting leftovers', async t => {
    const disk = await location(t), extra = scope + 'clan-' + 'd'.repeat(32);
    const saved = [[account, 'new-account'], [clan, 'new-owner'], [recovery(realm), 'archive'],
      [player, 'new-player'], [realm, 'new-realm']];
    const row = snapshot(saved.map(([name, value]) => [name, encoded(value)]));
    for (const [name] of saved) await disk.write(name, name === recovery(realm) ? 'archive' : 'old');
    await disk.write(extra, 'uncommitted');
    const db = {row}, interrupted = session(db);
    const method = fault === 'second write' ? 'writeFile' : 'rename';
    const original = fs[method];
    let changes = 0, hit = false;
    const hook = t.mock.method(fs, method, async (file, target, ...args) => {
      const quarantine = method === 'rename' && target.endsWith('.stale');
      if (fault === 'quarantine' ? quarantine : !quarantine && ++changes === 2) {
        hit = true;
        throw Object.assign(new Error('simulated interruption'), {code: 'ENOSPC'});
      }
      return original(file, target, ...args);
    });
    await assert.rejects(open(disk.home, url, interrupted), /Profile storage unavailable/);
    hook.mock.restore();
    assert.ok(hit);
    assert.equal(interrupted.tick, undefined);
    assert.equal(db.owner, null);
    assert.equal(db.row, row);
    assert.equal(await disk.read(recovery(realm)), 'archive');
    const live = await Promise.all([account, clan, player, realm].map(disk.read));
    assert.equal(live.filter(value => value === 'old').length, fault === 'quarantine' ? 4 : 3);
    const missing = {};
    await assert.rejects(open(disk.home, url, session(missing)), /Profile storage unavailable/);
    assert.equal(missing.owner, null);
    assert.equal(missing.row, undefined);
    const retry = session(db);
    const store = await open(disk.home, url, retry);
    assert.equal(db.owner, retry.client);
    for (const [name, value] of saved) assert.equal(await disk.read(name), value);
    await assert.rejects(disk.read(extra), {code: 'ENOENT'});
    await retry.tick();
    await store.stop();
    assert.equal(db.commits, undefined);
    assert.equal(db.row, row);
  });
}

test('cold restore cannot treat quarantine alone as an empty first boot', async t => {
  const disk = await location(t);
  await disk.write(clan, 'prior');
  const db = {row: snapshot([[player, encoded('saved')]])};
  const hook = t.mock.method(fs, 'writeFile', async () => { throw new Error('disk full'); });
  await assert.rejects(open(disk.home, url, session(db)), /Profile storage unavailable/);
  hook.mock.restore();
  const dir = path.dirname(path.join(disk.root, clan));
  const left = await fs.readdir(dir);
  assert.equal(left.length, 1);
  assert.ok(left[0].endsWith('.stale'));
  await assert.rejects(open(disk.home, url, session({})), /Profile storage unavailable/);
  const store = await open(disk.home, url, session(db));
  assert.equal(await disk.read(player), 'saved');
  assert.equal(await fs.readFile(path.join(dir, left[0]), 'utf8'), 'prior');
  await store.stop();
  assert.equal(db.commits, undefined);
});

test('cold restore transfers the byte limit in reverse write order and survives failed quarantine', async t => {
  const src = await location(t), dest = await location(t), db = {};
  const first = await open(src.home, url, session(db));
  const names = [account, clan, recovery(player), recovery(realm), player, player + '.bak', realm, realm + '.bak'];
  const block = 2 << 20;
  for (const name of [...names].reverse()) await src.write(name, Buffer.alloc(block, names.indexOf(name) + 1));
  await first.stop();
  assert.equal(db.commits, 1);
  const row = db.row;
  const target = {row: {digest: row.digest, payload: Buffer.from(row.payload)}};
  async function compare() {
    for (const [i, name] of names.entries())
      assert.ok((await fs.readFile(path.join(dest.root, name))).equals(Buffer.alloc(block, i + 1)));
    assert.equal(target.commits, undefined);
    assert.equal(target.row.digest, row.digest);
  }
  const second = await open(dest.home, url, session(target));
  await second.stop();
  await compare();
  const extra = scope + 'clan-' + 'e'.repeat(32);
  await dest.write(account, 'a');
  await dest.write(extra, 'uncommitted');
  const rename = fs.rename;
  let hit = false;
  const hook = t.mock.method(fs, 'rename', async (from, to) => {
    if (to.endsWith('.stale')) { hit = true; throw new Error('interrupted quarantine'); }
    await rename(from, to);
  });
  await assert.rejects(open(dest.home, url, session(target)), /Profile storage unavailable/);
  hook.mock.restore();
  assert.ok(hit);
  const restarted = session(target);
  const store = await open(dest.home, url, restarted);
  await restarted.tick();
  await store.stop();
  await compare();
});

test('cold restore requires a final ownership check before admitting the writer', async t => {
  const disk = await location(t);
  const row = snapshot([[player, encoded('restored')]]);
  const db = {row}, first = session(db), next = session(db);
  const rename = fs.rename;
  const hook = t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === path.join(disk.root, player)) db.owner = next.client;
  });
  await assert.rejects(open(disk.home, url, first), /Profile storage unavailable/);
  hook.mock.restore();
  assert.equal(first.tick, undefined);
  assert.equal(db.owner, next.client);
  const store = await open(disk.home, url, next);
  assert.equal(await disk.read(player), 'restored');
  await store.stop();
  assert.equal(db.row, row);
  assert.equal(db.commits, undefined);
});

for (const phase of ['reading the row', 'staging a file']) {
  test('cold restore loses ownership while ' + phase + ' and cannot overwrite the next writer', async t => {
    const disk = await location(t);
    const db = {row: snapshot([[player, encoded('first')]])};
    const a = session(db), b = session(db);
    const read = Promise.withResolvers(), resume = Promise.withResolvers();
    const staging = phase === 'staging a file';
    const object = staging ? fs : a.client, method = staging ? 'writeFile' : 'query';
    const original = object[method];
    const hook = t.mock.method(object, method, async (...args) => {
      const result = await original(...args);
      if (staging || args[0].startsWith('SELECT digest')) { read.resolve(); await resume.promise; }
      return result;
    });
    const old = open(disk.home, url, a);
    await read.promise;
    hook.mock.restore();
    if (staging) a.client.emit('error', new Error('disconnected'));
    else db.owner = null;
    await Promise.resolve();
    const next = await open(disk.home, url, b);
    await disk.write(player, 'second');
    await b.tick();
    const committed = db.row;
    resume.resolve();
    await assert.rejects(old, /Profile storage unavailable/);
    assert.equal(a.tick, undefined);
    assert.equal(db.owner, b.client);
    assert.equal(await disk.read(player), 'second');
    await next.stop();
    assert.equal(db.row, committed);
    assert.equal(db.commits, 1);
  });
}

test('reads a legacy snapshot and restores unchanged live files plus exact previous realm, profile and claim', async t => {
  const old = new Map([[account, 'account'], [clan, id], [player, '{"gold":70}'], [realm, '{"resetEpoch":0}']]);
  const db = { row: snapshot([...old].map(([name, value]) => [name, encoded(value)])) };
  const src = await location(t), dest = await location(t), driver = session(db);
  const first = await open(src.home, url, driver);
  for (const [file, value] of old) assert.equal(await src.read(file), value);
  await driver.tick();
  assert.equal(db.commits, undefined);
  const files = new Map(old);
  for (const f of [realm, player, clan]) files.set(recovery(f), old.get(f));
  files.set(realm, '{"resetEpoch":1}');
  files.set(player, '{"gold":3}');
  files.set(realm + '.bak', '{"resetEpoch":1}');
  files.set(player + '.bak', '{"gold":1}');
  files.set(scope + 'clan-' + 'd'.repeat(32), 'new-owner');
  for (const [file, value] of files) await src.write(file, value);
  for (const name of ['accounts/' + id + '.json', id + '.json', 'player-' + id + '.json.bak',
    'player-' + id + '.json.tmp', 'clan-' + id + '.reset.tmp', 'realm-' + 'e'.repeat(16) + '.json',
    'nested/' + path.basename(player), 'random.txt']) await src.write(archive + name, 'ignore');
  for (const pair of ['00-to-1', '0-to-01', '2-to-2', '3-to-1', '0-to-2147483648', '1-to-2-extra'])
    await src.write(scope + 'epoch-recovery/' + pair + '/' + path.basename(player), 'ignore');
  await first.stop();
  const saved = JSON.parse(gunzipSync(db.row.payload));
  assert.deepEqual(saved.map(([key]) => key), [...files.keys()].sort());
  const second = await open(dest.home, url, session(db));
  for (const [file, value] of files) assert.equal(await dest.read(file), value);
  assert.equal(await dest.read(recovery(player)), '{"gold":70}');
  assert.equal(await dest.read(player), '{"gold":3}');
  await second.stop();
  assert.equal(db.commits, 1);
});

test('rejects recovery directories as files, cross-realm names, traversal and unbounded epochs before restore', async t => {
  const loc = await location(t);
  const leaf = path.basename(player);
  const invalid = ['epoch-recovery', 'epoch-recovery/0-to-1', 'epoch-recovery/0-to-1/accounts/' + id + '.json',
    'epoch-recovery/0-to-1/../' + leaf, 'epoch-recovery/1-to-2/..\\' + leaf, 'epoch-recovery/0-to-1/' + leaf + '/x',
    'epoch-recovery/0-to-1/' + leaf + '.tmp', 'epoch-recovery/0-to-1/' + path.basename(realm) + '.bak',
    'epoch-recovery/0-to-1/realm-' + 'd'.repeat(16) + '.json', 'epoch-recovery/0-to-1/clan-' + id + '.bak',
    ...['-1-to-0', '01-to-2', '1-to-01', '0-to-0', '2-to-1', '1-to-2147483648', '2147483646-to-2147483647']
      .map(pair => 'epoch-recovery/' + pair + '/' + leaf)];
  for (const name of invalid) {
    const db = { row: snapshot([[account, encoded('must stay untouched')], [scope + name, encoded('invalid')]]) };
    await assert.rejects(open(loc.home, url, session(db)), { message: 'Profile storage unavailable' });
    await assert.rejects(loc.read(account), { code: 'ENOENT' });
    assert.equal(db.owner, null);
  }
});

test('refuses linked recovery folders and keeps the target untouched during capture and restore', async t => {
  const src = await location(t), elsewhere = await location(t), db = {};
  const target = path.dirname(path.join(elsewhere.root, player));
  const link = path.dirname(path.join(src.root, recovery(player)));
  await elsewhere.write(player, 'outside');
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const store = await open(src.home, url, session(db));
  await store.stop();
  assert.equal(db.row, undefined);
  db.row = snapshot([[recovery(player), encoded('must not arrive')]]);
  await assert.rejects(open(src.home, url, session(db)), { message: 'Profile storage unavailable' });
  assert.equal(await elsewhere.read(player), 'outside');
});

test('a reset racing the first scan cannot commit a mixture of old and new files', async t => {
  const src = await location(t), db = {}, driver = session(db);
  const store = await open(src.home, url, driver);
  await src.write(realm, 'old-realm');
  await src.write(player, 'old-profile');
  const original = fs.open;
  let raced = false;
  const hook = t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await original(file, ...args);
    if (!raced && file === path.join(src.root, realm)) {
      raced = true;
      // Windows disallows replacing a file still held open. Swap it between files
      // in the same scan, after the old bytes have already entered the snapshot.
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await src.write(recovery(realm), 'old-realm');
        await src.write(recovery(player), 'old-profile');
        for (const [name, value] of [[realm, 'new-realm'], [player, 'new-profile']]) {
          await src.write(name + '.tmp', value);
          await fs.rename(path.join(src.root, name + '.tmp'), path.join(src.root, name));
        }
      };
    }
    return handle;
  });
  await driver.tick();
  hook.mock.restore();
  assert.ok(raced);
  assert.equal(store.healthy(), true);
  await store.stop();
  assert.equal(db.commits, 1);
  const saved = new Map(JSON.parse(gunzipSync(db.row.payload)));
  assert.equal(saved.get(realm), encoded('new-realm'));
  assert.equal(saved.get(player), encoded('new-profile'));
  assert.equal(saved.get(recovery(realm)), encoded('old-realm'));
  assert.equal(saved.get(recovery(player)), encoded('old-profile'));
});

test('a previously captured archive cannot silently disappear from the next snapshot', async t => {
  const src = await location(t), db = {}, driver = session(db);
  const store = await open(src.home, url, driver);
  await src.write(recovery(player), 'original');
  await driver.tick();
  const saved = db.row.digest;
  await fs.unlink(path.join(src.root, recovery(player)));
  await src.write(player, 'post-reset');
  await driver.tick();
  assert.equal(store.healthy(), false);
  await assert.rejects(store.stop(), { message: 'Profile snapshot could not be saved' });
  assert.equal(db.row.digest, saved);
  assert.equal(db.commits, 1);
});

test('rejects rewriting an archived generation in either direction', async t => {
  const src = await location(t), db = {}, driver = session(db);
  const store = await open(src.home, url, driver);
  await src.write(recovery(player), 'original');
  await src.write(account, 'active');
  await driver.tick();
  const saved = db.row.digest;
  await src.write(recovery(player), 'conflict');
  await driver.tick();
  await assert.rejects(store.stop(), { message: 'Profile snapshot could not be saved' });
  assert.equal(db.row.digest, saved);
  assert.equal(db.commits, 1);
  await src.write(account, 'do not overwrite');
  await assert.rejects(open(src.home, url, session(db)), { message: 'Profile storage unavailable' });
  assert.equal(await src.read(recovery(player)), 'conflict');
  assert.equal(await src.read(account), 'do not overwrite');
});

test('recovery entries share existing byte ceilings and cannot be hard links', async t => {
  const src = await location(t), db = {};
  const store = await open(src.home, url, session(db));
  await src.write(player, 'live');
  const file = recovery(player);
  const dest = path.join(src.root, file);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.link(path.join(src.root, player), dest);
  await assert.rejects(store.stop(), { message: 'Profile snapshot could not be saved' });
  assert.equal(db.row, undefined);
  await fs.unlink(dest);
  const other = await location(t);
  const large = await open(other.home, url, session(db));
  await other.write(file, Buffer.alloc((2 << 20) + 1));
  await assert.rejects(large.stop(), { message: 'Profile snapshot could not be saved' });
  assert.equal(db.row, undefined);
});

test('an unstable startup scan defers the tick, then captures the stable state on shutdown', async t => {
  const src = await location(t), db = {}, driver = session(db);
  const store = await open(src.home, url, driver);
  await src.write(player, 'before');
  const original = fs.open;
  let reads = 0;
  const hook = t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === path.join(src.root, player)) await src.write(player, 'state-' + (++reads));
    return original(file, ...args);
  });
  await driver.tick();
  hook.mock.restore();
  assert.ok(reads >= 2);
  assert.equal(db.row, undefined);
  assert.ok(store.healthy());
  await src.write(player, 'settled');
  await store.stop();
  assert.equal(db.commits, 1);
  assert.equal(new Map(JSON.parse(gunzipSync(db.row.payload))).get(player), encoded('settled'));
});

async function changingFiles(t, changes = Infinity) {
  const src = await location(t), db = {}, driver = session(db);
  const store = await open(src.home, url, driver);
  await src.write(recovery(realm), 'archive');
  await src.write(realm, 'baseline');
  await src.write(player, 'baseline');
  await driver.tick();
  const baseline = db.row;
  const original = fs.open;
  let version = 0;
  const hook = t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === path.join(src.root, player) && version < changes) {
      const next = 'moving-' + ++version;
      await src.write(player, next);
      await src.write(realm, next);
    }
    return original(file, ...args);
  });
  async function settle() {
    hook.mock.restore();
    await src.write(player, 'final');
    await src.write(realm, 'final');
  }
  function checkFinal() {
    assert.equal(db.commits, 2);
    const saved = new Map(JSON.parse(gunzipSync(db.row.payload)));
    assert.equal(saved.get(realm), encoded('final'));
    assert.equal(saved.get(player), encoded('final'));
    assert.equal(saved.get(recovery(realm)), encoded('archive'));
  }
  return { store, driver, db, baseline, settle, checkFinal };
}

test('a burst lasting three scans can settle within the same tick', async t => {
  const {store, driver, db} = await changingFiles(t, 3);
  await driver.tick();
  assert.equal(db.commits, 2);
  const saved = new Map(JSON.parse(gunzipSync(db.row.payload)));
  assert.equal(saved.get(player), encoded('moving-3'));
  assert.equal(saved.get(realm), encoded('moving-3'));
  assert.equal(saved.get(recovery(realm)), encoded('archive'));
  await store.stop();
  assert.equal(db.commits, 2);
});

test('repeated deferrals pause entry without losing the lock and recover on a stable tick', async t => {
  const {store, driver, db, baseline, settle, checkFinal} = await changingFiles(t);
  for (let tick = 1; tick <= 4; tick++) {
    await driver.tick();
    assert.equal(db.owner, driver.client);
    assert.equal(db.row, baseline);
    assert.equal(db.commits, 1);
    assert.equal(store.healthy(), tick < 3, 'readiness on deferred tick ' + tick);
  }
  assert.equal(store.shouldStop(), false);
  await settle();
  db.beforeWrite = () => assert.equal(store.healthy(), false);
  await driver.tick();
  assert.ok(store.healthy());
  checkFinal();
  await driver.tick();
  await store.stop();
  checkFinal();
  assert.equal(db.owner, null);
});

test('persistent churn requests an orderly stop, retaining ownership through final save', async t => {
  const {store, driver, db, baseline, settle, checkFinal} = await changingFiles(t);
  for (let i = 0; i < 6; i++) await driver.tick();
  assert.equal(db.row, baseline);
  assert.equal(store.healthy(), false);
  assert.equal(store.shouldStop(), true);
  assert.equal(db.owner, driver.client);
  await settle();
  db.beforeWrite = () => assert.equal(db.owner, driver.client);
  await Promise.all([store.stop(), store.stop()]);
  checkFinal();
  assert.equal(db.owner, null);
});

test('unstable final scan fails without replacing the last good generation', async t => {
  const {store, driver, db, baseline} = await changingFiles(t);
  for (let i = 0; i < 4; i++) await driver.tick();
  await assert.rejects(store.stop(), {message: 'Profile snapshot could not be saved'});
  assert.equal(db.row, baseline);
  assert.equal(db.commits, 1);
  assert.equal(db.owner, null);
});

test('a transient rename gap is retried without accepting a missing record', async t => {
  const src = await location(t), db = {}, driver = session(db);
  const store = await open(src.home, url, driver);
  await src.write(recovery(realm), 'archive');
  await src.write(realm, 'new');
  const original = fs.open;
  let raced = false;
  const hook = t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === path.join(src.root, realm) && !raced) {
      raced = true;
      const error = new Error('file replaced');
      error.code = 'ENOENT';
      throw error;
    }
    return original(file, ...args);
  });
  await driver.tick();
  hook.mock.restore();
  assert.ok(raced && store.healthy());
  assert.equal(db.commits, 1);
  assert.equal(new Map(JSON.parse(gunzipSync(db.row.payload))).get(recovery(realm)), encoded('archive'));
  await store.stop();
});
