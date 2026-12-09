/** Opt-in diagnostics: no DOM, text, stack, body, query, console or cross-origin fetch capture. */
const pages = new Map([['/','/'],['/index.html','/'],...['learning','interview','sql','api','lab','live'].flatMap(x=>[['/'+x,'/'+x],['/'+x+'.html','/'+x]])]);
const words = new Set('api account me login logout register refresh lab-access users learning lessons homework courses topics groups members enrollments assignments runs practice works review review-queue options submit reviews submissions statistics students labs exercises visibility interviews sessions state history assessment time start reset finish stage live rooms events presence questions customer conversation media assets shell-access upload complete materials content hls retry archive restore'.split(' '));
const methods = new Set(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']);
export function telemetryPath(path) {
  if(pages.has(path))return pages.get(path);
  if(typeof path!=='string'||path.length>1024||/[?#\\\r\n]/.test(path))return '/api/:unknown';
  const parts=path.replace(/^\/+|\/+$/g,'').split('/');
  return parts[0]==='api'?'/'+parts.slice(0,10).map(p=>words.has(p)?p:':id').join('/'):'/:unknown';
}
export function traceIds(crypto) {
  const hex=size=>{const bytes=new Uint8Array(size);crypto.getRandomValues(bytes);if(!bytes.some(Boolean))bytes[0]=1;return [...bytes].map(x=>x.toString(16).padStart(2,'0')).join('');};
  const traceId=hex(16),spanId=hex(8);
  return {traceId,spanId,traceparent:`00-${traceId}-${spanId}-01`};
}
function errorType(value) {
  const name=value?.name;
  return name==='TypeError'?'type_error':name==='SyntaxError'?'syntax_error':name==='Error'?'error':'unknown';
}
export async function installTelemetry(win) {
  if(!['http:','https:'].includes(win.location.protocol)||!win.crypto?.getRandomValues||win.__analystTelemetryInstalled)return ()=>{};
  win.__analystTelemetryInstalled=true;
  const nativeFetch=win.fetch.bind(win);
  let config;
  try {const response=await nativeFetch('/api/telemetry/config',{credentials:'same-origin',cache:'no-store'});if(!response.ok)return ()=>{};config=await response.json();} catch{return ()=>{};}
  if(config.enabled!==true)return ()=>{};
  let events=[],sending=false,disposed=false;
  const add=event=>{if(disposed)return;events.push(event);if(events.length>50)events.shift();if(events.length>=10)void flush();};
  async function flush() {
    if(sending||!events.length||disposed)return;
    sending=true;const batch=events.splice(0,10);
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),2000);
    try {await nativeFetch('/api/telemetry/traces',{method:'POST',credentials:'same-origin',cache:'no-store',keepalive:true,signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({events:batch})});} catch { /* Diagnostics never retries a user operation. */ }
    finally {clearTimeout(timeout);sending=false;}
  }
  const clock=()=>Math.round(Date.now());
  const cleanIds=()=>{const {traceId,spanId}=traceIds(win.crypto);return {traceId,spanId};};
  const start=clock();
  add({kind:'navigation',path:telemetryPath(win.location.pathname),...cleanIds(),startMs:Math.max(start-120000,Math.round(win.performance?.timeOrigin||start)),endMs:start});
  const wrapped=async(input,init)=>{
    let url;
    try{url=new URL(typeof input==='string'||input instanceof URL?String(input):input.url,win.location.href);}catch{return nativeFetch(input,init);}
    if(init?.credentials==='omit'||url.origin!==win.location.origin||!url.pathname.startsWith('/api/')||url.pathname.startsWith('/api/telemetry/'))return nativeFetch(input,init);
    const method=String(init?.method||input?.method||'GET').toUpperCase();
    if(!methods.has(method))return nativeFetch(input,init);
    const ids=traceIds(win.crypto),path=telemetryPath(url.pathname),begin=clock();
    const headers=new Headers(init?.headers??input?.headers);
    headers.set('traceparent',ids.traceparent);
    const base={kind:'fetch',path,method,traceId:ids.traceId,spanId:ids.spanId,startMs:begin};
    try{
      const response=await nativeFetch(input,{...init,headers});
      add({...base,status:response.status,endMs:Math.max(begin,Math.min(begin+120000,clock())),...(response.status>=400?{errorType:'http'}:{})});
      return response;
    }catch(error){add({...base,status:0,endMs:Math.max(begin,Math.min(begin+120000,clock())),errorType:'network'});throw error;}
  };
  win.fetch=wrapped;
  const onError=event=>{const now=clock();add({kind:'error',path:telemetryPath(win.location.pathname),...cleanIds(),startMs:now,endMs:now,errorType:errorType(event.error??event.reason)});};
  win.addEventListener('error',onError);win.addEventListener('unhandledrejection',onError);win.addEventListener('pagehide',flush);
  const interval=win.setInterval(()=>void flush(),2000);
  return {flush,dispose(){disposed=true;events=[];win.clearInterval(interval);win.removeEventListener('error',onError);win.removeEventListener('unhandledrejection',onError);win.removeEventListener('pagehide',flush);if(win.fetch===wrapped)win.fetch=nativeFetch;}};
}
if(typeof window!=='undefined')void installTelemetry(window).catch(()=>{});
