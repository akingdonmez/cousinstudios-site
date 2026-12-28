'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createGunzip } = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');

const port = 17777;
const profileHome = path.join(os.tmpdir(), 'frontier-game-profile');
const bundle = path.join(__dirname, 'world');
const entry = 'ChibiFrontierServer.x86_64';
const data = 'ChibiFrontierServer_Data/';
const required = [entry, 'UnityPlayer.so', data + 'boot.config', data + 'globalgamemanagers',
  data + 'Managed/ChibiFrontier.Runtime.dll', data + 'Managed/mscorlib.dll',
  data + 'MonoBleedingEdge/x86_64/libmonobdwgc-2.0.so'];
const partSize = 40 * 1024 * 1024;
const domain = Buffer.from('ChibiFrontier/LinuxServer/Mono/v1/' + entry);
const partName = n => 'world-' + String(n).padStart(3, '0') + '.enc';

function allowed(file) {
  if ([entry, 'UnityPlayer.so', 'libdecor-0.so.0', 'libdecor-cairo.so'].includes(file)) return true;
  const local = file.startsWith(data) ? file.slice(data.length) : file;
  if (/^MonoBleedingEdge\/(?:x86_64\/)?(?:libmonobdwgc-2\.0|libmono-native|libMonoPosixHelper|libMonoSupportW|libmono-btls-shared)\.so$/.test(local)) return true;
  if (/^MonoBleedingEdge\/etc\/mono\/(?:browscap\.ini|config|mconfig\/config\.xml|(?:2\.0|4\.0|4\.5)\/(?:DefaultWsdlHelpGenerator\.aspx|machine\.config|settings\.map|web\.config|Browsers\/Compat\.browser))$/.test(local)) return true;
  if (file === local) return false;
  if (/^(?:app\.info|boot\.config|globalgamemanagers(?:\.assets(?:\.resS)?)?|level\d+(?:\.resS)?|(?:resources|sharedassets\d+)\.assets(?:\.resS)?|(?:RuntimeInitializeOnLoads|ScriptingAssemblies)\.json)$/.test(local)) return true;
  if (/^Resources\/unity(?: default resources|_builtin_extra)$/.test(local)) return true;
  if (/^Plugins\/(?:x86_64\/)?(?:lib_burst_generated|libonigwrap|libOnigwrap)\.so$/.test(local)) return true;
  return /^Managed\/(?:Assembly-CSharp|ChibiFrontier\.Runtime|kcp2k|Mirror(?:\.Authenticators|\.BouncyCastle\.Cryptography|\.Components|\.Transports)?|Mono\.Security|mscorlib|netstandard|Newtonsoft\.Json|SimpleWebTransport|Telepathy|Microsoft\.CSharp|(?:System|Unity|UnityEngine)(?:\.[A-Za-z0-9_]+)*)\.dll$/.test(local)
    && !/(?:test|fixture|mock|secret|password|credential|debug)/i.test(local);
}

function verify(ok) {
  if (!ok) throw new Error('Invalid game server package');
}

async function decrypt(key, archive, signal) {
  verify(Buffer.isBuffer(key) && key.length === 32);
  const manifest = path.join(bundle, 'manifest.json');
  const stat = await fs.promises.lstat(manifest);
  verify(stat.isFile() && stat.size <= 2048);
  const meta = JSON.parse(await fs.promises.readFile(manifest, 'utf8'));
  verify(meta.version === 1 && meta.entry === entry && Number.isSafeInteger(meta.bytes) &&
    meta.bytes > 0 && meta.bytes <= 52 * partSize && meta.count === Math.ceil(meta.bytes / partSize));
  for (const [field, hexLength] of [[meta.nonce, 24], [meta.tag, 32], [meta.sha256, 64]]) {
    verify(typeof field === 'string' && field.length === hexLength && /^[a-f0-9]+$/.test(field));
  }
  const hash = crypto.createHash('sha256');
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(meta.nonce, 'hex'), { authTagLength: 16 });
  cipher.setAAD(domain);
  cipher.setAuthTag(Buffer.from(meta.tag, 'hex'));
  async function* parts() {
    for (let i = 0; i < meta.count; i++) {
      const file = path.join(bundle, partName(i));
      const st = await fs.promises.lstat(file);
      verify(st.isFile() && st.size === Math.min(partSize, meta.bytes - i * partSize));
      for await (const chunk of fs.createReadStream(file, { signal })) {
        hash.update(chunk);
        yield chunk;
      }
    }
    verify(hash.digest('hex') === meta.sha256);
  }
  // No archive bytes are interpreted before GCM finalization.
  await pipeline(parts(), cipher, fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
}

function textField(field) {
  const end = field.indexOf(0);
  const bytes = end < 0 ? field : field.subarray(0, end);
  verify(bytes.every(x => x >= 32 && x < 127));
  if (end >= 0) verify(field.subarray(end).every(x => !x));
  return bytes.toString('ascii');
}

function octal(field) {
  const str = field.toString('latin1').replace(/[\x00 ]+$/, '');
  verify(/^[0-7]+$/.test(str));
  return parseInt(str, 8);
}

function header(block) {
  verify(block.toString('latin1', 257, 263) === 'ustar\0' && (block[156] === 48 || block[156] === 0));
  const sum = octal(block.subarray(148, 156));
  block.fill(32, 148, 156);
  verify(sum === block.reduce((a, b) => a + b, 0));
  const prefix = textField(block.subarray(345, 500));
  const file = (prefix ? prefix + '/' : '') + textField(block.subarray(0, 100));
  verify(allowed(file) && file.split('/').every(x => x && x !== '.' && x !== '..'));
  return { file, size: octal(block.subarray(124, 136)) };
}

