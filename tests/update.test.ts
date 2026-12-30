import test from 'node:test';
import assert from 'node:assert/strict';
import {
    formatUpdateBytes,
    formatUpdateSpeed,
    getDesktopUpdateLabels,
    selectMobileAsset,
    androidUpdate,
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

test('安卓安装只向原生层交付匹配版本的正式附件及有效摘要', () => {
    const name = 'wind-movie-v3.3.2-android.apk';
    const url = 'https://github.com/niefeng712/wind-movie/releases/download/v3.3.2/' + name;
    const asset = { name, browser_download_url: url, digest: 'sha256:' + 'a'.repeat(64) };
    assert.deepEqual(androidUpdate('3.3.2', [asset]), {version:'3.3.2', sha256:'a'.repeat(64)});
    assert.equal(androidUpdate('3.3.3', [asset]), undefined);
    assert.equal(androidUpdate('3.3.2', [{ ...asset, digest: 'sha256:123' }]), undefined);
    assert.equal(androidUpdate('3.3.2', [{ ...asset, browser_download_url: url + '.tmp' }]), undefined);
});
