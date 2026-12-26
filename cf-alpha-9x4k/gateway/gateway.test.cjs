'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {randomBytes} = require('node:crypto');
const {gzipSync} = require('node:zlib');
const {createGateway} = require('./gateway.cjs');

async function fixture(t, enabled=true) {
  const origin = 'https://preview.test';
  let user = '1', calls = 0, live = false;
  const assets = [];
  const server = createGateway({ origin, clientId:'test', clientSecret:enabled?'test':null,
    users:new Set(['1','2']),key:randomBytes(32) }, async(url, opts) => {
      calls++;
      if (url === 'https://github.com/login/oauth/access_token') {
        assert.equal(opts.body.get('code_verifier').length,43);
        return Response.json({access_token:'test'});
      }
      assert.equal(url, 'https://api.github.com/user');
      return Response.json({id:user});
    }, {
      online: () => live,
      openAsset(name) { assets.push(name); return gzipSync('asset ' + name); },
    });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  function get(path, cookie='', headers={}, method='GET') {
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1', port:server.address().port,path,method,
        headers:{host:'preview.test',cookie,...headers}}, res=>{
          res.body = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { res.body += chunk; });
          res.on('end',()=>resolve(res));
      });
      req.on('error',reject);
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
test('unconfigured instance remains closed',async t=>{
  const {get}=await fixture(t,false);
  assert.equal((await get('/healthz')).statusCode,200);
  assert.equal((await get('/login')).statusCode,503);
  assert.equal((await get('/play/')).statusCode,503);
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
    assert.equal(wait.headers.refresh,'3; url=/play/online/');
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
