import { isAccountRole } from './role-permissions.js';

/** Account access tokens live only in this module's memory. Cookie refresh is explicit. */
const ACCESS=/^al_access_[A-Za-z0-9_-]{43}$/;
const CAP=/^Bearer ([A-Za-z0-9_-]{43})$/;
const MUTATIONS=new Set(['POST','PUT','PATCH','DELETE']);
const SESSION=new Set(['/api/account/login','/api/account/register','/api/account/logout']);
const key=user=>user?`${user.id}:${user.role}`:'';
export class AuthTransportError extends Error {
  constructor(status,code,message){super(message);this.status=status;this.body={code,error:message};}
}
const changed=()=>new AuthTransportError(409,'AUTH_ACTOR_CHANGED','Учётная запись изменилась. Текст сохранён; проверьте текущий вход и повторите действие.');

export function createAuthTransport({fetcher,now=()=>Date.now(),onChange=()=>{},channel=null,sessionLock=null,origin=()=>globalThis.location?.origin||'http://localhost'}={}) {
  let token='',expires=0,user=null,anonymous=false,epoch=0,refreshing=null,blocked=false,queue=Promise.resolve();
  const responseActors=new WeakMap();
  const raw=fetcher||((input,init)=>globalThis.fetch(input,init));
  function notify(broadcast=false,local=true){if(local)queueMicrotask(()=>onChange());if(broadcast)try{channel?.postMessage({type:'changed'});}catch{}}
  function forget({broadcast=false}={}){const previous=key(user);token='';expires=0;user=null;anonymous=true;blocked=false;epoch++;notify(broadcast,!!previous);}
  function accept(dto,{broadcast=false}={}) {
    if(!dto||!ACCESS.test(dto.accessToken)||dto.tokenType!=='Bearer'||!Number.isInteger(dto.expiresIn)||dto.expiresIn<1||dto.expiresIn>900||!dto.user||!isAccountRole(dto.user.role)||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(dto.user.id))throw new AuthTransportError(502,'AUTH_INVALID_RESPONSE','Не удалось подтвердить вход. Повторите действие.');
    const previous=key(user),next=key(dto.user);
    if(previous&&previous!==next){blocked=true;epoch++;}
    token=dto.accessToken;expires=now()+dto.expiresIn*1000;user=dto.user;anonymous=false;
    if(previous!==next||broadcast)notify(broadcast,!!previous&&previous!==next);
  }
  function receiveNotice(event){if(event?.data?.type!=='changed')return;token='';expires=0;anonymous=false;blocked=true;epoch++;notify();}
  if(channel)channel.onmessage=receiveNotice;
  async function refresh(force=false) {
    if(!force&&token&&expires-now()>30000)return user;
    if(!force&&anonymous)throw new AuthTransportError(401,'AUTH_REQUIRED','Войдите в учётную запись.');
    if(refreshing)return refreshing;
    const generation=epoch;
    const pending=(async()=>{
      const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),5000);
      try {
      const response=await raw('/api/account/refresh',{method:'POST',credentials:'same-origin',cache:'no-store',signal:controller.signal,headers:{'Content-Type':'application/json'},body:'{}'});
      if(generation!==epoch)throw changed();
      if(response.status===401){forget();throw new AuthTransportError(401,'AUTH_REQUIRED','Войдите в учётную запись.');}
      if(!response.ok)throw new AuthTransportError(response.status,'AUTH_REFRESH_FAILED','Не удалось обновить вход. Текущий ввод сохранён; повторите позже.');
      const dto=await response.json();
      if(generation!==epoch)throw changed();
      accept(dto);return user;
      } finally {clearTimeout(timeout);}
    })();
    refreshing=pending;
    try{return await pending;}finally{if(refreshing===pending)refreshing=null;}
  }
  function serialized(work) {
    const run=()=>sessionLock?sessionLock(work):work();
    const pending=queue.then(run,run);queue=pending.catch(()=>{});return pending;
  }
  async function request(input,init={},attempt=0,entry=null,expectedActorId=null) {
    const url=new URL(typeof input==='string'||input instanceof URL?String(input):input.url,origin());
    if(url.origin!==origin()||!url.pathname.startsWith('/api/')||url.pathname.startsWith('/api/telemetry/')||url.pathname==='/api/account/lab-access')return raw(input,init);
    const path=url.pathname,method=String(init.method||input?.method||'GET').toUpperCase(),write=MUTATIONS.has(method);
    const intent=entry||{actor:key(user),epoch};
    if(SESSION.has(path)&&method==='POST'&&!entry)return serialized(()=>request(input,init,attempt,intent,expectedActorId));
    if((path==='/api/account/login'||path==='/api/account/register')&&method==='POST'){
      const headers=new Headers(init.headers??input?.headers);headers.delete('Authorization');
      const response=await raw(input,{...init,headers});
      if(response.ok){const dto=await response.clone().json();epoch++;accept(dto,{broadcast:true});}
      return response;
    }
    if(path==='/api/account/refresh')return raw(input,init);
    if(path==='/api/account/logout'&&method==='POST'){
      // Session control must still clear an expired cookie. A network failure is never success.
      if(blocked||expectedActorId&&user?.id&&expectedActorId!==user.id||intent.actor&&key(user)&&intent.actor!==key(user)||intent.actor&&intent.epoch!==epoch)throw changed();
      const headers=new Headers(init.headers??input?.headers);
      if(token&&expires>now())headers.set('Authorization','Bearer '+token);else headers.delete('Authorization');
      const sentEpoch=epoch;
      const response=await raw(input,{...init,headers});
      if((response.ok||response.status===401)&&sentEpoch===epoch)forget({broadcast:true});
      return response;
    }
    const headers=new Headers(init.headers??input?.headers),cap=CAP.exec(headers.get('Authorization')||'')?.[1];
    if(!token||expires-now()<=30000){
      try{await refresh();}catch(error){if(!cap||error.status!==401)throw error;}
    }
    if(write&&(blocked||(expectedActorId&&expectedActorId!==user?.id)||(intent.actor&&intent.actor!==key(user))||intent.epoch!==epoch&&intent.actor))throw changed();
    const account=token&&expires>now();
    if(account){
      headers.set('Authorization','Bearer '+token);
      if(cap)headers.set(path.startsWith('/api/live/')?'X-Live-Access':'X-Interview-Access',cap);
    }else if(!cap)throw new AuthTransportError(401,'AUTH_REQUIRED','Войдите в учётную запись.');
    const sentEpoch=epoch,sentActor=key(user),sentActorId=account?user?.id:null;
    const response=await raw(input,{...init,headers});
    if(sentEpoch!==epoch)throw changed();
    if(response.status===401&&account&&attempt===0){
      token='';expires=0;
      await refresh(true);
      if(sentEpoch!==epoch||sentActor!==key(user)||blocked)throw changed();
      return request(input,init,1,intent,expectedActorId);
    }
    responseActors.set(response,sentActorId);
    return response;
  }
  async function account({force=false,signal}={}) {
    try{
      if(force)await refresh(true);
      const readEpoch=epoch;
      const response=await request('/api/account/me',{credentials:'same-origin',cache:'no-store',signal});
      if(signal?.aborted)throw new DOMException('Проверка отменена.','AbortError');
      if(readEpoch!==epoch)throw changed();
      if(!response.ok)throw new AuthTransportError(response.status,'AUTH_CHECK_FAILED','Не удалось проверить вход.');
      const value=await response.json();
      if(signal?.aborted)throw new DOMException('Проверка отменена.','AbortError');
      if(readEpoch!==epoch)throw changed();
      return value;
    }catch(error){if(error.status===401)return {user:null};throw error;}
  }
  return {fetch:(input,init,metadata={})=>request(input,init,0,null,metadata.expectedActorId),account,refresh,forget,
    responseActor:response=>responseActors.get(response),
    acknowledge(nextUser){if(key(nextUser)===key(user))blocked=false;},
    notice:receiveNotice,
    dispose(){channel?.close?.();}};
}

let channel=null;
if(typeof window!=='undefined'&&typeof BroadcastChannel!=='undefined')try{channel=new BroadcastChannel('analyst.auth-notices.v1');}catch{}
const transport=createAuthTransport({channel,
  onChange:()=>{if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent('analyst:auth-change'));},
  sessionLock:typeof navigator!=='undefined'&&navigator.locks?.request?work=>navigator.locks.request('analyst.auth-session.v1',work):null});
export const authFetch=(input,init,metadata)=>transport.fetch(input,init,metadata);
export const authResponseActor=response=>transport.responseActor(response);
export const bootstrapAccount=options=>transport.account(options);
export const acknowledgeAccount=user=>transport.acknowledge(user);
