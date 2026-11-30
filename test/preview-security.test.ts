import { describe, expect, it } from "vitest";
import {
  buildErrorCsp,
  buildMarkdownCsp,
  buildPreviewHeaders,
  buildRawPreviewCsp,
  buildSandboxHostCsp,
  escapeHtml,
  isScriptDestination,
  normalizePreviewContentType,
} from "../src/lib/preview-security.js";

describe("プレビュー要求の宛先", () => {
  it.each([
    "script", "worker", "sharedworker", "serviceworker",
    "audioworklet", "paintworklet", "sharedstorageworklet",
  ])("%s を拒否する", (destination) => {
    expect(isScriptDestination(destination)).toBe(true);
  });

  it.each(["document", "iframe", "style", "image", "font", "audio", "video", ""])(
    "%j を通す",
    (destination) => expect(isScriptDestination(destination)).toBe(false),
  );
});

describe("プレビュー応答の Content-Type", () => {
  it.each([
    "text/javascript", "application/javascript", "application/x-javascript",
    "application/ecmascript", "text/ecmascript", "text/jscript", "text/livescript",
    "text/javascript1.5", "application/x-ecmascript", "text/x-ecmascript", "text/x-javascript",
    "Text/JavaScript; charset=UTF-8", " APPLICATION/ECMASCRIPT ; version=1.5",
  ])("%s をプレーンテキストにする", (type) => {
    expect(normalizePreviewContentType(type)).toBe("text/plain; charset=utf-8");
  });

  it.each(["text/html; charset=utf-8", "image/svg+xml", "application/xml", "application/wasm"])(
    "%s を維持する",
    (type) => expect(normalizePreviewContentType(type)).toBe(type),
  );
});

describe("プレビュー応答のセキュリティ見出し", () => {
  it("直接配信と通常の Markdown のスクリプト実行を禁止する", () => {
    const csp = "script-src 'none'; object-src 'none'; base-uri 'self'";
    expect(buildRawPreviewCsp()).toBe(csp);
    expect(buildMarkdownCsp()).toBe(csp);
  });

  it("ホストページは指定されたスクリプトだけを許可する", () => {
    const url = "chrome-extension://abc/assets/preview-host.js";
    expect(buildSandboxHostCsp(url)).toBe(`script-src ${url}; object-src 'none'; base-uri 'none'`);
  });

  it("Mermaid を含む Markdown は指定されたアセットディレクトリだけを許可する", () => {
    const url = "chrome-extension://abc/assets/mermaid/";
    expect(buildMarkdownCsp(url)).toBe(`script-src ${url}; object-src 'none'; base-uri 'self'`);
  });

  it("エラーページではインラインスタイルのみを許可する", () => {
    expect(buildErrorCsp()).toBe("default-src 'none'; style-src 'unsafe-inline'");
  });

  it("nosniff と CSP を付け、Content-Type を正規化する", () => {
    const csp = buildRawPreviewCsp();
    const headers = buildPreviewHeaders("text/javascript", csp);
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Content-Security-Policy")).toBe(csp);
    expect(headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  });
});

it("HTML の特殊文字をエスケープする", () => {
  expect(escapeHtml(`<script>"'&</script>`)).toBe("&lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;");
});
