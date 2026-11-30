// プレビュー応答の防御（docs/SECURITY.md の 4 節）。

const SCRIPT_DESTINATIONS = new Set([
  "script",
  "worker",
  "sharedworker",
  "serviceworker",
  "audioworklet",
  "paintworklet",
  "sharedstorageworklet",
]);

// ブラウザーが JavaScript として扱う旧来の MIME タイプも含める。
const JAVASCRIPT_MIME_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

export function isScriptDestination(destination: string): boolean {
  return SCRIPT_DESTINATIONS.has(destination);
}

export function normalizePreviewContentType(contentType: string): string {
  const mimeType = contentType.split(";", 1)[0].trim().toLowerCase();
  return JAVASCRIPT_MIME_TYPES.has(mimeType) ? "text/plain; charset=utf-8" : contentType;
}

export function buildRawPreviewCsp(): string {
  return "script-src 'none'; object-src 'none'; base-uri 'self'";
}

export function buildSandboxHostCsp(hostScriptUrl: string): string {
  return `script-src ${hostScriptUrl}; object-src 'none'; base-uri 'none'`;
}

export function buildMarkdownCsp(mermaidAssetsUrl?: string): string {
  if (!mermaidAssetsUrl) return buildRawPreviewCsp();
  return `script-src ${mermaidAssetsUrl}; object-src 'none'; base-uri 'self'`;
}

export function buildErrorCsp(): string {
  return "default-src 'none'; style-src 'unsafe-inline'";
}

export function buildPreviewHeaders(contentType: string, csp: string): Headers {
  return new Headers({
    "Content-Type": normalizePreviewContentType(contentType),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": csp,
  });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
