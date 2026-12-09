import { EventEmitter } from 'node:events';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createWriteStream} from 'node:fs';
import makeWASocket,{ Browsers, DisconnectReason, normalizeMessageContent, jidNormalizedUser, downloadMediaMessage, fetchLatestWaWebVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import {isSystemAccount} from './system-config.js';
import { BaileysStore } from './baileys-store.js';
import {oldestChatHistoryAnchor} from './history-recovery-anchors.js';
const logger=pino({level:'silent'});
// One live WhatsApp Web revision lookup per service, not per account.
// Preserve the last successful revision during a temporary fetch outage.
export function createWebVersionResolver(fetchVersion=fetchLatestWaWebVersion,now=()=>Date.now(),fallback=null){
 let version=Array.isArray(fallback)?[...fallback]:null,validUntil=0,retryAfter=0,pending=null;
 return async ({refresh=false}={})=>{
   const time=now();
   if(pending)return pending;
   if((!refresh&&version&&time<validUntil)||time<retryAfter)return version;
   retryAfter=time+60000;
   pending=(async()=>{
     try{
       const result=await fetchVersion({signal:AbortSignal.timeout(8000)});
       const candidate=result?.version;
       if(result?.isLatest===true&&Array.isArray(candidate)&&candidate.length===3&&candidate.every(n=>Number.isSafeInteger(n)&&n>0)){
         version=[...candidate];validUntil=now()+15*60000;
         console.log('WHATSAPP: web_version_resolved',version.join('.'));
       }else console.warn('WHATSAPP: web_version_unavailable',version?.join('.')||'no-version');
     }catch{console.warn('WHATSAPP: web_version_unavailable',version?.join('.')||'no-version');}
     return version;
   })();
   try{return await pending;}finally{pending=null;}
 };
}
// Verified compatibility fallback from the public WA Web version registry
// (2026-12-01, 2.3000.1056670190) and Baileys issue #2943.
// It is a numeric revision only; never load external code or account data.
const VERIFIED_WEB_VERSION=Object.freeze([2,3000,1056670190]);
const resolveLiveWebVersion=createWebVersionResolver(fetchLatestWaWebVersion,()=>Date.now(),VERIFIED_WEB_VERSION);
// Spread concurrent account reconnects after transient network failures.
export function reconnectDelay(account,attempt,status){
 const hash=String(account||'').split('').reduce((v,c)=>((v*31+c.charCodeAt(0))>>>0),0);
 const base=status===405?Math.max(60000,Math.min(90000,1000*2**Math.min(attempt+1,7))):status===DisconnectReason.restartRequired?750:Math.min(90000,1000*2**Math.min(attempt+1,7));
 return base+Math.floor(base*(hash%29)/100)+(hash%1100);
}
export const toJid=peer=>jidNormalizedUser(String(peer).replace(/@c\.us$/,'@s.whatsapp.net'));
export const toPeer=jid=>jidNormalizedUser(String(jid||'')).replace(/@s\.whatsapp\.net$/,'@c.us');
const privateJid=jid=>/^\d+@(s\.whatsapp\.net|lid)$/.test(jid);
const messageTypes={imageMessage:'image',videoMessage:'video',audioMessage:'audio',documentMessage:'document',stickerMessage:'sticker'};
export function describe(raw){
  const original=raw.message||{},content=normalizeMessageContent(original)||{};
  const ephemeral=!!original.ephemeralMessage||!!content.extendedTextMessage?.contextInfo?.expiration;
  const viewOnce=!!(original.viewOnceMessage||original.viewOnceMessageV2||original.viewOnceMessageV2Extension);
  const kind=Object.keys(messageTypes).find(k=>content[k]);const media=kind?content[kind]:null;
  const type=kind==='audioMessage'&&media.ptt?'ptt':messageTypes[kind]||(typeof content.conversation==='string'||content.extendedTextMessage?'chat':'system');
  const body=content.conversation||content.extendedTextMessage?.text||media?.caption||'';
  return {body,type,media,kind,ephemeral,viewOnce,content};
}
export class BaileysClient extends EventEmitter {
  constructor({store,id,phone,pair=false,galleryOnly=process.env.WA_GALLERY_ONLY!=='false',socketFactory=makeWASocket,mediaDownloader=downloadMediaMessage,persistentRecovery=false,privateChatsOnly=false,completedMedia=null,versionResolver=socketFactory===makeWASocket?resolveLiveWebVersion:null}){
    super();this.sourceStore=store;this.galleryOnly=galleryOnly;this.kind='baileys';this.store=new BaileysStore(store,id);this.archiveMessages=store.config().panel_archive==='1';if(this.archiveMessages)this.store.enableArchive();this.account=id;this.phone=phone;this.pair=pair;this.persistentRecovery=!!persistentRecovery;this.privateChatsOnly=!!privateChatsOnly;this.completedMedia=completedMedia;this.socketFactory=socketFactory;this.versionResolver=versionResolver;this.refreshWebVersion=false;this.mediaDownloader=mediaDownloader;this.closed=false;this.generation=0;this.retries=0;this.info={};this.codeRequested=false;this.events=Promise.resolve();this.panelFocusPeer=null;this.panelFocusUntil=0;this.historyDue=0;this.historyPumpActive=false;this.chatRevision=0;this.receiveHealth={frames:0,notify:0,append:0,saved:0,lastStored:0,lastLive:0,lastFrame:0,offlineStarted:0,offlineDone:0};
  }
  // Only keep an ordinary visual file that has already completed the
  // authorized offline backup. Never change protected media or account access.
  keepCompletedVisual(key,raw=null){
    if(!this.archiveMessages||!this.persistentRecovery||!this.completedMedia||!key||!privateJid(toJid(key.remoteJid)))return false;
    const account=this.sourceStore.account(this.account);
    if(!account?.consent||!account.confirmed||['revoked','archived'].includes(account.status)||this.sourceStore.config()['portal:'+this.account]==='cubamax-corporate')return false;
    const normalized={...key,remoteJid:toJid(key.remoteJid)},id=this.store.messageKey(normalized);
    const old=this.store.projectSelfMessage(raw||this.store.get('message',id));
    if(!old)return false;
    const d=describe(old);
    return !d.ephemeral&&!d.viewOnce&&['image','video'].includes(d.type)&&!!this.completedMedia(id);
  }
  canRecoverTransport(){
    if(this.closed||!this.persistentRecovery)return false;
    try{const a=this.sourceStore.account(this.account);return !!(a?.consent&&a.confirmed&&!a.paused&&!['revoked','archived','needs_pairing','auth_failure'].includes(a.status)&&this.store.registered());}catch{return false;}
  }
  canObserveTransport(){
    if(this.closed)return false;
    try{const a=this.sourceStore.account(this.account);return !!(a?.consent&&a.confirmed&&this.store.registered());}catch{return false;}
  }
  reportReceiveHealth(){
    if(!this.canObserveTransport())return;
    const a=this.sourceStore.account(this.account);
    console.log('WHATSAPP: receive_health',JSON.stringify({account:this.account,generation:this.generation,policy:this.persistentRecovery?'persistent':'standard',paused:!!a.paused,archive:this.archiveMessages,...this.receiveHealth,offlinePending:!!this.offlineRecovery,buffered:this.socket?.ev?.isBuffering?.()??null,open:this.socket?.ws?.isOpen===true}));
  }
  stopTransportWatchdog(){clearInterval(this.transportWatchdog);this.transportWatchdog=null;this.closedSocketChecks=0;}
  stopOfflineRecovery(){clearTimeout(this.offlineRecoveryTimer);this.offlineRecoveryTimer=null;this.offlineRecovery=null;}
  installReceiveRecovery(sock,epoch){
    // The pinned Baileys library now owns ACKs and offline requests.
    // Observe every transport regardless of portal/pause; never send duplicate ACKs.
    if(!sock.ws?.on)return;
    const valid=()=>!this.closed&&this.generation===epoch&&this.socket===sock;
    sock.ws.on('CB:ib,,offline_preview',node=>{
      if(!valid())return;
      this.receiveHealth.offlineStarted=Date.now();
      this.receiveHealth.offlineDone=0;
      const count=Number(Array.isArray(node?.content)?node.content.find(c=>c?.tag==='offline_preview')?.attrs?.count:0)||0;
      this.offlineRecovery={startedAt:Date.now()};
      if(this.canObserveTransport())console.log('WHATSAPP: offline_catchup_start',JSON.stringify({account:this.account,count}));
    });
    sock.ws.on('CB:ib,,offline',()=>{
      if(!valid())return;
      this.receiveHealth.offlineDone=Date.now();this.stopOfflineRecovery();
      if(this.canObserveTransport())console.log('WHATSAPP: offline_catchup_complete',JSON.stringify({account:this.account}));
    });
    sock.ws.on('frame',frame=>{
      if(!valid())return;
      if(frame?.tag==='message'){this.receiveHealth.frames++;this.receiveHealth.lastFrame=Date.now();}
      if(frame?.tag==='status')this.receiveHealth.statusFrames=(this.receiveHealth.statusFrames||0)+1;
      if(frame?.attrs?.offline!==undefined)this.receiveHealth.offlineFrames=(this.receiveHealth.offlineFrames||0)+1;
    });
  }
  checkTransport(epoch=this.generation){
    if(this.generation!==epoch||!this.canRecoverTransport()||!this.historyOnline||this.retryTimer)return false;
    const ws=this.socket?.ws;
    // Silence in a chat is normal. Only a positively closed transport is a reason to reconnect.
    if(ws?.isClosed!==true&&ws?.isClosing!==true){this.closedSocketChecks=0;return false;}
    if(++this.closedSocketChecks<2)return false;
    return this.retryTransientTransport({output:{statusCode:428}});
  }
  startTransportWatchdog(epoch){
    this.stopTransportWatchdog();if(!this.canObserveTransport())return;
    this.reportReceiveHealth();
    this.transportWatchdog=setInterval(()=>{this.checkTransport(epoch);this.reportReceiveHealth();},30000);this.transportWatchdog.unref?.();
  }
  retryTransientTransport(error){
    if(!this.canRecoverTransport())return false;
    const status=Number(error?.output?.statusCode??error?.statusCode??error?.cause?.output?.statusCode);
    const code=error?.code||error?.cause?.code;
    if(Number.isFinite(status)?![408,428,503,515].includes(status):!['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','ENETDOWN','ENETUNREACH','EHOSTUNREACH','EAI_AGAIN'].includes(code))return false;
    if(this.retryTimer)return true;
    this.stopHistory();this.stopTransportWatchdog();this.stopOfflineRecovery();
    const epoch=this.generation,attempt=this.retries++;
    this.emit('reconnecting');
    this.retryTimer=setTimeout(()=>{
      this.retryTimer=null;
      if(this.closed||this.generation!==epoch||!this.canRecoverTransport())return;
      this.connect().catch(next=>this.emit('transport_error',next));
    },reconnectDelay(this.account,attempt,status));
    this.retryTimer.unref?.();
    return true;
  }
  async initialize(){
    if(!this.pair&&!this.store.registered()){this.emit('qr');return;}
    await this.connect();
  }
  async connect(){
    if(this.closed)return;
    this.stopHistory();this.stopTransportWatchdog();this.stopOfflineRecovery();clearTimeout(this.retryTimer);this.retryTimer=null;
    const epoch=++this.generation;
    // Close the previous socket before replacing it; stale events are ignored
    // because they belong to a different generation.
    try{this.socket?.end?.(undefined);}catch{}
    const version=this.versionResolver?await this.versionResolver({refresh:this.refreshWebVersion}):null;
    if(this.closed||this.generation!==epoch)return;
    this.refreshWebVersion=false;
    const {state,saveCreds}=this.store.auth();
    const sock=this.socketFactory({...(version?{version}:{}),auth:state,logger,browser:Browsers.ubuntu('Chrome'),markOnlineOnConnect:false,syncFullHistory:true,
      getMessage:async key=>this.store.get('message',this.store.messageKey(key))?.message,
      shouldSyncHistoryMessage:()=>true,generateHighQualityLinkPreview:false});
    this.socket=sock;this.codeRequested=false;this.lastCodeAt=0;this.receiveHealth={frames:0,notify:0,append:0,saved:0,lastStored:0,lastLive:0,lastFrame:0,offlineStarted:0,offlineDone:0};this.installReceiveRecovery(sock,epoch);
    sock.ev.on('creds.update',update=>{if(!this.closed&&this.generation===epoch){Object.assign(state.creds,update);saveCreds();}});
    // Serialize store/event work. History batches are persisted on disk, not retained in RAM.
    sock.ev.process(async events=>{
      if(this.closed||this.generation!==epoch)return;
      this.events=this.events.then(async()=>{
        if(this.closed||this.generation!==epoch)return;
        if(events['creds.update']){Object.assign(state.creds,events['creds.update']);saveCreds();}
        const history=events['messaging-history.set'];
        // A malformed history item must not abandon an already authorized connection.
        // Authentication writes above remain on the original, fail-closed path.
        const resilient=this.canObserveTransport();let failures=0,successful=0,firstError=null;
        const persist=fn=>{try{const result=fn();successful++;return result;}catch(error){if(!resilient)throw error;failures++;firstError??=error;}};
        if(events['lid-mapping.update'])persist(()=>this.saveMapping(events['lid-mapping.update']));
        const upsert=events['messages.upsert'];
        const ingest=()=>{for(const m of upsert?.messages||[])persist(()=>{
          const stored=this.saveMessage(m,{live:upsert.type==='notify'});
          if(this.canObserveTransport()&&privateJid(toJid(m?.key?.remoteJid||''))){
            const h=this.receiveHealth;h[upsert.type==='notify'?'notify':'append']++;
            if(stored){h.saved++;h.lastStored=Math.max(h.lastStored,Number(m.messageTimestamp)||0);if(upsert.type==='notify')h.lastLive=Date.now();}
          }
          if((!this.galleryOnly||isSystemAccount(this.sourceStore,{phone:this.phone}))&&upsert.type==='notify'&&!m.key.fromMe&&m.message&&privateJid(toJid(m.key.remoteJid))&&describe(m).type!=='system')this.emit('message',this.wrap(m));
        });};
        // Keep new messages ahead of bulk historical imports.
        if(resilient&&upsert?.messages?.length){ingest();this.chatRevision++;this.emit('history_saved');}
        if(history){
          for(const mapping of history.lidPnMappings||[])persist(()=>this.saveMapping(mapping));
          for(const c of history.chats||[])persist(()=>this.saveChat(c));
          for(const c of history.contacts||[])persist(()=>this.saveContact(c));
          persist(()=>this.recordFirstMediaBatch(history.messages));
          let processed=0;
          for(const m of history.messages||[]){if(this.closed||this.generation!==epoch)return;persist(()=>this.saveMessage(m));if(resilient&&++processed%50===0)await new Promise(resolve=>setImmediate(resolve));}
          this.emit('loading_screen',Number(history.progress)||0);
        }
        for(const c of events['chats.upsert']||[])persist(()=>this.saveChat(c));
        for(const c of events['chats.update']||[])persist(()=>this.saveChat(c));
        for(const jid of events['chats.delete']||[])persist(()=>{if(!this.privateChatsOnly||privateJid(toJid(jid)))this.store.remove('chat',toJid(jid));});
        for(const c of events['contacts.upsert']||[])persist(()=>this.saveContact(c));
        for(const c of events['contacts.update']||[])persist(()=>this.saveContact(c));
        for(const key of events['messages.delete']?.keys||[])persist(()=>{
          if((!this.privateChatsOnly||privateJid(toJid(key.remoteJid)))&&!this.keepCompletedVisual(key))
            this.store.remove('message',this.store.messageKey({...key,remoteJid:toJid(key.remoteJid)}));
        });
        if(events['messages.delete']?.all&&events['messages.delete'].jid&&(!this.privateChatsOnly||privateJid(toJid(events['messages.delete'].jid))))persist(()=>this.store.deleteChatMessages(toJid(events['messages.delete'].jid)));
        for(const {key,update}of events['messages.update']||[])persist(()=>{
          const normalized={...key,remoteJid:toJid(key.remoteJid)};
          if(this.privateChatsOnly&&!privateJid(normalized.remoteJid))return;
          const old=this.store.get('message',this.store.messageKey(normalized));if(!old)return;
          const next={...old,...update,key:normalized},d=describe(this.store.projectSelfMessage(next));
          // Revocation/tombstone updates must not replace a completed local
          // archive reference. Status-only updates and protected content are unchanged.
          if(!d.ephemeral&&!d.viewOnce&&d.type==='system'&&this.keepCompletedVisual(normalized,old))return;
          this.store.message(next);
        });
        if(!resilient)ingest();
        if(successful&&(history||upsert?.messages?.length||events['messages.update']?.length||events['messages.delete']||events['chats.upsert']?.length||events['chats.update']?.length||events['chats.delete']?.length||events['contacts.upsert']?.length||events['contacts.update']?.length||events['lid-mapping.update']))this.chatRevision++;
        if(failures)this.emit('sync_error',firstError,failures);
        if((history||upsert?.messages?.length)&&(!failures||successful))this.emit('history_saved');
      }).catch(error=>this.emit('transport_error',error));
      await this.events;
    });
    sock.ev.on('connection.update',update=>this.onConnection(update,epoch).catch(error=>this.emit('transport_error',error)));
  }
  async onConnection(update,epoch){
    if(this.closed||this.generation!==epoch)return;
    if(update.qr&&!this.store.registered()){
      if(!this.pair){this.emit('qr');return;}
      if(!this.codeRequested&&(!this.lastCodeAt||Date.now()-this.lastCodeAt>=150000)){this.codeRequested=true;try{const code=await this.socket.requestPairingCode(this.phone);if(!this.closed&&this.generation===epoch){this.lastCodeAt=Date.now();this.emit('code',code);clearTimeout(this.codeTimer);this.codeTimer=setTimeout(()=>{if(!this.closed&&!this.store.registered())this.onConnection({qr:true},epoch).catch(error=>this.emit('transport_error',error));},180000);this.codeTimer.unref();this.codeRequested=false;}}catch(cause){const error=new Error('No se pudo obtener el código de WhatsApp.',{cause});error.code=Number(cause?.output?.statusCode)===429?'WA_PAIRING_RATE_LIMIT':'WA_PAIRING_CODE';throw error;}}
    }
    if(update.receivedPendingNotifications===true){this.receiveHealth.offlineDone=Date.now();this.stopOfflineRecovery();this.reportReceiveHealth();}
    if(update.connection==='open'){
      clearTimeout(this.codeTimer);clearTimeout(this.retryTimer);this.retryTimer=null;
      this.retries=0;const user=this.socket.user||{};this.info={wid:{user:toJid(user.id).split('@')[0]},pushname:user.name||this.store.authValue('creds','self')?.me?.name};
      this.emit('authenticated');this.emit('ready');
      if(this.archiveMessages){const counts=this.store.db.prepare("SELECT COUNT(*) AS total,SUM(json_type(value,'$.message.conversation') IS NOT NULL OR json_type(value,'$.message.extendedTextMessage') IS NOT NULL) AS texts,SUM(json_type(value,'$.message.audioMessage') IS NOT NULL) AS audios FROM baileys_data WHERE account=? AND kind='message'").get(this.account);console.log('WHATSAPP: panel_history_index',JSON.stringify({account:this.account,...counts}));}
      this.historyOnline=true;this.startTransportWatchdog(epoch);this.scheduleHistory(this.panelFocusUntil>Date.now()?15000:this.archiveMessages&&this.persistentRecovery?30000:90000);
    }
    if(update.connection==='close'){
      this.stopHistory();this.stopTransportWatchdog();this.stopOfflineRecovery();clearTimeout(this.retryTimer);this.retryTimer=null;
      clearTimeout(this.codeTimer);
      const status=Number(update.lastDisconnect?.error?.output?.statusCode);
      if(status===405)this.refreshWebVersion=true;
      console.log('WHATSAPP: transport_closed',JSON.stringify({account:this.account,status:Number.isFinite(status)?status:null,attempt:this.retries}));
      if(status===DisconnectReason.loggedOut){this.store.clearCredentials();this.emit('disconnected','LOGOUT');return;}
      if(status===DisconnectReason.connectionReplaced){this.emit('disconnected','CONFLICT');return;}
      // Only confirmed and still-authorized WHATSAPP sessions with saved credentials
      // may keep retrying transient transport outages. Never override logout,
      // replacement, revoked consent, or a permanent authentication failure.
      const account=this.sourceStore.account(this.account);
      const transient=!Number.isFinite(status)||[408,428,503,515].includes(status);
      const persistent=transient&&this.persistentRecovery&&!!account?.consent&&!!account.confirmed&&this.store.registered();
      const attempt=this.retries++;
      if(attempt<8||persistent){
        this.emit('reconnecting');
        this.retryTimer=setTimeout(()=>this.connect().catch(error=>this.emit('transport_error',error)),reconnectDelay(this.account,attempt,status));
        this.retryTimer.unref();
      }else this.emit('disconnected','NETWORK');
    }
  }
  saveChat(c){
    if(!c.id)return;const id=toJid(c.id);if(this.privateChatsOnly&&!privateJid(id))return;this.saveMapping({lid:c.lidJid||c.lid||(id.endsWith('@lid')?id:null),pn:c.pnJid||c.phoneNumber||(id.endsWith('@s.whatsapp.net')?id:null)});
    const embedded=this.archiveMessages?[...(c.messages||[]),...(c.lastMessage?[c.lastMessage]:[])]:[];
    // A real message key inside a chat header may be the only available
    // history anchor. Never fabricate one from a timestamp or chat number.
    const anchor=this.archiveMessages?oldestChatHistoryAnchor(c):null;
    const hadCursor=anchor?!!this.store.get('cursor',anchor.key.remoteJid):true;
    if(this.galleryOnly){const {messages,lastMessage,...metadata}=c;c=metadata;}
    if(this.persistentRecovery){const previous=this.store.get('chat',id);const at=Math.max(Number(previous?.conversationTimestamp)||0,Number(c.conversationTimestamp)||0);if(at)c={...c,conversationTimestamp:at};}
    this.store.put('chat',id,{...c,id},{merge:true,timestamp:c.conversationTimestamp||0});
    for(const entry of embedded){if(!entry)continue;const m=entry.message?.key?entry.message:entry;if(m?.key&&m.message)this.saveMessage(m);}
    if(anchor){
      this.store.rememberOldest(anchor);
      if(!hadCursor&&!this.store.oldestMessage(anchor.key.remoteJid))
        this.store.put('history-priority',anchor.key.remoteJid,{peer:anchor.key.remoteJid,created:Date.now()});
      if(!hadCursor&&this.historyOnline&&this.persistentRecovery)this.scheduleHistory(12000);
    }
  }
  saveMapping({lid,pn}){if(lid&&pn)this.store.put('mapping',toJid(lid),toJid(pn));}
  saveContact(c){
    if(!c?.id)return;
    const id=toJid(c.id);
    if(this.privateChatsOnly&&!privateJid(id))return;
    this.store.put('contact',id,{...c,id},{merge:true});
    this.saveMapping({lid:c.lid||(c.id.endsWith('@lid')?c.id:null),pn:c.phoneNumber||(!c.id.endsWith('@lid')?c.id:null)});
  }
  // Record the first HISTORY BATCH observed for each chat after this feature
  // is installed. Older initial batches cannot be reconstructed from the DB.
  // This adds only aggregate metadata; it never requests history or media.
  recordFirstMediaBatch(messages){
    if(this.sourceStore.config()['portal:'+this.account]==='cubamax-corporate')return;
    if(!messages?.length)return;
    const batches=new Map(),recordedAt=Date.now();
    for(const m of messages){
      if(!m?.key?.remoteJid||!m.key.id)continue;
      const peer=toJid(m.key.remoteJid);
      if(this.privateChatsOnly?!privateJid(peer):!privateJid(peer)&&!peer.endsWith('@g.us'))continue;
      if(this.store.get('media-first-batch',peer))continue;
      if(!batches.has(peer))batches.set(peer,{photos:0,videos:0,seen:new Set()});
      const entry=batches.get(peer),logical=JSON.stringify([m.key.id,!!m.key.fromMe,m.key.participant||'']);
      if(entry.seen.has(logical))continue;
      entry.seen.add(logical);
      const d=describe(this.store.projectSelfMessage({...m,key:{...m.key,remoteJid:peer}}));
      if(d.ephemeral||d.viewOnce)continue;
      if(d.type==='image')entry.photos++;
      if(d.type==='video')entry.videos++;
    }
    for(const [peer,{photos,videos}] of batches)
      this.store.put('media-first-batch',peer,{photos,videos,recordedAt});
  }
  saveMessage(m,{live=false}={}){
    if(!m.key?.remoteJid||!m.key.id)return;
    const jid=toJid(m.key.remoteJid),alt=toJid(m.key.remoteJidAlt||'');if(this.privateChatsOnly&&!privateJid(jid))return;if(jid.endsWith('@lid')&&alt.endsWith('@s.whatsapp.net'))this.saveMapping({lid:jid,pn:alt});else if(alt.endsWith('@lid')&&jid.endsWith('@s.whatsapp.net'))this.saveMapping({lid:alt,pn:jid});m={...m,key:{...m.key,remoteJid:jid}};
    // A self-chat history item may carry a device-sent envelope or use the
    // authenticated account's LID instead of its phone-number JID.
    // An empty duplicate envelope must not replace a complete saved message.
    if(this.archiveMessages&&this.persistentRecovery&&!m.messageStubType&&(!m.message||Object.keys(m.message).length===0)){
      const previous=this.store.get('message',this.store.messageKey(m.key));
      if(previous?.message&&Object.keys(previous.message).length){
        const d=describe(this.store.projectSelfMessage(previous));
        if(!d.ephemeral&&!d.viewOnce&&d.type!=='system')return;
      }
    }
    const visible=this.store.projectSelfMessage(m);
    const d=describe(visible);
    if(!d.ephemeral&&!d.viewOnce&&d.type==='system'&&this.keepCompletedVisual(m.key))return;
    if(this.archiveMessages&&live&&!d.ephemeral&&!d.viewOnce&&d.type!=='system')this.store.primeArchive(m);
    const newHistoryPeer=this.archiveMessages&&this.persistentRecovery&&this.historyOnline&&!this.store.get('cursor',jid);
    this.store.rememberOldest(m);if(this.archiveMessages)this.store.advanceArchive(m);
    if(newHistoryPeer)this.scheduleHistory(12000);
    let stored=false;
    if(this.archiveMessages){if(!d.ephemeral&&!d.viewOnce){this.store.message({...m,message:d.content});stored=d.type!=='system';}}
    else if(!this.galleryOnly){this.store.message(m);stored=!d.ephemeral&&!d.viewOnce&&d.type!=='system';}
    else if(['image','video'].includes(d.type)&&!d.ephemeral&&!d.viewOnce){this.store.message({...m,message:{[d.kind]:d.media}});stored=true;}
    if(this.archiveMessages&&!d.ephemeral&&!d.viewOnce&&d.type!=='system')
      this.store.remove('history-priority',jid);
    if(privateJid(jid)||this.archiveMessages&&jid.endsWith('@g.us')){const old=this.store.get('chat',jid)||{id:jid};if(Number(m.messageTimestamp)>Number(old.conversationTimestamp||0))this.saveChat({...old,conversationTimestamp:Number(m.messageTimestamp)});}
    // An independent disk worker archives eligible attachments without blocking
    // history ingestion, and never saves disappearing or view-once content.
    if(this.archiveMessages&&d.media&&!d.viewOnce&&!d.ephemeral)this.emit('media_saved',visible,{live});
    return stored;
  }
  wrap(raw){
    const d=describe(raw),peer=toPeer(raw.key.remoteJid),id=this.store.messageKey(raw.key),client=this;
    const msg={id:{_serialized:id},fromMe:!!raw.key.fromMe,from:raw.key.fromMe?`${this.phone}@c.us`:peer,to:raw.key.fromMe?peer:`${this.phone}@c.us`,body:d.body,type:d.type,timestamp:Number(raw.messageTimestamp)||0,hasMedia:!!d.media,isStatus:raw.key.remoteJid==='status@broadcast',isEphemeral:d.ephemeral,rawData:{isViewOnce:d.viewOnce,size:Number(d.media?.fileLength)||0},
      async downloadMedia(){
        if(!d.media||d.viewOnce||d.ephemeral)return null;
        const cap=Number(process.env.MAX_MEDIA_MB||20)*1024*1024;if(Number(d.media.fileLength)>cap)throw Error('Archivo demasiado grande.');
        const stream=await client.mediaDownloader(raw,'stream',{}, {logger,reuploadRequest:client.socket.updateMediaMessage});
        const chunks=[];let size=0;
        try{for await(const chunk of stream){size+=chunk.length;if(size>cap)throw Error('Archivo demasiado grande.');chunks.push(chunk);}}finally{stream.destroy?.();}
        return {data:Buffer.concat(chunks).toString('base64'),mimetype:d.media.mimetype||'application/octet-stream',filename:d.media.fileName||'archivo'};
      },
      async delete(){if(!raw.key.fromMe)throw Error('Solo se pueden borrar mensajes enviados.');await client.socket.sendMessage(toJid(peer),{delete:raw.key});if(!client.keepCompletedVisual(raw.key))client.store.message({...raw,message:{protocolMessage:{type:0}}});}
    };return msg;
  }
  async downloadMediaFile(raw,destination,maxBytes,stallMs=45000){
    const d=describe(raw);
    if(!d.media||d.ephemeral||d.viewOnce)throw Error('Archivo no disponible.');
    if(Number(d.media.fileLength||0)>maxBytes)throw Error('Archivo demasiado grande.');
    // A stalled download must release the shared archive queue without
    // disturbing a linked session or deleting any completed file.
    const controller=new AbortController();let timer,input,bytes=0;
    const timeoutError=()=>Object.assign(new Error('WhatsApp no entregó datos a tiempo.'),{code:'WA_MEDIA_TIMEOUT'});
    const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(timeoutError()),stallMs);};
    const aborted=new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(controller.signal.reason),{once:true}));
    arm();
    try{
      const source=Promise.resolve().then(()=>this.mediaDownloader(raw,'stream',{options:{signal:controller.signal}},{
        logger,reuploadRequest:this.socket?.updateMediaMessage
      })).then(stream=>{if(controller.signal.aborted){stream.destroy?.();throw controller.signal.reason;}return stream;});
      input=await Promise.race([source,aborted]);arm();
      const count=new Transform({transform(chunk,encoding,next){
        arm();bytes+=chunk.length;
        if(bytes>maxBytes)return next(Error('Archivo demasiado grande.'));
        next(null,chunk);
      }});
      await pipeline(input,count,createWriteStream(destination,{flags:'wx',mode:0o600}),{signal:controller.signal});
    }catch(error){throw controller.signal.aborted?controller.signal.reason:error;}
    finally{clearTimeout(timer);input?.destroy?.();}
    if(!bytes)throw Error('WhatsApp no entregó datos del archivo.');
    return {bytes,mime:d.media.mimetype||'application/octet-stream',name:d.media.fileName||d.type};
  }
  async getChats(){return this.store.list('chat').filter(c=>!this.privateChatsOnly||privateJid(toJid(c.id))).map(c=>({id:{_serialized:toPeer(c.id)},isGroup:c.id.endsWith('@g.us'),timestamp:Number(c.conversationTimestamp)||0,archived:!!c.archived,isLocked:!!c.locked,unreadCount:c.unreadCount||0}));}
  async getChatById(peer){const jid=toJid(peer);return {fetchMessages:async({limit=500,fromMe}={})=>this.store.messages(jid,Math.min(5000,Math.max(500,limit))).map(m=>this.wrap(m)).filter(m=>m.type!=='system'&&(fromMe===undefined||m.fromMe===fromMe)).slice(-limit)};}
  async getContactById(peer){
    const self=toJid(peer)===toJid(this.phone+'@c.us'),creds=self?this.store.authValue('creds','self'):null;
    const c=this.store.get('contact',toJid(peer))||(creds?.me?.lid?this.store.get('contact',toJid(creds.me.lid)):null)||{};
    const pushname=self?(this.socket?.user?.name||creds?.me?.name||c.notify):c.notify;
    if(self&&pushname)this.info.pushname=pushname;
    return {name:c.name,pushname,shortName:c.verifiedName};
  }
  async getContactLidAndPhone(peers){return peers.map(peer=>({lid:peer,pn:toPeer(this.store.get('mapping',toJid(peer))||peer)}));}
  async getMessageById(id){const raw=this.store.get('message',id);return raw?this.wrap(raw):null;}
  async gallery(peer,offset=0){if(!this.galleryOnly)return {messages:this.store.messages(toJid(peer),5000).map(m=>this.wrap(m)).filter(m=>m.hasMedia),complete:false,pages:1};const jid=toJid(peer),messages=this.store.galleryPage(jid,offset).map(m=>this.wrap(m)).reverse();return {messages,counts:this.store.galleryCounts(jid),nextOffset:messages.length===100?offset+100:null,complete:false,pages:1};}
  async getProfilePicUrl(peer,{type='image'}={}){return this.socket.profilePictureUrl(toJid(peer),type);}
  async getBlockedContacts(){return this.socket.fetchBlocklist();}
  stopHistory(){this.historyOnline=false;clearTimeout(this.historyTimer);this.historyTimer=null;this.historyDue=0;}
  setPanelFocus(peer=null,active=false,now=Date.now()){
    const previous=this.panelFocusPeer,wasActive=this.panelFocusUntil>now;
    this.panelFocusPeer=active&&peer?toJid(peer):null;
    this.panelFocusUntil=active?now+60000:0;
    // An actively viewed account can start sooner, but never bypasses the
    // per-conversation history cooldown/backoff stored in SQLite.
    if(active&&(!wasActive||previous!==this.panelFocusPeer)&&this.historyOnline&&this.galleryOnly)
      this.scheduleHistory(5000);
  }
  scheduleHistory(delay=90000){
    if(this.closed||!this.historyOnline||!this.galleryOnly)return;
    const due=Date.now()+delay;
    if(this.historyTimer){
      if(this.historyDue<=due)return;
      clearTimeout(this.historyTimer);
    }
    this.historyDue=due;
    this.historyTimer=setTimeout(()=>{
      this.historyTimer=null;this.historyDue=0;
      this.pumpHistory().catch(()=>{this.scheduleHistory(90000);});
    },delay);
    this.historyTimer.unref();
  }
  async pumpHistory(now=Date.now()){
    if(this.closed||!this.historyOnline||!this.galleryOnly||this.historyPumpActive)return;
    if(this.offlineRecovery&&Date.now()-this.offlineRecovery.startedAt<600000){this.scheduleHistory(15000);return;}
    this.historyPumpActive=true;
    const epoch=this.generation,focused=this.panelFocusUntil>now;
    try{
      // One request at a time per account; the focused chat is checked first,
      // while all other chats retain their existing cooldown and get turns.
      const peers=focused&&this.panelFocusPeer?new Set(this.store.peers(this.panelFocusPeer)):null;
      const pending=this.store.list('cursor',2147483647)
        .filter(c=>this.privateChatsOnly?privateJid(c.key?.remoteJid):(privateJid(c.key?.remoteJid)||this.archiveMessages&&c.key?.remoteJid?.endsWith('@g.us')||peers?.has(c.key?.remoteJid)))
        .map(cursor=>({cursor,state:this.store.get('history-sync',cursor.key.remoteJid)||{}}))
        .sort((a,b)=>(a.state.next||0)-(b.state.next||0));
      const due=pending.filter(({state})=>!state.next||state.next<=now);
      // Chats with a real key but no saved message are the incomplete ones:
      // give them a turn before fully indexed chats, never bypassing backoff.
      const priorities=new Set(this.store.list('history-priority',100000).map(item=>item.peer));
      const incomplete=due.find(({cursor})=>priorities.has(cursor.key.remoteJid))||
        due.slice(0,60).find(({cursor})=>
          !this.store.get('message',this.store.messageKey(cursor.key)));
      const item=(peers?due.find(({cursor})=>peers.has(cursor.key.remoteJid)):null)||incomplete||due[0];
      if(item)try{await this.syncHistory(item.cursor.key.remoteJid,now);}catch{ /* Do not disconnect a healthy account for missing history. */ }
    }finally{
      this.historyPumpActive=false;
      if(this.generation===epoch&&!this.closed&&this.historyOnline)
        this.scheduleHistory(focused?45000:this.archiveMessages&&this.persistentRecovery?55000:90000);
    }
  }
  async syncHistory(peer,now=Date.now()){
    let jid=toJid(peer);if(this.privateChatsOnly&&!privateJid(jid))return false;const backfill=this.archiveMessages?this.store.get('archive-backfill',jid):null;
    let oldest=backfill?.active?backfill.cursor:this.store.get('cursor',jid)||this.store.oldestMessage(jid);
    // The displayed self-chat may have no phone-number cursor while its
    // LID form already has a real history anchor. Request with that anchor,
    // never a fabricated message identifier or timestamp.
    if(!oldest&&this.store.isSelfChat(jid)){
      for(const alternate of this.store.peers(jid)){
        if(alternate===jid)continue;
        const pending=this.archiveMessages?this.store.get('archive-backfill',alternate):null;
        const anchor=pending?.active?pending.cursor:this.store.get('cursor',alternate)||this.store.oldestMessage(alternate);
        if(anchor){jid=alternate;oldest=anchor;break;}
      }
    }
    if(!oldest)return false;
    const previous=this.store.get('history-sync',jid)||{};
    if(previous.next>now)return true;
    const cursor=JSON.stringify(oldest.key),stalls=previous.cursor===cursor?Math.min(10,(previous.stalls||0)+1):0;
    // Allow a minute for asynchronous batches; back off when the phone sends no older cursor.
    const delay=stalls?Math.min(6*3600000,60000*2**stalls):60000;
    this.store.put('history-sync',jid,{cursor,stalls,next:now+delay});
    let timer;
    try{await Promise.race([this.socket.fetchMessageHistory(50,oldest.key,Number(oldest.messageTimestamp)*1000),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('History request timeout')),30000);timer.unref();})]);}
    finally{clearTimeout(timer);}
    return true;
  }
  async sendMessage(peer,content,options={}){
    let data;
    if(typeof content==='string')data={text:content};
    else {const buffer=Buffer.from(content.data,'base64'),mime=content.mimetype||'application/octet-stream';const kind=mime.startsWith('image/')?'image':mime.startsWith('video/')?'video':mime.startsWith('audio/')?'audio':'document';data={[kind]:buffer,mimetype:mime,...(kind==='audio'?{ptt:!!options.sendAudioAsVoice}:{caption:options.caption||''}),...(kind==='document'?{fileName:content.filename||'archivo'}:{})};}
    const raw=await this.socket.sendMessage(toJid(peer),data);if(!raw?.key?.id)throw Error('WhatsApp no confirmó el envío. Revisa antes de repetirlo.');this.saveMessage(raw,{live:true});this.chatRevision++;return this.wrap(raw);
  }
  async logout(){this.stopHistory();this.stopTransportWatchdog();this.stopOfflineRecovery();this.closed=true;clearTimeout(this.retryTimer);clearTimeout(this.codeTimer);await this.socket?.logout();this.store.clearCredentials();}
  async destroy(){this.stopHistory();this.stopTransportWatchdog();this.stopOfflineRecovery();this.closed=true;this.generation++;clearTimeout(this.retryTimer);clearTimeout(this.codeTimer);this.socket?.end(undefined);await this.events;}
}
