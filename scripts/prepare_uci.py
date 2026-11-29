"""Prepare reproducible whole Country/day snapshots from immutable UCI XLSX."""
import argparse
from collections import Counter, defaultdict
import csv
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import io
import json
import math
from pathlib import Path
import platform
import re
import sys
import unicodedata
from zoneinfo import ZoneInfo
import openpyxl
import tzdata
from artifact_io import atomic_publish

COLUMNS = ['order_id', 'line_id', 'product_id', 'quantity', 'unit_price_pence', 'sold_at']
SAFE = 9007199254740991
# Use the locked IANA database even on hosts with a different system tzdb.
with (Path(tzdata.__file__).parent / 'zoneinfo/Europe/London').open('rb') as stream:
    LONDON = ZoneInfo.from_file(stream, key='Europe/London')


def canonical(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False) + '\n').encode('utf-8')


def digest(payload):
    return hashlib.sha256(payload).hexdigest()


def country_id(country):
    return 'uci-country-' + digest(unicodedata.normalize('NFC', country.strip()).encode('utf-8'))[:16]


def identifier(value):
    if value is None or isinstance(value, bool):
        return ''
    if isinstance(value, (int, float)):
        if not math.isfinite(value) or value != int(value):
            return ''
        return str(int(value))
    return str(value)


def valid_identifier(value, maximum):
    return bool(value and len(value) <= maximum and not any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in value))


def localize(value):
    if not isinstance(value, datetime) or value.tzinfo is not None:
        return None, 'INVALID_DATE'
    instants = {}
    for fold in (0, 1):
        candidate = value.replace(tzinfo=LONDON, fold=fold)
        utc = candidate.astimezone(timezone.utc)
        if utc.astimezone(LONDON).replace(tzinfo=None) == value:
            instants[utc] = candidate
    if not instants:
        return None, 'NONEXISTENT_LOCAL_TIME'
    if len(instants) != 1:
        return None, 'AMBIGUOUS_LOCAL_TIME'
    return next(iter(instants.values())), None


def normalize(values):
    order = identifier(values.get('InvoiceNo'))
    product = identifier(values.get('StockCode'))
    if order.lower().startswith('c'):
        return None, 'CANCELLED'
    quantity = values.get('Quantity')
    if isinstance(quantity, bool) or not isinstance(quantity, (int, float)) or not math.isfinite(quantity) or quantity <= 0 or quantity != int(quantity):
        return None, 'INVALID_QUANTITY'
    try:
        price = Decimal(str(values.get('UnitPrice')))
    except InvalidOperation:
        return None, 'INVALID_PRICE'
    if not price.is_finite() or price <= 0:
        return None, 'INVALID_PRICE'
    # Examine base-10 digits directly: Decimal multiplication can round under
    # the active context, including tiny nonzero prices underflowing to zero.
    digits, exponent = price.as_tuple().digits, price.as_tuple().exponent + 2
    cutoff = len(digits) + exponent
    if exponent < 0 and any(digits[max(0, cutoff):]):
        return None, 'FRACTIONAL_PENCE'
    if price > Decimal('10000000'):
        pence = 1000000001  # preserve rejection precedence without huge integers
    elif exponent < 0:
        pence = int(''.join(map(str, digits[:cutoff])))
    else:
        pence = int(''.join(map(str, digits))) * (10 ** exponent)
    country = values.get('Country')
    if not valid_identifier(order, 64) or not valid_identifier(product, 64) or not isinstance(country, str) or not country.strip() or values.get('InvoiceDate') is None:
        return None, 'MISSING_OR_INVALID_METADATA'
    sold_at, reason = localize(values.get('InvoiceDate'))
    if reason:
        return None, reason
    quantity, pence = int(quantity), int(pence)
    if quantity > 1000000 or pence > 1000000000 or quantity * pence > SAFE:
        return None, 'ARITHMETIC_BOUNDS'
    return {'order_id': order, 'product_id': product, 'quantity': str(quantity),
            'unit_price_pence': str(pence), 'sold_at': sold_at.isoformat(timespec='milliseconds' if sold_at.microsecond else 'seconds'),
            'country': unicodedata.normalize('NFC', country.strip()), 'raw_country': country,
            'report_date': sold_at.date().isoformat()}, None


def csv_bytes(rows):
    buffer = io.StringIO(newline='')
    writer = csv.writer(buffer, lineterminator='\n')
    writer.writerow(COLUMNS)
    writer.writerows([[row[column] for column in COLUMNS] for row in rows])
    return buffer.getvalue().encode('utf-8')


def group_limit_reason(rows, size, revenue):
    if rows > 500:
        return 'TOO_MANY_ROWS'
    if size > 65536:
        return 'FILE_TOO_LARGE'
    if revenue > SAFE:
        return 'ARITHMETIC_OVERFLOW'
    return None


def publish(root, artifacts):
    # Check every existing output before writing anything. A cohort ID is immutable.
    for name, payload in artifacts.items():
        destination = root / name
        if destination.exists() and destination.read_bytes() != payload:
            raise ValueError(f'Output differs for existing cohort artifact: {name}; use a new cohort/output root.')
    for name, payload in artifacts.items():
        destination = root / name
        if not destination.exists():
            destination.parent.mkdir(parents=True, exist_ok=True)
            atomic_publish(destination, payload)


