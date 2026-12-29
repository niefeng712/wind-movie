"""All aggregate filter paths keep eighty-item pages and retain overflow."""
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

DIST=Path(__file__).resolve().parents[1]/'dist'
INIT="""
const types=['动作片','国产剧','国产动漫','大陆综艺','纪录片','短剧大全','体育赛事'];
localStorage.wind_movie_sources_v1=JSON.stringify([0,1].map(i=>({id:'page'+i,name:'分页源'+i,
  type:'maccms',enabled:true,url:'https://pages.invalid/'+i})));
window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
  if(cmd!=='native_fetch_text')return '';
  const u=new URL(args.url),q=u.searchParams,index=Number(u.pathname.slice(1));
  const classes=types.map((type_name,i)=>({type_id:String(i+1),type_name}));
  if(q.get('ac')==='list')return JSON.stringify({class:classes,list:[]});
  const pg=Number(q.get('pg')||1),count=index===0?90:79,first=index===0?1:91;
  return JSON.stringify({page:pg,pagecount:1,total:count,list:pg!==1?[]:
    Array.from({length:count},(_,i)=>({vod_id:first+i,vod_name:'Film'+String(first+i).padStart(3,'0'),
      type_name:types[Number(q.get('t')||2)-1],vod_class:'动作',vod_year:q.get('year')||2026,
      vod_area:q.get('area')||'大陆',vod_lang:q.get('lang')||'国语'}))});
}};
window.peakCatalog=0;
window.trackCatalog=false;
new MutationObserver(()=>{
  if(!trackCatalog)return;
  const h=[...document.querySelectorAll('h1')].find(h=>h.textContent==='片库');
  if(h){const c=h.parentElement.parentElement.parentElement;
    peakCatalog=Math.max(peakCatalog,[...c.querySelectorAll('article')].filter(a=>a.offsetHeight).length);}
}).observe(document,{childList:true,subtree:true});
"""

def check(browser):
    page=browser.new_page(viewport=dict(width=1366,height=850));page.set_default_timeout(8000)
    page.add_init_script(INIT)
    def serve(route):
        u=urlsplit(route.request.url)
        if u.hostname=='wind.test' and (u.path=='/' or u.path.startswith('/assets/')):
            return route.fulfill(path=DIST/(u.path.strip('/') or 'index.html'))
        route.abort()
    page.route('**/*',serve);page.goto('https://wind.test')
    page.get_by_role('button',name='片库',exact=True).first.click()
    def titles():return page.locator('article:visible button[aria-label^="播放 "]')
    def choose(group,label):page.get_by_role('group',name=group,exact=True).get_by_role('button',name=label,exact=True).click()
    def settled(count=80,check_peak=True):
        expect(titles()).to_have_count(count)
        page.wait_for_function("!document.body.textContent.includes('正在从资源库深度检索') && !document.body.textContent.includes('正在汇总其余')")
        expect(titles()).to_have_count(count)
        if check_peak:assert page.evaluate('peakCatalog')<=80,'Even partial previews must obey the page limit'
    def names():return set(titles().evaluate_all('a=>a.map(b=>b.getAttribute("aria-label"))'))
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
        second=names();assert not seen&second,(filters,'duplicate second page');seen|=second
        page.get_by_role('button',name='下一页',exact=True).click();settled(9)
        third=names();assert not seen&third,(filters,'duplicate last page');seen|=third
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
        assert not front&names()
        assert len(front|names())==90
        page.get_by_role('button',name='上一页',exact=True).click();settled()
    print('PASS aggregate filters, all channels, combinations, sorting, previews, 80/80/9 overflow and restored queries')
    page.close()

if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel='chrome',headless=True)
        check(browser);browser.close()
