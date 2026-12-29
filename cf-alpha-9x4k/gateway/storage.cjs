'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const gzip = promisify(require('node:zlib').gzip);
const gunzip = promisify(require('node:zlib').gunzip);

const MAX_FILES = 4096, MAX_FILE = 2 << 20, MAX_TOTAL = 16 << 20, MAX_PACK = 24 << 20;
const INTERVAL = 10_000;
// Count inconclusive ticks, not the age of an unchanged, verified snapshot.
const PAUSE_AFTER = 3, DRAIN_AFTER = 6;
const LOCK = [1128809026, 1]; // Dedicated session, two int keys (pg_locks.objsubid = 2).
const OWNED = `SELECT EXISTS (
  SELECT FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()
    AND granted AND classid=$1::oid AND objid=$2::oid AND objsubid=2
) AS owned`;

function check(value) {
  if (!value) throw new Error('Invalid profile store state');
}

class CaptureLimit extends Error {}
function checkLimit(value) {
  if (!value) throw new CaptureLimit('Invalid profile store state');
}

// GameSession.ServerDirectory, RealmStore, OnlineProfileStore, AccountStore and clan ownership.
function entryKind(parts) {
  const [server, realm, file, child, archived] = parts;
  if (!/^dedicated-[1-9]\d{0,4}$/.test(server) || Number(server.slice(10)) > 65535) return;
  if (parts.length === 1) return 'directory';
  if (!/^[0-9a-f]{64}$/.test(realm)) return;
  if (parts.length === 2) return 'directory';
  if (file === 'accounts') {
    if (parts.length === 3) return 'directory';
    if (parts.length === 4 && /^[0-9a-f]{32}\.json$/.test(child)) return 'file';
    return;
  }
  const world = 'realm-' + realm.slice(0, 16) + '.json';
  if (file === 'epoch-recovery') {
    if (parts.length === 3) return 'directory';
    const pair = /^(0|[1-9]\d{0,9})-to-([1-9]\d{0,9})$/.exec(child);
    if (!pair || Number(pair[1]) >= Number(pair[2]) || Number(pair[2]) > 2147483647) return;
    if (parts.length === 4) return 'directory';
    if (parts.length === 5 && (archived === world ||
        /^(?:player-[0-9a-f]{32}\.json|clan-[0-9a-f]{32})$/.test(archived))) return 'file';
    return;
  }
  if (parts.length === 3 && (file === world || file === world + '.bak' ||
      /^(?:player-[0-9a-f]{32}\.json(?:\.bak)?|clan-[0-9a-f]{32})$/.test(file))) return 'file';
}

