// DriveWebPreviewer の実ブラウザーの検査（Playwright + Chromium）。docs/TESTING.md 3.1 節。
//
// 使い方:
//   npm run test:e2e                     # ビルドしてから全項目を走らせる
//   node e2e/run-e2e.mjs [--headed] [--only=A,C]
//
// dist/ を読み込んだ Chromium を起動し、Service Worker の中に偽の Drive API（fetch の差し替え）と
// 偽の認証（トークンの直接保存・launchWebAuthFlow の差し替え）を入れて、項目 A〜H を確かめる。
// 実際の Google アカウントでのサインインと実際の Drive API との通信は範囲外。
// リポジトリのファイルは変更しない（出力は e2e/out/ だけ。git 管理外）。
// 項目ごとの合否を標準出力に出し、1 つでも不合格なら終了コード 1、全体が上限を超えたら 124。

import { chromium } from "playwright";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// dist/ と出力先は、このスクリプトの場所から決める（環境に固有のパスを書かない）
const DIST = resolve(HERE, "..", "dist");
const OUT = resolve(HERE, "out");
const HEADED = process.argv.includes("--headed");
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice(7).split(",").filter(Boolean);
const SCENARIOS = ["A", "B", "C", "D", "E", "F", "G", "H"];

if (!existsSync(join(DIST, "manifest.json"))) {
  console.error(`dist/manifest.json がありません。先に npm run build を走らせてください（${DIST}）`);
  process.exit(2);
}
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

// 期待する応答の CSP（docs/SERVICE_WORKER.md 4 節の「セキュリティ見出し」）
const RAW_CSP = "script-src 'none'; object-src 'none'; base-uri 'self'";
const ERROR_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const MERMAID_CSP = "script-src EXT/assets/mermaid/; object-src 'none'; base-uri 'self'";
const AUTH_FLOW_BUSY = "Only one web auth flow is allowed at a time.";
const AUTH_FLOW_BUSY_JA = "すでに開いています";
const SIGN_IN_FAILED_PREFIX = "サインインに失敗しました: ";

const results = {};
const consoleLog = []; // { label, url, type, text }
let context;
let userDataDir;
/** 拡張のオリジン（chrome-extension://<ID>）。ID は読み込み場所で決まるため、起動後に入れる。 */
let EXT = null;

/** 拡張機能 ID は読み込み場所で変わるため、記録には EXT と書く。 */
function maskExt(text) {
  return typeof text === "string" && EXT ? text.replaceAll(EXT, "EXT") : text;
}

/** 結果を書き出し、項目ごとの合否を出して、終了コードを返す。 */
function finish() {
  results.allConsoleErrors = consoleLog
    .filter((c) => c.type === "error" || c.type === "pageerror")
    .map((c) => ({ ...c, url: maskExt(c.url), text: maskExt(c.text) }));
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(join(OUT, "console.json"), JSON.stringify(consoleLog.map((c) => ({ ...c, url: maskExt(c.url), text: maskExt(c.text) })), null, 2));

  console.log("\n==== 結果 ====");
  let failed = 0;
  for (const name of SCENARIOS) {
    const r = results[name];
    if (!r) {
      const skipped = ONLY.length > 0 && !ONLY.includes(name);
      console.log(`${name}: ${skipped ? "対象外（--only）" : "未実行"}`);
      if (!skipped) failed++;
      continue;
    }
    if (r.pass) {
      console.log(`${name}: 合格（確認 ${r.checks.length} 件）`);
    } else {
      failed++;
      const bad = (r.checks ?? []).filter((c) => !c.ok).map((c) => c.name);
      console.log(`${name}: 不合格${r.error ? `（例外: ${r.error.split("\n")[0]}）` : ""}${bad.length ? `（失敗した確認: ${bad.join(" / ")}）` : ""}`);
    }
  }
  console.log(`詳細: ${join("e2e", "out", "results.json")}`);
  return failed === 0 ? 0 : 1;
}

async function closeAll() {
  try { await context?.close(); } catch {}
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true });
}

// 全体の上限（5 分）。固まったら結果を書いて 124 で終わる。
const GLOBAL_TIMEOUT_MS = 300_000;
const globalTimer = setTimeout(async () => {
  console.error("GLOBAL TIMEOUT");
  try { finish(); } catch {}
  await closeAll();
  process.exit(124);
}, GLOBAL_TIMEOUT_MS);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(fn, timeoutMs = 15000, intervalMs = 250) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      last = undefined;
    }
    await sleep(intervalMs);
  }
  return last;
}

/** 確認を 1 件記録する。不合格のときは実際の値も残す。 */
function check(checks, name, ok, actual) {
  checks.push(ok ? { name, ok: true } : { name, ok: false, actual });
}

// ---- 偽 Drive の中身 --------------------------------------------------------
const FOLDER = "application/vnd.google-apps.folder";
const PWN_JS = `document.body.dataset.pwned = "1";
try { chrome.storage.session.get(null).then(function (v) { document.body.dataset.leak = "storage:" + Object.keys(v).length; }); } catch (e) { document.body.dataset.err = String(e); }
`;

