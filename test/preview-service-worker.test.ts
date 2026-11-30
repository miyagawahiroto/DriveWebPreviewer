import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ensureToken, getToken, isSignedIn } from "../src/lib/auth.js";
import * as cache from "../src/lib/cache.js";
import { DriveAuthError, DriveForbiddenError, DriveServerError, getMediaRaw } from "../src/lib/drive-api.js";
import { hasRelativeSubresource } from "../src/lib/html-analyze.js";
import * as pathResolver from "../src/lib/path-resolver.js";
import type { AuthStateResponse } from "../src/types/message.js";
import type { PreviewSession } from "../src/types/preview.js";

vi.mock("../src/lib/cache.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/cache.js")>(),
  match: vi.fn(),
  put: vi.fn(),
}));
vi.mock("../src/lib/path-resolver.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/path-resolver.js")>(),
  resolve: vi.fn(),
}));
vi.mock("../src/lib/drive-api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/drive-api.js")>(),
  getMediaRaw: vi.fn(),
}));
vi.mock("../src/lib/auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/auth.js")>(),
  getToken: vi.fn(),
  ensureToken: vi.fn(),
  isSignedIn: vi.fn(),
}));

const EXTENSION_URL = "chrome-extension://abc/";
const RAW_CSP = "script-src 'none'; object-src 'none'; base-uri 'self'";
const ERROR_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const SANDBOX_HOST_CSP = `script-src ${EXTENSION_URL}assets/preview-host.js; object-src 'none'; base-uri 'none'`;
const MERMAID_MARKDOWN_CSP = `script-src ${EXTENSION_URL}assets/mermaid/; object-src 'none'; base-uri 'self'`;
/** ログに出てはいけない値（err.message・パス・ファイル ID）に共通して含める目印。 */
const SECRET = "SECRET";

type PreviewRequest = Pick<Request, "url" | "destination" | "headers" | "mode">;
interface PreviewFetchEvent {
  request: PreviewRequest;
  respondWith(response: Promise<Response>): void;
}
type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

const addEventListener = vi.fn<(type: string, handler: (event: PreviewFetchEvent) => void) => void>();
const addMessageListener = vi.fn<(listener: MessageListener) => void>();
const loadSession = vi.fn();

function setSource(source: PreviewSession["source"]): void {
  const session: PreviewSession = {
    sessionId: "id",
    source,
    rootFolderId: source === "demo" ? "__demo__" : "folder",
    entryFileName: "index.html",
    createdAt: 0,
  };
  loadSession.mockResolvedValue({ "session:id": session });
}

function requestPreview(path: string, options: Partial<Omit<PreviewRequest, "url">> = {}): Promise<Response> {
  const request: PreviewRequest = {
    url: `${EXTENSION_URL}preview/id/${path}`,
    destination: "document",
    headers: new Headers(),
    mode: "navigate",
    ...options,
  };
  const respondWith = vi.fn<PreviewFetchEvent["respondWith"]>();
  const [, handler] = addEventListener.mock.calls[0];
  handler({ request, respondWith });
  expect(respondWith).toHaveBeenCalledOnce();
  return respondWith.mock.calls[0][0];
}

function expectSecurityHeaders(response: Response, csp: string): void {
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Content-Security-Policy")).toBe(csp);
}

/** console の呼び出し引数をまとめて文字列にする（出てはいけない値が無いかを調べる）。 */
function loggedText(spy: MockInstance): string {
  return JSON.stringify(spy.mock.calls);
}

