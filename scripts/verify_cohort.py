"""Verify saved expected artifacts against independent raw reconciliation."""
import argparse
from pathlib import Path
from build_expected import reconcile, encode_json


def verify(raw, manifest, prepared, expected):
    envelopes, summary = reconcile(raw, manifest, prepared)
    expected = Path(expected)
    for name, value in {**envelopes, 'cohort-summary.json': summary}.items():
        if (expected / name).read_bytes() != encode_json(value):
            raise ValueError(f'Stale or incorrect expected artifact: {name}')
    return summary


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('input', 'manifest', 'prepared', 'expected'):
        parser.add_argument('--' + name, type=Path, required=True)
    arguments = parser.parse_args()
    try:
        result = verify(arguments.input, arguments.manifest, arguments.prepared, arguments.expected)
        print(f"Verified expected artifacts for {result['snapshot_count']} snapshots against raw.")
    except Exception as error:
        parser.exit(1, f'Verification failed: {error}\n')