def prepare(raw, sheet, cohort_id='uci-v1', seed=42, output_root=Path('data')):
    raw, output_root = Path(raw), Path(output_root)
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', cohort_id):
        raise ValueError('Invalid cohort_id.')
    raw_hash = digest(raw.read_bytes())
    groups = defaultdict(list)
    sources = {}
    counts = Counter()
    rejected = []
    total = 0
    book = openpyxl.load_workbook(raw, read_only=True, data_only=True)
    try:
        if sheet not in book.sheetnames:
            raise ValueError(f'Sheet does not exist: {sheet}')
        iterator = book[sheet].iter_rows(values_only=True)
        header = next(iterator, ())
        required = {'InvoiceNo', 'StockCode', 'Quantity', 'InvoiceDate', 'UnitPrice', 'Country'}
        if not required.issubset(header) or len(header) != len(set(header)):
            raise ValueError('Missing/duplicate UCI workbook columns.')
        for row_id, cells in enumerate(iterator, 2):
            total += 1
            record, reason = normalize(dict(zip(header, cells)))
            if reason:
                counts[reason] += 1
                rejected.append({'raw_row_id': row_id, 'reason': reason})
                continue
            source = country_id(record['country'])
            if source in sources and sources[source]['normalized_country'] != record['country']:
                raise ValueError('Country source_id collision detected.')
            mapping = sources.setdefault(source, {'source_id': source, 'normalized_country': record['country'],
                                                   'raw_labels': set()})
            mapping['raw_labels'].add(record.pop('raw_country'))
            record['line_id'] = str(row_id)
            groups[(source, record['report_date'])].append(record)
    finally:
        book.close()
    if digest(raw.read_bytes()) != raw_hash:
        raise ValueError('Raw changed during preparation.')
    eligible, skipped, contents = [], [], {}
    for (source, date), rows in sorted(groups.items()):
        payload = csv_bytes(rows)
        filename = f'{source}_{date}.csv'
        descriptor = {'source_id': source, 'source_label': sorted(sources[source]['raw_labels'])[0],
                      'report_date': date, 'raw_row_ids': [int(r['line_id']) for r in rows],
                      'filename': filename, 'row_count': len(rows), 'size_bytes': len(payload), 'sha256': digest(payload)}
        reason = group_limit_reason(len(rows), len(payload), sum(int(r['quantity']) * int(r['unit_price_pence']) for r in rows))
        if reason:
            skipped.append({**descriptor, 'reason': reason})
        else:
            eligible.append(descriptor)
            contents[filename] = payload
    eligible.sort(key=lambda group: (digest(f"{seed}\n{group['source_id']}\n{group['report_date']}".encode('utf-8')),
                                     group['source_id'], group['report_date']))
    selected = eligible[:50]
    skipped.extend({**group, 'reason': 'NOT_SELECTED'} for group in eligible[50:])
    kept = sum(len(rows) for rows in groups.values())
    summary = {'schema_version': 1, 'cohort_id': cohort_id, 'raw_sha256': raw_hash,
               'input_rows': total, 'kept_rows': kept, 'primary_reason_counts': dict(sorted(counts.items())),
               'rejected_rows': rejected, 'selected_rows': sum(group['row_count'] for group in selected),
               'unselected_kept_rows': sum(group['row_count'] for group in skipped)}
    assert total == kept + sum(counts.values())
    manifest = {'schema_version': 1, 'cohort_id': cohort_id,
                'source': {'url': 'https://archive.ics.uci.edu/dataset/352/online%2Bretail',
                           'doi': '10.24432/C5BW33', 'license': 'CC BY 4.0', 'attribution': 'Chen, D. (2015). Online Retail. UCI Machine Learning Repository.'},
                'raw': {'filename': raw.name, 'sha256': raw_hash, 'size_bytes': raw.stat().st_size},
                'workbook': raw.name, 'sheet': sheet, 'filter_version': 'uci-positive-v1',
                'business_timezone': 'Europe/London', 'dst_policy': 'roundtrip-both-folds-reject-ambiguous-or-nonexistent',
                'seed': seed, 'selection_algorithm': 'sha256-rank-v1', 'serialization_version': 'utf8-lf-csv-minimal-json-sorted-v1',
                'tool_versions': {'python': platform.python_version(), 'openpyxl': openpyxl.__version__, 'tzdata': tzdata.__version__},
                'cleaning_summary_sha256': digest(canonical(summary)),
                'source_mapping': [{**sources[key], 'raw_labels': sorted(sources[key]['raw_labels']),
                                    'source_label': sorted(sources[key]['raw_labels'])[0]} for key in sorted(sources)],
                'eligible_group_count': len(eligible), 'selected': selected,
                'skipped': sorted(skipped, key=lambda group: (group['source_id'], group['report_date'])),
                'bursts': {str(size): [group['filename'] for group in selected[:size]] if len(selected) >= size else None for size in (1, 10, 50)}}
    artifacts = {f'prepared/{cohort_id}/{group["filename"]}': contents[group['filename']] for group in selected}
    artifacts[f'manifests/{cohort_id}.json'] = canonical(manifest)
    artifacts['manifests/cleaning_summary.json'] = canonical(summary)
    publish(output_root, artifacts)
    return manifest


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--sheet', default='Online Retail')
    parser.add_argument('--cohort-id', default='uci-v1')
    parser.add_argument('--seed', type=int, default=42)
    parser.add_argument('--output-root', type=Path, default=Path('data'))
    arguments = parser.parse_args()
    try:
        result = prepare(arguments.input, arguments.sheet, arguments.cohort_id, arguments.seed, arguments.output_root)
        print(f"Prepared {len(result['selected'])} snapshots from {result['eligible_group_count']} eligible groups.")
    except Exception as error:
        parser.exit(1, f'Preparation failed: {error}\n')
