const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const crypto=require('node:crypto');
const {transformSync}=require('esbuild');

const code=transformSync(fs.readFileSync(path.join(__dirname,'../src/main/runtime/transaction.ts'),'utf8'),{loader:'ts',format:'cjs',target:'node22'}).code;
const hash=bytes=>({size:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')});
const missing=()=>Object.assign(Error('missing'),{code:'ENOENT'});

async function fixture(options={}){
 const files=new Map(),records=new Map(),writes=[],imageOverrides=new Map();let stamp=0,checkpoint;
 const game=path.resolve('X:/main-game'),sourceRoot=path.resolve('X:/existing-build');
 const config=path.resolve('X:/main-config'),metadata=path.resolve('X:/existing-metadata');
 const client='Data/Platform/Plugins/skymp5-client.js',content='Data/Frostveil/readme.txt';
 const original=Buffer.from('verified original client'),updated=Buffer.from('new signed client'),owned=Buffer.from('owned content');
 const put=(name,bytes)=>files.set(path.normalize(name),{bytes:Buffer.from(bytes),stamp:++stamp,links:1n});
 const get=name=>{const value=files.get(path.normalize(name));if(!value)throw missing();return value;};
 const stat=name=>{const value=get(name);return{isFile:()=>true,nlink:value.links,size:BigInt(value.bytes.length),ino:BigInt(value.stamp),dev:1n,mtimeNs:BigInt(value.stamp),ctimeNs:BigInt(value.stamp)};};
 put(path.join(game,client),original);put(path.join(sourceRoot,'client.js'),original);
 put(path.join(game,'SkyrimSE.exe'),Buffer.from('official runtime'));
 put(path.join(config,'plugins.txt'),Buffer.from('*active.esp\r\n'));put(path.join(config,'loadorder.txt'),Buffer.from('active.esp\r\n'));
 const policy={trusted:true,createdAt:'2026-11-27T00:00:00.000Z',files:[{path:'SkyrimSE.exe',...hash(get(path.join(game,'SkyrimSE.exe')).bytes)}],managedFiles:[{path:client,...hash(updated)},{path:content,...hash(owned)}],creations:[],configuration:{pluginsBase64:get(path.join(config,'plugins.txt')).bytes.toString('base64'),loadorderBase64:get(path.join(config,'loadorder.txt')).bytes.toString('base64')}};
 const store={async read(key){if(!records.has(key))throw missing();return structuredClone(records.get(key));},async write(key,value){writes.push(key);records.set(key,structuredClone(value));},async lease(){return async()=>{};}};
 const fileApi={async lstat(name){return stat(name);},async stat(name){return stat(name);},async readFile(name){return Buffer.from(get(name).bytes);},async open(name,mode){if(mode!=='wx')throw Error('Unexpected file mode');if(files.has(name))throw Error('exists');return{async writeFile(bytes){put(name,bytes);},async sync(){},async close(){}};},async rename(from,to){put(to,get(from).bytes);files.delete(from);},async unlink(name){if(!files.delete(name))throw missing();},async statfs(){return{bavail:1000000,bsize:4096};}};
 const contains=(root,name)=>{const rel=path.relative(root,name);return rel!==''&&!rel.startsWith('..')&&!path.isAbsolute(rel);};
 const fileHelpers={relativePath(value){if(typeof value!=='string'||value.startsWith('/')||value.includes('..')||value.includes('\\')||value.includes(':'))throw Error('unsafe relative path');return value;},async safeFile(root,relative){const name=path.join(root,...relative.split('/'));get(name);return name;},async safeDirectory(){},async hashFile(name){const bytes=get(name).bytes;return imageOverrides.get(bytes.toString('hex'))??hash(bytes);},checkExistingAncestors(){},contained:contains};
 const mod={exports:{}};
 const load=name=>{
  if(name==='node:fs/promises')return fileApi;
  if(name==='node:path')return path;
  if(name==='node:crypto')return crypto;
  if(name==='semver')return require('semver');
  if(name==='../installer/managed-target')return{checkManagedRoots:async()=>{},isManagedTarget:()=>true};
  if(name==='../installer/metadata')return{MetadataStore:{create:async()=>store}};
  if(name==='../files')return fileHelpers;
  if(name==='./creations')return{planCreationIsolation:async()=>({writes:[],quarantine:[]})};
  if(name==='./policy')return{assertRuntimeCohort(value){assert.equal(value.trusted,true);},runtimePath:value=>value,managedRuntimePath: fileHelpers.relativePath};
  throw Error('Unexpected dependency '+name);
 };
 vm.runInNewContext('(function(require,module,exports,Buffer){'+code+'})',{console})(load,mod,mod.exports,Buffer);
 const grant={id:'installation',installation:game,metadata,payloads:path.resolve('X:/existing-payloads'),configDirectory:config,targetClass:'managed-installation'};
 const txOptions={mainPlayPreimage:{path:client,sourceRoot,relativeSource:'client.js'},mainPlayPack:{version:'1.0.11',manifestHash:'a'.repeat(64)},checkpoint:async stage=>{await checkpoint?.(stage);},...options};
 const make=async signed=>signed?mod.exports.RuntimeTransaction.open(grant,policy,async()=>false,txOptions):mod.exports.RuntimeTransaction.forRecovery(grant,async()=>false,txOptions);
 const reader=async relative=>relative===client?updated:relative===content?owned:undefined;
 return{tx:await make(true),make,files,records,writes,reader,policy,txOptions,client,content,original,updated,owned,game,config,sourceRoot,put,get,imageOverrides,setCheckpoint(fn){checkpoint=fn;}};
}

test('applies only signed managed deltas and restores from an existing artifact without a backup copy',async()=>{
 const f=await fixture();
 const legacy={schemaVersion:1,installationId:'installation',policyHash:'1'.repeat(64),state:'active',files:[{path:f.client,before:null,after:hash(f.original),kind:'modpack'}]};
 f.records.set('runtime-preparation/journal.json',legacy);
 const plan=await f.tx.inspectMainPlay(f.reader);
 assert.equal(plan.changedFiles,2);assert.equal(plan.backupBytes,0);assert.equal(f.writes.length,0);
 await f.tx.applyMainPlay(f.reader);
 assert.deepEqual(f.get(path.join(f.game,f.client)).bytes,f.updated);
 assert.deepEqual(f.get(path.join(f.game,f.content)).bytes,f.owned);
 assert.deepEqual(f.records.get('runtime-preparation/journal.json'),legacy);
 assert.ok(f.writes.every(key=>['runtime-preparation/main-play-7777.json','runtime-preparation/main-play-high-water.json'].includes(key)));
 const restored=await f.make(false);
 await restored.restoreMainPlay();
 assert.deepEqual(f.get(path.join(f.game,f.client)).bytes,f.original);
 assert.equal(f.files.has(path.join(f.game,f.content)),false);
 assert.equal(f.records.get('runtime-preparation/main-play-7777.json').state,'restored');
 assert.equal([...f.files.keys()].some(key=>key.includes('runtime-backups')),false);
});

test('preflights every payload and original before publishing a journal or writing game files',async()=>{
 const f=await fixture();
 await assert.rejects(f.tx.applyMainPlay(async relative=>relative===f.content?Buffer.from('wrong hash'):f.reader(relative)),/payload unavailable or mismatched/);
 assert.equal(f.writes.length,0);
 assert.deepEqual(f.get(path.join(f.game,f.client)).bytes,f.original);
 f.put(path.join(f.sourceRoot,'client.js'),Buffer.from('changed original'));
 await assert.rejects(f.tx.applyMainPlay(f.reader),/original integrity failure/);
 assert.equal(f.writes.length,0);
});

test('rejects official/config changes and foreign managed drift before writes',async()=>{
 const f=await fixture();
 f.put(path.join(f.game,'SkyrimSE.exe'),Buffer.from('changed official'));
 await assert.rejects(f.tx.applyMainPlay(f.reader),/unchanged official runtime/);
 assert.equal(f.writes.length,0);
 const g=await fixture();g.put(path.join(g.config,'plugins.txt'),Buffer.from('different profile'));
 await assert.rejects(g.tx.applyMainPlay(g.reader),/current plugin configuration/);
 assert.equal(g.writes.length,0);
 const h=await fixture();h.policy.managedFiles.push({path:'Data/foreign.txt',...hash(Buffer.from('expected foreign'))});
 h.put(path.join(h.game,'Data/foreign.txt'),Buffer.from('user original'));
 await assert.rejects(h.tx.applyMainPlay(h.reader),/overwrite an original without a retained source/);
 assert.equal(h.writes.length,0);
});

test('recovers an interrupted apply using the authenticated candidate journal and exact payloads',async()=>{
 const f=await fixture();let stopped=false;
 f.setCheckpoint(stage=>{if(stage==='main-play-file-applied'&&!stopped){stopped=true;throw Error('simulated process interruption');}});
 await assert.rejects(f.tx.applyMainPlay(f.reader),/simulated process interruption/);
 assert.equal(f.records.get('runtime-preparation/main-play-7777.json').state,'applying');
 f.setCheckpoint(undefined);
 const resumed=await f.make(true);await resumed.recoverMainPlay(f.reader);
 assert.equal(f.records.get('runtime-preparation/main-play-7777.json').state,'active');
 assert.deepEqual(f.get(path.join(f.game,f.content)).bytes,f.owned);
 await resumed.restoreMainPlay();
 assert.deepEqual(f.get(path.join(f.game,f.client)).bytes,f.original);
});

test('offline restore refuses corrupt retained originals or changed game targets before restoring any file',async()=>{
 const f=await fixture();await f.tx.applyMainPlay(f.reader);
 f.put(path.join(f.sourceRoot,'client.js'),Buffer.from('corrupt retained source'));
 const recovery=await f.make(false);
 await assert.rejects(recovery.restoreMainPlay(),/original integrity failure/);
 assert.deepEqual(f.get(path.join(f.game,f.content)).bytes,f.owned);
 assert.equal(f.records.get('runtime-preparation/main-play-7777.json').state,'active');
 const g=await fixture();await g.tx.applyMainPlay(g.reader);g.put(path.join(g.game,g.content),Buffer.from('user change'));
 await assert.rejects((await g.make(false)).restoreMainPlay(),/recovery conflict/);
 assert.deepEqual(g.get(path.join(g.game,g.client)).bytes,g.updated);
});

test('retains authenticated runtime and pack high-water marks after restore and rejects replay',async()=>{
 const f=await fixture();await f.tx.applyMainPlay(f.reader);await (await f.make(false)).restoreMainPlay();
 const ledger='runtime-preparation/main-play-high-water.json';
 const accepted=structuredClone(f.records.get(ledger)),initialWrites=f.writes.length;
 assert.ok(accepted);
 f.policy.createdAt='2026-11-26T23:00:00.000Z';
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/runtime replay/);
 await assert.rejects((await f.make(true)).applyMainPlay(f.reader),/runtime replay/);
 f.policy.createdAt='2026-11-27T00:00:00.000Z';f.policy.changed='same timestamp mutation';
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/runtime replay/);delete f.policy.changed;
 f.txOptions.mainPlayPack={version:'1.0.10',manifestHash:'b'.repeat(64)};
 await assert.rejects((await f.make(true)).applyMainPlay(f.reader),/pack replay/);
 f.txOptions.mainPlayPack={version:'1.0.11',manifestHash:'b'.repeat(64)};
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/pack replay/);
 f.txOptions.mainPlayPack={version:'1.0.11+different-build',manifestHash:'b'.repeat(64)};
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/pack replay/);
 assert.deepEqual(f.records.get(ledger),accepted);assert.equal(f.writes.length,initialWrites);
 f.policy.createdAt='2026-11-27T01:00:00.000Z';f.txOptions.mainPlayPack={version:'1.0.12',manifestHash:'b'.repeat(64)};
 const fresh=await f.make(true);await fresh.inspectMainPlay(f.reader);assert.equal(f.writes.length,initialWrites);
 await fresh.applyMainPlay(f.reader);
 assert.equal(f.records.get(ledger).pack.version,'1.0.12');
 assert.equal(f.records.get(ledger).runtime.createdAt,Date.parse(f.policy.createdAt));
});

