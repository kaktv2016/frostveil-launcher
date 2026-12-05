import {setTimeout as delay} from 'node:timers/promises';
import {API} from './policy';
export class HttpFailure extends Error{
 constructor(readonly status:number,endpoint?:string){
  const message=status===404?'GitHub release/asset not found (404)':status===403||status===429?'GitHub access or rate limit ('+status+')':'Distribution HTTP failure ('+status+')';
  super(endpoint?message+' at '+endpoint:message);
 }
}
/** Trusted main-only capability. Production requests have no bearer token/cookie and never auto-follow redirects. */
export class DistributionTransport {
 private constructor(readonly base:string,readonly testOnly:boolean,private timeoutMs:number){}
 static github(){return new DistributionTransport(API,false,15000);}
 static loopback(origin:string,mode:string,timeoutMs=15000){const u=new URL(origin);if(mode!=='sandbox-test'||u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Loopback transport is sandbox-test only');return new DistributionTransport(u.origin+'/repos/kaktv2016/frostveil-distribution',true,timeoutMs);}
 private allowed(url:URL,initial=false){const base=new URL(this.base);if(url.username||url.password||url.hash)throw Error('Unauthorized credential/fragment');if(url.origin===base.origin&&(url.pathname.startsWith(base.pathname+'/releases/')&&!url.search||url.pathname===base.pathname+'/releases'&&(!url.search||url.search==='?per_page=100'))&&!/%|\\/.test(url.pathname))return;if(!initial&&!this.testOnly&&url.protocol==='https:'&&!url.port&&['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(url.hostname)&&/^\/github-production-release-asset\/\d+\/[a-f0-9-]{36}$/.test(url.pathname))return;throw Error('Unauthorized distribution redirect/source');}
 async request(suffix:string,signal?:AbortSignal,headers:Record<string,string>={}){if(!/^\/releases\/(latest|tags\/(?:test-)?pack-v[0-9A-Za-z.+-]+|assets\/[1-9]\d*|\?per_page=100)$/.test(suffix)&&suffix!=='/releases'&&suffix!=='/releases?per_page=100')throw Error('Invalid fixed distribution endpoint');let url=new URL(this.base+suffix);this.allowed(url,true);const combined=AbortSignal.any([AbortSignal.timeout(this.timeoutMs),...(signal?[signal]:[])]);for(let redirects=0;;redirects++){const response=await fetch(url,{signal:combined,redirect:'manual',credentials:'omit',headers:{'User-Agent':'Frostveil-Distribution','Accept':suffix.includes('/assets/')?'application/octet-stream':'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Accept-Encoding':'identity',...headers}});if([301,302,303,307,308].includes(response.status)){const location=response.headers.get('location');await response.body?.cancel();if(!location||redirects>=2)throw Error('Distribution redirect limit exceeded');url=new URL(location,url);this.allowed(url);continue;}return response;}}
 async json(suffix:string,signal?:AbortSignal,max=6*1024*1024,expectedSize?:number){
  let response=await this.request(suffix,signal);
  for(const backoff of [300,900]){
   if(![502,503,504].includes(response.status))break;
   await response.body?.cancel();
   await delay(backoff,undefined,{signal});
   response=await this.request(suffix,signal);
  }
  if(response.status!==200){await response.body?.cancel();throw new HttpFailure(response.status,suffix);}
  if(!response.body)throw Error('Empty metadata response');
  const parts:Uint8Array[]=[],reader=response.body.getReader();
  let bytes=0;
  try{
   for(;;){
    const chunk=await reader.read();
    if(chunk.done)break;
    bytes+=chunk.value.length;
    if(bytes>max)throw Error('Distribution metadata size limit');
    parts.push(chunk.value);
   }
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  if(expectedSize!==undefined&&bytes!==expectedSize)throw Error('Metadata declared size mismatch');
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
 }
}
