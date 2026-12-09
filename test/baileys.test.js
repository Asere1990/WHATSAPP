import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {Store} from '../src/store.js';
import {BaileysStore} from '../src/baileys-store.js';
import {BaileysClient,toJid,toPeer,reconnectDelay,createWebVersionResolver} from '../src/baileys.js';
import {Accounts} from '../src/whatsapp.js';
const tick=()=>new Promise(r=>setImmediate(r));
const raw=(id='m1',extra={})=>({key:{remoteJid:'12025550124@s.whatsapp.net',id,fromMe:false},messageTimestamp:1700000000,message:{conversation:'hola'},...extra});
function setup(t){const dir=mkdtempSync(`${tmpdir()}/wa-baileys-`),store=new Store(dir),a=store.invite('12025550123','Prueba').account;store.update(a.id,'consent',1);t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});return {dir,store,a};}
function socketFactory(){
 const sockets=[],options=[];
 const make=config=>{options.push(config);const ev=new EventEmitter();let processor;ev.process=fn=>{processor=fn;};
 const sock={ev,authState:config.auth,user:{id:'12025550123:4@s.whatsapp.net',name:'Prueba'},codes:[],sent:[],requestPairingCode:async phone=>{sock.codes.push(phone);return 'ABCD1234';},end(){sock.ended=true;},logout:async()=>{sock.loggedOut=true;},fetchBlocklist:async()=>[],fetchMessageHistory:async(...args)=>{sock.history=args;return 'request';},sendMessage:async(jid,data)=>{sock.sent.push({jid,data});return raw('sent'+sock.sent.length,{key:{remoteJid:jid,id:'sent'+sock.sent.length,fromMe:true},message:{conversation:data.text||data.caption||''}});},async batch(events){if(events['creds.update'])ev.emit('creds.update',events['creds.update']);await processor(events);}};sockets.push(sock);return sock;
 };return {make,sockets,options};
}
test('Baileys auth persists binary Signal keys and credentials separately for each account',async t=>{
 const {store,a}=setup(t),b=store.invite('12025550125','Otro').account,one=new BaileysStore(store,a.id),two=new BaileysStore(store,b.id),auth=one.auth();
 auth.state.creds.registered=true;auth.state.creds.me={id:a.phone+'@s.whatsapp.net'};auth.saveCreds();
 await auth.state.keys.set({'session':{contact:{key:Buffer.from([1,2,3])}}});
 const restored=new BaileysStore(store,a.id).auth();assert.equal(one.registered(),true);assert.equal(two.registered(),false);
 assert.deepEqual((await restored.state.keys.get('session',['contact'])).contact.key,Buffer.from([1,2,3]));
 assert.equal((await two.auth().state.keys.get('session',['contact'])).contact,undefined);
 await restored.state.keys.set({session:{contact:null}});assert.equal((await restored.state.keys.get('session',['contact'])).contact,undefined);
});
test('pairing waits for QR readiness, uses digits-only phone, and closes without logging out',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());
 let code,ready=0;client.on('code',v=>code=v);client.on('ready',()=>ready++);await client.initialize();const sock=fake.sockets[0];
 assert.equal(sock.codes.length,0);await client.onConnection({qr:'secret'},client.generation);assert.equal(code,'ABCD1234');assert.deepEqual(sock.codes,[a.phone]);
 await client.onConnection({qr:'secret'},client.generation);assert.equal(sock.codes.length,1);
 await sock.batch({'creds.update':{registered:true,me:{id:a.phone+'@s.whatsapp.net'}}});
 await client.onConnection({connection:'open'},client.generation);assert.equal(client.info.wid.user,a.phone);assert.equal(ready,1);
 assert.equal(fake.options[0].syncFullHistory,true);assert.deepEqual(fake.options[0].browser,['Ubuntu','Chrome','22.04.4']);assert.equal('puppeteer' in fake.options[0],false);
 await client.destroy();assert.equal(sock.ended,true);assert.equal(sock.loggedOut,undefined);assert.equal(client.store.registered(),true);
});
test('history survives adapter restart and never replays into Telegram; only live private notifications emit',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());const live=[];client.on('message',m=>live.push(m));await client.initialize();
 await fake.sockets[0].batch({'messaging-history.set':{chats:[{id:'12025550124@s.whatsapp.net',name:'Contacto'}],contacts:[{id:'12025550124@s.whatsapp.net',name:'Contacto'}],messages:[raw()]}});
 await fake.sockets[0].batch({'messages.upsert':{type:'append',messages:[raw('old')]}});assert.equal(live.length,0);
 await fake.sockets[0].batch({'messages.upsert':{type:'notify',messages:[raw('new'),raw('group',{key:{remoteJid:'123@g.us',id:'g'}}),raw('self',{key:{remoteJid:'12025550124@s.whatsapp.net',id:'self',fromMe:true}})]}});assert.equal(live.length,1);assert.equal(live[0].from,'12025550124@c.us');
 const next=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,socketFactory:fake.make});t.after(()=>next.destroy());
 const messages=await(await next.getChatById('12025550124@c.us')).fetchMessages({limit:500});assert.equal(messages.length,4);
 assert.equal((await next.getChats())[0].id._serialized,'12025550124@c.us');assert.equal((await next.getContactById('12025550124@c.us')).name,'Contacto');
});
test('media download preserves caption and MIME and refuses view-once and oversized files',async t=>{
 const {store,a}=setup(t),fake=socketFactory();let downloads=0;
 const client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make,mediaDownloader:async()=>{downloads++;return Readable.from([Buffer.from('photo')]);}});t.after(()=>client.destroy());await client.initialize();
 const photo=raw('photo',{message:{imageMessage:{caption:'Texto',mimetype:'image/jpeg',fileLength:5}}});const msg=client.wrap(photo);assert.equal(msg.type,'image');assert.equal(msg.body,'Texto');assert.equal(msg.rawData.size,5);
 const media=await msg.downloadMedia();assert.equal(media.mimetype,'image/jpeg');assert.equal(Buffer.from(media.data,'base64').toString(),'photo');
 const once=client.wrap(raw('once',{message:{viewOnceMessage:{message:photo.message}}}));assert.equal(await once.downloadMedia(),null);
 const huge=client.wrap(raw('huge',{message:{imageMessage:{fileLength:100*1024*1024}}}));await assert.rejects(huge.downloadMedia(),/grande/);assert.equal(downloads,1);
});
test('outgoing text, media, voice and delete keep the selected chat; failed sends are not retried',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();const sock=fake.sockets[0],peer='12025550124@c.us';
 const sent=await client.sendMessage(peer,'respuesta');assert.equal(sent.fromMe,true);assert.equal(sent.to,peer);assert.equal(sock.sent[0].jid,'12025550124@s.whatsapp.net');
 await client.sendMessage(peer,{data:Buffer.from('p').toString('base64'),mimetype:'image/jpeg'},{caption:'caption'});assert.equal(sock.sent[1].data.caption,'caption');
 await client.sendMessage(peer,{data:Buffer.from('a').toString('base64'),mimetype:'audio/ogg'},{sendAudioAsVoice:true});assert.equal(sock.sent[2].data.ptt,true);
 await sent.delete(true);assert.equal(sock.sent[3].data.delete.fromMe,true);
 let attempts=0;sock.sendMessage=async()=>{attempts++;throw Error('uncertain');};await assert.rejects(client.sendMessage(peer,'no retry'));assert.equal(attempts,1);
});
test('LID contact mapping persists the real phone and does not confuse device IDs',async t=>{
 const {store,a}=setup(t),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone});t.after(()=>client.destroy());
 client.saveContact({id:'888@lid',phoneNumber:'12025550124@s.whatsapp.net',name:'Persona'});
 assert.equal((await client.getContactLidAndPhone(['888@lid']))[0].pn,'12025550124@c.us');
 assert.equal(toPeer('12025550124:3@s.whatsapp.net'),'12025550124@c.us');assert.equal(toJid('12025550124@c.us'),'12025550124@s.whatsapp.net');
});
test('Baileys accounts use existing Telegram routing and dedup without Chromium',async t=>{
 const {dir,store,a}=setup(t),notices=[],manager=new Accounts(store,dir,async text=>{notices.push(text);return {chat:{id:1},message_id:notices.length};}),fake=socketFactory();
 t.after(()=>manager.close(a.id));
 const entry=await manager.startBaileys(a.id,true,options=>new BaileysClient({galleryOnly:false,...options,socketFactory:fake.make}));await entry.initializing;
 await entry.client.onConnection({connection:'open'},entry.client.generation);await tick();assert.equal(entry.ready,true);assert.equal(store.account(a.id).confirmed,1);
 await fake.sockets[0].batch({'messages.upsert':{type:'notify',messages:[raw('unique'),raw('unique')]}});await entry.chain;
 assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE account=?').get(a.id).n,1);
 assert.equal(store.getRoute(1,notices.length).account,a.id);
 store.update(a.id,'paused',1);await assert.rejects(manager.send(a.id,'12025550124@c.us','blocked'));
});

