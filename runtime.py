"""Assemble the Windows x64 embedded interpreter from pinned official binaries."""
from pathlib import Path
import hashlib
import subprocess
import sys
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parent
ZIP = ROOT / 'dist/runtime-inputs/python.zip'
RUNTIME = ROOT / 'dist/SG Harness/resources/python'
URL = 'https://www.python.org/ftp/python/3.14.4/python-3.14.4-embed-amd64.zip'
SHA256 = 'cda80a9b1e75c0f1b4f9872ca1b417f0d19bce32facc811aea9180e70fad5fb9'

def tokenizer_cache():
    import tempfile
    target=RUNTIME/'encodings'
    target.mkdir(exist_ok=True)
    for name,digest in (
        ('cl100k_base','223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7'),
        ('o200k_base','446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d')):
        url='https://openaipublic.blob.core.windows.net/encodings/'+name+'.tiktoken'
        key=hashlib.sha1(url.encode()).hexdigest()
        local=Path(tempfile.gettempdir())/'data-gym-cache'/key
        data=local.read_bytes() if local.is_file() else urllib.request.urlopen(url,timeout=30).read()
        if hashlib.sha256(data).hexdigest()!=digest:
            raise ValueError('Unexpected tokenizer data')
        (target/key).write_bytes(data)

def main():
    if sys.version_info[:2] != (3, 14) or sys.platform != 'win32':
        raise SystemExit('Use CPython 3.14 x64 on Windows')
    ZIP.parent.mkdir(parents=True,exist_ok=True)
    if not ZIP.exists():
        urllib.request.urlretrieve(URL,ZIP)
    if hashlib.sha256(ZIP.read_bytes()).hexdigest()!=SHA256:
        raise SystemExit('Unexpected embedded Python hash')
    if RUNTIME.exists() and any(RUNTIME.iterdir()):
        raise SystemExit('Start with a fresh dist/SG Harness/resources/python directory')
    with zipfile.ZipFile(ZIP) as z:
        z.extractall(RUNTIME)
    tokenizer_cache()
    local=ZIP.parent/'locked'
    args=['--no-index','--find-links',str(local)] if local.exists() else []
    subprocess.run([sys.executable,'-m','pip','install','--disable-pip-version-check','--only-binary=:all:',
        '--no-compile','--require-hashes','--no-deps','--target',str(RUNTIME/'packages'),*args,
        '-r',str(ROOT/'requirements-win.lock')],check=True)
    (RUNTIME/'python314._pth').write_text("python314.zip\n.\n../app\npackages\n", encoding='ascii')
    # pip-generated launchers reference the publisher's Python. Ship only importable modules.
    for exe in (RUNTIME/'packages'/'bin').glob('*.exe'):
        exe.unlink()
    for exe in (RUNTIME/'packages'/'Scripts').glob('*.exe'):
        exe.unlink()
    for f in (RUNTIME/'packages').glob('*.dist-info/direct_url.json'):
        f.unlink()
    subprocess.run([str(RUNTIME/'python.exe'),'-B','-c','import tiktoken, openai, websockets, defusedxml, playwright.sync_api;print(openai.__version__)'],check=True)
if __name__=='__main__':
    main()
