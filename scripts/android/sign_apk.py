"""Sign a release APK, then check the installed identity with the Android SDK."""
import argparse
import base64
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

PACKAGE = 'com.niefeng712.windmovie'
CERT_SHA256 = 'bf960b73e377bc1963749bc1dade2e4a1849c411215651578dc0827ab25efe92'


def build_tools():
    home = os.getenv('ANDROID_HOME') or os.getenv('ANDROID_SDK_ROOT')
    if not home and os.name == 'nt':
        home = Path(os.environ['LOCALAPPDATA']) / 'Android' / 'Sdk'
    if not home:
        raise SystemExit('Set ANDROID_HOME to the Android SDK directory')
    root = Path(home) / 'build-tools'
    versions = [p for p in root.iterdir() if re.fullmatch(r'\d+\.\d+\.\d+', p.name)
                and (p / 'lib/apksigner.jar').is_file()]
    if not versions:
        raise SystemExit('Install Android SDK Build Tools')
    return max(versions, key=lambda p: tuple(map(int, p.name.split('.'))))


def tool(sdk, name):
    return sdk / (name + ('.exe' if os.name == 'nt' else ''))


def signer(sdk):
    return ['java', '-jar', sdk / 'lib/apksigner.jar']


def check_identity(report, badging, version):
    fingerprints = re.findall(
        r'^(?:Signer #\d+|V[123]\.\d+ Signer:) certificate SHA-256 digest: ([0-9a-fA-F]+)\s*$',
        report, re.M)
    signer_counts = re.findall(r'^Number of signers: (\d+)\s*$', report, re.M)
    if signer_counts != ['1'] or {s.lower() for s in fingerprints} != {CERT_SHA256}:
        # Certificate digests and signer counts are public. Keep this diagnostic
        # independent of keystore paths, passwords and private key material.
        observed = '\n'.join(line for line in report.splitlines()
                             if 'certificate SHA-256 digest:' in line or line.startswith('Number of signers:'))
        raise SystemExit('Android signing certificate mismatch or multiple signers. Upload blocked.\n'
                         f'Expected SHA-256: {CERT_SHA256}\n'
                         f'Reported: {observed or "No supported signer certificate line"}')
    if 'Verified using v2 scheme (APK Signature Scheme v2): true' not in report:
        raise SystemExit('APK Signature Scheme v2 verification required')
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise SystemExit('Expected major.minor.patch')
    major, minor, patch = map(int, version.split('.'))
    code = major * 1_000_000 + minor * 1_000 + patch
    if minor >= 1000 or patch >= 1000 or not 0 < code <= 2_100_000_000:
        raise SystemExit('Invalid Android version code')
    expected = f"package: name='{PACKAGE}' versionCode='{code}' versionName='{version}'"
    if not badging.startswith(expected) or 'application-debuggable' in badging.splitlines():
        raise SystemExit('Incorrect package, version, or debuggable APK. Upload blocked.')


def verify(sdk, apk, version):
    report = subprocess.check_output([*signer(sdk), 'verify', '--verbose', '--print-certs', apk],
                                     encoding='utf-8', errors='replace')
    badging = subprocess.check_output([tool(sdk, 'aapt'), 'dump', 'badging', apk],
                                     encoding='utf-8', errors='replace')
    check_identity(report, badging, version)
    print(f'Verified {PACKAGE} v{version} SHA-256 {CERT_SHA256}')


def sign(sdk, apk, version, output):
    # Keep passwords out of command lines. Only the signing process needs them.
    store = os.environ.pop('ANDROID_KEYSTORE_BASE64', '')
    local = os.environ.pop('ANDROID_KEYSTORE_PATH', '')
    alias = os.environ.pop('ANDROID_KEY_ALIAS', '')
    password = os.environ.pop('ANDROID_STORE_PASSWORD', '')
    key_password = os.environ.pop('ANDROID_KEY_PASSWORD', '') or password
    if bool(store) == bool(local) or not alias or not password:
        raise SystemExit('Provide one Android signing keystore, alias and password. No debug fallback.')
    if output.exists():
        raise SystemExit('Output already exists. Choose a new output path.')
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        if store:
            keystore = folder / 'release.keystore'
            keystore.write_bytes(base64.b64decode(''.join(store.split()), validate=True))
            keystore.chmod(0o600)
        else:
            keystore = Path(local)
        aligned, signed = folder / 'aligned.apk', folder / 'signed.apk'
        subprocess.run([tool(sdk, 'zipalign'), '-P', '16', '4', apk, aligned], check=True)
        subprocess.run([*signer(sdk), 'sign', '--ks', keystore, '--ks-key-alias', alias,
                        '--ks-pass', 'env:ANDROID_STORE_PASSWORD', '--key-pass', 'env:ANDROID_KEY_PASSWORD',
                        '--v2-signing-enabled', 'true', '--v4-signing-enabled', 'false',
                        '--out', signed, aligned], check=True,
                       env=dict(os.environ, ANDROID_STORE_PASSWORD=password, ANDROID_KEY_PASSWORD=key_password))
        verify(sdk, signed, version)
        with signed.open('rb') as src, output.open('xb') as dst:
            shutil.copyfileobj(src, dst)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('sign', 'verify'))
    parser.add_argument('apk', type=Path)
    parser.add_argument('version')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    if args.action == 'sign':
        if not args.out:
            parser.error('sign requires --out')
        sign(build_tools(), args.apk, args.version, args.out)
    else:
        verify(build_tools(), args.apk, args.version)
