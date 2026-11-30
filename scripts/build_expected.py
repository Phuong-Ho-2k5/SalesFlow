"""Independent oracle: re-read raw XLSX, re-derive membership and reconcile CSV rows.

Business rules are intentionally implemented independently of prepare_uci/core.
Only standard libraries and the locked XLSX/timezone packages are shared.
"""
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
import re
import unicodedata
from zoneinfo import ZoneInfo
import openpyxl
import tzdata
from artifact_io import atomic_publish

FIELDS = ('order_id', 'line_id', 'product_id', 'quantity', 'unit_price_pence', 'sold_at')
MAX_SAFE = 9007199254740991
with (Path(tzdata.__file__).parent / 'zoneinfo/Europe/London').open('rb') as source:
    BUSINESS_ZONE = ZoneInfo.from_file(source, key='Europe/London')


def encode_json(value):
    return (json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n').encode('utf-8')


def sha(payload):
    return hashlib.sha256(payload).hexdigest()


def code(value):
    if value is None or isinstance(value, bool):
        return ''
    if isinstance(value, (int, float)):
        return str(int(value)) if math.isfinite(value) and value == int(value) else ''
    return str(value)


def acceptable_code(value):
    return 0 < len(value) <= 64 and all(not (ord(c) < 32 or 127 <= ord(c) <= 159) for c in value)


def derive_record(raw_row, number):
    invoice, stock = code(raw_row.get('InvoiceNo')), code(raw_row.get('StockCode'))
    if invoice[:1].lower() == 'c':
        return None, 'CANCELLED'
    amount = raw_row.get('Quantity')
    if isinstance(amount, bool) or not isinstance(amount, (int, float)) or not math.isfinite(amount) or amount <= 0 or int(amount) != amount:
        return None, 'INVALID_QUANTITY'
    try:
        sterling = Decimal(str(raw_row.get('UnitPrice')))
    except InvalidOperation:
        return None, 'INVALID_PRICE'
    if not sterling.is_finite() or sterling <= 0:
        return None, 'INVALID_PRICE'
    decimal_parts = sterling.as_tuple()
    decimal_places = max(0, -decimal_parts.exponent - 2)
    if decimal_places and any(decimal_parts.digits[-decimal_places:]):
        return None, 'FRACTIONAL_PENCE'
    if sterling > Decimal(10000000):
        scaled = 1000000001
    else:
        exact_digits = decimal_parts.digits[:-decimal_places] if decimal_places else decimal_parts.digits
        scaled = int(''.join(str(digit) for digit in exact_digits)) * (10 ** max(0, decimal_parts.exponent + 2))
    country, naive = raw_row.get('Country'), raw_row.get('InvoiceDate')
    if not acceptable_code(invoice) or not acceptable_code(stock) or not isinstance(country, str) or not country.strip() or naive is None:
        return None, 'MISSING_OR_INVALID_METADATA'
    if not isinstance(naive, datetime) or naive.tzinfo is not None:
        return None, 'INVALID_DATE'
    possible = set()
    for fold in (0, 1):
        instant = naive.replace(tzinfo=BUSINESS_ZONE, fold=fold).astimezone(timezone.utc)
        if instant.astimezone(BUSINESS_ZONE).replace(tzinfo=None) == naive:
            possible.add(instant)
    if len(possible) != 1:
        return None, 'AMBIGUOUS_LOCAL_TIME' if possible else 'NONEXISTENT_LOCAL_TIME'
    stamp = next(iter(possible)).astimezone(BUSINESS_ZONE)
    quantity, pence = int(amount), int(scaled)
    if quantity > 1000000 or pence > 1000000000 or quantity * pence > MAX_SAFE:
        return None, 'ARITHMETIC_BOUNDS'
    normalized = unicodedata.normalize('NFC', country.strip())
    return {'source_id': 'uci-country-' + sha(normalized.encode('utf-8'))[:16],
            'country': normalized, 'raw_country': country, 'report_date': stamp.date().isoformat(),
            'order_id': invoice, 'line_id': str(number), 'product_id': stock,
            'quantity': str(quantity), 'unit_price_pence': str(pence),
            'sold_at': stamp.isoformat(timespec='milliseconds' if stamp.microsecond else 'seconds')}, None


def serialize_rows(rows):
    text = io.StringIO(newline='')
    writer = csv.writer(text, lineterminator='\n')
    writer.writerow(FIELDS)
    for record in rows:
        writer.writerow([record[field] for field in FIELDS])
    return text.getvalue().encode('utf-8')


def totals(rows):
    products = {}
    quantity, revenue = 0, 0
    orders = set()
    for record in rows:
        count, unit = int(record['quantity']), int(record['unit_price_pence'])
        line_revenue = count * unit
        orders.add(record['order_id'])
        quantity += count
        revenue += line_revenue
        product = products.setdefault(record['product_id'], {'quantity': 0, 'revenue_pence': 0})
        product['quantity'] += count
        product['revenue_pence'] += line_revenue
        if any(value > MAX_SAFE for value in (line_revenue, quantity, revenue, product['quantity'], product['revenue_pence'])):
            raise ValueError('Oracle arithmetic exceeds safe integer range.')
    return {'currency': 'GBP', 'row_count': len(rows), 'distinct_order_count': len(orders),
            'total_quantity': quantity, 'total_revenue_pence': revenue,
            'products': [{'product_id': key, **products[key]} for key in sorted(products)]}


def reconcile(raw, manifest_path, prepared):
    raw, manifest_path, prepared = Path(raw), Path(manifest_path), Path(prepared)
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes)
    fixed = {'schema_version': 1, 'filter_version': 'uci-positive-v1', 'business_timezone': 'Europe/London',
             'selection_algorithm': 'sha256-rank-v1', 'serialization_version': 'utf8-lf-csv-minimal-json-sorted-v1',
             'dst_policy': 'roundtrip-both-folds-reject-ambiguous-or-nonexistent'}
    if any(manifest.get(key) != value for key, value in fixed.items()):
        raise ValueError('Unsupported manifest configuration/version.')
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', manifest['cohort_id']) or type(manifest['seed']) is not int:
        raise ValueError('Invalid cohort ID/seed.')
    selected_filenames = {group['filename'] for group in manifest['selected']}
    actual_filenames = {path.name for path in prepared.iterdir() if path.is_file() and path.suffix.lower() == '.csv'}
    if actual_filenames != selected_filenames:
        raise ValueError('Prepared CSV filename set differs from selected manifest; remove stale files or use a fresh output root.')
    raw_hash = sha(raw.read_bytes())
    if manifest['raw'] != {'filename': raw.name, 'sha256': raw_hash, 'size_bytes': raw.stat().st_size} or manifest['workbook'] != raw.name:
        raise ValueError('Raw workbook identity/hash mismatch.')
    if manifest['source']['doi'] != '10.24432/C5BW33' or manifest['source']['license'] != 'CC BY 4.0':
        raise ValueError('Missing UCI provenance/license.')
    if manifest['tool_versions']['tzdata'] != tzdata.__version__ or manifest['tool_versions']['openpyxl'] != openpyxl.__version__:
        raise ValueError('Oracle toolchain differs from manifest.')
    groups, labels, country_names = defaultdict(list), defaultdict(set), {}
    reason_counts, rejected, input_count = Counter(), [], 0
    book = openpyxl.load_workbook(raw, read_only=True, data_only=True)
    try:
        iterator = book[manifest['sheet']].iter_rows(values_only=True)
        columns = next(iterator, ())
        required = {'InvoiceNo', 'StockCode', 'Quantity', 'InvoiceDate', 'UnitPrice', 'Country'}
        if not required.issubset(columns) or len(columns) != len(set(columns)):
            raise ValueError('Invalid raw columns.')
        for number, cells in enumerate(iterator, 2):
            input_count += 1
            record, reason = derive_record(dict(zip(columns, cells)), number)
            if reason:
                reason_counts[reason] += 1
                rejected.append({'raw_row_id': number, 'reason': reason})
                continue
            source = record['source_id']
            if source in country_names and country_names[source] != record['country']:
                raise ValueError('Oracle detected source hash collision.')
            country_names[source] = record['country']
            labels[source].add(record['raw_country'])
            groups[(source, record['report_date'])].append(record)
    finally:
        book.close()
    if sha(raw.read_bytes()) != raw_hash:
        raise ValueError('Raw changed during oracle run.')
    candidates, excluded, payloads = [], [], {}
    for (source, date), rows in sorted(groups.items()):
        payload = serialize_rows(rows)
        item = {'source_id': source, 'source_label': sorted(labels[source])[0], 'report_date': date,
                'raw_row_ids': [int(record['line_id']) for record in rows],
                'filename': f'{source}_{date}.csv', 'row_count': len(rows), 'size_bytes': len(payload), 'sha256': sha(payload)}
        sum_pence = sum(int(record['quantity']) * int(record['unit_price_pence']) for record in rows)
        reason = 'TOO_MANY_ROWS' if len(rows) > 500 else 'FILE_TOO_LARGE' if len(payload) > 65536 else 'ARITHMETIC_OVERFLOW' if sum_pence > MAX_SAFE else None
        if reason:
            excluded.append({**item, 'reason': reason})
        else:
            candidates.append(item)
            payloads[item['filename']] = payload
    candidates.sort(key=lambda item: (sha(f"{manifest['seed']}\n{item['source_id']}\n{item['report_date']}".encode('utf-8')), item['source_id'], item['report_date']))
    chosen = candidates[:50]
    excluded.extend({**item, 'reason': 'NOT_SELECTED'} for item in candidates[50:])
    excluded.sort(key=lambda item: (item['source_id'], item['report_date']))
    mapping = [{'source_id': source, 'normalized_country': country_names[source], 'raw_labels': sorted(labels[source]),
                'source_label': sorted(labels[source])[0]} for source in sorted(labels)]
    expected_bursts = {str(n): [item['filename'] for item in chosen[:n]] if len(chosen) >= n else None for n in (1, 10, 50)}
    if manifest['selected'] != chosen or manifest['skipped'] != excluded or manifest['source_mapping'] != mapping or manifest['bursts'] != expected_bursts or manifest['eligible_group_count'] != len(candidates):
        raise ValueError('Manifest membership/selection/mapping differs from independently derived raw groups.')
    kept = sum(len(rows) for rows in groups.values())
    cleaning = {'schema_version': 1, 'cohort_id': manifest['cohort_id'], 'raw_sha256': raw_hash,
                'input_rows': input_count, 'kept_rows': kept, 'primary_reason_counts': dict(sorted(reason_counts.items())),
                'rejected_rows': rejected, 'selected_rows': sum(item['row_count'] for item in chosen),
                'unselected_kept_rows': sum(item['row_count'] for item in excluded)}
    cleaning_bytes = (manifest_path.parent / 'cleaning_summary.json').read_bytes()
    if sha(cleaning_bytes) != manifest['cleaning_summary_sha256'] or cleaning_bytes != encode_json(cleaning):
        raise ValueError('Cleaning audit mismatch against raw.')
    if not chosen:
        raise ValueError('Cohort has no eligible snapshots.')
    envelopes, cohort_rows = {}, []
    for item in chosen:
        payload = (prepared / item['filename']).read_bytes()
        if payload != payloads[item['filename']]:
            raise ValueError(f"CSV row mapping/bytes mismatch: {item['filename']}")
        rows = groups[(item['source_id'], item['report_date'])]
        cohort_rows.extend(rows)
        envelopes[item['filename'].removesuffix('.csv') + '.json'] = {
            'schema_version': 1, 'cohort_id': manifest['cohort_id'], 'raw_sha256': raw_hash,
            'manifest_sha256': sha(manifest_bytes), 'csv_sha256': sha(payload),
            'source_id': item['source_id'], 'report_date': item['report_date'], 'result': totals(rows)}
    summary = {'schema_version': 1, 'cohort_id': manifest['cohort_id'], 'raw_sha256': raw_hash,
               'manifest_sha256': sha(manifest_bytes), 'snapshot_count': len(chosen),
               'scope': 'Selected Country/day groups only; positive non-cancelled rows, not net accounting revenue.',
               **totals(cohort_rows)}
    return envelopes, summary


def build(raw, manifest, prepared, output):
    envelopes, summary = reconcile(raw, manifest, prepared)
    artifacts = {name: encode_json(value) for name, value in envelopes.items()}
    artifacts['cohort-summary.json'] = encode_json(summary)
    output = Path(output)
    for name, payload in artifacts.items():
        path = output / name
        if path.exists() and path.read_bytes() != payload:
            raise ValueError(f'Expected artifact changed: {name}; choose a fresh output directory.')
    output.mkdir(parents=True, exist_ok=True)
    for name, payload in artifacts.items():
        path = output / name
        if not path.exists():
            atomic_publish(path, payload)
    return summary


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--manifest', type=Path, required=True)
    parser.add_argument('--prepared', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    arguments = parser.parse_args()
    try:
        result = build(arguments.input, arguments.manifest, arguments.prepared, arguments.output)
        print(f"Oracle reconciled {result['snapshot_count']} snapshots, {result['row_count']} rows, {result['total_revenue_pence']} pence.")
    except Exception as error:
        parser.exit(1, f'Oracle failed: {error}\n')
