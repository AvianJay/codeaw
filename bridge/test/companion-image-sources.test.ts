import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanionSchema, type LoadedConfig } from "../src/config.js";
import { validateReference } from "../src/companion/image-source-format.js";
import { referenceLimit } from "../src/companion/image-source-web.js";
import {
  checkReferenceGrants, handleImageSourcesCommand, isExternalReference, resolveExternalReference,
} from "../src/companion/image-sources.js";
import { portraitPng } from "../src/companion/portraits.js";
import type { CompanionService } from "../src/companion/service.js";
import { companionPaths } from "../src/companion/tools.js";

const png = portraitPng({ width: 1, height: 1, rgba: "AAD//w==" });
const jpg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==", "base64");
const webp = Buffer.from("UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoBAAEAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA==", "base64");
const url = "https://images.example.org/a%20b.png";
const ref = "workspace:art/圖.png";
const roots: string[] = [];

function setup() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-img-")));
  roots.push(root);
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "bridge");
  fs.mkdirSync(path.join(cwd, "art"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "art", "圖.png"), png);
  fs.writeFileSync(path.join(cwd, "another.png"), png);
  const loaded = { home, dataDir: path.join(home, "data"), config: { workspaces: [root] } } as LoadedConfig;
  const config = CompanionSchema.parse({ apiKey: "mock-credential", mode: "full" });
  const canUseImages = vi.fn(() => true);
  const filePaths = vi.fn((dir: string) => companionPaths(loaded, dir));
  const service = { config, root: path.join(loaded.dataDir, "companion"), enabled: true, manager: { canUseImages }, filePaths } as unknown as CompanionService;
  const cancel = new AbortController();
  const ctx = { service, sessionId: "chat", runId: "turn", cwd, signal: cancel.signal };
  const command = (op = "") => handleImageSourcesCommand(("/image-sources " + op).trim(), ctx);
  return { ctx, command, cancel, filePaths, canUseImages, config };
}

function network(addresses = ["93.184.216.34"], headers = {} as Record<string, string>, statusCode = 200, bytes = png) {
  const lookup = vi.spyOn(dns, "lookup").mockImplementation((async () =>
    addresses.map(address => ({ address, family: address.includes(":") ? 6 : 4 }))) as unknown as typeof dns.lookup);
  const get = vi.spyOn(https, "get").mockImplementation(((_options: unknown, callback: (res: IncomingMessage) => void) => {
    const stream = Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]);
    callback(Object.assign(stream, { headers: { "content-type": "image/png", ...headers }, statusCode, complete: true }) as unknown as IncomingMessage);
    return new EventEmitter();
  }) as unknown as typeof https.get);
  return { get, lookup };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("image reference syntax and media", () => {
  it("allows only unambiguous relative images or public HTTPS names", () => {
    for (const input of [ref, "workspace:cat photo.JPEG", "workspace:cat.webp", url, "https://images.example.org/photo"]) {
      expect(isExternalReference(input), input).toBe(true);
    }
    for (const input of [
      "file:///file.png", "/file.png", "workspace:/file.png", "workspace:../file.png", "workspace:a/../file.png",
      "workspace:a/.ssh/a.png", "workspace:secret/a.png", "workspace:private-key.png", "workspace:credentials/secret.jpg",
      "workspace:con.png", "workspace:D:/a.png", "workspace:a.txt:stream.png", "workspace:a\\x.png", "workspace:a.svg",
      "workspace:a%2fb.png", "workspace:a\n.png", "workspace:a\u202e.png", "workspace:.env.png", "workspace:a.png ",
      "data:image/png;base64,AAA", "https://host/image", "http://images.example.org/x.png", url + "?a=b", url + "#hash",
      "https://user:pwd@images.example.org/photo", "https://images.example.org:8443/photo", "https://foo.local/x",
      "https://[::1]/photo", "https://127.0.0.1/photo", "https://2130706433/photo", "https://0x7f.1/photo",
      "https://images.example.org/%2e%2e/photo", "https://images.example.org/%2fphoto", "https://images.example.org/%0a",
      "https://images.example.org//image", "https://images.example.org/%3fsigned", "https://images.example.org/token/path",
    ]) expect(isExternalReference(input), input).toBe(false);
  });

  it("checks actual formats, sizes, animations and canvas bounds", () => {
    validateReference(png, "image/png");
    validateReference(jpg, "image/jpeg");
    validateReference(webp, "image/webp");
    const huge = Buffer.from(png);
    huge.writeUInt32BE(9999, 16);
    const animated = Buffer.from(png);
    animated.write("acTL", 37);
    const moving = Buffer.from(webp);
    moving.write("ANMF", 12);
    for (const bytes of [jpg, webp, huge, animated, Buffer.concat([png, png]), png.subarray(0, -1), Buffer.from("not an image")]) {
      expect(() => validateReference(bytes, "image/png")).toThrow();
    }
    expect(() => validateReference(moving, "image/webp")).toThrow();
    expect(() => validateReference(jpg.subarray(0, -2), "image/jpeg")).toThrow();
    expect(() => validateReference(Buffer.concat([jpg, jpg]), "image/jpeg")).toThrow();
    const broken = Buffer.from(png);
    broken[45] ^= 1;
    expect(() => validateReference(broken, "image/png")).toThrow();
  });
});

