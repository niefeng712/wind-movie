"""Play generated encrypted HLS in small network chunks, including a seek."""
import asyncio
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time

from playwright.async_api import async_playwright
from switch_player import DIST, INIT


async def exercise(browser, origin):
    page = await browser.new_page(viewport=dict(width=1366,height=850))
    page.set_default_timeout(15000)
    await page.add_init_script(INIT.replace('https://wind.test',origin) + """
      localStorage.wind_movie_sources_v1=JSON.stringify(JSON.parse(localStorage.wind_movie_sources_v1).slice(0,1));
    """
    )
    await page.goto(origin)
    await page.locator('[aria-label="播放 美凤有约"]').first.evaluate('el=>el.click()')
    await page.wait_for_function("document.querySelector('video')?.currentTime > 1",timeout=25000)
    await page.locator('video').evaluate('video=>video.currentTime=12')
    await page.wait_for_function("document.querySelector('video')?.currentTime > 22",timeout=25000)
    assert not await page.get_by_text('视频解码失败',exact=False).count()
    assert not await page.locator('video').evaluate('video=>Boolean(video.error)')
    print('PASS encrypted HLS, chunked transport, seek and continuous playback without a source switch')
    await page.close()


async def main():
    with tempfile.TemporaryDirectory() as temp:
        folder=Path(temp)
        (folder/'secret.key').write_bytes(os.urandom(16))
        (folder/'key-info').write_text('secret.key\n'+str(folder/'secret.key')+'\n',encoding='utf-8')
        subprocess.run([os.environ.get('FFMPEG_BINARY','ffmpeg'),'-loglevel','error','-f','lavfi','-i',
            'testsrc2=size=1280x720:rate=24','-f','lavfi','-i','sine=frequency=1000:sample_rate=48000',
            '-t','36','-c:v','libx264','-preset','ultrafast','-b:v','1800k','-g','48',
            '-c:a','aac','-b:a','96k','-hls_time','2','-hls_list_size','0',
            '-hls_key_info_file',str(folder/'key-info'),str(folder/'test.m3u8')],check=True)
        class Handler(SimpleHTTPRequestHandler):
            def do_GET(self):
                path=self.path.split('?',1)[0]
                if path.endswith('.m3u8') or path.endswith('.ts') or path.endswith('.key'):
                    file=folder/Path(path).name
                else:
                    file=DIST/('index.html' if path=='/' else path.lstrip('/'))
                if not file.is_file():
                    self.send_error(404);return
                body=file.read_bytes()
                kind=('application/vnd.apple.mpegurl' if path.endswith('.m3u8') else
                      'video/mp2t' if path.endswith('.ts') else
                      'application/javascript' if path.endswith('.js') else
                      'text/css' if path.endswith('.css') else 'text/html')
                self.send_response(200);self.send_header('Content-Type',kind)
                self.send_header('Content-Length',str(len(body)));self.end_headers()
                try:
                    if path.endswith('.ts'):
                        for start in range(0,len(body),12013):
                            self.wfile.write(body[start:start+12013]);self.wfile.flush();time.sleep(.002)
                    else:self.wfile.write(body)
                except (BrokenPipeError,ConnectionResetError):pass
            def log_message(self,*args):pass
        server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            async with async_playwright() as pw:
                browser=await pw.chromium.launch(channel='chrome',headless=True,
                    args=['--autoplay-policy=no-user-gesture-required'])
                await exercise(browser,f'http://127.0.0.1:{server.server_port}')
                await browser.close()
        finally:server.shutdown();server.server_close()


if __name__=='__main__':asyncio.run(main())
