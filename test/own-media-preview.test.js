import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../public/own-media.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../public/own-media.html',import.meta.url),'utf8');
test('only explicitly selected local files and no network access',()=>{
 assert.match(html,/type="file"[^>]+multiple/);
 assert.match(html,/connect-src 'none'/);
 assert.doesNotMatch(source,/\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon|localStorage|indexedDB)\b/);
 assert.match(source,/URL\.createObjectURL\(record\.file\)/);
});
test('thumbnail dimensions are bounded and do not upscale',()=>{
 const start=source.indexOf('function targetSize('),end=source.indexOf('\n  function waitFor(',start);
 const ctx=vm.createContext({MAX_SIDE:480});
 vm.runInContext(source.slice(start,end),ctx);
 assert.deepEqual(Array.from(vm.runInContext('targetSize(1920,1080)',ctx)),[480,270]);
 assert.deepEqual(Array.from(vm.runInContext('targetSize(720,1280)',ctx)),[270,480]);
 assert.deepEqual(Array.from(vm.runInContext('targetSize(120,90)',ctx)),[120,90]);
 assert.throws(()=>vm.runInContext('targetSize(0,0)',ctx));
});
test('bounded local work and session cleanup',()=>{
 assert.match(source,/active < 2/);
 assert.match(source,/MAX_CACHE = 24 \* 1024 \* 1024/);
 assert.match(source,/MAX_FILES = 2000/);
 assert.match(source,/pending\.length = 0/);
 assert.match(source,/URL\.revokeObjectURL/);
 assert.match(source,/generation !== generation/);
 assert.match(source,/add\(e\.target\.files\)/);
});
