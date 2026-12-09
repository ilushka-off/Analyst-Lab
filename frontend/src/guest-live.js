import { apiRequest } from './interview-client.js';

export function parseGuestLiveUrl(href) {
  const url=new URL(href),lab=url.searchParams.get('lab');
  const match=/^#live=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(candidate|observer)\.([A-Za-z0-9_-]{43})$/i.exec(url.hash);
  if(!['er','sql','api'].includes(lab)||!match)return null;
  return {lab,id:match[1].toLowerCase(),token:match[3],hash:url.hash};
}
export async function connectGuestLive(win=window) {
  const value=parseGuestLiveUrl(win.location.href);
  if(!value)throw new Error('invalid_link');
  const grant=await apiRequest('/api/live/rooms/'+value.id+'/shell-access',{token:value.token,method:'POST',body:{lab:value.lab}});
  const expected='/guest-live/'+value.id+'/'+value.lab;
  if(grant.url!==expected)throw new Error('invalid_grant');
  const target=new URL(expected,win.location.origin);target.hash=value.hash;
  win.location.replace(target.href);
}
if(typeof window!=='undefined') {
  document.getElementById('liveRetry')?.addEventListener('click',()=>location.reload());
  void connectGuestLive().catch(()=>{document.getElementById('liveBootstrapStatus').textContent='Не удалось открыть совместную работу. Проверьте полную ссылку. Интервьюеру нужно войти в Analyst Lab; после входа повторите подключение в этой вкладке.';});
}
