import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chromium, type Browser } from "playwright-core";
import { ChatGptWebAdapterError } from "../../src/adapters/chatgpt-web/adapter-error";
import { observeChatGptAttachmentUploads } from "../../src/adapters/chatgpt-web/attachment-upload";
import { ChatGptBrowserWorker } from "../../src/adapters/chatgpt-web/browser-worker";
import { chatGptAttachmentNamePattern, chatGptAttachmentPreview } from "../../src/chatgpt-ui/composer";

// HK5-HK7 (fork/patches/picture-attachment-*.patch) are optional, like HK3. Live evidence, 2026-12-03:
// a picture attached as codex-input-image-1.png is shown in the composer, and posted to
// /backend-api/files, as codex-input-image-1.webp. Upstream matched the original extension only, so
// every picture consult ended in chatgpt_attachment_unconfirmed with the thumbnails on screen. When
// upstream carries its own fix the patches are dropped and these tests are skipped.
const patched = readFileSync(new URL("../../src/chatgpt-ui/composer.ts", import.meta.url), "utf8").includes("anyImageExtension")
  && readFileSync(new URL("../../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8").includes("chatGptComposerAttachmentTileCount");
const patchedTest = patched ? test : test.skip;
const browserTest = patched && process.env.CHATGPT_DOM_TEST_BROWSER ? test : test.skip;

patchedTest("a picture's name matches across the extensions ChatGPT converts it to, and nothing else", () => {
  const image = chatGptAttachmentNamePattern("codex-input-image-1.png", true);
  for (const name of [
    "codex-input-image-1.png", "codex-input-image-1.webp", "codex-input-image-1.jpg", "codex-input-image-1.jpeg",
    "codex-input-image-1(20261124-215438).webp", "codex-input-image-1 (1).webp",
  ]) expect(image.test(name)).toBe(true);
  for (const name of [
    "codex-input-image-10.webp", "codex-input-image-2.webp", "codex-input-image-1(copy).webp", "codex-input-image-1.txt",
    "codex-input-image-1.webp.exe", "Remove codex-input-image-1.webp", "xcodex-input-image-1.webp", "codex-input-image-1",
  ]) expect(image.test(name)).toBe(false);
  // Without the picture flag the name stays exact, as upstream tests it.
  expect(chatGptAttachmentNamePattern("codex-input-image-1.png").test("codex-input-image-1.webp")).toBe(false);
  // A skill file is never a picture, even if its name happens to end like one.
  expect(chatGptAttachmentNamePattern("skill-abc123.txt", true).test("skill-abc123.webp")).toBe(false);
  expect(chatGptAttachmentNamePattern("skill-abc123.txt", true).test("skill-abc123.txt")).toBe(true);
});

const tile = (name: string) => `<div class="composer-attachment-surface" role="button" aria-label="${name}" tabindex="0" type="button" aria-haspopup="dialog"><span class="composer-attachment-surface"><img alt="${name}" width="20" height="20"></span><button type="button" aria-label="Remove ${name}">x</button></div>`;
const altOnlyTile = (name: string) => `<div class="composer-attachment-surface"><span class="composer-attachment-surface"><img alt="${name}" width="20" height="20"></span></div>`;

const executable = process.env.CHATGPT_DOM_TEST_BROWSER;
const png = (ref: string) => ({ ref, imageUrl: "data:image/png;base64," + Buffer.from("test").toString("base64") });
const promptOf = (count: number) => ({ text: "original message", images: Array.from({ length: count }, (_, index) => png(`codex-input-image-${index + 1}`)) });
const completed = () => new Response('{"event":"file.processing.completed"}\n', { headers: { "content-type": "application/x-ndjson" } });

/**
 * A composer that answers an upload like ChatGPT: one tile per file, named by `tileName`, and one
 * processing request per file, named by `uploadName`. `sendEnabled` and `alert` shape the page.
 */
function composer(options: { tileName: (n: number) => string; uploadName: (n: number) => string; tileMarkup?: (name: string) => string;
  tiles?: number; sendEnabled?: boolean; alert?: string }) {
  const tiles = options.tiles;
  return `<form><div id="prompt-textarea" contenteditable="true">original message</div>
    <input data-testid="upload-photos-input" type="file" multiple>
    <button data-testid="send-button" type="button" ${options.sendEnabled === false ? "disabled" : ""} onclick="window.sends++">Send</button>
    <div data-composer-attachments data-visible-attachments><div class="flex"></div></div></form>
    ${options.alert ? `<div role="alert">${options.alert}</div>` : ""}
    <script>window.sends=0;document.querySelector('input').onchange=e=>{
      const names=${JSON.stringify(Array.from({ length: 10 }, (_, index) => [options.tileName(index + 1), options.uploadName(index + 1)]))};
      const markup=${JSON.stringify(Array.from({ length: 10 }, (_, index) => (options.tileMarkup ?? tile)(options.tileName(index + 1))))};
      const count=${tiles === undefined ? "e.target.files.length" : tiles};
      for(let i=0;i<count;i++)document.querySelector('.flex').insertAdjacentHTML('beforeend',markup[i]);
      for(let i=0;i<e.target.files.length;i++)fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:names[i][1],file_id:'f'+i})}).catch(()=>{});
    };</script>`;
}

async function fixture(document: string, run: (browser: Browser, base: string) => Promise<void>, handler: () => Response | Promise<Response> = completed) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const path = new URL(request.url).pathname;
    return path === "/" ? new Response(document, { headers: { "content-type": "text/html" } })
      : path === "/favicon.ico" ? new Response("") : handler();
  } });
  const browser = await chromium.launch({ executablePath: executable, headless: true });
  try { await run(browser, `http://127.0.0.1:${server.port}`); } finally { await browser.close(); server.stop(true); }
}

