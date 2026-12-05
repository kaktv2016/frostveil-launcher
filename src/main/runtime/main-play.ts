import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {lt} from 'semver';
import {loadMainPlayCandidate} from '../distribution/main-play-candidate';
import {hashFile,safeFile} from '../files';
import {checkPlugins,readOrderInputs} from '../modpack/plugins';
import type {Profile} from '../../shared/contracts';

export const mainPlayClientPath = 'Data/Platform/Plugins/skymp5-client.js';
const payloadPaths = [
  mainPlayClientPath,
  // Required by SkyrimPlatformImpl.dll at runtime: DX11RenderHandler iterates
  // Data/Platform/Fonts/ inside noexcept OverlayClient::Create(), and
  // PapyrusSourcesChecker requires TESModPlatform.pex before OnUpdate runs.
  'Data/Platform/Fonts/DIN-Pro-bold.spritefont',
  'Data/Platform/Fonts/Tavern.spritefont',
  'Data/Scripts/TESModPlatform.pex',
  'Data/Scripts/MpClientPlugin.pex',
  'Data/Frostveil/readme.txt',
  'Data/Frostveil/settings.json',
  'Data/Interface/Frostveil/hud-reference.html',
  'Data/meshes/Frostveil/Courier/column_amber.nif',
  'Data/textures/Frostveil/Courier/amber_beam.dds',
  'Data/textures/Frostveil/Courier/amber_ring.dds',
];
const serverFiles = [
  ['server-entry','dist_back/skymp5-server.js'],
  ['server-native','scam_native.node'],
  ['settings','server-settings.json'],
] as const;

export interface MainPlayLocation {candidateRoot:string; skyMpRoot:string; launcherVersion:string;}
type Candidate = Awaited<ReturnType<typeof loadMainPlayCandidate>>;

export function mainPlayPreimage(location: MainPlayLocation) {
  return {path:mainPlayClientPath,sourceRoot:location.skyMpRoot,relativeSource:'build/dist/client/'+mainPlayClientPath};
}

async function serverFile(root:string,relative:string) {
  const file=await safeFile(root,relative), before=await fs.lstat(file);
  if(!before.isFile()||before.nlink!==1) throw Error('Main server file must have a single canonical path');
  const result=await hashFile(file);
  const after=await fs.lstat(file);
  if(before.ino!==after.ino||before.dev!==after.dev||before.size!==after.size||before.ctimeMs!==after.ctimeMs||after.nlink!==1) throw Error('Main server file changed during verification');
  return {file,...result};
}

async function verifyServer(location:MainPlayLocation, candidate:Candidate) {
  const root=path.join(location.skyMpRoot,'build','dist','server');
  const {server,manifest}=candidate.bundle;
  for(const [label,relative] of serverFiles) {
    const prefix=`main-7777:${label}-sha256=`;
    const pins=server.limitations.filter(pin=>pin.startsWith(prefix));
    if(pins.length!==1||pins[0]!==prefix+(await serverFile(root,relative)).sha256) throw Error('Signed main-server identity differs for '+label);
  }
  const settingsFile=await safeFile(root,'server-settings.json');
  if((await fs.stat(settingsFile)).size>1024*1024) throw Error('Main server settings exceed the size limit');
  const settingsBytes=await fs.readFile(settingsFile);
  const settingsHash='main-7777:settings-sha256='+createHash('sha256').update(settingsBytes).digest('hex');
  if(!server.limitations.includes(settingsHash)) throw Error('Main server settings changed during verification');
  const settings=JSON.parse(settingsBytes.toString('utf8')) as Record<string,unknown>;
  if(settings.listenHost!=='127.0.0.1'||settings.uiListenHost!=='127.0.0.1'||settings.port!==7777||settings.offlineMode!==true||settings.enableConsoleCommandsForAll!==false||settings.dataDir!=='data') throw Error('Main server endpoint or safety settings differ');
  if(settings.additionalServerSettings!==undefined&&(!Array.isArray(settings.additionalServerSettings)||settings.additionalServerSettings.length)) throw Error('Main server has unresolved settings overrides');
  if(typeof settings.gamemodePath!=='string') throw Error('Main server has no selected gameplay bundle');
  const gamemodePath=path.resolve(root,settings.gamemodePath);
  const gamemodeName=path.basename(gamemodePath);
  if(path.relative(path.join(location.skyMpRoot,'rp-gamemode','deployed'),path.dirname(gamemodePath))!==''||! /^[a-f0-9]{64}\.cjs$/.test(gamemodeName)) throw Error('Main server gameplay bundle path is not the verified deployment');
  const gamemode=await serverFile(location.skyMpRoot,'rp-gamemode/deployed/'+gamemodeName);
  if(gamemode.sha256!==gamemodeName.slice(0,64)) throw Error('Main server gameplay bundle differs from its deployment identity');
  if(!Array.isArray(settings.loadOrder)||settings.loadOrder.length!==server.plugins.length) throw Error('Main server load order differs');
  const signedPlugins=[...server.plugins].sort((a,b)=>a.order-b.order);
  const manifestPlugins=manifest.requiredPlugins.filter(p=>p.required&&p.role==='server-required');
  if(manifestPlugins.length!==signedPlugins.length) throw Error('Main pack and server plugin counts differ');
  for(const [order,plugin] of signedPlugins.entries()) {
    const absolute=settings.loadOrder[order];
    if(plugin.order!==order||plugin.light||!plugin.headerVerified||!plugin.required||plugin.role!=='server-required'||typeof absolute!=='string'||!path.isAbsolute(absolute)||path.basename(absolute).toLowerCase()!==plugin.filename.toLowerCase()) throw Error('Signed main-server plugin order is invalid');
    const declared=manifestPlugins.find(p=>p.order===order);
    if(!declared||declared.filename.toLowerCase()!==plugin.filename.toLowerCase()||declared.sha256!==plugin.sha256) throw Error('Main pack and server plugin identities differ');
    const actual=await serverFile(root,path.relative(root,absolute).split(path.sep).join('/'));
    if(actual.sha256!==plugin.sha256||actual.size!==plugin.size) throw Error('Main server plugin differs from signed profile: '+plugin.filename);
  }
}

