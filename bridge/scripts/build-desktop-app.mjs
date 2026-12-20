// Flutter builds for the host. Windows ARM64 releases use the x64 Windows
// client under emulation; the bridge and tray stay native.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import spawn from "cross-spawn";

const root = fileURLToPath(new URL("../", import.meta.url));
const app = path.resolve(root, "../app");
const { values } = parseArgs({ options: {
  "out-dir": { type: "string", default: "dist/bin" },
  "skip-build": { type: "boolean", default: false },
} });
const platform = { win32: "windows", linux: "linux", darwin: "macos" }[process.platform];
if (!platform) throw new Error("Unsupported Flutter desktop platform.");
const arch = process.arch;
const target = path.resolve(root, values["out-dir"], "client");
if (!values["skip-build"]) {
  const args = ["build", platform, "--release"];
  if (process.env.CODEAW_BUILD_VERSION) args.push(`--build-name=${process.env.CODEAW_BUILD_VERSION}`);
  if (process.env.APP_BUILD_NUMBER) args.push(`--build-number=${process.env.APP_BUILD_NUMBER}`);
  if (process.env.UPDATE_CHANNEL) args.push(`--dart-define=CODEAW_UPDATE_CHANNEL=${process.env.UPDATE_CHANNEL}`);
  if (process.env.GITHUB_REPOSITORY) args.push(`--dart-define=CODEAW_UPDATE_REPOSITORY=${process.env.GITHUB_REPOSITORY}`);
  const result = spawn.sync("flutter", args, { cwd: app, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Flutter ${platform} build failed.`);
}
if (platform !== "windows") {
  const mac = platform === "macos";
  const bundle = mac ? path.join(app, "build/macos/Build/Products/Release/codeaw.app")
    : path.join(app, `build/linux/${arch}/release/bundle`);
  const destination = mac ? path.join(target, "codeaw.app") : target;
  const executable = mac ? "Contents/MacOS/codeaw" : "codeaw";
  fs.accessSync(path.join(bundle, executable), fs.constants.X_OK);
  // Frameworks in a macOS bundle have relative symlinks covered by its signature.
  fs.cpSync(bundle, destination, { recursive: true, verbatimSymlinks: true });
  fs.accessSync(path.join(destination, executable), fs.constants.X_OK);
  console.log(`Flutter ${platform} client (${arch}): ${destination}`);
  process.exit(0);
}
const source = path.join(app, "build/windows", arch, "runner/Release");
const vswhere = path.join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)", "Microsoft Visual Studio/Installer/vswhere.exe");
const lookup = spawn.sync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
  "-property", "installationPath", "-utf8"], { encoding: "utf8", windowsHide: true });
if (!lookup.stdout?.trim()) throw new Error("Cannot find Visual Studio for the app-local VC++ runtime.");
const redist = path.join(lookup.stdout.trim(), "VC/Redist/MSVC");
const crt = fs.readdirSync(redist).filter(v => /^\d+\.\d+\.\d+$/.test(v))
  .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
  .flatMap(v => {
    const dir = path.join(redist, v, arch);
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^Microsoft\.VC\d+\.CRT$/.test(name))
      .map(name => path.join(dir, name)) : [];
  })
  .find(dir => fs.existsSync(path.join(dir, "msvcp140.dll")));
if (!crt) throw new Error(`VC++ redistributable missing for ${arch}`);
for (const file of ["codeaw.exe", "flutter_windows.dll", "flutter_local_notifications_windows.dll", "data/app.so"]) {
  if (!fs.existsSync(path.join(source, file))) throw new Error(`Incomplete Windows client: missing ${file}`);
}
fs.mkdirSync(target, { recursive: true });
for (const file of fs.readdirSync(source)) {
  if (/\.dll$/i.test(file) || ["codeaw.exe", "data", "native_assets.json"].includes(file)) {
    fs.cpSync(path.join(source, file), path.join(target, file), { recursive: true });
  }
}
for (const file of fs.readdirSync(crt).filter(name => name.endsWith(".dll"))) {
  fs.copyFileSync(path.join(crt, file), path.join(target, file));
}
console.log(`Windows Flutter client (${arch}): ${target}`);
