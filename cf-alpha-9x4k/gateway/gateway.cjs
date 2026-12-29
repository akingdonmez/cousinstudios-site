'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash, createHmac, createDecipheriv } = require('node:crypto');
const gunzip = require('node:util').promisify(require('node:zlib').gunzip);
const world = require('./world.cjs');
const storage = require('./storage.cjs');
const { prepareRelease } = require('./release-key.cjs');
let saves;
const online = async () => Boolean(saves?.healthy() && await world.isReady() && saves.healthy());

// Refuse new entries immediately on a missed probe. Give a live process time
// to reopen Mirror, but never wait for a lost storage lease or an exited child.
function createWatchdog(store, game, shutdown) {
  let misses = 0;
  return async () => {
    if (store.shouldStop() || !game.isRunning()) return shutdown(1);
    if (await game.isReady()) misses = 0;
    else if (++misses >= 10) return shutdown(1);
  };
}

const files = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['manifest.json', 'application/manifest+json'],
  ['Build/ui-web.data', 'application/octet-stream'],
  ['Build/ui-web.wasm', 'application/wasm'],
  ['Build/ui-web.framework.js', 'text/javascript; charset=utf-8'],
  ['Build/ui-web.loader.js', 'text/javascript; charset=utf-8']
]);
const token = () => randomBytes(32).toString('base64url');
const sessionSeconds = 8 * 60 * 60;
const cookieName = '__Host-Frontier';
const flowName = '__Host-FrontierFlow';
const gamePath = '/play/online/';
const entryPaths = new Set(['/play', '/play/', '/play/index.html', '/play/online', gamePath, gamePath + 'index.html']);
const signOut = '<form method="post" action="/logout"><button type="submit">Çıkış yap</button></form>';
function cookie(name, value, seconds) {
  return name + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + seconds;
}
function readCookie(req, name) {
  return (req.headers.cookie || '').split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}
