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
const LOCK = [1128809026, 1]; // Dedicated session, two int keys (pg_locks.objsubid = 2).
const OWNED = `SELECT EXISTS (
  SELECT FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()
    AND granted AND classid=$1::oid AND objid=$2::oid AND objsubid=2
) AS owned`;

function check(value) {
  if (!value) throw new Error('Invalid profile store state');
}

// GameSession.ServerDirectory, RealmStore, OnlineProfileStore, AccountStore and clan ownership.
function allowed(parts) {
  const [server, realm, file, account] = parts;
  if (!/^dedicated-[1-9]\d{0,4}$/.test(server) || Number(server.slice(10)) > 65535) return false;
  if (parts.length === 1) return true;
  if (!/^[0-9a-f]{64}$/.test(realm)) return false;
  if (parts.length === 2) return true;
  if (file === 'accounts') return parts.length === 3 ||
    (parts.length === 4 && /^[0-9a-f]{32}\.json$/.test(account));
  const world = 'realm-' + realm.slice(0, 16) + '.json';
  return parts.length === 3 && (file === world || file === world + '.bak' ||
    /^(?:player-[0-9a-f]{32}\.json(?:\.bak)?|clan-[0-9a-f]{32})$/.test(file));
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
  check(data.length <= MAX_PACK);
  return { data, digest: createHash('sha256').update(data).digest('hex'),
    names: new Set(entries.map(([name]) => name)) };
}

async function capture(root) {
  const entries = [];
  let bytes = 0;
  let visited = 0;
  async function walk(dir, prefix) {
    check((await fs.lstat(dir)).isDirectory());
    for await (const entry of await fs.opendir(dir)) {
      check(++visited <= MAX_FILES * 4);
      const parts = [...prefix, entry.name];
      if (!allowed(parts) || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (parts.length < 3 || parts[2] === 'accounts' && parts.length === 3) {
        if (entry.isDirectory()) await walk(full, parts);
        continue;
      }
      if (!entry.isFile()) continue;
      check(entries.length < MAX_FILES);
      const handle = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= MAX_FILE);
        bytes += stat.size;
        check(bytes <= MAX_TOTAL);
        const content = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(content, 0, content.length, 0);
        check(bytesRead === stat.size);
        entries.push([parts.join('/'), content.toString('base64', 0, stat.size)]);
      } finally {
        await handle.close();
      }
    }
  }
  await walk(root, []);
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return pack(entries);
}

async function restore(root, row) {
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
    check(allowed(parts) && parts.length >= 3 && parts.at(-1) !== 'accounts');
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
  for (const [name, data] of files) {
    const parts = name.split('/');
    const leaf = parts.pop();
    const dest = path.join(await directory(root, parts), leaf);
    const existing = await fs.lstat(dest).catch(err => {
      if (err.code !== 'ENOENT') throw err;
    });
    check(!existing || existing.isFile() && existing.nlink === 1);
    const temp = dest + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, dest);
  }
  for (const name of prior.names) {
    if (files.has(name)) continue;
    const old = path.join(root, name);
    await fs.rename(old, old + '.' + randomUUID() + '.stale');
  }
  const restored = await capture(root);
  check(restored.digest === row.digest);
  return restored;
}

// A dedicated pg.Client must keep the session lock from restore through final commit.
// A failed session never reconnects in place. Restart Unity only after a fresh open().
async function open(profileHome, connectionString, runtime = {}) {
  let client, timer, busy, stopping, closing, digest;
  let names = new Set();
  let failed = false, verifiedAt = 0;
  let reportedSave = false;
  const includesProfile = () => Array.from(names).some(name => /\/player-[0-9a-f]{32}\.json$/.test(name));

  function close() {
    return closing ??= Promise.resolve().then(() => client?.end()).catch(() => {});
  }
  function fail() {
    failed = true;
    clearInterval(timer);
    void close();
  }
  function healthy() {
    if (stopping || failed) return false;
    if (Date.now() - verifiedAt > INTERVAL * 3) fail();
    return !failed;
  }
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
      const restored = await restore(root, rows[0]);
      names = restored.names;
      digest = restored.digest;
    }
    await verify();
    if (includesProfile()) console.log('Game save restored.');

    async function flush() {
      await verify();
      const snapshot = await capture(root);
      if (snapshot.digest === digest || !digest && !snapshot.names.size) return;
      // Unity replaces files atomically. It does not delete accounts or saves.
      for (const name of names) check(snapshot.names.has(name));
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
        digest = snapshot.digest;
        names = snapshot.names;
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
      if (!busy && healthy()) busy = flush().catch(fail).finally(() => { busy = null; });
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
            await flush();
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
    return { healthy, stop };
  } catch {
    failed = true;
    await close();
    throw new Error('Profile storage unavailable');
  }
}

module.exports = { open };
