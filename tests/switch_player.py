"""Offline playback integration test after npm run build. Requires Chrome, Playwright and ffmpeg."""
import asyncio
import os
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import async_playwright

DIST = Path(__file__).resolve().parents[1] / 'dist'
INIT = """
const names = ['暴风', '非凡', '无同名', '无本期', '无地址', '禁搜索'];
localStorage.wind_movie_sources_v1 = JSON.stringify(names.map((name, i) => ({
  name, id:'demo'+i, type:'maccms', enabled:true, priority:i+1, url:'https://wind.test/vod/'+i
})));
window.playbackLog = [];
window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
  if (cmd === 'log_playback_event') { window.playbackLog.push(args.event); return; }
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
            # The HLS playlist loader uses XHR. Speed probes use fetch, and
            # now request complete manifests rather than partial byte ranges.
            if route.request.resource_type == 'xhr':
                playlists.append(path)
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            if route.request.headers.get('range') != 'bytes=0-262143':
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
    await panel.locator('button').filter(has_text='非凡').get_by_text('采样', exact=False).wait_for()
    assert await panel.get_by_text('等待空闲测速').count() == 0
    assert await panel.get_by_role('button', name='非凡', exact=False).is_enabled()
    for name in ['无同名', '无本期', '无地址', '禁搜索']:
        assert await panel.get_by_text(name, exact=True).count() == 0
    await page.wait_for_function("document.querySelector('video')?.currentTime > 6")
    assert playlists[0] == '/0/357/test.m3u8', playlists
    assert requests[1][1] - requests[0][1] < .4, requests[:2]
    paths = [r[0] for r in requests]
    current_paths = [p for p in paths if p.startswith('/0/357/')]
    assert len(set(current_paths)) == len(current_paths), current_paths
    print('Adjacent segment start gap (ms)', round((requests[1][1] - requests[0][1]) * 1000))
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
            if route.request.resource_type == 'xhr':
                lists.append(path)
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            if route.request.headers.get('range') != 'bytes=0-262143':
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


async def initial_manifest_recovery(browser, folder):
    page = await browser.new_page()
    page.set_default_timeout(15000)
    await page.add_init_script(INIT + """
      localStorage.wind_movie_sources_v1 = JSON.stringify(JSON.parse(localStorage.wind_movie_sources_v1).slice(0,1));
      window.reconnecting = false;
      new MutationObserver(() => {
        if (document.body?.innerText.includes('正在自动重连')) window.reconnecting = true;
      }).observe(document, {childList:true, subtree:true});
    """)
    attempts = []

    async def serve(route):
        url = urlsplit(route.request.url)
        path = url.path
        if url.hostname != 'wind.test':
            return await route.abort()
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        if path.endswith('m3u8'):
            attempts.append(path)
            if not await page.evaluate('window.reconnecting'):
                return await route.fulfill(status=502, body='gateway unavailable')
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate("el=>el.click()")
    await page.wait_for_function("window.reconnecting && document.querySelector('video')?.currentTime > 1")
    assert 2 <= len(attempts) <= 4 and set(attempts) == {'/0/0/test.m3u8'}, attempts
    print('PASS first manifest recovered after fatal 502; requests:', len(attempts))
    await page.close()


async def incremental_search(browser):
    page = await browser.new_page()
    page.set_default_timeout(8000)
    await page.add_init_script(INIT + """
      localStorage.wind_movie_sources_v1 = JSON.stringify(JSON.parse(localStorage.wind_movie_sources_v1).slice(0,2));
      const original = window.__TAURI_INTERNALS__.invoke;
      window.blocked = {};
      window.cancelled = [];
      window.revision = 0;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'network_revision') return String(window.revision);
        if (cmd === 'cancel_feed') { window.cancelled.push(args.requestId); return; }
        if (cmd !== 'native_fetch_text') return original(cmd, args);
        const url = new URL(args.url), word = url.searchParams.get('wd');
        if (!word) return original(cmd, args);
        if (!window.revision && url.pathname.endsWith('/1')) await new Promise(resolve => {
          window.blocked[word] = {resolve, id:args.requestId};
        });
        const title = (window.revision ? 'recovered-' : '') + word + url.pathname.slice(-1);
        return JSON.stringify({list:[{vod_id:1,vod_name:title}]});
      };
    """)

    async def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname == 'wind.test' and (url.path == '/' or url.path.startswith('/assets/')):
            return await route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.wait_for()
    await page.keyboard.press('Control+k')
    modal = page.get_by_role('dialog', name='多源聚合搜索')
    query = modal.get_by_role('textbox')
    for term in ['older', 'newer']:
        await query.fill(term)
        await query.press('Enter')
        await modal.get_by_text(term + '0', exact=True).wait_for()
    await page.wait_for_function('cancelled.includes(blocked.older.id)')
    await page.evaluate('blocked.newer.resolve()')
    await modal.get_by_text('newer1', exact=True).wait_for()
    await page.evaluate('blocked.older.resolve()')
    await page.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    assert await modal.get_by_text('older0', exact=True).count() == 0
    assert await modal.get_by_text('newer0', exact=True).count() == 1
    assert await query.input_value() == 'newer'
    await page.evaluate('window.revision++')
    await modal.get_by_text('recovered-newer1', exact=True).wait_for()
    assert await modal.get_by_text('newer1', exact=True).count() == 0
    print('PASS fast source visible before slow source; superseded search cancelled')
    await page.close()


async def retry_after_network_change(browser, folder):
    page = await browser.new_page()
    page.set_default_timeout(20000)
    await page.add_init_script(INIT + """
      localStorage.wind_movie_sources_v1 = JSON.stringify(JSON.parse(localStorage.wind_movie_sources_v1).slice(0,2));
      window.revision = 0;
      const previous = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd,args) =>
        cmd === 'network_revision' ? Promise.resolve(String(window.revision)) : previous(cmd,args);
    """)
    attempts, probes = [], []
    recovered = False

    async def serve(route):
        url = urlsplit(route.request.url)
        path = url.path
        if url.hostname != 'wind.test':
            return await route.abort()
        if path == '/' or path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
        if path.endswith('.m3u8'):
            # After playback resumes, fetch may probe the failed alternative
            # before we inspect the player. HLS.js loads its manifest via XHR.
            if route.request.resource_type == 'fetch':
                probes.append(path)
            else:
                attempts.append(path)
            if not recovered or not path.startswith('/0/0/'):
                return await route.fulfill(status=410, body='unavailable')
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate("el=>el.click()")
    await page.get_by_text('20221101期 · 非凡 · 线路', exact=True).wait_for()
    await page.get_by_role('button', name='重试播放', exact=True).wait_for()
    assert attempts == ['/0/0/test.m3u8', '/1/0/test.m3u8'], attempts
    recovered = True
    started = time.monotonic()
    await page.evaluate('window.revision++')
    await page.wait_for_function("document.querySelector('video')?.currentTime > .25")
    await page.get_by_text('20221101期 · 暴风 · 线路', exact=True).wait_for()
    assert attempts[-1] == '/0/0/test.m3u8', attempts
    print('PASS previously failed source usable after revision, recovery ms:', round((time.monotonic()-started)*1000),
          'playback:', attempts, 'probes:', probes)
    await page.close()


async def native_file_playback(browser, folder, mobile):
    page = await browser.new_page()
    page.set_default_timeout(12000)
    await page.add_init_script(INIT + """
      localStorage.wind_movie_sources_v1 = JSON.stringify(JSON.parse(localStorage.wind_movie_sources_v1).slice(0,1));
      window.revision = 0;
      const fixture = JSON.stringify({code:1,list:[{vod_id:7,vod_name:'文件测试',
        vod_play_url:'正片$https://wind.test/video.mp4?name=other.m3u8'}],total:1,pagecount:1});
      window.__TAURI_INTERNALS__.invoke = async cmd => {
        if (cmd === 'network_revision') return String(window.revision);
        if (cmd === 'get_local_media_proxy_base') return 'http://127.0.0.1:31555';
        if (cmd === 'native_fetch_text') return fixture;
        return '';
      };
    """ + ("""
      delete window.__TAURI_INTERNALS__;
      window.Capacitor = { isNativePlatform: () => true };
      const nativeFetch = window.fetch;
      window.fetch = (url, options) => String(url).includes('/vod/') ?
        Promise.resolve(new Response(fixture)) : nativeFetch(url, options);
    """ if mobile else ''))
    requests = []
    data = (folder/'video.mp4').read_bytes()

    async def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname != 'wind.test':
            return await route.abort()
        if url.path == '/' or url.path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        if url.path == '/video.mp4':
            requested = route.request.headers.get('range')
            requests.append((url.query, route.request.resource_type))
            if len(requests) == 1:
                return await route.fulfill(status=502, body='temporary error')
            headers = {'Accept-Ranges':'bytes'}
            if not requested:
                return await route.fulfill(body=data, content_type='video/mp4', headers=headers)
            start, end = requested.removeprefix('bytes=').split('-')
            first, last = int(start), min(int(end) if end else len(data)-1, len(data)-1)
            headers['Content-Range'] = f'bytes {first}-{last}/{len(data)}'
            return await route.fulfill(status=206, body=data[first:last+1], content_type='video/mp4', headers=headers)
        return await route.abort()

    await page.route('**/*', serve)
    await page.goto('https://wind.test')
    started = time.monotonic()
    await page.locator('[aria-label="播放 文件测试"]').first.evaluate("el=>el.click()")
    await page.wait_for_function("document.querySelector('video')?.currentTime > .25")
    playing = round((time.monotonic()-started)*1000)
    await page.evaluate("""() => {
        const v = document.querySelector('video');
        v.currentTime = 5;
        v.addEventListener('emptied', () => window.interrupted = true);
        if (window.Capacitor) window.dispatchEvent(new Event('online'));
        else { window.revision++; window.dispatchEvent(new Event('focus')); }
    }""")
    await page.wait_for_function("document.querySelector('video')?.currentTime > 6")
    assert not await page.evaluate('Boolean(window.interrupted)')
    assert len(requests) >= 2 and all(r == ('name=other.m3u8', 'media') for r in requests), requests
    print('PASS native MP4', 'mobile' if mobile else 'desktop', 'playing >250ms after', playing, 'ms')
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
    events = await page.evaluate('window.playbackLog')
    assert any(e.get('origin') == 'geo-blocked' and e.get('status') == 404 for e in events), events
    assert not any('刷新' in e['action'] for e in events), events
    print('OK region error', text)
    await page.close()


async def direct_then_relay(browser, folder):
    for mode in ('direct', 'refused', 'expired', 'unchanged', 'prefer-direct'):
        page = await browser.new_page()
        page.set_default_timeout(20000)
        await page.add_init_script(INIT + f"const mode = '{mode}';" + """
          const source = JSON.parse(localStorage.wind_movie_sources_v1)[0];
          if (mode === 'prefer-direct') source.playbackRoute = 'direct';
          localStorage.wind_movie_sources_v1 = JSON.stringify([source]);
          const invoke = window.__TAURI_INTERNALS__.invoke;
          window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
            if (cmd === 'get_local_media_proxy_base') return 'http://127.0.0.1:31555';
            if (cmd === 'log_playback_event' && mode === 'refused') {
              await invoke(cmd, args);
              throw new Error('diagnostics unavailable');
            }
            const result = await invoke(cmd, args);
            // A fresh lookup returns a new URL that is only reachable without the relay.
            if (cmd === 'native_fetch_text' && !new URL(args.url).searchParams.has('ids') && mode === 'expired')
              return result.replace('/0/0/test.m3u8', '/expired/test.m3u8');
            return result;
          };
        """)
        direct, relayed = [], []

        async def serve(route):
            url = urlsplit(route.request.url)
            path = url.path
            headers = {'Access-Control-Allow-Origin': '*'}
            if url.hostname == '127.0.0.1':
                if path == '/media':
                    relayed.append(url.query)
                    if mode == 'unchanged':
                        headers.update({'Access-Control-Expose-Headers': 'X-Wind-Origin',
                                        'X-Wind-Origin': 'upstream'})
                        return await route.fulfill(status=404, headers=headers, body='private-response')
                    if mode == 'expired':
                        return await route.fulfill(status=404, headers=headers, body='not found')
                    name, kind = 'test.m3u8', 'application/vnd.apple.mpegurl'
                else:
                    name, kind = Path(path).name, 'video/mp2t'
                return await route.fulfill(path=folder/name, content_type=kind, headers=headers)
            if url.hostname != 'wind.test':
                return await route.abort()
            if path == '/' or path.startswith('/assets/'):
                return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
            if path.endswith('.m3u8'):
                direct.append(path)
                if path == '/expired/test.m3u8' or mode == 'unchanged':
                    return await route.fulfill(status=404, body='expired')
                if mode == 'refused':
                    return await route.abort()
                return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
            if path.endswith('.ts'):
                return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')
            return await route.abort()

        await page.route('**/*', serve)
        await page.goto('https://wind.test')
        await page.locator('[aria-label="播放 美凤有约"]').first.evaluate("el=>el.click()")
        await page.wait_for_function("""document.querySelector('video')?.currentTime > 4 ||
                                     document.body.innerText.includes('重试播放')""")
        if mode == 'unchanged':
            await page.get_by_text('上游响应 · 播放列表 · HTTP 404', exact=True).wait_for()
            await page.wait_for_function("window.playbackLog.some(e => e.action === '无可用同集备用源')")
            events = await page.evaluate('window.playbackLog')
            actions = [e['action'] for e in events]
            assert actions.count('开始刷新地址') == actions.count('刷新地址未变') == 1, actions
            assert '当前源播放失败' in actions and '恢复播放' not in actions, actions
            assert any(e.get('origin') == 'upstream' and e.get('status') == 404 for e in events), events
            assert 'private-response' not in str(events), events
            print('PASS ordinary 404 keeps player behavior and reports unchanged refresh')
            await page.close()
            continue
        assert await page.locator('video').evaluate('v=>v.currentTime > 4'), (mode, direct, relayed)
        if mode == 'prefer-direct':
            assert not direct and relayed and relayed[0].startswith('route=direct&'), (direct, relayed)
        elif mode == 'expired':
            assert direct[0] == '/expired/test.m3u8' and direct[-1] == '/0/0/test.m3u8', direct
            assert relayed and all('expired' in query for query in relayed), relayed
        else:
            assert direct and set(direct) == {'/0/0/test.m3u8'}, direct
        if mode == 'refused':
            assert relayed and relayed[0].startswith('route=auto&'), relayed
        elif mode == 'direct':
            assert not relayed, relayed
        if mode in ('expired', 'refused'):
            events = await page.evaluate('window.playbackLog')
            trace = int(parse_qs(relayed[0])['trace'][0])
            assert events and all(e['trace'] == trace for e in events), events
            assert any(e['route'] == 'WebView' and e['action'] == '播放请求失败' for e in events), events
            actions = [e['action'] for e in events]
            assert '改用本机中转' in actions and '恢复播放' in actions, actions
            if mode == 'expired':
                assert '刷新地址已变化' in actions, actions
            assert 'm3u8' not in str(events) and '127.0.0.1' not in str(events), events
        print('PASS desktop playback route', mode)
        await page.close()


async def automatic_failover(browser, folder):
    page = await browser.new_page(viewport=dict(width=1366, height=850))
    page.set_default_timeout(45000)
    await page.add_init_script(INIT.replace('if (i === 1) labels[209]', 'if (i === 1 || i === 3) labels[209]'))
    failures = set()
    restored = False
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
            if route.request.resource_type == 'xhr':
                lists.append(path)
            if source in failures:
                return await route.fulfill(status=502, body='temporary failure')
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if path.endswith('.ts'):
            index = int(Path(path).stem.removeprefix('test'))
            if (source == '0' and index >= 12) or (source == '3' and index >= 16):
                while not restored and source not in failures:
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
    events = await page.evaluate('window.playbackLog')
    assert len({e['trace'] for e in events if e['action'] == '自动同集换源'}) == 1, events
    assert sum(e['action'] == '自动同集换源' for e in events) == 2, events
    assert any(e['action'] == '恢复播放' for e in events), events
    restored = True
    failures.clear()
    await page.get_by_role('button', name='重试播放', exact=True).click()
    await page.wait_for_function("document.querySelector('video')?.currentTime > 34 && !document.querySelector('video').paused", timeout=6000)
    assert await page.locator('video').evaluate('v=>[v.volume,v.muted,v.playbackRate]') == [.3, True, 1.5]
    print('OK automatic same-episode failover retains position, volume, mute and rate')
    await page.close()


async def main():
    with tempfile.TemporaryDirectory() as temp:
        async with async_playwright() as pw:
            folder = Path(temp)
            ffmpeg = [os.environ.get('FFMPEG_BINARY', 'ffmpeg'), '-loglevel', 'error',
                      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24']
            subprocess.run([*ffmpeg, '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-hls_time', '2',
                            '-hls_list_size', '0', str(folder/'test.m3u8')], check=True)
            # Generate MP4 independently: CI's FFmpeg 7.0.2 crashes remuxing the HLS fixture.
            subprocess.run([*ffmpeg, '-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast',
                            '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(folder/'video.mp4')], check=True)
            browser = await pw.chromium.launch(channel='chrome', headless=True, args=['--autoplay-policy=no-user-gesture-required'])
            await region_error(browser)
            await initial_manifest_recovery(browser, folder)
            await incremental_search(browser)
            await retry_after_network_change(browser, folder)
            await transient_segment_error(browser, folder)
            await automatic_failover(browser, folder)
            await direct_then_relay(browser, folder)
            for mobile in (False, True):
                await native_file_playback(browser, folder, mobile)
                await exercise(browser, folder, mobile)
            await browser.close()


if __name__ == '__main__':
    asyncio.run(main())
