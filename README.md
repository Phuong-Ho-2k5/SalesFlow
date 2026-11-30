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

Project có core xử lý CSV offline và oracle Python độc lập, cùng cohort UCI gồm 50 snapshot. API đã hỗ trợ tạo job chống trùng, liệt kê/đọc job, nhận CSV vào R2, ghi job/outbox trong D1 transaction và publish vào Queue. Upload kiểm tra giới hạn 64 KiB, size/SHA-256 và generation; source đã lưu không bị ghi đè. Consumer xử lý CSV, báo cáo, recovery và triển khai cloud đang được phát triển; các API tương ứng vẫn trả `501 NOT_IMPLEMENTED`.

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
npm run dev
```

Mở http://127.0.0.1:8787; health tại `/api/health` trả `milestone=M3`, `pipeline_ready=false`. Job đã nhận dừng ở `QUEUED` vì Consumer chưa triển khai. `npm run dev:stack` chạy đồng thời hai Worker; Consumer hiện chỉ là stub retry.

`setup:local` tạo token riêng trong `apps/api/.dev.vars`, không in giá trị hoặc ghi đè file đã có. Secret và dữ liệu runtime local đã được loại khỏi Git.

## Kiểm tra API tiếp nhận

`npm test` chạy integration trên workerd/Miniflare với D1, R2 và Queue local tách biệt, không cần raw XLSX hay docs. Các ca kiểm tra gồm upload đồng thời, rollback D1, lỗi R2/Queue và đọc lại đúng checksum cả 50 CSV UCI đã commit.

Khi `npm run dev` đang chạy, mở terminal khác để chạy smoke test HTTP bằng Postman CLI đã cài:

```sh
npm run test:api:http
```

Lệnh đọc API token local, chạy collection ở [tests/api/m3.postman_collection.json](tests/api/m3.postman_collection.json) rồi xóa file environment tạm. Mỗi lượt dùng namespace mới; job thử nghiệm được giữ trong D1 local. Lệnh này kiểm tra tiếp nhận, chưa kiểm tra xử lý nền hay tạo báo cáo.

API dùng `Authorization: Bearer <API_TOKEN>` hoặc admin token:

| Thao tác | API | Kết quả |
|---|---|---|
| Tạo snapshot | `POST /api/jobs` với JSON metadata | `201` mới, `200` trùng hoàn toàn, `409` metadata xung đột |
| Nhận file | `PUT /api/jobs/{id}/source`, `Content-Type: text/csv`, `X-Job-Generation: 0` | `202` source/outbox bền vững, `200` upload lại |
| Xem job | `GET /api/jobs/{id}` | Metadata, status, timestamps, attempts, `publish_pending` |
| Danh sách | `GET /api/jobs?dataset_namespace=demo&limit=25` | Lọc thêm `source_id`, `report_date`, `status`; phân trang bằng `next_cursor` |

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

`npm run preflight` kiểm tra đăng nhập Cloudflare và cập nhật hồ sơ môi trường, không lưu thông tin tài khoản/credential. Quyền dịch vụ, R2 subscription và quota phải được xác minh trước khi triển khai cloud. Cấu hình hiện tại dùng local; lệnh deploy đang được chặn trong scaffold.