const worker = () => Object.create(ChatGptBrowserWorker.prototype) as any;
const webp = (n: number) => `codex-input-image-${n}.webp`;
const generic = (n: number) => `image ${n}`;

browserTest("pictures shown and uploaded under the converted .webp name are recognized without any fallback", async () => {
  for (const [count, markup] of [[1, tile], [3, tile], [3, altOnlyTile]] as const) {
    await fixture(composer({ tileName: webp, uploadName: webp, tileMarkup: markup }), async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(base);
      const started = Date.now();
      // The default confirmation window is 60 s; recognized names must not need it.
      await worker().attachFiles(page, promptOf(count), AbortSignal.timeout(10_000));
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await page.evaluate(() => (window as any).sends)).toBe(0);
    });
  }
}, 40_000);

browserTest("the picture preview and upload observer take the converted name for an image and not for a text file", async () => {
  await fixture(composer({ tileName: webp, uploadName: webp }), async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    await page.evaluate(m => document.querySelector(".flex")!.insertAdjacentHTML("beforeend", m), tile("codex-input-image-1.webp"));
    const form = page.locator("form");
    expect(await chatGptAttachmentPreview(form, { name: "codex-input-image-1.png", mimeType: "image/png" }).count()).toBe(1);
    expect(await chatGptAttachmentPreview(form, { name: "codex-input-image-1.png", mimeType: "text/plain" }).count()).toBe(0);
    const observer = await observeChatGptAttachmentUploads(page, [{ name: "codex-input-image-1.png", mimeType: "image/png" }]);
    try {
      await page.evaluate(() => fetch("/backend-api/files/process_upload_stream", { method: "POST", body: JSON.stringify({ file_name: "codex-input-image-1.webp" }) }));
      await observer.wait(AbortSignal.timeout(3_000));
      expect(observer.completedCount).toBe(1);
    } finally { await observer.dispose(); }
    const exact = await observeChatGptAttachmentUploads(page, ["codex-input-image-1.png"]);
    try {
      await page.evaluate(() => fetch("/backend-api/files/process_upload_stream", { method: "POST", body: JSON.stringify({ file_name: "codex-input-image-1.webp" }) }));
      await Bun.sleep(150);
      expect(exact.completedCount).toBe(0);
    } finally { await exact.dispose(); }
  });
}, 20_000);