test('restoring saved Baileys credentials opens without requesting another pairing code',async t=>{
 const {store,a}=setup(t),saved=new BaileysStore(store,a.id).auth();saved.state.creds.me={id:a.phone+'@s.whatsapp.net'};saved.saveCreds();
 const fake=socketFactory(),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();
 assert.equal(fake.sockets.length,1);await client.onConnection({connection:'open'},client.generation);assert.equal(fake.sockets[0].codes.length,0);assert.equal(client.info.wid.user,a.phone);
});
test('history sync requests are scoped to the selected chat and never claim a full gallery',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();
 client.saveMessage(raw('photo',{message:{imageMessage:{fileLength:5}}}));client.saveMessage(raw('other',{key:{remoteJid:'12025550125@s.whatsapp.net',id:'other',fromMe:false},message:{videoMessage:{fileLength:7}}}));
 const gallery=await client.gallery('12025550124@c.us');assert.equal(gallery.messages.length,1);assert.equal(gallery.complete,false);
 assert.equal(await client.syncHistory('12025550124@c.us'),true);assert.equal(fake.sockets[0].history[1].remoteJid,'12025550124@s.whatsapp.net');
 assert.equal(await client.syncHistory('12025550126@c.us'),false);
});
test('a revoked Baileys session clears only its own credentials',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make}),b=store.invite('12025550125','Otro').account;
 t.after(()=>client.destroy());const other=new BaileysStore(store,b.id).auth();other.state.creds.registered=true;other.saveCreds();
 await client.initialize();await fake.sockets[0].batch({'creds.update':{registered:true}});let reason;client.on('disconnected',r=>reason=r);
 await client.onConnection({connection:'close',lastDisconnect:{error:{output:{statusCode:401}}}},client.generation);
 assert.equal(reason,'LOGOUT');assert.equal(client.store.registered(),false);assert.equal(new BaileysStore(store,b.id).registered(),true);
});
test('protocol and reaction notifications are not mirrored as private messages',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({galleryOnly:false,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();let count=0;client.on('message',()=>count++);
 await fake.sockets[0].batch({'messages.upsert':{type:'notify',messages:[raw('reaction',{message:{reactionMessage:{text:'x'}}}),raw('protocol',{message:{protocolMessage:{type:0}}})]}});assert.equal(count,0);
});

test('default manager starts no browser and requests a new link instead of reusing incompatible credentials',async t=>{
 const {dir,store,a}=setup(t),manager=new Accounts(store,dir,async()=>{});manager.createClient=()=>{assert.fail('Chromium must not launch');};t.after(()=>manager.close(a.id));
 assert.equal(manager.engine(a.id),'baileys');const entry=await manager.start(a.id);await entry.initializing;
 assert.equal(entry.client.kind,'baileys');assert.equal(store.account(a.id).status,'needs_pairing');assert.equal(manager.live.has(a.id),false);
});
test('Baileys readiness never accepts a different phone number',async t=>{
 const {dir,store,a}=setup(t),manager=new Accounts(store,dir,async()=>{}),fake=socketFactory();t.after(()=>manager.close(a.id));
 const entry=await manager.startBaileys(a.id,true,options=>new BaileysClient({galleryOnly:false,...options,socketFactory:fake.make}));await entry.initializing;entry.client.info={wid:{user:'12025550199'}};
 await manager.connected(a.id,entry);assert.equal(entry.ready,false);assert.equal(store.account(a.id).consent,0);assert.equal(store.account(a.id).status,'revoked');
});

test('gallery-only discards text, keeps captions, paginates media and advances past text history',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();const sock=fake.sockets[0],peer='12025550124@c.us';let emitted=0;client.on('message',()=>emitted++);
 const text=raw('text',{messageTimestamp:100});await sock.batch({'messages.upsert':{type:'notify',messages:[text]}});assert.equal(emitted,0);assert.equal(client.store.get('message',client.store.messageKey(text.key)),undefined);
 for(let i=0;i<205;i++)client.saveMessage(raw('photo'+i,{messageTimestamp:200+i,message:{imageMessage:{caption:'caption',fileLength:5}}}));
 const first=await client.gallery(peer),second=await client.gallery(peer,first.nextOffset);assert.equal(first.messages.length,100);assert.equal(second.messages.length,100);assert.equal(first.counts.photos,205);assert.equal(first.messages[0].body,'caption');await sock.batch({'messages.upsert':{type:'notify',messages:[raw('livePhoto',{message:{imageMessage:{caption:'new',fileLength:5}}})]}});assert.equal(emitted,0);assert.notEqual(first.messages[0].id._serialized,second.messages[0].id._serialized);
 await client.syncHistory(peer);assert.equal(sock.history[1].id,'text');assert.equal(sock.history[0],50);
 const other=new BaileysStore(store,'other');assert.equal(other.galleryCounts(toJid(peer)).photos,0);
});
test('gallery-only mirrors new system-account replies without replaying history or enabling other accounts',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({galleryOnly:true,store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make}),received=[];
 t.after(()=>client.destroy());client.on('message',m=>received.push(m));await client.initialize();const sock=fake.sockets[0];
 await sock.batch({'messages.upsert':{type:'notify',messages:[raw('gallery-only')]}});assert.equal(received.length,0);
 store.setConfig('system_phone',a.phone);
 await sock.batch({'messages.upsert':{type:'append',messages:[raw('old')]}});assert.equal(received.length,0);
 await sock.batch({'messages.upsert':{type:'notify',messages:[raw('new'),raw('mine',{key:{remoteJid:'12025550124@s.whatsapp.net',id:'mine',fromMe:true}})]}});assert.equal(received.length,1);assert.equal(received[0].body,'hola');
 store.setConfig('system_phone','12025550199');await sock.batch({'messages.upsert':{type:'notify',messages:[raw('after-change')]}});assert.equal(received.length,1);
});
test('own WhatsApp display name is recovered from auth when socket user has no name',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),auth=new BaileysStore(store,a.id).auth();auth.state.creds.me={id:a.phone+'@s.whatsapp.net',name:'Mi empresa en WhatsApp'};auth.saveCreds();
 const client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();fake.sockets[0].user.name=undefined;
 const contact=await client.getContactById(a.phone+'@c.us');assert.equal(contact.pushname,'Mi empresa en WhatsApp');assert.equal(client.info.pushname,'Mi empresa en WhatsApp');
});

