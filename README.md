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

Project hiện có core xử lý CSV offline: parse, validate, tổng hợp an toàn và oracle Python độc lập. Cohort UCI đã chuẩn bị 50 snapshot với manifest/expected. Health/auth/router đã hoạt động; API nghiệp vụ vẫn trả `501 NOT_IMPLEMENTED`. Phần lưu trữ, xử lý Queue và triển khai cloud đang được phát triển.

## Chạy local

Cần Node.js 24, npm 11 và Python 3.10+. Script tự tìm `python`, `python3` hoặc `py -3` theo hệ điều hành; có thể đặt biến `PYTHON` thành đường dẫn executable. Phụ thuộc dữ liệu được pin trong `requirements-data.lock`; xem cách cài venv trong [data/README.md](data/README.md).

Chạy trong thư mục gốc `SalesFlow`:

```sh
npm ci
npm run setup:local
npm run check
npm run build:check
npm run dev
```

Mở http://127.0.0.1:8787; health tại `/api/health` trả `pipeline_ready=false`. `npm run dev:stack` chạy đồng thời hai Worker.

`setup:local` tạo token riêng trong `apps/api/.dev.vars`, không in giá trị hoặc ghi đè file đã có. Secret và dữ liệu runtime local đã được loại khỏi Git.

## Tài liệu

`docs/` hiện chỉ lưu local theo `.gitignore`. `npm run check` cần OpenAPI/schemas và SQL thiết kế trong thư mục này; clone mới cần bổ sung gói docs trước khi chạy đầy đủ các bước kiểm tra. Lệnh đối chiếu core với CSV/expected đã commit không cần docs hoặc raw XLSX:

```sh
npm run verify:core -- --manifest data/manifests/uci-v1.json --prepared data/prepared/uci-v1 --expected data/expected/uci-v1
```

- [Phạm vi](docs/scope.md), [dữ liệu](docs/data.md), [hợp đồng API](docs/api-contract.md) và [OpenAPI](docs/openapi.yaml).
- [Thiết kế hệ thống](docs/system-design.md) và [SQL thiết kế](docs/design/schema.sql).
- [Preflight hiện tại](docs/preflight.md).

`npm run preflight` kiểm tra đăng nhập Cloudflare và cập nhật hồ sơ môi trường, không lưu thông tin tài khoản/credential. Quyền dịch vụ, R2 subscription và quota phải được xác minh trước khi triển khai cloud. Cấu hình hiện tại dùng local; lệnh deploy đang được chặn trong scaffold.
