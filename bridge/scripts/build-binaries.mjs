import fs from "node:fs";
import path from "node:path";
import spawn from "cross-spawn";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const bridgeDir = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({
  options: {
    target: {
      type: "string",
      default: `bun-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`,
    },
    "out-dir": { type: "string", default: "dist/bin" },
    "desktop-app": { type: "boolean", default: false },
  },
});
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const bins = typeof pkg.bin === "string" ? { [pkg.name.replace(/^@[^/]+\//, "")]: pkg.bin } : pkg.bin;
if (!bins || Object.keys(bins).length === 0) throw new Error("No package.json bin entries to build.");

const outputDir = path.resolve(bridgeDir, values["out-dir"]);
const windows = values.target.includes("windows");
const macos = values.target.includes("darwin");
if (windows && process.platform !== "win32") {
  throw new Error("Build Windows executables on Windows so Bun can embed the app icon.");
}
fs.mkdirSync(outputDir, { recursive: true });
if (values.target.includes("linux")) {
  fs.copyFileSync(path.join(bridgeDir, "src/assets/codeaw-menu.py"), path.join(outputDir, "codeaw-menu.py"));
}
if (windows || values["desktop-app"]) {
  if (!windows && values.target !== `bun-${process.platform}-${process.arch}`) {
    throw new Error("Build the desktop client on the target OS and architecture.");
  }
  const client = spawn.sync(process.execPath, [path.join(bridgeDir, "scripts/build-desktop-app.mjs"), "--out-dir", outputDir],
    { cwd: bridgeDir, stdio: "inherit", windowsHide: true });
  if (client.error) throw client.error;
  if (client.status !== 0) process.exit(client.status ?? 1);
}
if (windows) {
  const helper = spawn.sync(process.execPath, [path.join(bridgeDir, "scripts/build-desktop.mjs"), "--out-dir", outputDir,
    "--arch", values.target.endsWith("arm64") ? "arm64" : "x64"], { cwd: bridgeDir, stdio: "inherit", windowsHide: true });
  if (helper.error) throw helper.error;
  if (helper.status !== 0) process.exit(helper.status ?? 1);
  const gateway = spawn.sync("bun", ["build", path.join(bridgeDir, "dist/remote-desktop/gateway-main.js"), "--compile", "--minify",
    "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", `--target=${values.target}`,
    "--outfile", path.join(outputDir, "codeaw-desktop-gateway.exe")], { cwd: bridgeDir, stdio: "inherit", windowsHide: true });
  if (gateway.error) throw gateway.error;
  if (gateway.status !== 0) process.exit(gateway.status ?? 1);
}
if (macos) {
  if (process.platform !== "darwin") throw new Error("Build macOS releases on macOS so the native menu bar can be included.");
  const helper = spawn.sync(process.execPath, [path.join(bridgeDir, "scripts/build-macos.mjs"), "--out-dir", outputDir,
    "--arch", values.target.endsWith("arm64") ? "arm64" : "x64"], { cwd: bridgeDir, stdio: "inherit" });
  if (helper.error) throw helper.error;
  if (helper.status !== 0) process.exit(helper.status ?? 1);
}
// Keep the browser client with portable releases and installers.
const webDir = path.join(bridgeDir, "dist/web");
if (fs.existsSync(path.join(webDir, "index.html")) && path.resolve(outputDir, "web") !== webDir) {
  fs.cpSync(webDir, path.join(outputDir, "web"), { recursive: true });
}
for (const [name, entry] of Object.entries(bins)) {
  const suffix = windows ? ".exe" : "";
  const result = spawn.sync("bun", [
    "build", path.resolve(bridgeDir, entry), "--compile", "--minify", "--sourcemap",
    "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    "--external", "@lydell/node-pty",
    // ssh2 has portable JS fallbacks. Never bundle optional native accelerators
    // built for the build machine into a cross-compiled release.
    "--external", "cpu-features", "--external", "*/sshcrypto.node",
    ...(windows ? ["--windows-icon", path.join(bridgeDir, "src/assets/codeaw.ico")] : []),
    `--target=${values.target}`, "--outfile", path.join(outputDir, name + suffix),
  ], { cwd: bridgeDir, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