test('requires authenticated pack identity for inspection and applies acceptance only after full preflight',async()=>{
 const f=await fixture({mainPlayPack:undefined});
 await assert.rejects(f.tx.inspectMainPlay(f.reader),/Main Play authenticated pack identity/);
 await assert.rejects(f.tx.applyMainPlay(f.reader),/Main Play authenticated pack identity/);
 assert.equal(f.writes.length,0);
 const g=await fixture();
 await assert.rejects(g.tx.applyMainPlay(async()=>Buffer.from('wrong payload')),/payload unavailable or mismatched/);
 assert.equal(g.records.has('runtime-preparation/main-play-high-water.json'),false);
});

test('parks only the authenticated unchanged modpack journal and preserves it through offline restore',async()=>{
 const f=await fixture();
 const legacy={schemaVersion:1,installationId:'installation',policyHash:'1'.repeat(64),state:'modpack',files:[
  {path:f.client,before:null,after:hash(f.original),kind:'modpack'},
  {path:f.content,before:null,intermediate:null,after:hash(f.owned),kind:'modpack'},
 ]};
 const key='runtime-preparation/journal.json';
 f.records.set(key,legacy);
 await assert.rejects(f.tx.inspectMainPlay(f.reader),/Recover the existing runtime transaction/);
 f.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(legacy))).sha256;
 const selected=await f.make(true);
 await selected.inspectMainPlay(f.reader);assert.equal(f.writes.length,0);
 await selected.applyMainPlay(f.reader);
 assert.deepEqual(f.records.get(key),legacy);
 assert.equal(f.records.get('runtime-preparation/main-play-7777.json').legacyDigest,f.txOptions.mainPlayLegacyDigest);
 delete f.txOptions.mainPlayLegacyDigest;
 await (await f.make(false)).restoreMainPlay();
 assert.deepEqual(f.records.get(key),legacy);
 assert.deepEqual(f.get(path.join(f.game,f.client)).bytes,f.original);
 assert.equal(f.files.has(path.join(f.game,f.content)),false);
 await (await f.make(true)).applyMainPlay(f.reader);
 assert.equal(f.records.get('runtime-preparation/main-play-7777.json').legacyDigest,hash(Buffer.from(JSON.stringify(legacy))).sha256);
});