test('automatic gallery history resumes, advances past text-only batches, backs off and isolates errors',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();const sock=fake.sockets[0];
 await client.onConnection({connection:'open'},client.generation);assert.ok(client.historyTimer);
 client.saveMessage(raw('seed',{message:{imageMessage:{fileLength:5}}}));
 let calls=0;const fetch=sock.fetchMessageHistory;sock.fetchMessageHistory=async(...args)=>{calls++;return fetch(...args);};
 const now=Date.now();await client.pumpHistory(now);assert.equal(calls,1);assert.equal(sock.history[2],1700000000000);
 await client.pumpHistory(now+1000);assert.equal(calls,1);
 await sock.batch({'messaging-history.set':{messages:[raw('older-text',{messageTimestamp:1699999000})]}});
 await client.pumpHistory(now+60001);assert.equal(calls,2);assert.equal(sock.history[1].id,'older-text');assert.equal((await client.gallery('12025550124@c.us')).messages.length,1);
 await client.pumpHistory(now+120002);assert.equal(calls,3);
 const state=client.store.get('history-sync','12025550124@s.whatsapp.net');assert.equal(state.stalls,1);assert.ok(state.next>now+180002);
 sock.fetchMessageHistory=async()=>{throw Error('phone unavailable');};await client.pumpHistory(state.next+1);assert.equal(client.historyOnline,true);assert.ok(client.historyTimer);
 const next=client.store.get('history-sync','12025550124@s.whatsapp.net').next;assert.ok(next>state.next);
 await client.onConnection({connection:'close',lastDisconnect:{error:{output:{statusCode:440}}}},client.generation);assert.equal(client.historyOnline,false);assert.equal(client.historyTimer,null);
});
test('new photos and videos update gallery automatically without storing private texts or replaying history',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});t.after(()=>client.destroy());await client.initialize();let notifications=0;client.on('message',()=>notifications++);
 await fake.sockets[0].batch({'messages.upsert':{type:'notify',messages:[raw('photo',{message:{imageMessage:{fileLength:5}}}),raw('video',{message:{videoMessage:{fileLength:5}}}),raw('private-text')]}});
 const gallery=await client.gallery('12025550124@c.us');assert.equal(gallery.counts.photos,1);assert.equal(gallery.counts.videos,1);assert.equal(client.store.messages('12025550124@s.whatsapp.net').length,2);assert.equal(notifications,0);
});

