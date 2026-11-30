"""Rebuild canonical cohort artifacts into a second directory and compare bytes."""
import argparse
import json
from pathlib import Path
import tempfile
from prepare_uci import prepare
from build_expected import build
from verify_cohort import verify


def check(raw, manifest_path, prepared, expected):
    manifest_path, prepared, expected = Path(manifest_path), Path(prepared), Path(expected)
    manifest = json.loads(manifest_path.read_bytes())
    summary = verify(raw, manifest_path, prepared, expected)
    with tempfile.TemporaryDirectory(prefix='salesflow-replay-') as temporary:
        root = Path(temporary)
        prepare(raw, manifest['sheet'], manifest['cohort_id'], manifest['seed'], root)
        rebuilt_prepared = root / 'prepared' / manifest['cohort_id']
        rebuilt_manifest = root / 'manifests' / f"{manifest['cohort_id']}.json"
        rebuilt_expected = root / 'expected' / manifest['cohort_id']
        build(raw, rebuilt_manifest, rebuilt_prepared, rebuilt_expected)
        comparisons = [(manifest_path, rebuilt_manifest),
                       (manifest_path.parent / 'cleaning_summary.json', root / 'manifests/cleaning_summary.json')]
        comparisons.extend((prepared / group['filename'], rebuilt_prepared / group['filename']) for group in manifest['selected'])
        comparisons.extend((path, rebuilt_expected / path.name) for path in expected.glob('*.json'))
        for original, regenerated in comparisons:
            if original.read_bytes() != regenerated.read_bytes():
                raise ValueError(f'Non-reproducible canonical artifact: {original.name}')
    print(f"Reproducibility PASS: {len(comparisons)} artifacts byte-identical; {summary['snapshot_count']} snapshots independently verified.")


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('input', 'manifest', 'prepared', 'expected'):
        parser.add_argument('--' + name, type=Path, required=True)
    arguments = parser.parse_args()
    try:
        check(arguments.input, arguments.manifest, arguments.prepared, arguments.expected)
    except Exception as error:
        parser.exit(1, f'Reproducibility failed: {error}\n')