test('rejects parked journal identity drift, unsupported live bytes, or an applying legacy transaction',async()=>{
 const f=await fixture();
 const legacy={schemaVersion:1,installationId:'installation',policyHash:'1'.repeat(64),state:'modpack',files:[{path:f.client,before:null,after:hash(f.original),kind:'modpack'}]};
 const key='runtime-preparation/journal.json';
 f.records.set(key,legacy);
 f.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(legacy))).sha256;
 f.put(path.join(f.game,f.client),Buffer.from('unrecognized live bytes'));
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/Existing runtime profile changed/);
 assert.equal(f.writes.length,0);
 f.put(path.join(f.game,f.client),f.original);
 await (await f.make(true)).applyMainPlay(f.reader);
 const currentWrites=f.writes.length;
 f.records.set(key,{...legacy,policyHash:'2'.repeat(64)});
 await assert.rejects((await f.make(false)).restoreMainPlay(),/legacy journal digest changed/);
 assert.equal(f.writes.length,currentWrites);
 f.records.set(key,{...legacy,state:'applying'});
 f.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(f.records.get(key)))).sha256;
 f.records.delete('runtime-preparation/main-play-7777.json');
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/Recover the existing runtime transaction/);
});

test('preserves the signed current loadorder when parking its exact unfinished legacy journal',async()=>{
 const f=await fixture();
 const signedLoadorder=hash(f.get(path.join(f.config,'loadorder.txt')).bytes);
 const legacy={schemaVersion:1,installationId:'installation',policyHash:'1'.repeat(64),state:'modpack',files:[
  {path:'@config/loadorder.txt',before:hash(Buffer.from('before')),intermediate:hash(Buffer.from('before')),after:hash(Buffer.from('unfinished after')),kind:'modpack'},
 ]};
 const key='runtime-preparation/journal.json';
 f.records.set(key,legacy);f.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(legacy))).sha256;
 const selected=await f.make(true);
 await selected.inspectMainPlay(f.reader);assert.equal(f.writes.length,0);
 await selected.applyMainPlay(f.reader);
 assert.deepEqual(f.records.get('runtime-preparation/main-play-7777.json').legacyLoadorder,signedLoadorder);
 assert.deepEqual(f.records.get(key),legacy);
 delete f.txOptions.mainPlayLegacyDigest;
 const offline=await f.make(false);
 f.put(path.join(f.config,'loadorder.txt'),Buffer.from('unfinished after'));
 await assert.rejects(offline.restoreMainPlay(),/parked loadorder changed/);
 f.put(path.join(f.config,'loadorder.txt'),Buffer.from(f.policy.configuration.loadorderBase64,'base64'));
 await offline.restoreMainPlay();
 assert.deepEqual(hash(f.get(path.join(f.config,'loadorder.txt')).bytes),signedLoadorder);
 assert.deepEqual(f.records.get(key),legacy);
 const g=await fixture();g.records.set(key,legacy);g.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(legacy))).sha256;
 g.put(path.join(g.config,'loadorder.txt'),Buffer.from('foreign external loadorder'));
 await assert.rejects((await g.make(true)).applyMainPlay(g.reader),/Existing runtime profile changed/);
 assert.equal(g.writes.length,0);
});

