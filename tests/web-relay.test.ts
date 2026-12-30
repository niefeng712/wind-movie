import test from 'node:test';
import assert from 'node:assert/strict';
import { rewriteM3u8Content, readWithIdleTimeout } from '../src/services/webRelay';

test('无后缀变体和音轨走清单，密钥和分片按原签名转发', () => {
  const lines = rewriteM3u8Content(['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1', '# comment',
    'play?q=a%2Bb', '#EXT-X-MEDIA:TYPE=AUDIO,URI="sound"', '#EXT-X-KEY:METHOD=AES-128,URI="key"',
    '#EXTINF:4,', 'part'].join('\n'), 'https://example.invalid/master').split('\n');
  assert.equal(lines[3], '/api/proxy/m3u8?url=https%3A%2F%2Fexample.invalid%2Fplay%3Fq%3Da%252Bb');
  assert.match(lines[4], /m3u8.*sound/);
  assert.match(lines[5], /media.*key/);
  assert.match(lines[7], /media.*part/);
});

test('空闲流关闭上游并报错，不伪造正常结束', async () => {
  let stopped = false;
  const stream = new ReadableStream<Uint8Array>({cancel() { stopped = true; }});
  await assert.rejects(readWithIdleTimeout(stream.getReader(), 30), /超时/);
  assert.ok(stopped);
});
