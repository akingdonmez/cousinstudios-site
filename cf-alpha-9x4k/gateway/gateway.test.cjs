'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {randomBytes,createHash} = require('node:crypto');
const {createGateway} = require('./gateway.cjs');

async function fixture(t, enabled=true) {
  const origin = 'https://preview.test';
  let user = '1', calls = 0;
  const server = createGateway({ origin, clientId:'test', clientSecret:enabled?'test':null,
    users:new Set(['1','2']),key:randomBytes(32) }, async(url, opts) => {
      calls++;
      if (url === 'https://github.com/login/oauth/access_token') {
        assert.equal(opts.body.get('code_verifier').length,43);
        return Response.json({access_token:'test'});
      }
      assert.equal(url, 'https://api.github.com/user');
      return Response.json({id:user});
    });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  function get(path, cookie='', headers={}, method='GET') {
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1', port:server.address().port,path,method,
        headers:{host:'preview.test',cookie,...headers}}, res=>{
          res.resume();
          res.on('end',()=>resolve(res));
      });
      req.on('error',reject);
      req.end();
    });
  }
  async function start(){
    const login=await get('/login');
    const redirect = new URL(login.headers.location);
    assert.equal(redirect.origin,'https://github.com');
    assert.equal(redirect.searchParams.get('code_challenge_method'),'S256');
    assert.equal(redirect.searchParams.get('scope'),null);
    return [ '/github/callback?code=test&state='+redirect.searchParams.get('state'), login.headers['set-cookie'][0].split(';')[0]];
  }
  return {get,start,setUser:id=>{user=id;},calls:()=>calls};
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
test('state belongs to one browser, expires on use and cannot be replayed',async t=>{
  const f=await fixture(t);
  const [path,cookie]=await f.start();
  assert.equal((await f.get(path)).statusCode,403);
  assert.equal((await f.get(path+'z',cookie)).statusCode,403);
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
