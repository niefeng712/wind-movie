"""All aggregate filter paths keep eighty-item pages and retain overflow."""
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

DIST=Path(__file__).resolve().parents[1]/'dist'
FINISHED="!/(正在深度检索第|正在从资源库深度检索|正在汇总其余|正在加载分类|正在连接导入源)/.test(document.body.textContent)"
INIT="""
const types=['动作片','国产剧','国产动漫','大陆综艺','纪录片','短剧大全','体育赛事'];
localStorage.wind_movie_sources_v1=JSON.stringify([0,1].map(i=>({id:'page'+i,name:'分页源'+i,
  type:'maccms',enabled:true,url:'https://pages.invalid/'+i})));
window.getFeed=async address=>{
  const u=new URL(address),q=u.searchParams,index=Number(u.pathname.slice(1));
  const classes=types.map((type_name,i)=>({type_id:String(i+1),type_name}));
  if(q.get('ac')==='list')return JSON.stringify({class:classes,list:[]});
  const pg=Number(q.get('pg')||1),count=index===0?90:79,first=index===0?1:91;
  return JSON.stringify({page:pg,pagecount:1,total:count,list:pg!==1?[]:
    Array.from({length:count},(_,i)=>({vod_id:first+i,vod_name:'Film'+String(first+i).padStart(3,'0'),
      type_name:types[Number(q.get('t')||2)-1],vod_class:'动作',vod_year:q.get('year')||2026,
      vod_area:q.get('area')||'大陆',vod_lang:q.get('lang')||'国语'}))});
};
window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>cmd==='native_fetch_text'?getFeed(args.url):''};
window.peakCatalog=0;
window.trackCatalog=false;
new MutationObserver(()=>{
  if(!trackCatalog)return;
  const h=[...document.querySelectorAll('h1')].find(h=>h.textContent==='片库');
  if(h){const c=h.parentElement.parentElement.parentElement;
    peakCatalog=Math.max(peakCatalog,[...c.querySelectorAll('article')].filter(a=>a.offsetHeight).length);}
}).observe(document,{childList:true,subtree:true});
"""
ANDROID="""
delete window.__TAURI_INTERNALS__;
window.Capacitor={isNativePlatform:()=>true,getPlatform:()=>'android'};
const rawFetch=window.fetch;
window.fetch=(url,...rest)=>String(url).startsWith('https://pages.invalid/')
  ? getFeed(url).then(data=>new Response(data)) : rawFetch(url,...rest);
"""

def page_names(page,count=80,excluded=()):
    # Read completion, count and identities in one browser turn. Separate
    # protocol calls can straddle the render that clears a previous filter.
    snapshot=page.wait_for_function("""({count,excluded})=>{
      if (!COMPLETED) return false;
      const buttons=[...document.querySelectorAll('article button[aria-label^="播放 "]')]
        .filter(button=>button.getClientRects().length);
      const names=buttons.map(button=>button.getAttribute('aria-label'));
      return names.length===count && !names.some(name=>excluded.includes(name)) ? names : false;
    }""".replace('COMPLETED',FINISHED),arg=dict(count=count,excluded=list(excluded)))
    return set(snapshot.json_value())


def open_catalog(browser,init=INIT,android=False):
    page=browser.new_page(viewport=dict(width=390 if android else 1366,height=850))
    page.set_default_timeout(8000)
    page.add_init_script(init+(ANDROID if android else ''))
    def serve(route):
        u=urlsplit(route.request.url)
        if u.hostname=='wind.test' and (u.path=='/' or u.path.startswith('/assets/')):
            return route.fulfill(path=DIST/(u.path.strip('/') or 'index.html'))
        route.abort()
    page.route('**/*',serve);page.goto('https://wind.test')
    page.get_by_role('button',name='片库',exact=True).first.click()
    return page

