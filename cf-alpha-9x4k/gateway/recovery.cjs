'use strict';

// Only this two-step rollout. Do not accumulate a backup on each cold start.
const { gzip, gunzip } = require('node:zlib');
const { promisify } = require('node:util');
const { rehearse } = require('./storage.cjs');
const releases = new Map([
  ['3b51e9aeb8d6248ebbf7afd4e2dad8d36a8dad81', 'gateway'],
  ['75eb8b7af3f2a08adbfd13cd3bc80d1819c9d19f', 'pair'],
]);
const limit = 24 << 20;
const ensure = value => { if (!value) throw Error('Recovery check failed'); };

function validate(data, owners) {
  const failures = new Set();
  const requireMatch = (valid, reason) => { if (!valid) failures.add(reason); };
  requireMatch(owners.size === 2, 'invites');
  const files = new Map(JSON.parse(data.toString('utf8')));
  const parse = file => JSON.parse(Buffer.from(files.get(file), 'base64').toString('utf8').replace(/^\uFEFF/, ''));
  const realms = Array.from(files.keys()).filter(n => /^dedicated-17777\/[a-f0-9]{64}\/realm-[a-f0-9]{16}\.json$/.test(n));
  if (realms.length !== 1) return ['realm path'];
  const prefix = realms[0].split('/').slice(0, 2).join('/') + '/';
  const realm = parse(realms[0]);
  requireMatch(realm.version === 1 && realm.snapshot.startUtc > 0 &&
    realm.snapshot.era >= 1 && Number.isInteger(realm.snapshot.milestone), 'realm format');
  requireMatch(realm.resetEpoch === 1, (realm.resetEpoch ?? 0) === 0 ? 'legacy realm' : 'realm epoch');
  const parcels = new Set();
  for (const file of files.keys()) {
    requireMatch(file.startsWith(prefix), 'extra realm');
    const match = /^player-([a-f0-9]{32})\.json$/.exec(file.slice(prefix.length));
    if (!match) continue;
    const profile = parse(file), c = profile.character;
    requireMatch(owners.has(match[1]), 'invite mapping');
    requireMatch(profile.account === match[1] && profile.savedAt > 0, 'profile owner');
    requireMatch(!files.has(prefix + 'accounts/' + match[1] + '.json'), 'linked account');
    requireMatch(c.version === 1 && c.commanderLevel >= 1, 'character format');
    requireMatch(c.resetEpoch === 1, (c.resetEpoch ?? 0) === 0 ? 'legacy character' : 'character epoch');
    requireMatch(Number.isInteger(c.currentQuestIndex) && c.currentQuestIndex >= 0, 'quest');
    requireMatch(Number.isInteger(c.playerParcelIndex) && c.playerParcelIndex >= 0 &&
      !parcels.has(c.playerParcelIndex), 'parcel');
    parcels.add(c.playerParcelIndex);
  }
  requireMatch(parcels.size > 0, 'missing player');
  return Array.from(failures);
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
    ensure(inventory.rows.length === 1 && inventory.rows[0].schemaname === 'public' &&
      inventory.rows[0].tablename === 'chibi_profile_snapshot');
    const read = async table => {
      const { rows } = await client.query('SELECT digest, CASE WHEN octet_length(payload) <= $1 THEN payload END AS payload FROM ' + table + ' WHERE id=1', [limit]);
      ensure(rows.length === 1 && rows[0].payload);
      return rows[0];
    };
    step = 'snapshot';
    const live = await read('public.chibi_profile_snapshot');
    const { rows: [exists] } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [base]);
    let data;
    if (!exists.present) {
      step = 'database';
      await client.query('CREATE SCHEMA IF NOT EXISTS chibi_recovery');
      await client.query('CREATE TABLE ' + base + ' (LIKE public.chibi_profile_snapshot INCLUDING ALL)');
      await client.query('INSERT INTO ' + base + ' SELECT * FROM public.chibi_profile_snapshot');
      await client.query('CREATE TEMP TABLE cf_rehearsal (LIKE public.chibi_profile_snapshot INCLUDING ALL) ON COMMIT DROP');
      await client.query('INSERT INTO cf_rehearsal SELECT * FROM ' + base);
      const { rows } = await client.query('SELECT 1 FROM cf_rehearsal r JOIN public.chibi_profile_snapshot s USING(id,digest,payload,updated_at)');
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
    const failures = validate(data, owners);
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
    console.log('Duo ' + stage + ' ' + phase + (exists.present ? ' rechecked' : ' backup and restore verified') +
      ' (database, tree, epoch 1, ownership, parcels, quests, realm).');
  } catch {
    if (!committed) await client.query('ROLLBACK').catch(() => {});
    console.error('Duo recovery stopped at ' + step + '.');
    throw Error('Duo recovery unavailable');
  }
}

async function prepare(connectionString, release, owners) {
  if (!releases.has(release)) return {};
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

module.exports = { prepare, checkpoint };
