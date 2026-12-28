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

const archive = scope + 'epoch-recovery/0-to-1/';
const recovery = name => archive + name.slice(scope.length);
const encoded = value => Buffer.from(value).toString('base64');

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
  await src.write(player, 'live');
  const file = recovery(player);
  const dest = path.join(src.root, file);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.link(path.join(src.root, player), dest);
  const store = await open(src.home, url, session(db));
  await assert.rejects(store.stop(), { message: 'Profile snapshot could not be saved' });
  assert.equal(db.row, undefined);
  await fs.unlink(dest);
  await src.write(file, Buffer.alloc((2 << 20) + 1));
  const large = await open(src.home, url, session(db));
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