// Accept only regular USTAR entries. No links, PAX overrides, device nodes or ownership metadata.
async function extract(archive, dir, signal) {
  const block = Buffer.alloc(512);
  const seen = new Set();
  let used = 0, remaining = 0, padding = 0, zeroBlocks = 0, total = 0, fd;
  async function readTar(source) {
    try {
      for await (const chunk of source) {
        total += chunk.length;
        verify(total <= 4 * 1024 ** 3);
        for (let i = 0; i < chunk.length;) {
          if (remaining > 0) {
            const n = fs.writeSync(fd, chunk, i, Math.min(chunk.length - i, remaining));
            verify(n > 0);
            i += n;
            remaining -= n;
            if (!remaining) {
              fs.closeSync(fd);
              fd = undefined;
            }
          } else if (padding) {
            const n = Math.min(padding, chunk.length - i);
            verify(chunk.subarray(i, i + n).every(x => !x));
            padding -= n;
            i += n;
          } else {
            const n = chunk.copy(block, used, i, Math.min(chunk.length, i + 512 - used));
            i += n;
            used += n;
            if (used !== 512) continue;
            used = 0;
            if (block.every(x => !x)) { zeroBlocks++; continue; }
            verify(zeroBlocks === 0 && seen.size < 4096);
            const { file, size } = header(block);
            verify(!seen.has(file));
            seen.add(file);
            const dest = path.join(dir, file);
            fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
            fd = fs.openSync(dest, 'wx', 0o600);
            remaining = size;
            padding = (512 - size % 512) % 512;
            if (!size) { fs.closeSync(fd); fd = undefined; }
          }
        }
      }
      verify(!remaining && !padding && !used && zeroBlocks >= 2 && required.every(file => seen.has(file)));
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  await pipeline(fs.createReadStream(archive), createGunzip({ chunkSize: 65536 }), readTar, { signal });
}

function listening(targetPort = port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(750, () => done(false));
    socket.once('error', () => done(false));
    socket.once('connect', () => done(true));
  });
}

let current = null;

async function launch(run, key) {
  const { signal } = run.controller;
  run.dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'frontier-run-'));
  const archive = path.join(run.dir, 'game.tar.gz');
  await decrypt(key, archive, signal);
  await extract(archive, run.dir, signal);
  await fs.promises.unlink(archive);
  const executable = path.join(run.dir, entry);
  await fs.promises.chmod(executable, 0o700);
  const config = path.join(profileHome, '.config');
  await fs.promises.mkdir(profileHome, { recursive: true, mode: 0o700 });
  verify((await fs.promises.lstat(profileHome)).isDirectory());
  await fs.promises.mkdir(path.join(config, 'unity3d'), { recursive: true, mode: 0o700 });
  if (await listening()) throw new Error('Game port is busy');
  signal.throwIfAborted();
  const child = run.child = spawn(executable, [
    '-batchmode', '-nographics', '-server', '-port', String(port), '-maxPlayers', '2', '-logFile', '/dev/null',
  ], {
    cwd: run.dir, stdio: 'ignore', shell: false,
    env: { HOME: profileHome, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: path.join(run.dir, '.cache'),
      TMPDIR: run.dir, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LD_LIBRARY_PATH: run.dir },
  });
  child.on('error', () => { run.started = false; });
  run.closed = new Promise(resolve => child.once('close', () => {
    run.exited = true;
    run.started = false;
    resolve();
    if (run === current) void stop().catch(() => {});
  }));
  const deadline = Date.now() + 90000;
  while (!run.exited && Date.now() < deadline) {
    signal.throwIfAborted();
    if (await listening() && !run.exited && !signal.aborted) {
      run.started = true;
      return true;
    }
    await delay(300, undefined, { signal });
  }
  throw new Error('Game server not listening');
}

async function start(keyBuffer) {
  if (current) {
    if (current.shutdown) throw new Error('Game server is stopping');
    return current.launching;
  }
  if (!fs.existsSync(bundle)) return false;
  verify(fs.lstatSync(bundle).isDirectory());
  const run = current = { controller: new AbortController(), started: false };
  run.launching = launch(run, keyBuffer);
  try { return await run.launching; }
  catch (err) {
    if (current === run) await stop();
    throw err;
  }
}

function isRunning(run = current) {
  return run?.started === true && !run.exited && !run.controller.signal.aborted;
}

// The process can outlive its Mirror listener. Share concurrent probes only,
// never a previous result. Shutdown must win even over a successful connect.
async function isReady(run = current, targetPort = port) {
  if (!isRunning(run)) return false;
  run.probe ??= listening(targetPort).finally(() => { run.probe = null; });
  return await run.probe && isRunning(run);
}

async function stop() {
  const run = current;
  if (!run) return;
  if (run.shutdown) return run.shutdown;
  run.started = false;
  run.controller.abort();
  run.shutdown = (async () => {
    try {
      await run.launching.catch(() => {});
      if (run.child && !run.exited) {
        run.child.kill('SIGTERM');
        const timer = setTimeout(() => { if (!run.exited) run.child.kill('SIGKILL'); }, 10000);
        try { await run.closed; } finally { clearTimeout(timer); }
      }
      if (run.dir) await fs.promises.rm(run.dir, { recursive: true, force: true });
    } finally {
      if (current === run) current = null;
    }
  })();
  return run.shutdown;
}

module.exports = { start, stop, isRunning, isReady, port, profileHome };
