import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { startTestBridge, TestClient, newFakeSession, promptText } from "../test/helpers.js";

// Build app/build/web first. No real agent, saved credential or user workspace.
const webRoot = fileURLToPath(new URL("../../app/build/web/", import.meta.url));
const tb = await startTestBridge({ webRoot, companion: { enabled: false } });
let client: TestClient | undefined;
try {
  const browser = await chromium.launch({ channel: process.env.CODEAW_BROWSER_CHANNEL ?? "msedge", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(12_000);
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.name));
    client = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    const { sessionId } = await newFakeSession(client, tb.home);
    await page.goto(`${tb.http}/?pair&c=${tb.bridge.devices.createPairingCode()}`);
    await page.locator("flt-semantics-placeholder, flt-semantics").first().waitFor({ state: "attached" });
    const placeholder = page.locator("flt-semantics-placeholder");
    if (await placeholder.count()) await placeholder.dispatchEvent("click");
    await expect.poll(() => tb.bridge.manager.clientCount, { timeout: 15_000 }).toBe(2);
    const turn = client.request("session/prompt", promptText(sessionId, "perm"));
    turn.catch(() => undefined);
    await page.getByText(/待批准 ·/).first().click();
    await page.getByRole("button", { name: /Reject/ }).first().click();
    await client.waitFor(() => client!.text(sessionId).includes("rejected"));
    assert.equal((await turn).stopReason, "end_turn");
    assert.deepEqual(tb.bridge.manager.inbox(), { pending: [], uncertain: [] });
    assert.deepEqual(errors, []);
    console.log("Web Inbox: paired, discovered remote request, opened chat and rejected once");
  } finally { await browser.close(); }
} finally {
  client?.close();
  await tb.stop();
}