async function directory(parent, parts) {
  let current = parent;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      await fs.mkdir(current, { mode: 0o700 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    // Never traverse an existing symlink, including a directory junction on Windows.
    check((await fs.lstat(current)).isDirectory());
  }
  return current;
}

function pack(entries) {
  const data = Buffer.from(JSON.stringify(entries));
  checkLimit(data.length <= MAX_PACK);
  const archives = new Map();
  for (const [name, value] of entries) {
    if (name.includes('/epoch-recovery/')) archives.set(name, createHash('sha256').update(value).digest('hex'));
  }
  return { data, digest: createHash('sha256').update(data).digest('hex'),
    names: new Set(entries.map(([name]) => name)), archives };
}

class ReplacedDuringScan extends Error {}

async function capture(root, requireEmpty = false) {
  const entries = [];
  let bytes = 0;
  let visited = 0;
  async function walk(dir, prefix) {
    check((await fs.lstat(dir)).isDirectory());
    for await (const entry of await fs.opendir(dir)) {
      checkLimit(++visited <= MAX_FILES * 4);
      const parts = [...prefix, entry.name];
      const kind = entryKind(parts);
      // A missing row is safe only for a fresh store. A stopped restore can
      // leave just its temporary or quarantined files between two renames.
      if (requireEmpty && entry.isFile())
        check(kind !== 'file' && !/\.[0-9a-f-]{36}\.(?:tmp|stale)$/.test(entry.name));
      if (!kind || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (kind === 'directory') {
        if (entry.isDirectory()) await walk(full, parts);
        continue;
      }
      if (!entry.isFile()) continue;
      const name = parts.join('/');
      check(name.length <= 160);
      checkLimit(entries.length < MAX_FILES);
      const handle = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        // A POSIX rename can unlink this descriptor between opendir and fstat.
        if (stat.nlink === 0) throw new ReplacedDuringScan();
        check(stat.isFile() && stat.nlink === 1 && stat.size > 0);
        checkLimit(stat.size <= MAX_FILE);
        bytes += stat.size;
        checkLimit(bytes <= MAX_TOTAL);
        const content = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(content, 0, content.length, 0);
        check(bytesRead === stat.size);
        entries.push([name, content.toString('base64', 0, stat.size)]);
      } finally {
        await handle.close();
      }
    }
  }
  await walk(root, []);
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { ...pack(entries), bytes, visited };
}

// During server startup one walk may overlap archive creation and replacement
// of the active realm. Only publish a changed generation after two equal scans.
async function settledSnapshot(root, committed, confirm) {
  let previous;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const next = await capture(root);
      // A single unchanged scan is sufficient only outside a known race.
      if (next.digest === previous ||
          (!confirm && !attempt && (next.digest === committed || !committed && !next.names.size))) return next;
      previous = next.digest;
    } catch (error) {
      if (!(error instanceof ReplacedDuringScan) && error.code !== 'ENOENT') throw error;
      previous = undefined;
    }
  }
  return null;
}

async function restore(root, row, verify, checkSession) {
  check(Buffer.isBuffer(row.payload) && row.payload.length <= MAX_PACK);
  const raw = await gunzip(row.payload, { maxOutputLength: MAX_PACK });
  check(createHash('sha256').update(raw).digest('hex') === row.digest);
  const entries = JSON.parse(raw.toString('utf8'));
  check(Array.isArray(entries) && entries.length > 0 && entries.length <= MAX_FILES);
  let total = 0;
  const files = new Map();
  let last = '';
  for (const item of entries) {
    check(Array.isArray(item) && item.length === 2);
    const [name, encoded] = item;
    check(typeof name === 'string' && name.length <= 160 && name > last);
    last = name;
    const parts = name.split('/');
    check(entryKind(parts) === 'file');
    check(typeof encoded === 'string' && encoded.length <= 4 * Math.ceil(MAX_FILE / 3));
    const data = Buffer.from(encoded, 'base64');
    total += data.length;
    check(data.length && data.length <= MAX_FILE && total <= MAX_TOTAL && data.toString('base64') === encoded);
    files.set(name, data);
  }
  // Only restore the authoritative generation. Quarantine uncommitted leftovers
  // from a failed previous process instead of re-uploading them on the first tick.
  const prior = await capture(root);
  if (prior.digest === row.digest) return prior;
  // Do not overwrite a conflicting recovery copy, even when the current realm
  // would normally be replaced by the authoritative snapshot.
  for (const [name, digest] of prior.archives) {
    if (files.has(name))
      check(createHash('sha256').update(files.get(name).toString('base64')).digest('hex') === digest);
  }
  const targets = [];
  for (const [name, data] of files) {
    if (prior.archives.has(name)) continue; // Already matched the archive digest.
    const parts = name.split('/');
    const leaf = parts.pop();
    const dest = path.join(await directory(root, parts), leaf);
    const existing = await fs.lstat(dest).catch(err => {
      if (err.code !== 'ENOENT') throw err;
    });
    check(!existing || existing.isFile() && existing.nlink === 1);
    targets.push({dest, data, delta: data.length - (existing?.size ?? 0)});
  }
  // Both endpoints fit the capture limits. Remove extras from the active
  // set and shrink before growing so every interrupted prefix also fits.
  targets.sort((a, b) => a.delta - b.delta);
  await verify();
  for (const name of prior.names) {
    if (files.has(name)) continue;
    const old = path.join(root, name);
    checkSession();
    await fs.rename(old, old + '.' + randomUUID() + '.stale');
  }
  for (const {dest, data} of targets) {
    checkSession();
    const temp = dest + '.' + randomUUID() + '.tmp';
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      try { await fs.writeFile(handle, data); }
      finally { await handle.close(); }
      checkSession();
      await fs.rename(temp, dest);
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
  }
  const restored = await capture(root);
  check(restored.digest === row.digest);
  return restored;
}

