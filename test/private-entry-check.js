import assert from 'node:assert/strict';
import {serveCubamas} from '../src/cubamas-public.js';

export function assertPrivateEntry(link){
 const {host,pathname}=new URL(link);
 const req={method:'GET',url:pathname,headers:{host}};
 let body;
 const res={
  writeHead(status,headers){
   assert.equal(status,200);
   assert.equal(headers['Set-Cookie'],undefined);
   assert.equal(headers.Location,undefined);
  },
  end(bytes){body=bytes.toString();}
 };
 assert.equal(serveCubamas(req,res),true);
 assert.match(body,/Abrir mi panel/);
 assert.doesNotMatch(body,/<form|<input|<script|wa_referral|cm_public_ref/i);
 assert.equal(body.includes(pathname.slice(1)),false);
}
