// DriveWebPreviewer ビルドスクリプト（esbuild）
// - src/ 配下の各エントリ（service-worker / content-script / popup / options）を dist/ にバンドル
// - manifest.json と静的アセット（HTML / icons）を dist/ にコピー
// - バンドルに入った npm パッケージのライセンス表示を dist/THIRD_PARTY_NOTICES.txt に書く（watch では省く）
// 使い方: node build.mjs [--watch]

import { build, context } from "esbuild";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectBundledPackages, renderNotices } from "./scripts/third-party-notices.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(root, "src");
const outDir = resolve(root, "dist");
const watch = process.argv.includes("--watch");
// リリース（ストア公開）ビルド。manifest に公開版の key と client_id を注入する。
const release = process.argv.includes("--release");

// 公開版（ストア）アイテムの公開鍵（公開値・非機密）の既定値。
// リリースビルドで manifest.key に注入し、ローカル unpacked と公開版の拡張機能 ID
// （jgebfohfmadmkcdcondhhhjjmcelbgfd）を一致させる。
// 環境ごとに差し替えたい場合は .env.local の DWP_RELEASE_KEY で上書きできる（後述）。
// 未設定なら必須値であるこの既定値を使う（消えると公開版の ID 不一致でサインインが壊れるため）。
const DEFAULT_RELEASE_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA5h2FAhJv8h7g3wxtarSiPtK1zDq8Ns4l1OQkd5DknzqsixyZ/6tyTZd6FAbJ8hyfjEBIu1/J26YKmnTmx7IVwZew06rdpHUL5rZ79GGYb16cVFMSiCQolsf5hghXkZPu1mOcD3IESGRR+e2DziFShSUNt8grwpbPiIchvTyGS1kpig8xFGxO7gnP5MKr6X6IZyzhG4VErof8zhs/MEqo4Ngq8kCPvrDIWxJszZ/B4N8nwXqFl+r8fINbLqL2Nayru9VmpFRl47YONiSlh36KpowBJHxUEwEC1yBRAsJ7m8ljDm9znjndgknqxf/xLNAwdlGeuvSkKMsQqTbZ7IEaJwIDAQAB";

/** .env.local（git 管理外）を読み込む。値はビルド時にのみ使用し、コミットしない。 */
function loadEnvLocal() {
  const file = resolve(root, ".env.local");
  const env = {};
  if (!existsSync(file)) return env;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith("#")) {
      env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  return env;
}

const localEnv = loadEnvLocal();

// launchWebAuthFlow 用 OAuth クライアント ID（ウェブ アプリケーション型・公開値）。
// dev と release で別クライアントを使う。承認済みリダイレクト URI に
// chrome.identity.getRedirectURL() の値（https://<拡張機能ID>.chromiumapp.org/）を登録すること。
const OAUTH_CLIENT_ID_ENV = release ? "DWP_RELEASE_CLIENT_ID" : "DWP_DEV_CLIENT_ID";
const oauthClientId = localEnv[OAUTH_CLIENT_ID_ENV] ?? "";
if (!oauthClientId) {
  console.warn(
    `[build] ${OAUTH_CLIENT_ID_ENV} が未設定です（サインインに失敗します）。.env.local を確認してください。`,
  );
}

// 公開版アイテムの公開鍵。.env.local の DWP_RELEASE_KEY があれば上書き、無ければ既定値。
const RELEASE_KEY = localEnv.DWP_RELEASE_KEY || DEFAULT_RELEASE_KEY;

// dev（unpacked）の拡張機能 ID を固定するための公開鍵（任意）。release 用とは別の鍵にすること
// （DEV と PROD で拡張機能 ID を分けるため）。設定すると dev の ID が安定し、リダイレクト URI の
// 再登録が不要になる。未設定なら dev は読み込みパス依存の ID（同じ場所から読み込めば不変）。
const DEV_KEY = localEnv.DWP_DEV_KEY ?? "";
if (!release && !DEV_KEY) {
  console.warn(
    "[build] DWP_DEV_KEY 未設定: dev の拡張機能 ID は読み込みパス依存です" +
      "（同じ場所から読み込めば不変）。ID を固定したい場合は .env.local に設定してください。",
  );
}

/** バンドル対象のエントリ（入力 → 出力パス） */
const entryPoints = {
  "background/service-worker": resolve(srcDir, "background/service-worker.ts"),
  "content/content-script": resolve(srcDir, "content/content-script.ts"),
  "popup/popup": resolve(srcDir, "popup/popup.ts"),
  "options/options": resolve(srcDir, "options/options.ts"),
  // サンドボックス表示のホストページ用ブートストラップ（docs/SANDBOX_PREVIEW.md）。
  // preview/ 配下を避け assets/ に出力（SW にインターセプトされない位置）。
  "assets/preview-host": resolve(srcDir, "preview/preview-host.ts"),
};

/** dist へそのままコピーする静的アセット（manifest.json は writeManifest で別途生成） */
const staticAssets = [
  "popup/popup.html",
  "options/options.html",
  "preview/loading.html",
];