/** The signed client translates these slots on the wire. File/dependency verification still runs. */
async function verifyClientPlugins(game:string, config:string, candidate:Candidate) {
  const input=await readOrderInputs(game,config);
  const current=await checkPlugins(game,[],input);
  if(current.source!=='configuration-derived'||current.issues.length) throw Error('Main client plugin order cannot be verified');
  const requirements=candidate.bundle.manifest.requiredPlugins.map(plugin=>plugin.role==='server-required'
    ? {...plugin,order:current.fullOrder.findIndex(file=>file.toLowerCase()===plugin.filename.toLowerCase())}
    : plugin);
  const checked=await checkPlugins(game,requirements,input);
  for(const plugin of requirements.filter(p=>p.required)) {
    const evidence=checked.plugins.find(p=>p.filename===plugin.filename);
    if(evidence?.status!=='verified') throw Error('Main client plugin is inactive or incompatible: '+plugin.filename);
    if((await hashFile(await safeFile(game,'Data/'+plugin.filename))).sha256!==plugin.sha256) throw Error('Main client plugin differs from signed pack: '+plugin.filename);
  }
}

export async function openMainPlay(location:MainPlayLocation, game:string, config:string) {
  const candidate=await loadMainPlayCandidate(location.candidateRoot);
  const {manifest}=candidate.bundle;
  if(lt(location.launcherVersion,manifest.minimumLauncherVersion)) throw Error('Local main Play requires a newer Launcher build');
  // Both signed schemas reject duplicate Windows paths. Their original casing
  // may differ between the pack and the installed Steam cohort export.
  const key=(file:string)=>file.toLowerCase();
  const runtimeFiles=new Map([...candidate.runtime.files,...candidate.runtime.managedFiles].map(file=>[key(file.path),file]));
  const allowed=manifest.files.filter(f=>f.distribution==='allowed');
  if(allowed.length!==payloadPaths.length||payloadPaths.some(p=>!allowed.some(file=>key(file.path)===key(p)))) throw Error('Signed payload list differs from the reviewed main Play scope');
  for(const file of manifest.files.filter(f=>f.required||f.distribution==='allowed')) {
    const runtime=runtimeFiles.get(key(file.path));
    if(!runtime||runtime.size!==file.size||runtime.sha256!==file.sha256) throw Error('Signed runtime and pack disagree for '+file.path);
  }
  const assets=new Map(allowed.map(file=>[key(file.path),file.package!.assetName]));
  const readPayload=async(relative:string)=>{
    const asset=assets.get(key(relative));
    return asset===undefined?undefined:candidate.readAsset(asset);
  };
  await verifyServer(location,candidate);
  await verifyClientPlugins(game,config,candidate);
  const legacyPrefix='main-7777:legacy-journal-sha256=';
  const legacyClaims=candidate.bundle.server.limitations.filter(line=>line.startsWith(legacyPrefix));
  const legacyDigest=legacyClaims[0]?.slice(legacyPrefix.length);
  if(legacyClaims.length!==1||!legacyDigest||! /^[a-f0-9]{64}$/.test(legacyDigest)) throw Error('Main Play legacy journal pin is missing or invalid');
  return {candidate,readPayload,legacyDigest};
}

export async function readMainPlayScanProfile(location:MainPlayLocation):Promise<Profile> {
  const {bundle}=await loadMainPlayCandidate(location.candidateRoot), manifest=bundle.manifest;
  if(lt(location.launcherVersion,manifest.minimumLauncherVersion)) throw Error('Local main Play requires a newer Launcher build');
  return {id:'main-play-'+manifest.packVersion,runtime:manifest.requiredSkyrimRuntime,skseVersion:manifest.requiredSKSEVersion,skseDll:'skse64_1_6_1170.dll',evidence:'Authenticated main server profile '+bundle.manifestHash,backupFiles:[],files:manifest.files.filter(f=>f.required).map(f=>({path:f.path,size:f.size,sha256:f.sha256,component:f.path===mainPlayClientPath?'client':f.path==='SkyrimSE.exe'||f.role==='native'?'game':/^skse64_/i.test(f.path)?'skse':f.role==='configuration'?'configuration':'client'}))};
}

const runFile=promisify(execFile);
export async function assertMainPlayListening(location:MainPlayLocation) {
  const command="$e=@(Get-NetUDPEndpoint -LocalPort 7777 -LocalAddress '127.0.0.1' -ErrorAction SilentlyContinue); if($e.Count -ne 1){exit 1}; $p=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$e[0].OwningProcess); if($p.Name -ine 'node.exe' -or -not $p.CommandLine){exit 1}; $p.CommandLine";
  let result;
  try{result=await runFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000,maxBuffer:32768});}
  catch{throw Error('Start the existing Frostveil server on 127.0.0.1:7777 before Play');}
  const entry=(await safeFile(location.skyMpRoot,'build/dist/server/dist_back/skymp5-server.js')).toLowerCase();
  const line=result.stdout.trim().toLowerCase();
  if(!line.endsWith(' "'+entry+'"')&&!line.endsWith(' '+entry)) throw Error('UDP 7777 does not belong to the verified Frostveil server entry');
}
