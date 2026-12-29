'use strict';

// Only this two-step rollout. Do not accumulate a backup on each cold start.
const { gzip, gunzip } = require('node:zlib');
const { promisify, isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');
const { rehearse } = require('./storage.cjs');
const releases = new Map([
  ['3b51e9aeb8d6248ebbf7afd4e2dad8d36a8dad81', 'gateway'],
  ['75eb8b7af3f2a08adbfd13cd3bc80d1819c9d19f', 'pair'],
]);
const limit = 24 << 20;
const ensure = value => { if (!value) throw Error('Recovery check failed'); };

const original = 'public.chibi_profile_snapshot';
const isolated = 'chibi_duo.chibi_profile_snapshot';
const sha = data => createHash('sha256').update(data).digest('hex');

// Unity uses compact JSON. Splice just this integer so 64-bit fields, floats,
// and even string escaping elsewhere are byte-for-byte identical.
function carryForward(encoded, profile) {
  const source = Buffer.from(encoded, 'base64').toString('utf8');
  const header = /"character"\s*:\s*\{\s*"version"\s*:\s*1\s*,\s*/g;
  const matches = Array.from(source.matchAll(header));
  ensure(matches.length === 1);
  const offset = matches[0].index + matches[0][0].length;
  let tail = source.slice(offset);
  if (Object.hasOwn(profile.character, 'resetEpoch')) {
    ensure(profile.character.resetEpoch === 0 && /^"resetEpoch"\s*:\s*0\s*,/.test(tail));
    tail = tail.replace(/^("resetEpoch"\s*:\s*)0/, (_, field) => field + '1');
  } else {
    tail = '"resetEpoch":1,' + tail;
  }
  const output = source.slice(0, offset) + tail;
  const expected = { ...profile, character: { ...profile.character, resetEpoch: 1 } };
  ensure(isDeepStrictEqual(JSON.parse(output.replace(/^\uFEFF/, '')), expected));
  return Buffer.from(output).toString('base64');
}

function validate(data, owners, allowCopy) {
  const failures = new Set();
  const requireMatch = (valid, reason) => { if (!valid) failures.add(reason); };
  requireMatch(owners.size === 2, 'invites');
  const files = new Map(JSON.parse(data.toString('utf8')));
  const parse = file => JSON.parse(Buffer.from(files.get(file), 'base64').toString('utf8').replace(/^\uFEFF/, ''));
  const realms = Array.from(files.keys()).filter(n => /^dedicated-17777\/[a-f0-9]{64}\/realm-[a-f0-9]{16}\.json$/.test(n));
  ensure(realms.length === 1);
  const prefix = realms[0].split('/').slice(0, 2).join('/') + '/';
  const realm = parse(realms[0]);
  requireMatch(realm.version === 1 && realm.snapshot.startUtc > 0 &&
    realm.snapshot.era >= 1 && Number.isInteger(realm.snapshot.milestone), 'realm format');
  requireMatch(realm.resetEpoch === 1, (realm.resetEpoch ?? 0) === 0 ? 'legacy realm' : 'realm epoch');
  const parcels = new Set();
  let players = 0;
  for (const file of files.keys()) {
    requireMatch(file.startsWith(prefix), 'extra realm');
    const match = /^player-([a-f0-9]{32})\.json$/.exec(file.slice(prefix.length));
    if (!match) continue;
    const profile = parse(file), c = profile.character;
    players++;
    requireMatch(owners.has(match[1]), 'invite mapping');
    requireMatch(profile.account === match[1] && profile.savedAt > 0, 'profile owner');
    requireMatch(!files.has(prefix + 'accounts/' + match[1] + '.json'), 'linked account');
    requireMatch(c.version === 1 && c.commanderLevel >= 1, 'character format');
    const epoch = c.resetEpoch ?? 0;
    const backup = file + '.bak';
    if (files.has(backup)) {
      const prior = parse(backup), previous = prior.character.resetEpoch ?? 0;
      requireMatch(prior.account === match[1] && prior.savedAt > 0 && prior.character.version === 1 &&
        Number.isInteger(previous) && previous >= 0 && previous <= epoch &&
        (previous !== epoch || prior.savedAt <= profile.savedAt), 'profile backup');
      const archive = prefix + 'epoch-recovery/0-to-1/' + file.slice(prefix.length);
      if (previous === 0 && files.has(archive))
        requireMatch(files.get(archive) === files.get(backup), 'recovery conflict');
    }
    if (allowCopy && epoch === 0) {
      const clanOwner = Array.from(files).some(([name, value]) => {
        if (!/^clan-[0-9a-f]{32}$/.test(name.slice(prefix.length))) return false;
        return Buffer.from(value, 'base64').toString('utf8').replace(/^PENDING:/, '') === profile.account;
      });
      requireMatch(!clanOwner && !c.clanTag && realm.emperorAccount !== profile.account, 'legacy clan');
      requireMatch(!profile.milestoneRealmStart && !profile.milestoneFloor && !profile.milestoneRealmEra &&
        !realm.milestoneWriters?.includes(profile.account) &&
        !realm.pending?.some(entry => entry.account === profile.account) &&
        !realm.pendingDrops?.some(entry => entry.account === profile.account), 'pending credit');
      files.set(file, carryForward(files.get(file), profile));
    } else requireMatch(epoch === 1, 'character epoch');
    requireMatch(Number.isInteger(c.currentQuestIndex) && c.currentQuestIndex >= 0, 'quest');
    requireMatch(Number.isInteger(c.playerParcelIndex) && c.playerParcelIndex >= 0 &&
      c.playerParcelIndex < 500, 'parcel');
    parcels.add(c.playerParcelIndex);
  }
  requireMatch(players === 2, 'missing player');
  // Only Unity knows which parcels are occupied at login. Keep both positions
  // unchanged: TryResolveLoginParcel moves the second simultaneous player.
  return { failures: Array.from(failures), collision: parcels.size < players,
    data: allowCopy ? Buffer.from(JSON.stringify(Array.from(files))) : data };
}

async function useCopy(client) {
  await client.query('SET search_path TO chibi_duo');
  const result = await client.query("SELECT current_schema() = 'chibi_duo' AND to_regclass('chibi_profile_snapshot') = 'chibi_duo.chibi_profile_snapshot'::regclass AND EXISTS (SELECT 1 FROM chibi_duo.chibi_profile_snapshot WHERE id=1) AS ready");
  ensure(result.rows[0].ready === true);
}

async function checkpoint(client, release, phase, owners) {
  const stage = releases.get(release);
  ensure(stage && ['before', 'locked'].includes(phase));
  // Names derive exclusively from the fixed labels above. Never overwrite a checkpoint.
  const base = 'chibi_recovery.duo_20261229_' + stage + '_' + phase;
  let step = 'inventory';
  let committed = false;
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query("SET LOCAL lock_timeout = '4s'");
    const inventory = await client.query(
      "SELECT schemaname, tablename FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('information_schema','chibi_recovery') AND schemaname !~ '^pg_'");
    const tables = inventory.rows.map(r => r.schemaname + '.' + r.tablename);
    const copying = !tables.includes(isolated);
    ensure(tables.includes(original) && tables.length === (copying ? 1 : 2));
    const marked = (await client.query("SELECT to_regclass('chibi_recovery.duo_20261229_gateway_locked') IS NOT NULL AS done")).rows[0].done;
    ensure(copying ? stage === 'gateway' && !marked : marked);
    if (!copying) {
      step = 'original retention';
      const preserved = await client.query('SELECT 1 FROM public.chibi_profile_snapshot JOIN chibi_recovery.duo_20261229_gateway_locked USING(id,digest,payload,updated_at)');
      ensure(preserved.rows.length === 1);
    }
    const source = copying ? original : isolated;
    const read = async table => {
      const { rows } = await client.query('SELECT digest, CASE WHEN octet_length(payload) <= $1 THEN payload END AS payload FROM ' + table + ' WHERE id=1', [limit]);
      ensure(rows.length === 1 && rows[0].payload);
      return rows[0];
    };
    step = 'snapshot';
    const live = await read(source);
    const { rows: [exists] } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [base]);
    let data;
    if (!exists.present) {
      step = 'database';
      await client.query('CREATE SCHEMA IF NOT EXISTS chibi_recovery');
      await client.query('CREATE TABLE ' + base + ' (LIKE ' + source + ' INCLUDING ALL)');
      await client.query('INSERT INTO ' + base + ' SELECT * FROM ' + source);
      await client.query('CREATE TEMP TABLE cf_rehearsal (LIKE ' + source + ' INCLUDING ALL) ON COMMIT DROP');
      await client.query('INSERT INTO cf_rehearsal SELECT * FROM ' + base);
      const { rows } = await client.query('SELECT 1 FROM cf_rehearsal r JOIN ' + source + ' s USING(id,digest,payload,updated_at)');
      ensure(rows.length === 1);
      step = 'restore';
      data = await rehearse(await read('pg_temp.cf_rehearsal'));
      step = 'tree';
      await client.query('CREATE TABLE ' + base + '_files (id smallint PRIMARY KEY CHECK(id=1), digest text NOT NULL, payload bytea NOT NULL)');
      await client.query('INSERT INTO ' + base + '_files VALUES (1,$1,$2)', [live.digest, await promisify(gzip)(data)]);
      const copy = await read(base + '_files');
      ensure(copy.digest === live.digest && (await promisify(gunzip)(copy.payload, { maxOutputLength: limit })).equals(data));
    } else {
      step = 'reopen';
      data = await rehearse(live);
    }
    step = 'record format';
    const result = validate(data, owners, copying);
    const { failures } = result;
    if (!failures.length && copying) {
      step = 'copy rehearsal';
      const candidate = { digest: sha(result.data), payload: await promisify(gzip)(result.data) };
      const proof = await rehearse(candidate);
      ensure(proof.equals(result.data) && !validate(proof, owners, false).failures.length);
      if (phase === 'locked') {
        step = 'isolated write';
        ensure(!exists.present);
        await client.query('CREATE SCHEMA chibi_duo');
        await client.query('CREATE TABLE chibi_duo.chibi_profile_snapshot (LIKE public.chibi_profile_snapshot INCLUDING ALL)');
        await client.query('INSERT INTO chibi_duo.chibi_profile_snapshot (id,digest,payload) VALUES (1,$1,$2)', [candidate.digest, candidate.payload]);
        ensure((await rehearse(await read(isolated))).equals(proof));
      }
    }
    if (!failures.length && phase === 'locked') {
      step = 'isolated writer';
      await useCopy(client);
    }
    // Keep a byte-verified recovery point even if Unity cannot safely load it.
    // Never expose values, paths, identifiers or exceptions in diagnostics.
    if (failures.length) step = failures.join(', ');
    if (failures.length && phase === 'locked') throw Error('Incompatible save');
    await client.query('COMMIT');
    committed = true;
    if (failures.length) {
      console.log('Duo database and tree recovery copy retained.');
      throw Error('Incompatible save');
    }
    if (phase === 'locked') console.log('Duo preview isolated writer verified. Original retained.');
    if (result.collision) console.log('Duo preview simultaneous parcel resolution delegated to Unity.');
    console.log('Duo ' + stage + ' ' + phase + (exists.present ? ' rechecked' : ' backup and restore verified') +
      ' (database, tree, epoch 1, ownership, parcels, quests, realm).');
  } catch {
    if (!committed) await client.query('ROLLBACK').catch(() => {});
    console.error('Duo recovery stopped at ' + step + '.');
    throw Error('Duo recovery unavailable');
  }
}

async function prepare(connectionString, release, owners) {
  // Future versions must not fall back to the pre-transition table.
  if (!releases.has(release)) return { handover: useCopy };
  const client = new (require('pg').Client)({
    connectionString, connectionTimeoutMillis: 10000, query_timeout: 15000,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    await checkpoint(client, release, 'before', owners);
  } finally {
    await client.end();
  }
  return { handover: locked => checkpoint(locked, release, 'locked', owners) };
}

module.exports = { prepare, checkpoint, validate };
