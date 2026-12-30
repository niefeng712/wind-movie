"""Offline playback integration test after npm run build. Requires Chrome, Playwright and ffmpeg."""
import asyncio
import os
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright

DIST = Path(__file__).resolve().parents[1] / 'dist'
INIT = """
// Mark only the bounded sampler in this same-origin fixture. Playlists no longer send Range.
const request = window.fetch;
window.fetch = (url, opts) => request(url, opts?.cache === 'no-store' ?
  {...opts, headers: {...opts.headers, 'X-Fixture-Probe': '1'}} : opts);
const names = ['暴风', '非凡', '无同名', '无本期', '无地址', '禁搜索'];
localStorage.wind_movie_sources_v1 = JSON.stringify(names.map((name, i) => ({
  name, id:'demo'+i, type:'maccms', enabled:true, priority:i+1, url:'https://wind.test/vod/'+i
})));
window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
  if (cmd !== 'native_fetch_text') return '';
  const url = new URL(args.url);
  const i = Number(url.pathname.split('/').pop());
  const search = url.searchParams.has('wd');
  if (search && i === 5) {
    await new Promise(resolve => setTimeout(resolve, 1400));
    return JSON.stringify({code:1002,msg:'Current API forbids keyword search.'});
  }
  const list = [];
  if (i === 0 || (i !== 2 && (search || url.searchParams.has('ids')))) {
    const labels = Array.from({ length:i === 0 ? 359 : 210 }, (_, j) => '片段'+j);
    labels[0] = '20221101期';
    if (i === 0) labels[357] = '20261224';
    if (i === 1) labels[209] = '20261224期';
    list.push({vod_id:10+i, vod_name:'美凤有约', vod_year:2004, type_name:'综艺',
      vod_play_from:'线路', vod_play_url:i === 4 ? '' :
        labels.map((s, j) => s+'$https://wind.test/'+i+'/'+j+'/test.m3u8').join('#')});
  }
  return JSON.stringify({code:1,list,total:list.length,pagecount:1});
}};
"""


