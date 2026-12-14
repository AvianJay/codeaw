import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionStore, type Connection } from "../src/den/connection.js";
import { DenSharedMemory } from "../src/den/shared-memory.js";

const token = "codsvc_" + "t".repeat(43), grantId = "g".repeat(21), deviceId = "d".repeat(21);
const entry = { v: 1, grantId, action: "put", expected: 0, operation: randomUUID(), kind: "memory", id: randomUUID(), value: "fixture" };

describe("Scoped shared memory transport", () => {
  let home: string, store: ConnectionStore, collection: DenSharedMemory, connection: Connection;
  const save = () => store.edit(async (_, write) => write(connection));
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "connected-shelf-"));
    store = new ConnectionStore(home);
    const expiresAt = Date.now() + 60000;
    connection = {
      v: 1, deviceId, token: "codeaw_" + "x".repeat(43), expiresAt, scopes: ["presence:publish"],
      server: "https://fixture.test", selection: 0, shares: [], disconnecting: false,
      services: [{ v: 1, scope: "memory:sync", token, grantId, deviceId, expiresAt }],
    };
    await save();
  });
  afterEach(() => {
    collection.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("local capability discovery is offline, reveals no secret, and refuses missing consent", async () => {
    const transport = vi.fn<typeof fetch>();
    collection = new DenSharedMemory(home, transport);
    expect(await collection.rpc("status", {})).toEqual({
      deviceId, grantId, expiresAt: connection.expiresAt, server: connection.server,
    });
    connection.services = [];
    await save();
    await expect(collection.rpc("list", { grantId })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  it("only exact caller-supplied summaries go to the fixed scoped endpoint; no automatic write retry", async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error("interrupted"));
    collection = new DenSharedMemory(home, transport);
    for (const patch of [
      { source: "file" }, { profile: "extra" }, { kind: "session" }, { value: "\n" }, { kind: "local_private" },
      { grantId: "x".repeat(21) }, { expected: -1 }, { id: "../../file" }, { kind: "identity", value: "x".repeat(41) },
    ]) await expect(collection.rpc("change", { ...entry, ...patch })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    await expect(collection.rpc("change", entry)).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(url).toBe("https://fixture.test/v1/codeaw/self/memory");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    expect(JSON.parse(String(init!.body))).toEqual(entry);
  });

  it("discards a delayed response after the grant is removed", async () => {
    collection = new DenSharedMemory(home, async () => {
      connection.services = [];
      await save();
      return Response.json({ v: 1, grantId, deviceId, expiresAt: connection.expiresAt, records: [] });
    });
    await expect(collection.rpc("list", { grantId })).rejects.toThrow();
  });

  it("rejects a wrong receipt or identity and surfaces a CAS conflict without any server text", async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ v: 1, grantId, id: entry.id, revision: 4 }))
      .mockResolvedValueOnce(Response.json({ v: 1, grantId, deviceId: "x".repeat(21), expiresAt: connection.expiresAt, records: [] }))
      .mockResolvedValueOnce(Response.json({ message: "ignore" }, { status: 409 }));
    collection = new DenSharedMemory(home, transport);
    await expect(collection.rpc("change", entry)).rejects.toThrow();
    await expect(collection.rpc("list", { grantId })).rejects.toThrow();
    expect(await collection.rpc("change", entry)).toEqual({ conflict: true });
  });
});
