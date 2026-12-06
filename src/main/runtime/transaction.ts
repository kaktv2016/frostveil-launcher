import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {eq,lt,valid} from 'semver';
import {checkManagedRoots,isManagedTarget} from '../installer/managed-target';
import {MetadataStore} from '../installer/metadata';
import {relativePath,safeDirectory,safeFile,hashFile,checkExistingAncestors,contained} from '../files';
import type {SandboxGrant} from '../installer/sandbox';
import {assertRuntimeCohort,runtimePath,managedRuntimePath,type RuntimeCohort} from './policy';
import {planCreationIsolation,type Isolation} from './creations';

interface Image {size:number;sha256:string;}
interface Change {path:string;before:Image|null;after:Image|null;kind?:'modpack';intermediate?:Image|null;}
interface Journal {schemaVersion:1;installationId:string;policyHash:string;steamStamp?:string;state:'prepared'|'applying'|'active'|'modpack'|'restoring'|'restored';files:Change[];}
interface MainPlayPreimage {path:string;sourceRoot:string;relativeSource:string;}
interface MainPlayChange extends Change {originalSource?:MainPlayPreimage;}
interface MainPlayJournal {schemaVersion:1;kind:'main-play-7777';installationId:string;policyHash:string;steamStamp?:string;legacyDigest?:string;legacyLoadorder?:Image;state:'prepared'|'applying'|'active'|'restoring'|'restored';files:MainPlayChange[];}
interface MainPlayPack {version:string;manifestHash:string;}
interface MainPlayHighWater {schemaVersion:1;installationId:string;runtime:{createdAt:number;policyHash:string};pack:MainPlayPack;}
interface PersistentHashCache {schemaVersion:1;installationId:string;policyHash:string;steamStamp:string;entries:Record<string,[string,string]>;}
export interface VerificationProgress {current:number;total:number;cached:number;hashed:number;fullVerify:boolean;}
type MainPlayPayloadReader=(relative:string)=>Promise<Buffer|undefined>;
interface Options {freeBytes?:(root:string)=>Promise<number>;checkpoint?:(stage:string)=>Promise<void>;iniDirectories?:readonly string[];steamStamp?:string;mainPlayPreimage?:MainPlayPreimage;mainPlayPack?:MainPlayPack;mainPlayLegacyDigest?:string;persistHashCache?:boolean;forceVerify?:boolean;onProgress?:(progress:VerificationProgress)=>void;}
const journal='runtime-preparation/journal.json',limit=8*1024**3;
const mainPlayJournal='runtime-preparation/main-play-7777.json';
const mainPlayHighWater='runtime-preparation/main-play-high-water.json';
const hashCacheKey='runtime-preparation/hash-cache.json';
// Tier 2 static art/archive assets (~96.6% of game bytes). Critical executables,
// DLLs, plugins, scripts, INIs, and configs (Tier 1) always verify live.
const staticAssetCacheable=/\.(?:bsa|dds|nif|pdb)$/i;
const racySettleNs=2_000_000_000n;
const maxFutureSkewNs=60_000_000_000n;
const maxPersistedEntries=15000;
const maxPersistedBytes=3_500_000;
async function mapBounded<T>(items:readonly T[],concurrency:number,worker:(item:T,index:number)=>Promise<void>){
 const workers=Math.max(1,Math.min(concurrency,items.length));let next=0;
 await Promise.all(Array.from({length:workers},async()=>{while(next<items.length){const i=next++;await worker(items[i]!,i);}}));
}
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const same=(a:Image|null,b:Image|null)=>a===null?b===null:b!==null&&a.size===b.size&&a.sha256===b.sha256;
const hash=/^[a-f0-9]{64}$/;
// PO3 Tweaks 1.17.1 rewrites the approved INI during SKSE startup. These two
// exact images have the same settings. Other edits must fail the normal checks.
const po3TweaksSettings='Data/SKSE/Plugins/po3_Tweaks.ini';
const po3TweaksOriginal={size:1573,sha256:'9f52a3d28068286b6360db87eb0e154a47bbb936f927e2176b83a081138e48e2'};
const po3TweaksRewritten={size:1682,sha256:'f6719a83c767e0bb8e1a81c3d989a2103dd32be97788a639afc7336d22079527'};
// Skyrim recorded five installed but inactive plugins without changing the
// 25 active entries or their order. Preserve only this exact rewrite.
const mainPlayPluginsOriginal={size:764,sha256:'8202590a9b49a1ed6deda6b20ed285407a1ee796f5472dfd4ef0383ec6e15c30'};
const mainPlayPluginsRewritten={size:870,sha256:'7de1006b050aa318b6fb0849700d6932e05c78cf289b2168197749e12ff12e3d'};
// Both images list the exact same 35 plugins; the only difference is alphabetical
// vs Steam Skyrim.ccc order for the four free Creation Club entries.
const mainPlayLoadorderAlpha={size:823,sha256:'de089384bcc3e08571aed63b6ee55ebe812cee53e007780894864d82dfa6885a'};
const mainPlayLoadorderCcc={size:823,sha256:'48aa3d3148c5ce39aba51ac4e9e772d4aef178d1ac32f71ff737582d916d2f9b'};
// SSE Engine Fixes (SaveAddedSoundCategories) writes sound-category volume
// floats into this initially empty file after Skyrim reaches the Main Menu.
const engineFixesSnct='Data/SKSE/Plugins/EngineFixes_SNCT.ini';
const emptyFileImage={size:0,sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'};
function isPo3TweaksRewrite(relative:string,expected:Image|null,current:Image|null){
 return relative===po3TweaksSettings&&same(expected,po3TweaksOriginal)&&same(current,po3TweaksRewritten);
}
function isValidEngineFixesSnctText(text:string){
 if(!text||/[^\x09\x0a\x0d\x20-\x7e]/.test(text))return false;
 let inSection=false,entries=0;
 for(const raw of text.split(/\r?\n/)){
  const line=raw.trim();
  if(!line)continue;
  if(/^\[[-A-Za-z0-9_ .'()]+\.(?:esm|esp|esl)\]$/i.test(line)){inSection=true;continue;}
  if(inSection&&/^[0-9A-Fa-f]{8}\s*=\s*\d+(?:\.\d+)?$/.test(line)){entries++;continue;}
  return false;
 }
 return entries>0;
}
// Cache only cryptographic observations tied to filesystem identity + both
// nanosecond timestamps. Every access still checks roots/links/file metadata;
// replacements and same-size edits invalidate it.
const observations=new Map<string,{stamp:string;image:Image}>();
export function clearObservedInstallation(installationId?:string){
 if(!installationId){observations.clear();return;}
 const prefix=installationId+':';
 for(const key of [...observations.keys()])if(key.startsWith(prefix))observations.delete(key);
}
export async function hashWithObservations(installationId:string,relative:string,file:string):Promise<Image>{
 const before=await fs.lstat(file,{bigint:true});
 if(!before.isFile()||before.nlink!==1n)throw Error('Unsafe runtime target');
 const key=installationId+':'+relative,stamp=[before.dev,before.ino,before.size,before.mtimeNs,before.ctimeNs].join(':');
 const cached=observations.get(key);
 if(cached?.stamp===stamp)return cached.image;
 const h=await hashFile(file,limit);
 const after=await fs.lstat(file,{bigint:true});
 if(before.ino!==after.ino||before.dev!==after.dev||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs||after.nlink!==1n)throw Error('Runtime file changed during inspection');
 if(observations.size>=30000)observations.delete(observations.keys().next().value!);
 observations.set(key,{stamp,image:h});
 return h;
}

/** Separate capability from mod-content writes. No executable path comes from IPC. */
export class RuntimeTransaction {
 private managedPaths=new Set<string>();
 private checkedAncestors=new Set<string>();
 private runVerified=new Map<string,{stamp:string;image:Image}>();
 private diskCache=new Map<string,{stamp:string;sha256:string}>();
 private diskCacheLoaded=false;
 private diskCacheDirty=false;
 private cachedPolicyHash?:string;
 private stats={cached:0,hashed:0};
 private lastProgressMs=0;
 private constructor(private grant:SandboxGrant,private policy:Readonly<RuntimeCohort>|null,private store:MetadataStore,private running:()=>Promise<boolean>,private options:Options){}
 static async open(grant:SandboxGrant,policy:Readonly<RuntimeCohort>,running:()=>Promise<boolean>,options:Options={}){
  assertRuntimeCohort(policy,grant.targetClass==='managed-fixture');return this.openStore(grant,policy,running,options);
 }
 static async forRecovery(grant:SandboxGrant,running:()=>Promise<boolean>,options:Options={}){return this.openStore(grant,null,running,options);}
 private static async openStore(grant:SandboxGrant,policy:Readonly<RuntimeCohort>|null,running:()=>Promise<boolean>,options:Options){
  if(!isManagedTarget(grant))throw Error('Managed runtime installation identity required');await checkManagedRoots(grant);
  if(options.steamStamp!==undefined&&!hash.test(options.steamStamp))throw Error('Invalid verified Steam depot stamp');
  if(options.mainPlayLegacyDigest!==undefined&&!hash.test(options.mainPlayLegacyDigest))throw Error('Invalid main Play legacy journal digest');
  if(options.forceVerify)clearObservedInstallation(grant.id);
  const tx=new RuntimeTransaction(grant,policy,await MetadataStore.create(grant),running,options);for(const f of policy?.managedFiles??[])tx.managedPaths.add(f.path);return tx;
 }
 private policyDigest(){
  if(!this.policy)return undefined;
  return this.cachedPolicyHash??=digest(Buffer.from(JSON.stringify(this.policy)));
 }
 private emitProgress(current:number,total:number,force=false){
  if(!this.options.onProgress)return;
  const now=Date.now();
  if(!force&&current<total&&now-this.lastProgressMs<150)return;
  this.lastProgressMs=now;
  this.options.onProgress({current,total,cached:this.stats.cached,hashed:this.stats.hashed,fullVerify:this.options.forceVerify===true});
 }
 private async loadDiskCache(){
  if(this.diskCacheLoaded)return;
  this.diskCacheLoaded=true;
  if(!this.options.persistHashCache||this.options.forceVerify||!this.policy||!this.options.steamStamp)return;
  const expectedPolicy=this.policyDigest();
  try{
   const raw=await this.store.read(hashCacheKey) as PersistentHashCache;
   if(!raw||raw.schemaVersion!==1||raw.installationId!==this.grant.id||raw.policyHash!==expectedPolicy||raw.steamStamp!==this.options.steamStamp||!raw.entries||typeof raw.entries!=='object')return;
   const entries=Object.entries(raw.entries);
   if(entries.length>maxPersistedEntries)return;
   for(const [rel,pair] of entries){
    if(!staticAssetCacheable.test(rel)||!Array.isArray(pair)||pair.length!==2||typeof pair[0]!=='string'||typeof pair[1]!=='string'||!hash.test(pair[1]))continue;
    this.diskCache.set(rel,{stamp:pair[0],sha256:pair[1]});
   }
  }catch{/* Missing, rotated, or tampered persistent cache falls back cleanly to full SHA-256 verification. */}
 }
 async flushHashCache(){
  if(!this.options.persistHashCache||!this.diskCacheDirty||!this.policy||!this.options.steamStamp||this.diskCache.size===0||this.diskCache.size>maxPersistedEntries)return;
  const payload:PersistentHashCache={schemaVersion:1,installationId:this.grant.id,policyHash:this.policyDigest()!,steamStamp:this.options.steamStamp,entries:Object.fromEntries([...this.diskCache.entries()].map(([k,v])=>[k,[v.stamp,v.sha256]]))};
  if(Buffer.byteLength(JSON.stringify(payload))>maxPersistedBytes){this.diskCacheDirty=false;return;}
  try{await this.store.write(hashCacheKey,payload);this.diskCacheDirty=false;}catch{/* Best-effort cache write must never block or fail Play/Prepare. */}
 }
 private async guard(){await checkManagedRoots(this.grant);if(await this.running())throw Error('Skyrim/SKSE or Steam update active; runtime writes refused');}
 private target(raw:string,useAncestorCache=false){
  const config=raw==='@config/plugins.txt'||raw==='@config/loadorder.txt',rel=config?raw.slice(8):relativePath(raw);
  if(!config&&rel!=='Skyrim.ccc'&&rel!=='SkyrimReservedAddOnIndexes.txt'&&!this.managedPaths.has(rel)&&!/^Data\/cc[A-Za-z0-9_-]+(?: - [A-Za-z0-9 _-]+)?\.(?:esm|esp|esl|bsa)$/i.test(rel))runtimePath(rel);
  const file=path.join(config?this.grant.configDirectory!:this.grant.installation,...rel.split('/'));checkExistingAncestors(file,useAncestorCache?this.checkedAncestors:undefined);return file;
 }
 private async image(raw:string,forceRealHash=false):Promise<Image|null>{
  const file=this.target(raw,!forceRealHash);
  try{const before=await fs.lstat(file,{bigint:true});if(!before.isFile()||before.nlink!==1n)throw Error('Unsafe runtime target');
   const key=this.grant.id+':'+raw,stamp=[before.dev,before.ino,before.size,before.mtimeNs,before.ctimeNs].join(':');
   if(!forceRealHash){
    const fresh=this.runVerified.get(raw);
    if(fresh?.stamp===stamp){this.stats.cached++;return fresh.image;}
   }
   if(!forceRealHash&&!this.options.forceVerify){
    const cached=observations.get(key);
    if(cached?.stamp===stamp){this.stats.cached++;return cached.image;}
    if(staticAssetCacheable.test(raw)){
     const persisted=this.diskCache.get(raw);
     if(persisted?.stamp===stamp){
      const img={size:Number(before.size),sha256:persisted.sha256};
      if(observations.size>=30000)observations.delete(observations.keys().next().value!);
      observations.set(key,{stamp,image:img});
      this.runVerified.set(raw,{stamp,image:img});
      this.stats.cached++;
      return img;
     }
    }
   }
   const h=await hashFile(file,limit);const after=await fs.lstat(file,{bigint:true});
   if(before.ino!==after.ino||before.dev!==after.dev||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)throw Error('Runtime file changed during inspection');
   if(observations.size>=30000)observations.delete(observations.keys().next().value!);
   observations.set(key,{stamp,image:h});
   this.runVerified.set(raw,{stamp,image:h});
   this.stats.hashed++;
   if(this.options.persistHashCache&&!forceRealHash&&staticAssetCacheable.test(raw)&&this.diskCache.size<maxPersistedEntries){
    const nowNs=BigInt(Date.now())*1_000_000n;
    // Racy-Git guard: admit into persistent disk cache only after timestamps settle.
    if(nowNs-before.mtimeNs>=racySettleNs&&nowNs-before.ctimeNs>=racySettleNs&&before.mtimeNs<=nowNs+maxFutureSkewNs){
     const prev=this.diskCache.get(raw);
     if(!prev||prev.stamp!==stamp||prev.sha256!==h.sha256){this.diskCache.set(raw,{stamp,sha256:h.sha256});this.diskCacheDirty=true;}
    }
   }
   return h;
  }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
 }
 private async current():Promise<Journal|null>{
  let j:Journal;try{j=await this.store.read(journal) as Journal;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
  if(j.schemaVersion!==1||j.installationId!==this.grant.id||!hash.test(j.policyHash)||j.steamStamp!==undefined&&!hash.test(j.steamStamp)||!['prepared','applying','active','modpack','restoring','restored'].includes(j.state)||!Array.isArray(j.files)||j.files.length>26000)throw Error('Invalid runtime recovery journal');
  const names=new Set<string>();for(const f of j.files){if(f.kind==='modpack'&&!f.path.startsWith('@config/'))this.managedPaths.add(managedRuntimePath(f.path));this.target(f.path,true);if(names.has(f.path.toLowerCase()))throw Error('Duplicate runtime journal target');names.add(f.path.toLowerCase());for(const v of [f.before,f.after,...(f.intermediate===undefined?[]:[f.intermediate])])if(v!==null&&(!v||!hash.test(v.sha256)||!Number.isSafeInteger(v.size)||v.size<0||v.size>limit))throw Error('Invalid runtime journal image');}
  return j;
 }
 private blob(kind:'runtime-backups'|'runtime-staging',sha256:string){if(!hash.test(sha256))throw Error('Invalid blob identity');return path.join(this.grant.payloads,kind,sha256);}
 private async save(kind:'runtime-backups'|'runtime-staging',source:string,want:Image){
  const file=this.blob(kind,want.sha256);await safeDirectory(path.dirname(file));
  try{const existing=await safeFile(this.grant.payloads,kind+'/'+want.sha256);if(!same(await hashFile(existing,limit),want)||(await fs.stat(existing)).nlink!==1)throw Error('Corrupt runtime content-addressed blob');return;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const temp=file+'.'+randomUUID();await fs.copyFile(source,temp,fs.constants.COPYFILE_EXCL);
  try{if(!same(await hashFile(temp,limit),want))throw Error('Runtime payload hash mismatch');const handle=await fs.open(temp,'r+');try{await handle.sync();}finally{await handle.close();}await this.guard();await fs.rename(temp,file);}finally{await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
 }
 private async replace(change:Change,want:Image|null,expected:Image|null,kind:'runtime-backups'|'runtime-staging'){
  this.checkedAncestors.clear();
  await this.guard();if(!same(await this.image(change.path,true),expected))throw Error('Runtime preimage conflict: '+change.path);
  const file=this.target(change.path);if(want===null){if(expected!==null)await fs.unlink(file);return;}
  const blob=await safeFile(this.grant.payloads,kind+'/'+want.sha256);if((await fs.stat(blob)).nlink!==1||!same(await hashFile(blob,limit),want))throw Error('Recovery blob integrity failure');
  await safeDirectory(path.dirname(file));const temp=path.join(path.dirname(file),'.frostveil-runtime-'+randomUUID());
  await fs.copyFile(blob,temp,fs.constants.COPYFILE_EXCL);
  try{const handle=await fs.open(temp,'r+');try{await handle.sync();}finally{await handle.close();}
   await this.guard();if(!same(await this.image(change.path,true),expected))throw Error('Runtime preimage conflict: '+change.path);await fs.rename(temp,file);
  }finally{await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
 }
 private async planned(){
  if(!this.policy)throw Error('Signed runtime policy required for preparation');assertRuntimeCohort(this.policy,this.grant.targetClass==='managed-fixture');
  const verifiedCrashLogger=this.policy.managedFiles.some(file=>file.path==='Data/SKSE/Plugins/CrashLogger.dll'&&
   file.size===3209728&&file.sha256==='c5ef54156f4eff3d94769dd839ca465ad5c302293d397fd452fb805f1b328122');
  await this.loadDiskCache();
  const isolation=await planCreationIsolation(this.grant,this.policy.creations,[...this.policy.files.map(f=>f.path),...this.policy.managedFiles.map(f=>f.path)],this.options.iniDirectories,verifiedCrashLogger);
  const files:Change[]=[];
  const officialBefore=new Array<Image|null>(this.policy.files.length);
  await mapBounded(this.policy.files,4,async(f,index)=>{officialBefore[index]=await this.image(f.path);});
  for(const [index,f] of this.policy.files.entries()){const before=officialBefore[index]!,after={size:f.size,sha256:f.sha256};if(!same(before,after))files.push({path:f.path,before,after});}
  for(const f of isolation.writes){const before=await this.image(f.path),after={size:f.bytes.length,sha256:digest(f.bytes)};if(!same(before,after))files.push({path:f.path,before,after});}
  for(const p of isolation.quarantine){const before=await this.image(p);if(before)files.push({path:p,before,after:null});}
  return{files,isolation};
 }
 private mainPlayPolicy(){
  if(!this.policy)throw Error('Signed runtime policy required for main Play');
  assertRuntimeCohort(this.policy,this.grant.targetClass==='managed-fixture');
  return this.policy;
 }
 private async checkMainPlayHighWater(commit=false){
  const policy=this.mainPlayPolicy(),pack=this.options.mainPlayPack;
  if(!pack||!valid(pack.version)||!hash.test(pack.manifestHash))throw Error('Main Play authenticated pack identity required');
  const createdAt=Date.parse(policy.createdAt),policyHash=this.policyDigest()!;
  if(!Number.isSafeInteger(createdAt)||createdAt<0)throw Error('Invalid main Play runtime timestamp');
  const next:MainPlayHighWater={schemaVersion:1,installationId:this.grant.id,runtime:{createdAt,policyHash},pack:{...pack}};
  let previous:MainPlayHighWater;
  try{previous=await this.store.read(mainPlayHighWater) as MainPlayHighWater;}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;if(commit)await this.store.write(mainPlayHighWater,next);return;}
  if(previous.schemaVersion!==1||previous.installationId!==this.grant.id||!previous.runtime||!Number.isSafeInteger(previous.runtime.createdAt)||previous.runtime.createdAt<0||!hash.test(previous.runtime.policyHash)||!previous.pack||!valid(previous.pack.version)||!hash.test(previous.pack.manifestHash))throw Error('Invalid main Play high-water record');
  if(createdAt<previous.runtime.createdAt||createdAt===previous.runtime.createdAt&&policyHash!==previous.runtime.policyHash)throw Error('Main Play runtime replay or same-timestamp mutation rejected');
  if(lt(pack.version,previous.pack.version)||eq(pack.version,previous.pack.version)&&pack.manifestHash!==previous.pack.manifestHash)throw Error('Main Play pack replay or same-version mutation rejected');
  if(commit&&(createdAt!==previous.runtime.createdAt||pack.version!==previous.pack.version))await this.store.write(mainPlayHighWater,next);
 }
 async commitMainPlayHighWater(){
  const release=await this.store.lease();
  try{await this.checkMainPlayHighWater(true);}finally{await release();}
 }
 private async currentMainPlay():Promise<MainPlayJournal|null>{
  let value:MainPlayJournal;
  try{value=await this.store.read(mainPlayJournal) as MainPlayJournal;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  if(value.schemaVersion!==1||value.kind!=='main-play-7777'||value.installationId!==this.grant.id||!hash.test(value.policyHash)||
   value.legacyDigest!==undefined&&!hash.test(value.legacyDigest)||
   value.steamStamp!==undefined&&!hash.test(value.steamStamp)||!['prepared','applying','active','restoring','restored'].includes(value.state)||
   !Array.isArray(value.files)||value.files.length>64)throw Error('Invalid main Play recovery journal');
  if(value.legacyLoadorder&&(!value.legacyDigest||!hash.test(value.legacyLoadorder.sha256)||!Number.isSafeInteger(value.legacyLoadorder.size)||value.legacyLoadorder.size<0||value.legacyLoadorder.size>1024*1024))throw Error('Invalid main Play parked loadorder identity');
  const names=new Set<string>();let payloadBytes=0;
  for(const file of value.files){
   const relative=managedRuntimePath(file.path);
   if(names.has(relative.toLowerCase())||file.kind!=='modpack'||file.intermediate!==undefined)throw Error('Invalid main Play recovery target');
   names.add(relative.toLowerCase());this.managedPaths.add(relative);
   for(const image of [file.before,file.after])if(image!==null&&(!image||!hash.test(image.sha256)||!Number.isSafeInteger(image.size)||image.size<0||image.size>32*1024**2))throw Error('Invalid main Play recovery image');
   if(file.after===null||file.before!==null&&!file.originalSource||file.before===null&&file.originalSource)throw Error('Invalid main Play original source');
   payloadBytes+=file.after.size;if(payloadBytes>64*1024**2)throw Error('Main Play recovery payloads exceed bound');
   if(file.originalSource)this.validateMainPlaySource(file.originalSource,file.path);
  }
  return value;
 }
 private validateMainPlaySource(source:MainPlayPreimage,relative:string){
  const selected=this.options.mainPlayPreimage;
  if(!selected||source.path!==relative||selected.path!==relative||!path.isAbsolute(source.sourceRoot)||
   path.resolve(source.sourceRoot)!==path.resolve(selected.sourceRoot)||relativePath(source.relativeSource)!==relativePath(selected.relativeSource))throw Error('Main Play original source is not the selected retained artifact');
  const target=path.join(source.sourceRoot,...source.relativeSource.split('/'));
  if(!contained(source.sourceRoot,target)||contained(this.grant.installation,target))throw Error('Main Play original must be outside the game installation');
 }
 private async mainPlayOriginal(file:MainPlayChange):Promise<string>{
  if(!file.before||!file.originalSource)throw Error('Main Play original source missing');
  this.validateMainPlaySource(file.originalSource,file.path);
  const source=await safeFile(file.originalSource.sourceRoot,file.originalSource.relativeSource);
  const before=await fs.lstat(source,{bigint:true});
  if(!before.isFile()||before.nlink!==1n||!same(await hashFile(source,32*1024**2),file.before))throw Error('Retained main Play original integrity failure');
  const after=await fs.lstat(source,{bigint:true});
  if(before.dev!==after.dev||before.ino!==after.ino||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)throw Error('Retained main Play original changed during verification');
  return source;
 }
 private async checkMainPlayBaseline(candidate:MainPlayJournal|null,restore=false){
  const policy=restore?null:this.mainPlayPolicy();
  if(!restore)await this.checkMainPlayHighWater();
  if(!restore)await this.loadDiskCache();
  if(policy&&candidate&&candidate.state!=='restored'&&candidate.policyHash!==this.policyDigest()!)throw Error('Main Play recovery belongs to a different signed policy');
  if(candidate?.steamStamp!==undefined&&candidate.steamStamp!==this.options.steamStamp)throw Error('Steam installation changed since main Play preparation');
  const legacy=await this.current();
  const legacyDigest=candidate?.legacyDigest??this.options.mainPlayLegacyDigest;
  if(candidate?.legacyDigest&&this.options.mainPlayLegacyDigest!==undefined&&candidate.legacyDigest!==this.options.mainPlayLegacyDigest)throw Error('Selected main Play legacy journal digest changed');
  if(legacyDigest&&(!legacy||digest(Buffer.from(JSON.stringify(legacy)))!==legacyDigest))throw Error('Main Play legacy journal digest changed');
  const parked=legacy?.state==='modpack'&&legacyDigest!==undefined;
  if(legacy&&!['active','restored'].includes(legacy.state)&&!parked)throw Error('Recover the existing runtime transaction before main Play');
  let legacyLoadorder=candidate?.legacyLoadorder;
  let verifiedPo3TweaksRewrite=false,verifiedPluginsRewrite=false,verifiedEngineFixesSnct=false;
  if(legacyLoadorder&&(!parked||!legacy?.files.some(file=>file.path==='@config/loadorder.txt')))throw Error('Main Play parked loadorder has no matching legacy transaction');
  const legacyFiles=legacy?.files??[];
  const overlayByPath=new Map((candidate?.state!=='restored'?candidate?.files??[]:[]).map(item=>[item.path,item]));
  const totalSteps=legacyFiles.length+(policy?policy.files.length+policy.managedFiles.length:0);
  let completed=0;
  this.emitProgress(0,totalSteps,true);
  await mapBounded(legacyFiles,4,async file=>{
   const expected=legacy!.state==='restored'?file.before:file.after;
   const current=await this.image(file.path,restore),overlay=overlayByPath.get(file.path);
   if(file.path==='@config/loadorder.txt'&&legacyLoadorder&&!same(current,legacyLoadorder))throw Error('Main Play parked loadorder changed');
   const recognized=parked?[file.before,file.after,...(file.intermediate===undefined?[]:[file.intermediate])]:[expected];
   if(recognized.some(image=>same(current,image))){this.emitProgress(++completed,totalSteps);return;}
   if(overlay&&recognized.some(image=>same(overlay.before,image))&&same(current,overlay.after)){this.emitProgress(++completed,totalSteps);return;}
   if(parked&&file.kind==='modpack'&&isPo3TweaksRewrite(file.path,file.after,current)){
    verifiedPo3TweaksRewrite=true;
    this.emitProgress(++completed,totalSteps);
    return;
   }
   if(parked&&file.kind==='modpack'&&file.path===engineFixesSnct&&same(file.after,emptyFileImage)&&
    await this.isVerifiedEngineFixesSnct(current)){
    verifiedEngineFixesSnct=true;
    this.emitProgress(++completed,totalSteps);
    return;
   }
   if(parked&&file.kind==='modpack'&&file.path==='@config/plugins.txt'&&
    same(file.after,mainPlayPluginsOriginal)&&same(current,mainPlayPluginsRewritten)){
    verifiedPluginsRewrite=true;
    this.emitProgress(++completed,totalSteps);
    return;
   }
   if(parked&&file.path==='@config/loadorder.txt'){
    const bytes=policy?Buffer.from(policy.configuration.loadorderBase64,'base64'):null;
    const signed=bytes?{size:bytes.length,sha256:digest(bytes)}:legacyLoadorder;
    if(signed&&same(current,signed)){legacyLoadorder=signed;this.emitProgress(++completed,totalSteps);return;}
   }
   throw Error('Existing runtime profile changed before main Play: '+file.path);
  });
  // Authenticated before-images remain usable for offline restore after the signed policy expires.
  if(!policy)return{legacyLoadorder,verifiedPo3TweaksRewrite,verifiedEngineFixesSnct,completed,totalSteps};
  if((await this.planned()).files.length)throw Error('Main Play requires unchanged official runtime and Creation configuration');
  completed+=policy.files.length;
  this.emitProgress(completed,totalSteps);
  for(const [relative,base64] of [['@config/plugins.txt',policy.configuration.pluginsBase64],['@config/loadorder.txt',policy.configuration.loadorderBase64]] as const){
   const bytes=Buffer.from(base64,'base64');
   const expected={size:bytes.length,sha256:digest(bytes)},current=await this.image(relative);
   if(verifiedPluginsRewrite&&relative==='@config/plugins.txt'&&same(expected,mainPlayPluginsOriginal)&&same(current,mainPlayPluginsRewritten))continue;
   if(!same(current,expected))throw Error('Main Play requires the current plugin configuration: '+relative);
  }
  return{legacyLoadorder,verifiedPo3TweaksRewrite,verifiedEngineFixesSnct,completed,totalSteps};
 }
 private async matchesNormalRuntimeOutput(relative:string,expected:Image|null,current:Image|null){
  if(same(current,expected))return true;
  if(isPo3TweaksRewrite(relative,expected,current))return true;
  if(relative===engineFixesSnct&&same(expected,emptyFileImage)&&await this.isVerifiedEngineFixesSnct(current))return true;
  if(relative==='@config/plugins.txt'&&same(expected,mainPlayPluginsOriginal)&&same(current,mainPlayPluginsRewritten))return true;
  if(relative==='@config/loadorder.txt'&&(same(expected,mainPlayLoadorderAlpha)&&same(current,mainPlayLoadorderCcc)||same(expected,mainPlayLoadorderCcc)&&same(current,mainPlayLoadorderAlpha)))return true;
  return false;
 }
 private async isVerifiedEngineFixesSnct(current:Image|null){
  if(!current||current.size<=0||current.size>65536)return false;
  const target=this.target(engineFixesSnct);
  const before=await fs.lstat(target,{bigint:true});
  if(!before.isFile()||before.nlink!==1n||Number(before.size)!==current.size)return false;
  const bytes=await fs.readFile(target);
  const after=await fs.lstat(target,{bigint:true});
  if(before.dev!==after.dev||before.ino!==after.ino||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs||after.nlink!==1n)return false;
  if(bytes.length!==current.size||digest(bytes)!==current.sha256)return false;
  return isValidEngineFixesSnctText(bytes.toString('utf8'));
 }
 private async mainPlayPayload(relative:string,want:Image,reader:MainPlayPayloadReader){
  if(want.size>32*1024**2)throw Error('Main Play payload exceeds bound');
  const bytes=await reader(relative);
  if(!Buffer.isBuffer(bytes)||bytes.length!==want.size||digest(bytes)!==want.sha256)throw Error('Signed main Play payload unavailable or mismatched: '+relative);
  return bytes;
 }
 private async planMainPlay(reader:MainPlayPayloadReader){
  await this.guard();
  const policy=this.mainPlayPolicy(),previous=await this.currentMainPlay();
  if(previous&&!['active','restored'].includes(previous.state))throw Error('Recover interrupted main Play preparation first');
  const baseline=await this.checkMainPlayBaseline(previous);
  if(previous?.state==='active')for(const file of previous.files)if(!same(await this.image(file.path),file.after))throw Error('Active main Play profile changed: '+file.path);
  const files:MainPlayChange[]=[],payloads=new Map<string,Buffer>();let bytes=0;
  const managedBefore=new Array<Image|null>(policy.managedFiles.length);
  let completed=baseline.completed;
  await mapBounded(policy.managedFiles,4,async(file,index)=>{
   managedBefore[index]=await this.image(file.path);
   this.emitProgress(++completed,baseline.totalSteps);
  });
  this.emitProgress(baseline.totalSteps,baseline.totalSteps,true);
  for(const [index,file] of policy.managedFiles.entries()){
   const before=managedBefore[index]!,after={size:file.size,sha256:file.sha256};
   if(same(before,after)||baseline.verifiedPo3TweaksRewrite&&isPo3TweaksRewrite(file.path,after,before)||baseline.verifiedEngineFixesSnct&&file.path===engineFixesSnct&&same(after,emptyFileImage))continue;
   const change:MainPlayChange={path:file.path,before,after,kind:'modpack'};
   if(before){
    const source=this.options.mainPlayPreimage;
    if(!source||source.path!==file.path)throw Error('Main Play would overwrite an original without a retained source: '+file.path);
    change.originalSource={...source};await this.mainPlayOriginal(change);
   }
   const payload=await this.mainPlayPayload(file.path,after,reader);bytes+=payload.length;
   if(bytes>64*1024**2||files.length>=64)throw Error('Main Play change set exceeds bound');
   payloads.set(file.path,payload);files.push(change);
  }
  if(previous?.state==='active'&&files.length)throw Error('Restore the active main Play candidate before replacing it');
  return{files,payloads,previous,legacyLoadorder:baseline.legacyLoadorder};
 }
 async historyMainPlay(){const value=await this.currentMainPlay();return{canRestore:!!value&&value.state!=='restored',recoveryRequired:!!value&&!['active','restored'].includes(value.state)};}
 async inspectMainPlay(reader:MainPlayPayloadReader){
  const plan=await this.planMainPlay(reader);
  return{changedFiles:plan.files.length,backupBytes:0,downloadBytes:0,stagingBytes:plan.files.reduce((total,file)=>total+file.after!.size,0),canRestore:plan.previous?.state==='active',recoveryRequired:false};
 }
 private async replaceMainPlay(file:MainPlayChange,want:Image|null,expected:Image|null,bytes:Buffer|null){
  this.checkedAncestors.clear();
  await this.guard();if(!same(await this.image(file.path,true),expected))throw Error('Main Play preimage conflict: '+file.path);
  const target=this.target(file.path);
  if(want===null){if(expected!==null)await fs.unlink(target);return;}
  if(!bytes||bytes.length!==want.size||digest(bytes)!==want.sha256)throw Error('Main Play replacement integrity failure');
  await safeDirectory(path.dirname(target));
  const temporary=path.join(path.dirname(target),'.frostveil-main-play-'+randomUUID());
  const handle=await fs.open(temporary,'wx',0o600);
  try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  try{
   await this.guard();if(!same(await this.image(file.path,true),expected))throw Error('Main Play preimage changed before replacement: '+file.path);
   if(!same(await hashFile(temporary,32*1024**2),want))throw Error('Main Play staged payload integrity failure');
   await fs.rename(temporary,target);
  }finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
 }
 private async finishMainPlay(value:MainPlayJournal,restore:boolean,reader?:MainPlayPayloadReader,signal?:AbortSignal){
  await this.checkMainPlayBaseline(value,restore);
  const payloads=new Map<string,Buffer>();
  // Verify every target and every retained original before touching the first game file.
  for(const file of value.files){
   const current=await this.image(file.path,true);
   if(!same(current,file.before)&&!same(current,file.after))throw Error('Main Play recovery conflict: '+file.path);
   if(file.before){const original=await this.mainPlayOriginal(file);if(restore)payloads.set(file.path,await fs.readFile(original));}
   if(!restore){
    if(!reader)throw Error('Signed main Play payload reader required for recovery');
    payloads.set(file.path,await this.mainPlayPayload(file.path,file.after!,reader));
   }
  }
  if(!restore)await this.checkMainPlayHighWater(true);
  value.state=restore?'restoring':'applying';await this.store.write(mainPlayJournal,value);
  for(const file of restore?[...value.files].reverse():value.files){
   signal?.throwIfAborted();const want=restore?file.before:file.after;
   if(!restore)this.mainPlayPolicy();
   if(same(await this.image(file.path,true),want))continue;
   if(restore&&file.before)await this.mainPlayOriginal(file);
   await this.replaceMainPlay(file,want,restore?file.after:file.before,payloads.get(file.path)??null);
   await this.options.checkpoint?.('main-play-file-applied');
  }
  value.state=restore?'restored':'active';await this.store.write(mainPlayJournal,value);
 }
 async applyMainPlay(reader:MainPlayPayloadReader,signal?:AbortSignal){
  const release=await this.store.lease();try{
   signal?.throwIfAborted();const plan=await this.planMainPlay(reader);if(!plan.files.length){await this.checkMainPlayHighWater(true);return;}
   const required=plan.files.reduce((total,file)=>total+file.after!.size,0)+16*1024**2;
   const free=this.options.freeBytes?await this.options.freeBytes(this.grant.installation):Number((await fs.statfs(this.grant.installation)).bavail)*Number((await fs.statfs(this.grant.installation)).bsize);
   if(free<required)throw Error('Insufficient disk space for main Play replacement');
   for(const file of plan.files)if(!same(await this.image(file.path,true),file.before))throw Error('Main Play preimage changed during preflight');
   const legacyDigest=plan.previous?.legacyDigest??this.options.mainPlayLegacyDigest;
   const value:MainPlayJournal={schemaVersion:1,kind:'main-play-7777',installationId:this.grant.id,policyHash:this.policyDigest()!,...(this.options.steamStamp?{steamStamp:this.options.steamStamp}:{}),...(legacyDigest?{legacyDigest}:{}),...(plan.legacyLoadorder?{legacyLoadorder:plan.legacyLoadorder}:{}),state:'prepared',files:plan.files};
   signal?.throwIfAborted();await this.checkMainPlayHighWater(true);await this.store.write(mainPlayJournal,value);await this.options.checkpoint?.('main-play-prepared');
   await this.finishMainPlay(value,false,async relative=>plan.payloads.get(relative),signal);
  }finally{await release();}
 }
 async recoverMainPlay(reader:MainPlayPayloadReader,signal?:AbortSignal){
  const release=await this.store.lease(true);try{
   await this.guard();const value=await this.currentMainPlay();if(value&&!['active','restored'].includes(value.state))await this.finishMainPlay(value,value.state==='restoring',reader,signal);
  }finally{await release();}
 }
 async restoreMainPlay(){
  const release=await this.store.lease(true);try{
   await this.guard();const value=await this.currentMainPlay();if(!value||value.state==='restored')return;
   await this.finishMainPlay(value,true);
  }finally{await release();}
 }
 async history(){const j=await this.current();return{canRestore:!!j&&j.state!=='restored',recoveryRequired:!!j&&!['active','restored'].includes(j.state)};}
 async neededPayloads(){
  if(!this.policy)throw Error('Signed runtime policy required');const needed:string[]=[];
  for(const f of this.policy.files){if(same(await this.image(f.path),{size:f.size,sha256:f.sha256}))continue;
   try{const blob=await safeFile(this.grant.payloads,'runtime-staging/'+f.sha256);if(same(await hashFile(blob,limit),{size:f.size,sha256:f.sha256})&&(await fs.stat(blob)).nlink===1)continue;throw Error('Corrupt staged runtime payload');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;needed.push(f.path);}
  }return needed;
 }
 /** Drop only redundant, verified acquisition copies. Original backups and
  * content-addressed target bytes remain available for recovery/reuse. */
 async clearAcquiredCopies(sourceRoot:string,requested:readonly string[]){
  if(!this.policy)throw Error('Signed runtime policy required');const p=this.policy;
  const key=digest(Buffer.from(JSON.stringify({depots:p.depots,files:p.files}))),expectedRoot=path.join(this.grant.payloads,'steam-depots',key,'cohort');
  if(path.resolve(sourceRoot)!==expectedRoot||!contained(this.grant.payloads,sourceRoot)||new Set(requested).size!==requested.length||requested.some(n=>!p.files.some(f=>f.path===n)))throw Error('Unsafe acquisition cleanup target');
  for(const rel of requested){await this.guard();const f=p.files.find(n=>n.path===rel)!,want={size:f.size,sha256:f.sha256};
   if(!same(await this.image(rel),want))throw Error('Runtime changed before acquisition cleanup');
   const staged=await safeFile(this.grant.payloads,'runtime-staging/'+f.sha256);if(!same(await hashFile(staged,limit),want)||(await fs.stat(staged)).nlink!==1)throw Error('Recovery target missing before acquisition cleanup');
   let file:string;try{file=await safeFile(sourceRoot,rel);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')continue;throw e;}
   if(!same(await hashFile(file,limit),want)||(await fs.stat(file)).nlink!==1)throw Error('Acquisition cache changed; retained for review');await fs.unlink(file);
  }
 }
 async inspect(){await checkManagedRoots(this.grant);const {files}=await this.planned(),j=await this.current();return{changedFiles:files.length,backupBytes:files.reduce((n,f)=>n+(f.before?.size??0),0),downloadBytes:files.filter(f=>!f.path.startsWith('@')&&f.path!=='Skyrim.ccc'&&f.after!==null).reduce((n,f)=>n+(f.after?.size??0),0),stagingBytes:files.reduce((n,f)=>n+(f.after?.size??0),0),canRestore:!!j&&j.state!=='restored',recoveryRequired:!!j&&!['active','restored'].includes(j.state)};}
 async apply(sourceRoot:string,signal?:AbortSignal){
  const release=await this.store.lease();try{
   await this.guard();signal?.throwIfAborted();const previous=await this.current();
   if(previous&&!['active','restored'].includes(previous.state))throw Error('Runtime recovery required before Play');
   const steamChanged=previous?.state==='active'&&previous.steamStamp!==undefined&&this.options.steamStamp!==undefined&&previous.steamStamp!==this.options.steamStamp;
   const steamOwned=(f:Change)=>f.kind!=='modpack'&&(this.policy!.files.some(n=>n.path===f.path)||f.path==='Skyrim.ccc'||f.path==='SkyrimReservedAddOnIndexes.txt'||f.after===null&&/^Data\/cc[A-Za-z0-9_-]+(?: - [A-Za-z0-9 _-]+)?\.(?:esm|esp|esl|bsa)$/i.test(f.path));
   if(previous?.state==='active')for(const f of previous.files)if(!await this.matchesNormalRuntimeOutput(f.path,f.after,await this.image(f.path))&&!(steamChanged&&steamOwned(f)))throw Error('Active runtime profile conflict; restore/review external changes first: '+f.path);
   const {files,isolation}=await this.planned();if(!files.length)return;
   const payloadRequired=files.reduce((n,f)=>n+(f.before?.size??0)+(f.after?.size??0),0)+64*1024**2;
   const largestTarget=files.reduce((max,f)=>Math.max(max,f.after?.size??0),0);
   const configRequired=files.filter(f=>f.path.startsWith('@config/')).reduce((n,f)=>n+(f.after?.size??0),0)+64*1024**2;
   const payloadDrive=path.parse(path.resolve(this.grant.payloads)).root.toLowerCase();
   const spaceChecks:[string,number][]=[
    [this.grant.payloads,payloadRequired],
    [this.grant.installation,path.parse(path.resolve(this.grant.installation)).root.toLowerCase()===payloadDrive?payloadRequired:largestTarget+64*1024**2],
    [this.grant.configDirectory!,path.parse(path.resolve(this.grant.configDirectory!)).root.toLowerCase()===payloadDrive?payloadRequired:configRequired],
   ];
   for(const [root,need] of spaceChecks){const free=this.options.freeBytes?await this.options.freeBytes(root):Number((await fs.statfs(root)).bavail)*Number((await fs.statfs(root)).bsize);if(free<need)throw Error('Insufficient disk space for staged runtime and rollback');}
   // Acquire/verify the complete changed cohort before saving a journal or touching game bytes.
   for(const f of files){signal?.throwIfAborted();if(f.after){const config=isolation.writes.find(w=>w.path===f.path);if(config){const temp=path.join(this.grant.payloads,'config-'+randomUUID());await fs.writeFile(temp,config.bytes,{flag:'wx'});try{await this.save('runtime-staging',temp,f.after);}finally{await fs.unlink(temp);}}else {
    let source:string;try{source=await safeFile(this.grant.payloads,'runtime-staging/'+f.after.sha256);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;
     try{source=await safeFile(sourceRoot,f.path);}catch(inner){if((inner as NodeJS.ErrnoException).code!=='ENOENT')throw inner;const depot=this.policy!.files.find(n=>n.path===f.path)!.depot;source=await safeFile(sourceRoot,depot+'/'+f.path);}
    }await this.save('runtime-staging',source,f.after);
   }}if(f.before)await this.save('runtime-backups',this.target(f.path),f.before);}
   await this.guard();for(const f of files)if(!same(await this.image(f.path),f.before))throw Error('Runtime preimage changed during staging');signal?.throwIfAborted();
   let combined=previous?.state==='active'?[...previous.files.filter(old=>!files.some(f=>f.path===old.path)),...files.map(f=>{const old=previous.files.find(old=>old.path===f.path);return{...f,before:old?old.before:f.before};})]:files;
   if(steamChanged){
    // A complete, verified Steam update can replace vanilla files while RP is
    // inactive. Keep prior generations; don't silently reinterpret mod edits.
    for(const f of previous!.files)if(f.before&&!same(f.before,f.after)){const blob=await safeFile(this.grant.payloads,'runtime-backups/'+f.before.sha256);if(!same(await hashFile(blob,limit),f.before)||(await fs.stat(blob)).nlink!==1)throw Error('Previous runtime generation backup integrity failure');}
    const history=path.join(this.grant.metadata,'runtime-preparation/history');await safeDirectory(history);const entries=await fs.readdir(history);if(entries.length>=8)throw Error('Runtime generation history limit reached; preserve/archive history before another Steam normalization');
    await this.store.write('runtime-preparation/history/'+randomUUID()+'.json',previous);
    const beforeUpdate:Change[]=[];for(const f of this.policy!.files)beforeUpdate.push({path:f.path,before:files.find(n=>n.path===f.path)?.before??await this.image(f.path),after:{size:f.size,sha256:f.sha256}});
    combined=[...combined.filter(f=>!this.policy!.files.some(n=>n.path===f.path)&&!files.some(n=>n.path===f.path&&steamOwned(n))),...beforeUpdate,...files.filter(f=>!this.policy!.files.some(n=>n.path===f.path)&&steamOwned(f))];
   }
   const j:Journal={schemaVersion:1,installationId:this.grant.id,policyHash:digest(Buffer.from(JSON.stringify(this.policy))),...(this.options.steamStamp?{steamStamp:this.options.steamStamp}:{}),state:'prepared',files:combined};
   await this.store.write(journal,j);await this.options.checkpoint?.('prepared');await this.finish(j,false,signal);
  }finally{await release();}
 }
 /** Snapshot approved modpack changes before the existing signed installers run.
  * Expected after-images come from the signed cohort, never an arbitrary scan.
  * This method does not install mod payloads or replace their trust checks. */
 async beginModpack(){const release=await this.store.lease();try{
  await this.guard();if(!this.policy)throw Error('Signed runtime policy required');assertRuntimeCohort(this.policy,this.grant.targetClass==='managed-fixture');
  const currentPolicyHash=this.policyDigest()!;
  const previous=await this.current();if(previous?.state==='modpack'&&previous.policyHash===currentPolicyHash)return;
  if(previous&&!['active','restored','modpack'].includes(previous.state))throw Error('Runtime recovery required');
  await this.loadDiskCache();
  const initial=previous&&['active','modpack'].includes(previous.state)?previous.files:[];
  const initialByPath=new Map(initial.map(n=>[n.path,n]));
  const updates:Change[]=[],actual=new Map<string,Image|null>();
  const configs=[{path:'@config/plugins.txt',bytes:Buffer.from(this.policy.configuration.pluginsBase64,'base64')},{path:'@config/loadorder.txt',bytes:Buffer.from(this.policy.configuration.loadorderBase64,'base64')}];
  const expected=[...this.policy.managedFiles,...configs.map(f=>({path:f.path,size:f.bytes.length,sha256:digest(f.bytes)}))];
  const expectedByPath=new Map(expected.map(f=>[f.path,{size:f.size,sha256:f.sha256}]));
  const observed=new Array<Image|null>(expected.length);
  let completed=0;this.emitProgress(0,expected.length,true);
  await mapBounded(expected,4,async(f,index)=>{observed[index]=await this.image(f.path);this.emitProgress(++completed,expected.length);});
  this.emitProgress(expected.length,expected.length,true);
  for(const [index,f] of expected.entries()){const got=observed[index]!,after={size:f.size,sha256:f.sha256};if(await this.matchesNormalRuntimeOutput(f.path,after,got))continue;
   const old=initialByPath.get(f.path);actual.set(f.path,got);updates.push({path:f.path,before:old?old.before:got,after,kind:'modpack',intermediate:old?.intermediate!==undefined?old.intermediate:got});
  }
  const required=updates.reduce((n,f)=>n+(actual.get(f.path)?.size??0),0)+64*1024**2;
  const free=this.options.freeBytes?await this.options.freeBytes(this.grant.payloads):Number((await fs.statfs(this.grant.payloads)).bavail)*Number((await fs.statfs(this.grant.payloads)).bsize);if(free<required)throw Error('Insufficient disk space for modpack rollback snapshot');
  for(const f of updates){const before=actual.get(f.path)!;if(before)await this.save('runtime-backups',this.target(f.path),before);}
  for(const c of configs){const f=updates.find(n=>n.path===c.path);if(f?.after){const temp=path.join(this.grant.payloads,'config-'+randomUUID());await fs.writeFile(temp,c.bytes,{flag:'wx'});try{await this.save('runtime-staging',temp,f.after);}finally{await fs.unlink(temp);}}}
  for(const f of updates)if(!same(await this.image(f.path),actual.get(f.path)!))throw Error('Modpack snapshot preimage conflict');
  if(!updates.length&&previous?.state==='active'&&previous.policyHash===currentPolicyHash)return;
  const updatePaths=new Set(updates.map(n=>n.path));
  const retainedInitial=initial.filter(f=>!updatePaths.has(f.path)).map(f=>{const nextAfter=expectedByPath.get(f.path);return nextAfter&&!same(f.after,nextAfter)?{...f,after:nextAfter}:f;});
  const j:Journal={schemaVersion:1,installationId:this.grant.id,policyHash:currentPolicyHash,...(this.options.steamStamp?{steamStamp:this.options.steamStamp}:{}),state:'modpack',files:[...retainedInitial,...updates]};
  await this.store.write(journal,j);
  for(const c of configs){const f=updates.find(n=>n.path===c.path);if(f)await this.replace(f,f.after,actual.get(f.path)!,'runtime-staging');}
 }finally{await release();}}
 async completeModpack(){const release=await this.store.lease();try{
  await this.guard();if(!this.policy)throw Error('Signed runtime policy required');const j=await this.current();if(!j||!['modpack','active'].includes(j.state))throw Error('No pending modpack snapshot');
  await this.loadDiskCache();
  const policyFiles=[...this.policy.files,...this.policy.managedFiles];
  const policyObserved=new Array<Image|null>(policyFiles.length);
  let completed=0;this.emitProgress(0,policyFiles.length,true);
  await mapBounded(policyFiles,4,async(f,index)=>{policyObserved[index]=await this.image(f.path);this.emitProgress(++completed,policyFiles.length);});
  this.emitProgress(policyFiles.length,policyFiles.length,true);
  for(const [index,f] of policyFiles.entries())if(!await this.matchesNormalRuntimeOutput(f.path,{size:f.size,sha256:f.sha256},policyObserved[index]!))throw Error('Modpack incomplete/integrity failure: '+f.path);
  const journalObserved=new Array<Image|null>(j.files.length);
  await mapBounded(j.files,4,async(f,index)=>{journalObserved[index]=await this.image(f.path);});
  for(const [index,f] of j.files.entries())if(!await this.matchesNormalRuntimeOutput(f.path,f.after,journalObserved[index]!))throw Error('Modpack incomplete/integrity failure: '+f.path);
  if(j.state!=='active'){j.state='active';await this.store.write(journal,j);}
 }finally{await release();}}
 private async finish(j:Journal,restore:boolean,signal?:AbortSignal){
  j.state=restore?'restoring':'applying';await this.store.write(journal,j);
  for(const f of restore?[...j.files].reverse():j.files){signal?.throwIfAborted();await this.guard();let expected=restore?f.after:f.before;const want=restore?f.before:f.after,got=await this.image(f.path);if(same(got,want))continue;if(restore&&f.intermediate!==undefined&&same(got,f.intermediate))expected=f.intermediate;if(restore&&!same(got,expected)&&await this.matchesNormalRuntimeOutput(f.path,f.after,got))expected=got;if(!same(got,expected))throw Error('Runtime recovery conflict: '+f.path);await this.replace(f,want,expected,restore?'runtime-backups':'runtime-staging');await this.options.checkpoint?.('file-applied');}
  j.state=restore?'restored':'active';await this.store.write(journal,j);
 }
 async recover(){const release=await this.store.lease(true);try{await this.guard();const j=await this.current();if(j&&!['active','restored','modpack'].includes(j.state))await this.finish(j,j.state==='restoring');}finally{await release();}}
 async restore(){const release=await this.store.lease(true);try{await this.guard();const j=await this.current();if(!j||j.state==='restored')return;if(!['active','restoring','modpack'].includes(j.state))throw Error('Recover interrupted preparation before restore');
  // Preflight all files before restoring even the first one.
  for(const f of j.files){const got=await this.image(f.path);if(!await this.matchesNormalRuntimeOutput(f.path,f.after,got)&&!(['restoring','modpack'].includes(j.state)&&(same(got,f.before)||f.intermediate!==undefined&&same(got,f.intermediate))))throw Error('Runtime restore conflict: '+f.path);}
  await this.finish(j,true);
 }finally{await release();}}
}