/** service-worker.ts が登録したメッセージリスナーを直接呼び、応答を受け取る。 */
function sendMessage(message: unknown): Promise<unknown> {
  expect(addMessageListener).toHaveBeenCalledOnce();
  const [listener] = addMessageListener.mock.calls[0];
  return new Promise((resolve) => {
    // 非同期で応答するため true を返す（sendResponse を保持させる）
    expect(listener(message, {}, resolve)).toBe(true);
  });
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("self", { addEventListener });
  vi.stubGlobal("chrome", {
    runtime: {
      getURL: (path: string) => EXTENSION_URL + path,
      onMessage: { addListener: addMessageListener },
    },
    storage: { session: { get: loadSession } },
  });
  setSource("demo");
  vi.mocked(cache.match).mockResolvedValue(null);
  await import("../src/background/service-worker.js");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Service Worker のプレビュー応答", () => {
  it("スクリプト要求はセッション・キャッシュ・Drive の参照より先に拒否する", async () => {
    vi.mocked(cache.match).mockResolvedValue(new Response("キャッシュ済み"));
    const response = await requestPreview("app.js", { destination: "script", mode: "no-cors" });

    expect(response.status).toBe(403);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expectSecurityHeaders(response, ERROR_CSP);
    expect(loadSession).not.toHaveBeenCalled();
    expect(cache.match).not.toHaveBeenCalled();
    expect(pathResolver.resolve).not.toHaveBeenCalled();
  });

  it("デモのナビゲーションをインライン化し、サンドボックスのホストページを返す", async () => {
    const response = await requestPreview("index.html");
    const hostScript = `${EXTENSION_URL}assets/preview-host.js`;
    expect(response.status).toBe(200);
    expectSecurityHeaders(response, `script-src ${hostScript}; object-src 'none'; base-uri 'none'`);
    const host = await response.text();
    expect(host).toContain(`<iframe id="dwp-frame" src="${EXTENSION_URL}sandbox.html">`);
    expect(host).toContain(`<script type="module" src="${hostScript}">`);
    const payload = host.match(/<script type="application\/json" id="dwp-doc">([^<]*)<\/script>/)?.[1];
    expect(payload).toBeDefined();
    const html: string = JSON.parse(payload!);
    expect(hasRelativeSubresource(html)).toBe(false);
    expect(html).toContain("<style>:root");
    expect(html).toMatch(/src=["']data:image\/svg\+xml;base64,/);
    expect(html).toContain('<script>document.addEventListener("DOMContentLoaded"');
    expect(html).toContain('el.textContent = "JS 実行 OK');
    expect(getMediaRaw).not.toHaveBeenCalled();
  });

  it("旧キャッシュを使わず、デモの JS を直接開くとソースを返す", async () => {
    vi.mocked(cache.match).mockResolvedValue(new Response("旧キャッシュ", {
      headers: { "Content-Type": "text/javascript" },
    }));
    const response = await requestPreview("app.js");

    expectSecurityHeaders(response, RAW_CSP);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toContain('document.getElementById("js-status")');
  });

  it("存在しないパスを HTML エスケープしてエラーページに表示する", async () => {
    const missingPath = "<b>存在しない</b>\"'&";
    const response = await requestPreview(encodeURIComponent(missingPath));
    expect(response.status).toBe(404);
    expectSecurityHeaders(response, ERROR_CSP);
    const html = await response.text();
    expect(html).toContain("&lt;b&gt;存在しない&lt;/b&gt;&quot;&#39;&amp;");
    expect(html).not.toContain(missingPath);
  });

  it("相対参照を解消できない HTML は JS を禁止し、同じ見出しでキャッシュする", async () => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "text/html" });
    const source = '<script type="module" src="app.js"></script>';
    vi.mocked(getMediaRaw).mockResolvedValue(new Response(source));

    const response = await requestPreview("index.html");
    expectSecurityHeaders(response, RAW_CSP);
    expect(await response.text()).toBe(source);
    expect(cache.put).toHaveBeenCalledOnce();
    expectSecurityHeaders(vi.mocked(cache.put).mock.calls[0][2], RAW_CSP);
  });

  it("Range 応答に防御用の見出しと範囲情報を付ける", async () => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "image/svg+xml" });
    vi.mocked(getMediaRaw).mockResolvedValue(new Response("<svg", {
      status: 206,
      headers: { "Content-Range": "bytes 0-3/11", "Content-Length": "4" },
    }));
    const response = await requestPreview("image.svg", { headers: new Headers({ Range: "bytes=0-3" }) });

    expect(response.status).toBe(206);
    expectSecurityHeaders(response, RAW_CSP);
    expect(response.headers.get("Content-Range")).toBe("bytes 0-3/11");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("大きな HTML はストリーミングで返し、JS を禁止する", async () => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "text/html" });
    const upstream = new Response("<p>本文</p>", {
      headers: { "Content-Length": String(cache.LARGE_FILE_THRESHOLD + 1) },
    });
    vi.mocked(getMediaRaw).mockResolvedValue(upstream);
    const response = await requestPreview("index.html");

    expectSecurityHeaders(response, RAW_CSP);
    expect(response.body).toBe(upstream.body);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it.each([
    ['<pre class="mermaid">本文</pre>', RAW_CSP],
    ["```mermaid\nflowchart TD\nA-->B\n```", MERMAID_MARKDOWN_CSP],
  ])("Markdown の変換結果に対応する CSP を付ける（%j）", async (markdown, csp) => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "text/plain" });
    vi.mocked(getMediaRaw).mockResolvedValue(new Response(markdown));
    const response = await requestPreview("readme.md");

    expect(response.status).toBe(200);
    expectSecurityHeaders(response, csp);
    expectSecurityHeaders(vi.mocked(cache.put).mock.calls[0][2], csp);
  });

  it("Mermaid 入り Markdown の CSP は assets/mermaid/ だけを許し、assets/ 全体を許さない", async () => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "text/plain" });
    vi.mocked(getMediaRaw).mockResolvedValue(new Response("```mermaid\nflowchart TD\nA-->B\n```"));
    const response = await requestPreview("readme.md");

    const csp = response.headers.get("Content-Security-Policy") ?? "";
    const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src "));
    // 許可先は assets/mermaid/ の 1 つだけ
    expect(scriptSrc?.split(/\s+/).slice(1)).toEqual([`${EXTENSION_URL}assets/mermaid/`]);
    expect(csp).not.toContain(`${EXTENSION_URL}assets/ `);
    expect(csp).not.toContain(`${EXTENSION_URL}assets/;`);
    // CSP のパスの照合は前方一致。assets/ 直下の preview-host.js はこの許可先に入らない
    const allowed = `${EXTENSION_URL}assets/mermaid/`;
    expect(`${EXTENSION_URL}assets/preview-host.js`.startsWith(allowed)).toBe(false);
    // 読み込むランタイムは許可先の中にある
    const html = await response.text();
    expect(html).toContain(`<script type="module" src="${EXTENSION_URL}assets/mermaid/mermaid-runtime.js">`);
  });

  it("Content-Length が閾値ちょうどの HTML は、バッファしてサンドボックスで表示する", async () => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "text/html" });
    const upstream = new Response("<p>本文</p>", {
      headers: { "Content-Length": String(cache.LARGE_FILE_THRESHOLD) },
    });
    vi.mocked(getMediaRaw).mockResolvedValue(upstream);
    const response = await requestPreview("index.html");

    expectSecurityHeaders(response, SANDBOX_HOST_CSP);
    expect(response.body).not.toBe(upstream.body);
    expect(await response.text()).toContain('<iframe id="dwp-frame"');
    expect(cache.put).toHaveBeenCalledOnce();
  });

  it("Content-Length が閾値ちょうどのファイルは、ストリーミングせずにバッファしてキャッシュする", async () => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "image/png" });
    const upstream = new Response("png", {
      headers: { "Content-Length": String(cache.LARGE_FILE_THRESHOLD) },
    });
    vi.mocked(getMediaRaw).mockResolvedValue(upstream);
    const response = await requestPreview("image.png", { destination: "image", mode: "no-cors" });

    expect(response.status).toBe(200);
    expectSecurityHeaders(response, RAW_CSP);
    expect(response.body).not.toBe(upstream.body);
    expect(await response.text()).toBe("png");
    expect(cache.put).toHaveBeenCalledOnce();
  });

  it.each<RequestDestination>(["worker", "sharedworker", "audioworklet"])("%s の要求も 403 で拒否する", async (destination) => {
    const response = await requestPreview("worker.js", { destination, mode: "same-origin" });

    expect(response.status).toBe(403);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expectSecurityHeaders(response, ERROR_CSP);
    expect(loadSession).not.toHaveBeenCalled();
    expect(cache.match).not.toHaveBeenCalled();
  });

  it("パーセント符号化が壊れた URL には 404 を返す", async () => {
    const response = await requestPreview("%E0%A4%A");

    expect(response.status).toBe(404);
    expectSecurityHeaders(response, ERROR_CSP);
    expect(await response.text()).toContain("不正なプレビュー URL です。");
    expect(loadSession).not.toHaveBeenCalled();
  });

  it("防御用の見出しが付いたキャッシュは、そのまま返して Drive を呼ばない", async () => {
    setSource("drive");
    const cached = new Response("body { color: red }", {
      headers: {
        "Content-Type": "text/css; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": RAW_CSP,
      },
    });
    vi.mocked(cache.match).mockResolvedValue(cached);
    const response = await requestPreview("style.css", { destination: "style", mode: "no-cors" });

    expect(response).toBe(cached);
    expect(cache.match).toHaveBeenCalledWith("id", "style.css");
    expect(pathResolver.resolve).not.toHaveBeenCalled();
    expect(getMediaRaw).not.toHaveBeenCalled();
  });

  it("CSP が無いキャッシュは使わず、Drive から取得し直す", async () => {
    setSource("drive");
    vi.mocked(cache.match).mockResolvedValue(new Response("旧キャッシュ", {
      headers: { "X-Content-Type-Options": "nosniff" },
    }));
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "text/css" });
    vi.mocked(getMediaRaw).mockResolvedValue(new Response("body {}"));
    const response = await requestPreview("style.css", { destination: "style", mode: "no-cors" });

    expectSecurityHeaders(response, RAW_CSP);
    expect(await response.text()).toBe("body {}");
    expect(getMediaRaw).toHaveBeenCalledOnce();
  });
});

