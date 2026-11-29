import { spawnSync } from "node:child_process";

export function findPython() {
  const candidates = process.env.PYTHON
    ? [[process.env.PYTHON, []]]
    : process.platform === "win32"
      ? [["python", []], ["py", ["-3"]], ["python3", []]]
      : [["python3", []], ["python", []]];
  for (const [command, args] of candidates) {
    const result = spawnSync(command, [...args, "-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"], {
      encoding: "utf8", windowsHide: true, timeout: 10_000,
    });
    const version = result.stdout?.trim();
    if (result.status === 0 && /^3\.(\d+)\.\d+$/.test(version) && Number(version.split(".")[1]) >= 10) {
      return { command, args, version };
    }
  }
  throw new Error("Python 3.10+ is required for M1 checks. Install Python or set PYTHON to its executable path.");
}
