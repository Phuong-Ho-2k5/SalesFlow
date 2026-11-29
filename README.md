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

Dữ liệu thực nghiệm dự kiến sử dụng bộ **UCI Online Retail**, được chuyển đổi sang CSV và phân nhóm theo quốc gia khách hàng, ngày giao dịch. Doanh thu được tính bằng pence, với đơn vị tiền tệ GBP.

## Trạng thái

Project có bộ khung M1: thiết kế, hợp đồng API, cấu hình và kiểm tra local. Health/auth/router đã hoạt động; API nghiệp vụ trả `501 NOT_IMPLEMENTED`, chưa có xử lý CSV hoặc deployment cloud.

## Chạy local

Cần Node.js 24, npm 11 và Python 3.10+ cho kiểm tra M1. Script tự tìm `python`, `python3` hoặc `py -3` theo hệ điều hành; có thể đặt biến `PYTHON` thành đường dẫn executable. Phụ thuộc xử lý dữ liệu Python sẽ được chốt ở M2.

Chạy trong thư mục gốc `SalesFlow`:

```sh
npm ci
npm run setup:local
npm run check
npm run build:check
npm run smoke:local
npm run smoke:stack
npm run dev
```

Mở http://127.0.0.1:8787; health tại `/api/health` trả `pipeline_ready=false`. Port 8787 phải trống khi chạy smoke test. `npm run dev:stack` chạy đồng thời hai Worker.

`npm run test:smoke-interrupt` kiểm tra dọn tiến trình khi ngắt smoke; lệnh này ghi bằng chứng chạy bị ngắt. Chạy lại `smoke:local` và `smoke:stack` sau đó để lưu kết quả đầy đủ.

`setup:local` tạo token riêng trong `apps/api/.dev.vars`, không in giá trị hoặc ghi đè file đã có. Secret và dữ liệu runtime local đã được loại khỏi Git.

## Tài liệu

- [Phạm vi](docs/scope.md), [dữ liệu](docs/data.md), [hợp đồng API](docs/api-contract.md) và [OpenAPI](docs/openapi.yaml).
- [Thiết kế hệ thống](docs/system-design.md), [SQL thiết kế](docs/design/schema.sql) và [tiến độ](docs/milestones.md).
- [Preflight hiện tại](docs/preflight.md) và [kết quả kiểm tra M1](docs/M1-summary.md).

`npm run preflight` kiểm tra đăng nhập Cloudflare và cập nhật hồ sơ môi trường, không lưu thông tin tài khoản/credential. Quyền dịch vụ, R2 subscription và quota phải được xác minh trước M4. Cấu hình hiện tại dùng local; lệnh deploy đang bị chặn ở M1.
