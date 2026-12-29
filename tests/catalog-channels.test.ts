import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as vod from '../src/services/vodAdapter';

const names = '电影片 动作片 喜剧片 恐怖片 科幻片 爱情片 剧情片 战争片 纪录片 理论片 连续剧 国产剧 欧美剧 香港剧 韩国剧 台湾剧 日本剧 海外剧 泰国剧 动漫片 国产动漫 日韩动漫 欧美动漫 港台动漫 海外动漫 综艺片 大陆综艺 港台综艺 日韩综艺 欧美综艺 动画片 电影解说 预告片 体育赛事 足球 篮球 网球 斯诺克 短剧大全 重生民国 穿越年代 现代言情 反转爽文 女恋总裁 闪婚离婚 都市脑洞 古装仙侠 AI漫剧'.split(' ');
// Deliberately unrelated to the station's IDs.
const cats = names.map((name, i) => ({ name, id: String(701 + i) }));
const groups = {
  电影: '电影片 动作片 喜剧片 恐怖片 科幻片 爱情片 剧情片 战争片 理论片 动画片',
  剧集: '连续剧 国产剧 欧美剧 香港剧 韩国剧 台湾剧 日本剧 海外剧 泰国剧',
  动漫: '动漫片 国产动漫 日韩动漫 欧美动漫 港台动漫 海外动漫 动画片 AI漫剧',
  综艺: '综艺片 大陆综艺 港台综艺 日韩综艺 欧美综艺',
  纪录片: '纪录片',
  短剧: '短剧大全 重生民国 穿越年代 现代言情 反转爽文 女恋总裁 闪婚离婚 都市脑洞 古装仙侠 AI漫剧',
  体育: '体育赛事 足球 篮球 网球 斯诺克',
};
const source = {id:'one', name:'测试', type:'maccms' as const, enabled:true,
  url:'https://one.invalid/api.php/provide/vod/', priority:1, useProxy:false};
const all = {channel:'全部', genre:'全部', region:'全部', year:'全部', language:'全部'};
function mock(t: TestContext, read: (query:URLSearchParams, host:string) => Promise<unknown>) {
  vod.clearCatalogPageCache();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable:true, value:{__TAURI_INTERNALS__:{
    invoke: async (_:string, {url}:{url:string}) => {
      const u = new URL(url);
      return JSON.stringify(await read(u.searchParams, u.hostname));
    },
  }}});
  t.after(() => {
    vod.clearCatalogPageCache();
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  });
}
const list = {class: cats.map(c => ({type_name:c.name, type_id:c.id})), list:[]};
function details(id:string, page:number, count=2, year='2026') {
  const type_name = cats.find(c => c.id === id)?.name || '国产剧';
  return {page, total:count, pagecount:count, list: page > count ? [] : [{
    vod_name:type_name + page, vod_id:id + '-' + page, type_name, vod_year:year,
    vod_area:'大陆', vod_lang:'国语', vod_class:'动作',
  }]};
}

test('全频道匹配完整分类，父类有自己的影片，解说和预告不混入电影', () => {
  assert.deepEqual(vod.findMatchingTypeIds(cats, '全部'), []);
  for (const [channel, group] of Object.entries(groups)) {
    const ids = vod.findMatchingTypeIds(cats, channel);
    assert.deepEqual(cats.filter(c=>ids.includes(c.id)).map(c=>c.name), group.split(' '), channel);
  }
  assert.deepEqual(vod.findMatchingTypeIds(cats,'电影','动作'), ['702']);
  assert.deepEqual(vod.findMatchingTypeIds(cats,'剧集','动作'), vod.findMatchingTypeIds(cats,'剧集'));
});

test('逐类请求，慢分类返回前先显示结果，翻页跳过结束的分类', async t => {
  const calls:string[] = [];
  let active=0, high=0;
  let release!:()=>void;
  const slow = new Promise<void>(resolve=>release=resolve);
  mock(t, async q => {
    if (q.get('ac') === 'list') return list;
    const id = q.get('t')!;
    const page = Number(q.get('pg'));
    calls.push(id + ':' + page);
    high = Math.max(high, ++active);
    if (id === '711') await slow;
    await new Promise(r=>setTimeout(r, 3));
    active--;
    return details(id, page, id === '711' ? 1 : 2);
  });
  let preview = 0;
  const result = vod.fetchAggregatedMacCmsCatalog([source], 1, undefined, {
    channel:'剧集', onPartialResult:r=>preview=r.items.length,
  });
  await new Promise(r=>setTimeout(r, 90));
  const early = preview;
  release();
  const front = await result;
  assert.ok(early > 0 && early < 9);
  assert.ok(high <= 4);
  assert.equal(front.items.length, 9);
  assert.equal(front.total, 17);
  assert.equal(front.pageCount, 2);
  const back = await vod.fetchAggregatedMacCmsCatalog([source], 2, undefined, {channel:'剧集'});
  assert.equal(back.items.length, 8);
  assert.ok(!calls.includes('711:2'));
  assert.equal(new Set([...front.items,...back.items].map(m=>m.id)).size,17);
});

