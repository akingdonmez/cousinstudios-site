'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createHash } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { open } = require('./storage.cjs');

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
