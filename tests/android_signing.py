"""Offline Android SDK integration tests. All signing material is disposable."""
import base64
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts/android'))
import sign_apk


class SigningReports(unittest.TestCase):
    def report(self, label, count=1, digest=None):
        return (f'Number of signers: {count}\n'
                'Verified using v2 scheme (APK Signature Scheme v2): true\n'
                f'{label} certificate SHA-256 digest: {digest or sign_apk.CERT_SHA256}\n')

    def badging(self):
        return "package: name='com.niefeng712.windmovie' versionCode='3002007' versionName='3.2.7' platformBuildVersionName='16'\n"

    def test_old_and_current_sdk_signer_reports(self):
        for label in ['Signer #1', 'V3.0 Signer:']:
            with self.subTest(label=label):
                sign_apk.check_identity(self.report(label), self.badging(), '3.2.7')

    def test_rejects_other_certificates_multiple_signers_and_non_signer_digests(self):
        reports = [self.report('V3.0 Signer:', digest='0'*64),
                   self.report('V3.0 Signer:', count=2),
                   self.report('Source Stamp Signer:'),
                   self.report('Signer #1').replace('Number of signers: 1\n', ''),
                   self.report('Signer #1') + f'Signer #2 certificate SHA-256 digest: {"0"*64}\n']
        for report in reports:
            with self.subTest(report=report), self.assertRaisesRegex(SystemExit, 'certificate mismatch'):
                sign_apk.check_identity(report, self.badging(), '3.2.7')


class AndroidSigning(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sdk = sign_apk.build_tools()
        cls.platform = cls.sdk.parents[1] / 'platforms/android-34/android.jar'

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.password = secrets.token_hex(20)
        for name in ('ANDROID_KEYSTORE_PATH', 'ANDROID_KEYSTORE_BASE64', 'ANDROID_KEY_ALIAS',
                     'ANDROID_STORE_PASSWORD', 'ANDROID_KEY_PASSWORD'):
            self.addCleanup(self.restore, name, os.environ.pop(name, None))

    @staticmethod
    def restore(name, value):
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value

    def create_store(self, name):
        path = self.folder / (name + '.p12')
        subprocess.run(['keytool', '-genkeypair', '-keystore', path, '-storetype', 'PKCS12',
                        '-storepass:env', 'TEST_PASSWORD', '-alias', 'demo', '-keyalg', 'RSA',
                        '-keysize', '2048', '-validity', '10', '-dname', 'CN=Disposable test'],
                       env=dict(os.environ, TEST_PASSWORD=self.password), capture_output=True, check=True)
        return path

    def configure(self, store, ci=False):
        os.environ.update(ANDROID_KEY_ALIAS='demo', ANDROID_STORE_PASSWORD=self.password)
        if ci:
            os.environ['ANDROID_KEYSTORE_BASE64'] = base64.b64encode(store.read_bytes()).decode()
        else:
            os.environ['ANDROID_KEYSTORE_PATH'] = str(store)

    def unsigned(self, patch_number, debug=False):
        apk = self.folder / f'unsigned-{patch_number}.apk'
        manifest = self.folder / 'AndroidManifest.xml'
        manifest.write_text(f'''<manifest xmlns:android="http://schemas.android.com/apk/res/android"
          package="com.niefeng712.windmovie" android:versionName="3.2.{patch_number}"
          android:versionCode="{3002000 + patch_number}">
          <uses-sdk android:minSdkVersion="22" android:targetSdkVersion="34"/>
          <application android:hasCode="false" android:debuggable="{str(debug).lower()}"/>
        </manifest>''', encoding='utf-8')
        subprocess.run([sign_apk.tool(self.sdk, 'aapt2'), 'link', '-I', self.platform,
                        '--manifest', manifest, '-o', apk], check=True)
        return apk

    def test_missing_signing_material(self):
        out = self.folder / 'no-key.apk'
        with self.assertRaisesRegex(SystemExit, 'No debug fallback'):
            sign_apk.sign(self.sdk, self.unsigned(7), '3.2.7', out)
        self.assertFalse(out.exists())

    def test_same_certificate_required_for_successive_versions(self):
        store = self.create_store('one')
        listing = subprocess.check_output(['keytool', '-J-Duser.language=en', '-list', '-keystore', store,
                                           '-storepass:env', 'TEST_PASSWORD'],
                                          env=dict(os.environ, TEST_PASSWORD=self.password))
        digest = re.search(rb'SHA-256\): ([A-F0-9:]+)', listing)[1].decode().replace(':', '').lower()
        self.assertNotEqual(digest, sign_apk.CERT_SHA256)
        with patch.object(sign_apk, 'CERT_SHA256', digest):
            for number in [7, 8]:
                self.configure(store, ci=number == 8)
                out = self.folder / f'checked-{number}.apk'
                sign_apk.sign(self.sdk, self.unsigned(number), f'3.2.{number}', out)
                self.assertTrue(out.is_file())
            self.configure(self.create_store('other'))
            wrong = self.folder / 'mismatch.apk'
            with self.assertRaisesRegex(SystemExit, 'certificate mismatch'):
                sign_apk.sign(self.sdk, self.unsigned(9), '3.2.9', wrong)
            self.assertFalse(wrong.exists())
            with self.assertRaisesRegex(SystemExit, 'Incorrect package'):
                sign_apk.verify(self.sdk, out, '3.2.7')
            self.configure(store)
            with self.assertRaisesRegex(SystemExit, 'debuggable'):
                sign_apk.sign(self.sdk, self.unsigned(10, debug=True), '3.2.10', wrong)
            self.assertFalse(wrong.exists())


if __name__ == '__main__':
    unittest.main()
