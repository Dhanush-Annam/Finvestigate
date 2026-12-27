import { chromium } from "playwright";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listenOnFetchSafeServer } from "./safe-port.mjs";

// Dedicated newcomer journey verification (offline-safe, in-memory SQLite, no AI keys).
const { server, port } = await listenOnFetchSafeServer(() => createServer().listen(0, "127.0.0.1"));
const url = "http://127.0.0.1:" + port;
let browser;

try {
  Object.assign(process.env, {
    NODE_ENV: "production",
    VERCEL: "",
    FINVESTIGATE_V2_TURSO_URL: "",
    FINVESTIGATE_V2_TURSO_TOKEN: "",
    SQLITE_PATH: ":memory:",
    LOG_LEVEL: "silent",
    ALLOWED_ORIGINS: url,
    API_SECRET_KEY: "",
    LOCAL_FREE_AI: "false",
    LLM_OFFLINE: "true",
    HOST: "127.0.0.1",
  });

  const { app } = await import("../server-dist/server/api/server.js");
  server.on("request", app);

  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || "chrome",
    headless: true,
  });

  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const p = await ctx.newPage();
  const pageErrors = [];
  p.on("pageerror", (e) => pageErrors.push(e.message));
  await p.route("**/*", (route) => {
    const reqUrl = route.request().url();
    return new URL(reqUrl).origin === url || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")
      ? route.continue()
      : route.abort();
  });

  // 1. Landing shows plain-language framing, live Apple dossier, and single <h1>.
  await p.goto(url);
  await p.locator(".sample-dossier").getByText("Earnings–Cash Divergence").waitFor();
  assert.equal(await p.locator("h1").count(), 1);
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);

  // 2. Open Apple sample via secondary preview dossier link.
  await p.getByRole("button", { name: /Inspect sample report/ }).click();
  await p.locator(".plot").waitFor();
  assert.match(await p.locator(".trend-summary").innerText(), /operating cash flow/i);
  assert.equal(await p.locator("h1").count(), 1);

  const mobile = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true });
  await mobile.route("**/*", r => new URL(r.request().url()).origin === url ? r.continue() : r.abort());
  await mobile.goto(url);
  await mobile.getByRole("button", { name: /Inspect sample report/ }).tap();
  await mobile.getByRole("button", { name: "Explain CapEx" }).tap();
  await mobile.getByRole("dialog").getByText(/long-lasting assets/).waitFor();
  await mobile.getByRole("button", {name: "Close ×"}).tap();
  await mobile.getByRole("dialog").waitFor({state: "hidden"});
  assert.equal(await mobile.locator(".workspace nav").evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await mobile.close();

  const summary = p.locator(".exec-brief-summary");
  await p.evaluate(() => document.fonts.ready);
  for (const width of [360, 1440]) {
    await p.setViewportSize({ width, height: 900 });
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), width);
    if (process.env.CLARITY_SHOTS) {
      await p.screenshot({ path: process.env.CLARITY_SHOTS + "/clarity-" + width + ".png" });
    }
  }
  assert.match(await summary.innerText(), /FY2025/);
  assert.match(await summary.innerText(), /Profit rose/);
  async function checkDialog(button, pattern) {
    await button.focus();
    await p.keyboard.press("Enter");
    const dialog = p.getByRole("dialog");
    await dialog.waitFor({timeout: 3000});
    assert.match(await dialog.innerText(), pattern);
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await button.evaluate(el => el === document.activeElement));
  }
  await checkDialog(summary.locator(".brief-link").first(), /111,482,000,000/);
  for (const name of ["Cash conversion", "Net income", "Operating cash flow", "CapEx", "Accounts receivable"]) {
    await checkDialog(p.getByRole("button", {name: "Explain " + name}), new RegExp(name));
  }

  // 3. Open chart bar with keyboard, inspect exact filing figure & source URL, restore focus on Escape.
  const firstBar = p.locator(".plot button").first();
  await firstBar.focus();
  await p.keyboard.press("Enter");
  await p.getByRole("dialog").waitFor();
  const dialogText = await p.getByRole("dialog").innerText();
  assert.ok(dialogText.includes("USD 111,482,000,000"));
  assert.ok(dialogText.includes("Open filing"));
  await p.keyboard.press("Escape");
  await p.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await firstBar.evaluate((el) => el === document.activeElement), true);

  // 3b. Open prominent Debate CTA from Overview, verify offline deterministic fallback,
  //     click an evidence chip to open filing provenance dialog, and check focus restoration.
  await p.locator(".snapshot-debate-cta").click();
  await p.getByRole("heading", { name: "Bull vs. Bear debate" }).waitFor();
  await p.locator(".debate-mode-badge").filter({ hasText: "Deterministic Evidence Comparison" }).waitFor();
  assert.match(await p.locator(".debate-panel").innerText(), /no AI required/i);
  assert.match(await p.locator(".debate-quality-pill").innerText(), /Deterministic coverage:/);
  await checkDialog(p.getByRole("button", {name: "Explain Evidence coverage"}), /usable figures/);
  const debateRefBtn = p.locator(".debate-evidence-btn").first();
  await debateRefBtn.focus();
  await p.keyboard.press("Enter");
  await p.getByRole("dialog").waitFor();
  assert.ok((await p.getByRole("dialog").innerText()).includes("Open filing"));
  await p.keyboard.press("Escape");
  await p.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await debateRefBtn.evaluate((el) => el === document.activeElement), true);
  // Expand collapsed source inputs if present, verify keyboard focus & no raw IDs in visible text
  const debatePanelText = await p.locator(".debate-panel").innerText();
  assert.ok(!/CALC-AAPL-|AAPL-REV-FY/.test(debatePanelText), "No raw ref IDs should appear in visible debate text");
  const firstInputToggle = p.locator(".debate-inputs-toggle").first();
  if ((await firstInputToggle.count()) > 0) {
    await firstInputToggle.focus();
    await p.keyboard.press("Enter");
    assert.equal(await firstInputToggle.getAttribute("aria-expanded"), "true");
    const expandedChip = p.locator(".debate-inputs-grid .debate-evidence-btn").first();
    await expandedChip.focus();
    await p.keyboard.press("Enter");
    await p.getByRole("dialog").waitFor();
    assert.ok((await p.getByRole("dialog").innerText()).includes("Open filing"));
    await p.keyboard.press("Escape");
    await p.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(await expandedChip.evaluate((el) => el === document.activeElement), true);
  }
  for (const w of [320, 390, 768, 1440]) {
    await p.setViewportSize({ width: w, height: 900 });
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      0,
      `Debate overflow at ${w}px`,
    );
  }
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.getByRole("button", { name: "Overview", exact: true }).click();
  await p.locator(".plot").waitFor();

  // 4. Discoverable "Check a claim" CTA on Overview opens Claim Check expanded on Evidence.
  await p.locator(".snapshot-claim-cta").click();
  await p.locator(".assertion-demo[open]").waitFor();
  await p.getByRole("button", { name: "Matching figure" }).click();
  await p.getByRole("button", { name: "Check against saved evidence" }).click();
  await p.locator(".assertion-verdict[data-verdict=pass]").filter({ hasText: "Matched" }).waitFor();

  await p.getByRole("button", { name: "Wrong metric" }).click();
  await p.getByRole("button", { name: "Check against saved evidence" }).click();
  await p.locator(".assertion-verdict[data-verdict=fail]").filter({ hasText: "Rejected" }).waitFor();

  // 4b. Evidence defaults to latest fiscal year (bounded, not 95+ rows), supports Show all years,
  //     keyboard pagination ("Show 20 more"), opening older FY2021 records, cross-year search prompt,
  //     and keeps Export unchanged regardless of UI filter/pagination.
  const apiAapl = await (await p.request.get(url + "/api/investigations/AAPL")).json();
  const totalFacts = apiAapl.facts.length;
  const latestFy = [...new Set(apiAapl.facts.map((f) => f.period.label))].sort().reverse()[0];
  const latestFyCount = apiAapl.facts.filter((f) => f.period.label === latestFy).length;
  assert.ok(totalFacts >= 90, `Expected 90+ AAPL facts, got ${totalFacts}`);

  const yearSelect = p.getByLabel("Fiscal year");
  assert.equal(await yearSelect.inputValue(), latestFy);
  assert.equal(await p.locator("main.workspace .line").count(), Math.min(20, latestFyCount));
  assert.match(
    await p.locator(".filter-status").innerText(),
    new RegExp(`${latestFyCount} of ${latestFyCount} in ${latestFy}.*${totalFacts} total`),
  );

  // Switch to All years via visible button -> bounded page of 20 rows.
  await p.getByRole("button", { name: "Show all years" }).click();
  assert.equal(await yearSelect.inputValue(), "");
  assert.equal(await p.locator("main.workspace .line").count(), 20);
  assert.match(await p.locator(".filter-status").innerText(), new RegExp(`Showing 20 of ${totalFacts}`));

  // Keyboard activation of "Show 20 more" expands to 40 and moves focus to the first newly revealed row.
  const showMoreBtn = p.getByRole("button", { name: "Show 20 more" });
  await showMoreBtn.focus();
  await p.keyboard.press("Enter");
  await p.waitForFunction(() => document.querySelectorAll("main.workspace .line").length === 40);
  assert.match(await p.locator(".filter-status").innerText(), new RegExp(`Showing 40 of ${totalFacts}`));
  assert.equal(
    await p.locator("main.workspace .line").nth(20).evaluate((el) => el === document.activeElement),
    true,
    "Keyboard focus should move to the first newly revealed row",
  );

  // Advance until older FY2021 records are visible, open one via keyboard, verify dialog and focus return.
  while ((await p.locator("main.workspace .line").filter({ hasText: "FY2021" }).count()) === 0) {
    await p.locator(".evidence-pager .btn-secondary").click();
  }
  const olderRow = p.locator("main.workspace .line").filter({ hasText: "Revenue · FY2021" }).first();
  await olderRow.focus();
  await p.keyboard.press("Enter");
  await p.getByRole("dialog").waitFor();
  const olderDialog = await p.getByRole("dialog").innerText();
  assert.ok(olderDialog.includes("FY2021"));
  assert.ok(olderDialog.includes("Open filing"));
  await p.keyboard.press("Escape");
  await p.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await olderRow.evaluate((el) => el === document.activeElement), true);

  // Collapse back to first 20 rows.
  await p.getByRole("button", { name: "Show first 20" }).click();
  assert.equal(await p.locator("main.workspace .line").count(), 20);

  // Search scoped to FY2024 for a FY2025-only item ("tax withholding") offers "Search all years".
  await yearSelect.selectOption("FY2024");
  const filterInput = p.getByLabel("Filter evidence");
  await filterInput.fill("tax withholding");
  assert.equal(await p.locator("main.workspace .line").count(), 0);
  const expandSearchBtn = p.getByRole("button", { name: /Search all years/ });
  await expandSearchBtn.waitFor();
  await expandSearchBtn.click();
  assert.equal(await yearSelect.inputValue(), "");
  assert.equal(await p.locator("main.workspace .line").count(), 1);
  assert.match(await p.locator("main.workspace .line").first().innerText(), /FY2025/);

  // Filter down to a single row ("revenue" + FY2025) and confirm Export still includes ALL 95 facts.
  await yearSelect.selectOption(latestFy);
  await filterInput.fill("revenue");
  assert.equal(await p.locator("main.workspace .line").count(), 1);

  // Check Evidence layout at 320, 390, and 1440px (both filtered and paginated states).
  for (const w of [320, 390, 1440]) {
    await p.setViewportSize({ width: w, height: 900 });
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      0,
      `Evidence filtered overflow at ${w}px`,
    );
  }
  await p.getByRole("button", { name: "Clear filters" }).click();
  await p.getByRole("button", { name: "Show all years" }).click();
  for (const w of [320, 390, 1440]) {
    await p.setViewportSize({ width: w, height: 900 });
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      0,
      `Evidence paginated overflow at ${w}px`,
    );
  }
  await p.setViewportSize({ width: 1440, height: 900 });
  // Leave Evidence filtered to 1 row before Export to confirm Export ignores UI filter/pagination.
  await yearSelect.selectOption(latestFy);
  await filterInput.fill("revenue");
  assert.equal(await p.locator("main.workspace .line").count(), 1);

  // 5. Copy version deep link and verify exact same version loads in a fresh browser context.
  await p.getByRole("button", { name: "Copy link" }).click();
  await p.getByRole("button", { name: "Link copied" }).waitFor();
  const copiedUrl = await p.evaluate(() => navigator.clipboard.readText());
  const runId = new URL(copiedUrl).searchParams.get("version");
  assert.ok(runId, "Copied URL must include ?version=<runId>");

  const freshCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const freshPage = await freshCtx.newPage();
  await freshPage.route("**/*", (route) =>
    new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
  );
  await freshPage.goto(copiedUrl);
  assert.ok(copiedUrl.includes("/lineage?version="), `Expected copied URL to preserve active tab & version: ${copiedUrl}`);
  await freshPage.getByRole("heading", { name: "Evidence" }).waitFor();
  await freshPage.getByText("Version details").click();
  assert.ok((await freshPage.locator(".version-picker details").innerText()).includes(runId));
  await freshCtx.close();

  // 6. Export Markdown matches exact version, findings, and ALL saved facts even while Evidence UI is filtered.
  await p.getByRole("button", { name: "Export", exact: true }).click();
  const dlPromise = p.waitForEvent("download");
  await p.getByRole("button", { name: /Download Markdown/ }).click();
  const md = readFileSync(await (await dlPromise).path(), "utf8");
  assert.ok(md.includes(runId));
  assert.ok(md.includes("Earnings–Cash Divergence"));
  assert.ok(apiAapl.facts.every((f) => md.includes(f.factId)), "Export must include all facts regardless of UI filter");
  assert.ok(apiAapl.calculations.every((c) => md.includes(c.calcId)), "Export must include all calculations regardless of UI filter");
  await p.keyboard.press("Escape");

  // 7. Methods tab displays neutral reference context without advice.
  await p.getByRole("button", { name: "Methods", exact: true }).click();
  assert.ok((await p.locator("main.workspace").innerText()).includes("Published reference"));

  // 8. Mobile 320px/390px zero overflow & unsupported ticker error recovery.
  for (const w of [320, 390]) {
    await p.setViewportSize({ width: w, height: 844 });
    await p.goto(url);
    await p.locator(".sample-dossier").waitFor();
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);
  }
  await p.goto(url + "/company/NOPEZZZ999/overview");
  await p.locator(".error-banner").waitFor();
  assert.ok((await p.locator(".error-banner").innerText()).includes("Couldn’t load NOPEZZZ999"));
  await p.getByRole("button", { name: "Open Apple sample" }).click();
  await p.locator(".plot").waitFor();

  assert.deepEqual(pageErrors, []);
  console.log("JOURNEY VERIFICATION PASSED (version:", runId, ")");
} finally {
  await browser?.close();
  server.close();
}
