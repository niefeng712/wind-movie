import json
import os
import pathlib
import unittest
from unittest.mock import mock_open, patch
import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
FLOW = yaml.safe_load((ROOT / '.github/workflows/release.yml').read_text(encoding='utf-8'))
JOBS = FLOW['jobs']


def commands(job):
    return '\n'.join(step.get('run', '') for step in JOBS[job]['steps'])


class ReleaseGate(unittest.TestCase):
    def render(self, suffixes, tag):
        code = commands('publish-update-manifest').split("<<'EOF'\n", 1)[1].split('\nEOF', 1)[0]
        draft = dict(isDraft=True, targetCommitish='abc', publishedAt=None, assets=[
            dict(name=name, size=1, state='uploaded', url='https://example.invalid/draft')
            for name in suffixes])
        output = mock_open()
        with patch.dict(os.environ, TAG=tag, REPO='owner/project', GITHUB_SHA='abc'), \
                patch('subprocess.check_output', return_value=json.dumps(draft)), \
                patch('builtins.open', output), patch('builtins.print'):
            exec(code, {})
        return json.loads(''.join(call.args[0] for call in output().write.call_args_list))

    def test_actual_build_outputs(self):
        for tag in ('v3.0.5', 'v3.0.6'):
            files = {f'wind-movie-{tag}-' + suffix for suffix in (
                'windows-x64-portable.zip', 'windows-x64-setup.exe', 'macos.dmg', 'macos-app.zip',
                'android.apk', 'ios-unsigned.ipa')}
            manifest = self.render(files, tag)
            self.assertEqual(set(manifest['assets'].values()), {
                f'https://github.com/owner/project/releases/download/{tag}/{name}' for name in files
            })
            self.assertTrue(manifest['pub_date'])
            for missing in files:
                with self.subTest(missing=missing), self.assertRaises(SystemExit):
                    self.render(files - {missing}, tag)

    def test_four_successes_before_publication(self):
        gate = JOBS['publish-update-manifest']
        self.assertTrue({'build-windows','build-macos','build-ios','build-android'} <= set(gate['needs']))
        self.assertNotIn('always()', gate.get('if', ''))
        self.assertIn('--draft', commands('prepare-release'))
        self.assertIn('--draft=false', commands('publish-update-manifest'))

    def test_ios_runs_independently(self):
        self.assertNotIn('xcodebuild', commands('build-macos'))
        self.assertIn('CODE_SIGNING_ALLOWED=NO', commands('build-ios'))
        self.assertNotIn('environment', JOBS['build-ios'])

    def test_legacy_build_and_disclosures(self):
        self.assertIn('assembleDebug', commands('build-android'))
        self.assertIn('app-debug.apk', commands('build-android'))
        self.assertNotIn('secrets.', str(JOBS))
        for warning in ('手动更新', '调试签名', '覆盖安装', '另行签名'):
            self.assertIn(warning, commands('prepare-release'))


if __name__ == '__main__':
    unittest.main()
