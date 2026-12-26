import test from 'node:test';
import assert from 'node:assert/strict';
import {
    formatUpdateBytes,
    formatUpdateSpeed,
    getDesktopUpdateLabels,
    selectMobileAsset,
} from '../src/services/update';

test('只选择当前平台的发布附件，缺包时不能下载清单或其他平台文件', () => {
    const names = ['latest.json', 'wind-movie-v3.0.4-android.apk'];
    assert.equal(selectMobileAsset(names, 'ios'), undefined);
    assert.equal(selectMobileAsset(names, 'android'), names[1]);
    const ipa = 'wind-movie-v3.0.4-ios-unsigned.ipa';
    assert.equal(selectMobileAsset([...names, ipa], 'ios'), ipa);
    assert.equal(selectMobileAsset(['latest.json'], 'android'), undefined);
});

test('桌面更新按钮按更新模式显示正确文案', () => {
    assert.equal(getDesktopUpdateLabels('portable-replace').actionLabel, '后台更新并重启');
    assert.equal(getDesktopUpdateLabels('silent-installer').actionLabel, '后台静默更新并重启');
    assert.equal(getDesktopUpdateLabels('signed').actionLabel, '立即更新并重启');
    assert.equal(getDesktopUpdateLabels('manual').actionLabel, '前往官方下载页');
});

test('更新进度体积与速率格式化正确', () => {
    assert.equal(formatUpdateBytes(512), '512 B');
    assert.equal(formatUpdateBytes(2048), '2 KB');
    assert.equal(formatUpdateBytes(11.5 * 1024 * 1024), '11.5 MB');
    assert.equal(formatUpdateSpeed(0), '');
    assert.equal(formatUpdateSpeed(2 * 1024 * 1024), '2.0 MB/s');
});