async def exercise(browser, folder, mobile):
    viewport = dict(width=390, height=844) if mobile else dict(width=1366, height=768)
    page = await browser.new_page(viewport=viewport)
    page.set_default_timeout(12000)
    await page.add_init_script(INIT + ("""
    const invoke = window.__TAURI_INTERNALS__.invoke;
    delete window.__TAURI_INTERNALS__;
    window.Capacitor = { isNativePlatform: () => true };
    const nativeFetch = window.fetch;
    window.fetch = async (url, options) => String(url).includes('/vod/') ?
      new Response(await invoke('native_fetch_text', {url})) : nativeFetch(url, options);
    """ if mobile else ''))
    await page.add_init_script("""
    window.castCommands = [];
    window.accept = false;
    window.discoveryCount = 0;
    window.renderer = async (method, args) => {
      if (method === 'discover') {
        window.discoveryCount++;
        return {devices:[{id:'demo',name:'模拟电视',host:'192.168.1.5',service:'urn:schemas-upnp-org:service:AVTransport:1'}]};
      }
      if (method !== 'command' || args.id !== 'demo') throw Error('unexpected bridge arguments');
      window.castCommands.push(args);
      return {status:window.accept ? 200 : 500};
    };
    """)
    await page.add_init_script("""
    window.addEventListener('DOMContentLoaded', () => {
      if (window.Capacitor) {
        window.Capacitor.getPlatform = ()=>'android';
        window.Capacitor.nativePromise = (plugin, method, args) => {
          if (plugin !== 'WindDlna') throw Error(plugin);
          return window.renderer(method, args);
        };
      } else {
        const original = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (cmd,args) => cmd.startsWith('dlna_') ?
          window.renderer(cmd.slice(5),args) : original(cmd,args);
      }
    });
    """)
    requests, playlists, errors = [], [], []
    page.on("pageerror", lambda err: errors.append(str(err)))

    async def serve(route):
        url = urlsplit(route.request.url)
        path = url.path
        if url.hostname != 'wind.test':
            return await route.abort()
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        if path.endswith('m3u8'):
            if 'x-fixture-probe' not in route.request.headers:
                playlists.append(path)
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            if 'x-fixture-probe' not in route.request.headers:
                requests.append((path, time.monotonic()))
            await asyncio.sleep(.45)
            return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate("el=>el.parentElement.parentElement.click()")
    panel = page.locator('section[aria-label="片源切换"]')
    await panel.get_by_text('非凡', exact=True).wait_for()
    assert await panel.get_by_text('无同名', exact=True).count() == 0
    assert await panel.get_by_text('无地址', exact=True).count() == 0
    await page.get_by_role("button", name="20261224", exact=True).click()
    await panel.locator('button:enabled').filter(has_text='非凡').wait_for()
    assert await panel.get_by_text('同集可切换').count() == 0
    assert await panel.get_by_role('button', name='非凡', exact=False).is_enabled()
    for name in ['无同名', '无本期', '无地址', '禁搜索']:
        assert await panel.get_by_text(name, exact=True).count() == 0
    await page.wait_for_function("document.querySelector('video')?.currentTime > 6")
    assert playlists[0] == '/0/357/test.m3u8', playlists
    assert requests[1][1] - requests[0][1] >= .4, requests[:2]
    assert requests[2][1] - requests[1][1] < .4, requests[:3]
    paths = [r[0] for r in requests]
    current_paths = [p for p in paths if p.startswith('/0/357/')]
    assert len(set(current_paths)) == len(current_paths), current_paths
    print('First and warm segment gaps (ms)', [round((requests[i+1][1] - requests[i][1]) * 1000) for i in range(2)])
    await panel.get_by_text('非凡', exact=True).click()
    await page.get_by_text('20261224期 · 非凡 · 线路', exact=True).wait_for()
    await page.wait_for_function("document.querySelector('video')?.currentTime > 6", timeout=5000)
    assert '/1/209/test.m3u8' in playlists and '/1/0/test.m3u8' not in playlists, playlists
    assert await page.evaluate('window.discoveryCount === 0')
    async def click(name):
        if name in ('投屏', '投屏中'):
            await page.locator('video').hover(force=True)
        await page.get_by_role('button', name=name, exact=True).click()
    await click('投屏')
    tv = page.get_by_role('button', name='模拟电视', exact=False)
    await tv.click()
    await page.get_by_text('电视未接受投屏', exact=False).wait_for()
    assert await page.evaluate("!document.querySelector('video').paused")
    await page.evaluate('window.accept = true; window.castCommands = []')
    await tv.click()
    await click('暂停投屏')
    assert await page.evaluate("document.querySelector('video').paused")
    await click('关闭投屏面板')
    await click('投屏中')
    await click('继续投屏')
    await click('停止投屏')
    commands = await page.evaluate('window.castCommands')
    assert await page.evaluate('window.discoveryCount === 1')
    assert [c['action'] for c in commands] == ['SetAVTransportURI','Play','Seek','Pause','Play','Stop'], commands
    assert '<CurrentURI>https://wind.test/1/209/test.m3u8</CurrentURI>' in commands[0]['body']
    await click('投屏')
    await tv.click()
    await page.get_by_role('button', name='暂停投屏').wait_for()
    await click('关闭投屏面板')
    await click('20221101期')
    await page.wait_for_function("window.castCommands.at(-1).action === 'Stop'")
    print('DLNA selection, failure, playback, seek, controls and episode switch passed')
    assert not errors, errors
    print('OK', viewport, playlists)
    await page.close()