def check(browser,android=False):
    page=open_catalog(browser,android=android)
    def titles():return page.locator('article:visible button[aria-label^="播放 "]')
    def choose(group,label):page.get_by_role('group',name=group,exact=True).get_by_role('button',name=label,exact=True).click()
    def settled(count=80,check_peak=True):
        expect(titles()).to_have_count(count)
        page.wait_for_function(FINISHED)
        expect(titles()).to_have_count(count)
        if check_peak:assert page.evaluate('peakCatalog')<=80,'Even partial previews must obey the page limit'
    def names(count=80):return page_names(page,count)
    cases=[ [('地区','中国大陆')], [('年份','2026')], [('语言','国语')], [('类型','动作')] ]
    cases += [[('频道',c)] for c in ['电影','剧集','动漫','综艺','纪录片','短剧','体育']]
    cases += [[('频道','剧集'),f] for f in [('地区','中国大陆'),('年份','2026'),('语言','国语'),('类型','动作')]]
    cases += [[('频道','剧集'),('类型','动作'),('地区','中国大陆'),('年份','2026'),('语言','国语')]]
    for filters in cases:
        page.evaluate('trackCatalog=false')
        reset=page.get_by_role('button',name='重置',exact=True)
        if reset.count():reset.click()
        settled(check_peak=False)
        page.evaluate('peakCatalog=0;trackCatalog=true')
        for group,label in filters:choose(group,label)
        settled()
        seen=names()
        page.get_by_role('button',name='下一页',exact=True).click();settled()
        second=page_names(page,80,seen);assert not seen&second,(filters,'duplicate second page');seen|=second
        page.get_by_role('button',name='下一页',exact=True).click();settled(9)
        third=names(9);assert not seen&third,(filters,'duplicate last page');seen|=third
        assert len(seen)==169,(filters,len(seen))
        page.get_by_role('button',name='上一页',exact=True).click();settled()
        assert names()==second,(filters,'cached page changed')
    page.get_by_role('button',name='重置',exact=True).click();settled()
    choose('地区','中国大陆');settled();first=names()
    for order in ['最近更新','评分最高','年份最新','片名排序','默认排序']:
        choose('排序',order);settled();assert names()==first
    choose('地区','美国');settled()
    choose('地区','中国大陆');settled();assert names()==first
    page.evaluate('trackCatalog=false')
    page.get_by_label('选择数据源').select_option(label='分页源0');settled()
    page.evaluate('peakCatalog=0;trackCatalog=true')
    for filters in [[],[('频道','剧集')],[('地区','中国大陆')],[('年份','2026')],[('语言','国语')]]:
        reset=page.get_by_role('button',name='重置',exact=True)
        if reset.count():reset.click()
        settled()
        for group,label in filters:choose(group,label)
        settled();front=names()
        page.get_by_role('button',name='下一页',exact=True).click();settled(10)
        assert not front&names(10)
        assert len(front|names(10))==90
        page.get_by_role('button',name='上一页',exact=True).click();settled()
    print('Android' if android else 'Desktop', 'PASS aggregate filters, all channels, combinations, sorting, previews, 80/80/9 overflow and restored queries')
    page.close()

def check_category_recovery(browser, android=False):
    fixture = INIT + """
    const originalFeed = window.getFeed;
    window.interrupted = false;
    window.getFeed = async address => {
      const url = new URL(address);
      if (url.pathname === '/1' && url.searchParams.get('t') === '2' && !window.interrupted) {
        window.interrupted = true;
        if (window.Capacitor) throw new TypeError('Failed to fetch');
        throw new Error('系统默认:TLS握手失败(123ms)；系统TLS默认:连接意外断开(EOF)(60ms)；兼容TLS IPv4直连:超时(6002ms)；系统TLS直连:连接被重置(267ms)');
      }
      return originalFeed(address);
    };
    """
    page = open_catalog(browser, fixture, android)
    page_names(page)
    page.get_by_role('group', name='频道').get_by_role('button', name='剧集', exact=True).click()
    page.wait_for_function('window.interrupted')
    page.wait_for_function(FINISHED)
    expect(page.get_by_text('部分分类加载失败', exact=False)).to_have_count(0)
    seen = page_names(page)
    for count in (80, 9):
        page.get_by_role('button', name='下一页', exact=True).click()
        seen |= page_names(page, count, seen)
    assert len(seen) == 169
    print('Android' if android else 'Desktop', 'PASS category retry keeps all 169 results across pages')
    page.close()