// Keep identity as the fallback unless explicitly excluded. A named coding
// overrides the wildcard, even when the named quality is zero.
function assetEncoding(header = '') {
  const weights = new Map();
  for (const item of header.split(',')) {
    const [name, ...params] = item.trim().toLowerCase().split(';');
    const coding = name.trim();
    if (!['gzip', 'x-gzip', 'identity', '*'].includes(coding)) continue;
    const q = params.join(';').trim().match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/);
    const weight = params.length ? Number(q?.[1] ?? 0) : 1;
    const key = coding === 'x-gzip' ? 'gzip' : coding;
    weights.set(key, Math.min(weights.get(key) ?? 1, weight));
  }
  const gzip = weights.get('gzip') ?? weights.get('*') ?? 0;
  const identity = weights.get('identity');
  if (gzip > 0 && gzip >= (identity ?? 0)) return 'gzip';
  if (identity === 0 || identity === undefined && weights.get('*') === 0) return null;
  return 'identity';
}
function openAsset(name, key) {
  if (!files.has(name)) throw new Error('Unexpected asset');
  const data = fs.readFileSync(path.join(__dirname, 'bundle', name + '.enc'));
  const decoder = createDecipheriv('aes-256-gcm', key, data.subarray(0,12), { authTagLength: 16 });
  decoder.setAuthTag(data.subarray(12,28));
  decoder.setAAD(Buffer.from(name, 'utf8'));
  return Buffer.concat([decoder.update(data.subarray(28)), decoder.final()]);
}
const pageHead = `<!DOCTYPE html><html lang="tr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>Chibi Frontier Survival</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;
  background:radial-gradient(ellipse at 50% 0,#193551,transparent 75%),#0e1d30;
  color:#fff7e4;font:1.125rem/1.5 system-ui,sans-serif;
  padding:calc(16px + env(safe-area-inset-top,0px)) calc(18px + env(safe-area-inset-right,0px))
          calc(16px + env(safe-area-inset-bottom,0px)) calc(18px + env(safe-area-inset-left,0px))}
main{margin:auto;min-width:0;width:min(100%,26rem);text-align:center;overflow-wrap:anywhere}
h1{margin:0;font:700 2rem/1.12 Georgia,serif;text-wrap:balance}
p{color:#d8e5f3;margin:1em 0 1.25em;text-wrap:pretty}
a,button{display:inline-flex;align-items:center;justify-content:center;max-width:100%;min-height:48px;
  border:0;border-radius:12px;padding:.65em 1em;color:#102135;background:#ffce72;
  font:inherit;line-height:1.3;font-weight:700;text-decoration:none;cursor:pointer}
form{margin-top:10px}
button{background:transparent;color:#d8e5f3;font-size:1rem;text-decoration:underline;text-underline-offset:.25em}
:focus-visible{outline:3px solid #fff;outline-offset:4px}
small{display:grid;color:#bdcee2;margin-top:12px;font-size:.95rem}
small span,small::before{grid-area:1/1}
small::before{content:attr(data-auto);visibility:hidden}
@media(max-height:420px){h1{font-size:1.625rem}p{margin:.65em 0}form,small{margin-top:6px}}
</style><main><h1>Chibi Frontier Survival</h1>`;
function page(res, status, message, button = '') {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pageHead + '<p>' + message + '</p>' + button + '</main></html>');
}
function redirect(res, target, cookies = []) {
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.writeHead(303, { Location: target });
  res.end();
}
function retryLogin(res, message) {
  return page(res, 403, message, '<a href="/login">Başka hesap seç</a>');
}
function signedPage(res, message, button, after = '') {
  // no-referrer can turn a form POST's Origin into "null". Keep the strict
  // logout check and allow referrers only on the same origin for these pages.
  res.setHeader('Referrer-Policy', 'same-origin');
  return page(res, 200, message, button + signOut + after);
}
// Keep one navigation at a time. A header refresh cannot be suspended when
// someone tabs to logout or starts a form submission on a slow connection.
const retryScript = `<small role="status" data-auto="Hazır olduğunda oyun otomatik başlayacak."><span>Kontrol etmek için “Tekrar dene”yi seç.</span></small>
<script>
(() => {
  const status = document.querySelector('small span');
  const retry = document.querySelector('a');
  let timer, leaving = false;
  function canRetry() {
    if (leaving || document.hidden) return false;
    const paused = document.activeElement?.matches('a,button');
    const message = !navigator.onLine ? 'Bağlantı bekleniyor.' :
      paused ? 'Otomatik kontrol duraklatıldı.' : status.parentElement.dataset.auto;
    if (status.textContent !== message) status.textContent = message;
    return navigator.onLine && !paused;
  }
  function schedule() {
    clearTimeout(timer);
    if (canRetry()) timer = setTimeout(() => {
      if (canRetry()) location.replace(retry.href);
    }, 3000);
  }
  addEventListener('online', schedule);
  addEventListener('offline', schedule);
  function leave() { leaving = true; clearTimeout(timer); }
  document.addEventListener('focusin', schedule);
  document.addEventListener('focusout', schedule);
  document.addEventListener('visibilitychange', schedule);
  document.addEventListener('pointerdown', () => clearTimeout(timer));
  document.addEventListener('pointerup', schedule);
  document.addEventListener('pointercancel', schedule);
  document.addEventListener('submit', leave);
  retry.addEventListener('click', event => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) leave();
  });
  addEventListener('pagehide', leave);
  addEventListener('pageshow', () => { leaving = false; schedule(); });
  schedule();
})();
</script>`;
function waiting(res) {
  return signedPage(res, 'Dünya hazırlanıyor. İlk açılış biraz sürebilir.',
    '<a href="' + gamePath + '">Tekrar dene</a>', retryScript);
}
function fail(socket, status = '403 Forbidden') {
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

// Mirror accepts browser WebSockets at /. Only the fixed in-container address is reachable.
// No browser cookie, HTTP forwarding header, user-provided URL or arbitrary subprotocol
// is sent to the native server.
function connectGame(req, socket, head, session) {
  const wsKey = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || req.headers['sec-websocket-version'] !== '13' ||
      !/^[a-zA-Z0-9+/]{22}==$/.test(wsKey || '') || session.socket) return fail(socket);
  session.socket = socket;
  const upstream = http.request({
    host: '127.0.0.1', port: world.port, path: '/', method: 'GET', agent: false,
    headers: { 'X-Chibi-Player': session.player, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': wsKey }
  });
  let peer;
  const close = () => {
    if (session.socket === socket) session.socket = undefined;
    socket.destroy();
    if (peer) peer.destroy();
    upstream.destroy();
  };
  socket.on('error', close).on('close', close);
  upstream.setTimeout(6000, close).once('error', close).once('response', close);
  upstream.once('upgrade', (reply, stream, extra) => {
    peer = stream;
    const accept = reply.headers['sec-websocket-accept'];
    if (reply.statusCode !== 101 || !/^[a-zA-Z0-9+/]{27}=$/.test(accept || '') || socket.destroyed) return close();
    stream.setTimeout(0);
    stream.on('error', close).on('close', close);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    if (extra.length) socket.write(extra);
    if (head.length) stream.write(head);
    socket.pipe(stream).pipe(socket);
  });
  upstream.end();
}

function loadRelease(env, read) {
  return prepareRelease(env, files.keys(), read);
}

function playerId(identityKey, user) {
  return createHmac('sha256', identityKey).update('Chibi Frontier avatar v1/' + user).digest('hex');
}

function createGateway(config, request = fetch, runtime = {}) {
  const isOnline = runtime.online ?? online;
  const readAsset = runtime.openAsset ?? openAsset;
  const unpack = runtime.gunzip ?? gunzip;
  const { origin, clientId, clientSecret, identityKey, releaseKey, users } = config;
  const sessions = new Map();
  const signins = new Map();
  // Share only concurrent inflations of the same authenticated asset.
  const inflating = new Map();
  const callback = origin + '/github/callback';
  const ready = !!(clientId && clientSecret && users.size === 2 &&
    Buffer.isBuffer(identityKey) && identityKey.length === 32 &&
    Buffer.isBuffer(releaseKey) && releaseKey.length === 32 && !releaseKey.equals(identityKey));
  const trustedHost = req => 'https://' + req.headers.host === origin;
  function revoke(id) {
    sessions.get(id)?.socket?.destroy();
    sessions.delete(id);
  }
  function authenticated(req) {
    const id = readCookie(req, cookieName);
    const found = sessions.get(id);
    if (!found || found.until <= Date.now() || !users.has(found.user)) return null;
    return found;
  }
  function prune() {
    for (const [id, flow] of signins) if (flow.until <= Date.now()) signins.delete(id);
    for (const [id, session] of sessions) if (session.until <= Date.now()) revoke(id);
  }
  const cleanup = setInterval(prune, 30000);
  cleanup.unref();

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag','noindex, nofollow, noarchive');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; img-src 'self' data: blob:; connect-src 'self' " + origin.replace('https:', 'wss:') + " blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    if (req.url === '/healthz') { res.writeHead(200); return res.end('ok'); }
    if (!trustedHost(req) || !req.url.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(400); return res.end();
    }
    const url = new URL(req.url, origin);
    if (req.method === 'POST' && req.headers.origin === origin && url.pathname === '/logout') {
      revoke(readCookie(req, cookieName));
      return redirect(res, '/', [cookie(cookieName, '', 0)]);
    }
    if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405); return res.end(); }
    if (!ready) return page(res, 503, 'Özel giriş hazırlanıyor. Oyun henüz açılmadı.');
    if (url.pathname === '/login') {
      prune();
      if (signins.size >= 256) return page(res, 429, 'Biraz sonra tekrar dene.');
      const state = token(), verifier = token(), flowId = token();
      signins.set(flowId, { state, verifier, until: Date.now() + 600000 });
      // GitHub's session survives a Chibi logout or a rejected account.
      const query = new URLSearchParams({ client_id: clientId, redirect_uri: callback, state, allow_signup: 'false', prompt: 'select_account',
        code_challenge_method:'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
      return redirect(res, 'https://github.com/login/oauth/authorize?' + query, [cookie(flowName, flowId, 600)]);
    }
    if (url.pathname === '/github/callback') {
      const id = readCookie(req, flowName);
      const flow = signins.get(id);
      signins.delete(id);
      res.setHeader('Set-Cookie', cookie(flowName, '', 0));
      const code = url.searchParams.get('code');
      if (!code || !flow || flow.until <= Date.now() || flow.state !== url.searchParams.get('state')) {
        return retryLogin(res, 'Giriş tamamlanamadı. GitHub hesabını tekrar seç.');
      }
      const exchange = await request('https://github.com/login/oauth/access_token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { Accept: 'application/json' },
        body: new URLSearchParams({client_id: clientId, client_secret: clientSecret, redirect_uri: callback,
          code, code_verifier: flow.verifier})
      });
      const access = exchange.ok && (await exchange.json()).access_token;
      if (!access) return retryLogin(res, 'GitHub oturumu doğrulanamadı.');
      const me = await request('https://api.github.com/user', {
        redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { 'User-Agent':'Chibi-Preview', Accept:'application/vnd.github+json', Authorization:'Bearer ' + access }
      });
      if (!me.ok) return retryLogin(res, 'GitHub hesabı doğrulanamadı.');
      const user = String((await me.json()).id);
      if (!users.has(user)) return retryLogin(res, 'Bu hesap davetli değil. Davet aldığın GitHub hesabıyla giriş yap.');
      for (const [sessionId, old] of sessions) if (old.user === user) revoke(sessionId);
      const sessionId = token();
      const player = playerId(identityKey, user);
      sessions.set(sessionId, {user, player, until: Date.now() + sessionSeconds * 1000});
      return redirect(res, gamePath, [cookie(flowName, '', 0), cookie(cookieName, sessionId, sessionSeconds)]);
    }
    const session = authenticated(req);
    if (url.pathname === '/') {
      if (!session) return page(res, 200, 'Yalnızca davetli oyuncular katılabilir.', '<a href="/login">GitHub ile giriş yap</a>');
      const available = await isOnline();
      if (authenticated(req) !== session) return redirect(res, '/');
      if (!available) return waiting(res);
      return signedPage(res, 'Ortak dünya hazır.', '<a href="' + gamePath + '">Oyunu aç</a>');
    }
    const entry = entryPaths.has(url.pathname);
    // A deploy invalidates in-memory browser sessions. Give navigations a way to sign in again.
    if (!session && entry && req.headers.accept?.includes('text/html')) return redirect(res, '/');
    if (!session) {res.writeHead(403); return res.end();}
    if (entry && url.pathname !== gamePath) return redirect(res, gamePath);
    const name = entry ? 'index.html' : url.pathname.startsWith(gamePath) && url.pathname.slice(gamePath.length);
    if (!files.has(name)) {res.writeHead(404); return res.end();}
    const available = await isOnline();
    if (authenticated(req) !== session) { res.writeHead(403); return res.end(); }
    if (!available) {
      if (entry) return waiting(res);
      res.writeHead(503, { 'Retry-After': '3' });
      return res.end();
    }
    const encoding = assetEncoding(req.headers['accept-encoding']);
    if (!encoding) {
      res.writeHead(406, { Vary: 'Accept-Encoding' });
      return res.end();
    }
    const headers = { 'Content-Type': files.get(name), Vary: 'Accept-Encoding' };
    let data;
    if (encoding === 'gzip') {
      headers['Content-Encoding'] = 'gzip';
      data = readAsset(name, releaseKey);
    } else {
      if (!inflating.has(name)) {
        inflating.set(name, unpack(readAsset(name, releaseKey)).finally(() => inflating.delete(name)));
      }
      data = await inflating.get(name);
      if (res.destroyed) return;
      if (authenticated(req) !== session) { res.writeHead(403); return res.end(); }
    }
    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  const server = http.createServer((req, res) => {
    handle(req,res).catch(() => {
      if (res.headersSent) return res.destroy();
      page(res, 502, 'Bağlantı kurulamadı.', '<a href="/">Tekrar dene</a>');
    });
  });
  async function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const session = authenticated(req);
    if (!ready || !session || req.method !== 'GET' || !trustedHost(req) || req.url !== '/' || req.headers.origin !== origin)
      return fail(socket);
    const available = await isOnline();
    if (socket.destroyed) return;
    if (authenticated(req) !== session) return fail(socket);
    if (!available) return fail(socket, '503 Service Unavailable');
    connectGame(req, socket, head, session);
  }
  server.on('upgrade', (req, socket, head) => {
    upgrade(req, socket, head).catch(() => socket.destroy());
  });
  server.on('close', () => clearInterval(cleanup));
  return server;
}