describe("Service Worker のエラーページとログ", () => {
  const secretMessage = `<b>${SECRET}.html</b> "引用" 'x' & y`;
  const escapedMessage = `&lt;b&gt;${SECRET}.html&lt;/b&gt; &quot;引用&quot; &#39;x&#39; &amp; y`;

  it.each([
    [401, "DriveAuthError", (message: string) => new DriveAuthError(message)],
    [403, "DriveForbiddenError", (message: string) => new DriveForbiddenError(message)],
    [502, "DriveServerError", (message: string) => new DriveServerError(message)],
    [502, "Error", (message: string) => new Error(message)],
  ])("%i のエラーページで detail をエスケープし、防御用の見出しを付ける（%s）", async (status, name, makeError) => {
    setSource("drive");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: `${SECRET}-file-id`, mimeType: "text/html" });
    vi.mocked(getMediaRaw).mockRejectedValue(makeError(secretMessage));
    const response = await requestPreview(`${SECRET}-dir/page.html`);

    expect(response.status).toBe(status);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expectSecurityHeaders(response, ERROR_CSP);
    const html = await response.text();
    expect(html).toContain(escapedMessage);
    expect(html).not.toContain(`<b>${SECRET}`);
    expect(html).not.toContain('"引用"');

    // ログには理由の区分・状態コード・クラス名だけを出す（Drive の例外は name に自分のクラス名を持つ）
    expect(error).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith("[preview] failed", {
      reason: "request_failed",
      status,
      errorName: name,
    });
    expect(loggedText(error)).not.toContain(SECRET);
  });

  it("相対参照が残って従来表示にしたときは、理由の区分だけをログに出す", async () => {
    setSource("drive");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: `${SECRET}-file-id`, mimeType: "text/html" });
    const source = `<script type="module" src="${SECRET}.js"></script>`;
    vi.mocked(getMediaRaw).mockResolvedValue(new Response(source));
    const response = await requestPreview(`${SECRET}-dir/index.html`);

    expectSecurityHeaders(response, RAW_CSP);
    expect(await response.text()).toBe(source);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("[preview] fallback to plain", { reason: "unresolved_reference" });
    expect(loggedText(warn)).not.toContain(SECRET);
  });

  it("インライン化の例外で従来表示にしたときは、理由とクラス名だけをログに出す", async () => {
    setSource("drive");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: `${SECRET}-file-id`, mimeType: "text/html" });
    const source = `<link rel="stylesheet" href="${SECRET}.css"><p>本文</p>`;
    vi.mocked(getMediaRaw)
      .mockResolvedValueOnce(new Response(source))
      .mockRejectedValueOnce(new TypeError(`${SECRET} の取得に失敗しました`));
    const response = await requestPreview(`${SECRET}-dir/index.html`);

    expect(response.status).toBe(200);
    expectSecurityHeaders(response, RAW_CSP);
    expect(await response.text()).toBe(source);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("[preview] fallback to plain", {
      reason: "inline_error",
      errorName: "TypeError",
    });
    expect(loggedText(warn)).not.toContain(SECRET);
  });
});

