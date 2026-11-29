// Local CLI compatibility only: do not modify the Worker or bypass bind permissions.
const os = require("node:os");
const { syncBuiltinESMExports } = require("node:module");
const original = os.networkInterfaces.bind(os);
os.networkInterfaces = function () {
  try { return original(); }
  catch (error) {
    if (error.syscall !== "uv_interface_addresses") throw error;
    return { lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }] };
  }
};
syncBuiltinESMExports();
