"""Source file round-trip in the web app and mocked desktop/Android bridges."""
import json
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parents[1] / 'dist'
URL = 'https://demo.invalid/api.php/provide/vod/at/xml/'
INIT = """
localStorage.wind_movie_sources_v1 = JSON.stringify([{
  id:'original', name:'已有源', type:'maccms', enabled:false, url:'https://old.invalid/', useProxy:false
}]);
window.saves = [];
window.save = async (args) => {
  saves.push(args);
  if (window.failure) throw Error('test failure');
  return { cancelled: !!window.cancel };
};
"""
BRIDGES = {
    'desktop': """window.__TAURI_INTERNALS__ = {invoke: async (cmd,args) => {
      if (cmd==='save_json_file') return save(args);
      if (cmd==='get_app_logs') return {lines:[],updateLines:[]};
      return '';
    }};""",
    'android': """window.Capacitor = {isNativePlatform:()=>true,getPlatform:()=>'android',
      nativePromise: (plugin,cmd,args) => {
        if(plugin==='WindExport' && cmd==='save') return save(args);
        throw Error('unexpected request');
      }};""",
    'web': '',
}


def exercise(browser, platform):
    page = browser.new_page(viewport=dict(width=390 if platform == 'android' else 1366, height=850))
    page.set_default_timeout(4500)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(INIT + BRIDGES[platform])

    def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname == 'wind.test' and (url.path == '/' or url.path.startswith('/assets/')):
            return route.fulfill(path=DIST / (url.path.strip('/') or 'index.html'))
        return route.abort()

    page.route('**/*', serve)
    page.goto('https://wind.test')
    def click(label):
        page.get_by_role('button', name=label, exact=True).click()
    click('源管理')
    click('添加数据源')
    page.get_by_label('源名称', exact=True).fill('本地 XML')
    page.get_by_role('combobox', name='源类型').select_option(label='苹果 CMS v10 XML 接口')
    page.get_by_label('接口地址 (URL)').fill(URL)
    click('保存数据源')
    page.get_by_text('本地 XML', exact=True).wait_for()
    if platform == 'desktop':
        page.get_by_label('本地 XML播放网络').select_option(label='优先直连')
        assert page.get_by_label('本地 XML接口网络').input_value() == 'auto'
    if platform == 'web':
        with page.expect_download() as download:
            click('导出源')
        assert download.value.suggested_filename == 'wind-movie-sources.json'
        contents = download.value.path().read_bytes()
    else:
        click('导出源')
        page.get_by_text('源文件已保存', exact=False).wait_for()
        contents = page.evaluate('saves[0].content').encode()
        assert page.evaluate('saves[0].kind') == 'sources'
        page.evaluate('window.cancel = true')
        click('导出源')
        page.get_by_text('已取消保存').wait_for()
        page.evaluate('window.cancel = false; window.failure = true')
        click('导出源')
        page.get_by_text('保存失败', exact=False).wait_for()
        page.evaluate('window.failure = false')
        click('导出完整备份')
        assert page.evaluate('JSON.parse(saves.at(-1).content).app') == 'wind-movie'
    data = json.loads(contents)
    assert list(data) == ['sources']
    assert data['sources'][-1]['format'] == 'xml' and data['sources'][-1]['url'] == URL
    click('删除 本地 XML')
    click('批量导入源')
    with page.expect_file_chooser() as chooser:
        click('从本地文件导入')
    chooser.value.set_files(dict(name='wind-movie-sources.json', mimeType='application/json', buffer=contents))
    page.get_by_text('本地 XML', exact=True).wait_for()
    assert page.get_by_text('已有源', exact=True).count() == 1
    if platform == 'desktop':
        assert page.get_by_label('本地 XML播放网络').input_value() == 'direct'
    assert page.get_by_text('MacCMS XML', exact=True).count() == 1
    click('批量导入源')
    def upload(name, mime, data):
        with page.expect_file_chooser() as choice:
            click('从本地文件导入')
        choice.value.set_files(dict(name=name, mimeType=mime, buffer=data))
    upload('list.json', 'application/json', b'not-a-source-private-data')
    page.get_by_text('源配置解析失败', exact=False).wait_for()
    assert 'private-data' not in page.locator('body').inner_text()
    upload('list.json', 'application/json', json.dumps({'sites': [
        {'name': '文件中的站点', 'type': 0, 'api': 'https://tv.invalid/xml'}]}).encode())
    page.get_by_text('文件中的站点', exact=True).wait_for()
    click('批量导入源')
    upload('list.xml', 'application/xml',
           '<sources><source name="文件源" url="https://file.invalid/xml"/></sources>'.encode())
    page.get_by_text('文件源', exact=True).wait_for()
    assert page.get_by_text('MacCMS XML', exact=True).count() == 2
    assert page.get_by_text('TVBox XML', exact=True).count() == 1
    for fmt, kind in [('JSON', 1), ('XML', 0)]:
        click('添加数据源')
        page.get_by_role('combobox', name='源类型').select_option(label=f'TVBox {fmt} 接口（type={kind}）')
        page.get_by_label('源名称', exact=True).fill('单站' + fmt)
        page.get_by_label('接口地址 (URL)').fill('https://single.invalid/' + fmt)
        click('保存数据源')
        page.get_by_text('单站' + fmt, exact=True).wait_for()
        assert page.get_by_text('TVBox ' + fmt, exact=True).count() == 2 - kind
    config = json.dumps({'sites': [
        {'name': '订阅站点甲', 'type': 0, 'api': 'https://config.invalid/a'},
        {'name': '订阅站点乙', 'type': 1, 'api': 'https://config.invalid/b'},
        {'name': '重复站点', 'type': 0, 'api': 'https://single.invalid/XML'}]})
    def subscription(route):
        route.fulfill(body=config, content_type='application/json', headers={'Access-Control-Allow-Origin': '*'})
    page.route('**/tvbox.json', subscription)
    page.route('**/api/proxy/config?*', subscription)
    if platform == 'desktop':
        page.evaluate('''config=>{
          const orig=__TAURI_INTERNALS__.invoke;
          __TAURI_INTERNALS__.invoke=async(cmd,args)=>args?.url?.endsWith('/tvbox.json') ? config : orig(cmd,args)
        }''', config)
    click('添加数据源')
    page.get_by_role('combobox', name='源类型').select_option(label='TVBox 配置订阅（JSON / XML）')
    page.get_by_label('订阅地址 (URL)').fill('https://config.invalid/tvbox.json')
    click('导入订阅')
    page.get_by_text('订阅站点甲', exact=True).wait_for()
    page.get_by_text('订阅站点乙', exact=True).wait_for()
    assert page.get_by_text('重复站点', exact=True).count() == 0
    assert page.get_by_text('TVBox XML', exact=True).count() == 3
    assert page.get_by_text('TVBox JSON', exact=True).count() == 2
    # A link to a single MacCMS JSON catalog is also a valid import, like XML RSS.
    single = 'https://new.invalid/api.php/provide/vod/?key=example'
    catalog = json.dumps({'code': 1, 'class': [{'type_id': 17, 'type_name': '国产剧'}],
                          'list': [{'vod_id': 42, 'vod_name': '样片'}]})
    if platform == 'desktop':
        page.evaluate('''([url, data]) => {
          const orig = __TAURI_INTERNALS__.invoke;
          __TAURI_INTERNALS__.invoke = (cmd, args) => args?.url === url ? Promise.resolve(data) : orig(cmd, args);
        }''', [single, catalog])
    else:
        page.route('**/api/proxy/config?*' if platform == 'web' else 'https://new.invalid/**',
                   lambda route: route.fulfill(body=catalog, content_type='application/json',
                                               headers={'Access-Control-Allow-Origin': '*'}))
    click('批量导入源')
    page.get_by_placeholder('输入 TVBox', exact=False).fill(single)
    click('从链接导入')
    page.get_by_text('new.invalid', exact=True).wait_for()
    added = page.evaluate('JSON.parse(localStorage.wind_movie_sources_v1).at(-1)')
    assert added['url'] == single and added['enabled'] and added['type'] == 'maccms'
    click('添加数据源')
    page.get_by_role('combobox', name='源类型').select_option(label='苹果 CMS v10 JSON 接口')
    page.get_by_label('源名称', exact=True).fill('自动识别')
    page.get_by_label('接口地址 (URL)').fill('https://auto.invalid/api.php/provide/vod/at/xml/?key=test')
    click('保存数据源')
    page.get_by_text('自动识别', exact=True).wait_for()
    assert page.evaluate('JSON.parse(localStorage.wind_movie_sources_v1).at(-1).format') == 'xml'
    assert not errors, errors
    print(platform, 'XML round-trip, TVBox JSON/XML sites and subscription import passed')
    page.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome', headless=True)
        for kind in BRIDGES:
            exercise(browser, kind)
        browser.close()
