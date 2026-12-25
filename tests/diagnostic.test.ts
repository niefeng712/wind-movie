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
});
