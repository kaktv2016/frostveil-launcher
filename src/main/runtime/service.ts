import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {safeDirectory,safeFile} from '../files';
import {gameRunning,steamRoots,fileVersion} from '../windows';
import {registerRuntimePreparationTarget} from '../installer/managed-target';
import {MetadataStore} from '../installer/metadata';
import {verifySteamSelection,assertSteamIdle} from './steam';
import {authenticateRuntimeCohort,type RuntimeCohort} from './policy';
import type {PublisherKey} from '../distribution/policy';
import {RuntimeTransaction,hashWithObservations,type VerificationProgress} from './transaction';
import {ensureDepotHelper,acquireDepots} from './depot';
import type {RuntimePreparationState} from '../../shared/runtime-contracts';
import {mainPlayPreimage,openMainPlay,type MainPlayLocation} from './main-play';
const policyUrl='https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/runtime/steam-1170.json';
const TRANSIENT_HTTP_FALLBACK_STATUSES=new Set([404,500,502,503,504]);
const TRANSIENT_NETWORK_CODES=new Set(['ETIMEDOUT','ECONNREFUSED','ECONNRESET','ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH','EPIPE','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET']);

function isTransientPolicyNetworkError(error:unknown,userSignal:AbortSignal):boolean{
 if(userSignal.aborted)return false;
 let current:unknown=error;
 for(let depth=0;depth<4&&current&&typeof current==='object';depth++){
  const err=current as {name?:unknown;code?:unknown;message?:unknown;cause?:unknown};
  if(err.name==='AbortError'||err.name==='TimeoutError')return true;
  if(typeof err.code==='string'&&TRANSIENT_NETWORK_CODES.has(err.code))return true;
  if(typeof err.message==='string'&&/fetch failed|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|timed?\s*out/i.test(err.message))return true;
  current=err.cause;
 }
 return false;
}

