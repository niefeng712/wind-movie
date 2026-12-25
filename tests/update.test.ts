import test from 'node:test';
import assert from 'node:assert/strict';
import { selectMobileAsset } from '../src/services/update';

test('只选择当前平台的发布附件，缺包时不能下载清单或其他平台文件', () => {
    const names = ['latest.json', 'wind-movie-v3.0.4-android.apk'];
    assert.equal(selectMobileAsset(names, 'ios'), undefined);
    assert.equal(selectMobileAsset(names, 'android'), names[1]);
    const ipa = 'wind-movie-v3.0.4-ios-unsigned.ipa';
    assert.equal(selectMobileAsset([...names, ipa], 'ios'), ipa);
    assert.equal(selectMobileAsset(['latest.json'], 'android'), undefined);
});
