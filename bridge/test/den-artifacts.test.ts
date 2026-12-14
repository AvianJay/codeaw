import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DenArtifacts } from "../src/den/artifacts.js";
import { ConnectionStore, pairingDirectory, type Connection } from "../src/den/connection.js";
import { PathGuard } from "../src/server/ext.js";
import type { SessionManager } from "../src/session/manager.js";

const runId = randomUUID();
const alias = randomUUID();
const deviceId = "d".repeat(21);
const grantId = "g".repeat(21);
const token = "codsvc_" + "z".repeat(43);
const client = "foreground";
const ref = { sessionId: "private-session", runId };
const args = { ...ref, index: 0 };
const content = Buffer.from("Selected version");
const digest = createHash("sha256").update(content).digest("hex");

describe("Codeaw-owned artifact consent", () => {
  let root: string, home: string, work: string, file: string, state: string;
  let connection: Connection;
  let transfer: DenArtifacts;
  let store: ConnectionStore;
  let calls: Array<{ url: string; options: RequestInit }>;
  let request: string | undefined;
  let offline: boolean;
  let restart: () => void;
  let metadataReply: (() => Promise<Response>) | undefined;
  const save = () => store.edit(async (_, write) => { write(connection); });
  const prepare = () => transfer.rpc("prepare", args, client) as Promise<{
    offerId: string; artifactId: string; runId: string; sha256: string;
  }>;
  const publish = (offerId: string, who = client) => transfer.rpc("publish", { offerId }, who);
  const revoke = (artifactId: string) => transfer.rpc("revoke", { artifactId }, client);
  const list = () => transfer.rpc("list", ref, client);

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-share-")));
    home = path.join(root, "home");
    work = path.join(root, "work");
    fs.mkdirSync(work);
    file = path.join(work, "report.md");
    fs.writeFileSync(file, content);
    state = "completed";
    const manager = {
      runDetails: () => ({
        run: { ...ref, state, promptId: "private-prompt" },
        artifacts: [{ path: file, name: path.basename(file), size: content.length }],
      }),
      uploadCwd: () => work,
    } as unknown as Pick<SessionManager, "runDetails" | "uploadCwd">;
    const expiresAt = Date.now() + 7200000;
    connection = {
      v: 1, deviceId, expiresAt, token: "codeaw_" + "x".repeat(43),
      scopes: ["presence:publish", "runs:publish"], server: "https://den.example",
      selection: 1, shares: [{ runId, alias }], disconnecting: false,
      services: [{ v: 1, scope: "artifacts:share", deviceId, grantId, token, expiresAt }],
    };
    store = new ConnectionStore(home);
    await save();
    calls = [];
    offline = false;
    request = undefined;
    metadataReply = undefined;
    const create = () => new DenArtifacts(home, path.join(home, "data"), manager,
      new PathGuard(() => [], () => [work], () => true), async (url, options) => {
        calls.push({ url: String(url), options: options! });
        if (offline) throw new Error("simulated interruption");
        if (options?.method === "GET") {
          return Response.json({ v: 1, requests: request ? [{ artifactId: request, requestId: "n".repeat(24) }] : [] });
        }
        if (metadataReply && options?.method === "PUT" && typeof options.body === "string") return metadataReply();
        return Response.json({ v: 1, ok: true });
      });
    transfer = create();
    restart = () => {
      transfer.stop();
      transfer = create();
      transfer.start();
    };
  });
  afterEach(() => {
    transfer.stop();
    fs.rmSync(root, { force: true, recursive: true });
  });

  it("requires distinct unexpired grant, current alias, session, completed Run and card index", async () => {
    const grants = connection.services!;
    connection.services = [];
    await save();
    await expect(prepare()).rejects.toThrow();
    connection.services = grants;
    connection.shares = [];
    await save();
    expect(await list()).toMatchObject({ selected: false });
    await expect(prepare()).rejects.toThrow();
    connection.shares = [{ runId, alias }];
    await save();
    state = "running";
    await expect(prepare()).rejects.toThrow();
    state = "completed";
    for (const patch of [{ path: file }, { index: -1 }, { index: 1 }, { sessionId: "wrong" }]) {
      await expect(transfer.rpc("prepare", { ...args, ...patch }, client)).rejects.toThrow();
    }
    const offer = await prepare();
    grants[0].expiresAt = Date.now() - 10;
    await save();
    await expect(publish(offer.offerId)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("a known card is not authority to read another workspace, hidden/private file, hardlink or symlink", async () => {
    const original = file;
    for (const target of [path.join(root, "another.md"), path.join(work, "credentials.txt"),
      path.join(work, ".private", "report.md"), path.join(work, "executable.exe")]) {
      file = target;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      await expect(prepare()).rejects.toThrow();
    }
    if (process.platform !== "win32") {
      file = path.join(work, "linked.md");
      fs.symlinkSync(original, file);
      await expect(prepare()).rejects.toThrow();
    }
    file = original;
    fs.linkSync(file, path.join(work, "copy.md"));
    await expect(prepare()).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("binds the one-shot offer to a foreground client and sends no bytes until requested", async () => {
    const offer = await prepare();
    expect(offer).toMatchObject({ runId: alias, sha256: digest });
    expect(calls).toHaveLength(0);
    await expect(publish(offer.offerId, "other")).rejects.toThrow();
    await publish(offer.offerId);
    await expect(publish(offer.offerId)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    const body = String(calls[0].options.body);
    for (const secret of [runId, root, ref.sessionId, content.toString(), token]) expect(body).not.toContain(secret);
    expect(JSON.parse(body)).toMatchObject({ v: 1, sha256: digest, runId: alias, name: "report.md" });
    await transfer.poll();
    expect(calls).toHaveLength(2);
    request = offer.artifactId;
    await transfer.poll();
    expect(calls).toHaveLength(4);
    expect(calls.at(-1)!.options.body).toEqual(content);
    for (const call of calls) {
      expect(call.url).toMatch(/^https:\/\/den.example\/v1\/codeaw\/self\/artifacts\//);
      expect(call.options.redirect).toBe("error");
      expect(new Headers(call.options.headers).get("authorization")).toBe("Bearer " + token);
    }
    const journal = fs.readFileSync(path.join(pairingDirectory(home), "artifacts"), "utf8");
    for (const secret of [root, content.toString(), token]) expect(journal).not.toContain(secret);
  });

  it("doesn't publish or serve an edited file; Run withdrawal stops polling", async () => {
    const before = await prepare();
    fs.writeFileSync(file, Buffer.alloc(content.length));
    await expect(publish(before.offerId)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    fs.writeFileSync(file, content);
    const offer = await prepare();
    await publish(offer.offerId);
    request = offer.artifactId;
    fs.writeFileSync(file, Buffer.alloc(content.length));
    await transfer.poll();
    expect(calls.map(c => c.options.method)).toEqual(["PUT", "GET"]);
    fs.writeFileSync(file, content);
    connection.shares = [];
    await save();
    await transfer.poll();
    expect(calls).toHaveLength(2);
  });

  it("recovers an interrupted publish on restart, replaying only the same metadata before any demand", async () => {
    const offer = await prepare();
    offline = true;
    await expect(publish(offer.offerId)).rejects.toThrow();
    restart();
    offline = false;
    expect(await list()).toMatchObject({ shares: [{ state: "pending" }] });
    request = offer.artifactId;
    await transfer.poll();
    expect(calls.map(c => c.options.method)).toEqual(["PUT", "PUT"]);
    expect(calls[1].url).toBe(calls[0].url);
    expect(calls[1].options.body).toBe(calls[0].options.body);
    expect(await list()).toMatchObject({ shares: [{ state: "shared", artifactId: offer.artifactId }] });
    await transfer.poll();
    expect(calls.at(-1)!.options.body).toEqual(content);
    await revoke(offer.artifactId);
    expect(await list()).toMatchObject({ shares: [] });
  });

  it.each(["bytes", "replacement", "run", "grant", "recipient", "expiry"])(
    "checks %s before retry and cannot reactivate an invalid pending share", async change => {
      const offer = await prepare();
      offline = true;
      await expect(publish(offer.offerId)).rejects.toThrow();
      restart();
      offline = false;
      if (change === "bytes") fs.writeFileSync(file, Buffer.alloc(content.length));
      if (change === "replacement") {
        fs.renameSync(file, file + ".old");
        fs.writeFileSync(file, content);
      }
      if (change === "run") connection.shares = [];
      if (change === "grant") connection.services![0].grantId = "a".repeat(21);
      if (change === "recipient") connection.server = "https://other.invalid";
      if (change === "expiry") connection.services![0].expiresAt = Date.now() - 10;
      await save();
      await transfer.poll();
      await transfer.poll();
      expect(calls.map(c => c.options.method)).toEqual(
        ["bytes", "replacement", "run"].includes(change) ? ["PUT", "DELETE"] : ["PUT"]);
    });

  it("a late PUT reply cannot undo local withdrawal", async () => {
    const offer = await prepare();
    let finish!: (r: Response) => void;
    metadataReply = () => new Promise(resolve => { finish = resolve; });
    const committing = publish(offer.offerId);
    await revoke(offer.artifactId);
    finish(Response.json({ v: 1, ok: true }));
    await expect(committing).rejects.toThrow();
    request = offer.artifactId;
    restart();
    await transfer.poll();
    expect(await list()).toMatchObject({ shares: [] });
    expect(calls.map(c => c.options.method)).toEqual(["PUT", "DELETE"]);
  });

  it("a Den tombstone never leads to another publish or content upload", async () => {
    const offer = await prepare();
    metadataReply = async () => new Response(null, { status: 409 });
    await expect(publish(offer.offerId)).rejects.toThrow();
    expect(await list()).toMatchObject({ shares: [{ state: "withdrawing" }] });
    restart();
    request = offer.artifactId;
    await transfer.poll();
    await transfer.poll();
    expect(calls.map(c => c.options.method)).toEqual(["PUT", "DELETE"]);
    expect(await list()).toMatchObject({ shares: [] });
  });

  it("stops local delivery before remote revocation confirmation and supports retry", async () => {
    const offer = await prepare();
    await publish(offer.offerId);
    offline = true;
    await expect(revoke(offer.artifactId)).rejects.toThrow();
    expect(await list()).toMatchObject({ shares: [{ state: "withdrawing" }] });
    restart();
    offline = false;
    request = offer.artifactId;
    await transfer.poll();
    await transfer.poll();
    expect(calls.map(c => c.options.method)).toEqual(["PUT", "DELETE", "DELETE"]);
    expect(await list()).toMatchObject({ shares: [] });
  });
});
