"""Run after npm run build with Python Playwright, Chrome and ffmpeg. No external media."""
import subprocess
import os
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "https://wind.test"


def exercise(browser, size, folder):
    page = browser.new_page(viewport=size)
    page.set_default_timeout(10000)
    films = [dict(vod_id=i, vod_name=f"Demo{i}", type_name="电影", vod_play_from="hls",
                  vod_play_url=f"正片${ORIGIN}/{i}/test.m3u8") for i in range(1, 7)]
    delayed = False

    def serve(route):
        nonlocal delayed
        url = urlsplit(route.request.url)
        path = url.path
        if url.hostname != "wind.test":
            return route.abort()
        if "vod" in path:
            return route.fulfill(json=dict(code=1, list=films, total=6, pagecount=1))
        if "m3u8" in path:
            return route.fulfill(path=folder/"test.m3u8", content_type="application/vnd.apple.mpegurl")
        if path.endswith("test4.ts") and size["width"] > 1000 and not delayed:
            delayed = True
            time.sleep(10)
        if path.endswith(".ts"):
            return route.fulfill(path=folder/Path(path).name, content_type="video/mp2t")
        if path == "/" or path.startswith("/assets/"):
            return route.fulfill(path=ROOT/"dist"/(path.strip("/") or "index.html"))
        return route.abort()
    page.route("**/*", serve)
    page.add_init_script("""localStorage.wind_movie_sources_v1=JSON.stringify([
      {id:"local",type:"maccms",name:"Local",enabled:true,url:"https://wind.test/api.php/provide/vod/"}]);""")
    desktop = size['width'] > 1000
    if desktop:
        page.add_init_script("""
        window.__TAURI_INTERNALS__ = {invoke:async(cmd,args)=>{
          if(cmd==='native_fetch_text') return (await fetch(args.url)).text();
          if(cmd==='set_player_dock') return {width:args.enabled?innerWidth/2:0,browserWidth:innerWidth/2,windowWidth:innerWidth};
          return '';
        }};
        """)
    page.add_init_script("""window.videoEvents = [];
      for (const event of ['play', 'pause', 'playing', 'waiting', 'seeking', 'emptied', 'ended', 'error']) {
        document.addEventListener(event, e => {
          if (e.target instanceof HTMLVideoElement) {
            videoEvents.push([event, e.target.currentTime, e.target.readyState, performance.now()]);
          }
        }, true);
      }""")
    page.goto(ORIGIN)
    if desktop:
        page.get_by_role('region', name='播放器区域').get_by_text('从右侧选择影片开始播放', exact=True).wait_for()
    page.locator('[aria-label="播放 Demo1"]').first.evaluate("el=>el.click()")
    page.wait_for_function("document.querySelector('video')?.currentTime>0.4")
    page.evaluate("window.original=document.querySelector('video')")
    if size["width"] > 1000:
        page.wait_for_function("original.currentTime > 9 && !original.paused", timeout=26000)
        assert delayed, "Delayed fragment must be requested"
        page.keyboard.press("Control+k")
        page.get_by_role('region', name='播放器区域').get_by_role('button', name='投屏', exact=True).wait_for()
        page.keyboard.press("Escape")
        assert page.evaluate("original===document.querySelector('video') && !original.paused")
    if not desktop:
        page.get_by_text("返回", exact=True).first.click()
    video = page.locator("video")
    assert video.count() == 1 and video.is_visible(), "Browsing must keep the video visible"
    box = video.bounding_box()
    assert box["x"] >= 0 and box["y"] > 0 and box["width"] < size["width"] * .75, box
    if desktop:
        dock = page.get_by_role('region', name='播放器区域')
        assert dock.bounding_box()['x'] == 0
        assert dock.bounding_box()['height'] == size['height']
        assert abs(dock.bounding_box()['width'] - size['width']/2) < 2
        splitter = page.get_by_role('separator', name='调整播放器和浏览区宽度')
        splitter.focus()
        page.keyboard.press('ArrowLeft')
        assert dock.bounding_box()['width'] < size['width']/2
        splitter.dblclick()
        assert abs(dock.bounding_box()['width'] - size['width']/2) < 2
        page.mouse.move(size['width']/2, 200)
        page.mouse.down()
        page.mouse.move(340, 200)
        page.mouse.up()
        assert abs(dock.bounding_box()['width'] - 340) < 3
        assert page.locator('[aria-label="浏览区域"]').bounding_box()['width'] > size['width']/2
        for width in [960, 1920, size['width']]:
            page.set_viewport_size(dict(width=width, height=size['height']))
            page.wait_for_function("""() => {
              const p=document.querySelector('[aria-label="播放器区域"]').getBoundingClientRect();
              const b=document.querySelector('[aria-label="浏览区域"]').getBoundingClientRect();
              return Math.abs(p.right-b.left)<2 && Math.abs(b.right-innerWidth)<2 && p.width>=280 && b.width>=360;
            }""")
            assert dock.bounding_box()['height'] == size['height']
    else:
        assert 0 <= size["width"] - box["x"] - box["width"] < 40
        assert 0 <= size["height"] - box["y"] - box["height"] < 96
    page.locator('[aria-label="播放 Demo2"]').first.evaluate("el=>el.parentElement.parentElement.click()")
    detail = page.locator('[aria-label="Demo2 详情"]')
    detail.wait_for()
    if desktop:
        assert detail.bounding_box()['x'] >= 338, 'Film details must stay in the browser area'
    assert page.evaluate("""desktop => {
      const r=original.getBoundingClientRect();
      const top=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return desktop ? !!top?.closest('[aria-label="播放器区域"]') : original===top;
    }""", desktop), "The modal must not cover the playing video"
    t = page.evaluate("original.currentTime")
    page.wait_for_function("t => original.currentTime > t+0.4", arg=t)
    if not desktop:
        page.get_by_role("button", name="移动小窗").click()
        assert video.bounding_box()["x"] < 32
    else:
        assert page.get_by_role("button", name="移动小窗").count() == 0
    assert video.evaluate("el => el===original"), page.evaluate("videoEvents")
    t = page.evaluate("original.currentTime")
    page.wait_for_function("t => original.currentTime > t+0.4", arg=t)
    if desktop:
        video.hover(force=True)
    page.get_by_role("button", name="暂停" if desktop else "小窗暂停", exact=True).click()
    assert page.evaluate("original.paused")
    page.get_by_role("button", name="播放" if desktop else "小窗播放", exact=True).click()
    page.wait_for_function("!original.paused")
    if desktop:
        page.get_by_role('button', name='关闭详情').click()
    else:
        video.click()
        page.get_by_text("返回", exact=True).first.wait_for()
        assert video.evaluate("el=>el===original && !el.paused")
        page.get_by_text("返回", exact=True).first.click()
    browser_area = page.locator('[aria-label="浏览区域"]')
    browser_area.evaluate('el=>el.scrollTop=280')
    before = browser_area.evaluate('el=>el.scrollTop')
    page.locator('[aria-label="播放 Demo2"]').first.evaluate("el=>el.parentElement.parentElement.click()")
    detail.get_by_text("立即播放").first.click()
    page.wait_for_function("original.paused && document.querySelector('video')!==original && document.querySelector('video')?.currentTime>0.4")
    if desktop:
        assert detail.is_visible(), 'Desktop playback must keep details open until explicitly closed'
        detail.get_by_role('button',name='关闭详情',exact=True).click()
        assert detail.count()==0
    else:
        assert detail.count()==0, 'Mobile playback retains the existing detail close behavior'
    assert page.get_by_role('button', name='停止播放' if desktop else '还原播放器', exact=True).is_visible(), 'Replacing a film must keep browsing open'
    assert abs(browser_area.evaluate('el=>el.scrollTop') - before) < 4
    page.keyboard.press("Control+k")
    page.get_by_role("button", name="停止播放" if desktop else "停止播放并关闭小窗", exact=True).click()
    assert video.count() == 0
    page.keyboard.press("Escape")
    assert page.locator('[aria-label="播放 Demo1"]').first.is_visible(), "Stopping during search must return to browsing"
    if desktop:
        saved = page.evaluate("Number(localStorage.wind_movie_player_dock_ratio_v1)")
        assert abs(saved - 340/size['width']) < .002, saved
        page.reload()
        page.wait_for_function("""ratio => {
          const p=document.querySelector('[aria-label="播放器区域"]');
          return p && Math.abs(p.getBoundingClientRect().width-innerWidth*ratio)<2;
        }""", arg=saved)
        page.get_by_role('region',name='播放器区域').get_by_text('从右侧选择影片开始播放',exact=True).wait_for()
    # Two independent history actions, with a saved position on the second episode.
    # Restore the fixture on reload so a write from the first episode cannot
    # race the independent second-episode resume check on a slower runner.
    page.add_init_script("""{
      const line = {id:'saved',name:'线路',format:'hls',episodes:[
        {id:'first',name:'第1集',url:'https://wind.test/first/test.m3u8'},
        {id:'second',name:'第2集',url:'https://wind.test/second/test.m3u8'}]};
      const film = {id:'local::8',title:'历史影片',sourceId:'local',sourceName:'Local',
        year:2026,category:'剧集',actors:[],tags:[],isRemote:true,lines:[line]};
      localStorage.wind_movie_history_v1 = JSON.stringify([{
        mediaId:film.id,title:film.title,sourceId:film.sourceId,mediaSnapshot:film,
        lineId:line.id,lineName:line.name,episodeId:'second',episodeName:'第2集',
        currentTime:16,duration:40,updatedAt:Date.now()}]);
    }""")
    page.reload()
    page.get_by_role('button', name='历史', exact=True).first.click()
    page.get_by_role('button', name='继续播放', exact=True).wait_for()
    page.get_by_text('历史影片', exact=True).click()
    history_detail = page.get_by_role('dialog', name='历史影片 详情')
    assert history_detail.is_visible(), 'Clicking the history title must open details'
    assert video.count() == 0
    history_detail.get_by_role('region', name='片源切换').wait_for()
    history_detail.get_by_role('button', name='关闭详情').click()
    page.get_by_role('button', name='打开 历史影片 播放页').focus()
    page.keyboard.press('Enter')
    with page.expect_request('**/first/test.m3u8'):
        history_detail.get_by_role('button', name='第1集', exact=True).click()
    page.wait_for_function("document.querySelector('video')?.currentTime > 0.1")
    assert video.evaluate("v=>v.currentTime") < 5
    assert history_detail.is_visible() == desktop
    page.reload()
    page.get_by_role('button', name='历史', exact=True).first.click()
    with page.expect_request('**/second/test.m3u8'):
        page.get_by_role('button', name='继续播放', exact=True).click()
    page.wait_for_function("document.querySelector('video')?.currentTime >= 16 && !document.querySelector('video').paused",
                           timeout=6000)
    assert history_detail.count() == 0
    page.reload()
    page.get_by_role('button', name='历史', exact=True).first.click()
    page.get_by_role('button', name='删除 历史影片 历史记录').click()
    page.get_by_text('暂无观看历史', exact=True).wait_for()
    assert video.count() == history_detail.count() == 0
    print('PASS history details, episode selection, resume and delete', size)
    page.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
        folder = Path(temp)
        subprocess.run([os.environ.get('FFMPEG_BINARY', 'ffmpeg'), "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
                        "-t", "40", "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-hls_time", "2",
                        "-hls_list_size", "0", str(folder/"test.m3u8")], check=True)
        browser = pw.chromium.launch(channel="chrome", headless=True, args=["--autoplay-policy=no-user-gesture-required"])
        for width, height in [(1366, 768), (390, 844)]:
            exercise(browser, dict(width=width, height=height), folder)
        browser.close()