test('preserves only the verified PO3 settings rewrite through main Play and offline Restore',async()=>{
 const f=await fixture();
 const relative='Data/SKSE/Plugins/po3_Tweaks.ini',target=path.join(f.game,relative);
 const original={size:1573,sha256:'9f52a3d28068286b6360db87eb0e154a47bbb936f927e2176b83a081138e48e2'};
 const rewritten={size:1682,sha256:'f6719a83c767e0bb8e1a81c3d989a2103dd32be97788a639afc7336d22079527'};
 const runtimeOutput=Buffer.alloc(rewritten.size,1),foreignOutput=Buffer.alloc(rewritten.size,2);
 f.imageOverrides.set(runtimeOutput.toString('hex'),rewritten);
 f.policy.managedFiles.push({path:relative,...original});
 const key='runtime-preparation/journal.json';
 const legacy={schemaVersion:1,installationId:'installation',policyHash:'1'.repeat(64),state:'modpack',files:[
  {path:relative,before:null,intermediate:null,after:original,kind:'modpack'},
 ]};
 f.records.set(key,legacy);
 f.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(legacy))).sha256;
 f.put(target,foreignOutput);
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/Existing runtime profile changed/);
 f.put(target,runtimeOutput);
 const source=f.policy.managedFiles.at(-1);
 source.sha256='2'.repeat(64);
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/overwrite an original without a retained source/);
 source.sha256=original.sha256;
 const approved=await f.make(true);
 assert.equal((await approved.inspectMainPlay(f.reader)).changedFiles,2);
 await approved.applyMainPlay(f.reader);
 assert.equal((await approved.inspectMainPlay(f.reader)).changedFiles,0);
 assert.deepEqual(f.get(target).bytes,runtimeOutput);
 delete f.txOptions.mainPlayLegacyDigest;
 await (await f.make(false)).restoreMainPlay();
 assert.deepEqual(f.get(target).bytes,runtimeOutput);
 assert.deepEqual(f.records.get(key),legacy);
 f.records.delete(key);
 f.records.delete('runtime-preparation/main-play-7777.json');
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/overwrite an original without a retained source/);
});