test('a viewed account prioritizes its open chat while keeping other gallery history available',async t=>{
 const {store,a}=setup(t),fake=socketFactory();
 const client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 await client.onConnection({connection:'open'},client.generation);
 const first='12025550124@s.whatsapp.net',selected='12025550127@s.whatsapp.net';
 client.saveMessage(raw('first',{key:{remoteJid:first,id:'first',fromMe:false},messageTimestamp:1700000000,message:{imageMessage:{fileLength:5}}}));
 client.saveMessage(raw('selected',{key:{remoteJid:selected,id:'selected',fromMe:false},messageTimestamp:1700000000,message:{videoMessage:{fileLength:5}}}));
 const now=Date.now();
 client.setPanelFocus(selected,true,now);
 assert.equal(client.panelFocusPeer,selected);
 assert.ok(client.historyDue>now&&client.historyDue<now+12000,'viewed account gets an earlier sync timer');
 await client.pumpHistory(now);
 assert.equal(fake.sockets[0].history[1].remoteJid,selected,'the selected chat is checked before background chats');
 assert.equal(client.store.get('history-sync',selected).next>now,true,'cooldown remains enforced');
 await client.pumpHistory(now+1000);
 assert.equal(fake.sockets[0].history[1].remoteJid,first,'other chats continue receiving updates');
 client.setPanelFocus(null,false,now+2000);
 assert.equal(client.panelFocusUntil,0);
});

test('automatic gallery synchronization does not overlap requests for the same account',async t=>{
 const {store,a}=setup(t),fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 await client.onConnection({connection:'open'},client.generation);
 client.saveMessage(raw('seed',{message:{imageMessage:{fileLength:5}}}));
 let release,calls=0;
 fake.sockets[0].fetchMessageHistory=async()=>{calls++;return new Promise(resolve=>release=resolve);};
 const now=Date.now(),pending=client.pumpHistory(now);
 await tick();
 await client.pumpHistory(now+2500);
 assert.equal(calls,1);
 assert.equal(client.historyPumpActive,true);
 release('ok');await pending;
 assert.equal(client.historyPumpActive,false);
 assert.ok(client.historyTimer);
});

test('reconnect delays are stable per account and spread transient reconnect storms',async t=>{
 const {store,a}=setup(t),other=store.invite('12025550125','Otra').account;
 const initial=reconnectDelay(a.id,0,408),repeat=reconnectDelay(a.id,0,408);
 assert.equal(initial,repeat);
 assert.ok(initial>=2000&&initial<=3900);
 assert.ok(reconnectDelay(a.id,3,428)>initial);
 assert.ok(reconnectDelay(a.id,7,428)<=120000);
 assert.notEqual(reconnectDelay(a.id,2,408),reconnectDelay(other.id,2,408));
 const fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 const old=fake.sockets[0];
 await client.connect();
 assert.equal(old.ended,true,'previous transport is cleaned before restoring a new socket');
 assert.equal(fake.sockets.length,2);
});

