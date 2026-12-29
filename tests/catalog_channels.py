"""Offline catalog regression after npm run build. Exercise desktop and Android adapters."""
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

DIST = Path(__file__).resolve().parents[1] / 'dist'
INIT = """
const names = '电影片 动作片 喜剧片 恐怖片 科幻片 爱情片 剧情片 战争片 纪录片 理论片 连续剧 国产剧 欧美剧 香港剧 韩国剧 台湾剧 日本剧 海外剧 泰国剧 动漫片 国产动漫 日韩动漫 欧美动漫 港台动漫 海外动漫 综艺片 大陆综艺 港台综艺 日韩综艺 欧美综艺 动画片 电影解说 预告片 体育赛事 足球 篮球 网球 斯诺克 短剧大全 重生民国 穿越年代 现代言情 反转爽文 女恋总裁 闪婚离婚 都市脑洞 古装仙侠 AI漫剧'.split(' ');
localStorage.wind_movie_sources_v1 = JSON.stringify(['暴风模拟','另一站'].map((name,i)=>({
  name, id:'src'+i, type:'maccms', enabled:true, priority:i+1, url:'https://feed.invalid/'+i
})));
window.getFeed = async address=>{
  const url = new URL(address), q = url.searchParams;
  const types = url.pathname === '/0' ? names : ['日韩综艺'];
  const categories = types.map((type_name,i)=>({type_id:String(i+1),type_name}));
  if(q.get('ac')==='list') return JSON.stringify({class:categories, list:[]});
  const id = q.get('t');
  const type_name = id ? types[Number(id)-1] : '混合';
  const page = Number(q.get('pg')||1), year = q.get('year') || 2026;
  if(type_name==='恐怖片') await new Promise(r=>setTimeout(r,800));
  const count=type_name==='体育赛事'?0:3;
  return JSON.stringify({page,pagecount:count,total:count*3,list:page>count?[]:
    [1,2,3].map(n=>({vod_id:type_name+page+n,vod_name:type_name+'-'+page+'-'+n,
    type_name,vod_year:year,vod_lang:'国语',vod_area:'大陆',vod_class:'动作'}))});
};
"""
DESKTOP = """window.__TAURI_INTERNALS__ = {invoke:async(cmd,args)=>
  cmd==='native_fetch_text' ? getFeed(args.url) : ''};"""
ANDROID = """window.Capacitor = {isNativePlatform:()=>true,getPlatform:()=>'android'};
const rawFetch=window.fetch;
window.fetch=(url,...rest)=>String(url).startsWith('https://feed.invalid/')
  ? getFeed(url).then(data=>new Response(data)) : rawFetch(url,...rest);
"""


def check(browser, android):
    page = browser.new_page(viewport=dict(width=390 if android else 1366, height=850))
    page.set_default_timeout(4500)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(INIT + (ANDROID if android else DESKTOP))

    def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname == 'wind.test' and (url.path == '/' or url.path.startswith('/assets/')):
            return route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        route.abort()

    page.route('**/*', serve)
    page.goto('https://wind.test')

    def click(label):
        page.get_by_role('button', name=label, exact=True).first.click()

    def titles():
        return page.locator('article:visible button[aria-label^="播放 "]')

    click('片库')
    feeds = page.get_by_label('选择数据源')
    feeds.select_option(label='暴风模拟')
    options = page.get_by_role('group', name='源站分类')
    buttons = options.get_by_role('button')
    expect(buttons).to_have_count(49)
    assert buttons.evaluate_all('els=>els.every(el=>el.offsetHeight && el.getBoundingClientRect().right<=innerWidth)')
    expect(titles()).to_have_count(3)
    click('电影')
    expect(titles()).not_to_have_count(0, timeout=650)
    click('剧集')
    expect(titles()).to_have_count(27)
    page.wait_for_timeout(850)
    expect(titles()).to_have_count(27)
    click('下一页')
    expect(page.get_by_role('button', name='播放 泰国剧-2-1', exact=True)).to_be_visible()
    for channel, count in [('电影',30), ('动漫',24), ('综艺',15), ('纪录片',3), ('短剧',30), ('体育',12)]:
        click(channel)
        expect(titles()).to_have_count(count)
    options.get_by_text('体育赛事（含子类）', exact=True).click()
    expect(titles()).to_have_count(12)
    options.get_by_text('AI漫剧', exact=True).click()
    expect(options.get_by_text('AI漫剧', exact=True)).to_have_attribute('aria-pressed','true')
    expect(titles()).to_have_count(3)
    click('动作')
    click('中国大陆')
    click('国语')
    click('2004')
    expect(titles()).to_have_count(9)
    assert all('AI漫剧' in name for name in titles().evaluate_all('(a)=>a.map(b=>b.ariaLabel)'))
    click('重置')
    expect(titles()).to_have_count(3)
    feeds.select_option(label='另一站')
    expect(buttons).to_have_count(2)
    options.get_by_text('日韩综艺', exact=True).click()
    expect(page.get_by_role('button', name='播放 日韩综艺-1-2', exact=True)).to_be_visible()
    assert not errors, errors
    print('Android' if android else 'Desktop', 'all channels, 48 categories, pagination, filters and switch passed')
    page.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(channel='chrome', headless=True)
        for mobile in (False, True):
            check(chrome, mobile)
        chrome.close()