test('accepts only the exact CrashLogger defaults when main Play supplies approval',async()=>{
 const file='Data/SKSE/Plugins/CrashLogger.ini';
 const game=path.resolve('X:/main-game'),config=path.resolve('X:/main-config');
 const expected='b95ba9715f31a3abd06058ffad129fce8ec90f43cf8e6a7a793a00210a16397d';
 const canonical=Buffer.alloc(4077,0x41);
 let bytes=canonical,relative=file,nlink=1;
 const entry=(name,directory)=>({name,isSymbolicLink:()=>false,isDirectory:()=>directory});
 const fileApi={
  async readdir(folder){
   const prefix=path.relative(game,folder).split(path.sep).filter(Boolean);
   const next=relative.split('/')[prefix.length];
   return [entry(next,prefix.length<3)];
  },
  async lstat(target){const isDir=path.relative(game,target).split(path.sep).filter(Boolean).length<4;return{isSymbolicLink:()=>false,isDirectory:()=>isDir,isFile:()=>!isDir,size:bytes.length,nlink,dev:1,ino:2,mtimeMs:3,ctimeMs:4};},
  async stat(){return{size:bytes.length,nlink,dev:1,ino:2,mtimeMs:3,ctimeMs:4};},
  async open(){return{async stat(){return{isFile:()=>true,size:bytes.length,nlink,dev:1,ino:2,mtimeMs:3,ctimeMs:4};},async read(out,offset,length,position){const count=Math.max(0,Math.min(length,bytes.length-position));bytes.copy(out,offset,position,position+count);return{bytesRead:count};},async close(){}};},
 };
 const helpers={relativePath:value=>value,contained:(root,target)=>{const p=path.relative(path.resolve(root),path.resolve(target));return p===''||(!p.startsWith('..'+path.sep)&&p!=='..'&&!path.isAbsolute(p));},async noLinks(){},async hashFile(){return{sha256:expected};},
  async safeFile(root,value){if(value!==relative)throw missing();return path.join(root,value);},
 };
 const code=transformSync(fs.readFileSync(path.join(__dirname,'../src/main/runtime/creations.ts'),'utf8'),{loader:'ts',format:'cjs',target:'node22'}).code;
 const mod={exports:{}};
 const crypto={createHash(){const parts=[];return{update(part){parts.push(Buffer.from(part));return this;},digest(){return Buffer.concat(parts).equals(canonical)?expected:'3'.repeat(64);}};}};
 const modules={'node:fs/promises':fileApi,'node:crypto':crypto,'node:path':path,'../files':helpers,'./creation-kit-files.json':{},
  '../modpack/plugins':{readOrderInputs:async()=>({managed:false,cccText:null,pluginsText:null,loadorderText:null})},
 };
 vm.runInNewContext('(function(require,module,exports,Buffer){'+code+'})')(name=>modules[name],mod,mod.exports,Buffer);
 const inspect=allow=>mod.exports.planCreationIsolation({installation:game,configDirectory:config},[],[],[config],allow);
 await assert.rejects(inspect(false),/Unreviewed installation assets/);
 assert.equal((await inspect(true)).quarantine.length,0);
 for(const additions of [1,2,4]){
  bytes=Buffer.concat([canonical.subarray(0,370),Buffer.from('\r\n'.repeat(additions*2)),canonical.subarray(370)]);
  assert.equal((await inspect(true)).quarantine.length,0);
 }
 bytes=Buffer.concat([canonical.subarray(0,370),Buffer.from('\n\n'),canonical.subarray(370)]);
 await assert.rejects(inspect(true),/Unreviewed installation assets/);
 bytes=Buffer.concat([canonical.subarray(0,370),Buffer.from('\rX'),canonical.subarray(370)]);
 await assert.rejects(inspect(true),/Unreviewed installation assets/);
 bytes=Buffer.from(canonical);bytes[100]^=1;
 await assert.rejects(inspect(true),/Unreviewed installation assets/);
 bytes=canonical;
 relative='Data/SKSE/Plugins/Other.ini';
 await assert.rejects(inspect(true),/Unreviewed installation assets/);
 relative=file;nlink=2;
 await assert.rejects(inspect(true),/Hard-linked installation asset/);
});

