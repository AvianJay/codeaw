import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ssh2 from "ssh2";
import nacl from "tweetnacl";
import { expect, test } from "vitest";
import { runSsh } from "../src/subbridge/ssh.js";
import { startTestBridge } from "./helpers.js";
import { api, credentials } from "./subbridge-fixture.js";
import { enroll } from "../src/subbridge/identity.js";

// Real SSH transport on loopback. No access to ssh-agent, ssh config, known
// hosts, or any credentials on the test runner.
async function fixture(exec: (cmd: string, stdin: string) => { status: number; stdout: string }) {
  const host = ssh2.utils.generateKeyPairSync("ed25519");
  const user = ssh2.utils.generateKeyPairSync("ed25519");
  const key = ssh2.utils.parseKey(user.public);
  if (key instanceof Error) throw key;
  const password = randomBytes(16).toString("hex");
  const auth: string[] = [];
  const server = new ssh2.Server({ hostKeys: [host.private] }, (connection) => {
    connection.on("error", () => { /* host key scans purposely abort */ });
    connection.on("authentication", (ctx) => {
      auth.push(ctx.method);
      if (ctx.method === "password" && ctx.password === password) return ctx.accept();
      if (ctx.method === "publickey" && ctx.key.data.equals(key.getPublicSSH()) &&
          (!ctx.signature || key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo))) return ctx.accept();
      ctx.reject();
    });
    connection.on("session", accept => accept().on("exec", (open, _reject, info) => {
      const stream = open();
      let stdin = "";
      stream.on("data", (b: Buffer) => { stdin += b; });
      stream.on("end", () => {
        const { status, stdout } = exec(info.command, stdin);
        stream.write(stdout);
        stream.exit(status);
        stream.end();
      });
    }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unable to bind SSH fixture");
  const target = { host: "127.0.0.1", username: "fixture", port: address.port };
  const fingerprint = "SHA256:" + createHash("sha256")
    .update(Buffer.from(host.public.split(" ")[1], "base64")).digest("base64").replace(/=$/, "");
  return { server, target, auth, password, privateKey: user.private, fingerprint };
}

test("pin before auth; one-shot passwords and keys, fixed commands, sanitized failures", async () => {
  const requests: string[] = [];
  const f = await fixture((cmd) => {
    requests.push(cmd);
    return cmd.endsWith(" probe no") ? { status: 0, stdout: "Linux x64" } :
      cmd.endsWith(" logs no") ? { status: 0, stdout: `service ready\n${f.password}\nsecret=fixture` } :
      { status: 1, stdout: f.password };
  });
  const { target, password, fingerprint, privateKey } = f;
  try {
    const scanned = await runSsh({ ...target, action: "fingerprint", password });
    expect(scanned.fingerprint).toEqual(fingerprint);
    await expect(runSsh({ ...target, action: "probe", password })).rejects.toThrow("pin");
    await expect(runSsh({ ...target, action: "probe", password, fingerprint: "SHA256:" + "A".repeat(43) }))
      .rejects.toThrow("mismatch");
    expect(f.auth).toEqual([]);
    for (const credentials of [{ password }, { privateKey }]) {
      const r = await runSsh({ ...target, ...credentials, action: "probe", fingerprint });
      expect(r.output).toEqual("Linux x64");
    }
    expect(f.auth).toContain("password");
    expect(f.auth).toContain("publickey");
    expect(requests.length).toBe(2);
    expect(requests[0] === requests[1] && !requests[0].includes(password)).toBe(true);
    const logs = await runSsh({ ...target, action: "logs", password, fingerprint });
    expect(logs.output === "service ready\n[redacted]\n[redacted]").toBe(true);
    await expect(runSsh({ ...target, action: "start", password, fingerprint })).rejects.toThrow(/^Remote command failed or was interrupted\.$/);
    await expect(runSsh({ ...target, action: "remove", password, fingerprint })).rejects.toThrow("Bridge ID");
  } finally { f.server.close(); }
});

test("authenticates app provisioning over SSH and uses direct peer RPC after SSH is gone", async () => {
  const main = await startTestBridge(), worker = await startTestBridge();
  main.loaded.config.subbridgeUrl = main.url;
  const token = main.tokenFor("provisioner");
  const peer = worker.bridge.subbridges;
  const f = await fixture((cmd, input) => {
    if (!cmd.endsWith(" install yes")) return { status: 1, stdout: "" };
    const linked = enroll(peer, "enroll", JSON.parse(input), worker.bridge.port(), worker.url);
    return { status: 0, stdout: `Started\nENROLLED:${JSON.stringify(linked)}\n` };
  });
  try {
    const options = { ...f.target, action: "install", fingerprint: f.fingerprint,
      password: f.password, bridgeUrl: worker.url, scopes: ["devices"] };
    for (let i = 0; i < 2; i++) {
      const response = await api(main, token, "/ssh", options);
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ bridgeId: peer.bridgeId, reachable: true });
      expect(JSON.stringify(result).includes(f.password)).toBe(false);
    }
    expect(main.bridge.subbridges.links()).toHaveLength(1);
    expect(peer.links()).toHaveLength(1);
    expect((await api(main, token, "/ssh", { ...options, bridgeId: peer.bridgeId, username: "different" })).status).toBe(409);
    expect((await api(main, token, "/ssh", { ...options, fingerprint: "SHA256:" + "A".repeat(43) })).status).toBe(409);
    // A successful SSH command is not an authenticated readiness probe.
    const unreachable = await api(main, token, "/ssh", { ...options, bridgeUrl: "ws://127.0.0.1:1/acp" });
    expect(await unreachable.json()).toMatchObject({ reachable: false, output: expect.stringContaining("health check failed") });
    expect(await (await api(main, token, "/ssh", options)).json()).toMatchObject({ reachable: true });
    await new Promise<void>(resolve => f.server.close(() => resolve()));
    const { scoped, body } = credentials(token, peer.bridgeId);
    expect((await api(main, token, "/grant", body)).status).toBe(200);
    expect((await api(worker, scoped)).status).toBe(200);
  } finally {
    if (f.server.address()) f.server.close();
    await main.stop();
    await worker.stop();
  }
}, 40_000);

// Linux CI (or opt in on Windows with CODEAW_TEST_WSL=1). Use a private HOME,
// a local release tarball and a fake systemd manager, never the host service.
const wsl = process.platform === "win32" && process.env.CODEAW_TEST_WSL === "1";
test.runIf(wsl || process.platform === "linux")("repeated provisioning, upgrade, recovery, removal over SSH", async () => {
  function shell(script: string, input = "") {
    const r = spawnSync(wsl ? "wsl.exe" : "sh", [...(wsl ? ["--exec", "sh"] : []), "-c", script], {
      input, encoding: "utf8", timeout: 20_000, windowsHide: true,
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? "" };
  }
  const home = shell("mktemp -d /tmp/codeaw-ssh.XXXXXXXX").stdout.trim();
  if (!/^\/tmp\/codeaw-ssh\.[a-zA-Z0-9]{8}$/.test(home)) throw new Error("Could not isolate SSH test");
  // Optionally test the real compiled CLI and service unit (still no running
  // system service): build-binaries.mjs --target bun-linux-x64 --out-dir dist/subbridge-test
  const real = process.env.CODEAW_TEST_SSH_CLI === "1";
  const prefix = `set -eu; ${real ? 'candidate="$PWD/dist/subbridge-test/codeaw-bridge";' : "candidate=;"}` +
    ` cd ${home}; export HOME=$PWD CODEAW_HOME=$PWD/.codeaw XDG_DATA_HOME=$PWD/.local/share PATH=$PWD/bin:/usr/bin:/bin\n`;
  const f = await fixture((cmd, stdin) => shell(prefix + cmd, stdin));
  const call = (action: string, enrollment?: unknown) =>
    runSsh({ ...f.target, action, fingerprint: f.fingerprint, password: f.password }, enrollment);
  try {
    const setup = readFileSync(new URL("fixtures/subbridge-ssh.sh", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    expect(shell(prefix + setup).status).toBe(0);
    expect((await call("probe")).output).toContain("absent");
    const request = {
      peer: { bridgeId: "b_" + randomBytes(16).toString("hex"), name: "Fixture",
        publicKey: Buffer.from(nacl.box.keyPair().publicKey).toString("hex"), urls: ["ws://127.0.0.1:7859/acp"] },
      url: "ws://127.0.0.1:7860/acp", scopes: ["devices"],
    };
    const enrolled = (await call("install", request)).enrollment as { bridgeId: string };
    expect(enrolled.bridgeId).toMatch(/^b_[a-f0-9]{32}$/);
    const pinned = { ...request, expected: enrolled.bridgeId };
    const unit = ".config/systemd/user/codeaw-bridge-*.service";
    if (real) {
      expect(shell(prefix + `set -- ${unit}; test -f "$1"; cp "$1" original; echo 'ExecStart=/different' >> "$1"`).status).toBe(0);
      await expect(call("install", pinned)).rejects.toThrow("Service command failed");
      expect(shell(prefix + `set -- ${unit}; cp original "$1"; echo '# hardening' >> "$1"`).status).toBe(0);
    }
    expect((await call("install", pinned)).enrollment).toEqual(enrolled);
    if (real) expect(shell(prefix + `grep -q '^# hardening' ${unit}`).status).toBe(0);
    expect((await call("probe")).output).toContain("managed");
    expect(shell(prefix + "wc -l < downloads").stdout.trim()).toBe("2");
    for (const action of ["stop", "start", "restart"]) expect((await call(action)).output).toContain("succeeded");
    shell(prefix + "touch fail-download");
    await expect(call("upgrade", pinned)).rejects.toThrow("Installer failed");
    expect((await call("start")).output).toContain("succeeded");
    shell(prefix + "rm fail-download");
    expect((await call("upgrade", pinned)).enrollment).toEqual(enrolled);
    await expect(call("remove", { ...request, expected: request.peer.bridgeId })).rejects.toThrow("identity");
    expect((await call("remove", pinned)).output).toContain("retained");
    expect((await call("remove", pinned)).output).toContain("Already removed");
    expect(shell(prefix + 'test -f "$CODEAW_HOME/config.yaml"; mkdir -p .local/share/codeaw-bridge').status).toBe(0);
    await expect(call("remove", pinned)).rejects.toThrow("unmanaged");
  } finally {
    f.server.close();
    shell(`rm -rf -- ${home}`);
  }
}, 60_000);

// Explicit opt-in only: exercise a *real* user manager and packaged Bridge.
// The fixture redirects service start to a random, short-lived transient unit;
// no existing service, user configuration, sshd or PAM session is modified.
test.runIf((wsl || process.platform === "linux") && process.env.CODEAW_TEST_SSH_SYSTEMD === "1")(
  "keeps an isolated systemd user Bridge healthy after its SSH transport closes", async () => {
    function shell(script: string) {
      const r = spawnSync(wsl ? "wsl.exe" : "sh", [...(wsl ? ["--exec", "sh"] : []), "-c", script], {
        encoding: "utf8", timeout: 30_000, windowsHide: true,
      });
      return { status: r.status ?? -1, stdout: r.stdout ?? "" };
    }
    const home = shell("mktemp -d /tmp/codeaw-systemd.XXXXXXXX").stdout.trim();
    if (!/^\/tmp\/codeaw-systemd\.[a-zA-Z0-9]{8}$/.test(home)) throw new Error("Could not isolate service test");
    const unit = `codeaw-test-${randomBytes(16).toString("hex")}.service`;
    const prefix = `set -eu
      candidate=$PWD/dist/subbridge-test/codeaw-bridge
      cd ${home}
      export HOME=$PWD CODEAW_HOME=$PWD/.codeaw XDG_DATA_HOME=$PWD/.local/share
      export PATH=$PWD/bin:/usr/bin:/bin TEST_UNIT=${unit}
      app=$XDG_DATA_HOME/codeaw-bridge
    `;
    const f = await fixture(cmd => shell(prefix + cmd));
    try {
      const setup = readFileSync(new URL("fixtures/subbridge-systemd.sh", import.meta.url), "utf8").replaceAll("\r\n", "\n");
      expect(shell(prefix + setup).status).toBe(0);
      const result = await runSsh({ ...f.target, action: "start", password: f.password, fingerprint: f.fingerprint });
      expect(result.output).toContain("succeeded");
      await new Promise<void>(resolve => f.server.close(() => resolve()));
      // No SSH connection remains. The PID and random loopback port come from
      // the isolated Bridge's control socket and must match systemd's MainPID.
      expect(shell(prefix + `
        sleep 2
        for attempt in 1 2; do
          /usr/bin/systemctl --user is-active --quiet "$TEST_UNIT" || exit 40
          pid=$(/usr/bin/systemctl --user show --property=MainPID --value "$TEST_UNIT")
          [ "$pid" = "$(cat original-pid)" ] && [ "$pid" -gt 0 ] || exit 41
          status=$("$app/codeaw-bridge" status)
          case "$status" in *"PID $pid "*) ;; *) exit 42 ;; esac
          port=$(printf '%s\\n' "$status" | sed -n 's/^127[.]0[.]0[.]1:\\([0-9][0-9]*\\)$/\\1/p')
          [ "$port" -gt 0 ] || exit 43
          curl -q -fsS --max-time 4 --noproxy '*' "http://127.0.0.1:$port/api/health" |
            grep -q '"name":"codeaw-bridge"' || exit 44
          sleep 1
        done
      `).status).toBe(0);
    } finally {
      if (f.server.address()) f.server.close();
      expect(shell(prefix + `
        if [ -f original-pid ] && /usr/bin/systemctl --user is-active --quiet "$TEST_UNIT"; then
          /usr/bin/systemctl --user stop "$TEST_UNIT"
        fi
        if /usr/bin/systemctl --user is-active --quiet "$TEST_UNIT"; then exit 45; fi
        cd /tmp
        rm -rf -- ${home}
      `).status).toBe(0);
    }
  }, 90_000);