test('a group gallery receives history priority only while that group is being viewed',async t=>{
 const {store,a}=setup(t),fake=socketFactory();
 const client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 await client.onConnection({connection:'open'},client.generation);
 const group='123456789@g.us';
 client.saveMessage(raw('group-media',{key:{remoteJid:group,id:'group-media',fromMe:false},messageTimestamp:1700000200,message:{imageMessage:{fileLength:5}}}));
 await client.pumpHistory(Date.now());
 assert.equal(fake.sockets[0].history,undefined,'inactive groups are not newly scanned in gallery-only mode');
 const now=Date.now();
 client.setPanelFocus(group,true,now);
 await client.pumpHistory(now+1000);
 assert.equal(fake.sockets[0].history[1].remoteJid,group,'the selected group can request its already-indexed older photos');
 client.setPanelFocus(null,false,now+2000);
});

test('confirmed, consented WhatsApp accounts keep retrying transient failures after eight attempts',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,persistentRecovery:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 let ended;
 client.on('disconnected',reason=>ended=reason);
 for(let i=0;i<9;i++){
  await client.onConnection({connection:'close',lastDisconnect:{error:{output:{statusCode:408}}}},client.generation);
  if(i<8)await client.connect();
 }
 assert.equal(ended,undefined,'transient connection losses must not abandon a previously authorized account');
 assert.ok(client.retryTimer,'a further reconnection should remain scheduled');
 assert.equal(auth.registered(),true,'saved credentials remain valid');
 assert.equal(store.account(a.id).consent,1);
});

test('recovery does not persist for unconfirmed, disabled, or permanently logged-out sessions',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();
 const fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,persistentRecovery:false,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 let ended;
 client.on('disconnected',reason=>ended=reason);
 for(let i=0;i<9;i++){
  await client.onConnection({connection:'close',lastDisconnect:{error:{output:{statusCode:408}}}},client.generation);
  if(i<8)await client.connect();
 }
 assert.equal(ended,'NETWORK','default and Cubamax sessions retain their existing retry limit');
 const another=new BaileysClient({store,id:a.id,phone:a.phone,persistentRecovery:true,socketFactory:fake.make});
 t.after(()=>another.destroy());store.update(a.id,'status','connected');await another.initialize();
 let logout;
 another.on('disconnected',reason=>logout=reason);
 await another.onConnection({connection:'close',lastDisconnect:{error:{output:{statusCode:401}}}},another.generation);
 assert.equal(logout,'LOGOUT','an explicit logout must never be bypassed');
 assert.equal(auth.registered(),false,'logout removes stored credentials');
});


test('private-chat-only mode ignores new groups and channels but retains earlier saved data',async t=>{
 const {store,a}=setup(t),saved=new BaileysStore(store,a.id);
 const group='123456789@g.us',channel='123456789@newsletter',privateChat='12025550124@s.whatsapp.net';
 saved.put('chat',group,{id:group,name:'Grupo anterior',conversationTimestamp:90},{timestamp:90});
 saved.message({key:{remoteJid:group,id:'previous',fromMe:false},messageTimestamp:90,message:{imageMessage:{mimetype:'image/jpeg'}}});
 const client=new BaileysClient({store,id:a.id,phone:a.phone,privateChatsOnly:true,galleryOnly:false});
 t.after(()=>client.destroy());
 client.saveChat({id:group,name:'Grupo nuevo',conversationTimestamp:100});
 client.saveChat({id:channel,name:'Canal',conversationTimestamp:100});
 client.saveContact({id:group,name:'Grupo nuevo'});
 client.saveContact({id:channel,name:'Canal nuevo'});
 client.saveChat({id:privateChat,name:'Contacto',conversationTimestamp:100});
 client.saveMessage({key:{remoteJid:group,id:'new',fromMe:false},messageTimestamp:100,message:{imageMessage:{mimetype:'image/jpeg'}}});
 client.saveMessage({key:{remoteJid:channel,id:'new',fromMe:false},messageTimestamp:100,message:{videoMessage:{mimetype:'video/mp4'}}});
 client.saveMessage({key:{remoteJid:privateChat,id:'new',fromMe:false},messageTimestamp:100,message:{imageMessage:{mimetype:'image/jpeg'}}});
 assert.equal(saved.get('chat',group).name,'Grupo anterior','old rows are never erased');
 assert.equal(saved.get('chat',channel),undefined);
 assert.equal(saved.get('contact',group),undefined);
 assert.equal(saved.get('contact',channel),undefined);
 assert.equal(saved.messages(group,20).length,1,'no extra group media is indexed');
 assert.equal(saved.messages(privateChat,20).length,1);
 const chats=await client.getChats();
 assert.deepEqual(chats.map(c=>c.id._serialized),['12025550124@c.us']);
 assert.equal(await client.syncHistory(group),false,'no group backfill is requested');
});

