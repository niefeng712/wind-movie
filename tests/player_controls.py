"""Playback controls fade after three idle seconds and wake on player activity."""
import asyncio
import os
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright

from switch_player import DIST, INIT


# Opacity is intentionally checked: Playwright considers opacity:0 elements visible.
CONTROLS_PAINTED = """() => {
  let el = document.querySelector('input[aria-label="播放进度"]');
  if (!el) return false;
  for (el = el.parentElement; el; el = el.parentElement) {
    const css = getComputedStyle(el);
    if (+css.opacity === 0 || css.visibility === 'hidden' || css.display === 'none') return false;
  }
  return true;
}"""


async def assert_controls(page, visible):
    # CSS fades use the compositor clock, while the three-second timer is paused.
    for _ in range(50):
        if await page.evaluate(CONTROLS_PAINTED) == visible:
            return
        await asyncio.sleep(.05)
    raise AssertionError(f'Expected controls to be {"shown" if visible else "hidden"}')


async def check_idle_controls(page):
    video = page.locator('video')
    await page.wait_for_function("document.querySelector('video')?.currentTime > .3")
    height = await page.get_by_role('slider', name='播放进度', exact=True).evaluate(
        'el=>el.parentElement.parentElement.getBoundingClientRect().height')
    assert height <= 100, f'Playback controls take too much picture height: {height}'
    await page.clock.pause_at(await page.evaluate('Date.now() + 100'))
    # Playback starts with the pointer elsewhere; no initial mouse move is required.
    await page.clock.fast_forward(3400)
    await assert_controls(page, False)

    box = await video.bounding_box()
    x, y = box['x'] + box['width']/2, box['y'] + box['height']/3

    # WebView can emit boundary/move events again without any cursor movement.
    # Repainting the video or its fading controls must not keep restarting idle.
    await page.mouse.move(x + 16, y)
    await assert_controls(page, True)
    for _ in range(7):
        await page.locator('video').dispatch_event('pointermove', dict(
            clientX=x + 16, clientY=y, pointerId=1, pointerType='mouse'))
        await page.clock.fast_forward(500)
    await assert_controls(page, False)

    await page.mouse.move(x, y)
    await assert_controls(page, True)
    await page.clock.fast_forward(2900)
    await assert_controls(page, True)
    await page.mouse.move(x + 8, y)
    await page.clock.fast_forward(2900)
    await assert_controls(page, True)
    await page.clock.fast_forward(400)
    await assert_controls(page, False)

    # Leaving starts the same three-second grace period, rather than hiding immediately.
    await page.mouse.move(x, y)
    await page.mouse.move(0, 0)
    await page.clock.fast_forward(2900)
    await assert_controls(page, True)
    await page.clock.fast_forward(400)
    await assert_controls(page, False)
    await page.mouse.move(x, y)
    await assert_controls(page, True)

    # Pausing must cancel any pending hide and keep all controls usable.
    await page.get_by_role('button', name='暂停', exact=True).click()
    await page.clock.fast_forward(5000)
    await assert_controls(page, True)
    await page.get_by_role('button', name='播放', exact=True).click()
    await page.mouse.move(0, 0)
    await page.clock.fast_forward(3400)
    await assert_controls(page, False)


async def exercise(browser, folder, mobile):
    page = await browser.new_page(viewport=dict(width=390, height=844) if mobile else
                                  dict(width=1366, height=850), has_touch=mobile)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    await page.add_init_script(INIT + ("""
      const invoke = window.__TAURI_INTERNALS__.invoke;
      delete window.__TAURI_INTERNALS__;
      window.Capacitor = {isNativePlatform: () => true};
      const originalFetch = window.fetch;
      window.fetch = async (url, options) => String(url).includes('/vod/') ?
        new Response(await invoke('native_fetch_text', {url})) : originalFetch(url, options);
    """ if mobile else """
      const original = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args) => cmd === 'set_player_dock' ?
        {width:innerWidth/2,windowWidth:innerWidth,browserWidth:innerWidth/2} : original(cmd,args);
    """))

    async def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname != 'wind.test':
            return await route.abort()
        if url.path == '/' or url.path.startswith('/assets/'):
            return await route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        if url.path.endswith('.m3u8'):
            return await route.fulfill(path=folder/'test.m3u8', content_type='application/vnd.apple.mpegurl')
        if url.path.endswith('.ts'):
            return await route.fulfill(path=folder/Path(url.path).name, content_type='video/mp2t')
        return await route.abort()

    await page.route('**/*', serve)
    await page.clock.install()
    await page.goto('https://wind.test')
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.click()')
    await check_idle_controls(page)
    # Fullscreen uses the same idle behavior in the permanent desktop pane.
    if not mobile:
        await page.locator('video').hover()
        await page.get_by_role('button', name='全屏', exact=True).click()
        await page.wait_for_function('Boolean(document.fullscreenElement)')
        await page.clock.fast_forward(3400)
        await assert_controls(page, False)
        await page.mouse.move(100, 120)
        await assert_controls(page, True)
        await page.get_by_role('button', name='退出全屏', exact=True).click()
    else:
        await page.locator('video').tap()
        await assert_controls(page, True)
        # Some touch devices consume the first tap to reveal the controls.
        if not await page.locator('video').evaluate('video => video.paused'):
            await page.get_by_role('button', name='暂停', exact=True).click()
        await page.clock.fast_forward(5000)
        await assert_controls(page, True)
    assert not errors, errors
    print('PASS', 'Android' if mobile else 'Windows', 'idle controls, movement, leave, pause and resume')
    await page.close()


async def main():
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        subprocess.run([os.environ.get('FFMPEG_BINARY', 'ffmpeg'), '-loglevel', 'error', '-f', 'lavfi',
                        '-i', 'testsrc2=size=320x180:rate=24', '-t', '60', '-c:v', 'libx264',
                        '-preset', 'ultrafast', '-g', '48', '-hls_time', '2', '-hls_list_size', '0',
                        str(folder/'test.m3u8')], check=True)
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(channel='chrome', headless=True,
                args=['--autoplay-policy=no-user-gesture-required'])
            await exercise(browser, folder, False)
            await exercise(browser, folder, True)
            await browser.close()


if __name__ == '__main__':
    asyncio.run(main())
