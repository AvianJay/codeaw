import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function protect(value: string, decrypt: boolean): string {
  if (process.platform !== "win32") return value;
  // DPAPI, CurrentUser only. Never pass either credential or code on argv.
  const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$v=[Console]::In.ReadToEnd(); $e=[Text.Encoding]::UTF8; $s=[Security.Cryptography.DataProtectionScope]::CurrentUser; " +
    (decrypt
      ? "[Console]::Write($e.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v),$null,$s)))"
      : "[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($e.GetBytes($v),$null,$s)))");
  try {
    return execFileSync(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", input: value, timeout: 5_000, windowsHide: true, stdio: "pipe" });
  } catch { throw new Error("Cannot access the current user's Windows DPAPI store"); }
}

export function checkPrivate(file: string, directory: boolean, name: string) {
  const stat = fs.lstatSync(file);
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > 32768) ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) {
    throw new Error(`${name} storage is not private; check ownership and permissions.`);
  }
}
