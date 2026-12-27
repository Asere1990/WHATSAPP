import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {serveCubamas,isCubamasOrigin} from '../src/cubamas-public.js';

test('Public information is isolated from registration, tracking and session handlers',async t=>{
  let applicationRequests=0;
  const server=createServer((req,res)=>{
    if(serveCubamas(req,res))return;
    applicationRequests++;
    res.writeHead(204);res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const visit=(host,path,method='GET')=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:server.address().port,path,method,
      headers:{Host:host,Cookie:'sample=private-example',Origin:'https://cubamas.co'}},res=>{
      let data='';res.setEncoding('utf8');
      res.on('data',chunk=>data+=chunk);
      res.on('end',()=>resolve({status:res.statusCode,data,headers:res.headers}));
    });
    req.on('error',reject);req.end();
  });
  let content;
  for(const host of ['cubamas.co','www.cubamas.co','WWW.CUBAMAS.CO:443','cubamas.co.']){
    assert.equal(isCubamasOrigin('https://'+host),true);
    for(const [method,path,status] of [['GET','/',200],['HEAD','/',200],['GET','/health',200],
        ['GET','/12345',200],['GET','/ejemplo?dato=private-example',200],
        ['GET','/api/status',404],['GET','/web',404],['GET','/panel',200],['GET','/acceso',200],['GET','/cubamax',200],['GET','/app.js',404],
        ['GET','/asociado/ejemplo',404],['GET','/vincular/ejemplo',200],['GET','/vincular/a/b',404],
        ['POST','/api/register',405],['POST','/api/connect',405],['POST','/api/miniapp',405],
        ['OPTIONS','/api/miniapp-admin',405],['DELETE','/',405]]){
      const {data,headers,status:actual}=await visit(host,path,method);
      assert.equal(actual,status,method+' '+path);
      for(const key of ['location','set-cookie','access-control-allow-origin'])assert.equal(headers[key],undefined);
      assert.match(headers['content-security-policy'],/default-src 'none'/);
      assert.doesNotMatch(data,/private-example|<script|<form|<input|<iframe|<img|<link|http-equiv/i);
      if(method==='HEAD')assert.equal(data,'');
      if(method==='GET'&&status===200&&path!=='/health'){
        assert.match(data,/Mis cuentas/);
        assert.deepEqual(Array.from(data.matchAll(/href="([^"]+)"/g),match=>match[1]),[
          'https://whatsapp-eltx.onrender.com/panel','https://whatsapp-eltx.onrender.com/acceso'
        ]);
        content??=data;
        assert.equal(data,content);
      }
    }
  }
  assert.equal(applicationRequests,0);
  assert.equal(isCubamasOrigin('https://cubamas.co.example.org'),false);
  assert.equal((await visit('example.org','/')).status,204);
  assert.equal(applicationRequests,1);
});
