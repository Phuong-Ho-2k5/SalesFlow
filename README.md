# SalesFlow

SalesFlow là project hướng đến xây dựng hệ thống tự động kiểm tra và tổng hợp dữ liệu doanh thu trên Cloudflare.

Người dùng tải file CSV lên hệ thống. File được lưu trữ và xử lý nền để kiểm tra dữ liệu, tổng hợp doanh thu và tạo báo cáo.

## Chức năng dự kiến

- Tải lên và lưu trữ file dữ liệu bán hàng.
- Kiểm tra định dạng, dữ liệu và tổng hợp doanh thu.
- Theo dõi trạng thái xử lý và tải báo cáo.
- Tự động thử lại khi gặp lỗi tạm thời, lưu lỗi kéo dài vào Dead Letter Queue.
- Hỗ trợ chạy lại job và tránh cộng doanh thu trùng.

## Công nghệ dự kiến

| Công nghệ | Vai trò |
|---|---|
| TypeScript, Cloudflare Workers | API và xử lý nền |
| Cloudflare Queues | Hàng đợi xử lý và Dead Letter Queue |
| Cloudflare R2 | Lưu file gốc và báo cáo |
| Cloudflare D1 | Lưu trạng thái job và kết quả |
| HTML, CSS, JavaScript | Giao diện upload và theo dõi job |
| Python | Chuẩn bị dữ liệu và chạy thực nghiệm |

## Dữ liệu

