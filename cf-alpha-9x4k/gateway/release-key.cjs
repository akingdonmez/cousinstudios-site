'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { constants, createPrivateKey, privateDecrypt, createDecipheriv, createHash } = require('node:crypto');
const { createGunzip } = require('node:zlib');
const { pipeline } = require('node:stream/promises');

function check(value) {
  if (!value) throw new Error('Invalid release');
}

function base64(value, length) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 8192);
  const bytes = Buffer.from(value, 'base64');
  check(bytes.toString('base64') === value && (!length || bytes.length === length));
  return bytes;
}

function unwrap(encoded, wrappedKey) {
  const ciphertext = base64(wrappedKey, 384);
  const der = base64(encoded);
  try {
    const key = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' });
    check(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength === 3072);
    const result = privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, ciphertext);
    check(result.length === 32);
    return result;
  } finally {
    der.fill(0);
  }
}

function decoder(key, nonce, tag, aad) {
  const cipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  cipher.setAuthTag(tag);
  return cipher;
}

// Validate one encrypted asset at a time. No plaintext is served or cached here.
async function verifyAsset(source, name, key) {
  async function* decoded() {
    const header = Buffer.alloc(28);
    let used = 0, cipher;
    for await (let chunk of source) {
      if (!cipher) {
        const n = chunk.copy(header, used, 0, 28 - used);
        used += n;
        if (used < 28) continue;
        cipher = decoder(key, header.subarray(0, 12), header.subarray(12), name);
        chunk = chunk.subarray(n);
      }
      if (chunk.length) yield cipher.update(chunk);
    }
    check(cipher);
    yield cipher.final();
  }
  await pipeline(decoded(), createGunzip(), async source => {
    let total = 0;
    for await (const chunk of source) {
      total += chunk.length;
      check(total <= 512 * 1024 ** 2);
    }
    check(total > 0);
  });
}

// Match world.cjs before the HTTP health check allows the previous writer to retire.
// Only authenticate the compressed archive here. Unity extraction follows the DB handover.
async function verifyWorld(meta, read, key) {
  const partSize = 40 * 1024 * 1024;
  check(meta.version === 1 && meta.entry === 'ChibiFrontierServer.x86_64');
  check(Number.isSafeInteger(meta.bytes) && meta.bytes > 0 && meta.bytes <= partSize * 52 &&
    meta.count === Math.ceil(meta.bytes / partSize));
  check(typeof meta.nonce === 'string' && /^[a-f0-9]{24}$/.test(meta.nonce));
  check(typeof meta.tag === 'string' && /^[a-f0-9]{32}$/.test(meta.tag));
  const cipher = decoder(key, Buffer.from(meta.nonce, 'hex'), Buffer.from(meta.tag, 'hex'),
    'ChibiFrontier/LinuxServer/Mono/v1/' + meta.entry);
  const hash = createHash('sha256');
  for (let i = 0; i < meta.count; i++) {
    const expected = Math.min(partSize, meta.bytes - i * partSize);
    let size = 0;
    for await (const chunk of read('world/world-' + String(i).padStart(3, '0') + '.enc')) {
      size += chunk.length;
      check(size <= expected);
      hash.update(chunk);
      cipher.update(chunk);
    }
    check(size === expected);
  }
  cipher.final();
  check(hash.digest('hex') === meta.sha256);
}

const localStream = file => fs.createReadStream(path.join(__dirname, file));

async function prepareRelease(env, names, read = localStream) {
  let releaseKey, identityKey;
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of read('world/manifest.json')) {
      length += chunk.length;
      check(length <= 2048);
      chunks.push(chunk);
    }
    const meta = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    identityKey = base64(env.BUNDLE_KEY, 32);
    releaseKey = unwrap(env.CHIBI_RELEASE_PRIVATE_KEY, meta.wrappedKey);
    check(!identityKey.equals(releaseKey));
    await verifyWorld(meta, read, releaseKey);
    for (const name of names) await verifyAsset(read('bundle/' + name + '.enc'), name, releaseKey);
    const sourceCommit = typeof meta.sourceCommit === 'string' && /^[0-9a-f]{40}$/.test(meta.sourceCommit)
      ? meta.sourceCommit : null;
    return { identityKey, releaseKey, sourceCommit };
  } catch {
    identityKey?.fill(0);
    releaseKey?.fill(0);
    throw new Error('Release verification failed.');
  }
}

module.exports = { prepareRelease };
