# SalesFlow data — UCI Online Retail

Nguồn: Chen, D. (2015). **Online Retail**, UCI Machine Learning Repository.
[Dataset](https://archive.ics.uci.edu/dataset/352/online%2Bretail), DOI [10.24432/C5BW33](https://doi.org/10.24432/C5BW33), giấy phép **CC BY 4.0**. CSV trong `prepared/uci-v1/` là bản chuyển đổi và lọc từ nguồn này.

Country là quốc gia khách hàng. Snapshot là trọn nhóm Country/ngày sau lọc, không đại diện một chi nhánh. Doanh thu chỉ gồm các dòng dương không hủy sau lọc, không phải doanh thu ròng kế toán. Không sử dụng CustomerID hoặc Description trong CSV.

## Cài môi trường

Từ repo root, cần Node.js 24, npm 11 và Python 3.10+. PowerShell:

```powershell
npm ci
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-data.lock
$env:PYTHON = (Resolve-Path .venv/Scripts/python.exe).Path
```

Các lệnh dữ liệu tự ưu tiên `.venv` nếu không đặt `PYTHON`. Trên Linux/macOS dùng `.venv/bin/python`. Python dùng tzdata đã pin ngay cả khi máy có timezone database khác. Không cài dependency toàn hệ thống.

Python 3.10+ là yêu cầu runtime chung. Để tái tạo **đúng bytes của cohort đã commit**, dùng **Python 3.10.11**, dependency lock hiện tại và giữ basename raw **`Online Retail.xlsx`**: phiên bản Python và tên workbook đều nằm trong manifest canonical. Nếu dùng phiên bản/tên khác, tạo cohort và output root mới thay vì ghi đè `uci-v1`. `verify:core` không yêu cầu Python.

## Raw và provenance

```powershell
npm run data:fetch
```

Downloader lấy archive UCI, xác minh workbook và lưu `raw/Online Retail.xlsx` cùng `raw/Online Retail.acquisition.json`. File raw có sẵn không bị ghi đè. Nếu đã tải raw ở nơi khác, bỏ qua download và dùng đường dẫn đó trong `--input`.

Raw chuẩn dùng cho cohort `uci-v1`: SHA-256 `43465a06f2ccf7c8b5bd2892bc7defb52f97487934fe93b16ae4c3936424676d`, sheet `Online Retail`. Raw và acquisition record bị Git ignore. Ngày tải chỉ ở acquisition record, không nằm trong artifact canonical.

## Tạo và đối chiếu dữ liệu

```powershell
npm run data:prepare -- --input "data/raw/Online Retail.xlsx"
npm run data:expected -- --input "data/raw/Online Retail.xlsx" --manifest data/manifests/uci-v1.json --prepared data/prepared/uci-v1 --output data/expected/uci-v1
npm run data:verify -- --input "data/raw/Online Retail.xlsx" --manifest data/manifests/uci-v1.json --prepared data/prepared/uci-v1 --expected data/expected/uci-v1
npm run verify:core -- --manifest data/manifests/uci-v1.json --prepared data/prepared/uci-v1 --expected data/expected/uci-v1
```

`prepare_uci.py` giữ raw line_id trước mọi thao tác lọc; không xóa dòng chỉ vì nội dung trùng. Cleaning audit ghi một primary reason cho từng raw row bị loại, theo thứ tự đã công bố; `input_rows = kept_rows + sum(primary_reason_counts)`. Các dòng còn lại nhưng thuộc nhóm không được chọn được đếm riêng.

CSV UTF-8 không BOM, newline LF, thứ tự cột cố định, quote chuẩn CSV và thứ tự raw rows tăng dần. Giới hạn 500 dòng và 65.536 bytes tính cả header/newline. Nhóm quá lớn bị skipped nguyên nhóm, không cắt file.

Giả định InvoiceDate thuộc Europe/London. Kiểm tra cả hai fold qua UTC; thời điểm naive không tồn tại hoặc mơ hồ bị loại. Pence tính bằng Decimal, không làm tròn. Core nhận ISO timestamp có giây, tùy chọn 1–3 chữ số milliseconds và offset `Z`/`±HH:MM`; offset phải đúng London tại instant đó.

Chọn nhóm theo `sha256-rank-v1`: SHA-256 của `seed + "\n" + source_id + "\n" + report_date`, seed 42; tie-break source_id/ngày. Lấy tối đa 50 nhóm đủ điều kiện. Burst 1/10/50 là prefix lồng nhau; burst không đủ nhóm được ghi null. `source_id` dựa trên Country NFC/trim, có phát hiện collision.

Oracle `build_expected.py` đọc lại toàn raw và áp lại quy tắc độc lập; không import nghiệp vụ preparation/core. Kiểm tra membership đầy đủ từng nhóm, mapping từng dòng, checksum và các totals/product totals. Expected gắn raw/manifest/CSV hash; tổng số đơn toàn cohort là distinct InvoiceNo toàn tập.

## Artifact đã chốt

- `prepared/uci-v1/*.csv`: 50 snapshot được chọn trong 1.253 nhóm đủ điều kiện.
- `manifests/uci-v1.json`: nguồn, config/toolchain, source mapping, selected/skipped, raw IDs, bytes và hashes.
- `manifests/cleaning_summary.json`: đối soát số dòng và rejection audit.
- `expected/uci-v1/*.json`: oracle từng snapshot và `cohort-summary.json`.

Cohort này có 1.485 dòng, 76 order IDs khác nhau, tổng quantity 49.145 và 7.915.580 pence. Chỉ diễn giải kết quả trong phạm vi nhóm được chọn. `.gitattributes` bảo vệ bytes CSV/JSON canonical khỏi đổi newline khi checkout trên Windows.

Cùng raw/config/toolchain tạo cùng artifact bytes. Toolchain version nằm trong manifest; đổi phiên bản Python/openpyxl/tzdata là thay đổi config tái lập. Output khác dưới cùng cohort ID bị từ chối; thử config khác bằng cohort ID/output root mới. Không xóa âm thầm artifact đã chốt.

## Kiểm tra

Raw/CSV/JSON được ghi hoàn chỉnh vào file tạm cùng filesystem rồi công bố độc quyền qua hard link. Nếu filesystem không hỗ trợ cơ chế này, công cụ báo lỗi an toàn thay vì ghi dở vào đường dẫn canonical. Có thể chạy lại sau lỗi để bổ sung artifact chưa được công bố; artifact hoàn chỉnh đã có được kiểm tra trước khi tái sử dụng.

`verify:core` dùng CSV/manifest/expected đã commit và chạy trực tiếp bằng Node.js, không cần XLSX hoặc Python. `data:verify` đọc lại raw để đối chiếu dữ liệu và expected.

Để tái tạo bộ artifact thứ hai và so sánh từng byte:

```powershell
node scripts/run-python.mjs scripts/verify_reproducibility.py --input "data/raw/Online Retail.xlsx" --manifest data/manifests/uci-v1.json --prepared data/prepared/uci-v1 --expected data/expected/uci-v1
```

**Yêu cầu tài liệu local:** `/docs/` hiện bị Git ignore. `npm run check` cần `docs/openapi.yaml`, schemas và `docs/design/schema.sql` trên máy; một clone chỉ có source Git phải bổ sung gói docs này trước khi chạy đầy đủ các bước kiểm tra. `verify:core` chạy độc lập với docs.

Core cung cấp `processSnapshot(bytes, context)` để tích hợp vào pipeline. API nghiệp vụ, persistence và Queue chưa nằm trong phạm vi dữ liệu này.
