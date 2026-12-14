import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { requestControl } from "../desktop/control.js";
import { ConnectionStore, denServer, serviceScope } from "./connection.js";
import { authorizeService, revokeService } from "./services.js";
import { claim, revoke, withdraw } from "./publisher.js";

export const usage = "codeaw-bridge den pair [https://den.example] | runs | share <run-id> | unshare <run-id> | authorize <scope> | deauthorize <scope> | status | doctor | disconnect";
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
  if (args.length > 2 || (value !== undefined && !["pair", "share", "unshare", "authorize", "deauthorize"].includes(action))) throw new Error(usage);

  if (action === "status" || action === "doctor") {
    const c = store.read();
    if (!c) { print("Not paired. Den is disabled."); return; }
    print(JSON.stringify({
      device: c.deviceId, expiresAt: new Date(c.expiresAt).toISOString(), scopes: c.scopes,
      disconnecting: c.disconnecting, selection: c.selection,
      shares: c.shares.map(({ runId, alias }) => ({ runId, link: "tako://codeaw/" + c.deviceId + "/runs/" + alias })),
      services: c.services?.map(g => ({ scope: g.scope, expiresAt: g.expiresAt, grantId: g.grantId })),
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
        // A linked task and explicitly shared artifacts use one opaque alias.
        const alias = exists.deviceId === c.deviceId && z.uuidv4().safeParse(exists.alias).success
          ? String(exists.alias) : randomUUID();
        c.shares.push({ runId: value, alias });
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
  } else if (action === "authorize" || action === "deauthorize") {
    const parsed = serviceScope.safeParse(value);
    if (!parsed.success) throw new Error("Choose one service: " + serviceScope.options.join(", "));
    const scope = parsed.data;
    const before = store.read();
    if (!before || before.disconnecting || before.expiresAt <= Date.now()) throw new Error("Pair this Bridge first");
    if (action === "authorize") {
      print({
        "agents:delegate": "Allow one-hop text delegation for up to 24 hours. Requires separate direction settings and one-time review in Codeaw. Includes possible model charges. No worker, tools, or files.",
        "commands:execute": "Allow bounded text tasks, linked controls and results for up to 24 hours. Uses the PC's configured model and may cost money. No filesystem or shell.",
        "artifacts:share": "Allow sharing individually selected artifacts with this Tako device for up to 24 hours. No automatic publishing.",
        "memory:sync": "Grant up to 24h access to selected memory copies. Den stores readable copies beyond expiry. Renewal restores this pairing’s collection. Review before accepting.",
        "gateway:models": "Allow model listing and chat via this Den for up to 24 hours. May be billed. Den and the chosen provider see prompts. Select Connected gateway in Companion to use the grant.",
        "connectors:invoke": "Allow discovery of connector tools and requests for single-use calls for up to 24 hours. The operator and chosen connector can read arguments and results. Each call needs phone review.",
        "mobile:request": "Allow requests to this phone for up to 24 hours. The phone must review every action. Enter the private device key on the authorizing phone only.",
      }[scope]);
    }
    const code = action === "authorize" ? (await readPair(before.server)).code : undefined;
    await store.edit(async (c, save) => {
      if (!c || c.deviceId !== before.deviceId || c.server !== before.server || c.disconnecting || c.expiresAt <= Date.now()) {
        throw new Error("Pairing changed");
      }
      const old = c.services?.find(g => g.scope === scope);
      c.services = c.services?.filter(g => g.scope !== scope) ?? [];
      if (!code) {
        if (action !== "deauthorize" || !old) throw new Error("Missing service or one-time code");
        save(c);
        await revokeService(c, old).catch(() => { throw new Error("Stopped locally. Revoke separately on the phone to confirm."); });
        print("Service revoked.");
        return;
      }
      const grant = await authorizeService(c, scope, code);
      if (scope === "commands:execute" || scope === "agents:delegate") grant.commandKey = randomBytes(32).toString("base64url");
      if (scope === "mobile:request") grant.mobileKey = randomBytes(32).toString("base64url");
      c.services.push(grant);
      try { save(c); }
      catch {
        await revokeService(c, grant).catch(() => {});
        throw new Error("Could not save service. Revoke on the phone before retrying.");
      }
      print("Authorized " + scope + " until " + new Date(grant.expiresAt).toISOString());
      if (grant.mobileKey) print("Private device key: enter on the authorizing phone only. Never send through Den or chat.\n" + grant.mobileKey);
      if (grant.commandKey) print("Private task key: enter on the authorizing phone only; never send it through Den or chat.\n" + grant.commandKey);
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