export class RuntimePreparation {
 private state:RuntimePreparationState={phase:'idle',message:'ตรวจและเตรียม Steam Skyrim 1.6.1170.0 ก่อนเปิดเกม',targetRuntime:'1.6.1170.0',changedFiles:0,downloadBytes:0,backupBytes:0,stagingBytes:0,canRestore:false};
 private listeners=new Set<(state:RuntimePreparationState)=>void>();private operation?:AbortController;
 private prepared?:{game:string;config:string;tx:RuntimeTransaction};
 private lastInstallationId?:string;
 constructor(private storage:string,private bundledPolicy:string,private iniDirectory?:string,private mainPlay?:MainPlayLocation,private policyTrust?:{keys?:Readonly<Record<string,PublisherKey>>;fixture?:boolean}){}
 snapshot(){return structuredClone(this.state);}
 subscribe(fn:(s:RuntimePreparationState)=>void){this.listeners.add(fn);return()=>{this.listeners.delete(fn);};}
 scanHasher(){const id=this.lastInstallationId;return id?(file:string,relative:string)=>hashWithObservations(id,relative,file):undefined;}
 private update(patch:Partial<RuntimePreparationState>){this.state={...this.state,...patch};for(const fn of this.listeners){try{fn(this.snapshot());}catch{/* UI listeners cannot interrupt authenticated recovery. */}}}
 private onVerifyProgress(progress:VerificationProgress){
  const verb=progress.fullVerify?'กำลังตรวจ SHA-256 ครบทุกไฟล์':'กำลังตรวจความสมบูรณ์ไฟล์เกม';
  const detail=progress.total?` ${progress.current.toLocaleString()} / ${progress.total.toLocaleString()} (แคช ${progress.cached.toLocaleString()} · ตรวจใหม่ ${progress.hashed.toLocaleString()})`:'';
  this.update({phase:'checking',message:verb+detail,progress});
 }
 cancel(){this.prepared=undefined;this.operation?.abort(Error('Runtime preparation cancelled'));}
 private async context(game:string,config:string){
  const selection=await verifySteamSelection(game,await steamRoots());await safeDirectory(config);await safeDirectory(this.storage);
  const grant=await registerRuntimePreparationTarget(selection,config,this.storage);
  const steamStamp=await assertSteamIdle(selection);
  const guard=async()=>{if(await assertSteamIdle(selection)!==steamStamp)throw Error('Steam installation changed during preparation; retry after Steam finishes');return gameRunning();};
  const store=await MetadataStore.create(grant);
  // Do not mix the independently authorized 17777 profile with normal play.
  try{const j=await store.read('npc-development/journal.json') as {state?:string};if(j.state!=='reverted')throw Error('Revert the NPC development profile before normal-server runtime preparation');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  try{const settings=await safeFile(game,'Data/Platform/Plugins/skymp5-client-settings.txt'),s=await fs.stat(settings);if(s.size>1024*1024||s.nlink!==1)throw Error('Client settings exceed bound or use a hard link');const text=await fs.readFile(settings,'utf8');if(/17777/.test(text))throw Error('NPC development endpoint 17777 is active; revert the development profile first');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  return{selection,grant,guard,store,steamStamp};
 }
 private async loadPolicy(signal:AbortSignal):Promise<Readonly<RuntimeCohort>>{
  // No unsigned local compatibility-profile or renderer-supplied source is used.
  signal.throwIfAborted();
  let bytes:Buffer|undefined;
  let fallbackToBundled=false;
  try{
   const response=await fetch(policyUrl,{redirect:'error',headers:{'Cache-Control':'no-cache'},signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
   if(response.ok&&response.body){
    const parts:Buffer[]=[];let size=0;
    for await(const part of response.body){size+=part.length;if(size>4*1024*1024)throw Error('Runtime metadata exceeds bound');parts.push(Buffer.from(part));}
    bytes=Buffer.concat(parts);
   }else if(TRANSIENT_HTTP_FALLBACK_STATUSES.has(response.status)){
    await response.body?.cancel().catch(()=>{});
    fallbackToBundled=true;
   }else{
    await response.body?.cancel().catch(()=>{});
    throw Error('Signed runtime metadata unavailable (HTTP '+response.status+'); game unchanged');
   }
  }catch(error){
   if(isTransientPolicyNetworkError(error,signal))fallbackToBundled=true;
   else throw error;
  }
  if(fallbackToBundled){
   bytes=await fs.readFile(await safeFile(path.dirname(this.bundledPolicy),path.basename(this.bundledPolicy)));
  }
  if(!bytes)throw Error('Signed runtime metadata unavailable; game unchanged');
  // Never fall back on signature failure, schema error, expiry, or anti-rollback rejection.
  return authenticateRuntimeCohort(JSON.parse(bytes.toString('utf8')),this.policyTrust?.keys,{fixture:this.policyTrust?.fixture});
 }
 private async ledger(store:MetadataStore,policy:Readonly<RuntimeCohort>){
  const createdAt=Date.parse(policy.createdAt),sha256=createHash('sha256').update(JSON.stringify(policy)).digest('hex');
  try{const previous=await store.read('runtime-preparation/policy-ledger.json') as {createdAt:number;sha256:string};if(createdAt<previous.createdAt||createdAt===previous.createdAt&&sha256!==previous.sha256)throw Error('Stale/conflicting runtime metadata');if(createdAt===previous.createdAt)return;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  await store.write('runtime-preparation/policy-ledger.json',{createdAt,sha256});
 }
 async inspect(game:string,config:string){return this.run(async signal=>{
  this.update({phase:'checking',message:'ตรวจเกมและ metadata ที่ลงลายเซ็นแล้ว',progress:undefined,authQr:undefined});
  if(this.mainPlay)return this.inspectOrApplyMainPlay(game,config,signal,false,false);
  const c=await this.context(game,config);this.lastInstallationId=c.grant.id;this.update(await (await RuntimeTransaction.forRecovery(c.grant,c.guard)).history());const p=await this.loadPolicy(signal);await this.ledger(c.store,p);
  const tx=await RuntimeTransaction.open(c.grant,p,c.guard,{iniDirectories:this.iniDirectory?[config,this.iniDirectory]:[config],steamStamp:c.steamStamp,persistHashCache:true,onProgress:pr=>this.onVerifyProgress(pr)}),plan=await tx.inspect();
  await tx.flushHashCache();
  this.update({...plan,phase:plan.recoveryRequired?'blocked':'ready',progress:undefined,message:plan.recoveryRequired?'ต้องกู้การเตรียมเกมที่หยุดกลางทางก่อน Play':'ตรวจแล้ว — แสดงพื้นที่ที่ต้องใช้ก่อนเตรียมเกม'});
 });}
 async verifyFull(game:string,config:string){return this.run(async signal=>{
  this.update({phase:'checking',message:'กำลังตรวจ SHA-256 ครบทุกไฟล์ (Full Verify)…',progress:undefined,authQr:undefined});
  if(this.mainPlay)return this.inspectOrApplyMainPlay(game,config,signal,false,true);
  const c=await this.context(game,config);this.lastInstallationId=c.grant.id;this.update(await (await RuntimeTransaction.forRecovery(c.grant,c.guard)).history());const p=await this.loadPolicy(signal);await this.ledger(c.store,p);
  const tx=await RuntimeTransaction.open(c.grant,p,c.guard,{iniDirectories:this.iniDirectory?[config,this.iniDirectory]:[config],steamStamp:c.steamStamp,persistHashCache:true,forceVerify:true,onProgress:pr=>this.onVerifyProgress(pr)}),plan=await tx.inspect();
  await tx.flushHashCache();
  this.update({...plan,phase:plan.recoveryRequired?'blocked':'ready',progress:undefined,message:plan.recoveryRequired?'ต้องกู้การเตรียมเกมที่หยุดกลางทางก่อน Play':'ตรวจ SHA-256 ครบทุกไฟล์แล้ว — พร้อมใช้งาน'});
 });}
 async prepare(game:string,config:string){return this.run(async signal=>{
  this.prepared=undefined;
  this.update({phase:'checking',message:'ตรวจชุดไฟล์ Skyrim และส่วนเสริม',progress:undefined,authQr:undefined});
  if(this.mainPlay)return this.inspectOrApplyMainPlay(game,config,signal,true,false);
  const c=await this.context(game,config);this.lastInstallationId=c.grant.id;if(await c.guard())throw Error('Close Skyrim/SKSE before runtime preparation');
  const recovery=await RuntimeTransaction.forRecovery(c.grant,c.guard);await recovery.recover();
  const p=await this.loadPolicy(signal);await this.ledger(c.store,p);const tx=await RuntimeTransaction.open(c.grant,p,c.guard,{iniDirectories:this.iniDirectory?[config,this.iniDirectory]:[config],steamStamp:c.steamStamp,persistHashCache:true,onProgress:pr=>this.onVerifyProgress(pr)}),plan=await tx.inspect();this.update({...plan,progress:undefined});
  if(plan.changedFiles){
   const needed=await tx.neededPayloads();
   const neededBytes=needed.reduce((sum,rel)=>sum+(p.files.find(f=>f.path===rel)?.size??0),0);
   const payloadDrive=path.parse(path.resolve(c.grant.payloads)).root.toLowerCase();
   const payloadRequired=plan.backupBytes+plan.stagingBytes+neededBytes+512*1024**2;
   const largestFile=p.files.reduce((max,f)=>Math.max(max,f.size),0);
   const requirements:[string,number][]=[
    [c.grant.payloads,payloadRequired],
    [this.storage,path.parse(path.resolve(this.storage)).root.toLowerCase()===payloadDrive?payloadRequired:512*1024**2],
    [c.grant.installation,path.parse(path.resolve(c.grant.installation)).root.toLowerCase()===payloadDrive?payloadRequired:largestFile+256*1024**2],
    [c.grant.configDirectory!,64*1024**2],
   ];
   const perDrive=new Map<string,{root:string;need:number}>();
   for(const [root,need] of requirements){
    const drive=path.parse(path.resolve(root)).root.toLowerCase();
    const prev=perDrive.get(drive);
    if(!prev||need>prev.need)perDrive.set(drive,{root,need});
   }
   for(const {root,need} of perDrive.values()){
    const stat=await fs.statfs(root),free=Number(stat.bavail)*Number(stat.bsize);
    if(free<need)throw Error(`พื้นที่ไดรฟ์ ${path.parse(path.resolve(root)).root} ไม่พอ (ต้องการ ${(need/1024**3).toFixed(1)} GB, เหลือ ${(free/1024**3).toFixed(1)} GB) — Insufficient disk space for download, staging and original-file backups`);
   }
   const digest=createHash('sha256').update(JSON.stringify({depots:p.depots,files:p.files})).digest('hex'),cache=path.join(c.grant.payloads,'steam-depots',digest);await safeDirectory(cache);
   let source=cache;if(needed.length){const helper=await ensureDepotHelper(this.storage,p,signal);source=await acquireDepots(p,helper,cache,signal,(phase,message,authQr)=>this.update({phase,message,authQr}),needed);}
   this.update({phase:'applying',message:'ตรวจครบแล้ว กำลังเตรียม runtime และพักส่วนเสริมที่ไม่ใช้',progress:undefined,authQr:undefined});await tx.apply(source,signal);if(needed.length)await tx.clearAcquiredCopies(source,needed);
  }
  if(await fileVersion(await safeFile(game,'SkyrimSE.exe'))!=='1.6.1170.0')throw Error('Final runtime version verification failed; restore is available');
  const final=plan.changedFiles?await tx.inspect():plan;if(final.changedFiles!==0)throw Error('Runtime cohort verification failed after preparation');
  await tx.flushHashCache();
  this.update({...final,phase:'ready',progress:undefined,message:'Skyrim 1.6.1170.0 และชุดส่วนเสริมผ่านตรวจแล้ว — ติดตั้ง modpack ต่อได้',authQr:undefined});
  signal.throwIfAborted();this.prepared={game,config,tx};
 });}
 private async inspectOrApplyMainPlay(game:string,config:string,signal:AbortSignal,apply:boolean,forceVerify:boolean){
  const location=this.mainPlay!,c=await this.context(game,config);
  this.lastInstallationId=c.grant.id;
  const options={mainPlayPreimage:mainPlayPreimage(location),iniDirectories:this.iniDirectory?[config,this.iniDirectory]:[config],steamStamp:c.steamStamp};
  const recovery=await RuntimeTransaction.forRecovery(c.grant,c.guard,options);
  this.update(await recovery.historyMainPlay());
  const local=await openMainPlay(location,game,config);
  if(await fileVersion(await safeFile(game,'SkyrimSE.exe'))!=='1.6.1170.0')throw Error('Main Play requires Skyrim 1.6.1170.0');
  const tx=await RuntimeTransaction.open(c.grant,local.candidate.runtime,c.guard,{...options,
   mainPlayPack:{version:local.candidate.bundle.manifest.packVersion,manifestHash:local.candidate.bundle.manifestHash},
   mainPlayLegacyDigest:local.legacyDigest,
   persistHashCache:true,
   forceVerify,
   onProgress:pr=>this.onVerifyProgress(pr),
  });
  if(apply&&(await tx.historyMainPlay()).recoveryRequired)await tx.recoverMainPlay(local.readPayload,signal);
  const plan=await tx.inspectMainPlay(local.readPayload);
  await tx.flushHashCache();
  this.update({...plan,phase:plan.recoveryRequired?'blocked':'ready',progress:undefined,message:plan.recoveryRequired?'ต้องกู้การเตรียมเกมที่หยุดกลางทาง':forceVerify?'ตรวจ SHA-256 ครบทุกไฟล์สำหรับเซิร์ฟเวอร์หลักแล้ว':'ตรวจชุดลงนามสำหรับเซิร์ฟเวอร์หลักแล้ว'});
  signal.throwIfAborted();
  if(!apply)return;
  if(plan.changedFiles===0&&!plan.recoveryRequired){
   await tx.commitMainPlayHighWater();
   this.update({...plan,phase:'ready',progress:undefined,message:'ไฟล์เกมผ่านตรวจครบแล้ว กำลังเปิด SKSE…'});
   return;
  }
  this.update({phase:'applying',progress:undefined,message:'กำลังเตรียมไฟล์สำหรับเซิร์ฟเวอร์หลัก'});
  await tx.applyMainPlay(local.readPayload,signal);
  const final=await tx.inspectMainPlay(local.readPayload);
  if(final.changedFiles!==0||final.recoveryRequired)throw Error('Main Play preparation did not reach the signed state');
  await tx.flushHashCache();
  this.update({...final,phase:'ready',progress:undefined,message:'เตรียมเกมและไฟล์สำหรับเซิร์ฟเวอร์หลักครบแล้ว'});
 }
 async beginModpack(game:string,config:string){const prepared=this.prepared;if(!prepared||prepared.game!==game||prepared.config!==config)throw Error('Prepare the verified runtime before installing modpack');await prepared.tx.beginModpack();if(this.prepared!==prepared)throw Error('Runtime preparation cancelled');this.update({canRestore:true,phase:'staging',message:'สำรองไฟล์ที่ modpack จะเปลี่ยนแล้ว กำลังติดตั้งผ่านระบบลายเซ็นเดิม'});}
 async completeModpack(game:string,config:string){if(!this.prepared||this.prepared.game!==game||this.prepared.config!==config)throw Error('Runtime preparation session changed');await this.prepared.tx.completeModpack();await this.prepared.tx.flushHashCache();this.update({phase:'ready',progress:undefined,message:'runtime / ส่วนเสริม / modpack ผ่านตรวจครบ พร้อมเปิดเกม'});this.prepared=undefined;}
 async refreshMainPlayRecovery(game:string,config:string){
  if(!this.mainPlay)return;
  const c=await this.context(game,config),tx=await RuntimeTransaction.forRecovery(c.grant,c.guard,{mainPlayPreimage:mainPlayPreimage(this.mainPlay),steamStamp:c.steamStamp});
  const history=await tx.historyMainPlay();
  this.update({...history,...(history.recoveryRequired?{phase:'blocked',message:'พบการเตรียมเกมที่หยุดกลางทาง คืนค่าได้จากบันทึกเดิม'}:{})});
 }
 async restore(game:string,config:string){return this.run(async()=>{this.prepared=undefined;this.update({phase:'restoring',message:'ตรวจ conflict และคืนไฟล์ต้นฉบับก่อน Frostveil',authQr:undefined});const c=await this.context(game,config),tx=await RuntimeTransaction.forRecovery(c.grant,c.guard,this.mainPlay?{mainPlayPreimage:mainPlayPreimage(this.mainPlay),steamStamp:c.steamStamp}:{});if(this.mainPlay){await tx.restoreMainPlay();}else{await tx.recover();await tx.restore();}this.update({phase:'idle',canRestore:false,message:'คืนไฟล์ runtime / ส่วนเสริม / modpack ที่บันทึกในรอบเตรียมนี้แล้ว'});});}
 private async run(operation:(signal:AbortSignal)=>Promise<void>){
  if(this.operation)throw Error('Runtime preparation already running');const controller=new AbortController();this.operation=controller;
  try{await operation(controller.signal);}catch(e){this.update({phase:controller.signal.aborted?'cancelled':'blocked',progress:undefined,message:e instanceof Error?e.message:'Runtime preparation failed',authQr:undefined});throw e;}finally{this.operation=undefined;}
 }
}
