import { spawnSync } from "node:child_process";
import { writeFile, access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { findPython } from "./python.mjs";
const root = new URL("../", import.meta.url);
const run = (args, timeout = 20_000) => spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], { cwd: root, encoding: "utf8", timeout, windowsHide: true, env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" } });
const installed = await access(new URL("../package-lock.json", import.meta.url), constants.R_OK).then(() => true, () => false);
const result = run(["whoami", "--json"]);
let session;
try { session = JSON.parse(result.stdout); } catch { /* Keep errors and account details out of evidence. */ }
let authentication = "UNVERIFIED";
let reason = "whoami did not produce a recognized result.";
if (result.status === 0 && session?.loggedIn === false) { authentication = "BLOCKED"; reason = "Wrangler reports no authenticated Cloudflare session in this execution environment."; }
else if (result.status === 0 && session?.loggedIn === true) { authentication = "PASS"; reason = "Wrangler returned an authenticated session; account details are not recorded in this report."; }
else if (result.error) { reason = `Cloud authentication check could not finish: ${result.error.code ?? "ERROR"}.`; }
else { reason = `Cloud authentication check exited ${result.status}; inspect Wrangler on your own machine. No credentials are recorded.`; }
const report = {
  checked_at: new Date().toISOString(), milestone: "M1", local: {
    node: process.version, platform: process.platform, package_lock_exists: installed,
    npm: process.env.npm_config_user_agent?.match(/npm\/(\S+)/)?.[1] ?? null,
    python: findPython().version,
    wrangler: JSON.parse(await readFile(new URL("../node_modules/wrangler/package.json", import.meta.url), "utf8")).version,
  },
  cloud: {
    authentication: { status: authentication, reason },
    workers_plan: { status: "UNVERIFIED", reason: "Requires the target account's plan and usage dashboard." },
    d1_permissions: { status: "UNVERIFIED", reason: "Service permissions for the target staging account have not been checked; authentication alone does not prove D1 access." },
    queues_permissions: { status: "UNVERIFIED", reason: "Service permissions for the target staging account have not been checked; authentication alone does not prove Queues access." },
    r2_subscription: { status: "UNVERIFIED", reason: "Subscription/checkout status has not been confirmed in the target account." },
    remaining_quotas: { status: "UNVERIFIED", reason: "Actual account usage was not supplied or verified." },
  },
  cloud_resources_created: false, billing_activated: false, cloud_deployment_performed: false,
};
await writeFile(new URL("../docs/evidence/preflight.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
const labels = { authentication: "Đăng nhập Cloudflare", workers_plan: "Gói Workers", d1_permissions: "Quyền D1", queues_permissions: "Quyền Queues", r2_subscription: "R2 subscription", remaining_quotas: "Quota còn lại" };
await writeFile(new URL("../docs/preflight.md", import.meta.url), `# Preflight M1

Thời điểm: ${report.checked_at}. Môi trường hiện tại: ${report.local.platform}.

## Local

| Thành phần | Phiên bản / trạng thái |
|---|---|
| Node.js | ${report.local.node} |
| npm | ${report.local.npm ?? "Chạy qua npm run preflight để ghi phiên bản"} |
| Python | ${report.local.python} |
| Wrangler | ${report.local.wrangler} |
| package-lock.json | ${installed ? "Có" : "Thiếu"} |

Kết quả typecheck, OpenAPI, SQL, build và HTTP local nằm trong [verification-summary.json](evidence/verification-summary.json). Có lockfile không đồng nghĩa các kiểm tra đã qua.

## Cloud

| Hạng mục | Trạng thái | Bằng chứng / giới hạn |
|---|---|---|
${Object.entries(report.cloud).map(([key, item]) => `| ${labels[key]} | ${item.status} | ${item.reason} |`).join("\n")}

Trạng thái đăng nhập được kiểm tra bằng Wrangler whoami --json; không lưu email, account ID hoặc credential. Đăng nhập thành công chưa xác nhận tài khoản staging, plan, quyền dịch vụ, subscription hoặc quota. Gate cloud chưa đạt cho tới khi các mục này được xác minh trước M4.

## Trước M4

1. Xác nhận đúng tài khoản staging qua Wrangler/Dashboard; chỉ đăng nhập lại nếu authentication chưa PASS.
2. Kiểm tra Workers plan, quyền D1/Queues, usage và quota còn lại trong tài khoản đích; ghi giá trị và thời điểm thực tế.
3. Xác nhận R2 subscription/checkout trong Dashboard; không tự kích hoạt billing hoặc nâng gói.
4. Chuẩn bị resource thật và bản sao cấu hình staging; không deploy với placeholder local. Nhập secret qua Wrangler, không đưa vào Git.
5. Giới hạn thiết kế: tối đa 100 job/buổi, 500 job/ngày; điều chỉnh theo quota còn lại và overhead retry. Chưa có số đo chi phí cloud.

Preflight này chỉ đọc trạng thái đăng nhập; không tạo resource, kích hoạt billing hoặc deploy. Cloud gate chưa đạt không chặn M2 và local M3.

Bằng chứng lần tạo gói trên Linux được giữ riêng tại [evidence/imported-linux/](evidence/imported-linux/); không dùng thay cho môi trường hiện tại.

Nguồn: [Wrangler whoami](https://developers.cloudflare.com/workers/wrangler/commands/general/#whoami), [R2](https://developers.cloudflare.com/r2/get-started/).
`);
console.log(JSON.stringify(report, null, 2));
