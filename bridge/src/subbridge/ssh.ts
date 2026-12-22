import { createHash } from "node:crypto";
import { z } from "zod";
import { sshScript } from "./ssh-assets.js";

const Request = z.object({
  action: z.enum(["fingerprint", "probe", "install", "upgrade", "start", "stop", "restart", "logs", "remove"]),
  host: z.string().min(1).max(253).regex(/^[a-zA-Z0-9.:_-]+$/),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().max(128).regex(/^[a-zA-Z0-9._@-]+$/),
  fingerprint: z.string().max(64).optional(),
  password: z.string().max(1024).optional(),
  privateKey: z.string().max(32768).optional(),
  passphrase: z.string().max(1024).optional(),
});

interface Result {
  output: string;
  fingerprint: string;
  enrollment?: unknown;
}

// Do not surface raw ssh2 errors, server banners, installer stderr, or CLI
// diagnostics to callers. Anything outside the protocol is untrusted.
const failures: Record<number, string> = {
  20: "Expected a Linux account with an absolute home directory.",
  21: "Only Linux x64 and ARM64 are supported.",
  22: "Install flock (util-linux) first.",
  23: "Another provisioning operation is in progress.",
  24: "Found an unmanaged installation. Only the standard Codeaw installer layout is supported.",
  25: "The systemd user manager is unavailable. Check the SSH login session and lingering.",
  26: "Service command failed. Check the existing unit's executable, Bridge version and systemd user logs.",
  27: "Installer failed. Check dependencies with Probe and verify access to GitHub Releases.",
  28: "Peer enrollment or identity check failed. Check the Bridge version and target ID.",
  29: "Could not read the service journal.",
  30: "No managed installation found.",
};

function safeOutput(text: string, req: z.infer<typeof Request>): string {
  // Keep diagnostic context, not multiline payloads or credentials.
  const secrets = [req.password, req.passphrase, ...(req.privateKey?.split(/\r?\n/) ?? [])];
  const lines = text.split(/\r?\n/).slice(-101);
  return lines.map((line) => {
    if (secrets.some((secret) => secret && line.includes(secret)) ||
        /password|passphrase|private[ _-]?key|bearer|token|secret|authorization|api[ _-]?key|pairing|cookie|[a-z0-9+/_=-]{40,}/i.test(line)) {
      return "[redacted]";
    }
    return line.slice(0, 512);
  }).join("\n").trim() || (req.action === "logs" ? "No recent service logs." : "");
}

/** One ephemeral SSH connection per operation. Neither credentials nor the
 * enrollment message are interpolated into commands or written to disk. */
export async function runSsh(input: unknown, enrollment?: unknown): Promise<Result> {
  const parsed = Request.safeParse(input);
  if (!parsed.success) throw new Error("Invalid SSH request.");
  const req = parsed.data;
  const scan = req.action === "fingerprint";
  if (!scan) {
    if (!/^SHA256:[a-zA-Z0-9+/]{43}$/.test(req.fingerprint ?? "")) throw new Error("Verify and pin the SSH host key first.");
    if (!!req.password === !!req.privateKey) throw new Error("Provide either a password or a private key.");
  }
  const enroll = enrollment != null && ["install", "upgrade", "remove"].includes(req.action);
  if (!enroll && req.action === "remove") throw new Error("A verified Bridge ID is required for removal.");
  const payload = enroll ? JSON.stringify(enrollment) + "\n" : "";
  const { Client } = await import("ssh2");
  return new Promise<Result>((resolve, reject) => {
    const client = new Client();
    const timeout = ["install", "upgrade"].includes(req.action) ? 720_000 : 60_000;
    const timer = setTimeout(() => fail("SSH operation timed out. Probe before retrying."), timeout);
    let fingerprint = "";
    let done = false;
    function finish(result: Result | Error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.destroy();
      if (result instanceof Error) reject(result); else resolve(result);
    }
    function fail(message: string) { finish(new Error(message)); }
    function disconnected() {
      if (scan && fingerprint) {
        finish({ fingerprint, output: "Verify this fingerprint independently before sending credentials." });
      } else if (fingerprint && fingerprint !== req.fingerprint) {
        fail("SSH host key mismatch. Verify the host key independently.");
      } else {
        fail("SSH connection or authentication failed.");
      }
    }
    client.on("error", disconnected).once("close", disconnected);
    client.once("ready", () => {
      if (scan || !fingerprint || fingerprint !== req.fingerprint) return disconnected();
      // Only enum values are interpolated. Use sh even when the login shell
      // is not POSIX sh. One channel holds the lock for the entire operation.
      const command = `sh -c '${sshScript.replaceAll("'", "'\\''")}' -- ${req.action} ${enroll ? "yes" : "no"}`;
      client.exec(command, (err, stream) => {
        if (err) return fail("Remote execution denied.");
        let stdout = "";
        stream.stderr.resume();
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.length > 128 * 1024) fail("Unexpectedly large SSH response.");
        });
        stream.on("error", () => fail("SSH channel interrupted."));
        stream.once("close", (code: number) => {
          if (code !== 0) return fail(failures[code] ?? "Remote command failed or was interrupted.");
          if (enroll && req.action !== "remove") {
            const [output, json] = stdout.split("\nENROLLED:");
            try { finish({ output: safeOutput(output, req), fingerprint, enrollment: JSON.parse(json) }); }
            catch { fail("Invalid enrollment response. Check the remote Bridge version."); }
          } else {
            finish({ output: safeOutput(stdout, req), fingerprint });
          }
        });
        stream.end(payload);
      });
    });
    try {
      client.connect({
        host: req.host, port: req.port, username: req.username,
        ...(scan ? {} : {
          password: req.password, privateKey: req.privateKey, passphrase: req.passphrase,
          authHandler: req.privateKey ? ["publickey"] : ["password"],
        }),
        readyTimeout: 15_000, keepaliveInterval: 10_000,
        hostVerifier: (key: Buffer) => {
          fingerprint = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
          // A scan intentionally fails key exchange *before* authentication.
          return !scan && fingerprint === req.fingerprint;
        },
      });
    } catch {
      fail("Invalid SSH credentials or client configuration.");
    }
  });
}