test('preserves the exact Skyrim inactive-plugin rewrite through main Play and offline Restore',async()=>{
 const relative='@config/plugins.txt';
 const original=Buffer.from('IyBUaGlzIGZpbGUgaXMgdXNlZCBieSBTa3lyaW0gdG8ga2VlcCB0cmFjayBvZiB5b3VyIGRvd25sb2FkZWQgY29udGVudC4NCiMgUGxlYXNlIGRvIG5vdCBtb2RpZnkgdGhpcyBmaWxlLg0KKnVub2ZmaWNpYWwgc2t5cmltIHNwZWNpYWwgZWRpdGlvbiBwYXRjaC5lc3ANCipMdXggLSBNYXN0ZXIgcGx1Z2luLmVzbQ0KKkx1eCAtIFJlc291cmNlcy5lc3ANCipOYXR1cmFsIFdhdGVyZmFsbHMuZXNwDQoqTmF0dXJhbCBXYXRlcmZhbGxzIC0gRGF3bmd1YXJkLmVzcA0KKk5hdHVyYWwgV2F0ZXJmYWxscyAtIERyYWdvbmJvcm4uZXNwDQoqTmF0dXJhbCBXYXRlcmZhbGxzIC0gQmxhY2tyZWFjaC5lc3ANCipGcm9zdHZlaWxDb3VyaWVyTmF2aWdhdGlvbi5lc3ANCipTTUlNLVNFLU1lcmdlZC1BbGwuZXNwDQoqVGVycmFpbkhlbHBlci5lc3ANCipCbGVuZGVkUm9hZHMuZXNwDQoqUGFyYWxsYXggVFhTVCBGaXhlcy5lc3ANCipUb21hdG8gTGFuZHNjYXBlLmVzcA0KKlRvbWF0byBMYW5kc2NhcGUgLSBUUEJGIFBhdGNoLmVzcA0KKlBhcmFsbGF4IFRYU1QgRml4ZXMgLSBCbGVuZGVkUm9hZHMuZXNwDQoqRnJlYWsncyBGbG9yYWwgTWVhZG93cy5lc3ANCipVbHZlbndhbGQuZXNwDQoqQXp1cml0ZSBXZWF0aGVycyBJSUkuZXNwDQoqUGFydGljbGUgUGF0Y2guZXNwDQoqRW1iZXJzIFhELmVzcA0KKkx1eC5lc3ANCipMdXggLSBVU1NFUCBwYXRjaC5lc3ANCipMdXggLSBFbWJlcnMgWEQgcGF0Y2guZXNwDQoqUmFjZU1lbnUuZXNwDQoqU2t5VUlfU0UuZXNwDQo=','base64');
 const approved={size:764,sha256:'8202590a9b49a1ed6deda6b20ed285407a1ee796f5472dfd4ef0383ec6e15c30'};
 const generated={size:870,sha256:'7de1006b050aa318b6fb0849700d6932e05c78cf289b2168197749e12ff12e3d'};
 assert.deepEqual(hash(original),approved);
 const rewrite=Buffer.alloc(generated.size,0x2a),foreign=Buffer.alloc(generated.size,0x2b);
 const legacyKey='runtime-preparation/journal.json';
 async function withParkedPlugins(f,after=approved,current=rewrite){
  f.put(path.join(f.config,'plugins.txt'),original);
  f.policy.configuration.pluginsBase64=original.toString('base64');
  const before=hash(Buffer.from('previous launcher plugins'));
  const legacy={schemaVersion:1,installationId:'installation',policyHash:'1'.repeat(64),state:'modpack',files:[
   {path:relative,before,intermediate:before,after,kind:'modpack'},
  ]};
  f.records.set(legacyKey,legacy);
  f.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(legacy))).sha256;
  f.put(path.join(f.config,'plugins.txt'),current);
  if(current===rewrite)f.imageOverrides.set(rewrite.toString('hex'),generated);
  return legacy;
 }

 const f=await fixture(),legacy=await withParkedPlugins(f,approved,foreign);
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/Existing runtime profile changed/);
 f.put(path.join(f.config,'plugins.txt'),rewrite);
 f.imageOverrides.set(rewrite.toString('hex'),generated);
 const selected=await f.make(true);
 assert.equal((await selected.inspectMainPlay(f.reader)).changedFiles,2);
 await selected.applyMainPlay(f.reader);
 assert.equal((await selected.inspectMainPlay(f.reader)).changedFiles,0);
 assert.deepEqual(f.get(path.join(f.config,'plugins.txt')).bytes,rewrite);
 assert.deepEqual(f.get(path.join(f.config,'loadorder.txt')).bytes,Buffer.from(f.policy.configuration.loadorderBase64,'base64'));
 delete f.txOptions.mainPlayLegacyDigest;
 await (await f.make(false)).restoreMainPlay();
 assert.deepEqual(f.get(path.join(f.config,'plugins.txt')).bytes,rewrite);
 assert.deepEqual(f.records.get(legacyKey),legacy);

 const wrongProfile=await fixture();
 const wrongLegacy=await withParkedPlugins(wrongProfile,{size:764,sha256:'1'.repeat(64)});
 await assert.rejects((await wrongProfile.make(true)).inspectMainPlay(wrongProfile.reader),/Existing runtime profile changed/);
 assert.deepEqual(wrongProfile.records.get(legacyKey),wrongLegacy);
 assert.equal(wrongProfile.writes.length,0);

 const wrongRewrite=await fixture();
 await withParkedPlugins(wrongRewrite,approved,foreign);
 await assert.rejects((await wrongRewrite.make(true)).inspectMainPlay(wrongRewrite.reader),/Existing runtime profile changed/);
 assert.equal(wrongRewrite.writes.length,0);

 const wrongSignedConfig=await fixture();
 await withParkedPlugins(wrongSignedConfig,approved,rewrite);
 wrongSignedConfig.policy.configuration.pluginsBase64=Buffer.from('wrong signed config').toString('base64');
 await assert.rejects((await wrongSignedConfig.make(true)).inspectMainPlay(wrongSignedConfig.reader),/Main Play requires the current plugin configuration/);
 assert.equal(wrongSignedConfig.writes.length,0);
});

test('installs missing SkyMP runtime fonts and Papyrus scripts with zero backup bytes and restores cleanly',async()=>{
 const f=await fixture();
 const extras=[
  ['Data/Platform/Fonts/DIN-Pro-bold.spritefont',Buffer.from('din-pro-bold')],
  ['Data/Platform/Fonts/Tavern.spritefont',Buffer.from('tavern-font')],
  ['Data/Scripts/TESModPlatform.pex',Buffer.from('tes-mod-platform-pex')],
  ['Data/Scripts/MpClientPlugin.pex',Buffer.from('mp-client-plugin-pex')],
 ];
 for(const [rel,bytes] of extras)f.policy.managedFiles.push({path:rel,...hash(bytes)});
 const payloadMap=new Map(extras);
 const reader=async relative=>payloadMap.get(relative)??f.reader(relative);
 const tx=await f.make(true);
 const plan=await tx.inspectMainPlay(reader);
 assert.equal(plan.changedFiles,2+extras.length);
 assert.equal(plan.backupBytes,0);
 await tx.applyMainPlay(reader);
 for(const [rel,bytes] of extras)assert.deepEqual(f.get(path.join(f.game,rel)).bytes,bytes);
 assert.equal((await tx.inspectMainPlay(reader)).changedFiles,0);
 await (await f.make(false)).restoreMainPlay();
 for(const [rel] of extras)assert.equal(f.files.has(path.join(f.game,rel)),false);
 assert.deepEqual(f.get(path.join(f.game,f.client)).bytes,f.original);
});

