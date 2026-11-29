"""Acquire immutable UCI Online Retail XLSX; never overwrite an existing raw file."""
import argparse
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import tempfile
from urllib.request import urlopen
import zipfile
from openpyxl import load_workbook
from artifact_io import atomic_publish

SOURCE_URL = 'https://archive.ics.uci.edu/static/public/352/online+retail.zip'


def acquire(output: Path, url: str = SOURCE_URL) -> dict:
    output = Path(output)
    if output.exists():
        raise FileExistsError(f'Raw already exists: {output}; use it as --input instead.')
    with urlopen(url, timeout=60) as response:
        payload = response.read(64 * 1024 * 1024 + 1)
    if len(payload) > 64 * 1024 * 1024:
        raise ValueError('Download exceeds the acquisition size limit.')
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        members = [item for item in archive.infolist() if Path(item.filename).name == 'Online Retail.xlsx']
        if len(members) != 1 or members[0].file_size > 64 * 1024 * 1024:
            raise ValueError('Expected exactly one bounded Online Retail.xlsx in the UCI archive.')
        raw = archive.read(members[0])
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        staged = Path(temporary) / 'raw.xlsx'
        staged.write_bytes(raw)
        workbook = load_workbook(staged, read_only=True, data_only=True)
        try:
            sheets = workbook.sheetnames
            if not sheets:
                raise ValueError('Workbook has no sheets.')
        finally:
            workbook.close()
        atomic_publish(output, raw)
    record = {'schema_version': 1, 'url': url, 'downloaded_at': datetime.now(timezone.utc).isoformat(),
              'sha256': hashlib.sha256(raw).hexdigest(), 'size_bytes': len(raw), 'sheets': sheets,
              'doi': '10.24432/C5BW33', 'license': 'CC BY 4.0'}
    atomic_publish(output.with_suffix('.acquisition.json'), (json.dumps(record, indent=2) + '\n').encode('utf-8'))
    return record


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=Path('data/raw/Online Retail.xlsx'))
    arguments = parser.parse_args()
    try:
        result = acquire(arguments.output)
        print(f"Acquired raw: {result['size_bytes']} bytes; SHA-256 {result['sha256']}")
    except Exception as error:
        parser.exit(1, f'Acquisition failed: {error}\n')
