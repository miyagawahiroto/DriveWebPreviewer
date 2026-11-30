/// <reference types="vite/client" />
// 認証フローを起動するのは background だけ（docs/AUTH.md・docs/UI.md）。
// 元の不具合: popup が自分で認証フローを起動し、background の取得と重なって
// 「Only one web auth flow is allowed at a time.」で失敗した。同じ変更が再び入ったら落とす。
// 注意: ソースの文字列をそのまま調べるため、コメントに対象の名前を書いても落ちる。

import { describe, expect, it } from "vitest";
import serviceWorkerSource from "../src/background/service-worker.ts?raw";
import contentScriptSource from "../src/content/content-script.ts?raw";
import optionsSource from "../src/options/options.ts?raw";
import popupSource from "../src/popup/popup.ts?raw";

/** background 以外から参照してはいけない、認証フローを起動しうる名前。 */
const AUTH_FLOW_NAMES = ["launchWebAuthFlow", "getToken", "ensureToken", "isSignedIn"];

const ENTRYPOINTS: [string, string][] = [
  ["src/popup/popup.ts", popupSource],
  ["src/content/content-script.ts", contentScriptSource],
  ["src/options/options.ts", optionsSource],
];

function references(source: string, name: string): boolean {
  return new RegExp(`\\b${name}\\b`).test(source);
}

/** `import { a, b as c } from "../lib/auth.js"` の取り込み名（a, b）を返す。 */
function namedImportsFromAuth(source: string): string[] {
  const names: string[] = [];
  for (const m of source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'][^"']*lib\/auth(?:\.js)?["']/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (name) names.push(name);
    }
  }
  return names;
}

describe("認証フローの入口は background だけ", () => {
  it.each(ENTRYPOINTS)("%s は認証フローを起動する関数を参照しない", (_path, source) => {
    expect(source.length).toBeGreaterThan(0);
    expect(AUTH_FLOW_NAMES.filter((name) => references(source, name))).toEqual([]);
    expect(source).not.toMatch(/\bchrome\.identity\b/);
  });

  it.each(ENTRYPOINTS.slice(0, 2))("%s は lib/auth を読み込まない", (_path, source) => {
    expect(source).not.toMatch(/lib\/auth(?:\.js)?["']/);
  });

  it("options が lib/auth から使うのは signOut だけ", () => {
    expect(namedImportsFromAuth(optionsSource)).toEqual(["signOut"]);
    expect(optionsSource).not.toMatch(/import\s*\*\s*as\s+\w+\s+from\s*["'][^"']*lib\/auth/);
  });

  it("判定の確かめ: background は認証フローの関数を参照している", () => {
    // 正規表現や読み込みが壊れて常に「参照なし」になっていないことを確かめる
    expect(AUTH_FLOW_NAMES.slice(1).filter((name) => references(serviceWorkerSource, name))).toEqual([
      "getToken",
      "ensureToken",
      "isSignedIn",
    ]);
    expect(namedImportsFromAuth(serviceWorkerSource)).toEqual(["ensureToken", "getToken", "isSignedIn"]);
  });
});