test('preserves only valid EngineFixes_SNCT sound volume saves through main Play and offline Restore',async()=>{
 const rel='Data/SKSE/Plugins/EngineFixes_SNCT.ini';
 const empty=Buffer.alloc(0);
 const validSnct=Buffer.from('[Skyrim.esm]\r\n000172A1 = 1.000000\r\n000F5FFC = 0.800000\r\n');
 const invalidSnct=Buffer.from('[General]\r\nArbitraryKey = 1\r\n');
 const f=await fixture();
 f.policy.managedFiles.push({path:rel,...hash(empty)});
 const legacyKey='runtime-preparation/journal.json';
 const legacy={schemaVersion:1,installationId:'installation',policyHash:'1'.repeat(64),state:'modpack',files:[
  {path:rel,before:null,intermediate:null,after:hash(empty),kind:'modpack'},
 ]};
 f.records.set(legacyKey,legacy);
 f.txOptions.mainPlayLegacyDigest=hash(Buffer.from(JSON.stringify(legacy))).sha256;
 f.put(path.join(f.game,rel),invalidSnct);
 await assert.rejects((await f.make(true)).inspectMainPlay(f.reader),/Existing runtime profile changed/);

 f.put(path.join(f.game,rel),validSnct);
 const selected=await f.make(true);
 assert.equal((await selected.inspectMainPlay(f.reader)).changedFiles,2);
 await selected.applyMainPlay(f.reader);
 assert.equal((await selected.inspectMainPlay(f.reader)).changedFiles,0);
 assert.deepEqual(f.get(path.join(f.game,rel)).bytes,validSnct);
 delete f.txOptions.mainPlayLegacyDigest;
 await (await f.make(false)).restoreMainPlay();
 assert.deepEqual(f.get(path.join(f.game,rel)).bytes,validSnct);
});

