import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaDiagnostic } from '../src/services/playback';

test('相同 404 区分本机和上游，仅显示白名单字段', () => {
    const xhr = { getResponseHeader: (key: string) => key === 'X-Wind-Origin' ? 'local' : null };
    assert.equal(mediaDiagnostic(404, false, xhr), '本机转发 · 播放列表 · HTTP 404');
    const response = new Response(null, { headers: { 'X-Wind-Origin': 'upstream' } });
    assert.equal(mediaDiagnostic(404, false, response), '上游响应 · 播放列表 · HTTP 404');
    assert.equal(mediaDiagnostic(403, true, response), '上游响应 · 视频分片 · HTTP 403');
    assert.equal(mediaDiagnostic(404, false, { getResponseHeader: () => 'https://demo.invalid/?token=private' }), '来源未确认 · 播放列表 · HTTP 404');
    assert.equal(mediaDiagnostic(502, false, undefined), '来源未确认 · 播放列表 · HTTP 502');
    const geo = new Response(null, { headers: { 'X-Wind-Origin': 'geo-blocked' } });
    assert.match(mediaDiagnostic(404, false, geo), /^地区限制.*换.*片源.*播放列表 · HTTP 404$/);
    assert.match(mediaDiagnostic(403, false, geo), /^地区限制.*播放列表 · HTTP 403$/);
});

test('地区限制只提示本机转发的播放域名，分片也不泄露签名或误用接口地址', () => {
    const base = 'http://127.0.0.1:32123';
    const url = 'https://v.fengbao15.com/secret/a.ts?token=hidden';
    const relay = base + '/media?route=system&url=' + encodeURIComponent(url);
    const diagnostic = (responseURL: string, marker = 'geo-blocked') =>
        mediaDiagnostic(404, true, { responseURL, getResponseHeader: () => marker }, base);
    assert.match(diagnostic(relay), /v\.fengbao15\.com.*直连/);
    assert.doesNotMatch(diagnostic(relay), /secret|hidden|127\.0\.0\.1/);
    assert.doesNotMatch(diagnostic(relay.replace('32123','54321')), /fengbao/);
    assert.doesNotMatch(diagnostic(relay, 'upstream'), /fengbao|地区限制/);
});

test('本机网络异常和源站 502 分开提示，分片地址只展示域名', () => {
    const base = 'http://127.0.0.1:32123';
    const responseURL = base + '/media?route=system&url=' + encodeURIComponent('https://video.example/private.ts?token=hidden');
    const explain = (marker: string) => mediaDiagnostic(502, true, { responseURL, getResponseHeader: () => marker }, base);
    assert.match(explain('transport'), /网络连接.*视频分片.*502.*video\.example.*连接失败/);
    assert.match(explain('upstream'), /上游响应.*视频分片.*502.*video\.example/);
    assert.doesNotMatch(explain('upstream'), /连接失败|private|hidden|127\.0\.0\.1/);
    assert.doesNotMatch(explain('transport'), /private|hidden|127\.0\.0\.1/);
});
