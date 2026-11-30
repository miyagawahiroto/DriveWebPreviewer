import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cache from "../src/lib/cache.js";
import { getMediaRaw } from "../src/lib/drive-api.js";
import { hasRelativeSubresource } from "../src/lib/html-analyze.js";
import * as pathResolver from "../src/lib/path-resolver.js";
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

const EXTENSION_URL = "chrome-extension://abc/";
const RAW_CSP = "script-src 'none'; object-src 'none'; base-uri 'self'";
const ERROR_CSP = "default-src 'none'; style-src 'unsafe-inline'";

type PreviewRequest = Pick<Request, "url" | "destination" | "headers" | "mode">;
interface PreviewFetchEvent {
  request: PreviewRequest;
  respondWith(response: Promise<Response>): void;
}

const addEventListener = vi.fn<(type: string, handler: (event: PreviewFetchEvent) => void) => void>();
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

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("self", { addEventListener });
  vi.stubGlobal("chrome", {
    runtime: {
      getURL: (path: string) => EXTENSION_URL + path,
      onMessage: { addListener: vi.fn() },
    },
    storage: { session: { get: loadSession } },
  });
  setSource("demo");
  vi.mocked(cache.match).mockResolvedValue(null);
  await import("../src/background/service-worker.js");
});

afterEach(() => vi.unstubAllGlobals());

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
    ["```mermaid\nflowchart TD\nA-->B\n```", `script-src ${EXTENSION_URL}assets/; object-src 'none'; base-uri 'self'`],
  ])("Markdown の変換結果に対応する CSP を付ける（%j）", async (markdown, csp) => {
    setSource("drive");
    vi.mocked(pathResolver.resolve).mockResolvedValue({ fileId: "file", mimeType: "text/plain" });
    vi.mocked(getMediaRaw).mockResolvedValue(new Response(markdown));
    const response = await requestPreview("readme.md");

    expect(response.status).toBe(200);
    expectSecurityHeaders(response, csp);
    expectSecurityHeaders(vi.mocked(cache.put).mock.calls[0][2], csp);
  });
});