describe("Service Worker のメッセージ処理", () => {
  it("sign_in は対話的に取得し、成功なら signedIn: true を返す", async () => {
    vi.mocked(getToken).mockResolvedValue(`${SECRET}-token`);
    const response = await sendMessage({ type: "sign_in" });

    expect(response).toEqual({ signedIn: true } satisfies AuthStateResponse);
    expect(getToken).toHaveBeenCalledOnce();
    expect(getToken).toHaveBeenCalledWith(true);
    expect(ensureToken).not.toHaveBeenCalled();
  });

  it("sign_in が失敗したら signedIn: false と理由を返す", async () => {
    vi.mocked(getToken).mockRejectedValue(new Error("サインイン画面が閉じられました"));
    const response = await sendMessage({ type: "sign_in" });

    expect(response).toEqual({
      signedIn: false,
      error: "サインイン画面が閉じられました",
    } satisfies AuthStateResponse);
    expect(getToken).toHaveBeenCalledWith(true);
  });

  it.each([true, false])("get_auth_state は signedIn: %s を返し、対話的な取得はしない", async (signedIn) => {
    vi.mocked(isSignedIn).mockResolvedValue(signedIn);
    const response = await sendMessage({ type: "get_auth_state" });

    expect(response).toEqual({ signedIn } satisfies AuthStateResponse);
    expect(isSignedIn).toHaveBeenCalledOnce();
    expect(getToken).not.toHaveBeenCalled();
    expect(ensureToken).not.toHaveBeenCalled();
  });

  it("知らない種別のメッセージには応答しない", () => {
    const [listener] = addMessageListener.mock.calls[0];
    const sendResponse = vi.fn();
    expect(listener({ type: "unknown" }, {}, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
  });
});
