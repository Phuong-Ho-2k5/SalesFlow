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

M5 đã có reliability/recovery ở local: publisher có token/epoch và budget; Consumer audit DLQ trước ack; Cron/admin đối soát upload dở, outbox và lease hết hạn; admin replay/revision theo generation. Fault injection có TTL chỉ bật trên staging, được kiểm chứng bằng bindings Miniflare local trong integration tests. Daily report và UI/CLI đầy đủ thuộc M6.

Trạng thái là **LOCAL_READY / CLOUD_BLOCKED** sau khi các kiểm tra local pass. Cloud còn gate R2 activation, Workers plan/quota và triển khai staging. Chỉ đánh M5 DONE sau evidence DLQ và Cron cloud thật. Xem [M5 summary](docs/M5-summary.md), [runbook staging](docs/m5-deployment-runbook.md) và [cloud checklist](docs/evidence/m5-cloud-checklist.md).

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

Health trả `milestone=M5`; `pipeline_ready` mặc định false vì cờ này chỉ được bật trên deployment đã kiểm chứng, không phải live-probe D1/R2/Queue. Cờ false không tắt Consumer khi chạy local stack.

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

Nếu Queue lỗi, source/outbox đã lưu vẫn được tiếp nhận với `publish_pending=true`. Upload lại đúng bytes/generation thử publish lại; Cron M5 sẽ đối soát có giới hạn; hết budget cần operator kiểm tra. Request sai metadata, size hoặc checksum không nhận file và có thể sửa request để thử lại. Sau lỗi `503`, đọc lại job trước khi retry vì R2 có thể đã ghi source.

## Tài liệu

`docs/` hiện chỉ lưu local theo `.gitignore`. `npm run check` cần OpenAPI/schemas và SQL thiết kế trong thư mục này; clone mới cần bổ sung gói docs trước khi chạy đầy đủ các bước kiểm tra. Lệnh đối chiếu core với CSV/expected đã commit không cần docs hoặc raw XLSX:

```sh
npm run verify:core -- --manifest data/manifests/uci-v1.json --prepared data/prepared/uci-v1 --expected data/expected/uci-v1
```

- [Phạm vi](docs/scope.md), [dữ liệu](docs/data.md), [hợp đồng API](docs/api-contract.md) và [OpenAPI](docs/openapi.yaml).
- [Thiết kế hệ thống](docs/system-design.md) và [SQL thiết kế](docs/design/schema.sql).
- [Preflight hiện tại](docs/preflight.md).

`npm run preflight` chỉ đọc trạng thái Cloudflare, ghi evidence M4 riêng và giữ các xác minh thủ công còn mới/cùng account; không ghi đè tài liệu preflight. Exit 2 khi cloud gate chưa đủ; không tạo resource hoặc kích hoạt billing. Lệnh deploy mặc định bị chặn; staging yêu cầu hai config thật, account/bindings nhất quán, preflight PASS còn mới và source đã commit. Xem [runbook triển khai](docs/m4-deployment-runbook.md), [kết quả M4 local](docs/M4-summary.md).

## Kiểm chứng M5 local

Áp migration mới bằng npm run db:migrate:local, mở npm run dev:stack, rồi chạy npm run test:m5:http ở terminal khác. Runner kiểm tra revision, generation cũ, quyền admin, reconcile tối đa10 candidates và báo cáo chính xác; Postman CLI chạy collection local rồi xóa credentials tạm. npm run test:m4:http tiếp tục kiểm tra hợp đồng M4 trên health M5.

npm test còn kiểm tra retry tới DLQ thật trong Miniflare, audit/replay, lease hết hạn, lỗi trước/sau commit và 50 UCI snapshot khớp oracle. App local không bật fault endpoint; tests mô phỏng staging bằng bindings local. Cron không tự tick trong Wrangler dev; scheduled handler được test local riêng. Chưa có bằng chứng Cron cloud.

Replay: POST /api/jobs/{id}/replay (admin, DEAD_LETTER đã audit). Revision: POST /api/jobs/{id}/revision (admin, REJECTED/UPLOAD_FAILED; body filename/size_bytes/sha256). Cả hai yêu cầu X-Job-Generation; đọc lại job trước khi thử lại request có kết quả mơ hồ. POST /api/admin/reconcile dùng admin trên local/staging. Recovery lease tối đa2 lần/generation; auto publish tối đa3 lần/epoch, delay5 phút. Exhaustion giữ job/outbox để operator xử lý, không giả DLQ/SENT.
