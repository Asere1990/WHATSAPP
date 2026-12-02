import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const panel=readFileSync(new URL('../public/panel.js',import.meta.url),'utf8');
const controller=readFileSync(new URL('../src/panel.js',import.meta.url),'utf8');

test('only a visible selected account/chat sends a temporary priority hint',()=>{
 assert.match(panel,/document\.body\.dataset\.view==='thread'\?state\.chat\?\.peer/);
 assert.match(panel,/if\(!state\.me\)return Promise\.resolve\(\)/);
 assert.match(panel,/account=visible\?state\.account\?\.id/);
 assert.match(panel,/api\('focus',payload,5000\)/);
 assert.match(panel,/visibilitychange/);
 assert.match(panel,/reportFocus\(true\)/);
 assert.match(controller,/this\.account\(session\.actor,account\)/);
 assert.match(controller,/this\.focus\.update\(value,session\.actor,account,selected\)/);
});

test('the active WhatsApp chat/gallery refresh is independent of throttled directory and account updates',()=>{
 assert.match(panel,/function refreshOpenThread\(\).*?void messages\(\)/);
 assert.match(panel,/setInterval\(refreshOpenThread,3000\)/);
 assert.match(panel,/setInterval\(\(\)=>\{if\(state\.account\?\.privateOnly!==false\)void refreshLoadedChatDetails/);
 assert.match(panel,/Date\.now\(\)-lastAccountsAt>=\(state\.account\?\.privateOnly===false\?30000:10000\)/);
 assert.doesNotMatch(panel,/if\(state\.account&&document\.body\.dataset\.view!=='accounts'\)await chats\(\)/);
 assert.match(panel,/\},10000\)/);
 assert.match(panel,/Date\.now\(\)-lastChatsAt>=30000/);
 assert.match(panel,/if\(!state\.me\|\|document\.hidden\|\|refreshBusy\)return/);
 assert.match(panel,/refreshBusy=false/);
});
test('download uses its own native browser context and only restores a freshly authorized account',()=>{
 const html=readFileSync(new URL('../public/panel.html',import.meta.url),'utf8');
 assert.match(html,/id="download"[^>]*download target="_blank" rel="noopener"/);
 assert.match(panel,/waDownloadReturn/);
 assert.match(panel,/String\(saved\.actor\)!==String\(state\.me\?\.actor\)/);
 assert.match(panel,/\(state\.availableAccounts\|\|\[\]\)\.find/);
 assert.match(panel,/clearDownloadReturn\(\);state\.availableAccounts=\[\]/);
});
test('private media is revalidated only after authorized access and disk hits do not consume the remote-download allowance',()=>{
 assert.match(controller,/private, no-cache, must-revalidate/);
 assert.match(controller,/'Vary':'Cookie'/);
 assert.match(controller,/if\(saved\)return saved;\s*limitDownload\(\)/);
 assert.match(controller,/const \{raw,d,key\}=this\.message\(session\.actor,id,/);
 assert.match(panel,/const keep=new Set\(desired\)/);
 assert.match(panel,/message\.archived&&message\.size<=8\*1024\*1024/);
});
