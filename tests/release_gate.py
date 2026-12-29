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
    def render(self, suffixes, tag, include_apple=True, is_draft=True):
        code = commands('publish-update-manifest').split("<<'EOF'\n", 1)[1].split('\nEOF', 1)[0]
        draft = dict(isDraft=is_draft, targetCommitish='abc', publishedAt=None, assets=[
            dict(name=name, size=1, state='uploaded', url='https://example.invalid/draft')
            for name in suffixes])
        output = mock_open()
        with patch.dict(os.environ, TAG=tag, REPO='owner/project', GITHUB_SHA='abc',
                        INCLUDE_APPLE='true' if include_apple else 'false'), \
                patch('subprocess.check_output', return_value=json.dumps(draft)), \
                patch('builtins.open', output), patch('builtins.print'):
            exec(code, {})
        return json.loads(''.join(call.args[0] for call in output().write.call_args_list))

    def test_actual_build_outputs(self):
        for tag in ('v3.0.5', 'v3.0.6', 'v3.0.9'):
            core = {f'wind-movie-{tag}-' + suffix for suffix in (
                'windows-x64-portable.zip', 'windows-x64-setup.exe', 'android.apk')}
            apple = {f'wind-movie-{tag}-' + suffix for suffix in (
                'macos.dmg', 'macos-app.zip', 'ios-unsigned.ipa')}
            core_manifest = self.render(core, tag, include_apple=False)
            self.assertEqual(set(core_manifest['assets'].values()), {
                f'https://github.com/owner/project/releases/download/{tag}/{name}' for name in core
            })
            for missing in core:
                with self.subTest(missing=missing, apple=False), self.assertRaises(SystemExit):
                    self.render(core - {missing}, tag, include_apple=False)

            files = core | apple
            manifest = self.render(files, tag, include_apple=True, is_draft=False)
            self.assertEqual(set(manifest['assets'].values()), {
                f'https://github.com/owner/project/releases/download/{tag}/{name}' for name in files
            })
            self.assertTrue(manifest['pub_date'])
            for missing in files:
                with self.subTest(missing=missing, apple=True), self.assertRaises(SystemExit):
                    self.render(files - {missing}, tag, include_apple=True)

    def test_required_jobs_before_publication(self):
        self.assertEqual(JOBS['verify']['uses'], './.github/workflows/verify.yml')
        self.assertIn('verify', JOBS['prepare-release']['needs'])
        gate = JOBS['publish-update-manifest']
        self.assertTrue({'build-windows', 'build-macos', 'build-ios', 'build-android'} <= set(gate['needs']))
        self.assertNotIn('always()', gate.get('if', ''))
        self.assertIn("needs.build-windows.result == 'success'", gate.get('if', ''))
        self.assertIn("needs.build-android.result == 'success'", gate.get('if', ''))
        self.assertIn("include_apple", JOBS['build-macos']['if'])
        self.assertIn("include_apple", JOBS['build-ios']['if'])
        self.assertIn('--draft', commands('prepare-release'))
        self.assertIn('--draft=false', commands('publish-update-manifest'))

    def test_ios_runs_independently(self):
        self.assertNotIn('xcodebuild', commands('build-macos'))
        self.assertIn('CODE_SIGNING_ALLOWED=NO', commands('build-ios'))
        self.assertNotIn('environment', JOBS['build-ios'])

    def test_pinned_android_release(self):
        build = commands('build-android')
        self.assertIn('assembleRelease', build)
        self.assertNotIn('assembleDebug', build)
        self.assertNotIn('app-debug.apk', build)
        self.assertNotIn('secrets.', str(JOBS['build-android']))
        self.assertNotIn('gh release upload', build)
        sign = JOBS['sign-android']
        self.assertIn('build-android', sign['needs'])
        steps = sign['steps']
        private = [s for s in steps if 'secrets.' in str(s)]
        self.assertEqual(len(private), 1)
        self.assertIn('sign_apk.py sign', private[0]['run'])
        self.assertNotIn('GH_TOKEN', private[0].get('env', {}))
        self.assertLess(commands('sign-android').index('sign_apk.py sign'),
                        commands('sign-android').index('gh release upload'))
        self.assertIn('sign-android', JOBS['publish-update-manifest']['needs'])
        self.assertIn("needs.sign-android.result == 'success'", JOBS['publish-update-manifest']['if'])
        for warning in ('手动更新', '覆盖安装', '另行签名'):
            self.assertIn(warning, commands('prepare-release'))


if __name__ == '__main__':
    unittest.main()
