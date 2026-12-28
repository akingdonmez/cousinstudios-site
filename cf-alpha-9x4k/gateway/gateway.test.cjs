'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {randomBytes, generateKeyPairSync, publicEncrypt, createCipheriv, createHash, createHmac} = require('node:crypto');
const {gzipSync, gunzipSync} = require('node:zlib');
const {createGateway, createWatchdog, loadRelease, playerId} = require('./gateway.cjs');
const world = require('./world.cjs');
const {once} = require('node:events');

async function fixture(t, enabled=true, online, gunzip) {
  const origin = 'https://preview.test';
  let user = '1', calls = 0, live = false;
  const assets = [];
  const identityKey = randomBytes(32), releaseKey = randomBytes(32);
  const server = createGateway({ origin, clientId:'test', clientSecret:enabled?'test':null,
    users:new Set(['1','2']),identityKey,releaseKey }, async(url, opts) => {
      calls++;
      if (url === 'https://github.com/login/oauth/access_token') {
        assert.equal(opts.body.get('code_verifier').length,43);
        return Response.json({access_token:'test'});
      }
      assert.equal(url, 'https://api.github.com/user');
      return Response.json({id:user});
    }, {
      online: online ?? (() => live),
      gunzip,
      openAsset(name, key) {
        assert.ok(key === releaseKey);
        assets.push(name);
        return gzipSync('asset ' + name);
      },
    });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  function get(path, cookie='', headers={}, method='GET') {
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1', port:server.address().port,path,method,
        headers:{host:'preview.test',cookie,...headers}}, res=>{
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end',()=>{
            res.bytes = Buffer.concat(chunks);
            res.body = res.bytes.toString('utf8');
            resolve(res);
          });
      });
      req.on('error',reject);
      req.once('upgrade',(res,socket)=>{ socket.destroy(); resolve(res); });
      req.end();
    });
  }
  async function start(path='/login'){
    const login=await get(path);
    assert.equal(login.statusCode,303);
    const redirect = new URL(login.headers.location);
    assert.equal(redirect.origin,'https://github.com');
    assert.equal(redirect.pathname,'/login/oauth/authorize');
    assert.equal(redirect.searchParams.get('prompt'),'select_account');
    assert.equal(redirect.searchParams.get('allow_signup'),'false');
    assert.equal(redirect.searchParams.get('code_challenge_method'),'S256');
    assert.equal(redirect.searchParams.get('scope'),null);
    return [ '/github/callback?code=test&state='+redirect.searchParams.get('state'), login.headers['set-cookie'][0].split(';')[0]];
  }
  return {get,start,setUser:id=>{user=id;},calls:()=>calls,assets,setLive:value=>{live=value;}};
}
test('asset encoding honors exclusions, quality, wildcards and HEAD metadata', async t => {
  const f = await fixture(t);
  const session = (await f.get(...await f.start())).headers['set-cookie'][1].split(';')[0];
  f.setLive(true);
  const path = '/play/online/Build/ui-web.wasm';
  for (const [value, gzip] of [
    ['gzip;q=0', false], ['br, gzip;q=0.000, *;q=1', false], ['x-not-gzip', false],
    ['gzip;q=0.1, identity;q=0.8', false], ['br', false], ['', false], [undefined, false],
    ['gzip', true], ['br, GZip ; Q=0.7', true], ['*;q=0.5', true],
    ['identity;q=0, gzip;q=0.1', true], ['*;q=0, identity', false],
  ]) {
    const headers = value === undefined ? {} : {'Accept-Encoding': value};
    const get = await f.get(path, session, headers);
    const head = await f.get(path, session, headers, 'HEAD');
    for (const res of [get, head]) {
      assert.equal(res.statusCode, 200, value);
      assert.equal(res.headers['content-encoding'], gzip ? 'gzip' : undefined, value);
      assert.equal(Number(res.headers['content-length']), get.bytes.length);
      assert.equal(res.headers['content-type'], 'application/wasm');
      assert.equal(res.headers.vary, 'Accept-Encoding');
      assert.equal(res.headers['cache-control'], 'private, no-store');
    }
    assert.equal(head.bytes.length, 0);
    assert.equal((gzip ? gunzipSync(get.bytes) : get.bytes).toString(), 'asset Build/ui-web.wasm');
  }
});