// target は manifest の minimum_chrome_version と合わせる（docs/MERMAID.md 7.5 節）。
const CHROME_TARGET = "chrome117";

const buildOptions = {
  entryPoints,
  outdir: outDir,
  // metafile のパスの基準（第三者ライセンス表示の集計に使う）
  absWorkingDir: root,
  bundle: true,
  format: "esm",
  target: CHROME_TARGET,
  platform: "browser",
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  logLevel: "info",
  // ビルド時注入（.env.local の値。リポジトリには含めない）
  // 環境固有値はソースに直書きせず、参考値は .env.example にのみ記載する
  define: {
    __OAUTH_CLIENT_ID__: JSON.stringify(oauthClientId),
  },
};

// Mermaid 描画ランタイム（プレビュータブ内で動く）。docs/MERMAID.md。
// preview/ は SW の fetch インターセプト対象のため避け、assets/mermaid/ に出力する。
// Mermaid は図種別を動的 import で遅延ロードするため splitting を有効化し、
// チャンクも assets/mermaid/ 配下（同一オリジン）に置く。Mermaid を含む Markdown の CSP は
// このフォルダーだけを許可するため、Mermaid 以外のスクリプトをここに出力しないこと。
const mermaidBuildOptions = {
  entryPoints: { "mermaid-runtime": resolve(srcDir, "preview/mermaid-runtime.ts") },
  outdir: resolve(outDir, "assets/mermaid"),
  absWorkingDir: root,
  bundle: true,
  format: "esm",
  target: CHROME_TARGET,
  platform: "browser",
  splitting: true,
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  logLevel: "info",
};

/** manifest.json を生成する。release は公開版 key、dev は（あれば）dev 用 key を注入する。 */
async function writeManifest() {
  const manifest = JSON.parse(readFileSync(resolve(srcDir, "manifest.json"), "utf8"));
  if (release) {
    // 公開版（jgebf…）と拡張機能 ID を一致させるための公開鍵。
    // OAuth クライアント ID は manifest ではなく __OAUTH_CLIENT_ID__（define）経由で注入する。
    manifest.key = RELEASE_KEY;
  } else if (DEV_KEY) {
    // dev 用の別鍵で ID を固定する（PROD とは異なる ID になる）。
    manifest.key = DEV_KEY;
  }
  await mkdir(outDir, { recursive: true });
  await writeFile(resolve(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
}

async function copyStatic() {
  await writeManifest();
  for (const rel of staticAssets) {
    const from = resolve(srcDir, rel);
    if (!existsSync(from)) {
      console.warn(`[build] skip missing asset: src/${rel}`);
      continue;
    }
    const to = resolve(outDir, rel);
    await mkdir(dirname(to), { recursive: true });
    await cp(from, to);
  }
  // サンドボックスページは dist 直下へ（preview/ 配下に置くと SW がインターセプトする）。
  // manifest の sandbox.pages: ["sandbox.html"] と一致させる（docs/SANDBOX_PREVIEW.md）。
  const sandboxFrom = resolve(srcDir, "preview/sandbox.html");
  if (existsSync(sandboxFrom)) {
    await cp(sandboxFrom, resolve(outDir, "sandbox.html"));
  } else {
    console.warn("[build] skip missing asset: src/preview/sandbox.html");
  }

  // アイコン等のディレクトリ（あればコピー）
  const iconsDir = resolve(srcDir, "icons");
  if (existsSync(iconsDir)) {
    await cp(iconsDir, resolve(outDir, "icons"), { recursive: true });
  }
}

async function run() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  if (watch) {
    const ctx = await context(buildOptions);
    const mermaidCtx = await context(mermaidBuildOptions);
    await ctx.watch();
    await mermaidCtx.watch();
    await copyStatic();
    // 第三者ライセンス表示は配布用のビルド（npm run build / package）でだけ作る（docs/DISTRIBUTION.md 5.2 節）
    console.log("[build] watch モードでは THIRD_PARTY_NOTICES.txt を作りません");
    console.log("[build] watching for changes...");
    // 静的アセットの変更はここでは監視しない（必要に応じて拡張）
  } else {
    const main = await build({ ...buildOptions, metafile: true });
    const mermaidResult = await build({ ...mermaidBuildOptions, metafile: true });
    await copyStatic();
    await writeThirdPartyNotices([main.metafile, mermaidResult.metafile]);
    console.log("[build] done →", outDir);
  }
}

/**
 * バンドルに入った npm パッケージのライセンス表示を dist/THIRD_PARTY_NOTICES.txt に書く
 * （docs/DISTRIBUTION.md 5 節）。license の表記が無いパッケージがあれば例外でビルドを止める。
 * watch モードでは作らない（開発用のビルドは配布しないため）。
 */
async function writeThirdPartyNotices(metafiles) {
  const packages = collectBundledPackages(metafiles, root);
  await writeFile(resolve(outDir, "THIRD_PARTY_NOTICES.txt"), renderNotices(packages));
  console.log(`[build] THIRD_PARTY_NOTICES.txt: ${packages.length} packages`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