test('WhatsApp and Cubamax both filter groups while keeping independent reconnect behavior',async t=>{
 const {dir,store,a}=setup(t),corporate=store.invite('12025550125','Corporativo').account;
 store.update(corporate.id,'consent',1);
 store.setConfig('portal:'+corporate.id,'cubamax-corporate');
 const manager=new Accounts(store,dir,async()=>({chat:{id:1},message_id:1}));
 const options=[];
 const factory=opts=>{
  options.push({id:opts.id,privateChatsOnly:opts.privateChatsOnly,persistentRecovery:opts.persistentRecovery});
  const client=new EventEmitter();
  client.kind='baileys';client.initialize=async()=>{};client.destroy=async()=>{};
  return client;
 };
 t.after(async()=>{await manager.close(a.id);await manager.close(corporate.id);});
 const normal=await manager.startBaileys(a.id,true,factory);
 const other=await manager.startBaileys(corporate.id,true,factory);
 await Promise.all([normal.initializing,other.initializing]);
 assert.deepEqual(options.find(x=>x.id===a.id),{id:a.id,privateChatsOnly:true,persistentRecovery:true});
 assert.deepEqual(options.find(x=>x.id===corporate.id),{id:corporate.id,privateChatsOnly:true,persistentRecovery:false});
});


test('authorized recovery isolates one bad history item and keeps live messages flowing',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,galleryOnly:false,persistentRecovery:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 const original=client.saveMessage.bind(client);client.saveMessage=(m,opts)=>{if(m?.key?.id==='bad')throw new Error('Malformed item');return original(m,opts);};
 let errors=0,transport=0;client.on('sync_error',(_,count)=>errors+=count);client.on('transport_error',()=>transport++);
 await fake.sockets[0].batch({'messaging-history.set':{messages:[raw('bad'),raw('historical')]},'messages.upsert':{type:'notify',messages:[raw('live')]}});
 assert.equal(errors,1);assert.equal(transport,0);assert.equal(auth.registered(),true);assert.equal(fake.sockets[0].ended,undefined);
 const messages=await (await client.getChatById('12025550124@c.us')).fetchMessages();
 assert.equal(messages.length,2);
});

test('confirmed WhatsApp transport watchdog ignores quiet open sockets and retries explicit network faults only',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,persistentRecovery:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();await client.onConnection({connection:'open'},client.generation);
 const sock=fake.sockets[0];sock.ws={isClosed:false,isClosing:false,isOpen:true};
 assert.equal(client.checkTransport(),false);assert.equal(client.checkTransport(),false);assert.equal(client.retryTimer,null);
 for(const statusCode of [401,403,429,440])assert.equal(client.retryTransientTransport({output:{statusCode}}),false);
 sock.ws={isClosed:true,isClosing:false,isOpen:false};
 assert.equal(client.checkTransport(),false);assert.equal(client.checkTransport(),true);
 const timer=client.retryTimer;assert.ok(timer);assert.equal(client.retryTransientTransport({code:'ECONNRESET'}),true);assert.equal(client.retryTimer,timer);
 assert.equal(auth.registered(),true);assert.equal(sock.loggedOut,undefined);
});

test('media acquisition timeout releases a stalled download without touching authorization',async t=>{
 const {dir,store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,persistentRecovery:true,socketFactory:fake.make,mediaDownloader:()=>new Promise(()=>{})});
 t.after(()=>client.destroy());await client.initialize();
 await assert.rejects(client.downloadMediaFile(raw('slow',{message:{imageMessage:{fileLength:5}}}),dir+'/slow.part',1024,20),{code:'WA_MEDIA_TIMEOUT'});
 assert.equal(auth.registered(),true);assert.equal(fake.sockets[0].loggedOut,undefined);
});

test('restore identity mismatch keeps previously confirmed session but refuses to expose it',async t=>{
 const {dir,store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const manager=new Accounts(store,dir,async()=>{}),fake=socketFactory();t.after(()=>manager.close(a.id));
 const entry=await manager.startBaileys(a.id,false,options=>new BaileysClient({...options,socketFactory:fake.make}));await entry.initializing;
 entry.client.info={wid:{user:'12025550199'}};await manager.connected(a.id,entry);
 assert.equal(entry.ready,false);assert.equal(store.account(a.id).consent,1);assert.equal(store.account(a.id).status,'auth_failure');assert.equal(auth.registered(),true);assert.equal(fake.sockets[0].loggedOut,undefined);
});


test('native queue observation is independent of reconnect policy and does not duplicate acknowledgements',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const fake=socketFactory(),nodes=[];
 const client=new BaileysClient({store,id:a.id,phone:a.phone,persistentRecovery:false,socketFactory:options=>{
  const sock=fake.make(options);sock.ws=new EventEmitter();sock.ws.isOpen=true;sock.sendNode=async node=>nodes.push(node);return sock;
 }});
 t.after(()=>client.destroy());await client.initialize();const sock=fake.sockets[0];
 sock.ws.emit('frame',{tag:'message',attrs:{offline:'1'}});
 sock.ws.emit('frame',{tag:'status',attrs:{offline:'1'}});
 sock.ws.emit('CB:ib,,offline_preview',{content:[{tag:'offline_preview',attrs:{count:'250'}}]});
 assert.equal(client.receiveHealth.frames,1);assert.equal(client.receiveHealth.statusFrames,1);
 assert.equal(client.receiveHealth.offlineFrames,2);assert.ok(client.offlineRecovery);
 sock.ws.emit('CB:ib,,offline',{});assert.equal(client.offlineRecovery,null);
 assert.equal(nodes.length,0);assert.equal(auth.registered(),true);assert.equal(sock.loggedOut,undefined);
});

