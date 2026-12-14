import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import type { PathGuard } from "../server/ext.js";
import { isInside, realPath, samePath } from "../util/paths.js";
import { checkPrivate, protect } from "../util/private-file.js";
import { ConnectionStore, denServer, pairingDirectory, serviceGrant } from "./connection.js";
import { DenError } from "./publisher.js";
import { serviceRequest } from "./services.js";

const limit = 8 * 1024 * 1024;
const fileName = z.string().min(1).max(128)
  .regex(/\.(txt|md|csv|pdf|png|jpg|jpeg|webp|docx|xlsx|pptx|zip)$/i)
  .refine(n => n === n.trim() && !/[/\\:*?"<>|\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|^\.|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i.test(n));
const metaSchema = z.strictObject({
  v: z.literal(1), artifactId: z.uuidv4(), runId: z.uuidv4(), name: fileName,
  size: z.int().min(1).max(limit), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.int().positive(),
});
const localRef = z.strictObject({ sessionId: z.string().min(1).max(256), runId: z.uuidv4() });
const cardRef = localRef.extend({ index: z.int().nonnegative() });
const localShare = cardRef.extend({
  grantId: z.string().regex(/^[a-z0-9]{21}$/), info: metaSchema,
  state: z.enum(["pending", "shared", "withdrawing"]),
  // Older consent records pin content by card, size and SHA-256 only.
  version: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  recipient: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
type Share = z.infer<typeof localShare>;
type Offer = { share: Share; client: string; until: number };
const pendingSchema = z.strictObject({
  v: z.literal(1), requests: z.array(z.strictObject({
    artifactId: z.uuidv4(), requestId: z.string().regex(/^[a-zA-Z0-9_-]{24}$/),
  })).max(1),
});
const ok = z.strictObject({ v: z.literal(1), ok: z.literal(true) });
function denied(): never { throw new Error("Artifact unavailable"); }
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** An authenticated local app can select a known card index, never a path.
 * Even a project with filesystem.allowAllPaths cannot grant cross-project
 * access to this transport. Only completed, explicitly projected Runs qualify. */
export class DenArtifacts {
  private readonly store: ConnectionStore;
  private readonly dir: string;
  private readonly file: string;
  private readonly offers = new Map<string, Offer>();
  private readonly stopSignal = new AbortController();
  private timer?: NodeJS.Timeout;
  private readonly sending = new Set<string>();
  private polling = false;
  private cache?: { encoded: string; data: Share[] };

  constructor(private readonly home: string, private readonly dataDir: string,
    private readonly manager: Pick<SessionManager, "runDetails" | "uploadCwd">,
    private readonly guard: Pick<PathGuard, "resolveReadable">,
    private readonly fetchImpl = fetch) {
    this.store = new ConnectionStore(home);
    this.dir = pairingDirectory(home);
    this.file = path.join(this.dir, "artifacts");
  }

  private active() {
    const c = this.store.read();
    const grant = serviceGrant(c, "artifacts:share");
    if (!c || !grant || this.stopSignal.signal.aborted) {
      this.pause();
      denied();
    }
    return { c, grant };
  }

  private recipient() {
    const { c, grant } = this.active();
    return hash(Buffer.from(JSON.stringify([c.server, c.deviceId, grant.grantId])));
  }

  private current(share: Share) {
    const { grant } = this.active();
    return share.grantId === grant.grantId && share.info.expiresAt <= grant.expiresAt &&
      share.info.expiresAt > Date.now() && (!share.recipient || share.recipient === this.recipient());
  }

  private read(): Share[] {
    if (!fs.existsSync(this.file)) { this.cache = undefined; return []; }
    checkPrivate(this.dir, true, "Den pairing");
    checkPrivate(this.file, false, "Den artifacts");
    const encoded = fs.readFileSync(this.file, "utf8");
    if (this.cache?.encoded !== encoded) {
      this.cache = { encoded, data: z.array(localShare).max(16).parse(JSON.parse(protect(encoded, true))) };
    }
    return structuredClone(this.cache.data);
  }

  private save(items: Share[]) {
    checkPrivate(this.dir, true, "Den pairing");
    const data = z.array(localShare).max(16).parse(items);
    const encoded = protect(JSON.stringify(data), false);
    if (Buffer.byteLength(encoded) > 32768) denied();
    const tmp = path.join(this.dir, randomUUID());
    try {
      fs.writeFileSync(tmp, encoded, { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(tmp, this.file);
      this.cache = { encoded, data };
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  private alias(id: string) {
    return this.active().c.shares.find(s => s.runId === id)?.alias ?? denied();
  }

  private fileCard(ref: z.infer<typeof cardRef>) {
    const { run, artifacts } = this.manager.runDetails({ sessionId: ref.sessionId, runId: ref.runId, artifacts: true });
    const card = artifacts?.[ref.index];
    if (!card || run.state !== "completed" || !run.promptId || run.runId !== ref.runId || run.sessionId !== ref.sessionId) denied();
    const name = fileName.parse(card.name);
    const file = this.guard.resolveReadable(card.path);
    const cwd = realPath(this.manager.uploadCwd(ref.sessionId));
    const data = realPath(this.dataDir);
    const inChat = isInside(path.join(data, "chats"), cwd) && isInside(cwd, file);
    const image = isInside(path.join(data, "uploads"), file) &&
      /^image-[a-zA-Z0-9]+\/image-[a-f0-9]{10}\.(png|jpeg|jpg|webp)$/i.test(
        path.relative(path.join(data, "uploads"), file).split(path.sep).join("/"));
    const workspace = isInside(cwd, file) && !isInside(realPath(this.home), file) && !isInside(data, file);
    if ((workspace && cwd.split(path.sep).some(part => part.startsWith("."))) ||
        !(workspace || inChat || image) || !samePath(file, card.path) || name !== path.basename(file) ||
        (!image && path.relative(cwd, file).split(path.sep).some(part => part.startsWith("."))) ||
        /(?:^|[._-])(?:credentials?|private[-_]?key|passwords?|secrets?|tokens?|id_rsa|id_ed25519)(?:[._-]|$)/i.test(name)) denied();
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1 || before.size !== card.size || before.size <= 0 || before.size > limit) denied();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
          stat.size !== before.size || !samePath(fs.realpathSync.native(file), file)) denied();
      const version = () => {
        const v = fs.fstatSync(fd, { bigint: true });
        return hash(Buffer.from(JSON.stringify([file, ...[v.dev, v.ino, v.birthtimeNs, v.ctimeNs,
          v.mtimeNs, v.size].map(String)])));
      };
      const initial = version();
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) denied();
        offset += count;
      }
      const after = fs.lstatSync(file);
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.nlink !== 1 || after.size !== stat.size ||
          initial !== version() || !samePath(fs.realpathSync.native(file), file)) denied();
      return { name, size: bytes.length, sha256: hash(bytes), bytes, version: initial };
    } finally { fs.closeSync(fd); }
  }

  private verified(share: Share) {
    if (!this.current(share) || this.alias(share.runId) !== share.info.runId) denied();
    const file = this.fileCard(share);
    if (file.sha256 !== share.info.sha256 || file.name !== share.info.name || file.size !== share.info.size ||
        (share.version && share.version !== file.version)) denied();
    return file.bytes;
  }

  /** This is bound only to the paired-app RPC surface, never an LLM tool. */
  async rpc(action: "prepare" | "publish" | "list" | "revoke", params: unknown, client: string) {
    const { c, grant } = this.active();
    const items = this.read().filter(s => this.current(s));
    if (action === "list") {
      const ref = localRef.parse(params);
      const selected = c.shares.some(s => s.runId === ref.runId);
      return { selected, shares: items.filter(s => s.runId === ref.runId && s.sessionId === ref.sessionId)
        .map(({ info, state }) => ({ ...info, state })) };
    }
    if (action === "prepare") {
      const ref = cardRef.parse(params);
      const alias = this.alias(ref.runId);
      const { name, size, sha256, version } = this.fileCard(ref);
      for (const [key, offer] of this.offers) if (offer.until <= Date.now()) this.offers.delete(key);
      if (this.offers.size >= 16 || items.length >= 16) denied();
      const info = metaSchema.parse({ v: 1, artifactId: randomUUID(), runId: alias, name, size, sha256,
        expiresAt: Math.min(grant.expiresAt, Date.now() + 3600000) });
      const offerId = randomUUID();
      this.offers.set(offerId, { client, share: { ...ref, grantId: grant.grantId, info,
        version, recipient: this.recipient(), state: "pending" }, until: Date.now() + 60000 });
      return { ...info, offerId, server: c.server, deviceId: c.deviceId, grantId: grant.grantId };
    }
    if (action === "publish") {
      const { offerId } = z.strictObject({ offerId: z.uuidv4() }).parse(params);
      const offer = this.offers.get(offerId);
      if (!offer || offer.client !== client || offer.until <= Date.now()) denied();
      this.offers.delete(offerId);
      const share = offer.share;
      this.verified(share);
      if (items.length >= 16 || items.some(s => s.runId === share.runId && s.index === share.index)) denied();
      this.save([...items, share]);
      this.start(); // Including when the first PUT fails or its ACK gets lost.
      await this.reconcile(share);
      return { ok: true, artifactId: share.info.artifactId };
    }
    if (action !== "revoke") denied();
    const { artifactId } = z.strictObject({ artifactId: z.uuidv4() }).parse(params);
    const share = items.find(s => s.info.artifactId === artifactId);
    if (!share) denied();
    // Persist the local stop even while a PUT or another operation is in flight.
    share.state = "withdrawing";
    this.save(items);
    this.start();
    await this.reconcile(share);
    return { ok: true };
  }

  /** Always compare against the latest durable intent. A delayed PUT cannot
   * complete after a concurrent DELETE, revert another entry, change the
   * destination or extend consent. Den permanently tombstones DELETEs. */
  private transition(share: Share, next: Share["state"] | "removed") {
    const items = this.read();
    const entry = items.find(s => s.info.artifactId === share.info.artifactId);
    if (!entry || entry.state !== share.state || entry.grantId !== share.grantId ||
        entry.recipient !== share.recipient || !this.current(entry)) denied();
    if (next === "removed") this.save(items.filter(s => s !== entry));
    else {
      entry.state = next;
      this.save(items);
    }
  }

  private async reconcile(share: Share) {
    if (share.state === "shared" || !this.current(share)) denied();
    const id = share.info.artifactId;
    const publish = share.state === "pending";
    const flight = share.state + ":" + id;
    if (this.sending.has(flight)) denied();
    this.sending.add(flight);
    try {
      const { c, grant } = this.active();
      if (publish) {
        try { this.verified(share); }
        catch {
          // Metadata may already exist on Den. Revoke; never replace the
          // approved bytes, allocate a new id or wait for a changed file to revert.
          this.transition(share, "withdrawing");
          await this.reconcile({ ...share, state: "withdrawing" });
          denied();
        }
      }
      try {
        ok.parse(await serviceRequest(c.server, "artifacts/" + id, grant.token, publish ? "PUT" : "DELETE",
          publish ? share.info : undefined, this.fetchImpl, this.stopSignal.signal));
      } catch (e) {
        // A tombstone or incompatible metadata must never be republished.
        if (e instanceof DenError && e.reason === "revoked") this.transition(share, "removed");
        if (publish && e instanceof DenError && e.reason === "conflict") this.transition(share, "withdrawing");
        throw e;
      }
      if (publish) {
        try { this.verified(share); }
        catch { this.transition(share, "withdrawing"); denied(); }
      }
      this.transition(share, publish ? "shared" : "removed");
    } finally { this.sending.delete(flight); }
  }

  start() {
    if (this.timer || this.stopSignal.signal.aborted || !fs.existsSync(this.file)) return;
    this.timer = setInterval(() => void this.poll(), 3500);
    this.timer.unref();
  }
  private pause() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  stop() {
    this.pause();
    this.stopSignal.abort();
    this.offers.clear();
  }

  async poll() {
    if (this.polling || this.stopSignal.signal.aborted) return;
    this.polling = true;
    try {
      const { c, grant } = this.active();
      const items = this.read().filter(s => this.current(s));
      const outstanding = items.filter(s => s.state !== "shared");
      // New demand is polled separately: retrying metadata never replays bytes.
      if (outstanding.length) {
        await Promise.allSettled(outstanding.map(s => this.reconcile(s)));
        if (this.stopSignal.signal.aborted || !this.current(outstanding[0])) return;
      }
      const eligible = (s: Share) => s.state === "shared" && this.current(s) &&
        c.shares.some(r => r.runId === s.runId && r.alias === s.info.runId);
      if (!items.some(eligible)) {
        if (outstanding.length) return;
        this.pause();
        return;
      }
      const response = pendingSchema.parse(await serviceRequest(c.server, "artifacts/pending", grant.token,
        "GET", undefined, this.fetchImpl, this.stopSignal.signal));
      for (const { artifactId, requestId } of response.requests) {
        const share = this.read().find(s => s.info.artifactId === artifactId && eligible(s));
        if (!share) continue;
        const bytes = this.verified(share);
        const res = await this.fetchImpl(denServer(c.server) + "/v1/codeaw/self/artifacts/" + artifactId + "/content/" + requestId, {
          method: "PUT", redirect: "error", cache: "no-store",
          signal: AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(15000)]),
          headers: { authorization: "Bearer " + grant.token, "content-type": "application/octet-stream" },
          body: bytes,
        });
        await res.body?.cancel();
      }
    } catch (e) {
      if (e instanceof DenError && e.reason === "revoked") this.pause();
      // Never log server bodies, credentials, paths or card data. Bytes are
      // only sent for an explicit, still-pending demand after verification.
    } finally { this.polling = false; }
  }
}