describe("paired image-source grants", () => {
  it("distinguishes exact files, directories and full workspace from general Full", async () => {
    const { ctx, command, filePaths } = setup();
    expect(handleImageSourcesCommand("text /image-sources allow workspace:.", ctx)).toBeUndefined();
    expect(() => checkReferenceGrants([ref], ctx)).toThrow();
    expect(filePaths).not.toHaveBeenCalled();
    expect(command("allow " + ref)).toContain("30 分鐘");
    expect(command("list")).toContain(ref);
    expect(command()).not.toContain(ctx.cwd);
    filePaths.mockClear();
    checkReferenceGrants([ref], ctx);
    expect(filePaths).not.toHaveBeenCalled();
    expect(() => checkReferenceGrants(["workspace:art/cat.png"], ctx)).toThrow();
    expect(() => checkReferenceGrants([ref], { ...ctx, sessionId: "elsewhere" })).toThrow();
    await expect(resolveExternalReference(ref, { ...ctx, runId: "turn2" })).resolves.toEqual({ bytes: png, mimeType: "image/png" });
    command("remove " + ref);
    await expect(resolveExternalReference(ref, ctx)).rejects.toThrow();
    command("allow workspace:art");
    checkReferenceGrants([ref], ctx);
    expect(() => checkReferenceGrants(["workspace:art2/圖.png"], ctx)).toThrow();
    expect(() => checkReferenceGrants(["workspace:another.png"], ctx)).toThrow();
    command("allow workspace:.");
    await expect(resolveExternalReference("workspace:another.png", ctx)).resolves.toMatchObject({ bytes: png });
    command("clear");
    expect(() => checkReferenceGrants([ref], ctx)).toThrow();
  });

  it("only accepts commands from the live paired turn and invalidates on expiry/config changes", () => {
    vi.useFakeTimers();
    const { ctx, command, cancel, filePaths, canUseImages, config } = setup();
    canUseImages.mockReturnValue(false);
    expect(command("allow workspace:.")).toContain("無法");
    expect(filePaths).not.toHaveBeenCalled();
    expect(() => checkReferenceGrants([url], ctx)).toThrow();
    canUseImages.mockReturnValue(true);
    expect(() => checkReferenceGrants([ref], ctx)).toThrow();
    command("allow workspace:.");
    vi.advanceTimersByTime(30 * 60_000);
    expect(() => checkReferenceGrants([ref], ctx)).toThrow();
    command("allow workspace:.");
    config.apiKey = "rotated";
    expect(() => checkReferenceGrants([ref], ctx)).toThrow();
    command("allow workspace:.");
    config.baseUrl = "https://other.example.org/";
    expect(() => checkReferenceGrants([ref], ctx)).toThrow();
    command("allow workspace:.");
    expect(() => checkReferenceGrants([ref], { ...ctx, cwd: path.dirname(ctx.cwd) })).toThrow();
    config.paused = true;
    expect(() => checkReferenceGrants([url], ctx)).toThrow();
    config.paused = false;
    cancel.abort();
    expect(() => checkReferenceGrants([url], ctx)).toThrow();
  });

  it("denies changed file identities and parent links, hard links, oversized files and mislabeled contents", async () => {
    const { ctx, command } = setup();
    const { cwd } = ctx;
    const art = path.join(cwd, "art");
    const old = path.join(cwd, "old");
    command("allow workspace:art");
    fs.renameSync(art, old);
    fs.mkdirSync(art);
    fs.writeFileSync(path.join(art, "圖.png"), png);
    await expect(resolveExternalReference(ref, ctx)).rejects.toThrow();
    command("clear");
    command("allow workspace:.");
    fs.symlinkSync(old, path.join(cwd, "alias"), "junction");
    fs.linkSync(path.join(cwd, "another.png"), path.join(art, "hard.png"));
    fs.writeFileSync(path.join(art, "bad.png"), "secret material");
    fs.writeFileSync(path.join(art, "large.png"), png);
    fs.truncateSync(path.join(art, "large.png"), referenceLimit + 1);
    for (const name of ["alias/圖.png", "art/hard.png", "art/bad.png", "art/large.png", "../outside.png", "other.png"]) {
      await expect(resolveExternalReference("workspace:" + name, ctx)).rejects.toThrow();
    }
    expect(command("allow workspace:alias")).toContain("無法");
    expect(command("allow workspace:../")).not.toContain("已授權");
  });

  it("does not turn a sensitive directory or the bridge's own data into a full workspace", () => {
    const { ctx, command } = setup();
    const dir = ctx.cwd;
    for (const cwd of [path.join(dir, ".vault"), path.join(dir, "credentials", "pictures"),
      ctx.service.root, path.join(ctx.service.root, "..", "uploads")]) {
      fs.mkdirSync(cwd, { recursive: true });
      ctx.cwd = cwd;
      expect(command("allow workspace:.")).toContain("無法");
    }
    ctx.cwd = path.join(ctx.service.root, "..", "chats", "00000000-0000-4000-b000-000000000000");
    fs.mkdirSync(ctx.cwd, { recursive: true });
    expect(command("allow workspace:.")).toContain("已授權");
    expect(command()).toContain("無專案");
  });
});