async def transient_segment_error(browser, folder):
    page = await browser.new_page()
    page.set_default_timeout(15000)
    await page.add_init_script(INIT)
    requests, lists = [], []

    async def serve(route):
        url = urlsplit(route.request.url)
        path = url.path
        if url.hostname != 'wind.test':
            return await route.abort()
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        if path.endswith('m3u8'):
            if 'x-fixture-probe' not in route.request.headers:
                lists.append(path)
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            if 'x-fixture-probe' not in route.request.headers:
                requests.append(path)
            if path.endswith('/test0.ts') and requests.count(path) == 1:
                return await route.fulfill(status=502, body='Bad Gateway')
            return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate("el=>el.click()")
    await page.wait_for_function("document.querySelector('video')?.currentTime > 4")
    assert lists == ['/0/0/test.m3u8'], lists
    assert requests.count('/0/0/test0.ts') == 2, requests
    assert all(p.startswith('/0/0/') for p in requests), requests
    print('OK transient 502 retried the same fragment without changing episodes')
    await page.close()


async def region_error(browser):
    page = await browser.new_page()
    page.set_default_timeout(10000)
    await page.add_init_script(INIT + """
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.refreshes = 0;
      const feeds = JSON.parse(localStorage.wind_movie_sources_v1);
      feeds[0].playbackRoute = 'direct';
      feeds.splice(1);
      localStorage.wind_movie_sources_v1 = JSON.stringify(feeds);
      window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'get_local_media_proxy_base') return 'http://127.0.0.1:31555';
        // Other feeds may request their own details to populate the switcher.
        if (cmd === 'native_fetch_text' && new URL(args.url).searchParams.get('ids') === '10') window.refreshes++;
        return invoke(cmd, args);
      };
    """)

    async def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname == '127.0.0.1' and url.path == '/media':
            assert url.query.startswith('route=direct&'), url.query
            return await route.fulfill(status=404, body='restricted', headers={
                'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-Wind-Origin',
                'X-Wind-Origin': 'geo-blocked'})
        if url.hostname == 'wind.test' and (url.path == '/' or url.path.startswith('/assets/')):
            return await route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate("el=>el.click()")
    alert = page.get_by_text('地区限制 ·', exact=False)
    await alert.wait_for()
    text = await alert.inner_text()
    assert 'wind.test' in text and '直连' in text and 'm3u8' not in text, text
    assert await page.evaluate('window.refreshes') == 0
    print('OK region error', text)
    await page.close()


async def automatic_failover(browser, folder):
    page = await browser.new_page(viewport=dict(width=1366, height=850))
    page.set_default_timeout(45000)
    await page.add_init_script(INIT.replace('if (i === 1) labels[209]', 'if (i === 1 || i === 3) labels[209]'))
    failures = set()
    recovered = False
    lists = []

    async def serve(route):
        url = urlsplit(route.request.url)
        path = url.path
        if url.hostname != 'wind.test':
            return await route.abort()
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        source = path.split('/')[1]
        if path.endswith('m3u8'):
            if 'x-fixture-probe' not in route.request.headers:
                lists.append(path)
            if source in failures:
                return await route.fulfill(status=502, body='temporary failure')
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            index = int(Path(path).stem.removeprefix('test'))
            if (source == '0' and index >= 12) or (source == '3' and index >= 16):
                while not recovered and source not in failures:
                    await asyncio.sleep(.05)
            if source in failures:
                return await route.fulfill(status=502, body='temporary failure')
            return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.parentElement.parentElement.click()')
    await page.get_by_role('button', name='20261224', exact=True).click()
    await page.wait_for_function("document.querySelector('video')?.currentTime > 6")
    await page.evaluate("""() => {
      const v=document.querySelector('video'); v.volume=.3; v.muted=true; v.playbackRate=1.5;
    }""")
    # A seek beyond a stopped load forces an actual failed fragment rather than
    # merely firing a synthetic UI error.
    failures.update({'0', '1'})
    await page.evaluate("document.querySelector('video').currentTime=24")
    await page.get_by_text('20261224期 · 无本期 · 线路', exact=True).wait_for()
    await page.wait_for_function("document.querySelector('video')?.currentTime>=24")
    state = await page.locator('video').evaluate('v=>[v.volume,v.muted,v.playbackRate]')
    assert state == [.3, True, 1.5], state
    assert '/3/209/test.m3u8' in lists and '/3/0/test.m3u8' not in lists, lists
    assert '/1/209/test.m3u8' in lists, lists
    failures.add('3')
    await page.evaluate("document.querySelector('video').currentTime=34")
    await page.get_by_role('button', name='重试播放', exact=True).wait_for()
    await asyncio.sleep(2)
    # No failed source may recur even after every matched source has failed.
    after = lists[lists.index('/3/209/test.m3u8') + 1:]
    assert not any(p.startswith(('/0/', '/1/')) for p in after), lists
    recovered = True
    failures.clear()
    previous = len(lists)
    await page.get_by_role('button', name='重试播放', exact=True).click()
    await page.wait_for_function("document.querySelector('video')?.currentTime > 34", timeout=9000)
    assert lists[previous:] == ['/3/209/test.m3u8'], lists
    assert await page.locator('video').evaluate('v=>[v.volume,v.muted,v.playbackRate]') == [.3, True, 1.5]
    print('OK automatic same-episode failover retains position, volume, mute and rate')
    await page.close()


