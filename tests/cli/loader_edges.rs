use super::common::*;

#[test]
fn require_hook_handoff_and_virtual_modules() {
    let dir = TempDir::new("require-hook-handoff");
    dir.write("package.json", r#"{"type":"module"}"#);
    dir.write("value.js", "export default 42");
    dir.write("next.mjs", "export default 73");
    dir.write("named#part.mjs", "export default 10");
    dir.write("with space.mjs", "export default 12");
    dir.write("side.cjs", "module.exports={}");
    dir.write("other/sub.cjs", "module.exports=99");
    let file=dir.write("main.mjs",r#"
import {registerHooks,createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {URL,fileURLToPath} from 'node:url';
import {Buffer} from 'node:buffer';
const require=createRequire(import.meta.url);
const calls=[];
const hook=registerHooks({
 resolve(id,ctx,next){
  calls.push('r:'+id);
  if(id==='builtin')return next('node:path');
  if(id==='redirect')return next('./sub.cjs',{parentURL:new URL('./other/parent.js',import.meta.url).href});
  if(id.startsWith('virtual:'))return {url:id,format:id==='virtual:cjs'?'commonjs':'module',shortCircuit:true};
  return {...next(id,{conditions:ctx.conditions})};
 },
 load(url,ctx,next){
  calls.push('l:'+url);
  if(url==='virtual:esm'){
   registerHooks({load(u,c,n){return n(u)}}).deregister();
   return {format:ctx.format,source:Uint8Array.from(Buffer.from('export default 7')).buffer,shortCircuit:true};
  }
  if(url==='virtual:cjs')return {format:ctx.format,source:Uint8Array.from(Buffer.from("exports.n=require('node:path').sep;exports.bad=()=>require('./side.cjs')")),shortCircuit:true};
  return {...next(url,ctx)};
 }});
assert.equal(require('./value.js').default,42);
assert.equal(calls.length,2);
assert.equal(require('./next.mjs').default,73);
assert.equal(calls.length,4);
assert.equal(require('./named#part.mjs').default,10);
assert.equal(require('virtual:esm').default,7);
assert.equal(require('redirect'),99);
const v=require('virtual:cjs');
assert.equal(v.n,require('builtin').sep);
assert.throws(v.bad,{code:'MODULE_NOT_FOUND'});
const real=require('./side.cjs');
assert.equal((await import('./side.cjs?other')).default,real);
const encoded=fileURLToPath(new URL('./with space.mjs',import.meta.url)).replaceAll(' ','%20');
assert.equal((await import(encoded)).default,12);
assert.equal(import.meta.resolve(encoded),new URL('./with%20space.mjs',import.meta.url).href);
hook.deregister();
const incomplete=registerHooks({resolve(){return {url:'virtual:no'}}});
assert.throws(()=>require('no'),{code:'ERR_LOADER_CHAIN_INCOMPLETE'});
incomplete.deregister();
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[test]
fn esm_resolution_metadata_and_non_file_loads() {
    let dir = TempDir::new("resolution-metadata");
    dir.write("json.txt", r#"{"x":42}"#);
    let file=dir.write("entry.mjs",r#"
import {registerHooks} from 'node:module';
import {URL} from 'node:url';
import assert from 'node:assert/strict';
const calls=[];
registerHooks({
 resolve(id,c,next){
  if(id==='json')return {url:new URL('./json.txt',import.meta.url).href,format:'json',importAttributes:{type:'json'},shortCircuit:true};
  if(id==='v')return {url:'virtual:value',format:'module',shortCircuit:true};
  return next(id);
 },
 load(u,c,next){
  calls.push(u);
  if(u==='virtual:value')return {format:c.format,source:"export default import.meta.resolve('node:path')",shortCircuit:true};
  if(u.endsWith('/json.txt')){assert.equal(c.format,'json');assert.equal(c.importAttributes.type,'json');}
  if(u==='node:querystring')return {format:'module',source:'export const test=19',shortCircuit:true};
  const x=next(u);
  if(u.startsWith('data:')){assert(x.source);x.source='export default 22';}
  return x;
 }
});
assert.equal((await import('v')).default,'node:path');
assert.equal((await import('json')).default.x,42);
assert.equal((await import('node:querystring')).test,19);
assert.equal((await import('data:text/javascript,export default 1')).default,22);
assert.equal(calls.length,4);
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "async-io")]
#[test]
fn async_builtin_delegation_and_lossless_data() {
    let dir = TempDir::new("loader-builtin");
    dir.write(
        "loader.mjs",
        r#"
export function load(url,ctx,next){
 if(url==='node:querystring')return {format:'builtin',shortCircuit:true};
 return next(url);
}
"#,
    );
    let file=dir.write("entry.mjs",r#"
import assert from 'node:assert/strict';
import {register,registerHooks} from 'node:module';
for(const data of [new Array(1),Object.assign([],{x:1}),Object.defineProperty({},'x',{value:2})])
 assert.throws(()=>register('./loader.mjs',import.meta.url,{data}),{code:'ERR_NANOJS_UNSUPPORTED'});
register('./loader.mjs',import.meta.url);
let called=false;
registerHooks({load(u,c,n){const result=n(u);assert.equal(result.shortCircuit,true);called=true;return result}});
assert.equal(typeof (await import('node:querystring')).parse,'function');
assert(called);
"#);
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
}