test('asset encoding negotiation follows access and readiness, before opening a file', async t => {
  const f = await fixture(t);
  const login = async () => (await f.get(...await f.start())).headers['set-cookie'][1].split(';')[0];
  const old = await login(), session = await login();
  const path = '/play/online/Build/ui-web.data';
  for (const method of ['HEAD','GET']) {
    f.setLive(false);
    const get = (cookie, value = '*;q=0') => f.get(path, cookie, {'Accept-Encoding':value}, method);
    assert.equal((await get('')).statusCode, 403);
    assert.equal((await get(old)).statusCode, 403);
    assert.equal((await get(session)).statusCode, 503);
    f.setLive(true);
    for (const value of ['*;q=0', 'gzip;q=0, identity;q=0', 'br, identity;q=0']) {
      const res = await get(session, value);
      assert.equal(res.statusCode, 406);
      assert.equal(res.headers.vary, 'Accept-Encoding');
      assert.equal(res.bytes.length, 0);
    }
  }
  assert.deepEqual(f.assets, []);
});

test('asset encoding rechecks logout after inflation and never caches the reply', {timeout: 5000}, async t => {
  const began = Promise.withResolvers(), resume = Promise.withResolvers();
  const f = await fixture(t, true, () => true, async bytes => {
    began.resolve();
    await resume.promise;
    return gunzipSync(bytes);
  });
  const login = async () => (await f.get(...await f.start())).headers['set-cookie'][1].split(';')[0];
  const path = '/play/online/Build/ui-web.data';
  const first = await login();
  const pending = f.get(path, first);
  await began.promise;
  await f.get('/logout', first, {origin:'https://preview.test'}, 'POST');
  resume.resolve();
  const denied = await pending;
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.bytes.length, 0);
  assert.equal((await f.get(path, await login())).body, 'asset Build/ui-web.data');
  assert.deepEqual(f.assets, ['Build/ui-web.data','Build/ui-web.data']);
});

test('unconfigured instance remains closed',async t=>{
  const {get}=await fixture(t,false);
  assert.equal((await get('/healthz')).statusCode,200);
  assert.equal((await get('/login')).statusCode,503);
  assert.equal((await get('/play/')).statusCode,503);
});

// Synthetic releases use in-memory keys and never access deployment files.
function fakeRelease({publicKey,privateKey},identityKey) {
  const releaseKey = randomBytes(32);
  const wrap = bytes => publicEncrypt({key:publicKey,oaepHash:'sha256'},bytes).toString('base64');
  const env = {BUNDLE_KEY:identityKey.toString('base64'),
    CHIBI_RELEASE_PRIVATE_KEY:privateKey.export({type:'pkcs8',format:'der'}).toString('base64')};
  const content = new Map();
  function encrypt(aad) {
    const nonce = randomBytes(12);
    const aes = createCipheriv('aes-256-gcm', releaseKey, nonce);
    aes.setAAD(Buffer.from(aad));
    const data = Buffer.concat([aes.update(gzipSync(Buffer.from('demo'))),aes.final()]);
    return {nonce,tag:aes.getAuthTag(),data};
  }
  const entry = 'ChibiFrontierServer.x86_64';
  const world = encrypt('ChibiFrontier/LinuxServer/Mono/v1/' + entry);
  const meta = {version:1,entry,count:1,bytes:world.data.length,
    tag:world.tag.toString('hex'),nonce:world.nonce.toString('hex'),
    sha256:createHash('sha256').update(world.data).digest('hex'),
    wrappedKey:wrap(releaseKey),sourceCommit:'b'.repeat(40)};
  content.set('world/world-000.enc',world.data);
  for (const name of ['index.html','manifest.json','Build/ui-web.data','Build/ui-web.wasm',
    'Build/ui-web.framework.js','Build/ui-web.loader.js']) {
    const {nonce,tag,data} = encrypt(name);
    content.set('bundle/'+name+'.enc', Buffer.concat([nonce,tag,data]));
  }
  function* read(name) {
    const data = name === 'world/manifest.json' ? Buffer.from(JSON.stringify(meta)) : content.get(name);
    if (!data) throw new Error('Missing fixture');
    for (let p=0;p<data.length;p+=11) yield data.subarray(p,p+11);
  }
  return {env,meta,releaseKey,wrap,content,load:()=>loadRelease(env,read)};
}