describe("direct, credential-free, single-request public images", () => {
  it("preflights without network then pins one DNS answer with original Host and TLS identity", async () => {
    const { ctx, command } = setup();
    const { lookup, get } = network(["2606:4700:4700::1111", "93.184.216.34"]);
    command("remove web");
    expect(() => checkReferenceGrants([url], ctx)).toThrow();
    command("allow web");
    checkReferenceGrants([url], ctx);
    expect(lookup).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    await expect(resolveExternalReference(url, ctx)).resolves.toEqual({ bytes: png, mimeType: "image/png" });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("images.example.org", { all: true, verbatim: true });
    expect(get).toHaveBeenCalledTimes(1);
    const options = get.mock.calls[0][0] as https.RequestOptions;
    expect(options).toMatchObject({
      hostname: "93.184.216.34", port: 443, path: "/a%20b.png", servername: "images.example.org",
      rejectUnauthorized: true, agent: false, checkServerIdentity: expect.any(Function),
    });
    expect(options.headers).toEqual({ Host: "images.example.org", Accept: "image/png,image/jpeg,image/webp", "Accept-Encoding": "identity" });
    expect(options.auth).toBeUndefined();
  });

  it("refuses empty, non-public and mixed DNS results before opening any socket", async () => {
    const { ctx } = setup();
    const addresses: string[] = [];
    const { get } = network(addresses);
    await expect(resolveExternalReference(url, ctx)).rejects.toThrow();
    for (const address of ["127.0.0.1", "0.0.0.0", "10.1.2.3", "100.64.0.1", "172.31.1.1", "192.168.0.1",
      "169.254.169.254", "198.18.1.5", "224.0.1.1", "255.255.255.255", "::1", "::ffff:127.0.0.1",
      "::ffff:7f00:1", "fe80::123", "fc00::1", "2001:db8::1", "2002:7f00:1::1", "64:ff9b::a00:1", "ff02::1"]) {
      addresses[0] = address;
      await expect(resolveExternalReference(url, ctx), address).rejects.toThrow();
    }
    addresses.push("93.184.216.34");
    await expect(resolveExternalReference(url, ctx)).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("fails closed on revocation, cancellation or credential changes during DNS", async () => {
    const { ctx, command, config, cancel } = setup();
    const { get } = network();
    const a = resolveExternalReference(url, ctx);
    command("remove web");
    await expect(a).rejects.toThrow();
    command("allow web");
    const b = resolveExternalReference(url, ctx);
    config.apiKey = "changed";
    await expect(b).rejects.toThrow();
    const c = resolveExternalReference(url, ctx);
    cancel.abort();
    await expect(c).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("applies the total request deadline during DNS without connecting late", async () => {
    const { ctx } = setup();
    const { get, lookup } = network();
    lookup.mockImplementationOnce(() => new Promise(() => {}));
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const pending = resolveExternalReference(url, ctx);
    expect(timeout).toHaveBeenCalledWith(15_000);
    deadline.abort();
    await expect(pending).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("rejects redirects, wrong media types, compressed payloads and size violations without retrying", async () => {
    const { ctx } = setup();
    for (const [status, headers, payload] of [
      [302, { location: "https://redirect.example.org/" }, png], [404, {}, png],
      [200, { "content-type": "text/html" }, png], [200, { "content-type": "image/webp" }, png],
      [200, { "content-encoding": "gzip" }, png], [200, { "content-length": "111" }, png],
      [200, { "content-length": "8388609" }, png], [200, {}, Buffer.alloc(referenceLimit + 1)],
    ] as const) {
      const { get } = network(undefined, headers, status, payload);
      await expect(resolveExternalReference(url, ctx)).rejects.toThrow();
      expect(get).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();
    }
  });
});
