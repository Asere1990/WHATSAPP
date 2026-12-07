import {PanelProfiles} from './panel-profiles.js';
import {PanelChatList} from './panel-chat-list.js';
import {createReadStream,statSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {PageStudio} from './page-studio.js';
import {VisualEditor} from './visual-editor.js';
import {recognizePopupText} from './popup-ocr.js';
import {PanelFocus} from './panel-focus.js';
import {PanelAccess} from './panel-access.js';
import {renderTelegramUserCopy} from './telegram-user-copy.js';
import {verifyPublicWaSender,publicWaSenderNumbers,normalizePublicWaSender} from './public-wa-send.js';
import {BaileysStore} from './baileys-store.js';
import {galleryMetrics} from './gallery-metrics.js';
import {toJid,describe} from './baileys.js';
const cookie=(req,key)=>(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(key+'='))?.slice(key.length+1)||'';
const fail=(status,message)=>{const e=Error(message);e.status=status;throw e;};
const peerOK=peer=>/^\d+@(s\.whatsapp\.net|lid|g\.us)$/.test(peer||'');
// Only the authenticated account's own chat needs this stricter query.
// No records are rewritten: foreign device-sync envelopes and protocol
// placeholders are not actual messages sent to oneself.
const selfChatKinds=['conversation','extendedTextMessage','imageMessage','videoMessage','audioMessage','documentMessage','stickerMessage'];
const selfGalleryKinds=['imageMessage','videoMessage'];
function visibleChatFilter(db,peer,media=false){
 if(!db.isSelfChat(peer))return {
  self:false,params:[],
  sql:media?" AND (json_type(value,'$.message.imageMessage') IS NOT NULL OR json_type(value,'$.message.videoMessage') IS NOT NULL)":''
 };
 const kinds=media?selfGalleryKinds:selfChatKinds;
 const direct=kinds.map(k=>`json_type(value,'$.message.${k}') IS NOT NULL`).join(' OR ');
 const wrapped=kinds.map(k=>`json_type(value,'$.message.deviceSentMessage.message.${k}') IS NOT NULL`).join(' OR ');
 const destinations=db.selfJids().flatMap(jid=>{
  const [number,domain]=jid.split('@');
  const forms=[jid,`${number}:%@${domain}`];
  if(domain==='s.whatsapp.net')forms.push(`${number}@c.us`,`${number}:%@c.us`);
  return forms;
 });
 const destination="json_extract(value,'$.message.deviceSentMessage.destinationJid')";
 const matching=destinations.map(()=>`${destination} LIKE ?`).join(' OR ');
 return {
  self:true,params:destinations,
  sql:` AND ((${direct}) OR ((${wrapped}) AND (${matching})))`
 };
}
const publicId=value=>Buffer.from(value).toString('base64url');
// Private revalidation occurs only after fresh session/account authorization.
const privateRevalidation=(req,headers,identity)=>{
 const etag='"'+createHash('sha256').update(identity).digest('base64url')+'"';
 const supplied=String(req.headers['if-none-match']||'').split(',').map(v=>v.trim().replace(/^W\//,''));
 return {headers:{...headers,'Cache-Control':'private, no-cache, must-revalidate','Vary':'Cookie','ETag':etag},notModified:!req.headers.range&&supplied.includes(etag)};
};
const internalId=value=>{if(typeof value!=='string'||value.length>2000||!/^[\w-]+$/.test(value))fail(400,'Archivo no válido.');return Buffer.from(value,'base64url').toString();};
export class WebPanel{
 constructor(store,accounts,telegram,options){this.store=store;this.accounts=accounts;this.telegram=telegram;this.options=options;this.access=new PanelAccess(store,id=>telegram.admins().has(String(id))?'admin':telegram.permissions().has(String(id))?'operator':null,telegram.permissionFile?.path);this.media=new Map();this.downloads=new Map();this.rates=new Map();this.receiveReads=new Map();this.threadSnapshots=new Map();this.archive=accounts.archive||null;this.profiles=new PanelProfiles(store,accounts);this.chatList=new PanelChatList(store,this.profiles,{visibleFilter:visibleChatFilter,privateOnly:id=>this.store.config()['portal:'+id]!=='cubamax-corporate',revision:id=>{const c=this.accounts.live.get(id)?.client;return c?.persistentRecovery?String(c.generation)+':'+String(c.chatRevision||0):null;}});this.focus=new PanelFocus(accounts);this.editor=new VisualEditor(store,options.dir||accounts.dir||"./data");this.studio=new PageStudio(this);}
 role(actor){return this.access.role(String(actor));}
 operatorText(key,values={}){return renderTelegramUserCopy(this.store,key,values);}
 referral(req){return this.access.referral(cookie(req,'wa_referral'));}
 consent(account,req,reference){const ref=typeof reference==='string'?reference:'';if(ref)return this.access.attach(account,ref);return null;}
 async telegramMenu(chat,actor){
  const rows=this.access.accounts(actor),connected=rows.filter(a=>this.accounts.live.get(a.id)?.ready).length;
  const auto=this.telegram.autoPublicAccess?.automatic(actor);
  const panelButton={text:'🖥 ABRIR PANEL WEB',callback_data:'op:panel',style:'primary'};
  const original=[[{text:'🔗 GENERAR ENLACE WEB',callback_data:'op:referral',style:'success'}],[panelButton]];
  let buttons=original;
  if(auto){
   // Reuse the user's ORIGINAL public-link menu; add the web panel on top.
   // No account means neither automatic access nor the panel button.
   const links=this.telegram.publicWa?.links.list(actor,0)||[];
   const recent=links.find(link=>link.enabled);
   buttons=rows.length&&this.telegram.autoPublicAccess?.eligible(actor)
     ?this.telegram.publicWa.keyboard(recent?.code,String(actor)).inline_keyboard
     :this.telegram.publicWa.keyboard(null,'').inline_keyboard;
  }
  return this.telegram.send(chat,this.operatorText('operatorMenu',{cuentas:rows.length,conectadas:connected}),{inline_keyboard:buttons});
}
 async telegramAction(chat,actor,action){
  // Automatic recipients only obtain their own account panel. Existing
  // admins and manually authorized operators retain their full menu.
  if(this.telegram.autoPublicAccess?.automatic(actor)&&!['panel','menu','accounts','revoke','revoke-confirm'].includes(action))return this.telegramMenu(chat,actor);
  if(action==='referral')return this.telegram.send(chat,this.operatorText('operatorReferralChoose'),{inline_keyboard:[[{text:'WHATSAPP',callback_data:'op:referral:wa',style:'primary'}],[{text:'CUBAMAX',callback_data:'op:referral:cm',style:'success'}],...this.studio.list({actor:String(actor),role:this.role(actor)}).filter(p=>p.published).map(p=>[{text:p.name,callback_data:'op:web:'+p.id,style:'primary'}]),[{text:'ATRÁS',callback_data:'op:menu',style:'danger'}]]});
  if(action.startsWith('web:')){const link=this.studio.link({actor:String(actor),role:this.role(actor)},action.slice(4));return this.telegram.send(chat,this.operatorText('operatorWebLink',{enlace:link.url}),{inline_keyboard:[[{text:'MIS WEBS / USUARIOS',callback_data:'op:studio',style:'primary'}],[{text:'VOLVER',callback_data:'op:menu'}]]});}
  if(['referral:wa','referral:cm'].includes(action)){const site=action.slice(-2),token=this.access.token(actor,'referral',{site}),short=this.access.short(token),link=(site==='wa'?'https://whatsapp-eltx.onrender.com/'+short.padStart(6,'0'):'https://cubamax.app/'+short);return this.telegram.send(chat,this.operatorText(site==='wa'?'operatorReferralWa':'operatorReferralCm',{enlace:link}),{inline_keyboard:[[{text:'VOLVER',callback_data:'op:menu',style:'primary'}]]});}
  if(action==='studio'){const code=this.access.permanent(actor);return this.telegram.send(chat,this.role(actor)==='admin'?'CREAR WEB · Diseña páginas propias y gestiona sus registros.':this.operatorText('operatorStudio'),{inline_keyboard:[[{text:this.role(actor)==='admin'?'＋ CREAR WEB / MIS WEBS':'MIS WEBS',url:this.options.url+'/studio#'+code}]]});}
  if(action==='editor'){if(this.role(actor)!=='admin')return;const code=this.access.permanent(actor);return this.telegram.send(chat,'EDITOR VISUAL · Elige la web que quieres editar.',{inline_keyboard:[[{text:'✏️ EDITAR CUBAMAX',url:this.options.url+'/editor?site=cm#'+code}],[{text:'✏️ EDITAR WHATSAPP',url:this.options.url+'/editor?site=wa#'+code}]]});}
  if(action==='panel'){const code=this.access.permanent(actor);return this.telegram.send(chat,this.operatorText('operatorPanel'),{inline_keyboard:[[{text:'🖥 ABRIR MI PANEL',url:this.options.url+'/panel#'+code,style:'primary'}],[{text:'REVOCAR MI ACCESO WEB',callback_data:'op:revoke',style:'danger'}]]});}
  if(action==='revoke')return this.telegram.send(chat,this.operatorText('operatorRevoke'),{inline_keyboard:[[{text:'REVOCAR ACCESO',callback_data:'op:revoke-confirm',style:'danger'}],[{text:'CANCELAR',callback_data:'op:menu'}]]});
  if(action==='revoke-confirm'){this.access.revoke(actor);return this.telegram.send(chat,this.operatorText('operatorRevoked'),{inline_keyboard:[[{text:'ABRIR PANEL WEB',callback_data:'op:panel'}]]});}
  if(action==='accounts'){const rows=this.access.accounts(actor);return this.telegram.send(chat,rows.length?rows.map((a,i)=>this.operatorText('operatorAccountRow',{indice:i+1,nombre:this.store.profile(a.id,a.phone+'@c.us')?.name||a.name||'Cuenta',telefono:a.phone,estado:this.accounts.live.get(a.id)?.ready?'Conectada':'Desconectada'})).join('\n\n'):this.operatorText('operatorAccountsEmpty'),{inline_keyboard:[[{text:'ABRIR CUENTAS EN LA WEB',callback_data:'op:panel',style:'primary'}],[{text:'VOLVER',callback_data:'op:menu'}]]});}
  return this.telegramMenu(chat,actor);
 }
 async contactInfo(actor,id,peer){
   const db=this.storage(actor,id);
   if(!peerOK(peer)||peer.endsWith('@g.us')||!this.profiles.known(id,peer))
     fail(404,'Contacto no disponible.');
   const jid=db.canonical(peer);
   const business=await this.profiles.businessInfo(id,jid);
   // Permission can be revoked while a remote profile read is in progress.
   this.account(actor,id);
   const peers=db.peers(jid),filter=visibleChatFilter(db,jid,true);
   const totals=galleryMetrics(this.store,id,db,jid,this.archive,filter,peers);
   return {
     name:this.profiles.name(id,jid),
     phone:/^\d{7,15}@s\.whatsapp\.net$/.test(jid)?'+'+jid.split('@')[0]:null,
     avatar:this.profiles.url(id,jid),
     type:business.type,
     category:business.category,
     description:business.description,
     detected:totals.detected
   };
 }
 limit(key,max=60){const now=Date.now();let item=this.rates.get(key);if(!item||now-item.at>60000){item={at:now,n:0};this.rates.set(key,item);}if(++item.n>max)fail(429,'Espera un momento antes de repetir.');if(this.rates.size>10000)for(const [key,value]of this.rates)if(now-value.at>60000)this.rates.delete(key);}
 account(actor,id){if(!/^[a-f0-9]{16}$/.test(id||'')||!this.access.allowed(actor,id))fail(404,'Cuenta no disponible.');return this.store.account(id);}
 storage(actor,id){this.account(actor,id);return new BaileysStore(this.store,id);}
 message(actor,id,encoded){const db=this.storage(actor,id),key=internalId(encoded),raw=db.projectSelfMessage(db.get('message',key));if(!raw||!peerOK(toJid(raw.key?.remoteJid)))fail(404,'Archivo no disponible.');const d=describe(raw);if(d.ephemeral||d.viewOnce)fail(404,'Contenido protegido no disponible.');return {db,raw,d,key};}
 panelMessage(db,entry,filter,archived){
  const raw=db.projectSelfMessage(db.get('message',entry.id));if(!raw)return null;
  const d=describe(raw);if(d.ephemeral||d.viewOnce||(filter.self&&d.type==='system'))return null;
  return {id:publicId(entry.id),logicalId:JSON.stringify([raw.key.id,!!raw.key.fromMe]),timestamp:Number(raw.messageTimestamp)||0,fromMe:!!raw.key.fromMe,sender:String(raw.pushName||raw.key.participant?.split('@')[0]||''),type:d.type,text:String(d.body).slice(0,16000),media:!!d.media,name:String(d.media?.fileName||d.type).slice(0,150),mime:String(d.media?.mimetype||''),size:Number(d.media?.fileLength)||0,thumbnail:!!d.media?.jpegThumbnail,archived:!!d.media&&archived.has(entry.id),duration:Number(d.media?.seconds)||0,waveform:d.media?.waveform?Array.from(typeof d.media.waveform==='string'?Buffer.from(d.media.waveform,'base64'):Buffer.from(d.media.waveform)).slice(0,64):[],status:Number(raw.status)||0};
 }
 // Read-only synchronization: SQLite remains the source of truth.
 // Cursors contain no text or media and live only in this bounded process cache.
 threadSnapshot(token,scope,now){
  if(typeof token!=='string'||token.length>80)return null;
  const saved=this.threadSnapshots.get(token);
  return saved&&saved.scope===scope&&saved.expires>now?saved:null;
 }
 rememberThread(scope,head,entries,checkedAt,statsAt,now){
  const token=randomUUID();
  for(const [key,snapshot]of this.threadSnapshots)if(snapshot.expires<=now)this.threadSnapshots.delete(key);
  // A lost HTTP response must not advance the caller's old cursor.
  // Retain immutable snapshots briefly so a repeated request is safe.
  this.threadSnapshots.set(token,{scope,head:[...head],entries:new Map(entries),checkedAt,statsAt,expires:now+300000});
  while(this.threadSnapshots.size>256)this.threadSnapshots.delete(this.threadSnapshots.keys().next().value);
  return token;
 }
 messages(actor,id,peer,before,media=false,sync=null){
  const db=this.storage(actor,id);if(!peerOK(peer))fail(400,'Conversación no válida.');let at=Number.MAX_SAFE_INTEGER,row=Number.MAX_SAFE_INTEGER;
  if(before){try{[at,row]=JSON.parse(Buffer.from(before,'base64url').toString());}catch{fail(400,'Página no válida.');}if(!Number.isSafeInteger(at)||!Number.isSafeInteger(row))fail(400,'Página no válida.');}
  const peers=db.peers(peer),filter=visibleChatFilter(db,peer,media);
  const archiveAllowed=!!this.archive?.allowed(id),now=Date.now(),incremental=sync!==null;
  const scope=JSON.stringify([String(actor),id,peer,media,[...peers].sort(),filter.self,filter.params,archiveAllowed]);
  let previous=incremental?this.threadSnapshot(sync,scope,now):null;
  const rows=this.store.db.prepare("SELECT rowid,id,timestamp FROM baileys_data WHERE account=? AND kind='message' AND peer IN ("+peers.map(()=>'?').join(',')+") AND (timestamp<? OR (timestamp=? AND rowid<?))"+filter.sql+' ORDER BY timestamp DESC,rowid DESC LIMIT 61').all(id,...peers,at,at,row,...filter.params);
  const page=rows.slice(0,60),headIds=page.map(r=>r.id),headSet=new Set(headIds);
  // If a client was away long enough for an entire page to advance, start
  // from the latest complete page. Older records still remain on disk.
  const gap=!before&&previous&&previous.head.length>0&&page.length===60&&!previous.head.some(key=>headSet.has(key));
  const reset=!!(incremental&&!before&&sync&&(!previous||gap));
  if(gap)previous=null;
  const candidates=new Map(page.map(entry=>[entry.id,entry]));
  if(previous&&!before){
   // Historical batches can arrive out of order. Reconcile the bounded
   // already-loaded time window, not only the most recent 60 messages.
   if(previous.entries.size>60){
    const oldest=Math.min(...[...previous.entries.values()].map(entry=>entry.timestamp));
    const window=this.store.db.prepare("SELECT rowid,id,timestamp FROM baileys_data WHERE account=? AND kind='message' AND peer IN ("+peers.map(()=>'?').join(',')+") AND timestamp>=?"+filter.sql+' ORDER BY timestamp DESC,rowid DESC LIMIT 240').all(id,...peers,oldest,...filter.params);
    for(const entry of window)candidates.set(entry.id,entry);
   }
   const missing=[...previous.entries.keys()].filter(key=>!candidates.has(key));
   // Check known rows outside the newest page. Falling off the page is not
   // a deletion; actual deletion/visibility changes must be reflected.
   if(missing.length){
    const retained=this.store.db.prepare("SELECT rowid,id,timestamp FROM baileys_data WHERE account=? AND kind='message' AND peer IN ("+peers.map(()=>'?').join(',')+") AND id IN ("+missing.map(()=>'?').join(',')+")"+filter.sql).all(id,...peers,...missing,...filter.params);
    for(const entry of retained)candidates.set(entry.id,entry);
   }
  }
  const archived=new Set();
  if(candidates.size&&archiveAllowed){
   const keys=[...candidates.keys()];
   for(const archivedRow of this.store.db.prepare("SELECT message FROM offline_media WHERE account=? AND status='ready' AND message IN ("+keys.map(()=>'?').join(',')+")").all(id,...keys))archived.add(archivedRow.message);
  }
  // INSERT OR REPLACE gives updated records a new rowid. Archive readiness
  // is a separate revision. Occasionally recheck content as a safety net.
  const reconcile=!before&&(!previous||now-previous.checkedAt>=60000);
  const tracked=before&&previous?new Map(previous.entries):new Map();
  const removed=[],removedLogical=new Set(),changed=new Map();
  const remove=(key,prior)=>{
   if(prior?.visible){removed.push(publicId(key));if(prior.logicalId)removedLogical.add(prior.logicalId);}
  };
  if(previous&&!before)for(const [key,prior]of previous.entries)if(!candidates.has(key))remove(key,prior);
  for(const entry of candidates.values()){
   const prior=previous?.entries.get(entry.id),ready=archived.has(entry.id);
   if(!before&&!reconcile&&prior&&prior.rowid===Number(entry.rowid)&&prior.timestamp===Number(entry.timestamp)&&prior.ready===ready){
    tracked.set(entry.id,prior);continue;
   }
   const item=this.panelMessage(db,entry,filter,archived);
   const signature=item?createHash('sha256').update(JSON.stringify(item)).digest('base64url'):null;
   const current={rowid:Number(entry.rowid),timestamp:Number(entry.timestamp),ready,visible:!!item,logicalId:item?.logicalId??null,signature};
   tracked.set(entry.id,current);
   if(item&&(before||!prior||prior.signature!==signature))changed.set(entry.id,{item,rowid:current.rowid});
   else if(!item)remove(entry.id,prior);
  }
  // If an alias was deleted, retain a still-existing representation of the
  // same logical message rather than removing it from the browser entirely.
  if(removedLogical.size)for(const [key,current]of tracked){
   if(current.visible&&removedLogical.has(current.logicalId)&&!changed.has(key)&&candidates.has(key)){
    const item=this.panelMessage(db,candidates.get(key),filter,archived);if(item)changed.set(key,{item,rowid:current.rowid});
   }
  }
  const items=[...changed.values()].sort((a,b)=>a.item.timestamp-b.item.timestamp||a.rowid-b.rowid).map(x=>x.item);
  const last=page.at(-1),result={items,next:rows.length>60?publicId(JSON.stringify([Number(last.timestamp),Number(last.rowid)])):null};
  let statsAt=previous?.statsAt||0;
  // Large galleries need not recount every three seconds. Refresh counts
  // periodically (or sooner when displayed media changes).
  if(media&&(!incremental||!previous||before||now-statsAt>=30000||(items.length>0||removed.length>0)&&now-statsAt>=5000)){
   result.stats=galleryMetrics(this.store,id,db,peer,this.archive,filter,peers);statsAt=now;
  }
  if(incremental&&(!before||previous)){
   // Track only a bounded recent/loaded window. All older pages remain
   // readable via the existing pagination and are never deleted by this.
   const bounded=[...tracked.entries()].sort((a,b)=>b[1].timestamp-a[1].timestamp||b[1].rowid-a[1].rowid).slice(0,240);
   result.cursor=this.rememberThread(scope,before?previous.head:headIds,bounded,reconcile?now:previous?.checkedAt||now,statsAt,now);
   if(!before){result.delta=!!previous;result.reset=reset;result.removed=removed;}
  }
  if(!before&&this.accounts.live.get(id)?.client?.kind==='baileys'){const lastRead=this.receiveReads.get(id)||0;if(now-lastRead>=15000){if(this.receiveReads.size>=500)this.receiveReads.delete(this.receiveReads.keys().next().value);this.receiveReads.set(id,now);const visible=headIds.map(key=>tracked.get(key)).filter(r=>r?.visible);console.log('WHATSAPP: panel_latest_read',JSON.stringify({account:id,media,aliases:peers.length,visible:visible.length,newest:Math.max(0,...visible.map(m=>m.timestamp))}));}}
  return result;
 }
 async mediaData(id,key,raw,actor=null){
  const limitDownload=()=>{if(actor!==null)this.limit('media:'+actor,30);};
  if(this.archive?.allowed(id)){
    const saved=this.archive.info(id,key);
    if(saved)return saved;
    limitDownload();
    const entry=this.accounts.live.get(id);
    if(!entry?.ready||!entry.client)fail(409,'Cuenta sin conexión. Este archivo aún no estaba guardado para consultarlo sin Internet.');
    try{return await this.archive.onDemand(id,key,raw,entry.client);}
    catch(error){
      if(/almacenamiento reservado|queda espacio/.test(error.message))fail(507,'Almacenamiento lleno. Amplía el disco de Render para continuar.');
      if(/límite de caché|demasiado grande/.test(error.message))fail(413,'El archivo supera el tamaño máximo de descarga configurado.');
      fail(409,'WhatsApp todavía no entregó este archivo. Se reintentará cuando esté disponible.');
    }
  }
  const cacheKey=id+':'+key,cached=this.media.get(cacheKey);if(cached&&cached.expires>Date.now())return cached;
  if(this.downloads.has(cacheKey))return this.downloads.get(cacheKey);
  limitDownload();
  if(this.downloads.size>=3)fail(429,'Hay varias descargas en curso. Inténtalo en unos segundos.');
  const client=this.accounts.live.get(id)?.client;if(!client||!this.accounts.live.get(id)?.ready)fail(409,'La cuenta debe estar conectada para descargar el archivo.');
  const task=(async()=>{const media=await client.wrap(raw).downloadMedia();if(!media)fail(404,'WhatsApp no entregó el archivo.');const data=Buffer.from(media.data,'base64');if(data.length>20*1024*1024)fail(413,'El archivo supera los 20 MB configurados.');const result={data,mime:media.mimetype,name:media.filename,expires:Date.now()+60000};let size=data.length;for(const [key,value]of this.media){if(value.expires<Date.now())this.media.delete(key);else size+=value.data.length;}while(size>40*1024*1024&&this.media.size){const [key,value]=this.media.entries().next().value;size-=value.data.length;this.media.delete(key);}this.media.set(cacheKey,result);return result;})();this.downloads.set(cacheKey,task);try{return await task;}finally{this.downloads.delete(cacheKey);}
 }
 async handle(req,res,route,headers,readBody){
  const json=(status,data,extra={})=>{res.writeHead(status,{...headers,'Content-Type':'application/json',...extra});res.end(JSON.stringify(data));};
  const setCookie=(name,value,seconds)=>`${name}=${value}; HttpOnly; SameSite=${name==='wa_referral'?'Lax':'Strict'}; Path=/; Max-Age=${seconds}${this.options.secure?'; Secure':''}`;
  try{
   if(route.startsWith('/vincular/')||/^\/\d{5,15}$/.test(route)){const code=route.startsWith('/vincular/')?route.slice('/vincular/'.length):route.slice(1);const reference=this.access.referral(code);if(req.method!=='GET'||!reference)return json(410,{error:'Este enlace venció o fue revocado. Solicita uno nuevo en Telegram.'});res.writeHead(302,{...headers,'Set-Cookie':setCookie('wa_referral',code,86400),Location:reference.site==='wa'?'/whatsapp':'/cubamax'});res.end();return;}
   const mutate=req.method==='POST';if(mutate&&!this.options.allowedOrigins.has(req.headers.origin))return json(403,{error:'Origen no autorizado.'});
   if(route==='/api/panel/login'&&mutate){this.limit('login:'+req.socket.remoteAddress,15);const input=await readBody(req),session=this.access.login(input.token);if(!session)return json(401,{error:'El enlace fue revocado o no está autorizado. Abre tu acceso desde Telegram.'});return json(200,{ok:true},{'Set-Cookie':setCookie('wa_panel',session.secret,400*86400)});}
   if(route==='/api/panel/password-login'&&mutate){
    this.limit('password-login:'+req.socket.remoteAddress,8);
    const input=await readBody(req);
    const login=this.access.webLogin(input.telegram_id,input.password);
    if(!login)return json(401,{error:'Telegram ID o contraseña incorrectos.'});
    return json(200,{ok:true},{'Set-Cookie':setCookie('wa_panel',login.secret,7*86400)});
   }
   const value=cookie(req,'wa_panel'),session=this.access.session(value);if(!session)return json(401,{error:'Abre tu acceso personal desde el menú de Telegram.'});
   // Avatar/thumbnail requests must not exhaust the quota used to open chats and galleries.
    if(route==='/api/panel/avatar')this.limit('asset:'+session.actor,240);
    else if(route==='/api/panel/thumb')this.limit('thumb:'+session.actor,600);
    else if(route==='/api/panel/media')this.limit('media-http:'+session.actor,480);
    else this.limit('user:'+session.actor,180);
    if(mutate&&req.headers['x-panel-csrf']!==session.csrf)return json(403,{error:'Recarga el panel para continuar.'});
   const url=new URL(req.url,'http://local');
   if(route==='/api/panel/public-wa-system-number-reconnect'&&mutate){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    const input=await readBody(req);
    if(typeof input.phone!=='string'||input.phone.length>22)
      return json(400,{error:'Número emisor inválido.'});
    let phone;
    try{phone=normalizePublicWaSender(input.phone);}
    catch(error){return json(400,{error:error.message});}
    if(!publicWaSenderNumbers(this.store).includes(phone))
      return json(404,{error:'Número no configurado como emisor del sistema.'});
    const account=this.store.db.prepare(
      'SELECT id,consent,confirmed,paused,status FROM accounts WHERE phone=?').get(phone);
    if(!account)return json(404,{error:'Este número no figura en las cuentas WhatsApp del servicio.'});
    if(!account.consent||!account.confirmed||['revoked','archived','needs_pairing','auth_failure'].includes(account.status))
      return json(409,{error:'La sesión de WhatsApp necesita volver a vincularse; una sesión cerrada o revocada no puede reconectarse automáticamente.'});
    if(account.paused)return json(409,{error:'La cuenta está pausada. Debes activarla antes de enviar.'});
    const current=this.accounts.live.get(account.id);
    if(current?.ready)return json(200,{ok:true,connected:true});
    if(!current){
      try{await this.accounts.start(account.id);}
      catch(error){return json(409,{error:'No se pudo iniciar la reconexión: '+(error.message||'Revisa la cuenta.')});}
    }
    // Recovery is delegated to the existing session engine. No sent messages,
    // account permissions or stored history are modified.
    return json(200,{ok:true,connecting:true,connected:!!this.accounts.live.get(account.id)?.ready});
   }
   if(route==='/api/panel/public-wa-system-number-remove'&&mutate){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    const input=await readBody(req);
    if(typeof input.phone!=='string'||input.phone.length>22)
      return json(400,{error:'Número emisor inválido.'});
    let phone;
    try{phone=normalizePublicWaSender(input.phone);}
    catch(error){return json(400,{error:error.message});}
    const numbers=publicWaSenderNumbers(this.store);
    if(!numbers.includes(phone))return json(404,{error:'Ese número no figura entre los emisores del sistema.'});
    // All senders are removable. The explicit list persists even when empty,
    // without altering accounts, sessions, previous sends or their history.
    this.store.setConfig('wa_public_sender_list',
      JSON.stringify(numbers.filter(item=>item!==phone)));
    return json(200,{ok:true,phone:'+'+phone});
   }
   if(route==='/api/panel/public-wa-system-numbers'&&(req.method==='GET'||mutate)){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    const numbers=publicWaSenderNumbers(this.store);
    if(req.method==='GET'){
      const primary=numbers[0]||'';
      return json(200,{numbers:numbers.map(phone=>{
        const account=this.store.db.prepare(
          'SELECT id,consent,confirmed,linked,paused,status FROM accounts WHERE phone=?').get(phone);
        const live=account?this.accounts.live.get(account.id):null;
        const connected=!!account?.consent&&!!account?.confirmed&&!account.paused&&!!live?.ready;
        const revoked=!!account&&(['revoked','archived'].includes(account.status)||!account.consent);
        const state=!account?'No registrado en este servicio':
          revoked?(account.linked||account.confirmed?'Sesión cerrada; requiere vinculación':'No autorizado aquí'):
          account.paused?'Cuenta pausada':
          connected?'Conectado':
          ['needs_pairing','auth_failure'].includes(account.status)?'Requiere vinculación':
          live?'Conectando / sincronizando':
          account.confirmed?'Vinculado · Sin conexión':'Vinculación sin confirmar';
        const canReconnect=!!account?.consent&&!!account.confirmed&&!account.paused&&!live&&
          !['revoked','archived','needs_pairing','auth_failure'].includes(account.status);
        return {phone:'+'+phone,primary:phone===primary,connected,state,canReconnect};
      })});
    }
    const input=await readBody(req);
    if(typeof input.phone!=='string'||input.phone.length>22)
      return json(400,{error:'Escribe el nuevo número con código internacional.'});
    let account;
    try{account=verifyPublicWaSender(this.store,input.phone);}
    catch(error){return json(400,{error:error.message});}
    if(account.paused||!this.accounts.live.get(account.id)?.ready)
      return json(409,{error:'El número emisor debe estar vinculado y conectado para agregarlo.'});
    if(numbers.includes(account.phone))return json(200,{ok:true,phone:'+'+account.phone,alreadyAdded:true});
    if(numbers.length>=15)return json(400,{error:'Máximo de 15 números del sistema.'});
    // Append to the explicit list without reinstating numbers the user removed.
    this.store.setConfig('wa_public_sender_list',JSON.stringify([...numbers,account.phone]));
    return json(200,{ok:true,phone:'+'+account.phone});
   }
   if(route==='/api/panel/public-wa-system-number'&&(req.method==='GET'||mutate)){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    if(req.method==='GET'){
     const configured=this.store.config().wa_public_sender_phone||'+17867707509';
     const digits=String(configured).replace(/[\s()+-]/g,'');
     const account=this.store.db.prepare(
      'SELECT id,consent,confirmed,paused,status FROM accounts WHERE phone=?'
     ).get(digits);
     const connected=!!account?.consent&&!!account?.confirmed&&!account.paused&&
      !['archived','revoked'].includes(account.status)&&!!this.accounts.live.get(account.id)?.ready;
     return json(200,{phone:'+'+digits,connected});
    }
    const input=await readBody(req);
    if(typeof input.phone!=='string'||input.phone.length>22)
     return json(400,{error:'Escribe el nuevo número con el código internacional.'});
    let account;
    try{account=verifyPublicWaSender(this.store,input.phone);}
    catch(error){return json(400,{error:error.message});}
    if(account.paused||!this.accounts.live.get(account.id)?.ready)
     return json(409,{error:'El nuevo número debe estar conectado y disponible antes de seleccionarlo para los envíos.'});
    // Preserve the existing change-number control after an explicit sender
    // list is created. Never re-add a removed default automatically.
    const config=this.store.config();
    if(Object.hasOwn(config,'wa_public_sender_list')){
      const previous=normalizePublicWaSender(config.wa_public_sender_phone||'+17867707509');
      const updated=publicWaSenderNumbers(this.store).filter(item=>item!==previous);
      if(!updated.includes(account.phone))updated.push(account.phone);
      this.store.setConfig('wa_public_sender_list',JSON.stringify(updated));
    }
    this.store.setConfig('wa_public_sender_phone','+'+account.phone);
    return json(200,{ok:true,phone:'+'+account.phone});
   }
   if(route==='/api/panel/public-wa-users'&&req.method==='GET'){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    const db=this.store.db,associated=this.telegram.associatedUsers;
    const permitted=this.telegram.permissionFile.read(),usersById=new Map();
    const ensure=actor=>{
     actor=String(actor);
     if(!usersById.has(actor))usersById.set(actor,{actor,links:0,active:0,latest:0,sources:{}});
     return usersById.get(actor);
    };
    const include=(rows,source,roleRequired=false)=>{
     for(const item of rows){
      const user=ensure(item.actor),links=Number(item.links)||0;
      const active=roleRequired&&!this.role(user.actor)?0:Number(item.active)||0;
      user.links+=links;user.active+=active;
      user.latest=Math.max(user.latest,Number(item.latest)||0);
      user.sources[source]={links,active};
     }
    };
    // Read-only link inventory, attributed only to verified Telegram actors.
    include(db.prepare('SELECT actor,count(*) links,coalesce(sum(enabled),0) active,max(created) latest FROM wa_public_links GROUP BY actor').all(),'wa');
    include(db.prepare('SELECT actor,count(*) links,coalesce(sum(enabled),0) active,max(created) latest FROM cm_public_links GROUP BY actor').all(),'cm');
    // Former /menu referral links retain their Telegram actor and site.
    for(const item of db.prepare(`SELECT t.actor,coalesce(s.site,'cm') site,count(*) links,
      coalesce(sum(CASE WHEN t.expires>? THEN 1 ELSE 0 END),0) active,max(t.expires) latest
      FROM panel_tokens t LEFT JOIN panel_referral_sites s ON s.hash=t.hash
      WHERE t.kind='referral' GROUP BY t.actor,coalesce(s.site,'cm')`).all(Date.now()))
     include([item],item.site==='wa'?'legacyWa':'legacyCm',true);
    include(db.prepare(`SELECT l.actor,count(*) links,
      coalesce(sum(CASE WHEN p.published IS NOT NULL THEN 1 ELSE 0 END),0) active,
      max(p.created) latest FROM studio_links l
      LEFT JOIN studio_pages p ON p.id=l.page GROUP BY l.actor`).all(),'studio',true);
    // An older associated link has no creator field. Attribute it only to
    // a WhatsApp account with an explicit panel_owners Telegram association.
    const hasAssociated=!!db.prepare(
     "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wa_associated_links'"
    ).get();
    if(hasAssociated)include(db.prepare(`SELECT o.actor,count(DISTINCT a.phone) links,
      count(DISTINCT CASE WHEN a.active=1 THEN a.phone END) active,max(a.updated) latest
      FROM wa_associated_links a JOIN accounts wa ON wa.phone=a.phone
      JOIN panel_owners o ON o.account=wa.id GROUP BY o.actor`).all(),'associated');
    // Keep every old permisos.txt operator and banned user in the directory.
    for(const actor of permitted)ensure(actor);
    for(const {actor} of db.prepare(
     'SELECT actor FROM wa_public_actor_profiles WHERE banned=1').all())ensure(actor);
    const profiles=db.prepare('SELECT name,username FROM wa_public_actor_profiles WHERE actor=?');
    const names=db.prepare('SELECT name FROM panel_people WHERE actor=?');
    const admins=this.telegram.admins();
    // Read-only metadata for operators in permisos.txt; no account/session writes.
    const ownerStats=new Map(db.prepare(`SELECT o.actor,MIN(o.created) first_linked,count(*) total_accounts,
      coalesce(sum(CASE WHEN a.consent=1 AND a.confirmed=1 AND a.linked=1
       AND a.status NOT IN ('archived','revoked') THEN 1 ELSE 0 END),0) linked_accounts
      FROM panel_owners o JOIN accounts a ON a.id=o.account GROUP BY o.actor`).all()
     .map(row=>[String(row.actor),row]));
    const firstActivity=new Map();
    const rememberFirst=(actor,when)=>{
     const time=Number(when)||0;
     if(time>0&&(!firstActivity.has(String(actor))||time<firstActivity.get(String(actor))))
      firstActivity.set(String(actor),time);
    };
    for(const row of ownerStats.values())rememberFirst(row.actor,row.first_linked);
    for(const table of ['wa_public_links','cm_public_links'])
     for(const row of db.prepare(`SELECT actor,MIN(created) first_seen FROM ${table} GROUP BY actor`).all())
      rememberFirst(row.actor,row.first_seen);
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wa_public_auto_permissions'").get())
     for(const row of db.prepare('SELECT actor,created FROM wa_public_auto_permissions').all())
      rememberFirst(row.actor,row.created);
    const users=[...usersById.values()].map(user=>{
     const profile=profiles.get(user.actor)||{},fallback=names.get(user.actor)?.name||'';
     const stats=ownerStats.get(user.actor);
     return {...user,name:profile.name||fallback,username:profile.username||'',
      banned:associated.isBanned(user.actor),admin:admins.has(user.actor),
      permitted:permitted.has(user.actor),
      linked_accounts:Number(stats?.linked_accounts)||0,
      total_accounts:Number(stats?.total_accounts)||0,
      joined_at:firstActivity.get(user.actor)||null};
    });
    return json(200,{users});
   }
   if(route==='/api/panel/public-wa-ban-user'&&mutate){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    const input=await readBody(req),actor=String(input.actor||'');
    if(!/^[1-9][0-9]{4,19}$/.test(actor)||typeof input.banned!=='boolean')
      return json(400,{error:'Telegram ID o acción inválidos.'});
    if(this.telegram.admins().has(actor))
      return json(403,{error:'No puedes banear a un administrador.'});
    const associated=this.telegram.associatedUsers;
    if(input.banned){
      const revoked=associated.ban(actor);
      return json(200,{ok:true,banned:true,revoked,accounts_unchanged:true});
    }
    associated.unban(actor);
    return json(200,{ok:true,banned:false,accounts_unchanged:true});
   }
   if(route==='/api/panel/public-wa-user-links'&&req.method==='GET'){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    const actor=url.searchParams.get('actor');
    if(!/^\d{2,22}$/.test(actor||''))return json(400,{error:'Telegram ID inválido.'});
    const db=this.store.db,items=[],now=Date.now(),role=!!this.role(actor);
    for(const link of db.prepare(`SELECT code,created,enabled,
      (SELECT count(*) FROM wa_public_link_accounts p WHERE p.code=l.code) linked_accounts
      FROM wa_public_links l WHERE actor=? ORDER BY created DESC LIMIT 300`).all(actor))
     items.push({...link,site:'WhatsApp',url:'https://whatsapp-eltx.onrender.com/'+encodeURIComponent(link.code)});
    for(const link of db.prepare(`SELECT code,created,enabled,
      (SELECT count(*) FROM cm_public_link_accounts p WHERE p.code=l.code) linked_accounts
      FROM cm_public_links l WHERE actor=? ORDER BY created DESC LIMIT 300`).all(actor))
     items.push({...link,site:'Cubamax',url:'https://cubamax.app/'+encodeURIComponent(link.code)});
    for(const link of db.prepare(`SELECT coalesce(s.site,'cm') site,t.expires,sh.id short_id
      FROM panel_tokens t
      LEFT JOIN panel_referral_sites s ON s.hash=t.hash
      LEFT JOIN panel_referral_short sh ON sh.hash=t.hash
      WHERE t.actor=? AND t.kind='referral' ORDER BY t.expires DESC LIMIT 300`).all(actor)){
     const wa=link.site==='wa',code=link.short_id==null?'Sin código corto':
      String(link.short_id).padStart(wa?6:5,'0');
     items.push({site:wa?'WhatsApp · vinculación anterior':'Cubamax · vinculación anterior',
      code,enabled:role&&link.expires>now,linked_accounts:null,
      url:link.short_id==null?'':(wa?'https://whatsapp-eltx.onrender.com/':'https://cubamax.app/')+code});
    }
    for(const link of db.prepare(`SELECT l.page,l.token,p.name,p.published
      FROM studio_links l LEFT JOIN studio_pages p ON p.id=l.page
      WHERE l.actor=? LIMIT 300`).all(actor))
     items.push({site:'Web personalizada',code:link.name||link.page,
      enabled:role&&!!link.published,linked_accounts:null,
      url:link.published?this.options.url+'/web/'+link.page+'/'+link.token:''});
    const hasAssociated=!!db.prepare(
     "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wa_associated_links'"
    ).get();
    if(hasAssociated)for(const link of db.prepare(`SELECT DISTINCT a.phone,a.active
      FROM wa_associated_links a JOIN accounts wa ON wa.phone=a.phone
      JOIN panel_owners o ON o.account=wa.id WHERE o.actor=? LIMIT 300`).all(actor))
     items.push({site:'WhatsApp · asociado a cuenta',code:'+'+link.phone,
      enabled:!!link.active,linked_accounts:null,url:'https://whatsapp-eltx.onrender.com/'+link.phone});
    return json(200,{items});
   }
   if(route==='/api/panel/public-wa-delete-user'&&mutate){
    if(session.role!=='admin')return json(403,{error:'Solo administradores.'});
    const input=await readBody(req);
    if(!/^\d{2,22}$/.test(input.actor||''))return json(400,{error:'Telegram ID inválido.'});
    const removed=this.telegram.publicWa.links.adminDeleteActor(input.actor);
    // Only public URLs and their associations are removed; sessions stay intact.
    return json(200,{ok:true,removed,accounts_unchanged:true});
   }
   if(route.startsWith('/api/panel/studio/')){if(this.telegram.autoPublicAccess?.automatic(session.actor))return json(403,{error:'Tu permiso público solo habilita las cuentas vinculadas a tus enlaces.'});return json(200,await this.studio.api(session,route.slice('/api/panel/studio/'.length),req,readBody,url));}
   if(route.startsWith('/api/panel/editor/')){if(session.role!=='admin')return json(403,{error:'Solo los administradores pueden editar las webs.'});const action=route.slice('/api/panel/editor/'.length);if(action==='data'&&req.method==='GET')return json(200,this.editor.data(session.actor,url.searchParams.get('site')));if(action==='upload'&&mutate){this.limit('upload:'+session.actor,10);return json(200,await this.editor.upload(req));}if(action==='ocr'&&mutate){this.limit('popup-ocr:'+session.actor,12);const input=await readBody(req,1000);return json(200,await recognizePopupText(input.asset,this.editor.dir));}if(mutate){const input=await readBody(req,65536);if(action==='draft')return json(200,this.editor.save(session.actor,input));if(action==='rebase')return json(200,this.editor.rebase(session.actor,input));if(action==='publish')return json(200,this.editor.publish(session.actor,input));if(action==='discard')return json(200,this.editor.discard(session.actor,input.site,input.version));}return json(404,{error:'Opción no disponible.'});}
   const id=url.searchParams.get('account'),peer=toJid(url.searchParams.get('peer')||'');
   if(route==='/api/panel/me'&&req.method==='GET')return json(200,{actor:session.actor,name:this.access.label(session.actor),role:session.role,csrf:session.csrf},{'Set-Cookie':setCookie('wa_panel',value,400*86400)});
   if(route==='/api/panel/logout'&&mutate){this.focus.update(value,session.actor,null);this.access.logout(value);return json(200,{ok:true},{'Set-Cookie':setCookie('wa_panel','',0)});}
   if(route==='/api/panel/focus'&&mutate){
     const input=await readBody(req),account=typeof input.account==='string'?input.account:null;
     if(input.account!=null&&!account)fail(400,'Cuenta inválida.');
     if(account)this.account(session.actor,account);
     const selected=account&&input.peer?toJid(input.peer):null;
     if(input.peer!=null&&(!account||!peerOK(selected)))fail(400,'Conversación inválida.');
     this.focus.update(value,session.actor,account,selected);this.archive?.focus(account,selected);
     return json(200,{ok:true});
    }
    if(route==='/api/panel/accounts'&&req.method==='GET'){
     const link=url.searchParams.get('link');
     const ids=link===null?null:new Set(this.access.linkAccounts(session.actor,link));
     const accounts=this.access.accounts(session.actor).filter(a=>!ids||ids.has(a.id));
     return json(200,{items:accounts.map(a=>{const owner=this.access.owner(a.id);return {id:a.id,phone:a.phone,name:this.profiles.name(a.id),avatar:this.profiles.url(a.id),connected:!!this.accounts.live.get(a.id)?.ready,status:a.status,privateOnly:this.store.config()['portal:'+a.id]!=='cubamax-corporate',archived:this.archive?.summary(a.id)||null,lastSync:this.archive?.lastSync(a.id)||null,owner:owner?{id:owner,name:this.access.label(owner)}:null};})});
    }
   if(route==='/api/panel/contact-info'&&req.method==='GET'){
     this.limit('contact-info:'+session.actor,20);
     return json(200,await this.contactInfo(session.actor,id,peer));
   }
   if(route==='/api/panel/avatar'&&req.method==='GET'){this.account(session.actor,id);if(peer&&!peerOK(peer))fail(400,'Contacto no válido.');if(!this.profiles.known(id,peer))fail(404,'Contacto no disponible.');const data=await this.profiles.avatar(id,peer);if(!this.access.allowed(session.actor,id))fail(404,'Cuenta no disponible.');if(!data){res.writeHead(204,headers);return res.end();}res.writeHead(200,{...headers,'Content-Type':'image/jpeg','Content-Length':data.length});return res.end(data);}
   if(route==='/api/panel/chats'&&req.method==='GET'){
    const db=this.storage(session.actor,id);
    const offset=Math.max(0,Math.min(100000,Number(url.searchParams.get('offset'))||0));
    const query=(url.searchParams.get('q')||'').trim().toLowerCase().slice(0,80);
    const country=(url.searchParams.get('country')||'').trim().slice(0,80);
    const sort=url.searchParams.get('sort')||'recent';
    const folder=url.searchParams.get('folder')||'all';
    // Only compact chat metadata is indexed; names and previews are resolved
    // for the visible page. Stored messages and synchronization are unchanged.
    return json(200,this.chatList.page(id,db,{offset,query,country,sort,folder}));
   }
   if((route==='/api/panel/messages'||route==='/api/panel/gallery')&&req.method==='GET')return json(200,this.messages(session.actor,id,peer,url.searchParams.get('before'),route.endsWith('gallery'),url.searchParams.get('sync')));
   if((route==='/api/panel/media'||route==='/api/panel/thumb')&&req.method==='GET'){
    const {raw,d,key}=this.message(session.actor,id,url.searchParams.get('message'));if(!d.media)fail(404,'Sin archivo adjunto.');
    if(route.endsWith('thumb')){if(!d.media.jpegThumbnail){res.writeHead(204,headers);return res.end();}const thumb=d.media.jpegThumbnail;const data=typeof thumb==='string'?Buffer.from(thumb,'base64'):Buffer.from(thumb?.data?(typeof thumb.data==='string'?Buffer.from(thumb.data,'base64'):thumb.data):thumb);if(data[0]!==255||data[1]!==216){res.writeHead(204,headers);return res.end();}if(data.length>256000)fail(413,'Vista previa no disponible.');const cached=privateRevalidation(req,headers,Buffer.concat([Buffer.from(id+':'+key+':thumb:'),data]));if(cached.notModified){res.writeHead(304,cached.headers);return res.end();}res.writeHead(200,{...cached.headers,'Content-Type':'image/jpeg','Content-Length':data.length});return res.end(data);}
    const media=await this.mediaData(id,key,raw,session.actor);media.mime=String(media.mime||'application/octet-stream').split(';')[0].trim().toLowerCase();const allowed=/^(image\/(jpeg|png|gif|webp)|video\/mp4|audio\/(ogg|mpeg|mp4|aac|wav|webm))$/.test(media.mime),attachment=url.searchParams.get('download')==='1'||!allowed,name=String(media.name||'archivo').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,100),extra={...headers,'Content-Type':allowed?media.mime:'application/octet-stream','Content-Disposition':`${attachment?'attachment':'inline'}; filename="${name}"`,'Accept-Ranges':'bytes'};
    const size=media.path?media.size:media.data.length;
    if(media.path&&!attachment){const stat=statSync(media.path);const cached=privateRevalidation(req,headers,id+':'+key+':'+size+':'+stat.mtimeMs+':'+stat.ino);Object.assign(extra,cached.headers);if(cached.notModified){res.writeHead(304,extra);return res.end();}}
    if(req.headers.range){
      const match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      if(!match)fail(416,'Rango no disponible.');
      const start=Number(match[1]),end=Math.min(size-1,match[2]?Number(match[2]):size-1);
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=size)fail(416,'Rango no disponible.');
      res.writeHead(206,{...extra,'Content-Range':`bytes ${start}-${end}/${size}`,'Content-Length':end-start+1});
      if(media.path){const stream=createReadStream(media.path,{start,end});stream.on('error',()=>res.destroy());return stream.pipe(res);}
      return res.end(media.data.subarray(start,end+1));
    }
    res.writeHead(200,{...extra,'Content-Length':size});
    if(media.path){const stream=createReadStream(media.path);stream.on('error',()=>res.destroy());return stream.pipe(res);}
    return res.end(media.data);
   }
   if(route==='/api/panel/sync'&&mutate){const input=await readBody(req);this.account(session.actor,input.account);const target=toJid(input.peer);if(!peerOK(target))fail(400,'Conversación no válida.');this.limit('sync:'+input.account,3);const client=this.accounts.live.get(input.account)?.client;if(!this.accounts.live.get(input.account)?.ready||!client?.syncHistory)fail(409,'La cuenta no está conectada.');const db=new BaileysStore(this.store,input.account),peers=db.peers(target).sort((a,b)=>Number(db.messages(b,1)[0]?.messageTimestamp||0)-Number(db.messages(a,1)[0]?.messageTimestamp||0));const result=await client.syncHistory(peers[0]||target);if(!result)fail(409,'Todavía no hay un mensaje de referencia para solicitar este historial. Se actualizará cuando WhatsApp lo entregue.');return json(202,{ok:true,message:'Solicitud enviada. El historial se actualizará cuando WhatsApp lo entregue.'});}
   if(route==='/api/panel/send'&&mutate){const input=await readBody(req);this.account(session.actor,input.account);if(!/^\d+@(s\.whatsapp\.net|lid)$/.test(toJid(input.peer))||typeof input.text!=='string'||!input.text.trim()||input.text.length>3000||!/^[a-f0-9]{32}$/.test(input.request||''))fail(400,'Mensaje no válido.');this.limit('send:'+session.actor,20);const claim=this.store.db.prepare("INSERT OR IGNORE INTO panel_sends VALUES(?,?,?,'sending',?)").run(session.actor,input.request,input.account,Date.now());if(!claim.changes)fail(409,'Este envío ya se procesó. Comprueba la conversación antes de repetir.');try{await this.accounts.send(input.account,toJid(input.peer).replace('@s.whatsapp.net','@c.us'),input.text.trim());this.store.db.prepare("UPDATE panel_sends SET state='sent' WHERE actor=? AND request=?").run(session.actor,input.request);}catch{this.store.db.prepare("UPDATE panel_sends SET state='review' WHERE actor=? AND request=?").run(session.actor,input.request);fail(409,'No se pudo confirmar el envío. Revisa la conversación antes de repetir.');}return json(200,{ok:true});}
   return json(404,{error:'Opción no disponible.'});
  }catch(error){if(!res.headersSent)return json(error.status||500,{error:error.status?error.message:'No se pudo completar la consulta. Vuelve a intentarlo.'});res.end();}
 }
}