async def initial_manifest_recovery(browser, folder):
    page = await browser.new_page()
    await page.add_init_script(INIT.replace('names.map', 'names.slice(0,1).map'))
    attempts = []
    async def serve(route):
        path = urlsplit(route.request.url).path
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        if path.endswith('.m3u8'):
            attempts.append(path)
            if len(attempts) <= 2:
                return await route.fulfill(status=502, body='Bad Gateway')
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')
        return await route.abort()
    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.parentElement.parentElement.click()')
    await page.get_by_role('button', name='20261224', exact=True).click()
    await page.wait_for_function("document.querySelector('video')?.currentTime > 1", timeout=18000)
    assert attempts == ['/0/357/test.m3u8'] * 3, attempts
    print('OK initial 502 retried the same manifest and produced frames')
    await page.close()


async def search_race(browser):
    page = await browser.new_page()
    page.set_default_timeout(7000)
    await page.add_init_script(INIT.replace('names.map', 'names.slice(0,2).map') + """
      const original = window.__TAURI_INTERNALS__.invoke;
      window.cancels = 0;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'cancel_feed') window.cancels++;
        if (cmd !== 'native_fetch_text') return original(cmd, args);
        const url = new URL(args.url), wd = url.searchParams.get('wd');
        if (!wd) return original(cmd, args);
        const slow = url.pathname.endsWith('/1');
        if (wd === 'older') await new Promise(r => window['old' + Number(slow)] = r);
        else if (slow) await new Promise(r => window.finishNew = r);
        return JSON.stringify({list:[{vod_id:7, vod_name:wd + (slow ? 'Slow' : 'Fast')}]});
      };
    """)
    async def serve(route):
        path = urlsplit(route.request.url).path
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        return await route.abort()
    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.wait_for()
    await page.keyboard.press('/')
    box = page.get_by_role('dialog', name='多源聚合搜索').locator('input')
    await box.fill('older')
    await box.press('Enter')
    await page.wait_for_function('!!window.old0 && !!window.old1')
    await box.fill('newer')
    await box.press('Enter')
    await page.get_by_text('newerFast', exact=True).first.wait_for()
    await page.wait_for_function('!!window.finishNew && window.cancels >= 2')
    await page.evaluate('window.finishNew()')
    await page.get_by_text('newerSlow', exact=True).first.wait_for()
    await page.evaluate('''async () => { window.old0(); window.old1();
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))); }''')
    assert await box.input_value() == 'newer'
    assert await page.get_by_text('newerFast', exact=True).first.is_visible()
    assert not await page.get_by_text('olderFast', exact=True).count()
    print('OK partial results, cancellation and late searches')
    await page.close()


