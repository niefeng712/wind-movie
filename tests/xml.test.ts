import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchRemoteCatalog, fetchSourceCategories, parseSourceImportDetailed, probeVodSource,
  refreshEpisodeUrl, searchAllSources, fetchAndParseSourceImportUrl, clearCatalogPageCache } from '../src/services/vodAdapter';
import type { VodSource } from '../src/types/movie';
import { newSources } from '../src/services/sourceFiles';

const source: VodSource = { id: 'xml', name: '测试 XML', type: 'maccms', format: 'xml', priority: 1,
  url: 'https://xml.invalid/api.php/provide/vod/at/xml/?key=abc', enabled: true, useProxy: true };
const rss = `<?xml version="1.0" encoding="UTF-8"?><rss version="5.1">
  <list page="2" pagecount="9" recordcount="169">
    <video><id>007</id><tid>27</tid><type>港台综艺</type><name><![CDATA[美凤有约]]></name>
      <year>2004</year><actor>演员甲,演员乙</actor><note>更新中</note><des><![CDATA[<p>节目介绍</p>]]></des>
      <dl><dd flag="线路一"><![CDATA[20260504期$https://video.invalid/a.m3u8?x=1&y=2#20260505期$https://video.invalid/b.m3u8]]></dd>
          <dd flag="线路二">20260504期$https://video.invalid/test.mp4?x=1&amp;y=2</dd></dl>
    </video>
  </list><class><ty id="27">港台综艺</ty></class>
</rss>`;

test('TVBox type=0 保留 XML 接口路径和查询参数，重新导入不丢格式', () => {
  const [xml, json] = parseSourceImportDetailed(JSON.stringify({sites: [
    {type: 0, name: '旧接口', api: 'https://xml.invalid/api.php/provide/vod/at/xml/'},
    {type: 1, name: 'JSON', api: 'https://json.invalid/api'},
  ]})).sources;
  assert.equal(xml.url, 'https://xml.invalid/api.php/provide/vod/at/xml/');
  assert.equal(xml.format, 'xml');
  assert.equal(json.format, undefined);
  const restored = parseSourceImportDetailed(JSON.stringify({ sources: [xml, json] })).sources;
  assert.deepEqual(restored.map(s => [s.provider, s.format]), [['tvbox','xml'], ['tvbox',undefined]]);
  const sites = parseSourceImportDetailed('<sites><site name="站点" type="0" api="https://site.invalid/xml"/></sites>');
  assert.equal(sites.sources[0].provider, 'tvbox');
  assert.equal(sites.sources[0].format, 'xml');
  const [saved] = parseSourceImportDetailed(JSON.stringify([source])).sources;
  assert.equal(saved.format, 'xml');
  assert.equal(saved.url, source.url);
});

test('不同入口只根据明确的 MacCMS 地址标记识别 XML，保留原地址和自定义线路', () => {
  for (const url of ['https://a.invalid/api.php/provide/vod/at/xml/?key=x', 'https://b.invalid/api.php/provide/vod/?at=xml&key=x']) {
    const [fromList] = parseSourceImportDetailed(JSON.stringify([{name:'甲', url, apiRoute:'system', playbackRoute:'direct'}])).sources;
    const [fromSite] = parseSourceImportDetailed(JSON.stringify({sites:[{name:'乙', type:1, api:url}]})).sources;
    assert.deepEqual([fromList.format, fromList.url, fromList.apiRoute, fromList.playbackRoute], ['xml',url,'system','direct']);
    assert.deepEqual([fromSite.format, fromSite.url], ['xml',url]);
  }
  const [custom] = parseSourceImportDetailed('[{"name":"甲","url":"https://xml.invalid/custom?key=/at/xml/"}]').sources;
  assert.equal(custom.format, undefined);
});

test('XML 源列表支持属性或子元素，拒绝非 HTTP 地址，片单不能当作订阅文本', () => {
  const summary = parseSourceImportDetailed(`<sources><source name="甲" url="https://a.invalid/?a=1&amp;b=2"/>
      <source><name>乙</name><url><![CDATA[https://b.invalid/xml]]></url></source>
      <source name="丙" url="file:///no"/></sources>`);
  assert.deepEqual(summary.sources.map(s => [s.name, s.url, s.format]), [
    ['甲', 'https://a.invalid/?a=1&b=2', 'xml'], ['乙', 'https://b.invalid/xml', 'xml']]);
  assert.equal(summary.skippedCount, 1);
  assert.throws(() => parseSourceImportDetailed(rss), /接口地址/);
});