async function main() {
  const env = process.env;
  const origin = env.RENDER_EXTERNAL_URL;
  if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin || '')) throw Error('Missing preview origin');
  const users = new Set((env.PLAYER_IDS || '').split(',').filter(s => /^[1-9][0-9]+$/.test(s)));
  if (!env.DATABASE_URL) throw Error('Storage missing');
  const { identityKey, releaseKey, sourceCommit } = await loadRelease(env);
  if (sourceCommit) console.log('Release source commit ' + sourceCommit);
  if (!env.GH_CLIENT_ID || !env.GH_CLIENT_SECRET || users.size !== 2 || !sourceCommit)
    throw Error('Duo access configuration missing');
  const owners = new Set(Array.from(users, user =>
    createHash('sha256').update(playerId(identityKey, user)).digest('hex').slice(0, 32)));
  const recovery = await require('./recovery.cjs').prepare(env.DATABASE_URL, sourceCommit, owners);
  const server = createGateway({ origin, clientId: env.GH_CLIENT_ID, clientSecret: env.GH_CLIENT_SECRET,
    users, identityKey, releaseKey });
  server.listen(Number(env.PORT) || 10000, '0.0.0.0');
  let stopping = false;
  async function shutdown(code) {
    if (stopping) return;
    stopping = true;
    server.close();
    try { await world.stop(); }
    finally {
      try { if (saves) await saves.stop(); }
      catch { console.error('Could not flush game saves.'); code = 1; }
      process.exit(code);
    }
  }
  async function boot() {
    saves = await storage.open(world.profileHome, env.DATABASE_URL, recovery);
    if (stopping) return;
    console.log('Save storage ready.');
    if (!await world.start(releaseKey)) throw Error('No server');
    console.log('Private world ready.');
    const check = createWatchdog(saves, world, shutdown);
    setInterval(() => { check().catch(() => shutdown(1)); }, 3000).unref();
  }
  boot().catch(() => { console.error('Private world unavailable.'); void shutdown(1); });
  process.on('SIGTERM', () => void shutdown(0));
}
if (require.main === module) main().catch(() => {
  console.error('Gateway configuration or release invalid.');
  process.exitCode = 1;
});
module.exports = { createGateway, createWatchdog, openAsset, loadRelease, playerId };