test('Hybrid 3-Tier persistent cache reuses settled Tier-2 static assets, always hashes Tier-1, guards Racy-Git, and supports Full Verify',async()=>{
 const bsa='Data/Skyrim - Textures0.bsa',dds='Data/textures/rock.dds',dll='Data/SKSE/Plugins/sample.dll';
 const bsaBytes=Buffer.from('bsa-archive-bytes'),ddsBytes=Buffer.from('dds-texture-bytes'),dllBytes=Buffer.from('native-dll-bytes');
 const oldNs=BigInt(Date.now()-10000)*1_000_000n;
 const racyNs=BigInt(Date.now())*1_000_000n;
 const stampA='a'.repeat(64),stampB='b'.repeat(64);
 const hashedPaths=[];
 const files=new Map(),records=new Map();
 const game=path.resolve('X:/hybrid-game'),sourceRoot=path.resolve('X:/hybrid-build'),config=path.resolve('X:/hybrid-config'),metadata=path.resolve('X:/hybrid-meta');
 const client='Data/Platform/Plugins/skymp5-client.js',content='Data/Frostveil/readme.txt';
 const original=Buffer.from('orig-client'),updated=Buffer.from('new-client'),owned=Buffer.from('owned-readme');
 const put=(name,bytes,ns=oldNs)=>files.set(path.normalize(name),{bytes:Buffer.from(bytes),ino:BigInt(files.size+1),ns,links:1n});
 const get=name=>{const v=files.get(path.normalize(name));if(!v)throw missing();return v;};
 const stat=name=>{const v=get(name);return{isFile:()=>true,nlink:v.links,size:BigInt(v.bytes.length),ino:v.ino,dev:1n,mtimeNs:v.ns,ctimeNs:v.ns};};
 put(path.join(game,'SkyrimSE.exe'),Buffer.from('exe'));
 put(path.join(game,client),original);put(path.join(sourceRoot,'client.js'),original);
 put(path.join(game,bsa),bsaBytes,oldNs);
 put(path.join(game,dds),ddsBytes,racyNs); // unsettled -> must NOT persist (Racy-Git guard)
 put(path.join(game,dll),dllBytes,oldNs);  // Tier 1 -> must NEVER persist
 put(path.join(config,'plugins.txt'),Buffer.from('*active.esp\r\n'));
 put(path.join(config,'loadorder.txt'),Buffer.from('active.esp\r\n'));
 const policy={trusted:true,createdAt:'2026-12-06T00:00:00.000Z',
  files:[{path:'SkyrimSE.exe',...hash(get(path.join(game,'SkyrimSE.exe')).bytes)},{path:bsa,...hash(bsaBytes)}],
  managedFiles:[{path:client,...hash(updated)},{path:content,...hash(owned)},{path:dds,...hash(ddsBytes)},{path:dll,...hash(dllBytes)}],
  creations:[],configuration:{pluginsBase64:get(path.join(config,'plugins.txt')).bytes.toString('base64'),loadorderBase64:get(path.join(config,'loadorder.txt')).bytes.toString('base64')}};
 const store={async read(k){if(!records.has(k))throw missing();return structuredClone(records.get(k));},async write(k,v){records.set(k,structuredClone(v));},async lease(){return async()=>{};}};
 const fileApi={async lstat(n){return stat(n);},async stat(n){return stat(n);},async readFile(n){return Buffer.from(get(n).bytes);},async open(n,m){if(m!=='wx')throw Error('mode');return{async writeFile(b){put(n,b);},async sync(){},async close(){}};},async rename(a,b){put(b,get(a).bytes);files.delete(a);},async unlink(n){files.delete(n);},async statfs(){return{bavail:1000000,bsize:4096};}};
 const contains=(r,n)=>{const rel=path.relative(r,n);return rel!==''&&!rel.startsWith('..')&&!path.isAbsolute(rel);};
 const fh={relativePath:v=>v,async safeFile(r,rel){const n=path.join(r,...rel.split('/'));get(n);return n;},async safeDirectory(){},async hashFile(n){hashedPaths.push(path.normalize(n));return hash(get(n).bytes);},checkExistingAncestors(){},contained:contains};
 const loadTx=()=>{
  const mod={exports:{}};
  const req=n=>n==='node:fs/promises'?fileApi:n==='node:path'?path:n==='node:crypto'?crypto:n==='semver'?require('semver'):n==='../installer/managed-target'?{checkManagedRoots:async()=>{},isManagedTarget:()=>true}:n==='../installer/metadata'?{MetadataStore:{create:async()=>store}}:n==='../files'?fh:n==='./creations'?{planCreationIsolation:async()=>({writes:[],quarantine:[]})}:n==='./policy'?{assertRuntimeCohort(){},runtimePath:v=>v,managedRuntimePath:v=>v}:(()=>{throw Error(n);})();
  vm.runInNewContext('(function(require,module,exports,Buffer){'+code+'})',{console})(req,mod,mod.exports,Buffer);
  return mod.exports;
 };
 const grant={id:'hybrid-inst',installation:game,metadata,payloads:path.resolve('X:/hybrid-payloads'),configDirectory:config,targetClass:'managed-installation'};
 const reader=async rel=>rel===client?updated:rel===content?owned:undefined;
 const opts=(extra={})=>({mainPlayPreimage:{path:client,sourceRoot,relativeSource:'client.js'},mainPlayPack:{version:'1.0.15',manifestHash:'a'.repeat(64)},steamStamp:stampA,persistHashCache:true,...extra});

 // First cold run: hashes everything, persists ONLY settled Tier-2 (.bsa), NOT racy .dds or Tier-1 .dll
 const mod1=loadTx();
 const tx1=await mod1.RuntimeTransaction.open(grant,policy,async()=>false,opts());
 await tx1.inspectMainPlay(reader);
 await tx1.flushHashCache();
 const cache=records.get('runtime-preparation/hash-cache.json');
 assert.ok(cache&&cache.entries[bsa],'Settled .bsa must be persisted');
 assert.equal(cache.entries[dds],undefined,'Racy (<2s) .dds must not be persisted');
 assert.equal(cache.entries[dll],undefined,'Tier-1 .dll must never be persisted');
 assert.equal(cache.entries['SkyrimSE.exe'],undefined,'Tier-1 .exe must never be persisted');

 // Simulated Launcher restart (fresh module instance => empty in-memory observations):
 // Settled .bsa MUST be served from persistent cache (0 disk hash); Tier-1 .dll & racy .dds MUST hash live.
 hashedPaths.length=0;
 const mod2=loadTx();
 const tx2=await mod2.RuntimeTransaction.open(grant,policy,async()=>false,opts());
 await tx2.inspectMainPlay(reader);
 assert.equal(hashedPaths.includes(path.normalize(path.join(game,bsa))),false,'Settled .bsa should hit persistent cache after restart');
 assert.equal(hashedPaths.includes(path.normalize(path.join(game,dll))),true,'Tier-1 .dll must re-hash after restart');
 assert.equal(hashedPaths.includes(path.normalize(path.join(game,dds))),true,'Racy .dds must re-hash after restart');

 // Steam update (steamStamp changed) invalidates persistent cache -> .bsa MUST re-hash
 hashedPaths.length=0;
 const mod3=loadTx();
 const tx3=await mod3.RuntimeTransaction.open(grant,policy,async()=>false,opts({steamStamp:stampB}));
 await tx3.inspectMainPlay(reader);
 assert.equal(hashedPaths.includes(path.normalize(path.join(game,bsa))),true,'Changed steamStamp must invalidate persistent cache');

 // Full Verify (forceVerify: true) bypasses persistent cache even with matching stamp -> catches silent corruption
 files.get(path.normalize(path.join(game,bsa))).bytes=Buffer.from('corrupt-same-size'); // same length, same timestamp/ino!
 const mod4=loadTx();
 const tx4=await mod4.RuntimeTransaction.open(grant,policy,async()=>false,opts({forceVerify:true}));
 await assert.rejects(tx4.inspectMainPlay(reader),/unchanged official runtime/);
});
