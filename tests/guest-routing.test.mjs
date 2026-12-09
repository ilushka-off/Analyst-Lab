import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {parseGuestLiveUrl} from '../frontend/src/guest-live.js';
const id='11111111-1111-4111-8111-111111111111',cap='a'.repeat(43),fragment=`#live=${id}.candidate.${cap}`;
test('public live bootstrap reads capability only from the fragment and validates room/lab',()=>{
 assert.deepEqual(parseGuestLiveUrl(`http://localhost/live?lab=sql${fragment}`),{lab:'sql',id,token:cap,hash:fragment});
 assert.equal(parseGuestLiveUrl(`http://localhost/live?lab=sql&token=${cap}`),null);
 assert.equal(parseGuestLiveUrl(`http://localhost/live?lab=unknown${fragment}`),null);
 assert.equal(parseGuestLiveUrl('http://localhost/live?lab=sql#live=bad'),null);
});
test('old gated live URLs survive fragment-inheriting login redirects without placing capabilities in query',()=>{
 const href=`http://localhost/learning?returnTo=${encodeURIComponent('/sql.html?domain=bookstore')}${fragment}`;let replacement;
 const win={location:{href,replace:value=>{replacement=value;}}};
 vm.runInNewContext(readFileSync(new URL('../frontend/src/navigation-bootstrap.js',import.meta.url),'utf8'),{window:win,URL,Object});
 assert.equal(new URL(replacement).pathname,'/live');assert.equal(new URL(replacement).search,'?lab=sql');assert.equal(new URL(replacement).hash,fragment);
 assert.equal(new URL(replacement).search.includes(cap),false);
 assert.equal(win.AnalystNavigation.legacyLiveTarget(`http://localhost/learning?returnTo=https://evil.test/sql.html${fragment}`),null);
});
