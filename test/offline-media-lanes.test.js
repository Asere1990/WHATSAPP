import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.js';
import {BaileysStore} from '../src/baileys-store.js';
import {OfflineMediaArchive} from '../src/offline-media.js';

test('live gallery media uses separate bounded slots while old media is downloading',async t=>{
 const dir=mkdtempSync(tmpdir()+'/wa-media-lanes-'),store=new Store(dir);
 const a=store.invite('12025550123','Test account').account;
 store.update(a.id,'consent',1);
 store.update(a.id,'status','connected');
 store.db.prepare('UPDATE accounts SET confirmed=1 WHERE id=?').run(a.id);
 const archive=new OfflineMediaArchive(store,dir),db=new BaileysStore(store,a.id),calls=[],gates=[];
 const client={async downloadMediaFile(raw,path){
  calls.push(raw.key.id);
  await new Promise(resolve=>gates.push(resolve));
  writeFileSync(path,Buffer.from('test media'));
  return {bytes:10,mime:'image/jpeg',name:'test.jpg'};
 }};
 archive.attach({live:new Map([[a.id,{ready:true,client}]])});
 t.after(async()=>{archive.closed=true;for(const release of gates)release();await archive.shutdown();store.db.close();rmSync(dir,{recursive:true,force:true});});
 const raw=id=>({key:{remoteJid:'12025550129@s.whatsapp.net',id,fromMe:false},messageTimestamp:100,message:{imageMessage:{fileLength:10,mimetype:'image/jpeg'}}});
 const add=(id,live)=>{const m=raw(id);db.message(m);archive.track(a.id,m,{live});return m;};
 add('old',false);await archive.pump();
 assert.deepEqual(calls,['old']);
 const live1=add('live1',true),live2=add('live2',true);
 add('another-old',false);await archive.pump();
 assert.equal(calls.length,3);
 assert.ok(calls.includes('live1')&&calls.includes('live2'));
 assert.equal(archive.pending.size,3);
 assert.equal(archive.info(a.id,db.messageKey(live1.key)),null);
 archive.closed=true;for(const release of gates)release();
 await archive.shutdown();
 assert.ok(archive.info(a.id,db.messageKey(live1.key)));
 assert.ok(archive.info(a.id,db.messageKey(live2.key)));
});
test('gallery does not render a completed thumbnail for an unarchived visual item',()=>{
 const source=readFileSync(new URL('../public/panel.js',import.meta.url),'utf8');
 assert.match(source,/state\.mode==='gallery'&&state\.account\?\.privateOnly!==false&&!message\.archived/);
 assert.match(source,/Pendiente de descarga/);
 assert.match(source,/message\.thumbnail,message\.archived/);
});