browserTest("names that cannot be matched fall back to one tile per file and an enabled Send, without sending", async () => {
  for (const count of [1, 3]) {
    await fixture(composer({ tileName: generic, uploadName: generic }), async (browser, base) => {
      const page = await browser.newPage();
      await page.goto(base);
      await worker().attachFiles(page, promptOf(count), AbortSignal.timeout(10_000), 1_500);
      expect(await page.locator("[data-composer-attachments] .composer-attachment-surface[role=button]").count()).toBe(count);
      expect(await page.evaluate(() => (window as any).sends)).toBe(0);
      expect(await page.locator("#prompt-textarea").textContent()).toBe("original message");
    });
  }
}, 30_000);

browserTest("the fallback also covers tiles that are recognized while the upload name is not", async () => {
  await fixture(composer({ tileName: webp, uploadName: generic }), async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    await worker().attachFiles(page, promptOf(2), AbortSignal.timeout(10_000), 1_500);
    expect(await page.evaluate(() => (window as any).sends)).toBe(0);
  });
}, 20_000);

async function failure(document: string, count: number, handler?: () => Response | Promise<Response>) {
  let error: any;
  await fixture(document, async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    error = await worker().attachFiles(page, promptOf(count), AbortSignal.timeout(10_000), 1_500).then(() => undefined, (cause: unknown) => cause);
    expect(await page.evaluate(() => (window as any).sends)).toBe(0);
  }, handler);
  return error;
}

browserTest("real failures still fail: fewer tiles than files, an alert, a tile still uploading, a Send that never enables, upload errors, a limit", async () => {
  const fewer = await failure(composer({ tileName: generic, uploadName: generic, tiles: 2 }), 3);
  expect(fewer).toBeInstanceOf(ChatGptWebAdapterError);
  expect(fewer.code).toBe("chatgpt_attachment_unconfirmed");
  expect(fewer.message).toContain("0/3 attachment previews");

  const none = await failure(composer({ tileName: generic, uploadName: generic, tiles: 0 }), 1);
  expect(none.code).toBe("chatgpt_attachment_unconfirmed");

  const alert = await failure(composer({ tileName: generic, uploadName: generic, alert: "Something went wrong with the upload" }), 1);
  expect(alert.code).toBe("chatgpt_attachment_unconfirmed");
  expect(alert.message).toContain("Something went wrong with the upload");

  const disabled = await failure(composer({ tileName: generic, uploadName: generic, sendEnabled: false }), 1);
  expect(disabled).toBeInstanceOf(Error);
  expect(disabled.message).toContain("did not make the message ready to send");

  const upload = await failure(composer({ tileName: generic, uploadName: webp }), 1, () => new Response("unavailable", { status: 503 }));
  expect(upload.code).toBe("chatgpt_attachment_upload_failed");
  expect(upload.message).toContain("HTTP 503");

  const stray = await failure(composer({ tileName: generic, uploadName: generic }), 1, () => new Response("unavailable", { status: 503 }));
  expect(stray.code).toBe("chatgpt_attachment_unconfirmed");
  expect(stray.message).toContain("unrecognized upload failed (HTTP 503)");

  const busy = await failure(composer({ tileName: generic, uploadName: generic,
    tileMarkup: name => tile(name).replace("<img", '<span role="progressbar">uploading</span><img') }), 1);
  expect(busy.code).toBe("chatgpt_attachment_unconfirmed");

  const limit = await failure(composer({ tileName: generic, uploadName: webp }), 1, () => new Response("{}", { status: 429 }));
  expect(limit.code).toBe("upload_quota_exceeded");
}, 60_000);
