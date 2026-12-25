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
    def render(self, suffixes):
        code = commands('publish-update-manifest').split("<<'EOF'\n", 1)[1].split('\nEOF', 1)[0]
        draft = dict(isDraft=True, targetCommitish='abc', assets=[
            dict(name=name, size=1, state='uploaded', url='https://example.invalid/draft')
            for name in suffixes])
        output = mock_open()
        with patch.dict(os.environ, TAG='v3.0.5', REPO='owner/project', GITHUB_SHA='abc'), \
                patch('subprocess.check_output', return_value=json.dumps(draft)), \
                patch('builtins.open', output), patch('builtins.print'):
            exec(code, {})
        return json.loads(''.join(call.args[0] for call in output().write.call_args_list))

    def test_actual_build_outputs(self):
        files = {'wind-movie-v3.0.5-' + suffix for suffix in (
            'windows-x64-portable.zip', 'windows-x64-setup.exe', 'macos.dmg', 'macos-app.zip',
            'android.apk', 'ios-unsigned.ipa', 'windows-x86_64-update.exe', 'darwin-aarch64-update.app.tar.gz')}
        files.update(['update-windows-x86_64.json', 'update-darwin-aarch64.json'])
        self.assertEqual(len(self.render(files)['assets']), 6)
        for missing in files:
            with self.subTest(missing=missing), self.assertRaises(SystemExit):
                self.render(files - {missing})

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

    def test_android_release_signature(self):
        steps = commands('build-android')
        self.assertNotIn('assembleDebug', steps)
        self.assertIn('assembleRelease', steps)
        self.assertIn('apksigner', steps)
        self.assertIn('verify --print-certs', steps)


if __name__ == '__main__':
    unittest.main()