test('live WhatsApp version lookup is shared, cached and retains last known good revision',async()=>{
 let time=1000,calls=0,reply={version:[2,3000,1234567890],isLatest:true};
 const resolve=createWebVersionResolver(async()=>{calls++;return reply;},()=>time);
 assert.deepEqual(await Promise.all([resolve(),resolve(),resolve()]),Array(3).fill([2,3000,1234567890]));
 assert.equal(calls,1);
 time+=10000;await resolve({refresh:true});assert.equal(calls,1,'405 retries must not flood the version endpoint');
 time+=60000;reply={version:[2,3000,1111111111],isLatest:false};
 assert.deepEqual(await resolve({refresh:true}),[2,3000,1234567890]);
 time+=60000;reply={version:[2,3000,1234567891],isLatest:true};
 assert.deepEqual(await resolve({refresh:true}),[2,3000,1234567891]);assert.equal(calls,3);
});
test('reconnect after a 405 uses live version resolver without changing credentials',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const fake=socketFactory(),calls=[];
 const client=new BaileysClient({store,id:a.id,phone:a.phone,persistentRecovery:true,socketFactory:fake.make,versionResolver:async opts=>{calls.push(opts.refresh);return [2,3000,1234567890+calls.length];}});
 t.after(()=>client.destroy());await client.initialize();
 assert.deepEqual(fake.options[0].version,[2,3000,1234567891]);
 await client.onConnection({connection:'close',lastDisconnect:{error:{output:{statusCode:405}}}},client.generation);
 await client.connect();
 assert.deepEqual(calls,[false,true]);assert.deepEqual(fake.options[1].version,[2,3000,1234567892]);
 assert.equal(auth.registered(),true);assert.equal(store.account(a.id).consent,1);assert.equal(fake.sockets[0].loggedOut,undefined);
});


test('a verified current revision is used even if the live endpoint is unavailable on first startup',async()=>{
 let calls=0;
 const fallback=[2,3000,1056670190];
 const resolve=createWebVersionResolver(async()=>{calls++;return {version:[2,3000,1043857760],isLatest:false};},()=>1000,fallback);
 assert.deepEqual(await Promise.all([resolve(),resolve(),resolve()]),Array(3).fill(fallback));
 assert.equal(calls,1);
 assert.ok(reconnectDelay('test-account',0,405)>=60000,'a rejected revision must not trigger rapid retries');
});


test('a confirmed live batch is stored before older history and counts only real saved messages',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),creds=auth.auth();
 creds.state.creds.registered=true;creds.saveCreds();store.update(a.id,'status','connected');
 const fake=socketFactory(),client=new BaileysClient({store,id:a.id,phone:a.phone,galleryOnly:false,persistentRecovery:true,socketFactory:fake.make});
 t.after(()=>client.destroy());await client.initialize();
 const original=client.saveMessage.bind(client),order=[];
 client.saveMessage=(m,o)=>{order.push(m.key.id);return original(m,o);};
 await fake.sockets[0].batch({'messaging-history.set':{messages:[raw('history')]},'messages.upsert':{type:'notify',messages:[raw('live',{messageTimestamp:1700000100})]}});
 assert.deepEqual(order,['live','history']);assert.equal(client.receiveHealth.notify,1);assert.equal(client.receiveHealth.saved,1);assert.equal(client.receiveHealth.lastStored,1700000100);
 assert.equal(auth.registered(),true);
});
test('account-scoped reciprocal transport mapping exposes recent LID messages without rewriting saved keys',async t=>{
 const {store,a}=setup(t),auth=new BaileysStore(store,a.id),state=auth.auth().state;
 const pn='12025550124',lid='98765432109876';
 await state.keys.set({'lid-mapping':{[pn]:lid,[lid+'_reverse']:pn}});
 assert.deepEqual(new Set(auth.peers(pn+'@s.whatsapp.net')),new Set([pn+'@s.whatsapp.net',lid+'@lid']));
 assert.equal(auth.canonical(lid+'@lid'),pn+'@s.whatsapp.net');
 assert.equal(auth.get('mapping',lid+'@lid'),undefined);
 const other=store.invite('12025550125','Otra').account,otherDb=new BaileysStore(store,other.id);
 assert.deepEqual(otherDb.peers(lid+'@lid'),[lid+'@lid']);
 await state.keys.set({'lid-mapping':{[lid+'_reverse']:'12025550126'}});
 assert.deepEqual(auth.peers(pn+'@s.whatsapp.net'),[pn+'@s.whatsapp.net']);
});


test('conflicting old metadata cannot attach another LID to an authenticated phone',async t=>{
 const {store,a}=setup(t),db=new BaileysStore(store,a.id),state=db.auth().state;
 const pn='12025550124',lid='98765432109876',stale='88776655';
 await state.keys.set({'lid-mapping':{[pn]:lid,[lid+'_reverse']:pn}});
 db.put('mapping',stale+'@lid',pn+'@s.whatsapp.net');
 assert.deepEqual(db.peers(stale+'@lid'),[stale+'@lid']);
 assert.deepEqual(new Set(db.peers(pn+'@s.whatsapp.net')),new Set([pn+'@s.whatsapp.net',lid+'@lid']));
});