/** 拡張のオリジン（chrome-extension://<ID>）は実行時に決まるため、中身を関数で作る。 */
function makeFakeFiles(ext) {
  return {
    // B: 従来表示（module が残る）
    folderB: { name: "B", mimeType: FOLDER, parents: ["root"] },
    fB_index: {
      name: "index.html", mimeType: "text/html", parents: ["folderB"],
      content: `<!doctype html><html><head><meta charset="utf-8"><title>B page</title>
<link rel="stylesheet" href="style.css"></head>
<body><h1 id="h">B page</h1>
<script type="module" src="./main.js"></script>
<script src="./classic.js"></script>
</body></html>`,
    },
    fB_style: { name: "style.css", mimeType: "text/css", parents: ["folderB"], content: "h1 { color: rgb(255, 0, 0); } body { background-color: rgb(0, 128, 0); }" },
    fB_main: { name: "main.js", mimeType: "text/javascript", parents: ["folderB"], content: PWN_JS },
    fB_classic: { name: "classic.js", mimeType: "application/javascript", parents: ["folderB"], content: PWN_JS },
    // C: Markdown + Mermaid
    folderC: { name: "C", mimeType: FOLDER, parents: ["root"] },
    fC_doc: {
      name: "doc.md", mimeType: "text/markdown", parents: ["folderC"],
      content: "# Mermaid test\n\n本文です。\n\n```mermaid\ngraph TD; A-->B;\n```\n",
    },
    // D: Markdown の生 HTML
    folderD: { name: "D", mimeType: FOLDER, parents: ["root"] },
    fD_evil: {
      name: "evil.md", mimeType: "text/markdown", parents: ["folderD"],
      content: `# Evil

<script src="./evil.js"></script>

<img src=x onerror="document.body.dataset.pwned=1">

<script>document.body.dataset.inline = "1";</script>
`,
    },
    fD_evil2: {
      name: "evil-mermaid.md", mimeType: "text/markdown", parents: ["folderD"],
      // assets/preview-host.js は同梱のスクリプトだが、Mermaid 入りの Markdown の CSP（assets/mermaid/）の外
      content: `# Evil with mermaid

<script src="./evil.js"></script>

<script src="${ext}/assets/preview-host.js"></script>

<img src=x onerror="document.body.dataset.pwned=1">

<script>document.body.dataset.inline = "1";</script>

\`\`\`mermaid
graph TD; X-->Y;
\`\`\`
`,
    },
    fD_evjs: { name: "evil.js", mimeType: "text/javascript", parents: ["folderD"], content: PWN_JS },
    // F: 自己完結 HTML
    folderF: { name: "F", mimeType: FOLDER, parents: ["root"] },
    fF_self: {
      name: "self.html", mimeType: "text/html", parents: ["folderF"],
      content: `<!doctype html><html><head><meta charset="utf-8"><title>F</title>
<style>#out { color: rgb(0, 0, 255); }</style></head>
<body><p id="out">not run</p>
<button id="btn" onclick="this.textContent='clicked'">btn</button>
<script>document.getElementById('out').textContent = 'inline JS ran: ' + (1 + 2); document.body.dataset.ran = '1';</script>
</body></html>`,
    },
  };
}
let FAKE_FILES;

// SW に入れる偽物（fetch 差し替え + トークン）。SW 再起動で消えるので各項目の直前に呼ぶ。
async function installFakes(sw, { withToken = true } = {}) {
  return sw.evaluate(async ({ files, withToken }) => {
    self.__fakeFiles = files;
    self.__driveLog = self.__driveLog ?? [];
    if (!self.__origFetch) self.__origFetch = self.fetch;
    const unq = (s) => s.replace(/\\(.)/g, "$1");
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
    self.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith("https://www.googleapis.com/drive/v3/")) return self.__origFetch(input, init);
      const u = new URL(url);
      const hasAuth = Boolean(init?.headers?.Authorization);
      const m = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const f = self.__fakeFiles[id];
        self.__driveLog.push(`get ${id} alt=${u.searchParams.get("alt")} fields=${u.searchParams.get("fields")} auth=${hasAuth}`);
        if (!f) return json({ error: { code: 404 } }, 404);
        if (u.searchParams.get("alt") === "media") {
          const bytes = new TextEncoder().encode(f.content ?? "");
          return new Response(bytes, { headers: { "Content-Type": f.mimeType, "Content-Length": String(bytes.length) } });
        }
        return json({ id, name: f.name, mimeType: f.mimeType, parents: f.parents });
      }
      if (u.pathname === "/drive/v3/files") {
        const q = u.searchParams.get("q") ?? "";
        const parent = unq((q.match(/'((?:[^'\\]|\\.)*)' in parents/) ?? [])[1] ?? "");
        const nameM = q.match(/name = '((?:[^'\\]|\\.)*)'/);
        const mimeEq = q.match(/mimeType = '((?:[^'\\]|\\.)*)'/);
        const mimeNe = q.match(/mimeType != '((?:[^'\\]|\\.)*)'/);
        const out = Object.entries(self.__fakeFiles)
          .filter(([, f]) => f.parents.includes(parent))
          .filter(([, f]) => !nameM || f.name === unq(nameM[1]))
          .filter(([, f]) => !mimeEq || f.mimeType === unq(mimeEq[1]))
          .filter(([, f]) => !mimeNe || f.mimeType !== unq(mimeNe[1]))
          .map(([id, f]) => ({ id, name: f.name, mimeType: f.mimeType, modifiedTime: "2026-11-30T00:00:00.000Z", createdTime: "2026-11-30T00:00:00.000Z" }));
        self.__driveLog.push(`list parent=${parent} name=${nameM ? unq(nameM[1]) : "-"} -> ${out.length} fields=${u.searchParams.get("fields")} auth=${hasAuth}`);
        return json({ files: out });
      }
      self.__driveLog.push(`unknown ${u.pathname}`);
      return json({ error: { code: 404 } }, 404);
    };
    if (withToken) {
      await chrome.storage.session.set({ dwp_oauth_token: { accessToken: "fake", expiresAt: Date.now() + 3600e3 } });
    }
    return { installed: true, fetchReplaced: self.fetch !== self.__origFetch };
  }, { files: FAKE_FILES, withToken });
}