Dữ liệu thực nghiệm sử dụng bộ **UCI Online Retail**, chuyển đổi sang CSV và phân nhóm theo quốc gia khách hàng, ngày giao dịch. Doanh thu được tính bằng pence, với đơn vị tiền tệ GBP. Nguồn: Chen, D. (2015), [DOI 10.24432/C5BW33](https://doi.org/10.24432/C5BW33), giấy phép CC BY 4.0. Xem [hướng dẫn dữ liệu và tái lập](data/README.md).

## Trạng thái

M4 đã có pipeline hoàn chỉnh ở local: API tiếp nhận CSV bất biến vào R2, lưu job/outbox trong D1 và publish vào Queue; Consumer claim theo lease/generation, kiểm tra checksum, xử lý CSV và chốt `DONE` hoặc `REJECTED`. API tải report JSON/CSV hoặc CSV lỗi chỉ từ artifact đã commit. Cohort 50 snapshot UCI khớp oracle độc lập khi chạy qua Queue/Consumer.

Trạng thái hiện tại là **LOCAL_READY / CLOUD_BLOCKED**: chưa tạo resource hoặc deploy cloud; tài khoản yêu cầu kích hoạt R2, Workers plan/quota chưa xác minh đủ. Người dùng chọn hoàn thiện local trước. Cron recovery, DLQ audit, replay/revision, daily report và giao diện upload còn ở các mốc sau.

## Chạy local

Cần Node.js 24, npm 11 và Python 3.10+. Script tự tìm `python`, `python3` hoặc `py -3` theo hệ điều hành; có thể đặt biến `PYTHON` thành đường dẫn executable. Phụ thuộc dữ liệu được pin trong `requirements-data.lock`; xem cách cài venv trong [data/README.md](data/README.md).

Chạy trong thư mục gốc `SalesFlow`:

```sh
npm ci
npm run setup:local
npm run db:migrate:local
npm run check
npm test
npm run build:check
npm run dev:stack
```

Mở http://127.0.0.1:8787. `npm run dev:stack` chạy cả API và Consumer dùng chung D1/R2 local; job hợp lệ có thể hoàn tất thành DONE. `npm run dev` chỉ chạy API, phù hợp kiểm tra tiếp nhận M3.

Health trả `milestone=M4`; `pipeline_ready` mặc định false vì cờ này chỉ được bật trên deployment đã kiểm chứng, không phải live-probe D1/R2/Queue. Cờ false không tắt Consumer khi chạy local stack.

`setup:local` tạo token riêng trong `apps/api/.dev.vars`, không in giá trị hoặc ghi đè file đã có. Secret và dữ liệu runtime local đã được loại khỏi Git.

## Kiểm tra API tiếp nhận

`npm test` chạy API, Consumer, pipeline và script tests trên workerd/Miniflare với D1, R2 và Queue local tách biệt, không cần raw XLSX hay docs. Các ca kiểm tra gồm upload đồng thời, rollback D1, lỗi R2/Queue, lease/generation, artifact không được công bố trước commit và 50 CSV UCI qua Queue/Consumer khớp full oracle.

Khi `npm run dev` đang chạy, mở terminal khác để chạy smoke test HTTP bằng Postman CLI đã cài:

```sh
npm run test:api:http
```

Lệnh đọc API token local, chạy collection ở [tests/api/m3.postman_collection.json](tests/api/m3.postman_collection.json) rồi xóa file environment tạm. Mỗi lượt dùng namespace mới; job thử nghiệm được giữ trong D1 local. Lệnh này kiểm tra tiếp nhận, chưa kiểm tra xử lý nền hay tạo báo cáo.

Với `npm run dev:stack` đang chạy, kiểm tra cả xử lý nền và tải artifact bằng:

```sh
npm run test:m4:http
```

Runner kiểm tra provenance/checksum trước khi tạo hai job: một UCI và một synthetic sai schema. Uploader process kết thúc trước khi verifier poll/download, deadline xử lý tối đa 120 giây. Collection [M4](tests/api/m4.postman_collection.json) kiểm tra 10 request/21 assertion; environment secret tạm được xóa, run không gửi lên workspace. Job thử được giữ trong D1. Evidence local lưu trong `docs/evidence/m4-local-smoke.json`.

API dùng `Authorization: Bearer <API_TOKEN>` hoặc admin token:

| Thao tác | API | Kết quả |
|---|---|---|
| Tạo snapshot | `POST /api/jobs` với JSON metadata | `201` mới, `200` trùng hoàn toàn, `409` metadata xung đột |
| Nhận file | `PUT /api/jobs/{id}/source`, `Content-Type: text/csv`, `X-Job-Generation: 0` | `202` source/outbox bền vững, `200` upload lại |
| Xem job | `GET /api/jobs/{id}` | Metadata, status, timestamps, attempts, `publish_pending` |
| Danh sách | `GET /api/jobs?dataset_namespace=demo&limit=25` | Lọc thêm `source_id`, `report_date`, `status`; phân trang bằng `next_cursor` |
| Tải report | `GET /api/jobs/{id}/report?format=json` hoặc `format=csv` (mặc định) | SnapshotResult JSON hoặc product CSV của job DONE |
| Tải lỗi | `GET /api/jobs/{id}/errors` | CSV lỗi của job REJECTED |

Artifact chưa sẵn sàng trả `409 ARTIFACT_NOT_READY`; terminal không có loại artifact đó trả `404 ARTIFACT_NOT_FOUND`. Object đã commit bị mất/lỗi lưu trữ trả `503 SERVICE_UNAVAILABLE`. CSV tải về neutralize ô chuỗi có thể bị spreadsheet hiểu là công thức; JSON giữ nguyên giá trị. Số tiền là integer pence/GBP.

Metadata bắt buộc: `dataset_namespace`, `dataset_id`, `cohort_id`, `manifest_hash`, `source_id`, `source_label`, `report_date`, `currency`, `business_timezone`, `filename`, `size_bytes`, `sha256`. Với UCI, lấy metadata từ `data/manifests/uci-v1.json`, hash bytes manifest cho `manifest_hash`, giữ `currency=GBP` và `business_timezone=Europe/London`.

Nếu Queue lỗi, source/outbox đã lưu vẫn được tiếp nhận với `publish_pending=true`. Upload lại đúng bytes/generation thử publish lại; đối soát tự động bằng Cron thuộc phần recovery tiếp theo. Request sai metadata, size hoặc checksum không nhận file và có thể sửa request để thử lại. Sau lỗi `503`, đọc lại job trước khi retry vì R2 có thể đã ghi source.

## Tài liệu

`docs/` hiện chỉ lưu local theo `.gitignore`. `npm run check` cần OpenAPI/schemas và SQL thiết kế trong thư mục này; clone mới cần bổ sung gói docs trước khi chạy đầy đủ các bước kiểm tra. Lệnh đối chiếu core với CSV/expected đã commit không cần docs hoặc raw XLSX:

```sh
npm run verify:core -- --manifest data/manifests/uci-v1.json --prepared data/prepared/uci-v1 --expected data/expected/uci-v1
```

- [Phạm vi](docs/scope.md), [dữ liệu](docs/data.md), [hợp đồng API](docs/api-contract.md) và [OpenAPI](docs/openapi.yaml).
- [Thiết kế hệ thống](docs/system-design.md) và [SQL thiết kế](docs/design/schema.sql).
- [Preflight hiện tại](docs/preflight.md).

`npm run preflight` chỉ đọc trạng thái Cloudflare, ghi evidence M4 riêng và giữ các xác minh thủ công còn mới/cùng account; không ghi đè tài liệu preflight. Exit 2 khi cloud gate chưa đủ; không tạo resource hoặc kích hoạt billing. Lệnh deploy mặc định bị chặn; staging yêu cầu hai config thật, account/bindings nhất quán, preflight PASS còn mới và source đã commit. Xem [runbook triển khai](docs/m4-deployment-runbook.md), [kết quả M4 local](docs/M4-summary.md).