test('年份、地区、语言和类型叠加时保留剧集频道、后排分类和下一页服务端参数', async t => {
  const calls:URLSearchParams[] = [];
  mock(t, async q => {
    if (q.get('ac') === 'list') return list;
    calls.push(q);
    return details(q.get('t')!, Number(q.get('pg')), 4, q.get('year') ?? '2026');
  });
  const filters={...all, channel:'剧集',genre:'动作',year:'2004',region:'中国大陆',language:'国语'};
  const a = await vod.scanCatalogWithFilters([source],filters,{targetCount:1});
  const b = await vod.scanCatalogWithFilters([source],filters,{targetCount:1,startPage:a.nextPage});
  assert.equal(a.items.length,9);
  assert.equal(b.items.length,9);
  assert.ok(b.items.some(i=>i.category==='泰国剧'));
  assert.ok(calls.every(q => q.get('year')==='2004' && q.get('t')!=='702'));
});

test('无分类的源从混合页补齐，显式选择原始分类仅在该分类内筛选', async t => {
  mock(t, async q => {
    if (q.get('ac')==='list') return {list:[]};
    const pg = Number(q.get('pg'));
    return details(q.get('t') || (pg===1 ? '702':'748'), pg, 4);
  });
  const res = await vod.scanCatalogWithFilters([source],{...all,channel:'短剧'},{targetCount:3});
  assert.equal(res.items.length,3);
  const explicit = await vod.scanCatalogWithFilters([source],{...all,genre:'动作'},{explicitTypeId:'748'});
  assert.ok(explicit.items.every(i=>i.category==='AI漫剧'));
  assert.equal(explicit.items.length,4);
});

test('切换频道后停止未开始的请求，旧结果不再更新片单', async t => {
  let calls = 0;
  const controller = new AbortController();
  mock(t, async q => {
    if (q.get('ac') === 'list') return list;
    calls++;
    return details(q.get('t')!, 1);
  });
  let previews = 0;
  const task = vod.fetchAggregatedMacCmsCatalog([source], 1, controller.signal, {
    channel:'短剧', onPartialResult: () => { previews++; controller.abort(); },
  });
  await assert.rejects(task, {name:'AbortError'});
  assert.equal(previews, 1);
  assert.ok(calls <= 4);
});

test('多源混合分类按同一步长翻页，慢源的分类索引不会挡住快源', async t => {
  const other = { ...source, id:'other', url:'https://other.invalid/api.php/provide/vod/' };
  let release!:()=>void;
  const slow = new Promise<void>(resolve => release = resolve);
  const pages:string[] = [];
  mock(t, async (q, host) => {
    if (q.get('ac') === 'list') {
      if (host==='other.invalid') { await slow; return {list:[]}; }
      return list;
    }
    const pg = Number(q.get('pg'));
    if (q.get('t')==='719') pages.push(String(pg));
    return details(q.get('t') || '712', pg, 4);
  });
  let early = false;
  const task = vod.scanCatalogWithFilters([source, other], {...all, channel:'剧集'}, {
    targetCount: 100, onProgress(info) {
      if (info.items.length && info.items.every(item=>item.sourceId===source.id)) early = true;
      release();
    },
  });
  const safety = setTimeout(release, 1500);
  const res = await task;
  clearTimeout(safety);
  assert.ok(early);
  assert.equal(res.exhausted, true);
  assert.deepEqual(pages,['1','2','3','4']);
});

test('不支持地区或语言提示参数的接口退回普通分类，在本地严格筛选并记住兼容性', async t => {
  const calls:URLSearchParams[] = [];
  mock(t, async q => {
    if (q.get('ac')==='list') return list;
    calls.push(q);
    if(q.has('area') || q.has('lang')) throw new Error('HTTP 403');
    const result=details(q.get('t')!,Number(q.get('pg')),4);
    result.list.push({...result.list[0],vod_id:'foreign-'+q.get('pg'),vod_name:'Other',vod_area:'美国',vod_lang:'英语'});
    return result;
  });
  const filters={...all,region:'中国大陆',language:'国语'};
  const a=await vod.scanCatalogWithFilters([source],filters,{targetCount:1,pagesPerSourcePerRound:1});
  const b=await vod.scanCatalogWithFilters([source],filters,{targetCount:1,pagesPerSourcePerRound:1,startPage:a.nextPage});
  assert.equal(a.items.length,1);
  assert.equal(b.items.length,1);
  assert.ok([...a.items,...b.items].every(i=>i.region==='大陆'&&i.language==='国语'));
  assert.equal(calls.filter(q=>q.has('area')).length,1,'后续页不反复提交已确认不支持的提示');
  assert.ok(calls.some(q=>q.get('pg')==='2'&&!q.has('area')));
  vod.clearCatalogPageCache();
  await vod.scanCatalogWithFilters([source],{...all,language:'国语'},{targetCount:1,pagesPerSourcePerRound:1});
  assert.equal(calls.filter(q=>q.has('lang')).length,1);
});

test('普通分类也返回403时保留连接失败，不把源不可用当作参数不支持', async t => {
  mock(t, async q => {
    if(q.get('ac')==='list') return list;
    throw new Error('HTTP 403');
  });
  await assert.rejects(vod.scanCatalogWithFilters([source],{...all,region:'中国大陆'}),/403/);
});
