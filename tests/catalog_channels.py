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
  const type_name = q.get('wd') || (id ? types[Number(id)-1] : '混合');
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


def check_header(page, android):
    nav = page.get_by_role('navigation', name='移动端导航' if android else '主导航')
    if not android:
        page.set_viewport_size(dict(width=1920, height=850))
    nav.get_by_role('button', name='首页', exact=True).click()
    expect(page.get_by_role('button', name='配置数据源', exact=True)).to_be_visible()
    expect(page.locator('footer').get_by_role('button', name='首页', exact=True)).to_be_visible()

    header = page.locator('header')
    field = header.get_by_role('searchbox')
    submit = header.get_by_role('button', name='搜索', exact=True)
    dialog = page.get_by_role('dialog', name='多源聚合搜索')
    expect(field).to_be_visible()
    if not android:
        page.set_viewport_size(dict(width=960, height=850))
        expect(page.get_by_role('navigation', name='移动端导航')).to_be_visible()
    expect(submit).to_be_in_viewport(ratio=1)
    field.fill('  星河  ')
    expect(dialog).to_have_count(0)
    if android:
        submit.click()
    else:
        field.press('Enter')
    expect(dialog.get_by_role('textbox')).to_have_value('星河')
    expect(dialog.get_by_text('星河-1-1', exact=True).first).to_be_visible()
    page.keyboard.press('Escape')
    submit.click()
    expect(dialog.get_by_role('button', name='星河', exact=True)).to_be_visible()
    page.keyboard.press('Escape')
    print('PASS home navigation and header search', 'Android' if android else 'Windows')


def check_index_retry(browser, android):
    page = browser.new_page(viewport=dict(width=390 if android else 1366, height=850))
    page.add_init_script(INIT + """
        const readCatalog = window.getFeed;
        let failIndex = true;
        window.getFeed = address => {
          if (new URL(address).searchParams.get('ac') === 'list' && failIndex) {
            failIndex = false;
            return Promise.reject(new Error('系统默认:TLS握手失败(154ms)'));
          }
          return readCatalog(address);
        };
    """ + (ANDROID if android else DESKTOP))
    def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname == 'wind.test' and (url.path == '/' or url.path.startswith('/assets/')):
            return route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        route.abort()
    page.route('**/*', serve)
    page.goto('https://wind.test')
    page.get_by_role('button', name='片库', exact=True).first.click()
    page.get_by_label('选择数据源').select_option(label='暴风模拟')
    options = page.get_by_role('group', name='源站分类')
    expect(options.get_by_role('button')).to_have_count(49)
    page.close()
    print('PASS recovering the category index when the detail page has no classes', android)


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
    expect(titles()).to_have_count(9)
    click('电影')
    expect(titles()).not_to_have_count(0, timeout=650)
    click('剧集')
    expect(titles()).to_have_count(80)
    page.wait_for_timeout(850)
    expect(titles()).to_have_count(80)
    click('下一页')
    expect(titles()).to_have_count(1)
    for channel, count in [('电影',80), ('动漫',72), ('综艺',45), ('纪录片',9), ('短剧',80), ('体育',36)]:
        click(channel)
        expect(titles()).to_have_count(count)
    options.get_by_text('体育赛事（含子类）', exact=True).click()
    expect(titles()).to_have_count(36)
    options.get_by_text('AI漫剧', exact=True).click()
    expect(options.get_by_text('AI漫剧', exact=True)).to_have_attribute('aria-pressed','true')
    expect(titles()).to_have_count(9)
    click('动作')
    click('中国大陆')
    click('国语')
    click('2004')
    expect(titles()).to_have_count(9)
    assert all('AI漫剧' in name for name in titles().evaluate_all('(a)=>a.map(b=>b.ariaLabel)'))
    click('重置')
    expect(titles()).to_have_count(9)
    feeds.select_option(label='另一站')
    expect(buttons).to_have_count(2)
    options.get_by_text('日韩综艺', exact=True).click()
    expect(page.get_by_role('button', name='播放 日韩综艺-1-2', exact=True)).to_be_visible()
    check_header(page, android)
    assert not errors, errors
    print('Android' if android else 'Desktop', 'all channels, 48 categories, pagination, filters and switch passed')
    page.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(channel='chrome', headless=True)
        for mobile in (False, True):
            check_index_retry(chrome, mobile)
            check(chrome, mobile)
        chrome.close()
