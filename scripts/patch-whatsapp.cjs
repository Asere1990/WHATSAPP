'use strict';
// Compatibility bridge for the pinned, MIT-licensed whatsapp-web.js 1.34.7.
// Upstream reports: https://github.com/wwebjs/whatsapp-web.js/pull/201850
// https://github.com/wwebjs/whatsapp-web.js/pull/201910
const {readFileSync,writeFileSync}=require('node:fs');
const {createHash}=require('node:crypto');
const marker='WHATSAPP_COMPAT_IDS_V3';
function patch(source){
  if(source.includes(marker))return source;
  if(createHash('sha256').update(source).digest('hex')!=='0d0f88565f481dbfeb9493b04b24033a2cb60f5fd2fd0e84e543b461d98878fe')throw Error('Review compatibility patch: unexpected whatsapp-web.js Utils source.');
  const replace=(old,next)=>{if(!source.includes(old))throw Error('Compatibility target missing.');source=source.replaceAll(old,()=>next);};
  replace('    window.WWebJS = {};',`    window.WWebJS = {};
    // ${marker}
    window.WWebJS.keyString = value => {
        if (typeof value === 'string') return value || null;
        if (!value) return null;
        for (const key of ['_serialized', '$1']) {
            if (typeof value[key] === 'string' && value[key]) return value[key];
        }
        if (typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
            const text = value.toString();
            if (typeof text === 'string' && text && text !== '[object Object]') return text;
        }
        return null;
    };
    window.WWebJS.stableId = value => {
        const key = window.WWebJS.keyString(value);
        return key ? { ...(typeof value === 'object' ? value : {}), _serialized: key } : value;
    };`);
  for(const [old,next]of [
    ['newMsgKey._serialized','window.WWebJS.keyString(newMsgKey)'],
    ['msg.id._serialized','window.WWebJS.keyString(msg.id)'],
    ['msg.id.remote._serialized','window.WWebJS.keyString(msg.id.remote)'],
    ['chat.id._serialized','window.WWebJS.keyString(chat.id)'],
    ['chat.lastReceivedKey._serialized','window.WWebJS.keyString(chat.lastReceivedKey)']
  ])replace(old,next);
  replace('        const msg = message.serialize();',`        const msg = message.serialize();
        msg.id = window.WWebJS.stableId(msg.id);
        for (const field of ['from', 'to', 'author']) {
            if (msg[field] && typeof msg[field] === 'object') msg[field] = window.WWebJS.keyString(msg[field]);
        }`);
  replace('        const model = chat.serialize();','        const model = chat.serialize();\n        model.id = window.WWebJS.stableId(model.id || chat.id);');
  replace('        let res = contact.serialize();','        let res = contact.serialize();\n        res.id = window.WWebJS.stableId(res.id || contact.id);');
  replace('        if (model.msgs && model.msgs.length) {','        if (model.msgs && model.msgs.length && window.WWebJS.keyString(chat.lastReceivedKey)) {');
  replace("        // Bot's won't reply if canonicalUrl is set (linking)", "        // Media models expose a private id that must not overwrite the new Msg id.\n        delete message.__x_id;\n        // Bot's won't reply if canonicalUrl is set (linking)");
  const begin=source.indexOf('    window.WWebJS.getChats = async () => {');
  const end=source.indexOf('    window.WWebJS.getChannels = async () => {',begin);
  if(begin<0||end<0)throw Error('Chat mapping target missing.');
  source=source.slice(0,begin)+`    window.WWebJS.getChats = async () => {
        const chats = window.require('WAWebCollections').Chat.getModelsArray();
        const result = [];
        window.WWebJS.chatReadFailures = 0;
        for (const chat of chats) {
            try {
                const model = await window.WWebJS.getChatModel(chat);
                if (!model || !window.WWebJS.keyString(model.id)) throw new Error('Chat model unavailable');
                result.push(model);
            } catch (_) { window.WWebJS.chatReadFailures++; }
        }
        return result;
    };

`+source.slice(end);
  return source;
}
// Baileys RC14 upstream #2750: a broken HTTP source must reject its
// consumer, rather than leaving a historical/media download hung forever.
function patchBaileysMedia(source){
  const marker='WA_MEDIA_PIPELINE_V1';
  if(source.includes(marker))return source;
  const target=/return fetched\.pipe\(output,\s*\{\s*end:\s*true\s*\}\);?/g;
  const matches=[...source.matchAll(target)];
  if(matches.length!==1)throw Error('Unexpected pinned Baileys media stream implementation');
  source=source.replace(target,()=>`// ${marker}
    waMediaPipeline(fetched, output, () => {});
    return output;`);
  const fetchOptions=/(dispatcher:\s*options\.dispatcher,\s*method:\s*['"]GET['"],\s*headers:\s*options\.headers)(\s*\})/g;
  if([...source.matchAll(fetchOptions)].length!==1)throw Error('Unexpected Baileys download options');
  source=source.replace(fetchOptions,(_m,head,end)=>head+', signal: options.signal ?? AbortSignal.timeout(180000)'+end);
  return "import { pipeline as waMediaPipeline } from 'node:stream';\n"+source;
}
// Native RC14 transport compatibility (#2858/#2883, #2954/#2926).
// No modifications to authentication, authorization or account records.
function replaceUnique(source,target,replacement,label){
 const matches=typeof target==='string'?source.split(target).length-1:[...source.matchAll(new RegExp(target.source,'g'))].length;
 if(matches!==1)throw Error('Unexpected pinned Baileys target: '+label+' ('+matches+')');
 return source.replace(target,replacement);
}
function patchBaileysReceive(source){
 if(source.includes('WA_NATIVE_STATUS_ACK_V1'))return source;
 source=replaceUnique(source,'const offlineNodeProcessor = makeOfflineNodeProcessor(',()=>"// WA_NATIVE_STATUS_ACK_V1\n    const handleStatus = async (node) => {\n        try { await sendMessageAck(node); }\n        catch (error) { onUnexpectedError(error, 'acking status stanza'); }\n    };\n    const offlineNodeProcessor = makeOfflineNodeProcessor(",'status handler');
 source=replaceUnique(source,/(\['notification',\s*handleNotification\])/,(_m,entry)=>entry+", ['status', handleStatus]",'offline status map');
 source=replaceUnique(source,/ws\.on\('CB:message',/,()=>"ws.on('CB:status', async (node) => {\n        await processNode('status', node, 'acking status stanza', handleStatus);\n    });\n    ws.on('CB:message',",'status callback');
 return source;
}
function patchBaileysSocket(source){
 if(source.includes('WA_NATIVE_OFFLINE_BATCH_V1'))return source;
 const helper="// WA_NATIVE_OFFLINE_BATCH_V1\n    let waCatchupActive = false, waCatchupTimer = null, waCatchupInFlight = false;\n    let waCatchupFrames = 0, waCatchupStalls = 0;\n    const waStopCatchup = () => {\n        waCatchupActive = false;\n        clearTimeout(waCatchupTimer);\n        waCatchupTimer = null;\n    };\n    const waScheduleCatchup = (delay = 10000) => {\n        if (!waCatchupActive || closed || waCatchupInFlight || !ws.isOpen) return;\n        clearTimeout(waCatchupTimer);\n        waCatchupTimer = setTimeout(() => {\n            waCatchupTimer = null;\n            void waRequestCatchup();\n        }, delay);\n        waCatchupTimer.unref?.();\n    };\n    const waRequestCatchup = async () => {\n        if (!waCatchupActive || closed || waCatchupInFlight || !ws.isOpen) return;\n        waCatchupInFlight = true;\n        waCatchupFrames = 0;\n        waCatchupStalls++;\n        try {\n            await sendNode({tag:'ib',attrs:{},content:[{tag:'offline_batch',attrs:{count:'100'}}]});\n        } catch (error) {\n            onUnexpectedError(error, 'requesting pending offline notifications');\n        } finally {\n            waCatchupInFlight = false;\n            if (waCatchupActive && !closed && ws.isOpen) {\n                waScheduleCatchup(waCatchupFrames >= 100 ? 1000 : Math.min(60000, 10000 * Math.max(1, waCatchupStalls)));\n            }\n        }\n    };\n    ws.on('frame', frame => {\n        if (!waCatchupActive || closed || frame?.attrs?.offline === undefined) return;\n        waCatchupStalls = 0;\n        if (++waCatchupFrames >= 100) waScheduleCatchup(1000);\n    });\n    ws.on('CB:ib,,offline_preview', async (node) => {\n        if (closed || !ws.isOpen) return;\n        if (waCatchupActive) { if (!waCatchupTimer && !waCatchupInFlight) waScheduleCatchup(); return; }\n        waCatchupActive = true;\n        waCatchupFrames = 0;\n        waCatchupStalls = 0;\n        await waRequestCatchup();\n    });";
 source=replaceUnique(source,/ws\.on\('CB:ib,,offline_preview',\s*async\s*\(node\)\s*=>\s*\{[\s\S]*?await sendNode\(\{[\s\S]*?tag:\s*'offline_batch'[\s\S]*?\}\);?\s*\}\);?/,()=>helper,'offline preview handler');
 source=replaceUnique(source,/ws\.on\('CB:ib,,offline',\s*\(node\)\s*=>\s*\{/,match=>match+'\n        waStopCatchup();','offline completion');
 source=replaceUnique(source,/clearInterval\(keepAliveReq\);?/,match=>match+'\n        waStopCatchup();','socket shutdown');
 return source;
}

module.exports={patch,patchBaileysMedia,patchBaileysReceive,patchBaileysSocket};
if(require.main===module){
  const version=require('whatsapp-web.js/package.json').version;if(version!=='1.34.7')throw Error('Review compatibility bridge before changing library version.');
  const file=require.resolve('whatsapp-web.js/src/util/Injected/Utils.js');
  const source=readFileSync(file,'utf8'),next=patch(source);if(next!==source)writeFileSync(file,next);
  const messageFile=require.resolve('whatsapp-web.js/src/structures/Message.js');
  const messageSource=readFileSync(messageFile,'utf8');
  if(!messageSource.includes('WHATSAPP_MEDIA_MIME_V1')){
    if(createHash('sha256').update(messageSource).digest('hex')!=='d7707b0261ad6b04c988a81c87b7b949a5a8fad408d9b93f321c7f57d546437e')throw Error('Unexpected Message source');
    const target='                        type: msg.type,',next=target+'\n                        // WHATSAPP_MEDIA_MIME_V1\n                        mimetype: msg.mimetype,';
    if(!messageSource.includes(target))throw Error('Missing media MIME target');
    writeFileSync(messageFile,messageSource.replace(target,next));
  }
  const path=require('node:path');
  const baileysLib=path.dirname(require.resolve('@whiskeysockets/baileys'));
  const pinned=JSON.parse(readFileSync(path.join(baileysLib,'..','package.json'),'utf8'));
  if(pinned.version!=='7.0.0-rc14')throw Error('Review Baileys media bridge before changing library version');
  const baileysMedia=path.join(baileysLib,'Utils','messages-media.js');
  const mediaSource=readFileSync(baileysMedia,'utf8'),mediaPatched=patchBaileysMedia(mediaSource);
  if(mediaSource!==mediaPatched)writeFileSync(baileysMedia,mediaPatched);
  for(const [relative,patcher] of [['Socket/messages-recv.js',patchBaileysReceive],['Socket/socket.js',patchBaileysSocket]]){
    const file=path.join(baileysLib,relative),original=readFileSync(file,'utf8'),patched=patcher(original);
    if(original!==patched)writeFileSync(file,patched);
  }
  console.log('WHATSAPP: native status acknowledgement and pending queue bridges verified');
  console.log('WHATSAPP: identifier and media compatibility bridges verified');
}
