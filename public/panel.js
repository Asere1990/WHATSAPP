(()=>{
 window.addEventListener('hashchange',()=>{if(location.hash)location.reload();});
 const $=id=>document.getElementById(id),state={me:null,account:null,chat:null,mode:'messages',items:[],next:null,chatsNext:null,folder:'all',epoch:0,busy:false};let csrf='',searchTimer,noticeTimer,focusChain=Promise.resolve(),lastFocus='',lastFocusAt=0,refreshBusy=false,lastAccountsAt=0,lastChatsAt=0;
 const linkScope=new URLSearchParams(location.search).get('link');
 const chatRequests=new Set(),loadedChatPeers=new Set();
 const threadViews=new Map();
 const liveChatRows=new Map();
 let chatListGeneration=0,detailsRefreshAt=0,detailsRefreshPage=0,detailsRefreshTurn=0,detailsRefreshBusy=false;
 function resetChatDetails(){chatListGeneration++;liveChatRows.clear();detailsRefreshAt=0;detailsRefreshPage=0;detailsRefreshTurn=0;}
 const chatPreview=chat=>chat.preview?((chat.lastFromMe?'Tú: ':'')+chat.preview):(chat.group?'Grupo':'Sin mensajes sincronizados');
 function updateChatRow(chat){
  const aliases=[...new Set([chat.peer,...(Array.isArray(chat.aliases)?chat.aliases:[])])];
  const rows=[...new Set(aliases.map(peer=>liveChatRows.get(peer)).filter(Boolean))];
  if(!rows.length)return false;
  const button=rows[0],current=button._chat,previous=current.peer;
  const list=$('chats'),scroll=list.scrollTop;
  for(const duplicate of rows.slice(1)){
   liveChatRows.delete(duplicate._chat.peer);loadedChatPeers.delete(duplicate._chat.peer);
   duplicate.remove();
  }
  Object.assign(current,chat);
  liveChatRows.delete(previous);loadedChatPeers.delete(previous);
  liveChatRows.set(chat.peer,button);loadedChatPeers.add(chat.peer);
  button.dataset.peer=chat.peer;
  const copy=button.querySelector('.chat-copy');
  copy.querySelector('strong').textContent=chat.name;
  const preview=copy.querySelector('.chat-preview');
  let phone=copy.querySelector('.chat-phone');
  if(chat.phone&&!chat.group){
   if(!phone){phone=node('small','chat-phone');copy.insertBefore(phone,preview);}
   phone.textContent=chat.phone;
  }else phone?.remove();
  preview.textContent=chatPreview(chat);
  let stats=copy.querySelector('.chat-stat');
  if(Number.isFinite(chat.photos)&&Number.isFinite(chat.videos)){
   if(!stats){stats=node('small','chat-stat');copy.append(stats);}
   stats.textContent=chat.photos.toLocaleString('es')+' fotos · '+chat.videos.toLocaleString('es')+' videos';
  }else stats?.remove();
  const avatar=button.querySelector('.avatar');
  avatarPhoto(avatar,chat.avatar,chat.name);
  if(!avatar.querySelector('img'))avatar.textContent=chat.group?'▧':chat.name.slice(0,1).toUpperCase();
  const meta=button.querySelector('.chat-meta'),stamp=meta.querySelector('time');
  if(stamp&&chat.timestamp)stamp.textContent=new Date(chat.timestamp*1000).toLocaleTimeString('es',{hour:'2-digit',minute:'2-digit'});
  const unread=meta.querySelector('.unread');
  if(unread){if(chat.unread)unread.textContent=String(chat.unread);else unread.remove();}
  else if(chat.unread)meta.append(node('span','unread',String(chat.unread)));
  if(state.chat&&aliases.includes(state.chat.peer)){
   Object.assign(state.chat,chat);
   $('chat-name').textContent=chat.name;
   $('chat-detail').textContent=chat.phone&&!chat.group?chat.phone:state.account.name+(chat.group?' · Grupo':'');
  }
  list.scrollTop=scroll;
  return true;
 }
 async function refreshLoadedChatDetails(){
  if(!state.me||!state.account||document.hidden||document.body.dataset.view!=='chats'||detailsRefreshBusy||chatRequests.size||Date.now()-detailsRefreshAt<(state.account.privateOnly===false?20000:5000))return;
  const list=$('chats'),rows=[...list.querySelectorAll('.chat-item')];
  if(!rows.length)return;
  const id=state.account.id,query=$('search').value,generation=chatListGeneration,country=$('country-search')?.value?.trim()||'',sort=$('media-sort')?.value||'recent',folder=state.folder||'all';
  const pages=Math.max(1,Math.ceil(rows.length/50)),bounds=list.getBoundingClientRect();
  const visible=rows.findIndex(row=>{const r=row.getBoundingClientRect();return r.bottom>bounds.top&&r.top<bounds.bottom;});
  const turn=detailsRefreshTurn++,offset=(turn%3===1?0:turn%3===0&&visible>=0?Math.floor(visible/50):detailsRefreshPage++%pages)*50;
  const requestKey=JSON.stringify(['contact-refresh',id,query,country,sort,folder,offset]);
  detailsRefreshBusy=true;detailsRefreshAt=Date.now();chatRequests.add(requestKey);
  try{
   const data=await api('chats?account='+encodeURIComponent(id)+'&q='+encodeURIComponent(query)+'&country='+encodeURIComponent(country)+'&sort='+encodeURIComponent(sort)+'&folder='+encodeURIComponent(folder)+'&offset='+offset,undefined,15000);
   if(!state.me||state.account?.id!==id||generation!==chatListGeneration||$('search').value!==query||($('country-search')?.value?.trim()||'')!==country||($('media-sort')?.value||'recent')!==sort||(state.folder||'all')!==folder||document.body.dataset.view!=='chats')return;
   for(const chat of data.items){if(!updateChatRow(chat)&&offset===0&&state.account.privateOnly!==false)appendChatRow(chat);}
   if(offset===0&&sort==='recent'&&state.account.privateOnly!==false&&list.scrollTop<80){let before=list.firstElementChild;for(const chat of data.items){const row=liveChatRows.get(chat.peer);if(!row)continue;if(row!==before)list.insertBefore(row,before);before=row.nextElementSibling;}}
  }catch(error){
   // Keep the current list on transient errors and respect rate-limit backoff.
   if(error.status===429)detailsRefreshAt=Date.now()+(state.account.privateOnly===false?40000:55000);
  }finally{chatRequests.delete(requestKey);detailsRefreshBusy=false;}
 }
 // The rest of the directory is added in small, sequential batches, so
 // opening a chat, viewing the gallery or syncing WhatsApp stays responsive.
 let autoChatsTimer=null,autoChatsVersion=0;
 const AUTO_CHAT_DELAY_MS=1800;
 function pauseAutoChats(){
  if(autoChatsTimer!==null)clearTimeout(autoChatsTimer);
  autoChatsTimer=null;
  autoChatsVersion++;
  $('more-chats').textContent='Cargar más conversaciones';
 }
 function resumeAutoChats(delay=AUTO_CHAT_DELAY_MS){
  if(autoChatsTimer!==null)clearTimeout(autoChatsTimer);
  autoChatsTimer=null;
  if(!state.me||document.hidden||!state.account||document.body.dataset.view!=='chats'||state.chatsNext==null)return;
  $('more-chats').textContent='Cargando las demás conversaciones…';
  const version=autoChatsVersion,account=state.account.id,query=$('search').value,offset=state.chatsNext,country=$('country-search')?.value?.trim()||'',sort=$('media-sort')?.value||'recent',folder=state.folder||'all';
  autoChatsTimer=setTimeout(()=>{
   autoChatsTimer=null;
   if(version!==autoChatsVersion||!state.me||document.hidden||
     document.body.dataset.view!=='chats'||state.account?.id!==account||
     $('search').value!==query||($('country-search')?.value?.trim()||'')!==country||($('media-sort')?.value||'recent')!==sort||(state.folder||'all')!==folder||state.chatsNext!==offset)return;
   if(chatRequests.size){resumeAutoChats(AUTO_CHAT_DELAY_MS);return;}
   chats(true).catch(error=>notice(error.message));
  },delay);
 }
 const node=(tag,className,text)=>{const el=document.createElement(tag);if(className)el.className=className;if(text!==undefined)el.textContent=text;return el;};
 const avatarPhoto=(element,src,label)=>{
  const old=element.querySelector('img');if(old?.getAttribute('src')===src||element._avatarPending===src)return;
  if(!src){element._avatarPending=null;old?.remove();return;}
  const image=node('img');element._avatarPending=src;image.alt='Foto de '+label;image.decoding='async';image.loading=old?'eager':'lazy';
  image.onload=()=>{if(element._avatarPending!==src){image.remove();return;}element._avatarPending=null;if(old&&old!==image){old.replaceWith(image);}};
  image.onerror=()=>{if(element._avatarPending===src)element._avatarPending=null;image.remove();};
  image.src=src;if(!old)element.append(image);
 };
 const view=value=>document.body.dataset.view=value;

 const loadTokens=new Map();
 function beginLoading(id,label,delay=0){
  const element=$(id),previous=loadTokens.get(id);
  if(previous)clearTimeout(previous.timer);
  const token={timer:null};loadTokens.set(id,token);
  const show=()=>{if(loadTokens.get(id)!==token)return;element.textContent=label;element.classList.remove('is-error');element.hidden=false;};
  if(delay>0)token.timer=setTimeout(show,delay);else show();
  return error=>{if(loadTokens.get(id)!==token)return;clearTimeout(token.timer);loadTokens.delete(id);element.hidden=!error;element.textContent=error||'';element.classList.toggle('is-error',!!error);};
 }
 const accountStatus=a=>a.connected?'Conectada':({connecting:'Reconectando…',needs_pairing:'Requiere vinculación',auth_failure:'Requiere vinculación',error:'Error de conexión',expired:'Conexión interrumpida',disconnected:'Sin conexión'})[a.status]||'Sin conexión';
 function notice(text){$('notice').textContent=text;$('notice').hidden=!text;clearTimeout(noticeTimer);if(text)noticeTimer=setTimeout(()=>{$('notice').hidden=true;},8000);}
 function locked(text){clearDownloadReturn();state.availableAccounts=[];threadViews.clear();resetThreadView();state.epoch++;resetChatDetails();pauseAutoChats();lastAccountsAt=0;lastChatsAt=0;chatRequests.clear();loadedChatPeers.clear();if($('contact-info-dialog').open)$('contact-info-dialog').close();state.me=null;state.account=null;state.chat=null;csrf='';$('accounts').replaceChildren();$('chats').replaceChildren();$('thread').replaceChildren();$('media-dialog').close();$('media-body').replaceChildren();$('message').value='';$('workspace').hidden=true;$('login').hidden=false;$('login-status').textContent=text||'Abre tu acceso personal desde Telegram: /panel.';}

 async function api(path,body,timeout=0){
  let response;
  try{
   response=await fetch('/api/panel/'+path,{cache:'no-store',method:body?'POST':'GET',
    headers:body?{'Content-Type':'application/json','X-Panel-CSRF':csrf}:{},
    body:body?JSON.stringify(body):undefined,...(timeout?{signal:AbortSignal.timeout(timeout)}:{})});
  }catch(error){
   if(error?.name==='TimeoutError'||error?.name==='AbortError')throw Error('La consulta tardó demasiado. Puedes volver a intentarlo.');
   throw Error('No se pudo conectar con el servidor. Comprueba la conexión e inténtalo de nuevo.');
  }
  let data;
  try{data=await response.json();}catch{throw Error('No se pudo leer la respuesta. Inténtalo de nuevo.');}
  if(!response.ok){if(response.status===401)locked(data.error);const error=Error(data.error||'No se pudo completar la consulta.');error.status=response.status;throw error;}
  return data;
 }
 const accountQuery=()=>encodeURIComponent(state.account.id),chatQuery=()=>`account=${accountQuery()}&peer=${encodeURIComponent(state.chat.peer)}`;
 // Only the account/chat currently visible receives a short-lived priority.
 // This is a scheduling hint, not a new data-access or download permission.
 function reportFocus(force=false){
  if(!state.me)return Promise.resolve();
  const visible=!document.hidden&&document.body.dataset.view!=='accounts';
  const account=visible?state.account?.id||null:null;
  const peer=visible&&document.body.dataset.view==='thread'?state.chat?.peer||null:null;
  const payload={account,peer},signature=JSON.stringify(payload),now=Date.now();
  if(!force&&signature===lastFocus&&now-lastFocusAt<15000)return focusChain;
  lastFocus=signature;lastFocusAt=now;
  focusChain=focusChain.catch(()=>{}).then(()=>api('focus',payload,5000)).catch(()=>{lastFocus='';});
  return focusChain;
 }
 const mediaUrl=(id,thumb=false)=>`/api/panel/${thumb?'thumb':'media'}?account=${accountQuery()}&message=${encodeURIComponent(id)}`;
 const time=seconds=>seconds?new Date(seconds*1000).toLocaleString('es',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}):'';
 function threadKey(){return JSON.stringify([String(state.me?.actor),state.account?.id,state.chat?.peer,state.mode]);}
 function resetThreadView(){state.items=[];state.next=null;state.syncCursor=null;state.threadStats=null;state.itemSignature=null;}
 function restoreThreadView(){
  resetThreadView();const saved=threadViews.get(threadKey());if(!saved||saved.expires<=Date.now())return;
  // Do not paint cached content before the authorized server response.
  state.items=saved.items.slice();state.next=saved.next;state.syncCursor=saved.cursor;state.threadStats=saved.stats;
 }
 function saveThreadView(){
  const key=threadKey();threadViews.delete(key);
  // Never persist private messages to localStorage/IndexedDB, and never
  // store a truncated view with an incompatible older-page cursor.
  if(!state.me||!state.account||!state.chat||!state.syncCursor||state.items.length>240)return;
  threadViews.set(key,{account:state.account.id,items:state.items.slice(),next:state.next,cursor:state.syncCursor,stats:state.threadStats,expires:Date.now()+300000});
  while(threadViews.size>12)threadViews.delete(threadViews.keys().next().value);
 }
 function purgeThreadViews(allowed){for(const [key,saved]of threadViews)if(!allowed.has(saved.account))threadViews.delete(key);}
 function mergeThreadDelta(current,items,removed,reset){
  const drop=new Set(removed||[]),found=new Map();
  if(!reset)for(const item of current)if(!drop.has(item.id))found.set(item.logicalId||item.id,item);
  for(const item of items||[])found.set(item.logicalId||item.id,item);
  return [...found.values()].sort((a,b)=>a.timestamp-b.timestamp);
 }
 function clearConversation(){if($('contact-info-dialog').open)$('contact-info-dialog').close();$('contact-info-trigger').classList.remove('is-contact');state.epoch++;state.chat=null;resetThreadView();$('gallery-stats').hidden=true;$('gallery-stats').replaceChildren();$('chat-name').textContent='Selecciona una conversación';$('chat-detail').textContent='Mensajes y archivos sincronizados';$('thread').classList.remove('gallery');$('thread').replaceChildren(node('p','empty','Selecciona una conversación.'));$('tabs').hidden=true;$('sync').hidden=true;$('composer').hidden=true;$('older').hidden=true;$('group-note').hidden=true;$('message').value='';}

 async function accounts(){
  const finish=beginLoading('accounts-load-state','Cargando cuentas vinculadas…',
   $('accounts').querySelector('.account-item')?900:0);
  try{
   const data=await api(linkScope===null?'accounts':'accounts?link='+encodeURIComponent(linkScope),undefined,22000);
   if(!state.me)return;
   lastAccountsAt=Date.now();state.availableAccounts=data.items;purgeThreadViews(new Set(data.items.map(a=>a.id)));
   const old=state.account?.id,signature=JSON.stringify([old,data.items]);
   if(state.accountSignature===signature)return;
   state.accountSignature=signature;
   const root=$('accounts'),existing=new Map([...root.querySelectorAll('.account-item')].map(row=>[row.dataset.account,row])),keep=new Set();
   $('account-count').textContent='CUENTAS · '+data.items.length;
   for(const account of data.items){
    let button=existing.get(account.id);
    if(!button){button=node('button','account-item');button.dataset.account=account.id;button.append(node('span','avatar',account.name.slice(0,1).toUpperCase()),node('span','account-copy'));}
    button.className='account-item'+(old===account.id?' active':'');
    const avatar=button.querySelector('.avatar'),copy=button.querySelector('.account-copy');
    let name=copy.querySelector('strong'),phone=copy.querySelector('.account-phone'),status=copy.querySelector('.account-state');
    if(!name){name=node('strong');phone=node('small','account-phone');status=node('small','account-state');copy.append(name,phone,status);}
    name.textContent=account.name;phone.textContent='+'+account.phone;avatarPhoto(avatar,account.avatar,account.name);
    const label=accountStatus(account);if(status.dataset.label!==label){status.dataset.label=label;status.replaceChildren(node('i','status'+(account.connected?' online':'')),document.createTextNode(label));}
    button.onclick=()=>chooseAccount(account).catch(e=>notice(e.message));keep.add(button);
    if(!button.parentNode)root.append(button);
   }
   for(const child of [...root.children])if(!keep.has(child))child.remove();
   if(linkScope===null&&!data.items.length)$('accounts').append(node('p','empty','Aún no hay cuentas disponibles. Vincula una desde tu enlace de Telegram.'));
   if(old&&!data.items.some(a=>a.id===old)){resetChatDetails();state.account=null;clearConversation();$('chats').replaceChildren();view('accounts');}
   else if(old){state.account=data.items.find(a=>a.id===old);accountHeader();}
  }catch(error){
   finish('No se pudieron consultar las cuentas. Puedes volver a intentarlo.');
   throw error;
  }finally{finish();}
 }


 function setChatFiltersExpanded(expanded){
  const filters=$('private-chat-filters'),toggle=$('chat-filter-toggle');
  filters.hidden=!expanded;
  toggle.setAttribute('aria-expanded',String(expanded));
  toggle.setAttribute('aria-label',expanded?'Ocultar filtros de chats':'Mostrar filtros de chats');
  toggle.title=expanded?'Ocultar filtros':'Mostrar filtros';
 }
 function markActiveChatFilters(){
  $('chat-filter-toggle').classList.toggle('has-active-filters',!!$('country-search').value.trim()||$('media-sort').value!=='recent');
 }

 function accountHeader(){
  $('account-name').textContent=state.account.name;
  $('account-detail').textContent='+'+state.account.phone
   +(state.me.role==='admin'&&state.account.owner?' · '+state.account.owner.name+' · Telegram '+state.account.owner.id:'')
   +' · '+accountStatus(state.account)+(state.account.connected?'':' · Puedes revisar el historial guardado');
 }

 async function chooseAccount(account){
  resetChatDetails();pauseAutoChats();loadedChatPeers.clear();
  state.account=account;setChatFiltersExpanded(false);$('private-chat-folders').hidden=account.privateOnly===false;state.chatSignature=null;state.chatsNext=null;lastChatsAt=0;
  clearConversation();$('search').value='';$('country-search').value='';$('media-sort').value='recent';markActiveChatFilters();state.folder='all';for(const b of document.querySelectorAll('.chat-folder')){const active=b.dataset.folder==='all';b.classList.toggle('selected',active);b.setAttribute('aria-pressed',String(active));}$('chats').replaceChildren();
  accountHeader();view('chats');reportFocus();
  await chats(); // Account data was just loaded; do not immediately requery it.
 }

 function appendChatRow(chat){
    if(updateChatRow(chat)||loadedChatPeers.has(chat.peer))return;
    loadedChatPeers.add(chat.peer);
    const button=node('button','chat-item'+(state.chat?.peer===chat.peer?' active':'')),
     avatar=node('span','avatar',chat.group?'▧':chat.name.slice(0,1).toUpperCase()),copy=node('span','chat-copy');
    button._chat=chat;button.dataset.peer=chat.peer;liveChatRows.set(chat.peer,button);
    avatarPhoto(avatar,chat.avatar,chat.name);
    copy.append(node('strong','',chat.name));
    if(chat.phone&&!chat.group)copy.append(node('small','chat-phone',chat.phone));
    copy.append(node('small','chat-preview',chatPreview(chat)));
    if(Number.isFinite(chat.photos)&&Number.isFinite(chat.videos))copy.append(node('small','chat-stat',chat.photos.toLocaleString('es')+' fotos · '+chat.videos.toLocaleString('es')+' videos'));
    const meta=node('span','chat-meta');
    if(chat.timestamp)meta.append(node('time','',new Date(chat.timestamp*1000).toLocaleTimeString('es',{hour:'2-digit',minute:'2-digit'})));
    button.append(avatar,copy,meta);
    if(chat.unread)meta.append(node('span','unread',String(chat.unread)));
    button.onclick=()=>chooseChat(button._chat).catch(e=>notice(e.message));
    $('chats').append(button);
   }
 async function chats(append=false){
  if(!state.account)return;
  const id=state.account.id,query=$('search').value,country=$('country-search').value.trim(),sort=$('media-sort').value,folder=state.folder||'all',offset=append?state.chatsNext:0;
  if(append&&offset==null)return;
  const requestKey=JSON.stringify([id,query,country,sort,folder,offset,append]);
  if(chatRequests.has(requestKey))return;
  chatRequests.add(requestKey);
  const hadRows=!!$('chats').querySelector('.chat-item');
  const finish=beginLoading('chats-load-state',append?'Cargando más conversaciones…':'Cargando conversaciones e historial…',
   hadRows?5000:0);
  try{
   const data=await api('chats?account='+encodeURIComponent(id)+'&q='+encodeURIComponent(query)+'&country='+encodeURIComponent(country)+'&sort='+encodeURIComponent(sort)+'&folder='+encodeURIComponent(folder)+'&offset='+(offset||0),undefined,25000);
   if(state.account?.id!==id||$('search').value!==query||$('country-search').value.trim()!==country||$('media-sort').value!==sort||(state.folder||'all')!==folder)return;
   if(!append)lastChatsAt=Date.now();
   const signature=JSON.stringify([id,query,country,sort,folder,data.items,data.counts?.archived]);
   if(!append&&state.chatSignature===signature){resumeAutoChats();return;}
   state.chatSignature=append?null:signature;
   if(!append){$('chats').replaceChildren();loadedChatPeers.clear();}
   if(!append)liveChatRows.clear();
   state.chatsNext=data.next;$('more-chats').hidden=data.next===null;$('archived-total').textContent=Number.isFinite(data.counts?.archived)?String(data.counts.archived):'';
   for(const chat of data.items)appendChatRow(chat);
   if(!$('chats').children.length)$('chats').append(node('p','empty',
        folder==='archived'?'No hay chats archivados recibidos de WhatsApp.':
    country?'No hay chats del país seleccionado entre las conversaciones sincronizadas.':
    state.account.connected?'No hay conversaciones sincronizadas. El historial se amplía cuando WhatsApp lo entrega.':
     'Sin conexión. Todavía no hay conversaciones guardadas para consultar.'));
   if(state.chatsNext!=null)resumeAutoChats();
   else pauseAutoChats();
  }catch(error){
   if(state.account?.id===id){
    if(hadRows){notice('No se pudieron actualizar las conversaciones; se conserva la lista anterior.');return;}
    finish('No se pudieron cargar las conversaciones. Inténtalo nuevamente.');
    throw error;
   }
  }finally{
   chatRequests.delete(requestKey);
   if(state.account?.id!==id||hadRows||!$('chats-load-state').classList.contains('is-error'))finish();
  }
 }
 async function chooseChat(chat,mode='messages',restoring=false){pauseAutoChats();state.epoch++;state.chat=chat;state.mode=mode==='gallery'?'gallery':'messages';restoreThreadView();$('chat-name').textContent=chat.name;$('chat-detail').textContent=chat.phone&&!chat.group?chat.phone:state.account.name+(chat.group?' · Grupo':'');$('chat-avatar').textContent=chat.group?'▧':chat.name.slice(0,1).toUpperCase();avatarPhoto($('chat-avatar'),chat.avatar,chat.name);$('contact-info-trigger').classList.toggle('is-contact',!chat.group);$('contact-info-trigger').setAttribute('aria-label','Ver información de '+chat.name);$('tabs').hidden=false;$('sync').hidden=false;$('message').value='';$('composer').hidden=chat.group;$('group-note').hidden=!chat.group;view('thread');reportFocus();selectTab();$('thread').replaceChildren(node('p','empty','Cargando conversación…'));await messages();const key=state.account.id+':'+chat.peer;if(!restoring&&!state.items.length&&state.account.connected&&(!syncTimes.has(key)||Date.now()-syncTimes.get(key)>600000)){syncTimes.set(key,Date.now());api('sync',{account:state.account.id,peer:chat.peer}).catch(()=>{});}}
 async function openContactInfo(){
  const chat=state.chat,account=state.account;
  if(!chat||chat.group||!account)return;
  const dialog=$('contact-info-dialog');
  if(dialog.open)return;
  $('contact-info-heading').textContent='Info. del contacto';
  $('contact-info-photo').textContent=chat.name.slice(0,1).toUpperCase();
  avatarPhoto($('contact-info-photo'),chat.avatar,chat.name);
  $('contact-info-name').textContent=chat.name;
  $('contact-info-phone').textContent=chat.phone||'Número no disponible';
  $('contact-info-type').textContent='Consultando…';
  $('contact-info-category-row').hidden=true;
  $('contact-info-description-row').hidden=true;
  $('contact-info-gallery-count').textContent='Consultar galería ›';
  dialog.showModal();
  try{
   const data=await api('contact-info?'+chatQuery(),undefined,11000);
   if(!dialog.open||state.chat!==chat||state.account?.id!==account.id)return;
   $('contact-info-heading').textContent=data.type==='business'?'Info. de la empresa':'Info. del contacto';
   $('contact-info-name').textContent=data.name||chat.name;
   $('contact-info-phone').textContent=data.phone||chat.phone||'Número no disponible';
   $('contact-info-type').textContent=({business:'WhatsApp Business',normal:'WhatsApp normal',unknown:'Tipo no disponible'})[data.type]||'Tipo no disponible';
   $('contact-info-category-row').hidden=!data.category;
   $('contact-info-category').textContent=data.category||'';
   $('contact-info-description-row').hidden=!data.description;
   $('contact-info-description').textContent=data.description||'';
   if(data.detected){
    const photos=Number(data.detected.photos||0).toLocaleString('es');
    const videos=Number(data.detected.videos||0).toLocaleString('es');
    $('contact-info-gallery-count').textContent=photos+' fotos · '+videos+' videos ›';
   }
  }catch{
   if(dialog.open&&state.chat===chat)$('contact-info-type').textContent='Información no disponible';
  }
 }
 $('contact-info-trigger').onclick=()=>openContactInfo().catch(()=>{});
 $('contact-info-close').onclick=()=>$('contact-info-dialog').close();
 $('contact-info-dialog').addEventListener('click',event=>{
  if(event.target===$('contact-info-dialog'))$('contact-info-dialog').close();
 });
 $('contact-info-gallery').onclick=()=>{
  $('contact-info-dialog').close();
  if(state.chat&&!state.chat.group)$('tab-gallery').click();
 };
 function selectTab(){$('tab-messages').classList.toggle('selected',state.mode==='messages');$('tab-gallery').classList.toggle('selected',state.mode==='gallery');$('thread').classList.toggle('gallery',state.mode==='gallery');$('older').textContent=state.mode==='gallery'?'Cargar más fotos y videos':'Cargar mensajes anteriores';$('gallery-stats').hidden=state.mode!=='gallery';}
 function renderGalleryStats(stats){
  const target=$('gallery-stats');
  if(!stats){target.replaceChildren(node('span','','Consultando cantidades de fotos y videos…'));return;}
  const digits=value=>Number(value||0).toLocaleString('es');
  const counts=value=>digits(value.photos)+' fotos · '+digits(value.videos)+' videos';
  const first=stats.firstBatch
   ?'Primer lote registrado: '+counts(stats.firstBatch)
   :'Primer lote: sin registro anterior';
  target.replaceChildren(
   node('div','gallery-stats-line','Detectadas por WhatsApp: '+counts(stats.detected)),
   node('div','gallery-stats-line','Descargadas en el archivo local: '+(stats.downloaded?counts(stats.downloaded):'No disponible')),
   node('div','gallery-stats-line',first),
   node('small','gallery-stats-help','Conteos del historial recibido; no representan el total de la galería del teléfono. El primer lote se registra desde esta actualización.')
  );
 }

 async function messages(older=false){
  if(!state.chat||state.busy?.epoch===state.epoch||older&&!state.next)return;
  const epoch=state.epoch,mode=state.mode,lock={epoch};state.busy=lock;
  const gallery=mode==='gallery';
  const label=gallery?(older?'Cargando más fotos y videos…':'Cargando fotos y videos…'):
   (older?'Cargando mensajes anteriores…':'Cargando historial de mensajes…');
  const finish=beginLoading('thread-load-state',label,state.items.length?900:0);
  try{
   const data=await api((gallery?'gallery':'messages')+'?'+chatQuery()+
    (older?'&before='+encodeURIComponent(state.next):'')+'&sync='+encodeURIComponent(state.syncCursor||''),undefined,25000);
   if(epoch!==state.epoch||mode!==state.mode)return;
   const reset=!!data.reset,hadCursor=!!state.syncCursor;
   if(reset){state.items=[];state.next=null;state.threadStats=null;state.itemSignature=null;}
   if(gallery){
    if(data.stats!==undefined)state.threadStats=data.stats;
    if(data.stats!==undefined||state.itemSignature===null)renderGalleryStats(state.threadStats);
   }
   const removed=data.removed||[];
   if(reset||data.items.length||removed.length){
    state.items=mergeThreadDelta(state.items,data.items,removed,reset);
    state.itemSignature=null;
   }
   const next=older||!hadCursor||reset||state.next===null?data.next:state.next;
   if(next!==state.next){state.next=next;state.itemSignature=null;}
   if(data.cursor)state.syncCursor=data.cursor;
   if(state.itemSignature===null){if(renderMessages(!older)!==false)state.itemSignature='rendered';}
   saveThreadView();
  }catch(error){
   if(epoch!==state.epoch)return;
   if(error.status===404){threadViews.delete(threadKey());clearConversation();await accounts();}
   else{
    finish('No se pudo cargar '+(gallery?'la galería':'el historial')+'. Se volverá a intentar.');
    if(!state.items.length)$('thread').replaceChildren(node('p','empty','No se pudo cargar el contenido. El panel volverá a consultarlo.'));
    notice(error.message);
   }
  }finally{finish();if(state.busy===lock)state.busy=false;}
 }
 const syncTimes=new Map();
 const duration=seconds=>Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0');
 function mediaButton(message){
  const url=mediaUrl(message.id);if(['audio','ptt'].includes(message.type)){
   const player=node('div','voice-player'),play=node('button','voice-play','▶'),body=node('div','voice-body'),wave=node('div','voice-wave'),audio=node('audio');audio.preload='none';audio.src=url;audio.hidden=true;play.setAttribute('aria-label','Reproducir audio');const values=message.waveform?.length?message.waveform:Array(36).fill(20),svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 220 36');svg.setAttribute('aria-hidden','true');const bars=[];for(let i=0;i<36;i++){const v=values[Math.floor(i*values.length/36)]||0,h=4+Math.min(31,v/100*31),rect=document.createElementNS(svg.namespaceURI,'rect');rect.setAttribute('x',String(i*6));rect.setAttribute('y',String((36-h)/2));rect.setAttribute('width','3');rect.setAttribute('height',String(h));rect.setAttribute('rx','1.5');svg.append(rect);bars.push(rect);}const range=node('input','voice-seek');range.type='range';range.min=0;range.max=1000;range.value=0;range.setAttribute('aria-label','Posición del audio');wave.append(svg,range);const foot=node('div','voice-foot'),clock=node('span','',duration(message.duration||0)),speed=node('button','voice-speed','1×');speed.setAttribute('aria-label','Velocidad del audio');speed.onclick=()=>{audio.playbackRate=audio.playbackRate===1?1.5:audio.playbackRate===1.5?2:1;speed.textContent=audio.playbackRate+'×';};foot.append(clock,speed);body.append(wave,foot);player.append(play,body,audio);play.onclick=()=>{if(audio.paused){for(const other of $('thread').querySelectorAll('audio,video'))if(other!==audio)other.pause();audio.play().catch(()=>notice('No se pudo reproducir el audio. Comprueba la conexión de la cuenta.'));}else audio.pause();};audio.onplay=()=>{play.textContent='Ⅱ';play.setAttribute('aria-label','Pausar audio');};audio.onpause=audio.onended=()=>{play.textContent='▶';play.setAttribute('aria-label','Reproducir audio');};audio.ontimeupdate=()=>{const progress=audio.duration?audio.currentTime/audio.duration:0;range.value=Math.round(progress*1000);clock.textContent=duration(audio.currentTime||message.duration||0);bars.forEach((b,i)=>b.classList.toggle('played',i/36<progress));};audio.onloadedmetadata=()=>{if(!audio.currentTime)clock.textContent=duration(Number.isFinite(audio.duration)?audio.duration:message.duration||0);};range.oninput=()=>{if(Number.isFinite(audio.duration))audio.currentTime=Number(range.value)/1000*audio.duration;};return player;
  }
  if(message.type==='video'&&state.mode!=='gallery'){const video=node('video','chat-video');video.controls=true;video.playsInline=true;video.preload='none';video.src=url;if(message.thumbnail)video.poster=mediaUrl(message.id,true);return video;}
  const button=node('button','media-open '+(['image','video','sticker'].includes(message.type)?'visual-media':'file-media'));button.setAttribute('aria-label',message.type==='video'?'Abrir video':message.type==='image'?'Abrir foto':'Abrir '+message.name);
  if(state.mode==='gallery'&&state.account?.privateOnly!==false&&!message.archived&&['image','video'].includes(message.type)){
   button.append(node('span','media-placeholder','Pendiente de descarga'),node('time','',time(message.timestamp)));
   button.onclick=()=>openMedia(message);return button;
  }
  const archivedPhoto=message.type==='image'&&message.archived&&message.size<=8*1024*1024;
  if(message.thumbnail||archivedPhoto){
   const placeholder=node('span','media-placeholder thumb-loading','Cargando vista previa…');button.append(placeholder);
   const image=node('img');image.alt=message.type==='video'?'Vista previa del video':'Vista previa de la foto';image.loading='lazy';image.decoding='async';
   const src=message.thumbnail?mediaUrl(message.id,true):url,epoch=state.epoch;
   let fallback=false,retries=0;
   image.onload=()=>{image.hidden=false;placeholder.remove();};
   image.onerror=()=>{
    if(!fallback&&message.thumbnail&&archivedPhoto){fallback=true;image.src=url;return;}
    image.hidden=true;
    if(retries++===0){setTimeout(()=>{if(state.epoch===epoch&&image.isConnected){image.hidden=false;image.src=fallback?url:src;}},15000);}
    placeholder.classList.remove('thumb-loading');placeholder.textContent=message.type==='video'?'▶ Abrir video':'▧ Abrir foto';
   };
   image.src=src;button.append(image);
  }else button.append(node('span','media-placeholder',({image:'▧ Abrir foto',video:'▶ Abrir video',document:'▤ '+message.name,sticker:'◈ Abrir sticker'})[message.type]||message.name));
  if(message.type==='video')button.append(node('span','video-duration','▶ '+duration(message.duration||0)));
  if(!['image','video','sticker'].includes(message.type)&&message.size)button.append(node('small','', (message.size/1024/1024).toFixed(1)+' MB'));
  if(state.mode==='gallery')button.append(node('time','',time(message.timestamp)));button.onclick=()=>openMedia(message);return button;
 }
 function renderMessages(scrollLatest){
  const thread=$('thread');if([...thread.querySelectorAll('audio,video')].some(m=>!m.paused&&!m.ended))return false;
  const nearBottom=thread.scrollHeight-thread.scrollTop-thread.clientHeight<100,oldHeight=thread.scrollHeight,oldScroll=thread.scrollTop,existing=new Map([...thread.children].filter(el=>el.dataset.waRow).map(el=>[el.dataset.waRow,el])),desired=[];let lastDate='';
  const retain=(key,signature,make)=>{let row=existing.get(key);if(!row||row.dataset.waSignature!==signature){row=make();row.dataset.waRow=key;row.dataset.waSignature=signature;}desired.push(row);return row;};
  for(const message of state.mode==='gallery'?state.items.slice().reverse():state.items){if(state.mode==='gallery'){const row=retain('gallery:'+message.id,JSON.stringify([message.type,message.thumbnail,message.archived,message.duration,message.size,message.timestamp,message.name]),()=>mediaButton(message));row.onclick=()=>openMedia(message);continue;}const date=new Date(message.timestamp*1000),day=date.toLocaleDateString('es');if(lastDate!==day){const today=new Date(),yesterday=new Date();yesterday.setDate(today.getDate()-1);const label=day===today.toLocaleDateString('es')?'HOY':day===yesterday.toLocaleDateString('es')?'AYER':date.toLocaleDateString('es',{day:'numeric',month:'long',year:'numeric'});retain('date:'+day,label,()=>node('div','date-divider',label));lastDate=day;}
   retain('message:'+message.id,JSON.stringify(message),()=>{const row=node('div','message-row'+(message.fromMe?' mine':'')),bubble=node('div','bubble'+(message.media?' with-media':''));if(!message.fromMe&&state.chat.group&&message.sender)bubble.append(node('span','sender',message.sender));if(message.media)bubble.append(mediaButton(message));if(message.text)bubble.append(node('span','message-text',message.text));else if(!message.media)bubble.append(node('span','',message.type==='system'?'Mensaje no disponible':'Mensaje'));const stamp=node('time','',date.toLocaleTimeString('es',{hour:'2-digit',minute:'2-digit'}));if(message.fromMe&&message.status>=2){const ticks=node('span','ticks'+(message.status>=4?' read':''),message.status>=3?'✓✓':'✓');ticks.setAttribute('aria-label',message.status>=4?'Leído':message.status>=3?'Entregado':'Enviado');stamp.append(ticks);}bubble.append(stamp);row.append(bubble);return row;});
  }
  if(!state.items.length)desired.push(node('p','empty',state.mode==='gallery'?(state.account.connected?'No hay fotos o videos sincronizados todavía.':'Sin conexión: todavía no hay fotos o videos guardados para mostrar.'):(state.account.connected?'No hay mensajes disponibles todavía. Puedes solicitar más historial.':'Sin conexión: todavía no hay mensajes guardados en este chat.')));
  const keep=new Set(desired);let current=thread.firstElementChild;
  for(const item of desired){if(item!==current)thread.insertBefore(item,current);current=item.nextElementSibling;}
  for(const item of [...thread.children])if(!keep.has(item))item.remove();
  $('older').hidden=!state.next;if(state.mode==='messages'){if(scrollLatest&&(nearBottom||oldHeight<thread.clientHeight))thread.scrollTop=thread.scrollHeight;else if(!scrollLatest)thread.scrollTop=oldScroll+thread.scrollHeight-oldHeight;}
 }
 function openMedia(message){$('media-title').textContent=message.name;$('media-body').replaceChildren(node('p','empty','Abriendo archivo…'));$('download').href=mediaUrl(message.id)+'&download=1';$('download').download=message.name||'archivo';$('download').dataset.message=message.id;$('download').textContent='↓ Descargar archivo';$('media-dialog').showModal();const src=mediaUrl(message.id);let el;if(message.type==='image'||message.type==='sticker'){el=node('img');el.alt=message.text||message.name;}else if(message.type==='video'){el=node('video');el.controls=true;el.playsInline=true;el.preload='metadata';}else if(message.type==='audio'||message.type==='ptt'){el=node('audio');el.controls=true;el.playsInline=true;el.preload='metadata';}if(el){el.src=src;el.onerror=()=>{$('media-body').replaceChildren(node('p','empty','No se pudo abrir el archivo. Si sigue pendiente, inténtalo cuando finalice la descarga.'));};$('media-body').replaceChildren(el);}else $('media-body').replaceChildren(node('p','empty','Usa Descargar archivo para abrir este documento.'));}
 // Keep the original conversation and preview in their own browser context.
 // The browser decides where to present native Files/download progress.
 function clearDownloadReturn(){try{const next={...(history.state||{})};delete next.waDownloadReturn;history.replaceState(next,'');}catch{}}
 $('download').addEventListener('click',()=>{if(!state.me||!state.account||!state.chat)return;try{history.replaceState({...(history.state||{}),waDownloadReturn:{actor:String(state.me.actor),account:state.account.id,peer:state.chat.peer,mode:state.mode,message:$('download').dataset.message}},'');}catch{}});
 $('media-dialog').addEventListener('close',clearDownloadReturn);
 $('close-media').onclick=()=>{$('media-dialog').close();$('media-body').replaceChildren();clearDownloadReturn();};$('media-dialog').addEventListener('click',e=>{if(e.target===$('media-dialog'))$('close-media').click();});
 $('search').oninput=()=>{chatListGeneration++;detailsRefreshAt=0;pauseAutoChats();clearTimeout(searchTimer);searchTimer=setTimeout(()=>chats().catch(e=>notice(e.message)),250);};$('more-chats').onclick=()=>{pauseAutoChats();chats(true).catch(e=>notice(e.message));};$('older').onclick=()=>messages(true);
 $('chat-filter-toggle').onclick=()=>setChatFiltersExpanded($('private-chat-filters').hidden);
 $('country-search').oninput=()=>{markActiveChatFilters();pauseAutoChats();clearTimeout(searchTimer);searchTimer=setTimeout(()=>chats().catch(e=>notice(e.message)),300);};
 $('media-sort').onchange=()=>{markActiveChatFilters();pauseAutoChats();chats().catch(e=>notice(e.message));};
 for(const button of document.querySelectorAll('.chat-folder'))button.onclick=()=>{
  if(state.folder===button.dataset.folder)return;
  state.folder=button.dataset.folder;
  for(const b of document.querySelectorAll('.chat-folder')){const active=b.dataset.folder===state.folder;b.classList.toggle('selected',active);b.setAttribute('aria-pressed',String(active));}
  pauseAutoChats();resetChatDetails();state.chatSignature=null;state.chatsNext=null;
  $('chats').replaceChildren(node('p','empty','Cargando carpeta…'));
  chats().catch(e=>notice(e.message));
 };

 for(const mode of ['messages','gallery'])$('tab-'+mode).onclick=()=>{if(state.mode===mode)return;state.mode=mode;state.epoch++;restoreThreadView();selectTab();if(mode==='gallery')renderGalleryStats(null);reportFocus();$('thread').replaceChildren(node('p','empty',mode==='gallery'?'Preparando galería…':'Preparando conversación…'));messages();};
 $('sync').onclick=async()=>{if(!state.chat)return;$('sync').disabled=true;try{const data=await api('sync',{account:state.account.id,peer:state.chat.peer});notice(data.message);}catch(e){notice(e.message);}finally{$('sync').disabled=false;}};
 $('composer').onsubmit=async event=>{event.preventDefault();const text=$('message').value.trim();if(!text||!state.chat||state.chat.group)return;if(!confirm('¿Enviar este mensaje a '+state.chat.name+' desde +'+state.account.phone+'?\n\n'+text))return;const request=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');const epoch=state.epoch,account=state.account.id,peer=state.chat.peer;$('send').disabled=true;try{await api('send',{account,peer,text,request});if(state.epoch===epoch){if($('message').value.trim()===text)$('message').value='';await messages();}}catch(e){notice(e.message);}finally{$('send').disabled=false;}};
 $('back-accounts').onclick=()=>{pauseAutoChats();view('accounts');reportFocus(true);};$('back-chats').onclick=()=>{view('chats');reportFocus(true);detailsRefreshAt=0;resumeAutoChats(450);};$('logout').onclick=async()=>{try{await api('logout',{});}finally{locked('Sesión cerrada. Abre otro acceso desde Telegram cuando quieras volver.');}};
 async function restoreDownloadReturn(){
  const saved=history.state?.waDownloadReturn;if(!saved||String(saved.actor)!==String(state.me?.actor)){clearDownloadReturn();return;}
  clearDownloadReturn();
  const account=(state.availableAccounts||[]).find(a=>a.id===saved.account);
  if(!account||!/^\d+@(s\.whatsapp\.net|lid)$/.test(saved.peer||''))return;
  await chooseAccount(account);
  let row=liveChatRows.get(saved.peer),chat=row?._chat;
  if(!chat){try{const d=await api('contact-info?account='+encodeURIComponent(account.id)+'&peer='+encodeURIComponent(saved.peer),undefined,11000);if(state.account?.id!==account.id)return;chat={peer:saved.peer,name:d.name||'Contacto',phone:d.phone||null,avatar:d.avatar||null,group:false};}catch{return;}}
  await chooseChat(chat,saved.mode,true);
  const message=state.items.find(m=>m.id===saved.message);if(message&&state.chat?.peer===chat.peer)openMedia(message);
 }
 async function start(){try{const token=location.hash.slice(1);if(token){history.replaceState(null,'',location.pathname+location.search);$('login-status').textContent='Comprobando tu acceso…';await api('login',{token});}state.me=await api('me');csrf=state.me.csrf;$('editor-link').hidden=state.me.role!=='admin';$('user-name').textContent=state.me.name+(state.me.role==='admin'?' · Administrador':'');$('login').hidden=true;$('workspace').hidden=false;view('accounts');await accounts().catch(e=>notice(e.message));await restoreDownloadReturn().catch(()=>{});}catch(e){if(e.status===401&&!location.hash){location.replace('/acceso?next=%2Fpanel');return;}locked(e.message);}}
 // Poll only the open WhatsApp conversation or gallery independently of the account directory.
 function refreshOpenThread(){if(state.me&&!document.hidden&&state.chat&&state.account?.privateOnly!==false&&document.body.dataset.view==='thread')void messages().catch(error=>notice(error.message));}
 setInterval(refreshOpenThread,3000);
 setInterval(()=>{if(state.account?.privateOnly!==false)void refreshLoadedChatDetails().catch(()=>{});},5000);
 setInterval(async()=>{
  if(!state.me||document.hidden||refreshBusy)return;
  refreshBusy=true;reportFocus();
  try{
   // Keep the active conversation responsive. Do not keep reloading the
   // entire chat directory while a conversation or gallery is open.
   const screen=document.body.dataset.view;
   if(state.chat&&screen==='thread'&&state.account?.privateOnly===false)await messages();
   // Do not collapse pages that the user has already expanded with Cargar más.
   if(state.account&&screen==='chats'&&state.account.privateOnly===false&&state.chatsNext==null&&$('chats').querySelectorAll('.chat-item').length<=50&&Date.now()-lastChatsAt>=30000)await chats();
   if(Date.now()-lastAccountsAt>=(state.account?.privateOnly===false?30000:10000))await accounts();
   if(state.account&&screen==='chats'&&state.account.privateOnly===false)await refreshLoadedChatDetails();
  }catch(e){notice(e.message);}finally{refreshBusy=false;}
 },10000);
 window.addEventListener('online',()=>{if(state.me){reportFocus(true);refreshOpenThread();accounts().catch(e=>notice(e.message));resumeAutoChats(450);}});
 document.addEventListener('visibilitychange',()=>{
  if(!state.me)return;
  reportFocus(true);
  if(document.hidden)pauseAutoChats();
  else{detailsRefreshAt=0;refreshOpenThread();accounts().catch(e=>notice(e.message));resumeAutoChats(450);}
 });start();
})();
