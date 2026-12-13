import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { requestControl } from "../desktop/control.js";
import { ConnectionStore, denServer } from "./connection.js";
import { claim, revoke, withdraw } from "./publisher.js";

export const usage = "codeaw-bridge den pair [https://den.example] | runs | share <run-id> | unshare <run-id> | status | doctor | disconnect";
const print = (value: string) => process.stdout.write(value + "\n");

async function readPair(server?: string) {
  // One-time code only, never a bearer or account password on the command line.
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  try {
    process.stderr.write(server ? "Codeaw pairing code from Tako: " : "Den HTTPS address: ");
    for await (const line of input) {
      if (server) return { server, code: line.trim() };
      server = denServer(line.trim());
      process.stderr.write("Codeaw pairing code from Tako: ");
    }
    throw new Error("A pairing code is required");
  } finally { input.close(); }
}

export async function denCommand(file: string, home: string, args: string[]) {
  const [action = "status", value] = args;
  const store = new ConnectionStore(home);
  const refresh = async () => {
    try { return await requestControl<{ result: string }>(file, { command: "denRefresh" }); }
    catch { return { result: "pending (start the bridge to publish)" }; }
  };
  if (args.length > 2 || (value !== undefined && !["pair", "share", "unshare"].includes(action))) throw new Error(usage);

  if (action === "status" || action === "doctor") {
    const c = store.read();
    if (!c) { print("Not paired. Den is disabled."); return; }
    print(JSON.stringify({
      device: c.deviceId, expiresAt: new Date(c.expiresAt).toISOString(), scopes: c.scopes,
      disconnecting: c.disconnecting, selection: c.selection,
      shares: c.shares.map(({ runId, alias }) => ({ runId, link: "tako://codeaw/" + c.deviceId + "/runs/" + alias })),
      transport: action === "doctor" ? await requestControl(file, { command: "denStatus" }).catch(() => "bridge offline") : undefined,
    }, null, 2));
    return;
  }
  if (action === "runs") {
    print(JSON.stringify(await requestControl(file, { command: "denRuns" }), null, 2));
    return;
  }
  if (action === "pair") {
    if (store.read()) throw new Error("Disconnect the existing Den grant first");
    const { server, code } = await readPair(value ? denServer(value) : undefined);
    await store.edit(async (existing, save) => {
      if (existing) throw new Error("Disconnect the existing Den grant first");
      const c = await claim(server, code);
      try { save(c); }
      catch {
        await revoke(c).catch(() => {});
        throw new Error("Could not store pairing. Check your Tako device list before retrying.");
      }
      print("Paired. Only agent availability is shared; no runs selected.");
    });
  } else if (action === "share" || action === "unshare") {
    if (!z.uuidv4().safeParse(value).success || !value) throw new Error(usage);
    await store.edit(async (c, save) => {
      if (!c || c.disconnecting || c.scopes.length !== 2 || c.expiresAt <= Date.now()) {
        throw new Error("Pair with permission to publish selected runs first");
      }
      const selected = c.shares.some(s => s.runId === value);
      if (action === "share") {
        if (selected) return;
        if (c.shares.length >= 32) throw new Error("Unshare a run before selecting more");
        const exists = await requestControl(file, { command: "denRuns", runId: value });
        if (exists?.runId !== value) throw new Error("Unknown local run");
        c.shares.push({ runId: value, alias: randomUUID() });
        ++c.selection;
        save(c);
        print("Selected only this run's lifecycle metadata, not its transcript, tool output or files.");
      } else {
        if (!selected) throw new Error("Run not selected");
        c.shares = c.shares.filter(s => s.runId !== value);
        ++c.selection;
        save(c);
        try { await withdraw(c); }
        catch {
          throw new Error("Removed locally. Den withdrawal not confirmed; start or reconnect the bridge, or revoke in Tako.");
        }
        print("Withdrawn from Den.");
      }
    });
  } else if (action === "disconnect") {
    await store.edit(async (c, save) => {
      if (!c) return;
      c.disconnecting = true;
      c.shares = [];
      ++c.selection;
      save(c); // stop publishing even if Den is unreachable
      try { await revoke(c); }
      catch {
        throw new Error("Stopped locally. Remote removal not confirmed. Retry den disconnect or revoke in Tako.");
      }
      save();
    });
    print("Disconnected.");
  } else throw new Error(usage);
  print("Transport: " + (await refresh()).result);
}
