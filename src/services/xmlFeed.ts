import { DOMParser, type Element } from '@xmldom/xmldom';

function parseRoot(text: string) {
  if (text.length > 12 * 1024 * 1024 || /<!\s*(DOCTYPE|ENTITY)\b/i.test(text)) {
    throw new Error('XML 过大或包含不支持的声明');
  }
  try {
    const doc = new DOMParser({ locator: false, onError: () => { throw new Error(); } })
      .parseFromString(text.trim(), 'application/xml');
    if (!doc.documentElement || doc.doctype) throw new Error();
    return doc.documentElement;
  } catch {
    throw new Error('XML 格式无效');
  }
}

function children(node: Element | undefined, tag: string) {
  return node ? Array.from(node.children).filter(el => el.localName === tag) : [];
}

function value(node: Element, tag: string) {
  return children(node, tag)[0]?.textContent?.trim() || '';
}

function mapVideo(video: Element) {
  const id = value(video, 'id');
  const name = value(video, 'name');
  if (!id || !name) throw new Error('XML 影片缺少编号或片名');
  const lines = children(video, 'dl').flatMap(dl => children(dl, 'dd'))
    .map(dd => ({ name: dd.getAttribute('flag')?.trim(), urls: dd.textContent?.trim() }))
    .filter(line => line.urls);
  return {
    vod_id: id, vod_name: name, type_name: value(video, 'type'),
    vod_pic: value(video, 'pic'), vod_year: value(video, 'year'), vod_area: value(video, 'area'),
    vod_lang: value(video, 'lang'), vod_sub: value(video, 'subname'), vod_remarks: value(video, 'note'),
    vod_actor: value(video, 'actor'), vod_director: value(video, 'director'),
    vod_score: value(video, 'score'), vod_duration: value(video, 'duration'), vod_content: value(video, 'des'),
    vod_play_from: lines.map((line, i) => line.name || '线路 ' + (i + 1)).join('$$$'),
    vod_play_url: lines.map(line => line.urls).join('$$$'),
  };
}

// MacCMS XML uses rss/list/video for both summaries and detailed, multi-line playlists.
export function parseXmlCatalog(text: string) {
  const root = parseRoot(text);
  const list = children(root, 'list')[0];
  const groups = children(root, 'class')[0];
  if (root.localName !== 'rss' || (!list && !groups)) throw new Error('未返回 MacCMS XML 片单');
  const rows = children(list, 'video');
  if (list && rows.length !== list.children.length) throw new Error('XML 片单结构无效');
  return {
    page: Number(list?.getAttribute('page')) || 1,
    pagecount: Number(list?.getAttribute('pagecount')) || 1,
    total: Number(list?.getAttribute('recordcount')) || rows.length,
    class: children(groups, 'ty').map(ty => ({
      type_id: ty.getAttribute('id')?.trim() || '', type_name: ty.textContent?.trim() || '',
    })).filter(c => c.type_id && c.type_name),
    list: rows.map(mapVideo),
  };
}

export function xmlSourceList(text: string, address?: string) {
  const root = parseRoot(text);
  if (root.localName === 'rss') {
    if (!address) throw new Error('这是 XML 片单，请用接口地址添加数据源');
    parseXmlCatalog(text);
    return [{ name: new URL(address).hostname, url: address, format: 'xml' }];
  }
  if (root.localName !== 'sources' && root.localName !== 'sites') {
    throw new Error('请使用 sources 或 sites 格式的 XML 源列表');
  }
  return Array.from(root.children).filter(el => el.localName === 'source' || el.localName === 'site')
    .map(el => {
      const field = (key: string) => el.getAttribute(key)?.trim() || value(el, key);
      const type = field('type');
      const url = field('url') || field('api') || (el.children.length ? '' : el.textContent?.trim());
      const supported = ['', '0', '1', 'xml', 'json', 'maccms'].includes(type);
      return {
        name: field('name'), url: supported ? url : '',
        format: ['1','json'].includes(type) ? undefined : 'xml',
        ...(root.localName === 'sites' ? { provider: 'tvbox' } : {}),
      };
    });
}
