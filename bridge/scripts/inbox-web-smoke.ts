import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { startTestBridge, TestClient, newFakeSession, promptText } from "../test/helpers.js";

// Build app/build/web first. No real agent, saved credential or user workspace.
const webRoot = fileURLToPath(new URL("../../app/build/web/", import.meta.url));
const tb = await startTestBridge({ webRoot, companion: {
  enabled: true, apiKey: "fake", briefing: { enabled: false }, checkins: { enabled: false },
}, fetchImpl: async () => Response.json({ data: [] }) });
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
    await page.goto(`${tb.http}/#/companion/manage?tab=tools`);
    await expect(page.getByRole("tab", { name: "工具", selected: true })).toBeVisible();
    const search = page.getByRole("textbox", { name: "搜尋工具或能力" });
    const panel = page.getByRole("tabpanel");
    for (const [term, detail] of [["data_script", "可用 · 依模式詢問"], ["move_file", "每次詢問"], ["python", "不可用"]]) {
      await search.click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(term);
      await expect(panel).toContainText(term);
      await expect(panel).toContainText(detail);
    }
    await page.getByRole("button", { name: "重新整理工具" }).click();
    await expect(panel).toContainText("不可用");
    console.log("Companion tools: verified search, risk policy, unavailable runtime and refresh");
    const memory = tb.bridge.companion.memory;
    memory.write({ name: "tea", description: "Tea preference", body: "Green tea" });
    memory.write({ name: "tea", description: "Tea preference", body: "Oolong" });
    await page.getByRole("tab", { name: "記憶" }).click();
    await page.getByText("Tea preference", { exact: false }).first().click();
    await page.getByRole("button", { name: "版本紀錄" }).click();
    const dialog = page.getByRole("alertdialog");
    // Flutter renders selectable text as disabled textboxes in the semantics tree.
    await expect(dialog.getByRole("textbox")).toHaveCount(1);
    await dialog.getByRole("button", { name: /v1 · 手動編輯/ }).click();
    await expect(dialog.getByRole("textbox")).toHaveCount(2);
    console.log("Memory: inspected the previous revision in a paired mobile viewport");
    assert.deepEqual(errors, []);
    console.log("Web Inbox: paired, discovered remote request, opened chat and rejected once");
  } finally { await browser.close(); }
} finally {
  client?.close();
  await tb.stop();
}
