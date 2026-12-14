import crypto from "node:crypto";
import * as acp from "@agentclientprotocol/sdk";
import { codeawMeta, withCodeawMeta, type CodeawEvent } from "./types.js";
import type { BridgeSession, ClientHandle, Turn } from "./manager.js";
import { digest, type Approval, type Controls } from "../runtime/controls.js";

export interface PendingRequest {
  approval: Approval;
  signal: AbortSignal;
  id: string;
  kind: "permission" | "elicitation";
  method: string;
  params: Record<string, any>;
  cancelValue: unknown;
  settled: boolean;
  resolve: (value: any) => void;
  dispatched: Map<string, AbortController>;
  title?: string;
  resolvedOnDesktop?: boolean;
  turn?: Turn;
  interaction?: boolean;
  reviewable?: boolean;
  reported?: acp.ToolCall;
  removeAbort?: () => void;
}

/** One decision path for paired devices, delegated reviewers and local policy. */
export class Permissions {
  constructor(
    private readonly store: Controls,
    private readonly appendEvent: (s: BridgeSession, e: CodeawEvent) => void,
    private readonly emitState: (s: BridgeSession) => void,
    private readonly changed: () => void,
    private readonly push: (s: BridgeSession, title: string | undefined, relevant: () => boolean) => void,
  ) {}

  respond(s: BridgeSession, c: ClientHandle, params: Record<string, unknown>) {
    const pr = typeof params.requestId === "string" && s.pending.get(params.requestId);
    if (!pr || pr.kind !== "permission" || params.revision !== 1 || pr.approval.runId !== params.runId ||
        !pr.params.options.some((o: acp.PermissionOption) => o.optionId === params.optionId)) {
      throw acp.RequestError.invalidRequest(undefined, "Invalid or stale permission request");
    }
    // An out-of-band response also withdraws the responder's outstanding ACP prompt.
    pr.dispatched.get(c.id)?.abort();
    const accepted = this.settle(s, pr, { outcome: { outcome: "selected", optionId: params.optionId } }, c);
    if (!accepted) throw acp.RequestError.invalidRequest(undefined, "Permission expired");
    return { resolved: true };
  }

  open<T>(
    s: BridgeSession,
    spec: {
      kind: PendingRequest["kind"];
      method: string;
      params: Record<string, any>;
      cancelValue: unknown;
      event: (requestId: string) => CodeawEvent;
      title?: string;
      signal: AbortSignal;
      interaction?: boolean;
      autoAllow?: string;
      autoAllowBy?: string;
      reviewable?: boolean;
      reported?: acp.ToolCall;
    },
  ): Promise<T> {
    return new Promise<T>((resolve) => {
      const id = "r_" + crypto.randomUUID();
      const companion = s.meta.agentId === "companion";
      const ttl = companion || spec.interaction ? 120_000 : 30 * 60_000;
      const approval: Approval = {
        requestId: id, sessionId: s.id, runId: s.turn?.runId ?? s.observedDesktopRun,
        operationId: companion ? codeawMeta(spec.params).operationId : undefined,
        kind: spec.kind, digest: digest(spec.params), expiresAt: Date.now() + ttl,
      };
      const call = spec.params.toolCall;
      if (!companion && !spec.interaction && approval.runId && s.turn && call && !["read", "search", "think"].includes(call.kind)) {
        // This is permission to dispatch, not proof that a provider finished.
        // Without a matching terminal tool update the receipt stays uncertain.
        try {
          approval.operationId = this.store.prepare(s.id, approval.runId, call.toolCallId, "provider", approval.digest);
        } catch { resolve(spec.cancelValue as T); return; }
        if (!approval.operationId) { resolve(spec.cancelValue as T); return; }
      }
      if (!this.store.request(approval)) { resolve(spec.cancelValue as T); return; }
      const pr: PendingRequest = {
        id, approval, signal: spec.signal,
        kind: spec.kind,
        method: spec.method,
        params: spec.params,
        cancelValue: spec.cancelValue,
        settled: false,
        resolve,
        dispatched: new Map(),
        title: spec.title,
        turn: s.turn,
        interaction: spec.interaction,
        reviewable: spec.reviewable,
        reported: spec.reported,
      };
      s.pending.set(pr.id, pr);
      this.appendEvent(s, spec.event(pr.id));
      if (spec.autoAllow !== undefined && !spec.signal.aborted) {
        this.settle(s, pr, { outcome: { outcome: "selected", optionId: spec.autoAllow } }, undefined, spec.autoAllowBy ?? "本回合自動批准");
        return;
      }
      this.emitState(s);
      this.changed();
      for (const c of s.subscribers) this.dispatch(s, pr, c);
      const cancelled = () => {
        pr.resolvedOnDesktop = spec.signal.reason === "desktop-resolved";
        this.settle(s, pr, pr.cancelValue, undefined);
      };
      if (spec.signal.aborted) cancelled();
      else {
        spec.signal.addEventListener("abort", cancelled, { once: true });
        const timer = setTimeout(cancelled, ttl);
        timer.unref();
        pr.removeAbort = () => { clearTimeout(timer); spec.signal.removeEventListener("abort", cancelled); };
      }
      this.push(s, spec.title, () => !pr.settled);
    });
  }

