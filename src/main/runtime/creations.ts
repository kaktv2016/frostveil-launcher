import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {hashFile,safeFile,noLinks,relativePath,contained} from '../files';
import type {SandboxGrant} from '../installer/sandbox';
import {readOrderInputs} from '../modpack/plugins';
import creationKitFiles from './creation-kit-files.json';

export interface Isolation {quarantine:string[];writes:{path:string;bytes:Buffer}[];}
/** Known outputs from the installed Community Shaders mechanisms (ShaderCache
 * GetDiskPath/Info.ini and Utils/FileSystem PathHelpers), not mod source code.
 * Leave user settings/logs/caches intact; never treat arbitrary DLL/INI as output. */
function runtimeOutput(p:string){return /\.log$/i.test(p)||/^Data\/ShaderCache\/(?:[A-Za-z0-9 _-]+\/)*[A-Za-z0-9 _-]+\.(?:pso|vso|cso)$/i.test(p)||/^Data\/ShaderCache\/Info\.ini$/i.test(p)||/^Data\/SKSE\/Plugins\/CommunityShaders_ImGui\.ini$/i.test(p)||/^Data\/SKSE\/Plugins\/CommunityShaders\/(?:SettingsUser|SettingsTest|SettingsTheme|AppliedOverrides)\.json$/i.test(p)||/^Data\/SKSE\/Plugins\/CommunityShaders\/UnifiedWaterCache\/[A-Za-z0-9_-]+\.wpc$/i.test(p);}

/** CrashLogger 1.25 inserts two blank CRLF lines before [Debug] when it resaves
 * the defaults. Every other byte, including upload and dump options, must match. */
async function verifiedCrashLoggerDefaults(file:string,size:number){
 const extra=size-4077,sectionBreak=370;
 if(extra<0||extra>4096||extra%4!==0)return false;
 const handle=await fs.open(file,'r');
 try{
  const before=await handle.stat();
  if(!before.isFile()||before.nlink!==1||before.size!==size)return false;
  const bytes=Buffer.alloc(size+1),{bytesRead}=await handle.read(bytes,0,bytes.length,0);
  if(bytesRead!==size)return false;
  for(let index=sectionBreak;index<sectionBreak+extra;index+=2){
   if(bytes[index]!==13||bytes[index+1]!==10)return false;
  }
  await noLinks(file);
  const after=await fs.stat(file);
  if(after.dev!==before.dev||after.ino!==before.ino||after.nlink!==1||after.size!==size||
   after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)return false;
  return createHash('sha256').update(bytes.subarray(0,sectionBreak)).update(bytes.subarray(sectionBreak+extra,size)).digest('hex')===
   'b95ba9715f31a3abd06058ffad129fce8ec90f43cf8e6a7a793a00210a16397d';
 }finally{await handle.close();}
}

