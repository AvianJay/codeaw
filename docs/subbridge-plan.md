# Subbridge implementation plan

1. **Trust and provisioning.** Keep `startBridge` as the only server. Give each
   config home an identity and a directory of pinned peers, excluded by `PathGuard`.
   Use host-key-verified SSH only to install/maintain the existing Linux distribution,
   manage its user service, and exchange public descriptors through a local CLI.
   Carry authenticated encrypted requests on the existing Bridge listener. Probe
   capabilities and exchange device membership during health checks.
2. **Direct access.** Extend `DeviceStore` with issuer-bound registrations and
   revocation, not a copy of another node's devices. Have Flutter derive a unique
   credential for each destination, send only its verifier for enrollment, and
   retain working pairings in `HostStore`. Surface membership, maintenance and
   per-host status in the host switcher. Keep ACP, PTY, Git, Companion, file, web,
   push and Connected Mode protocols on the chosen server.
3. **Agent delegation.** Route the existing MCP conversation tools to explicitly
   authorized peers. Bind calls to the originating chat/turn and store remote
   children, deduplication records and run state on the executing node. Apply
   the local workspace guard, limits, approvals and policy on both sides.
4. **Verification.** Exercise actual independent Bridge listeners with isolated
   homes. Check repeated SSH enrollment and host-key mismatch, grant isolation,
   direct ACP and PTY replay, MCP retries, stopping the initiator, reconnect and
   revocation. Run existing Bridge and Flutter regression checks. Record limitations
   and operator recovery procedures; no live rollout.
