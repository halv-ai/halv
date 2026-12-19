import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

const preview = `<style>
  body { margin: 0; background: #f3f7f6; color: #19483e; font: 16px system-ui }
  main { padding: 36px; min-height: 720px }
  h1 { font-size: 28px; margin: 0 0 16px }
</style>
<main><h1>Weekly activity</h1>
<svg width="280" height="130" viewBox="0 0 280 130">
  <path d="M0 120 L55 80 L110 96 L165 40 L220 54 L280 10" fill="none" stroke="#148670" stroke-width="5"/>
</svg></main>`;

async function openReply(page: Page, html: string, enabled = true) {
  const fence = "```html\n" + html + "\n```";
  const reply = "Use a root HTML entry in development:\n\n" + fence +
    "\n\n```xml\n<other/>\n```\n\n```html\n<p>unfinished";
  await page.route(/\/src\/harness\/fixtures\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const factory = /function message\([^)]*\) \{/;
    expect(body).toMatch(factory);
    await route.fulfill({ response, body: body.replace(factory, (start) => `${start}
      if (id === "markdown-assistant-1") content = ${JSON.stringify(reply)};
      if (id === "markdown-user-1") content = ${JSON.stringify("```html\n<b>User</b>\n```")};
    `) });
  });
  await openVisualState(page, "chat-active", enabled ? "flags=visualReplies" : "");
}

test("HTML remains source by default", async ({ page }) => {
  await openReply(page, preview, false);
  await expect(page.locator(".markdown-body iframe")).toHaveCount(0);
  await expect(page.locator(".markdown-body code").filter({ hasText: "Weekly activity" })).toBeVisible();
});

test("only finished assistant HTML has a keyboard accessible preview", async ({ page }) => {
  await openReply(page, preview);
  const frame = page.locator(".markdown-body iframe");
  await expect(frame).toHaveCount(1);
  await expect(frame).toHaveAttribute("title", "HTML preview");
  const main = frame.contentFrame().locator("main");
  await expect(main).toHaveCSS("color", "rgb(25, 72, 62)");
  expect(await frame.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(480);
  expect(await main.evaluate(() => document.documentElement.scrollHeight > innerHeight)).toBe(true);
  for (const text of ["<b>User</b>", "<other/>", "<p>unfinished"]) {
    await expect(page.locator(".markdown-body code").filter({ hasText: text })).toBeVisible();
  }
  const group = page.getByRole("group", { name: "HTML preview" });
  await group.locator("..").scrollIntoViewIfNeeded();
  await expect(group.locator("..")).toHaveScreenshot("visual-replies.png");
  const source = group.getByRole("button", { name: "Source" });
  await source.press("Enter");
  await expect(source).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".markdown-body code").filter({ hasText: "Weekly activity" })).toBeVisible();
  await group.getByRole("button", { name: "Visual" }).press("Space");
  await expect(main).toBeVisible();
});

async function probe() {
  const blocked: string[] = [];
  const globals: Window & {
    __TAURI_INTERNALS__?: { invoke: (command: string) => Promise<unknown> };
  } = window;
  const attempts = {
    parent: () => parent.document.title,
    top: () => { if (window.top) window.top.location.href = "https://blocked.invalid/top"; },
    popup: () => window.open("https://blocked.invalid/popup"),
    fetch: () => fetch("https://blocked.invalid/fetch"),
    cookie: () => document.cookie,
    storage: () => localStorage.getItem("halv"),
    ipc: () => fetch("ipc://localhost/probe"),
    invoke: () => {
      if (!globals.__TAURI_INTERNALS__) throw new Error("No IPC bridge");
      return globals.__TAURI_INTERNALS__.invoke("probe");
    },
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    try {
      if (await attempt() === null && name === "popup") blocked.push(name);
    } catch {
      blocked.push(name);
    }
  }
  return { blocked, tauri: "__TAURI__" in window || "__TAURI_INTERNALS__" in window };
}

test("hostile HTML cannot reach Halv, open a window or send requests", async ({ page }) => {
  const requests: string[] = [];
  await page.context().route("https://blocked.invalid/**", async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });
  const pages = page.context().pages().length;
  await openReply(page, `<meta http-equiv="refresh" content="0;url=https://blocked.invalid/refresh">
    <link rel="preconnect" href="https://blocked.invalid">
    <img src="https://blocked.invalid/image" onerror="document.body.id='ran'">
    <a href="https://blocked.invalid/link">Link</a>
    <script>document.body.id='ran'; (${probe.toString()})();</script>`);
  const frame = page.locator(".markdown-body iframe");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  const body = frame.contentFrame().locator("body");
  await expect(body.locator("a")).toHaveText("Link");
  await expect(body.locator("a")).not.toHaveAttribute("href");
  await expect(body).not.toHaveAttribute("id", "ran");
  // Run the same attempts independently of the script ban inside the preview.
  expect(await body.evaluate(probe)).toEqual({
    blocked: ["parent", "top", "popup", "fetch", "cookie", "storage", "ipc", "invoke"],
    tauri: false,
  });
  expect(requests).toEqual([]);
  expect(page.context().pages()).toHaveLength(pages);
  await expect(page).toHaveURL(/ux-audit\.html\?state=chat-active/);
  await expect(page.getByRole("button", { name: "Visual", exact: true })).toBeVisible();
});

// Namespace confusion: the sanitized markup parses into a live meta refresh.
const mutations = [
  `<math><mtext><table><mglyph><style><meta http-equiv=refresh content="0;url=https://blocked.invalid/leak?secret=42">`,
  `<form><math><mtext></form><form><mglyph><style></math><meta http-equiv=refresh content="0;url=https://blocked.invalid/c">`,
];

test("markup that changes when the preview parses it stays as source", async ({ page }) => {
  const requests: string[] = [];
  await page.context().route("https://blocked.invalid/**", async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });
  await openReply(page, preview);
  const results = await page.evaluate(async (vectors) => {
    const { staticMarkup } = await import("/src/visualReply.ts") as typeof import("../../src/visualReply.ts");
    return vectors.map((html) => staticMarkup(html));
  }, mutations);
  expect(results).toEqual([null, null]);
  for (const html of mutations) {
    await openReply(page, html);
    await expect(page.locator(".markdown-body iframe")).toHaveCount(0);
    await expect(page.getByRole("group", { name: "HTML preview" })).toHaveCount(0);
    await expect(page.locator(".markdown-body code").filter({ hasText: "blocked.invalid" })).toBeVisible();
  }
  expect(requests).toEqual([]);
  await expect(page).toHaveURL(/ux-audit\.html\?state=chat-active/);
});