  dispatch(s: BridgeSession, pr: PendingRequest, c: ClientHandle): void {
    if (pr.settled || pr.dispatched.has(c.id)) return;
    const ac = new AbortController();
    pr.dispatched.set(c.id, ac);
    const params = withCodeawMeta(pr.params as any, {
      requestId: pr.id, revision: 1, expiresAt: pr.approval.expiresAt, runId: pr.approval.runId,
    });
    c.request<any>(pr.method, params, ac.signal).then(
      (answer) => {
        if (ac.signal.aborted || pr.settled) return;
        this.settle(s, pr, answer, c);
      },
      () => {
        // client disconnected or the request was withdrawn
        pr.dispatched.delete(c.id);
      },
    );
  }

  settle(s: BridgeSession, pr: PendingRequest, answer: any, by: ClientHandle | undefined, reviewedBy?: string): boolean {
    if (pr.settled) return false;
    const selected = answer?.outcome?.outcome === "selected";
    const option = selected ? (pr.params.options as acp.PermissionOption[] | undefined)?.find(o => o.optionId === answer.outcome.optionId) : undefined;
    const decision = pr.kind === "permission" ? option?.kind ?? "cancel" : answer?.action;
    const delegation = s.meta.agentId === "companion" &&
      String(codeawMeta(pr.params).capability ?? "").startsWith("connected.agents.");
    const invalid = (delegation && selected && (!by?.foreground || pr.turn?.delegationOrigin !== by)) ||
      (pr.turn !== s.turn && codeawMeta(pr.params).async !== true) || pr.signal.aborted || !!pr.turn?.cancelled || digest(pr.params) !== pr.approval.digest ||
      (pr.kind === "permission" ? selected && !option : !["accept", "decline", "cancel"].includes(decision));
    let committed = this.store.decide(pr.approval, invalid ? "cancel" : decision, invalid);
    const operation = pr.approval.operationId;
    if (operation && s.meta.agentId !== "companion") {
      if (committed && (decision === "allow_once" || decision === "allow_always") && pr.turn) {
        committed = this.store.dispatch(operation, pr.approval.digest);
        if (committed) (pr.turn.operations ??= new Map()).set(pr.params.toolCall.toolCallId, operation);
      } else this.store.finish(operation, "failed");
    }
    if (!committed || (pr.kind === "permission" && !option)) answer = pr.cancelValue;
    pr.settled = true;
    pr.removeAbort?.();
    s.pending.delete(pr.id);
    for (const [clientId, ac] of pr.dispatched) if (clientId !== by?.id) ac.abort();
    pr.dispatched.clear();
    if (pr.kind === "permission") {
      const outcome = answer?.outcome ?? { outcome: "cancelled" };
      const option = (pr.params.options as acp.PermissionOption[] | undefined)?.find((o) => o.optionId === outcome.optionId);
      this.appendEvent(s, { type: "permission_resolved", requestId: pr.id, outcome, optionName: pr.resolvedOnDesktop ? "已在桌面處理" : option?.name, by: pr.resolvedOnDesktop ? "桌面" : reviewedBy ?? by?.deviceName });
      pr.resolve({ outcome });
    } else {
      const action = typeof answer?.action === "string" ? answer.action : "cancel";
      this.appendEvent(s, { type: "elicitation_resolved", requestId: pr.id, action, by: by?.deviceName });
      pr.resolve(answer?.action ? answer : { action: "cancel" });
    }
    this.emitState(s);
    this.changed();
    return !!committed;
  }
}
