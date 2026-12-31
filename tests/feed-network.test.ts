import test from 'node:test';
import assert from 'node:assert/strict';
import { readSharedFeed } from '../src/services/feedNetwork';
import { parseSourceImportDetailed, probeVodSource } from '../src/services/vodAdapter';

const feed = {id:'s', name:'demo', type:'maccms' as const, url:'https://a.invalid/', enabled:true,
  useProxy:false, priority:1, backupUrls:['https://b.invalid/']};
const url = feed.url + '?ac=detail&pg=1';
const good = JSON.stringify({code:1,list:[{vod_id:7,vod_name:'demo'}]});

test('JSON 片单只从接口链接导入，不接受错误、空片单或无关列表', () => {
  const address = 'https://new.invalid/api?key=example';
  assert.throws(() => parseSourceImportDetailed(good), /接口地址/);
  for (const body of ['{"code":403,"list":[]}', '{"list":[]}', '{"list":[{"name":"example","url":"https://example.invalid/"}]}']) {
    assert.throws(() => parseSourceImportDetailed(body, address));
  }
  const imported = parseSourceImportDetailed(good, address).sources;
  assert.equal(imported.length, 1);
  assert.equal(imported[0].url, address);
  assert.equal(imported[0].type, 'maccms');
});

test('导入新源后自动测速可切换到自带的 HTTPS 备用，不转发主站的密钥', async t => {
  const original = { name: 'new', url: 'https://new.invalid/api?key=private',
    backupUrls: ['https://backup.invalid/vod?key=second'] };
  const [source] = parseSourceImportDetailed(JSON.stringify({ sources: [original] })).sources;
  const calls: string[][] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async (cmd: string, args: { url: string; apiRoute: string }) => {
      if (cmd !== 'native_fetch_text') return;
      calls.push([args.apiRoute, args.url]);
      return calls.length === 1 ? '{"code":0}' : good;
    } },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  assert.equal((await probeVodSource(source)).endpoint, '备用1 · backup.invalid');
  assert.deepEqual(calls, [
    ['auto', original.url + '&ac=detail&pg=1'],
    ['auto', original.backupUrls[0] + '&ac=detail&pg=1'],
  ]);
});

test('重新导入保留线路选择，只接受最多两个不同的 HTTPS 备用', () => {
  const backupUrls = [null, feed.url, 'http://bad.invalid/', 'https://user:pw@bad.invalid/',
    'invalid', ...feed.backupUrls, ...feed.backupUrls, 'https://c.invalid/', 'https://d.invalid/'];
  for (const apiRoute of ['direct', 'system', 'auto', 'unknown']) {
    const [source] = parseSourceImportDetailed(JSON.stringify([{ ...feed, apiRoute, backupUrls }])).sources;
    assert.deepEqual(source.backupUrls, ['https://b.invalid/', 'https://c.invalid/']);
    assert.equal(source.apiRoute ?? 'auto', apiRoute === 'unknown' ? 'auto' : apiRoute);
  }
});

const baofeng = { ...feed, id: 'bf', backupUrls: undefined,
  url: 'https://bfzyapi.com/api.php/provide/vod/at/json/' };
const maotai = { ...feed, id: 'mt', backupUrls: undefined,
  url: 'https://caiji.maotaizy.cc/api.php/provide/vod/' };

test('暴风原接口断线后使用官方同源片库，详情沿用影片 ID', async () => {
  const calls: string[] = [];
  const read = async (u: string) => {
    calls.push(u);
    if (u.startsWith(baofeng.url)) throw new Error('连接被重置');
    return good;
  };
  const home = baofeng.url + '?ac=detail&pg=1';
  const result = await readSharedFeed(baofeng, home, undefined, read);
  assert.equal(result.endpoint, '备用1 · apibfzy.com');
  await readSharedFeed(baofeng, baofeng.url + '?ac=detail&ids=7', undefined, read);
  assert.deepEqual(calls, [
    home,
    'https://apibfzy.com/api.php/provide/vod/?ac=detail&pg=1',
    'https://apibfzy.com/api.php/provide/vod/?ac=detail&ids=7',
  ]);
});

test('茅台原接口和首个备用不可用时切换到第二个官网，并复用成功线路', async () => {
  const calls: string[] = [];
  const read = async (u: string) => {
    calls.push(u);
    if (u.startsWith(maotai.url)) throw new Error('连接超时');
    if (new URL(u).hostname === 'maotaiziyuan.com') return '{"code":0}';
    return good;
  };
  const home = maotai.url + '?ac=detail&pg=1';
  const result = await readSharedFeed(maotai, home, undefined, read);
  assert.equal(result.endpoint, '备用2 · maotaizy.com');
  await readSharedFeed(maotai, maotai.url + '?ac=detail&ids=7', undefined, read);
  assert.deepEqual(calls, [
    home,
    'https://maotaiziyuan.com/api.php/provide/vod/?ac=detail&pg=1',
    'https://maotaizy.com/api.php/provide/vod/?ac=detail&pg=1',
    'https://maotaizy.com/api.php/provide/vod/?ac=detail&ids=7',
  ]);
});

test('官方备用仅用于未自定义备用的公开接口', async () => {
  for (const original of [baofeng, maotai]) {
    const host = new URL(original.url).hostname;
    for (const source of [
      { ...original, url: original.url + '?key=private' },
      { ...original, url: original.url.replace(host, host + '.example.org') },
      { ...original, url: original.url + 'from/custom/' },
      { ...original, backupUrls: feed.backupUrls },
    ]) {
      const calls: string[] = [];
      await assert.rejects(readSharedFeed(source, source.url, undefined, async u => {
        calls.push(u);
        throw new Error('offline');
      }), /offline/);
      assert.deepEqual(calls, [source.url, ...(source.backupUrls ?? [])]);
    }
  }
});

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