for (const platform of ['Windows', 'Android', 'Web']) {
  test(platform + ' XML 支持测速、分类、分页、搜索、分集和按 ID 刷新', async t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const calls: URL[] = [];
    const read = (url: string) => {
      const target = new URL(url, 'https://app.invalid');
      calls.push(new URL(target.searchParams.get('url') || url));
      return rss;
    };
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      location: new URL('https://app.invalid'),
      Capacitor: { isNativePlatform: () => platform === 'Android' },
      __TAURI_INTERNALS__: platform === 'Windows' ? { invoke: async (cmd: string, args: {url: string}) =>
        cmd === 'native_fetch_text' ? read(args.url) : '' } : undefined,
    }});
    t.mock.method(globalThis, 'fetch', async (url: string) => new Response(read(url)));
    t.after(() => {
      clearCatalogPageCache();
      if (previous) Object.defineProperty(globalThis,'window',previous);
      else Reflect.deleteProperty(globalThis,'window');
    });
    const result = await probeVodSource(source);
    assert.equal(result.detectedFormat, 'maccms-xml');
    assert.equal(result.itemCount, 1);
    assert.deepEqual(await fetchSourceCategories(source), [{id:'27', name:'港台综艺'}]);
    const page = await fetchRemoteCatalog(source, {typeId:'27', page:2});
    assert.deepEqual([page.page, page.pageCount, page.total], [2,9,169]);
    const [item] = page.items;
    assert.equal(item.id, 'xml::007');
    assert.equal(item.title, '美凤有约');
    assert.equal(item.synopsis, '节目介绍');
    assert.deepEqual(item.lines.map(l => [l.name, l.episodes.length]), [['线路一',2],['线路二',1]]);
    assert.equal(item.lines[1].episodes[0].url, 'https://video.invalid/test.mp4?x=1&y=2');
    assert.equal((await searchAllSources('美凤', [source]))[0].items[0].title, item.title);
    assert.equal(await refreshEpisodeUrl(source,item,'线路一','20260504期',new AbortController().signal),
      'https://video.invalid/a.m3u8?x=1&y=2');
    assert.ok(calls.every(u => u.pathname.endsWith('/at/xml/') && u.searchParams.get('key') === 'abc'));
    assert.ok(calls.some(u => u.searchParams.get('wd') === '美凤' && u.searchParams.get('ac') === 'videolist'));
    assert.ok(calls.some(u => u.searchParams.get('ids') === '007'));
    assert.ok(calls.some(u => u.searchParams.get('t') === '27' && u.searchParams.get('pg') === '2'));
    const [added] = (await fetchAndParseSourceImportUrl(source.url)).sources;
    assert.equal(added.format, 'xml');
    assert.equal(added.url, source.url);
  });
}

test('批量导入跳过重复地址，遇到相同 ID 时保留原源和两个不同的新源', () => {
  const first = {...source, url: 'https://one.invalid/'};
  const second = {...source, url: 'https://two.invalid/'};
  const added = newSources([source], [source, first, first, second]);
  assert.deepEqual(added.map(s => s.url), [first.url, second.url]);
  assert.equal(new Set([source, ...added].map(s => s.id)).size, 3);
  assert.equal(first.id, source.id);
});

test('明确选择 XML 时，苹果 CMS v10 标准入口请求 at=xml，不改写自定义接口或带参数地址', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: URL[] = [];
  Object.defineProperty(globalThis,'window',{configurable:true,value:{__TAURI_INTERNALS__:{
    invoke: async (_: string, args: {url:string}) => { calls.push(new URL(args.url)); return rss; }
  }}});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'window',previous);
    else Reflect.deleteProperty(globalThis,'window');
  });
  const base = 'https://xml.invalid/api.php/provide/vod/';
  for (const url of [base, base+'?key=abc', 'https://xml.invalid/custom', base+'at/xml/']) {
    assert.equal((await probeVodSource({...source,url})).ok, true);
  }
  assert.deepEqual(calls.map(u => u.searchParams.get('at')), ['xml', null, null, null]);
  assert.equal(calls[1].searchParams.get('key'), 'abc');
});

test('XML 片单必须结构完整，禁止文档类型声明，非法内容触发备用', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let body = rss;
  Object.defineProperty(globalThis,'window',{configurable:true,value:{__TAURI_INTERNALS__:{
    invoke: async (_: string, args: {url:string}) => args.url.startsWith('https://backup.invalid/') ? rss : body
  }}});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'window',previous);
    else Reflect.deleteProperty(globalThis,'window');
  });
  for (body of ['<html>错误</html>', '<rss><list><video/></list></rss>',
    '<rss><list></rss>', '<!DOCTYPE rss><rss><list/></rss>', '<rss><channel/></rss>']) {
    assert.equal((await probeVodSource(source)).ok, false);
  }
  assert.equal((await probeVodSource({...source, backupUrls:['https://backup.invalid/']})).endpoint, '备用1 · backup.invalid');
});