// Steam Creation Kit app 1946180 shares Skyrim's install directory. The
// immutable tool hashes are from installed files checked against depots
// 1946182/1842452583058562650 and 1946183/1955244794634339242.
const editorTools=new Map(Object.entries(creationKitFiles));
function editorData(rel:string){
 // The editor writes these INIs, dictionaries and graph views. Papyrus
 // source is inert here. Compiled .pex and all runtime plugin paths still
 // require approval from the signed game/modpack cohort.
 return /^(?:creationkit(?:prefs)?\.ini|lex\/user\/(?:correct|userdic)\.tlx|data\/dialogueviews\/[a-f0-9]{8}\.xml|data\/source\/scripts\/(?:[a-z0-9_. -]+\.psc|tesv_papyrus_flags\.flg))$/.test(rel);
}
/** Read-only planner. No paid content is deleted; removals become journaled backups. */
export async function planCreationIsolation(g:SandboxGrant,baseline:readonly string[],approved:readonly string[],iniDirectories:readonly string[]=[g.configDirectory!],allowVerifiedCrashLoggerDefaults=false):Promise<Isolation>{
 const inputs=await readOrderInputs(g.installation,g.configDirectory!);if(inputs.managed)throw Error('Unverified mod manager/profile; preparation blocked');
 const allowed=new Set(approved.map(n=>relativePath(n).toLowerCase())),base=new Set(baseline.map(n=>n.toLowerCase())),quarantine:string[]=[],unknown:string[]=[];
 let count=0;
 await noLinks(g.installation);
 async function walk(folder:string,prefix:string){
  const entries=await fs.readdir(folder,{withFileTypes:true});
  const subdirs:{child:string;nextPrefix:string}[]=[];
  const files:{name:string;rel:string;child:string}[]=[];
  for(const e of entries){
   if(++count>30000)throw Error('Installation inventory exceeds bound');
   if(e.isSymbolicLink())throw Error('Redirected installation asset');
   const rel=prefix+e.name,child=path.join(folder,e.name);
   if(!contained(g.installation,child))throw Error('File escapes installation');
   if(e.isDirectory())subdirs.push({child,nextPrefix:rel+'/'});
   else files.push({name:e.name,rel,child});
  }
  const runBatch=async<T>(items:T[],limit:number,fn:(item:T)=>Promise<void>)=>{
   let next=0;const workers=Math.max(1,Math.min(limit,items.length));
   await Promise.all(Array.from({length:workers},async()=>{while(next<items.length)await fn(items[next++]!);}));
  };
  await runBatch(files,16,async({name,rel,child})=>{
   relativePath(rel);
   const f=child,stat=await fs.lstat(f);
   if(stat.isSymbolicLink())throw Error('Redirected installation asset');
   if(!stat.isFile())throw Error('Expected regular file');
   if(stat.nlink!==1)throw Error('Hard-linked installation asset');
   if(rel==='Skyrim.ccc'||rel==='installscript.vdf'||runtimeOutput(rel))return;
   // This newer-runtime index file is absent from the acquired 1170 cohort.
   // Preserve its exact preimage instead of leaving alternate plugin indexing
   // inputs beside an older executable.
   if(rel==='SkyrimReservedAddOnIndexes.txt'&&!allowed.has(rel.toLowerCase())){quarantine.push(rel);return;}
   if(/^Data\/cc[A-Za-z0-9_-]+(?: - [A-Za-z0-9 _-]+)?\.(?:esm|esp|esl|bsa)$/i.test(rel)){
    const stem=name.replace(/(?: - [A-Za-z0-9 _-]+)?\.(?:esm|esp|esl|bsa)$/i,'').toLowerCase();
    if(![...base].some(n=>n.replace(/\.(?:esm|esl)$/i,'')===stem)){quarantine.push(rel);return;}
   }
   const key=rel.toLowerCase();
   if(allowed.has(key)||editorData(key))return;
   if(allowVerifiedCrashLoggerDefaults&&rel==='Data/SKSE/Plugins/CrashLogger.ini'&&await verifiedCrashLoggerDefaults(f,stat.size))return;
   const tool=editorTools.get(key);
   if(tool&&stat.size===tool[0]&&(await hashFile(f,stat.size)).sha256===tool[1])return;
   unknown.push(rel);
  });
  for(const sub of subdirs){
   const dstat=await fs.lstat(sub.child);
   if(dstat.isSymbolicLink()||!dstat.isDirectory())throw Error('Redirected installation asset');
   await walk(sub.child,sub.nextPrefix);
  }
 }
 // Include root .asi/proxy configuration and non-Data shader/loader folders.
 // Checking only DLL/EXE files would leave other native loading inputs active.
 await walk(g.installation,'');
 for(const directory of iniDirectories)for(const name of ['Skyrim.ini','SkyrimPrefs.ini','SkyrimCustom.ini']){
  let text:string;try{const f=await safeFile(directory,name);if((await fs.stat(f)).size>1024*1024)throw Error('INI exceeds review bound');text=await fs.readFile(f,'utf8');}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')continue;throw e;}
  for(const line of text.split(/\r?\n/)){
   const [,key,values]=line.match(/^\s*(sResourceArchiveList\d*|sResourceStartUpArchiveList|sArchiveToLoadInMemoryList|sTestFile\d+|sResourceDataDirsFinal|sLocalMasterPath)\s*=\s*(.*?)\s*$/i)??[];
   if(!key||!values)continue;
   for(const value of values.split(',').map(n=>n.trim()).filter(Boolean)){
    if(allowed.has(('Data/'+value).toLowerCase()))continue;
    // Steam's stock Skyrim_Default.ini lists this legacy archive even though
    // the verified runtime does not ship it. A present file still needs approval.
    if(name==='Skyrim.ini'&&key.toLowerCase()==='sresourcearchivelist2'&&value.toLowerCase()==='skyrim - patch.bsa'){
     try{await safeFile(g.installation,'Data/Skyrim - Patch.bsa');}
     catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
    }
    throw Error('Unreviewed archive or asset override in '+name+': '+key+' ('+value+')');
   }
  }
 }
 if(unknown.length)throw Error('Unreviewed installation assets: '+unknown.slice(0,12).join(', '));
 const removed=new Set(quarantine.filter(n=>/\.(esm|esp|esl)$/i.test(n)).map(n=>path.basename(n).toLowerCase()));
 const writes:Isolation['writes']=[];
 for(const [target,text] of [['Skyrim.ccc',inputs.cccText],['@config/plugins.txt',inputs.pluginsText],['@config/loadorder.txt',inputs.loadorderText]] as const){
  if(text===null)continue;
  // Configuration outside ASCII must be reviewed instead of lossy re-encoding.
  if(/[^\x09\x0a\x0d\x20-\x7e\uFEFF]/.test(text))throw Error('Unverified plugin configuration encoding');
  const bom=text.startsWith('\uFEFF')?'\uFEFF':'',body=text.slice(bom.length);
  const filtered=bom+body.replace(/([^\r\n]*)(\r\n|\n|$)/g,(all,line:string)=>removed.has(line.trim().replace(/^\*/, '').toLowerCase())?'':all);
  if(filtered!==text)writes.push({path:target,bytes:Buffer.from(filtered)});
 }
 return{quarantine:quarantine.sort(),writes};
}