async def android_transport(browser, folder):
    # No live feeds. The ordinary WebView path is down, the direct native
    # transport returns a real test playlist and real MPEG-TS bytes.
    import base64
    page = await browser.new_page(viewport=dict(width=390, height=844))
    page.set_default_timeout(15000)
    seen = []
    async def transport(args):
        path = urlsplit(args['url']).path
        seen.append(path)
        assert path.startswith('/0/0/')
        file = folder / Path(path).name
        return dict(url=args['url'], status=200, data=base64.b64encode(file.read_bytes()).decode() if args['binary'] else file.read_text())
    await page.expose_function('nativeMedia', transport)
    await page.add_init_script(INIT.replace('names.map', 'names.slice(0,1).map') + """
      const original = window.__TAURI_INTERNALS__.invoke;
      delete window.__TAURI_INTERNALS__;
      window.Capacitor = {
        getPlatform: () => 'android', isNativePlatform: () => true,
        isPluginAvailable: name => name === 'WindTransport',
        nativePromise: async (name, method, args) => {
          if (method === 'cancel') return;
          if (name !== 'WindTransport' || method !== 'get') throw Error('unexpected plugin');
          if (args.url.includes('/vod/')) return {url:args.url, status:200, data:await original('native_fetch_text', args)};
          return window.nativeMedia(args);
        }
      };
    """)
    async def serve(route):
        path = urlsplit(route.request.url).path
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        return await route.fulfill(status=502, body='Gateway failure')
    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.click()')
    await page.wait_for_function("document.querySelector('video')?.currentTime > 2")
    assert seen[:2] == ['/0/0/test.m3u8', '/0/0/test0.ts'], seen
    print('OK Android bridge fallback after 502 produced frames')
    await page.close()


async def file_recovery(browser, folder):
    page = await browser.new_page()
    await page.add_init_script(INIT.replace('names.map', 'names.slice(0,1).map').replace('test.m3u8', 'test.mp4'))
    attempts = []
    async def serve(route):
        path = urlsplit(route.request.url).path
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        if path.endswith('.mp4'):
            attempts.append((path, route.request.headers.get('range')))
            if len(attempts) == 1:
                return await route.fulfill(status=502, body='Gateway failure')
            data = (folder/'test.mp4').read_bytes()
            offset = int((attempts[-1][1] or 'bytes=0-').split('=')[1].split('-')[0])
            return await route.fulfill(status=206, body=data[offset:], content_type='video/mp4', headers={
                'Content-Range':f'bytes {offset}-{len(data)-1}/{len(data)}', 'Accept-Ranges':'bytes'})
        return await route.abort()
    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.click()')
    await page.wait_for_function("document.querySelector('video')?.currentTime > 1", timeout=9000)
    assert len(attempts) >= 2 and all(p == '/0/0/test.mp4' and r for p,r in attempts), attempts
    print('OK MP4 Range retry produced frames')
    await page.close()


async def main():
    with tempfile.TemporaryDirectory() as temp:
        async with async_playwright() as pw:
            folder = Path(temp)
            subprocess.run([os.environ.get('FFMPEG_BINARY', 'ffmpeg'), '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
                            '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-hls_time', '2',
                            '-hls_list_size', '0', str(folder/'test.m3u8')], check=True)
            browser = await pw.chromium.launch(channel='chrome', headless=True, args=['--autoplay-policy=no-user-gesture-required'])
            await search_race(browser)
            await initial_manifest_recovery(browser, folder)
            await region_error(browser)
            await transient_segment_error(browser, folder)
            await automatic_failover(browser, folder)
            for mobile in (False, True):
                await exercise(browser, folder, mobile)
            subprocess.run([os.environ.get('FFMPEG_BINARY', 'ffmpeg'), '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
                            '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-movflags', '+faststart', str(folder/'test.mp4')], check=True)
            outcomes = await asyncio.gather(file_recovery(browser, folder), android_transport(browser, folder), return_exceptions=True)
            for result in outcomes:
                if isinstance(result, Exception):
                    print('Playback failure:', str(result)[:200])
            for result in outcomes:
                if isinstance(result, Exception):
                    raise result
            await browser.close()


if __name__ == '__main__':
    asyncio.run(main())
