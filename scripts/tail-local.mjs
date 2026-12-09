/** Read-only, bounded live view of this installation's private service logs. */
import { readFileSync, existsSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = name => existsSync(name) ? JSON.parse(readFileSync(name,'utf8')) : null;

export function secretValues(value, key = '', out = new Set()) {
  if (typeof value === 'string' && value.length >= 6 && /password|secret|token|(?:access_)?key|database_url|redis_url/i.test(key)) {
    out.add(value);
    try { const u = new URL(value); if (u.password) out.add(decodeURIComponent(u.password)); } catch {}
  } else if (Array.isArray(value)) value.forEach(v => secretValues(v,key,out));
  else if (value && typeof value === 'object') Object.entries(value).forEach(([k,v])=>secretValues(v,k,out));
  return [...out].sort((a,b)=>b.length-a.length);
}
export function redact(line, secrets = []) {
  let value = String(line).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'');
  for (const secret of secrets) value = value.split(secret).join('[redacted]');
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@')
    .replace(/((?:authorization|password|secret|token|analyst_session)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi,'$1[redacted]');
}
export function logMap(projectRoot = root) {
  const p = json(path.join(projectRoot,'.local/installation.json'));
  if (!p) throw new Error('No initialized installation here; run setup:local first.');
  const data = p.data_directory, runtime = path.join(projectRoot,'.local/runtime');
  return {
    launcher:[path.join(runtime,'launcher.log')], api:[path.join(runtime,'api.log')], worker:[path.join(runtime,'worker.log')], nginx:[path.join(runtime,'nginx.log')],
    postgres:[path.join(data,'postgres/postgres.log')], redis:[path.join(data,'redis/redis.log')], minio:[path.join(data,'minio/minio.log')],
    clamav:[path.join(data,'clamav/clamd.log'),path.join(data,'clamav/clamd-process.log')], freshclam:[path.join(data,'clamav/freshclam.log')],
    updater:[path.join(data,'clamav/updater-process.log'),path.join(data,'clamav/updater-state.json')],
    model:p.model_log_path ? [p.model_log_path] : [path.join(data,'ollama/server.log')]
  };
}
function readRange(file,start,end) {
  const fd=openSync(file,'r');try { const data=Buffer.alloc(Math.min(end-start,131072));const n=readSync(fd,data,0,data.length,start);return data.subarray(0,n); } finally { closeSync(fd); }
}
export function main(args=process.argv.slice(2)) {
  let service='all',once=false,list=false,lines=20;
  for(let i=0;i<args.length;i++) {
    if(args[i]==='--once')once=true;
    else if(args[i]==='--list')list=true;
    else if(args[i]==='--lines'){lines=Number(args[++i]);if(!Number.isInteger(lines)||lines<0||lines>500)throw new Error('--lines must be 0..500');}
    else if(!args[i].startsWith('-'))service=args[i];
    else throw new Error('Usage: npm run logs -- [all|service] [--once|--list] [--lines 20]');
  }
  const map=logMap(),selected=service==='all'?Object.entries(map):[[service,map[service]]];
  if(selected.some(([,files])=>!files))throw new Error('Unknown service. Use all, '+Object.keys(map).join(', '));
  if(list){for(const [name,files] of selected)for(const file of files)console.log(`${name}: ${file}${existsSync(file)?'':' (waiting for file)'}`);return;}
  const config={services:json(path.join(root,'.local/services.json')),media:json(path.join(root,'.local/media-services.json')),demo:json(path.join(root,'.local/demo-credentials.json'))};
  const secrets=secretValues(config);const states=[];
  const emit=(name,text)=>{for(const line of text.split('\n'))if(line)process.stdout.write(`[${name}] ${redact(line,secrets)}\n`);};
  for(const [name,files] of selected)for(const file of files){
    const state={name,file,position:0,inode:null,pending:'',discarding:false,decoder:new StringDecoder('utf8')};states.push(state);
    if(existsSync(file)){
      const s=statSync(file);state.position=s.size;state.inode=s.ino;
      state.discarding=s.size>0&&readRange(file,s.size-1,s.size)[0]!==10;
      if(lines){
        const start=Math.max(0,s.size-131072);let text=readRange(file,start,s.size).toString('utf8');
        if(start>0){const boundary=text.indexOf('\n');text=boundary<0?'':text.slice(boundary+1);}
        const ending=text.lastIndexOf('\n');
        if(ending>=0)emit(name,text.slice(0,ending).split('\n').filter(Boolean).slice(-lines).join('\n'));
      }
    }
    else console.log(`[${name}] waiting for ${file}`);
  }
  if(once)return;
  console.log('Following local logs; Ctrl+C stops the viewer only.');
  const timer=setInterval(()=>{
    for(const state of states)try{
      if(!existsSync(state.file))continue;const s=statSync(state.file);
      if(state.inode!==s.ino||s.size<state.position){state.position=0;state.inode=s.ino;state.pending='';state.discarding=false;state.decoder=new StringDecoder('utf8');}
      if(s.size>state.position){
        const end=Math.min(s.size,state.position+65536);let text=state.decoder.write(readRange(state.file,state.position,end));state.position=end;
        if(state.discarding){const boundary=text.indexOf('\n');if(boundary<0)continue;text=text.slice(boundary+1);state.discarding=false;}
        const parts=(state.pending+text).split('\n');state.pending=parts.pop();emit(state.name,parts.join('\n'));
        if(state.pending.length>131072){emit(state.name,'[oversized log line omitted]');state.pending='';state.discarding=true;}
      }
    }catch{process.stderr.write(`[${state.name}] file temporarily unavailable\n`);}
  },500);
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>clearInterval(timer));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))try{main();}catch(error){console.error(error.message);process.exitCode=1;}