test('release key rotation preserves the original GitHub player ID and invalid packages fail closed', async () => {
  const pair = generateKeyPairSync('rsa',{modulusLength:3072});
  const identity = randomBytes(32);
  const a = fakeRelease(pair,identity), b = fakeRelease(pair,identity);
  const first = await a.load(), next = await b.load();
  assert.ok(first.releaseKey.equals(a.releaseKey) && next.releaseKey.equals(b.releaseKey));
  assert.ok(!first.releaseKey.equals(next.releaseKey));
  assert.equal(first.sourceCommit,a.meta.sourceCommit);
  const original = createHmac('sha256',identity).update('Chibi Frontier avatar v1/42').digest('hex');
  assert.equal(playerId(first.identityKey,'42'),original);
  assert.equal(playerId(next.identityKey,'42'),original);
  const invalid = {message:'Release verification failed.'};
  const rejectValues = async (obj,field,values) => {
    const saved = obj[field];
    for (const value of values) {
      obj[field] = value;
      await assert.rejects(a.load(),invalid);
    }
    obj[field] = saved;
  };
  await rejectValues(a.env,'CHIBI_RELEASE_PRIVATE_KEY',[undefined,'not-pkcs8','dGVzdA==']);
  const wrongPair = generateKeyPairSync('rsa',{modulusLength:3072});
  await rejectValues(a.env,'CHIBI_RELEASE_PRIVATE_KEY',[
    wrongPair.privateKey.export({type:'pkcs8',format:'der'}).toString('base64')
  ]);
  await rejectValues(a.env,'BUNDLE_KEY',[undefined,'invalid',a.releaseKey.toString('base64')]);
  await rejectValues(a.meta,'wrappedKey',[undefined,'',a.meta.wrappedKey+' ',a.wrap(randomBytes(31)),b.meta.wrappedKey]);
  await rejectValues(a.meta,'sha256',['0'.repeat(64)]);
  await rejectValues(a.meta,'tag',[b.meta.tag]);
  const wrongSize = fakeRelease(generateKeyPairSync('rsa',{modulusLength:2048}),identity);
  await assert.rejects(wrongSize.load(),invalid);
  for (const [name, bytes] of a.content) {
    bytes[bytes.length-1] ^= 1;
    await assert.rejects(a.load(),invalid,name);
    bytes[bytes.length-1] ^= 1;
  }
  a.content.set('bundle/index.html.enc',a.content.get('bundle/manifest.json.enc'));
  await assert.rejects(a.load(),invalid);
  a.content.delete('bundle/index.html.enc');
  await assert.rejects(a.load(),invalid);
});
test('assets and socket require a verified user',async t=>{
  const {get}=await fixture(t);
  for(const path of ['/play/','/play/online/','/play/Build/ui-web.wasm','/world/world-001.enc'])
    assert.equal((await get(path)).statusCode,403);
  assert.equal((await get('/','',{Upgrade:'websocket',Connection:'Upgrade',origin:'https://preview.test'})).statusCode,403);
});
test('cold start waits for both storage and Unity, then opens only the online entry',async t=>{
  const f=await fixture(t);
  const callback=await f.get(...await f.start());
  assert.equal(callback.statusCode,303);
  assert.equal(callback.headers.location,'/play/online/');
  const session=callback.headers['set-cookie'][1].split(';')[0];
  for (const path of ['/',callback.headers.location]) {
    const wait=await f.get(path,session);
    assert.equal(wait.statusCode,200);
    assert.equal(wait.headers.refresh,undefined);
    assert.match(wait.body,/location\.replace\(retry\.href\)/);
    assert.match(wait.body,/role="status"/);
    assert.equal(wait.headers['cache-control'],'private, no-store');
    assert.match(wait.body,/otomatik başlayacak/);
    assert.match(wait.body,/<a href="\/play\/online\/">Tekrar dene<\/a>/);
    assert.doesNotMatch(wait.body,/href="\/play\/"/);
  }
  assert.equal((await f.get('/healthz')).statusCode,200);
  assert.equal((await f.get('/play/online/Build/ui-web.wasm',session)).statusCode,503);
  assert.deepEqual(f.assets,[]);
  f.setLive(true);
  const ready=await f.get('/play/online/',session);
  assert.equal(ready.statusCode,200);
  assert.equal(ready.headers.refresh,undefined);
  assert.equal(ready.body,'asset index.html');
  assert.equal((await f.get('/play/online/Build/ui-web.wasm',session)).body,'asset Build/ui-web.wasm');
  assert.deepEqual(f.assets,['index.html','Build/ui-web.wasm']);
  assert.match((await f.get('/',session)).body,/href="\/play\/online\/"/);
});
test('waiting navigation pauses on focus, offline, hidden and submit, then retries only the game path', async t => {
  const f = await fixture(t);
  const session = (await f.get(...await f.start())).headers['set-cookie'][1].split(';')[0];
  const {body} = await f.get('/play/online/', session);
  assert.doesNotMatch(body, /<script[^>]+src=|<meta[^>]+http-equiv/i);
  const script = body.match(/<script>([\s\S]+?)<\/script>/)[1];
  const events = new EventTarget(), routes = [];
  const retry = Object.assign(new EventTarget(), {href: body.match(/<a href="([^"]+)"/)[1]});
  const label = {parentElement:{dataset:{auto:'auto'}}};
  const nav = {onLine:true};
  let timer;
  const document = Object.assign(new EventTarget(), {
    querySelector: selector => selector === 'a' ? retry : label
  });
  require('node:vm').runInNewContext(script, {
    document, navigator:nav, location:{replace:url => routes.push(url)},
    addEventListener:events.addEventListener.bind(events),
    setTimeout(fn, ms) { assert.equal(ms, 3000); assert.equal(timer, undefined); return timer = fn; },
    clearTimeout(id) { if (id === timer) timer = undefined; },
  });
  assert.equal(typeof timer, 'function');
  document.activeElement = {matches: () => true};
  document.dispatchEvent(new Event('focusin'));
  assert.equal(timer, undefined);
  document.activeElement = null;
  document.dispatchEvent(new Event('focusout'));
  assert.equal(typeof timer, 'function');
  nav.onLine = false;
  events.dispatchEvent(new Event('offline'));
  assert.equal(timer, undefined);
  document.hidden = true;
  nav.onLine = true;
  events.dispatchEvent(new Event('online'));
  assert.equal(timer, undefined);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  const pending = timer;
  document.dispatchEvent(new Event('submit'));
  assert.equal(timer, undefined);
  pending();
  assert.deepEqual(routes, []);
  events.dispatchEvent(new Event('pageshow'));
  timer();
  assert.deepEqual(routes, ['/play/online/']);
});

const ws = {origin:'https://preview.test', Upgrade:'websocket', Connection:'Upgrade',
  'Sec-WebSocket-Version':'13', 'Sec-WebSocket-Key':randomBytes(16).toString('base64')};

test('a running child loses and regains its listener without stale entry or upgrade', {timeout: 5000}, async t => {
  const mirror = http.createServer();
  let upgrades = 0;
  mirror.on('upgrade', (req, socket) => {
    upgrades++;
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  const listen = async port => {
    mirror.listen(port, '127.0.0.1');
    await once(mirror, 'listening');
  };
  await listen(0);
  const original = world.port;
  world.port = mirror.address().port;
  t.after(() => { world.port = original; mirror.close(); });
  const run = {started: true, controller: new AbortController()};
  const probe = () => world.isReady(run, world.port);
  const f = await fixture(t, true, probe);
  const login = async () => (await f.get(...await f.start())).headers['set-cookie'][1].split(';')[0];
  const first = await login();
  assert.equal((await f.get('/play/online/', first)).body, 'asset index.html');
  await new Promise(resolve => mirror.close(resolve));
  assert.equal(world.isRunning(run), true);
  assert.equal(await probe(), false);
  assert.match((await f.get('/', first)).body, /Tekrar dene/);
  assert.equal((await f.get('/', first, ws)).statusCode, 503);
  const second = await login();
  assert.equal((await f.get('/play/online/', first)).statusCode, 403);
  assert.match((await f.get('/play/online/', second)).body, /Tekrar dene/);
  assert.equal((await f.get('/play/online/Build/ui-web.wasm', second)).statusCode, 503);
  assert.equal((await f.get('/healthz')).body, 'ok');
  assert.deepEqual(f.assets, ['index.html']);
  assert.equal(upgrades, 0);
  await listen(world.port);
  assert.equal((await f.get('/play/online/', second)).body, 'asset index.html');
  assert.equal((await f.get('/', second, ws)).statusCode, 101);
  assert.equal(upgrades, 1);
  const pending = probe();
  run.controller.abort();
  assert.equal(await pending, false);
});

test('a logout while probing prevents pending assets and socket upgrades', {timeout: 5000}, async t => {
  const original = world.port;
  world.port = -1; // No upstream connection is permitted in this test.
  t.after(() => { world.port = original; });
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  let calls = 0;
  const f = await fixture(t, true, () => {
    if (++calls === 2) started.resolve();
    return result.promise;
  });
  const login = await f.get(...await f.start());
  const session = login.headers['set-cookie'][1].split(';')[0];
  const pending = Promise.all([f.get('/play/online/', session), f.get('/', session, ws)]);
  await started.promise;
  await f.get('/logout', session, {origin:ws.origin}, 'POST');
  result.resolve(true);
  assert.deepEqual((await pending).map(r => r.statusCode), [403, 403]);
  assert.deepEqual(f.assets, []);
});

test('watchdog tolerates transient listener loss but drains on sustained outage or lease loss', async () => {
  let ready = false, running = true, drain = false;
  const exits = [];
  const check = createWatchdog({shouldStop: () => drain},
    {isRunning: () => running, isReady: async () => ready}, code => exits.push(code));
  for (let i = 0; i < 9; i++) await check();
  ready = true;
  await check();
  ready = false;
  for (let i = 0; i < 9; i++) await check();
  assert.deepEqual(exits, []);
  await check();
  assert.deepEqual(exits, [1]);
  ready = true;
  drain = true;
  await check();
  drain = false;
  running = false;
  await check();
  assert.deepEqual(exits, [1, 1, 1]);
});

test('bookmarks use the canonical online path, expired browser sessions can sign in again',async t=>{
  const f=await fixture(t);
  const callback=await f.get(...await f.start());
  const session=callback.headers['set-cookie'][1].split(';')[0];
  for (const live of [false,true]) {
    f.setLive(live);
    for (const path of ['/play','/play/','/play/?source=old','/play/index.html','/play/online','/play/online/index.html']) {
      const legacy=await f.get(path,session);
      assert.equal(legacy.statusCode,303);
      assert.equal(legacy.headers.location,'/play/online/');
      assert.equal(legacy.headers['set-cookie'],undefined);
    }
  }
  assert.deepEqual(f.assets,[]);
  await f.get('/logout',session,{origin:'https://preview.test'},'POST');
  for (const path of ['/play/','/play/online/']) {
    const expired=await f.get(path,session,{accept:'text/html,application/xhtml+xml'});
    assert.equal(expired.statusCode,303);
    assert.equal(expired.headers.location,'/');
  }
  assert.equal((await f.get('/play/online/Build/ui-web.data',session,{accept:'text/html'})).statusCode,403);
  assert.deepEqual(f.assets,[]);
});
test('state belongs to one browser, expires on use and cannot be replayed',async t=>{
  const f=await fixture(t);
  const [path,cookie]=await f.start();
  assert.equal((await f.get(path)).statusCode,403);
  assert.equal((await f.get(path+'z',cookie)).statusCode,403);
  assert.equal((await f.get(path,cookie)).statusCode,403);
  assert.equal(f.calls(),0);
});
test('a rejected player can immediately choose a different GitHub account and join',async t=>{
  const f=await fixture(t);
  f.setUser('3');
  const [firstPath,firstCookie]=await f.start();
  const denied=await f.get(firstPath,firstCookie);
  assert.equal(denied.statusCode,403);
  assert.match(denied.body,/Bu hesap davetli değil/);
  assert.equal(denied.headers['set-cookie'].length,1);
  assert.match(denied.headers['set-cookie'][0],/^__Host-FrontierFlow=;.*Max-Age=0/);
  const retry=denied.body.match(/<a href="([^"]+)">Başka hesap seç<\/a>/);
  assert.equal(retry?.[1],'/login');
  const [secondPath,secondCookie]=await f.start(retry[1]);
  assert.notEqual(secondCookie,firstCookie);
  assert.notEqual(secondPath,firstPath);
  assert.equal((await f.get(firstPath,firstCookie)).statusCode,403);
  f.setUser('2');
  const joined=await f.get(secondPath,secondCookie);
  assert.equal(joined.statusCode,303);
  assert.equal(joined.headers.location,'/play/online/');
  f.setLive(true);
  const session=joined.headers['set-cookie'][1].split(';')[0];
  assert.equal((await f.get(joined.headers.location,session)).statusCode,200);
});
test('cancelling the GitHub picker offers a new sign-in without using the old flow',async t=>{
  const f=await fixture(t);
  const [path,cookie]=await f.start();
  const cancelled=await f.get(path.replace('code=test','error=access_denied'),cookie);
  assert.equal(cancelled.statusCode,403);
  assert.match(cancelled.body,/href="\/login">Başka hesap seç/);
  assert.equal((await f.get(path,cookie)).statusCode,403);
  assert.equal(f.calls(),0);
});
test('third account denied. Two allowed IDs get independent secure sessions and can sign out',async t=>{
  const f=await fixture(t);
  f.setUser('3');
  assert.equal((await f.get(...await f.start())).statusCode,403);
  const cookies=[];
  for(const id of ['1','2']){
    f.setUser(id);
    const response=await f.get(...await f.start());
    assert.equal(response.statusCode,303);
    const cookie=response.headers['set-cookie'][1];
    assert.match(cookie,/HttpOnly; Secure; SameSite=Lax/);
    cookies.push(cookie.split(';')[0]);
  }
  for(const cookie of cookies){
    assert.equal((await f.get('/play/private-key',cookie)).statusCode,404);
    assert.equal((await f.get('/logout',cookie,{},'POST')).statusCode,405);
    assert.equal((await f.get('/logout',cookie,{origin:'https://preview.test'},'POST')).statusCode,303);
    assert.equal((await f.get('/play/',cookie)).statusCode,403);
  }
});

test('logout forms keep the same-origin POST header during boot and after startup', async t => {
  const f = await fixture(t);
  const callback = await f.get(...await f.start());
  assert.equal(callback.headers['referrer-policy'], 'no-referrer');
  const session = callback.headers['set-cookie'][1].split(';')[0];
  for (const live of [false, true]) {
    f.setLive(live);
    const landing = await f.get('/', session);
    assert.match(landing.body, /method="post" action="\/logout"/);
    assert.equal(landing.headers['referrer-policy'], 'same-origin');
  }
  for (const origin of ['null','https://outside.test']) {
    assert.equal((await f.get('/logout', session, {origin}, 'POST')).statusCode,405);
  }
  assert.equal((await f.get('/logout',session,{origin:'https://preview.test'},'POST')).statusCode,303);
  assert.equal((await f.get('/play/online/',session)).statusCode,403);
});
