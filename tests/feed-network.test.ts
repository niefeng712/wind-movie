import test from 'node:test';
import assert from 'node:assert/strict';
import { readSharedFeed } from '../src/services/feedNetwork';

const feed = {id:'s', name:'demo', type:'maccms' as const, url:'https://a.invalid/', enabled:true,
  useProxy:false, priority:1, backupUrls:['https://b.invalid/']};
const url = feed.url + '?ac=detail&pg=1';
const good = JSON.stringify({code:1,list:[{vod_id:7,vod_name:'demo'}]});

for (const [id, text] of ['{"code":0,"msg":"maintenance"}','{"list":[]}', '{"list":[null]}','not json'].entries()) {
  test('失败或空首页切换备用并记住成功线路 ' + id, async () => {
    const source = {...feed,id:String(id)};
    const calls:string[] = [];
    const read = async (u:string) => { calls.push(new URL(u).hostname); return u.startsWith(feed.url) ? text : good; };
    assert.equal((await readSharedFeed(source, url, undefined, read)).text, good);
    await readSharedFeed(source, url, undefined, read);
    assert.deepEqual(calls,['a.invalid','b.invalid','b.invalid']);
  });
}

test('正常搜索、筛选和末页为空都不重复请求', async () => {
  for (const params of ['wd=x','t=2','pg=5','year=2026']) {
    let n=0;
    await readSharedFeed(feed,feed.url+'?ac=detail&'+params,undefined,async () => { n++; return '{"list":[]}'; });
    assert.equal(n,1);
  }
});

test('两个视图共享请求，关闭一个不影响另一个', async () => {
  let calls=0;
  const read = async () => { calls++; return good; };
  const stop=new AbortController();
  const first=readSharedFeed(feed,url,stop.signal,read);
  const other=readSharedFeed(feed,url,undefined,read);
  stop.abort();
  await assert.rejects(first,{name:'AbortError'});
  assert.equal((await other).text,good);
  assert.equal(calls,1);
});

test('主接口挂起后错峰切换，取消未完成请求', async () => {
  let cancelled=false;
  const result=await readSharedFeed({...feed,id:'slow'},url,undefined,async (u,signal)=>{
    if(!u.startsWith(feed.url)) return good;
    return new Promise<string>((_,reject)=>signal.addEventListener('abort',()=>{ cancelled=true; reject(new Error()); }));
  });
  assert.match(result.endpoint,/备用1/);
  assert.ok(cancelled);
});