// ---- 起動 -------------------------------------------------------------------
userDataDir = mkdtempSync(join(tmpdir(), "dwp-e2e-profile-"));
context = await chromium.launchPersistentContext(userDataDir, {
  // 拡張機能の読み込みには headless shell ではなく Chromium 本体が要る
  channel: "chromium",
  headless: !HEADED,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`],
});

let pageSeq = 0;
function attachPage(page, label) {
  if (page.__dwpLabel) {
    if (label) page.__dwpLabel = label;
    return;
  }
  page.__dwpLabel = label ?? `page${++pageSeq}`;
  page.__responses = [];
  // ラベルを付け替える前に出た記録も拾えるよう、ページごとにも持つ
  page.__console = [];
  const record = (entry) => {
    consoleLog.push(entry);
    page.__console.push(entry);
  };
  page.on("console", (m) => record({ label: page.__dwpLabel, url: page.url().slice(0, 140), type: m.type(), text: m.text().slice(0, 400) }));
  page.on("pageerror", (e) => record({ label: page.__dwpLabel, url: page.url().slice(0, 140), type: "pageerror", text: String(e).slice(0, 400) }));
  page.on("response", async (r) => {
    let headers = {};
    try { headers = await r.allHeaders(); } catch {}
    page.__responses.push({
      url: r.url(),
      status: r.status(),
      fromSW: r.fromServiceWorker(),
      contentType: headers["content-type"],
      csp: headers["content-security-policy"],
      nosniff: headers["x-content-type-options"],
    });
  });
  page.on("requestfailed", (r) => page.__responses.push({ url: r.url(), failed: r.failure()?.errorText }));
}
context.on("page", (p) => attachPage(p));

let sw = context.serviceWorkers().find((w) => w.url().startsWith("chrome-extension://"));
if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 20000 });
EXT = `chrome-extension://${new URL(sw.url()).host}`;
FAKE_FILES = makeFakeFiles(EXT);
results.env = { headless: !HEADED };

/** 生きている SW を返す（再起動していたら起こして取り直す）。 */
async function getSW(ctrlPage) {
  const w = context.serviceWorkers().find((x) => x.url().startsWith(EXT));
  if (w) return w;
  const ev = context.waitForEvent("serviceworker", { timeout: 15000 });
  await ctrlPage.evaluate(() => chrome.runtime.sendMessage({ type: "noop" }).catch(() => null));
  return ev;
}

// 先に偽物とトークンを入れてから拡張ページを開く
await installFakes(sw);
const ctrl = await context.newPage();
attachPage(ctrl, "ctrl(options)");
await ctrl.goto(`${EXT}/options/options.html`);

/** start_* を送り、開いたタブを返す。 */
async function startAndGetTab(message, label) {
  const pagePromise = context.waitForEvent("page", { timeout: 15000 }).catch(() => null);
  const res = await ctrl.evaluate((msg) => chrome.runtime.sendMessage(msg), message);
  if (!res?.ok) return { res, page: null };
  const page = await pagePromise;
  if (page) {
    page.__dwpLabel = label;
    await page.waitForLoadState("load", { timeout: 15000 }).catch(() => {});
  }
  return { res, page };
}

/** そのページで出た CSP 違反の記録。 */
function cspErrors(page) {
  return (page.__console ?? []).filter((c) => /Content Security Policy|Refused to/i.test(c.text));
}
/** そのページで出たコンソールの記録（拡張機能 ID は伏せる）。 */
function logsOf(page) {
  return (page.__console ?? []).map((c) => ({ ...c, url: maskExt(c.url), text: maskExt(c.text) }));
}
async function swDriveLog() {
  try {
    const w = await getSW(ctrl);
    return await w.evaluate(() => { const l = self.__driveLog ?? []; self.__driveLog = []; return l; });
  } catch (e) { return [`(log 取得失敗: ${e})`]; }
}
/** タブの中から自分自身の URL を取り直し、応答の見出しを見る（SW のキャッシュ経由で同じ見出しが返る）。 */
async function selfFetch(page) {
  return page.evaluate(async () => {
    const r = await fetch(location.href);
    return { status: r.status, csp: r.headers.get("content-security-policy"), nosniff: r.headers.get("x-content-type-options"), type: r.headers.get("content-type") };
  });
}

/**
 * 1 項目を走らせる。fn は { checks, ...詳細 } を返す。
 * 例外が出たとき・確認が 0 件のとき・1 件でも失敗したときは不合格。
 */
async function scenario(name, fn) {
  if (ONLY.length && !ONLY.includes(name)) return;
  const t0 = Date.now();
  try {
    const r = await fn();
    results[name] = { ...r, pass: r.checks.length > 0 && r.checks.every((c) => c.ok) };
  } catch (e) {
    results[name] = { checks: [], pass: false, error: maskExt(String(e?.stack ?? e)).slice(0, 800) };
  }
  results[name].ms = Date.now() - t0;
  const r = results[name];
  console.log(`== ${name} ${r.pass ? "合格" : "不合格"} (${r.ms}ms)`);
  for (const c of r.checks) console.log(`  ${c.ok ? "ok  " : "NG  "} ${c.name}${c.ok ? "" : ` → ${maskExt(JSON.stringify(c.actual))}`}`);
  if (r.error) console.log(`  例外: ${r.error}`);
}

let sessionForE = null;

// ---- A: デモ --------------------------------------------------------------
await scenario("A", async () => {
  const checks = [];
  const { res, page } = await startAndGetTab({ type: "start_demo" }, "A");
  check(checks, "start_demo が ok を返し、タブが開く", res?.ok && page, res);
  if (!page) return { checks, res };
  const frame = await poll(async () => page.frames().find((f) => f.url().includes("/sandbox.html")), 10000);
  const status = await poll(async () => {
    const f = page.frames().find((x) => x.url().includes("/sandbox.html"));
    const t = await f.evaluate(() => document.getElementById("js-status")?.textContent ?? null);
    return t && t.startsWith("JS 実行 OK") ? t : null;
  }, 10000);
  const f = page.frames().find((x) => x.url().includes("/sandbox.html"));
  const detail = f ? await f.evaluate(() => {
    const img = document.querySelector("img");
    return {
      origin: self.origin,
      jsStatus: document.getElementById("js-status")?.textContent,
      imgLoaded: img ? img.complete && img.naturalWidth > 0 : null,
      chromeStorage: typeof (globalThis.chrome && chrome.storage),
    };
  }) : null;
  const top = await page.evaluate(() => ({ url: location.href, frameSrc: document.getElementById("dwp-frame")?.getAttribute("src") }));
  await page.screenshot({ path: join(OUT, "A-demo.png") }).catch(() => {});

  check(checks, "サンドボックスの iframe がある", Boolean(frame), top.frameSrc);
  check(checks, "サンドボックスの中で app.js が動く（JS 実行 OK）", Boolean(status), detail?.jsStatus);
  check(checks, "サンドボックスは不透明オリジン（origin が null）", detail?.origin === "null", detail?.origin);
  check(checks, "サンドボックスから chrome.storage に届かない", detail?.chromeStorage === "undefined", detail?.chromeStorage);
  check(checks, "サブフォルダーの画像が表示される", detail?.imgLoaded === true, detail?.imgLoaded);
  return { checks, tabUrl: maskExt(top.url), detail, console: logsOf(page) };
});

// ---- B: 従来表示で JS が止まる ---------------------------------------------
await scenario("B", async () => {
  const checks = [];
  sw = await getSW(ctrl);
  await installFakes(sw);
  const { res, page } = await startAndGetTab({ type: "start_preview", fileId: "fB_index", parentId: "", fileName: "" }, "B");
  check(checks, "start_preview が ok を返し、タブが開く", res?.ok && page, res);
  if (!page) return { checks, res, driveLog: await swDriveLog() };
  await sleep(1500);
  const url = page.url();
  sessionForE = url.match(/\/preview\/([^/]+)\//)?.[1] ?? null;
  const dom = await page.evaluate(() => ({
    pwned: document.body.dataset.pwned ?? null,
    leak: document.body.dataset.leak ?? null,
    err: document.body.dataset.err ?? null,
    h1Color: getComputedStyle(document.querySelector("h1")).color,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    hasSandboxFrame: Boolean(document.getElementById("dwp-frame")),
  }));
  const nav = await selfFetch(page);
  // タブ内で main.js を fetch（destination=""）→ MIME が text/plain に置き換わっているか
  const mainFetch = await page.evaluate(async () => {
    const r = await fetch("./main.js");
    return { status: r.status, type: r.headers.get("content-type"), nosniff: r.headers.get("x-content-type-options") };
  });
  const scriptReqsInTab = page.__responses.filter((r) => /\/(main|classic)\.js$/.test(r.url));

  // 別の拡張ページ（options。CSP は script-src 'self'）から script / module / worker として読ませる → 403 のはず
  const base = url.replace(/[^/]*$/, "");
  const ctrlRespStart = ctrl.__responses.length;
  const fromExtPage = await ctrl.evaluate(async (base) => {
    const load = (src, type) => new Promise((resolve) => {
      const s = document.createElement("script");
      if (type) s.type = type;
      s.src = src;
      s.onload = () => resolve("load");
      s.onerror = () => resolve("error");
      document.head.appendChild(s);
      setTimeout(() => resolve("timeout"), 5000);
    });
    const classic = await load(base + "main.js");
    const mod = await load(base + "classic.js?m=1", "module");
    let worker = "n/a";
    try {
      worker = await new Promise((resolve) => {
        const w = new Worker(base + "main.js?w=1");
        w.onerror = () => resolve("error");
        setTimeout(() => resolve("timeout"), 4000);
      });
    } catch (e) { worker = "throw: " + String(e).slice(0, 120); }
    await new Promise((r) => setTimeout(r, 500));
    return { classic, module: mod, worker, pwnedOnOptions: document.body.dataset.pwned ?? null };
  }, base);
  await sleep(300);
  const ctrlScriptResps = ctrl.__responses.slice(ctrlRespStart).filter((r) => r.url.includes("/preview/") && r.status !== undefined);
  await page.screenshot({ path: join(OUT, "B-plain.png") }).catch(() => {});

  check(checks, "Drive の JS が実行されない（pwned・leak なし）", dom.pwned === null && dom.leak === null && dom.err === null, dom);
  check(checks, "タブの中の script 要求が 1 つも成功しない", scriptReqsInTab.every((r) => r.status !== 200), scriptReqsInTab.map((r) => ({ ...r, url: maskExt(r.url) })));
  check(checks, "CSS は当たる", dom.h1Color === "rgb(255, 0, 0)" && dom.bodyBg === "rgb(0, 128, 0)", dom);
  check(checks, "サンドボックスに入らず従来表示になる", dom.hasSandboxFrame === false, dom.hasSandboxFrame);
  check(checks, "応答の CSP が script-src 'none' で nosniff が付く", nav.csp === RAW_CSP && nav.nosniff === "nosniff", nav);
  check(checks, "JS の MIME は text/plain に置き換わる", mainFetch.type === "text/plain; charset=utf-8" && mainFetch.nosniff === "nosniff", mainFetch);
  check(checks, "別の拡張ページから script・module・worker として読ませても失敗する",
    fromExtPage.classic === "error" && fromExtPage.module === "error" && fromExtPage.worker === "error" && fromExtPage.pwnedOnOptions === null, fromExtPage);
  check(checks, "その要求に SW が 403 を返す", ctrlScriptResps.length > 0 && ctrlScriptResps.every((r) => r.status === 403),
    ctrlScriptResps.map((r) => ({ url: maskExt(r.url), status: r.status })));
  return { checks, tabUrl: maskExt(url), dom, nav, mainFetch, fromExtPage, console: logsOf(page), driveLog: await swDriveLog() };
});

// ---- C: Markdown + Mermaid ---------------------------------------------------
await scenario("C", async () => {
  const checks = [];
  sw = await getSW(ctrl);
  await installFakes(sw);
  const { res, page } = await startAndGetTab({ type: "start_preview", fileId: "fC_doc", parentId: "", fileName: "" }, "C");
  check(checks, "start_preview が ok を返し、タブが開く", res?.ok && page, res);
  if (!page) return { checks, res, driveLog: await swDriveLog() };
  // 描画途中の SVG を拾わないよう、A と B のラベルを持つ最終形になるまで待つ
  const svg = await poll(() => page.evaluate(() => {
    const pre = document.querySelector("pre.mermaid");
    const s = pre?.querySelector(":scope > svg");
    if (!s) return null;
    const labels = Array.from(s.querySelectorAll("g.node")).map((n) => n.textContent.trim());
    if (!(labels.includes("A") && labels.includes("B"))) return null;
    return {
      roledesc: s.getAttribute("aria-roledescription"),
      nodeLabels: labels,
      edges: s.querySelectorAll("path.flowchart-link, .edgePaths path").length,
      hasSyntaxError: /Syntax error/i.test(s.textContent),
    };
  }), 20000);
  const scriptSrcs = await page.evaluate(() => Array.from(document.querySelectorAll("script")).map((s) => s.src));
  const nav = await selfFetch(page);
  await sleep(500);
  const assetResps = page.__responses.filter((r) => r.url.includes("/assets/"));
  await page.screenshot({ path: join(OUT, "C-mermaid.png") }).catch(() => {});

  check(checks, "図が SVG として描画される（A・B のノード、構文エラーなし）", svg && !svg.hasSyntaxError && svg.edges >= 1, svg);
  check(checks, "読み込むランタイムは assets/mermaid/mermaid-runtime.js だけ",
    scriptSrcs.length === 1 && scriptSrcs[0] === `${EXT}/assets/mermaid/mermaid-runtime.js`, scriptSrcs.map(maskExt));
  check(checks, "assets/ の読み込みはすべて assets/mermaid/ から（ランタイムと塊）",
    assetResps.length >= 2 && assetResps.every((r) => r.url.startsWith(`${EXT}/assets/mermaid/`)), assetResps.map((r) => maskExt(r.url)));
  check(checks, "assets/mermaid/ の読み込みがすべて 200", assetResps.every((r) => r.status === 200),
    assetResps.filter((r) => r.status !== 200).map((r) => ({ ...r, url: maskExt(r.url) })));
  check(checks, "応答の CSP は script-src <拡張>/assets/mermaid/ だけを許可する", maskExt(nav.csp) === MERMAID_CSP && nav.nosniff === "nosniff", { ...nav, csp: maskExt(nav.csp) });
  check(checks, "CSP 違反が出ない", cspErrors(page).length === 0, cspErrors(page).map((c) => maskExt(c.text)));
  check(checks, "ページのエラーと描画失敗のログが出ない",
    !logsOf(page).some((c) => c.type === "pageerror" || c.text.includes("[mermaid] render failed")), logsOf(page));
  return {
    checks, tabUrl: maskExt(page.url()), svg, scriptSrcs: scriptSrcs.map(maskExt), nav: { ...nav, csp: maskExt(nav.csp) },
    assetResponses: { count: assetResps.length, sample: assetResps.slice(0, 3).map((r) => maskExt(r.url)) },
    console: logsOf(page), driveLog: await swDriveLog(),
  };
});

// ---- D: Markdown の生 HTML ---------------------------------------------------
await scenario("D", async () => {
  const checks = [];
  const out = {};
  for (const [key, fileId] of [["plain", "fD_evil"], ["withMermaid", "fD_evil2"]]) {
    sw = await getSW(ctrl);
    await installFakes(sw);
    const label = `D-${key}`;
    const { res, page } = await startAndGetTab({ type: "start_preview", fileId, parentId: "", fileName: "" }, label);
    check(checks, `${key}: start_preview が ok を返し、タブが開く`, res?.ok && page, res);
    if (!page) { out[key] = { res, opened: false }; continue; }
    if (key === "withMermaid") {
      await poll(() => page.evaluate(() => Boolean(document.querySelector("pre.mermaid svg"))), 20000);
    }
    await sleep(1500);
    const dom = await page.evaluate(() => ({
      pwned: document.body.dataset.pwned ?? null,
      inline: document.body.dataset.inline ?? null,
      leak: document.body.dataset.leak ?? null,
      scriptsInDom: Array.from(document.querySelectorAll("script")).map((s) => s.getAttribute("src") ?? "(inline)"),
      imgX: Boolean(document.querySelector('img[src="x"]')),
      mermaidSvg: Boolean(document.querySelector("pre.mermaid svg")),
    }));
    const nav = await selfFetch(page);
    const evilReq = page.__responses.filter((r) => /evil\.js/.test(r.url));
    const hostReq = page.__responses.filter((r) => r.url.endsWith("/assets/preview-host.js"));
    const errors = cspErrors(page);

    check(checks, `${key}: <script src>・インライン <script>・onerror が実行されない`,
      dom.pwned === null && dom.inline === null && dom.leak === null, dom);
    check(checks, `${key}: 生 HTML の <script> と <img onerror> は DOM に残る（検査の前提）`,
      dom.scriptsInDom.includes("./evil.js") && dom.scriptsInDom.includes("(inline)") && dom.imgX, dom.scriptsInDom.map(maskExt));
    check(checks, `${key}: evil.js の読み込みが成功しない`, evilReq.every((r) => r.status !== 200), evilReq.map((r) => ({ ...r, url: maskExt(r.url) })));
    if (key === "plain") {
      check(checks, "plain: 応答の CSP が script-src 'none'", nav.csp === RAW_CSP && nav.nosniff === "nosniff", nav);
    } else {
      check(checks, "withMermaid: 応答の CSP は assets/mermaid/ だけを許可する", maskExt(nav.csp) === MERMAID_CSP && nav.nosniff === "nosniff", { ...nav, csp: maskExt(nav.csp) });
      check(checks, "withMermaid: 図は描画される", dom.mermaidSvg === true, dom.mermaidSvg);
      check(checks, "withMermaid: assets/preview-host.js の <script> が DOM にある（検査の前提）",
        dom.scriptsInDom.includes(`${EXT}/assets/preview-host.js`), dom.scriptsInDom.map(maskExt));
      check(checks, "withMermaid: assets/preview-host.js は読み込まれない（200 の応答がない）",
        hostReq.every((r) => r.status !== 200), hostReq.map((r) => ({ ...r, url: maskExt(r.url) })));
      check(checks, "withMermaid: assets/preview-host.js が CSP で止められる",
        errors.some((c) => c.text.includes("/assets/preview-host.js")), errors.map((c) => maskExt(c.text)));
    }
    out[key] = { tabUrl: maskExt(page.url()), dom: { ...dom, scriptsInDom: dom.scriptsInDom.map(maskExt) }, nav: { ...nav, csp: maskExt(nav.csp) }, cspErrors: errors.map((c) => maskExt(c.text)) };
  }
  out.driveLog = await swDriveLog();
  return { checks, ...out };
});

// ---- E: エラーページの HTML エスケープ --------------------------------------
await scenario("E", async () => {
  const checks = [];
  check(checks, "B のセッション ID がある（前提）", Boolean(sessionForE), sessionForE);
  if (!sessionForE) return { checks };
  sw = await getSW(ctrl);
  await installFakes(sw);
  const page = await context.newPage();
  attachPage(page, "E");
  const target = `${EXT}/preview/${sessionForE}/%3Cb%3Einjected%3C%2Fb%3E.html`;
  const resp = await page.goto(target, { timeout: 15000 }).catch((e) => ({ err: String(e) }));
  const dom = await page.evaluate(() => ({
    bCount: document.querySelectorAll("b").length,
    p: document.querySelector("p")?.textContent,
    hasLiteral: document.body.textContent.includes("<b>injected</b>"),
  }));
  let headers = null;
  if (resp && !resp.err) {
    const h = await resp.allHeaders();
    headers = { status: resp.status(), csp: h["content-security-policy"], nosniff: h["x-content-type-options"], type: h["content-type"] };
  }
  // 存在しないセッション ID でも確認
  const page2 = await context.newPage();
  attachPage(page2, "E2");
  const resp2 = await page2.goto(`${EXT}/preview/nosuch%3Cimg%3E/%3Cb%3Ex%3C%2Fb%3E.html`, { timeout: 15000 }).catch(() => null);
  const dom2 = await page2.evaluate(() => ({ bCount: document.querySelectorAll("b,img").length, p: document.querySelector("p")?.textContent }));
  await page.screenshot({ path: join(OUT, "E-error.png") }).catch(() => {});

  check(checks, "404 で、CSP・nosniff・text/html が付く",
    headers?.status === 404 && headers.csp === ERROR_CSP && headers.nosniff === "nosniff" && headers.type === "text/html; charset=utf-8", headers);
  check(checks, "注入した <b> は要素にならず文字として表示される", dom.bCount === 0 && dom.hasLiteral, dom);
  check(checks, "存在しないセッションでも 404 で、<b>・<img> は要素にならない", resp2?.status() === 404 && dom2.bCount === 0, { status: resp2?.status(), dom: dom2 });
  return { checks, headers, dom, noSession: { status: resp2?.status(), dom: dom2 }, driveLog: await swDriveLog() };
});

// ---- F: 自己完結 HTML はサンドボックスで JS が動く ----------------------------
await scenario("F", async () => {
  const checks = [];
  sw = await getSW(ctrl);
  await installFakes(sw);
  const { res, page } = await startAndGetTab({ type: "start_preview", fileId: "fF_self", parentId: "", fileName: "" }, "F");
  check(checks, "start_preview が ok を返し、タブが開く", res?.ok && page, res);
  if (!page) return { checks, res, driveLog: await swDriveLog() };
  const outText = await poll(async () => {
    const f = page.frames().find((x) => x.url().includes("/sandbox.html"));
    const t = await f.evaluate(() => document.getElementById("out")?.textContent ?? null);
    return t && t !== "not run" ? t : null;
  }, 10000);
  const f = page.frames().find((x) => x.url().includes("/sandbox.html"));
  let detail = null;
  if (f) {
    await f.click("#btn").catch(() => {});
    detail = await f.evaluate(() => ({
      origin: self.origin,
      out: document.getElementById("out")?.textContent,
      outColor: getComputedStyle(document.getElementById("out")).color,
      btn: document.getElementById("btn")?.textContent,
      chromeRuntimeId: globalThis.chrome?.runtime?.id ?? null,
      chromeStorage: typeof (globalThis.chrome && chrome.storage),
    }));
  }
  const topDom = await page.evaluate(() => ({ hasFrame: Boolean(document.getElementById("dwp-frame")), ranOnTop: document.body.dataset.ran ?? null }));
  await page.screenshot({ path: join(OUT, "F-self.png") }).catch(() => {});

  check(checks, "インライン JS がサンドボックスで動く", outText === "inline JS ran: 3", outText);
  check(checks, "onclick が動く", detail?.btn === "clicked", detail?.btn);
  check(checks, "インラインの <style> が当たる", detail?.outColor === "rgb(0, 0, 255)", detail?.outColor);
  check(checks, "サンドボックスは不透明オリジンで、chrome.runtime・chrome.storage に届かない",
    detail?.origin === "null" && detail.chromeRuntimeId === null && detail.chromeStorage === "undefined", detail);
  check(checks, "ホストページ（拡張オリジン）では Drive の JS が動かない", topDom.hasFrame && topDom.ranOnTop === null, topDom);
  return { checks, tabUrl: maskExt(page.url()), outText, detail, topDom, console: logsOf(page), driveLog: await swDriveLog() };
});

// ---- 偽の認証 ---------------------------------------------------------------
// mode:
//   match    … 400ms 後に正しい state でトークンを返す（同時に 2 本目が来たら Chrome と同じく拒否）
//   mismatch … state を変えて返す（トークンを保存してはいけない）
//   busy     … 常に「別のフローが進行中」の lastError で失敗する
//   deny     … 常に「利用者が許可しなかった」の lastError で失敗する（同意画面を閉じた場合）
async function installFakeAuth(sw, mode) {
  return sw.evaluate(async ({ mode, busyMessage }) => {
    const ext = chrome.runtime.id;
    self.__authStats = { mode, calls: 0, active: 0, maxActive: 0, concurrentRejected: 0, calls_detail: [] };
    const withLastError = (message, fn) => {
      const desc = Object.getOwnPropertyDescriptor(chrome.runtime, "lastError");
      try {
        Object.defineProperty(chrome.runtime, "lastError", { value: { message }, configurable: true });
      } catch (e) {
        self.__authStats.lastErrorPatchFailed = String(e);
      }
      try { fn(); } finally {
        try {
          if (desc) Object.defineProperty(chrome.runtime, "lastError", desc);
          else delete chrome.runtime.lastError;
        } catch {}
      }
    };
    const fake = function (details, callback) {
      const st = self.__authStats;
      st.calls++;
      const u = new URL(details.url);
      const state = u.searchParams.get("state");
      st.calls_detail.push({ interactive: details.interactive, prompt: u.searchParams.get("prompt"), stateLen: state ? state.length : 0 });
      if (mode === "deny") {
        setTimeout(() => withLastError("The user did not approve access.", () => callback(undefined)), 10);
        return;
      }
      if (st.active > 0 || mode === "busy") {
        st.concurrentRejected++;
        setTimeout(() => withLastError(busyMessage, () => callback(undefined)), 10);
        return;
      }
      st.active++;
      st.maxActive = Math.max(st.maxActive, st.active);
      setTimeout(() => {
        st.active--;
        const s = mode === "mismatch" ? `${state}x` : state;
        callback(`https://${ext}.chromiumapp.org/#access_token=fake2&expires_in=3600&state=${s}`);
      }, 400);
    };
    let how = "assign";
    try { chrome.identity.launchWebAuthFlow = fake; } catch (e) { how = "assign-threw:" + e; }
    if (chrome.identity.launchWebAuthFlow !== fake) {
      try {
        Object.defineProperty(chrome.identity, "launchWebAuthFlow", { value: fake, configurable: true, writable: true });
        how = "defineProperty";
      } catch (e) { how += " / define-threw:" + e; }
    }
    if (chrome.identity.launchWebAuthFlow !== fake) {
      try {
        const real = chrome.identity;
        const proxy = new Proxy(real, { get: (t, p) => (p === "launchWebAuthFlow" ? fake : Reflect.get(t, p)) });
        Object.defineProperty(chrome, "identity", { value: proxy, configurable: true });
        how = "proxy-identity";
      } catch (e) { how += " / proxy-threw:" + e; }
    }
    // lastError の差し替えが効くかを事前に確かめる
    let lastErrorPatchable = false;
    withLastError("probe", () => { lastErrorPatchable = chrome.runtime.lastError?.message === "probe"; });
    const after = chrome.runtime.lastError;
    await chrome.storage.session.remove("dwp_oauth_token");
    return { replaced: chrome.identity.launchWebAuthFlow === fake, how, lastErrorPatchable, lastErrorRestored: after === undefined };
  }, { mode, busyMessage: AUTH_FLOW_BUSY });
}

// ---- G: 認証の single-flight と state 照合 ----------------------------------
await scenario("G", async () => {
  const checks = [];
  const out = {};
  for (const mode of ["match", "mismatch"]) {
    sw = await getSW(ctrl);
    await installFakes(sw, { withToken: false });
    const inst = await installFakeAuth(sw, mode);
    check(checks, `${mode}: 偽の認証に差し替えられる（前提）`, inst.replaced && inst.lastErrorPatchable && inst.lastErrorRestored, inst);
    if (!inst.replaced) { out[mode] = { inst }; continue; }
    const pagesBefore = context.pages().length;
    const responses = await ctrl.evaluate(async () => {
      const send = (m) => chrome.runtime.sendMessage(m).catch((e) => ({ thrown: String(e) }));
      const p = { type: "start_preview", fileId: "fF_self", parentId: "", fileName: "" };
      const a = { type: "get_auth_state" };
      return Promise.all([send(p), send(p), send(a), send(a), send(a)]);
    });
    await sleep(1500);
    const w = await getSW(ctrl);
    const after = await w.evaluate(async () => ({
      stats: self.__authStats ?? null,
      token: (await chrome.storage.session.get("dwp_oauth_token")).dwp_oauth_token ?? null,
    }));
    const token = after.token ? { accessToken: after.token.accessToken } : null;
    const st = after.stats;
    check(checks, `${mode}: SW が途中で再起動していない（前提）`, st !== null, st);
    if (mode === "match") {
      check(checks, "match: プレビュー開始 2 本が ok", responses[0]?.ok === true && responses[1]?.ok === true, responses.slice(0, 2));
      check(checks, "match: 状態確認 3 本が signedIn: true", responses.slice(2).every((r) => r?.signedIn === true), responses.slice(2));
      check(checks, "match: 認証フローは 1 回だけ（同時実行は最大 1）", st?.calls === 1 && st.maxActive === 1 && st.concurrentRejected === 0, st);
      check(checks, "match: トークンが保存される", token?.accessToken === "fake2", token);
    } else {
      check(checks, "mismatch: プレビュー開始 2 本が失敗する", responses[0]?.ok === false && responses[1]?.ok === false, responses.slice(0, 2));
      check(checks, "mismatch: 状態確認 3 本が signedIn: false", responses.slice(2).every((r) => r?.signedIn === false), responses.slice(2));
      check(checks, "mismatch: 同時実行は最大 1", st?.maxActive <= 1 && st.concurrentRejected === 0, st);
      check(checks, "mismatch: state が違う応答ではトークンを保存しない", token === null, token);
    }
    out[mode] = { inst, responses, stats: st, token, newTabs: context.pages().length - pagesBefore };
  }
  // 偽物の自己確認: SW の中で直接 2 本同時に呼ぶと、2 本目は「別のフロー進行中」で弾かれるか
  {
    sw = await getSW(ctrl);
    await installFakeAuth(sw, "match");
    out.instrumentCheck = await sw.evaluate(async () => {
      const call = () => new Promise((resolve) => {
        chrome.identity.launchWebAuthFlow({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc", interactive: false }, (u) => {
          resolve({ url: u ? "(url)" : null, lastError: chrome.runtime.lastError?.message ?? null });
        });
      });
      return Promise.all([call(), call()]);
    });
    check(checks, "偽の認証は Chrome と同じく 2 本目を「別のフロー進行中」で拒む（前提）",
      out.instrumentCheck[0]?.url === "(url)" && out.instrumentCheck[1]?.lastError === AUTH_FLOW_BUSY, out.instrumentCheck);
  }
  // 「別のフロー進行中」エラーの文言の置き換え（常に lastError を返す偽物）
  {
    sw = await getSW(ctrl);
    await installFakes(sw, { withToken: false });
    await installFakeAuth(sw, "busy");
    const responses = await ctrl.evaluate(async () => {
      const send = (m) => chrome.runtime.sendMessage(m).catch((e) => ({ thrown: String(e) }));
      return Promise.all([send({ type: "start_preview", fileId: "fF_self", parentId: "", fileName: "" }), send({ type: "sign_in" })]);
    });
    const w = await getSW(ctrl);
    const token = await w.evaluate(async () => (await chrome.storage.session.get("dwp_oauth_token")).dwp_oauth_token ?? null);
    check(checks, "busy: プレビュー開始の失敗が日本語の案内になる",
      responses[0]?.ok === false && String(responses[0]?.error).includes(AUTH_FLOW_BUSY_JA), responses[0]);
    check(checks, "busy: sign_in が signedIn: false と日本語の案内を返す",
      responses[1]?.signedIn === false && String(responses[1]?.error).includes(AUTH_FLOW_BUSY_JA), responses[1]);
    check(checks, "busy: トークンは保存されない", token === null, token);
    out.busy = { responses };
  }
  out.driveLog = await swDriveLog();
  return { checks, ...out };
});

// ---- H: popup でサインインに失敗したときの表示 ---------------------------------
await scenario("H", async () => {
  const checks = [];
  const out = {};
  for (const mode of ["deny", "busy"]) {
    sw = await getSW(ctrl);
    await installFakes(sw, { withToken: false });
    const inst = await installFakeAuth(sw, mode);
    check(checks, `${mode}: 偽の認証に差し替えられる（前提）`, inst.replaced && inst.lastErrorPatchable, inst);
    // popup をタブとして開く（chrome.runtime.sendMessage は拡張のタブからも同じように届く）
    const popup = await context.newPage();
    attachPage(popup, `H-${mode}`);
    await popup.goto(`${EXT}/popup/popup.html`);
    const statusText = () => popup.evaluate(() => document.getElementById("status")?.textContent ?? "");
    // 最初の状態確認（非対話の取得）が終わるまで待つ。偽の認証は失敗するので未サインインになる
    const initial = await poll(async () => {
      const t = await statusText();
      return t && t !== "認証状態を確認中…" ? t : null;
    }, 10000);
    check(checks, `${mode}: 最初の状態は「未サインイン」`, initial === "未サインイン", initial);
    await popup.click("#signin");
    const failed = await poll(async () => {
      const t = await statusText();
      return t.startsWith(SIGN_IN_FAILED_PREFIX) ? t : null;
    }, 10000);
    const button = await popup.evaluate(() => {
      const b = document.getElementById("signin");
      return { display: b.style.display, disabled: b.disabled };
    });
    const finalText = failed ?? await statusText();
    await popup.screenshot({ path: join(OUT, `H-${mode}.png`) }).catch(() => {});
    check(checks, `${mode}: 状態欄が「${SIGN_IN_FAILED_PREFIX}」で始まる`, Boolean(failed), finalText);
    if (mode === "deny") {
      check(checks, "deny: 失敗の理由（偽の認証のエラー文）が状態欄に入る", finalText.includes("The user did not approve access."), finalText);
    } else {
      check(checks, "busy: 「別のフロー進行中」は日本語の案内に置き換わる", finalText.includes(AUTH_FLOW_BUSY_JA) && !finalText.includes(AUTH_FLOW_BUSY), finalText);
    }
    check(checks, `${mode}: サインインのボタンをもう一度押せる`, button.display === "block" && button.disabled === false, button);
    out[mode] = { inst, initial, statusText: finalText, button, console: logsOf(popup) };
    await popup.close();
  }
  return { checks, ...out };
});

clearTimeout(globalTimer);
const exitCode = finish();
await closeAll();
process.exit(exitCode);
