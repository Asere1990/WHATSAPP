import {readFileSync} from 'node:fs';

const html=readFileSync(new URL('./cubamas-info.html',import.meta.url));
const headers={
  'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Frame-Options':'DENY',
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'Cache-Control':'no-store',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()'
};

export function isCubamasHost(value){
  return /^(?:www\.)?cubamas\.co\.?(?::\d{1,5})?$/i.test(String(value||'').trim());
}
export function isCubamasOrigin(value){
  if(!value)return false;
  try{return isCubamasHost(new URL(value).hostname);}catch{return false;}
}

// The public domain has no access to application handlers or session state.
export function serveCubamas(req,res){
  if(!isCubamasHost(req.headers.host))return false;
  const finish=(status,type,body,extra={})=>{
    res.writeHead(status,{...headers,...extra,'Content-Type':type+'; charset=utf-8','Content-Length':Buffer.byteLength(body)});
    res.end(req.method==='HEAD'?undefined:body);
    return true;
  };
  if(req.method!=='GET'&&req.method!=='HEAD')
    return finish(405,'text/plain','Método no permitido.',{Allow:'GET, HEAD'});
  const path=req.url.split('?',1)[0];
  if(path==='/health')return finish(200,'application/json','{"ok":true}');
  // Always discard URL parameters and old codes. Only fixed sign-in URLs appear in the page.
  const entry=/^\/[a-z0-9][a-z0-9_-]{0,63}\/?$/i.test(path)&&!/^\/(?:api|web|vincular|asociado)\/?$/i.test(path);
  const oldEntry=/^\/vincular\/[A-Za-z0-9_-]{5,64}\/?$/.test(path);
  if(path==='/'||entry||oldEntry)
    return finish(200,'text/html',html);
  return finish(404,'text/plain','Página no encontrada.');
}