def check_failed_filter(browser, android=False):
    fixture = INIT + """
    const origin = window.getFeed;
    window.recheck = [];
    window.recovered = false;
    window.getFeed = async address => {
      const u = new URL(address), q = u.searchParams;
      if (u.pathname === '/1') {
        if (window.recovered) recheck.push([q.get('t'), q.get('area'), q.get('pg')]);
        else if (q.has('area') && q.has('t')) throw new Error('系统默认:连接被重置(280ms)');
      }
      return origin(address);
    };
    """
    page = open_catalog(browser, fixture, android)
    page_names(page)
    page.get_by_role('group', name='频道').get_by_role('button', name='剧集', exact=True).click()
    page.wait_for_function(FINISHED)
    page.get_by_role('group', name='地区').get_by_role('button', name='中国大陆', exact=True).click()
    warning = page.get_by_text('部分分类加载失败', exact=False)
    expect(warning).to_be_visible()
    page_names(page)
    page.evaluate("window.recovered=true;document.dispatchEvent(new Event('visibilitychange'))")
    page.wait_for_function('recheck.length > 0')
    assert page.evaluate('recheck[0]') == ['2', '大陆', '1'], 'Recovery must check the failed category and filter'
    expect(warning).to_have_count(0)
    first = page_names(page)
    page.get_by_role('button', name='下一页', exact=True).click()
    page_names(page, 80, first)
    print('Android' if android else 'Desktop', 'PASS failed filter recovers without a homepage probe')
    page.close()

def check_later_page_recovery(browser, android=False):
    # After a retry on logical page two, page one must not be displayed as page two.
    fixture = INIT + """
    const readPage = window.getFeed;
    window.getFeed = async address => {
      const q = new URL(address).searchParams;
      if (!q.has('year')) return readPage(address);
      const page = Number(q.get('pg'));
      if (page > 4 && !window.recovered) throw new Error('系统默认:连接被重置(280ms)');
      return JSON.stringify({page,pagecount:8,total:160,list:page > 8 ? [] :
        Array.from({length:20},(_,i)=>({vod_id:page*100+i,vod_name:'Page'+page+'Title'+i,
          type_name:'国产剧',vod_year:2026}))});
    };
    """
    page = open_catalog(browser, fixture, android)
    page.get_by_label('选择数据源').select_option(label='分页源0')
    page_names(page)
    page.get_by_role('group', name='频道').get_by_role('button', name='剧集', exact=True).click()
    page.get_by_role('group', name='年份').get_by_role('button', name='2026', exact=True).click()
    page.get_by_role('button', name='播放 Page1Title0', exact=True).wait_for()
    first = page_names(page)
    page.get_by_role('button', name='下一页', exact=True).click()
    retry = page.get_by_role('button', name='重试加载', exact=True)
    expect(retry).to_be_visible()
    page.evaluate('window.recovered=true')
    retry.click()
    page.get_by_role('button', name='播放 Page5Title0', exact=True).wait_for()
    second = page_names(page, 80, first)
    page.get_by_role('button', name='上一页', exact=True).click()
    # Both pages contain 80 titles. Wait for the previous page's render before
    # comparing identities, as in the other cached-page navigation checks.
    assert page_names(page, 80, second) == first
    print('Android' if android else 'Desktop', 'PASS filtered page two recovers at the original position')
    page.close()

def check_edges(browser):
    fixtures=[('年份',f'{decade}年代','q.get(\'year\')||2026',str(1905+decade)) for decade in (90,80,70,60)]
    fixtures += [('地区','其他',"q.get('area')||'大陆'","'巴西'"),
                 ('语言','其他',"q.get('lang')||'国语'","'西班牙语'"),
                 ('语言','无对白',"q.get('lang')||'国语'","'无对白'")]
    for group,label,old,new in fixtures:
        page=open_catalog(browser,INIT.replace(old,new))
        titles=page.locator('article:visible button[aria-label^="播放 "]')
        expect(titles).to_have_count(80)
        page.get_by_role('group',name=group,exact=True).get_by_role('button',name=label,exact=True).click()
        seen=set()
        for count in (80,80,9):
            expect(titles).to_have_count(count)
            page.wait_for_function(FINISHED)
            expect(titles).to_have_count(count)
            names=page_names(page,count,seen)
            assert not seen&names,(group,label,'duplicate page')
            seen|=names
            if count!=9:page.get_by_role('button',name='下一页',exact=True).click()
        assert len(seen)==169,(group,label,'lost overflow')
        page.close()
    print('PASS decades, other region/language and silent language preserve 80/80/9 pages')

