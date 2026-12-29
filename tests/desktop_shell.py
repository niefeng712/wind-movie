"""Desktop starts with two permanent panes; playback and DLNA stay on the left."""
import asyncio
import os
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright, expect

from switch_player import DIST, INIT


async def exercise(browser, folder):
    page = await browser.new_page(viewport=dict(width=1366, height=850))
    page.set_default_timeout(12000)
    await page.add_init_script(INIT + """
      const original = window.__TAURI_INTERNALS__.invoke;
      window.dockCommands = [];
      window.castCommands = [];
      window.__TAURI_INTERNALS__.invoke = async(cmd,args) => {
        if(cmd==='set_player_dock') {
          dockCommands.push(args.enabled);
          return {width:args.enabled?innerWidth/2:0,windowWidth:innerWidth,browserWidth:innerWidth/2};
        }
        if(cmd==='dlna_discover') return {devices:[{id:'tv',name:'测试电视',host:'192.168.1.5',
          service:'urn:schemas-upnp-org:service:AVTransport:1'}]};
        if(cmd==='dlna_command') { castCommands.push(args.action); return {status:200}; }
        return original(cmd,args);
      };
    """)
    async def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname != 'wind.test':
            return await route.abort()
        if url.path == '/' or url.path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        if url.path.endswith('.m3u8'):
            if '/0/1/' in url.path:
                await asyncio.sleep(.8)
            return await route.fulfill(path=folder/'test.m3u8',content_type='application/vnd.apple.mpegurl')
        if url.path.endswith('.ts'):
            return await route.fulfill(path=folder/Path(url.path).name,content_type='video/mp2t')
        return await route.abort()
    await page.route('**/*',serve)
    await page.goto('https://wind.test')
    left = page.get_by_role('region',name='播放器区域',exact=True)
    await expect(left).to_be_visible()
    await expect(left.get_by_text('从右侧选择影片开始播放',exact=True)).to_be_visible()
    assert await page.locator('video').count() == 0
    initial = await left.bounding_box()
    assert initial['x']==0 and initial['height']==850 and abs(initial['width']-683)<2,initial
    await page.get_by_role('button',name='片库',exact=True).first.click()
    browsing = page.get_by_role('region',name='浏览区域',exact=True)
    await browsing.get_by_label('选择数据源').select_option(label='暴风')
    await browsing.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.click()')
    await page.wait_for_function("document.querySelector('video')?.currentTime>1")
    await expect(browsing.get_by_label('选择数据源')).to_have_value('demo0')
    await expect(left.get_by_role('button',name='投屏',exact=True)).to_be_visible()
    assert await left.get_by_role('region',name='片源切换',exact=True).count()==0
    assert await left.get_by_role('heading',name='播放线路与选集',exact=True).count()==0
    await browsing.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.parentElement.parentElement.click()')
    detail=page.get_by_role('dialog',name='美凤有约 详情',exact=True)
    await expect(detail.get_by_role('region',name='片源切换',exact=True)).to_be_visible()
    await detail.get_by_role('button',name='片段1',exact=True).click()
    await expect(left.get_by_text('片段1 · 暴风 · 线路',exact=True)).to_be_visible()
    await expect(detail).to_be_visible()
    await expect(detail.get_by_role('heading',name='播放线路与选集',exact=True)).to_be_visible()
    await detail.get_by_role('button',name='关闭详情',exact=True).click()
    await expect(detail).to_have_count(0)
    assert await browsing.locator('video').count() == 0
    assert await browsing.get_by_role('button',name='投屏',exact=True).count() == 0
    await page.evaluate('window.original=document.querySelector("video")')
    await page.locator('video').hover(force=True)
    await expect(left.get_by_role('slider',name='播放进度',exact=True)).to_be_visible()
    await left.get_by_role('combobox',name='倍速',exact=True).select_option('1.5')
    await page.wait_for_function("document.querySelector('video')?.currentTime>.2 && document.querySelector('video')?.readyState>=2")
    assert await page.locator('video').evaluate('v=>v.playbackRate')==1.5
    # Browsing keyboard actions must not seek or pause playback.
    await left.get_by_role('button',name='暂停',exact=True).click()
    before = await page.locator('video').evaluate('v=>v.currentTime')
    await page.get_by_role('separator',name='调整播放器和浏览区宽度').focus()
    await page.keyboard.press('ArrowRight')
    assert abs(await page.locator('video').evaluate('v=>v.currentTime')-before)<.1
    await left.get_by_role('button',name='播放',exact=True).click()
    await left.get_by_role('button',name='投屏',exact=True).click()
    panel = left.get_by_role('dialog',name='DLNA 投屏',exact=True)
    await panel.get_by_role('button',name='测试电视',exact=False).click()
    await expect(panel.get_by_role('button',name='暂停投屏',exact=True)).to_be_visible()
    panel_box=await panel.bounding_box()
    left_box=await left.bounding_box()
    assert panel_box['x']>=left_box['x'] and panel_box['x']+panel_box['width']<=left_box['width']+1,panel_box
    await panel.get_by_role('button',name='停止投屏',exact=True).click()
    await left.get_by_role('button',name='投屏',exact=True).click()
    await panel.get_by_role('button',name='关闭投屏面板',exact=True).click()
    await page.keyboard.press('Control+k')
    await expect(page.get_by_role('dialog',name='多源聚合搜索',exact=True)).to_be_visible()
    assert await page.locator('video').evaluate('v=>v===original')
    await page.keyboard.press('Escape')
    await left.get_by_role('button',name='停止播放',exact=True).click()
    await expect(left.get_by_text('从右侧选择影片开始播放',exact=True)).to_be_visible()
    assert await page.locator('video').count()==0
    await expect(browsing.get_by_label('选择数据源')).to_have_value('demo0')
    assert await page.evaluate('dockCommands.every(Boolean)'),await page.evaluate('dockCommands')
    await page.reload()
    await expect(left.get_by_text('从右侧选择影片开始播放',exact=True)).to_be_visible()
    print('PASS permanent desktop panes; source/episode controls only in persistent browser details; transport and DLNA inside player')
    await page.close()


async def main():
    with tempfile.TemporaryDirectory() as temp:
        folder=Path(temp)
        subprocess.run([os.environ.get('FFMPEG_BINARY','ffmpeg'),'-loglevel','error','-f','lavfi','-i',
                        'testsrc2=size=320x180:rate=24','-t','40','-c:v','libx264','-preset','ultrafast',
                        '-g','48','-hls_time','2','-hls_list_size','0',str(folder/'test.m3u8')],check=True)
        async with async_playwright() as pw:
            browser=await pw.chromium.launch(channel='chrome',headless=True,args=['--autoplay-policy=no-user-gesture-required'])
            await exercise(browser,folder)
            await browser.close()


if __name__=='__main__':asyncio.run(main())