// A dedicated pg.Client must keep the session lock from restore through final commit.
// A failed session never reconnects in place. Restart Unity only after a fresh open().
async function open(profileHome, connectionString, runtime = {}) {
  let client, timer, busy, stopping, closing, digest;
  let names = new Set(), archives = new Map();
  let failed = false, verifiedAt = 0, deferred = 0;
  let reportedSave = false;
  const includesProfile = () => Array.from(names).some(name =>
    name.split('/').length === 3 && /\/player-[0-9a-f]{32}\.json$/.test(name));

  function close() {
    return closing ??= Promise.resolve().then(() => client?.end()).catch(() => {});
  }
  function fail() {
    failed = true;
    clearInterval(timer);
    void close();
  }
  function leaseValid() {
    if (stopping || failed) return false;
    if (Date.now() - verifiedAt > INTERVAL * 3) fail();
    return !failed;
  }
  // Freshness gates admissions, never the writer or its final transaction.
  const healthy = () => leaseValid() && deferred < PAUSE_AFTER;
  const shouldStop = () => !leaseValid() || deferred >= DRAIN_AFTER;
  async function verify() {
    check(!failed);
    const { rows } = await client.query(OWNED, LOCK);
    check(!failed && rows[0]?.owned === true);
    verifiedAt = Date.now();
  }

  try {
    check(path.isAbsolute(profileHome) && path.resolve(profileHome) !== path.parse(profileHome).root);
    check(typeof connectionString === 'string' && /^postgres(?:ql)?:\/\/\S+$/.test(connectionString));
    client = runtime.client ?? new (require('pg').Client)({
      connectionString, connectionTimeoutMillis: 10_000, query_timeout: 15_000, keepAlive: true,
    });
    client.on('error', fail);
    client.on('end', () => { if (!closing) fail(); });
    await client.connect();
    // Render can start the next instance while the previous one is still draining.
    while (!failed) {
      const lock = await client.query('SELECT pg_try_advisory_lock($1::int, $2::int) AS owned', LOCK);
      if (lock.rows[0]?.owned === true) break;
      await delay(500);
    }
    await verify();
    if (runtime.handover) {
      await runtime.handover(client);
      await verify();
    }
    await client.query(`CREATE TABLE IF NOT EXISTS chibi_profile_snapshot (
      id smallint PRIMARY KEY CHECK (id = 1), digest text NOT NULL, payload bytea NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query(
      'SELECT digest, CASE WHEN octet_length(payload) <= $1 THEN payload END AS payload FROM chibi_profile_snapshot WHERE id = 1',
      [MAX_PACK]);
    check(!failed);
    const home = path.resolve(profileHome);
    const root = await directory(path.parse(home).root, [
      ...home.slice(path.parse(home).root.length).split(path.sep),
      '.config', 'unity3d', 'DefaultCompany', 'Chibi Frontier Survival', 'FrontierServers',
    ]);
    if (rows.length) {
      const restored = await restore(root, rows[0], verify, () => check(!failed));
      names = restored.names;
      archives = restored.archives;
      digest = restored.digest;
    } else {
      await capture(root, true);
    }
    await verify();
    if (includesProfile()) console.log('Game save restored.');

    async function flush(final = false) {
      await verify();
      let snapshot = await settledSnapshot(root, digest, deferred > 0);
      if (!snapshot && !final && !stopping) {
        // Avoid repeatedly sampling the same phase of a periodic Unity save.
        await delay(150);
        snapshot = await settledSnapshot(root, digest, true);
      }
      if (!snapshot) {
        check(!final);
        deferred++;
        if (deferred === PAUSE_AFTER) console.warn('Save snapshot unstable. Pausing new entries.');
        return;
      }
      if (snapshot.digest === digest || !digest && !snapshot.names.size) {
        deferred = 0;
        return;
      }
      // Unity replaces files atomically. It does not delete accounts or saves.
      for (const name of names) check(snapshot.names.has(name));
      for (const [name, hash] of archives) check(snapshot.archives.get(name) === hash);
      const payload = await gzip(snapshot.data);
      check(payload.length <= MAX_PACK && !failed);
      await client.query('BEGIN');
      try {
        await verify();
        const result = digest
          ? await client.query(
              'UPDATE chibi_profile_snapshot SET digest=$1, payload=$2, updated_at=now() WHERE id=1 AND digest=$3',
              [snapshot.digest, payload, digest])
          : await client.query('INSERT INTO chibi_profile_snapshot (id,digest,payload) VALUES (1,$1,$2)',
              [snapshot.digest, payload]);
        check(result.rowCount === 1 && !failed);
        await client.query('COMMIT');
        deferred = 0;
        digest = snapshot.digest;
        names = snapshot.names;
        archives = snapshot.archives;
        if (!reportedSave && includesProfile()) {
          reportedSave = true;
          console.log('First game save committed.');
        }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }

    timer = (runtime.setInterval ?? setInterval)(() => {
      if (!busy && leaseValid()) busy = flush().catch(fail).finally(() => { busy = null; });
      return busy;
    }, INTERVAL);
    timer.unref?.();

    function stop() {
      if (!stopping) {
        clearInterval(timer);
        stopping = (async () => {
          try {
            await busy;
            check(!failed);
            await flush(true);
            check(!failed);
          } catch {
            failed = true;
            throw new Error('Profile snapshot could not be saved');
          } finally {
            await close();
          }
        })();
      }
      return stopping;
    }
    return { healthy, shouldStop, stop };
  } catch {
    failed = true;
    await close();
    throw new Error('Profile storage unavailable');
  }
}

// Offline only. No implicit directory, database connection, restore or writes.
// Return aggregate numbers only, even if an OS error contains a private path.
async function inspectOffline(root) {
  try {
    check(typeof root === 'string' && path.isAbsolute(root) && !/^[\\/]{2}/.test(root));
    if (process.platform === 'win32') check(/^[a-z]:[\\/]/i.test(root));
    root = path.resolve(root);
    const base = path.parse(root).root;
    check(root !== base);
    let part = base;
    for (const item of root.slice(base.length).split(path.sep)) {
      part = path.join(part, item);
      check((await fs.lstat(part)).isDirectory());
    }
    const result = await settledSnapshot(root, undefined, true);
    if (!result) return [4];
    // Do not label a wrong directory or quarantine leftovers as a clean target.
    if (!result.names.size && result.visited) return [2];
    return [result.names.size ? 0 : 1, result.names.size, result.bytes, MAX_TOTAL];
  } catch (error) {
    return [error instanceof CaptureLimit ? 3 : 2];
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const root = args.length === 2 && args[0] === '--check-offline' ? args[1] : undefined;
  inspectOffline(root).then(numbers => {
    process.exitCode = numbers[0];
    console.log(numbers.join(' '));
  });
}

// Rehearse through the same decoder as the writer, in a new private directory.
// Never attach a timer, start Unity or write a restored generation to the live store.
async function rehearse(row) {
  const root = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'cf-restore-'));
  try {
    const restored = await restore(root, row, async () => {}, () => {});
    const second = await capture(root);
    check(second.digest === row.digest && restored.data.equals(second.data));
    return second.data;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

module.exports = { open, inspectOffline, rehearse };
