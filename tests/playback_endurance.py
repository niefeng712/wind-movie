"""Opt-in, 1x browser soak on a generated HLS fixture; no imported feed data."""
import asyncio
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

from playwright.async_api import async_playwright
from switch_player import DIST, INIT


async def exercise(folder):
    subprocess.run([os.environ['FFMPEG_BINARY'], '-loglevel', 'error', '-f', 'lavfi', '-i',
                    'testsrc2=size=160x90:rate=10', '-t', '3650', '-c:v', 'libx264', '-preset',
                    'ultrafast', '-g', '60', '-hls_time', '6', '-hls_list_size', '0',
                    str(folder / 'test.m3u8')], check=True)
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(channel='chrome', args=['--autoplay-policy=no-user-gesture-required'])
        page = await browser.new_page()
        await page.add_init_script(INIT.replace('names.map', 'names.slice(0,1).map'))
        errors = []
        page.on('pageerror', lambda err: errors.append(str(err)))
        failed = None
        recovery = None

        async def serve(route):
            nonlocal failed, recovery
            path = urlsplit(route.request.url).path
            if path == '/' or path.startswith('/assets/'):
                return await route.fulfill(path=DIST / (path.strip('/') or 'index.html'))
            if not path.startswith('/0/0/'):
                return await route.abort()
            if path.endswith('.m3u8'):
                return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
            if path.endswith('/test45.ts'):
                if failed is None:
                    failed = time.monotonic()
                    return await route.fulfill(status=502, body='temporary failure')
                if recovery is None:
                    recovery = round((time.monotonic() - failed) * 1000)
            return await route.fulfill(path=folder/Path(path).name, content_type='video/mp2t')

        await page.route('**/*', serve)
        await page.goto('https://wind.test')
        start = time.monotonic()
        await page.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.click()')
        await page.wait_for_function("document.querySelector('video')?.currentTime > 0")
        print('First frame observed (ms)', round((time.monotonic() - start) * 1000), flush=True)
        await page.evaluate("""() => {
          const v = document.querySelector('video'); window.waits = 0;
          v.addEventListener('waiting', () => { if (!v.seeking) window.waits++; });
          v.currentTime = 150;
        }""")
        await page.wait_for_function("document.querySelector('video').currentTime > 151")
        await page.evaluate("document.querySelector('video').currentTime = 10")
        await page.wait_for_function("document.querySelector('video').currentTime < 20 && !document.querySelector('video').seeking")
        start = time.monotonic()
        for minute in range(1, 61):
            await page.wait_for_function("position => document.querySelector('video').currentTime >= position",
                                         arg=10+60*minute, polling=1000, timeout=95000)
            assert not errors, errors[:1]
            if minute % 5 == 0:
                print('minutes', minute, 'wall seconds', round(time.monotonic()-start, 1), 'waits',
                      await page.evaluate('window.waits'), '502 retry ms', recovery, flush=True)
        assert recovery is not None
        assert await page.locator('video').evaluate('v=>v.playbackRate === 1 && !v.error')
        await browser.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as temp:
        asyncio.run(exercise(Path(temp)))