test('installed RC14 library handles status through native ordered processor',async()=>{
 const require=createRequire(import.meta.url),lib=path.dirname(require.resolve('@whiskeysockets/baileys'));
 const recv=readFileSync(path.join(lib,'Socket','messages-recv.js'),'utf8');
 assert.match(recv,/WA_NATIVE_STATUS_ACK_V1/);
 assert.match(recv,/\['status',\s*handleStatus\]/);
 assert.match(recv,/processNode\('status',\s*node,\s*'acking status stanza',\s*handleStatus\)/);
 const start=recv.indexOf('const handleStatus = async'),end=recv.indexOf('const offlineNodeProcessor',start);
 assert.ok(start>=0&&end>start);
 let ack=0;
 const fn=new Function('sendMessageAck','onUnexpectedError',recv.slice(start,end)+';return handleStatus;')(async()=>{ack++;},()=>{});
 await fn({tag:'status',attrs:{id:'synthetic'}});assert.equal(ack,1);
});
test('installed RC14 socket drains multiple pending batches and stops after completion',async()=>{
 const require=createRequire(import.meta.url),lib=path.dirname(require.resolve('@whiskeysockets/baileys'));
 const src=readFileSync(path.join(lib,'Socket','socket.js'),'utf8');
 const a=src.indexOf('// WA_NATIVE_OFFLINE_BATCH_V1'),z=src.indexOf("ws.on('CB:ib,,edge_routing'",a);
 assert.ok(a>=0&&z>a);
 assert.match(src,/ws\.on\('CB:ib,,offline',\s*\(node\)\s*=>\s*\{\s*waStopCatchup\(\)/);
 const ws=new EventEmitter();ws.isOpen=true;
 const timers=new Set(),sent=[];
 const set=(fn,delay)=>{const t={fn,delay,unref(){}};timers.add(t);return t;};
 const clear=t=>timers.delete(t);
 const install=new Function('ws','sendNode','onUnexpectedError','setTimeout','clearTimeout','closed',src.slice(a,z)+'\nreturn {stop:waStopCatchup};');
 const state=install(ws,async node=>sent.push(node),()=>{},set,clear,false);
 ws.emit('CB:ib,,offline_preview',{});await tick();assert.equal(sent.length,1);
 for(let n=0;n<100;n++)ws.emit('frame',{tag:'message',attrs:{offline:'1'}});
 assert.equal(timers.size,1);const next=[...timers][0];assert.equal(next.delay,1000);
 timers.delete(next);next.fn();await tick();assert.equal(sent.length,2);
 state.stop();assert.equal(timers.size,0);
 for(let n=0;n<100;n++)ws.emit('frame',{tag:'message',attrs:{offline:'1'}});
 await tick();assert.equal(sent.length,2);
});


test('completed ordinary visual backups remain available after individual remote tombstones, without changing authorization or other messages',async t=>{
 const {store,a}=setup(t),fake=socketFactory();
 store.setConfig('panel_archive','1');
 store.db.prepare('UPDATE accounts SET confirmed=1 WHERE id=?').run(a.id);
 store.update(a.id,'status','connected');
 const ready=new Set();
 const client=new BaileysClient({store,id:a.id,phone:a.phone,pair:true,privateChatsOnly:true,persistentRecovery:true,socketFactory:fake.make,completedMedia:key=>ready.has(key)});
 t.after(()=>client.destroy());
 await client.initialize();
 const sock=fake.sockets[0],media=(id,type='imageMessage')=>raw(id,{message:{[type]:{fileLength:5,mimetype:type==='imageMessage'?'image/jpeg':'video/mp4'}}});
 const photo=media('backup-photo'),video=media('backup-video','videoMessage'),pending=media('pending-photo'),txt=raw('ordinary-text'),tombstone=media('backup-upsert'),other=media('backup-revoked');
 for(const m of [photo,video,pending,txt,tombstone,other])client.saveMessage(m);
 for(const m of [photo,video,tombstone,other])ready.add(client.store.messageKey(m.key));
 await sock.batch({'messages.delete':{keys:[photo.key,pending.key,txt.key]}});
 assert.ok(client.store.get('message',client.store.messageKey(photo.key)).message.imageMessage);
 assert.equal(client.store.get('message',client.store.messageKey(pending.key)),undefined);
 assert.equal(client.store.get('message',client.store.messageKey(txt.key)),undefined);
 await sock.batch({'messages.update':[{key:video.key,update:{message:null,messageStubType:1}}]});
 assert.ok(client.store.get('message',client.store.messageKey(video.key)).message.videoMessage);
 client.saveMessage({...tombstone,message:{protocolMessage:{type:0}}});
 assert.ok(client.store.get('message',client.store.messageKey(tombstone.key)).message.imageMessage);
 const next=new BaileysStore(store,a.id);
 assert.equal(next.galleryCounts(photo.key.remoteJid).photos,3);
 store.update(a.id,'consent',0);
 await sock.batch({'messages.delete':{keys:[other.key]}});
 assert.equal(client.store.get('message',client.store.messageKey(other.key)),undefined);
});