def check_year246(browser):
    fixture=INIT.replace('count=index===0?90:79','count=index===0?167:79').replace('first=index===0?1:91','first=index===0?1:168')
    page=open_catalog(browser,fixture)
    titles=page.locator('article:visible button[aria-label^="播放 "]')
    expect(titles).to_have_count(80)
    page.get_by_role('group',name='年份',exact=True).get_by_role('button',name='2026',exact=True).click()
    seen=set()
    for count in (80,80,80,6):
        expect(titles).to_have_count(count)
        page.wait_for_function(FINISHED)
        expect(titles).to_have_count(count)
        names=page_names(page,count,seen)
        assert not seen&names,'2026 year filter repeats a page'
        seen|=names
        if count!=6:page.get_by_role('button',name='下一页',exact=True).click()
    assert len(seen)==246,'2026 year filter lost overflow'
    print('PASS 2026 year filter preserves 246 rows as 80/80/80/6 pages')
    page.close()

def check_small_upstream_pages(browser,android=False):
    # Real feeds can return 61, 20 or fewer rows per page. Their pages are
    # upstream transport batches, never the application's visible page size.
    fixture=INIT.replace("const pg=Number(q.get('pg')||1),count=index===0?90:79,first=index===0?1:91;", """
      const pg=Number(q.get('pg')||1),count=305,first=(pg-1)*61+1;
    """
    ).replace('pagecount:1,total:count,list:pg!==1?[]:', 'pagecount:5,total:count,list:pg>5?[]:')\
     .replace('Array.from({length:count}', 'Array.from({length:61}')
    page=open_catalog(browser,fixture,android)
    page.get_by_label('选择数据源').select_option(label='分页源0')
    page_names(page,80)
    page.locator('button[aria-label^="第 4 页"]').click()
    assert page_names(page,65)=={f'播放 Film{i:03d}' for i in range(241,306)},'Uncached jump skipped upstream batches'
    page.locator('button[aria-label^="第 1 页"]').click()
    seen=set()
    for count in (80,80,80,65):
        names=page_names(page,count,seen)
        assert not seen&names,'Single-source page contains an earlier film'
        seen|=names
        if count!=65:page.get_by_role('button',name='下一页',exact=True).click()
    assert len(seen)==305
    expect(page.get_by_role('button',name='下一页',exact=True)).to_be_disabled()
    assert page.locator('button[aria-label^="第 5 页"]').count()==0,'Do not expose upstream page count'
    page.locator('button[aria-label^="第 1 页"]').click()
    page_names(page,80)
    page.get_by_role('group',name='年份',exact=True).get_by_role('button',name='2026',exact=True).click()
    seen=set()
    for count in (80,80,80,65):
        names=page_names(page,count,seen)
        assert not seen&names,'Filtered single-source page contains an earlier film'
        seen|=names
        if count!=65:page.get_by_role('button',name='下一页',exact=True).click()
    assert len(seen)==305
    page.close()
    print('Android' if android else 'Desktop','PASS 61-row upstream batches become 80/80/80/65 logical pages')


def check_sparse_pages(browser):
    fixture=INIT.replace("const pg=Number(q.get('pg')||1),count=index===0?90:79,first=index===0?1:91;", """
      const pg=Number(q.get('pg')||1),count=520,first=(pg-1)*20+1;
    """
    ).replace('pagecount:1,total:count,list:pg!==1?[]:', 'pagecount:26,total:count,list:pg>26?[]:')\
     .replace('Array.from({length:count}', 'Array.from({length:20}')\
     .replace("vod_year:q.get('year')||2026",'vod_year:(first+i)%5===0?2026:2025')
    page=open_catalog(browser,fixture)
    page.get_by_label('选择数据源').select_option(label='分页源0')
    page_names(page,80)
    page.get_by_role('group',name='年份',exact=True).get_by_role('button',name='2026',exact=True).click()
    first=page_names(page,80)
    page.get_by_role('button',name='下一页',exact=True).click()
    last=page_names(page,24)
    assert not first&last and len(first|last)==104,'Sparse filter lost matching films'
    expect(page.get_by_role('button',name='下一页',exact=True)).to_be_disabled()
    page.close()
    print('PASS 20-row upstream batches and sparse year matches fill 80/24 without short intermediate pages')


if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel='chrome',headless=True)
        check_category_recovery(browser);check_category_recovery(browser,android=True)
        check_failed_filter(browser);check_failed_filter(browser,android=True)
        check_later_page_recovery(browser);check_later_page_recovery(browser,android=True)
        check_small_upstream_pages(browser);check_small_upstream_pages(browser,android=True)
        check_sparse_pages(browser)
        check(browser);check(browser,android=True);check_edges(browser);check_year246(browser);browser.close()
