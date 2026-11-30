// 第三者ライセンス表示（dist/THIRD_PARTY_NOTICES.txt）を作る（docs/DISTRIBUTION.md 5 節）。
// esbuild の metafile から、実際にバンドルに入った npm パッケージを集め、
// 名前・版・ライセンスの表記・入手元・ライセンス本文を名前順に並べる。
// 日時など実行ごとに変わる値は入れない（同じ依存なら何度ビルドしても同じ内容）。

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** ライセンス本文として載せるファイル名（パッケージのフォルダー直下だけを見る）。 */
const LICENSE_FILE_PATTERN = /^(LICEN[CS]E|NOTICE|COPYING)/i;
/** 名前が合ってもプログラムのファイルは本文ではないので除く（例: cytoscape の license-update.js）。 */
const CODE_FILE_PATTERN = /\.(c|m)?[jt]sx?$|\.json$/i;

/**
 * package.json に license の表記が無いパッケージについて、人がライセンス本文を確かめて決めた表記。
 * キーは「名前@版」。版が変わったら、また本文を確かめてから書き直す（版が合わなければビルドが止まる）。
 * 表示には、package.json ではなくこの表から取ったことを書き添える（docs/DISTRIBUTION.md 5.2 節）。
 */
const LICENSE_OVERRIDES = {
  // package.json に license が無い。同梱の license ファイルの本文が「The MIT License (MIT)」。
  "khroma@2.1.0": "MIT",
};

const RULE = "=".repeat(80);
const SUB_RULE = "-".repeat(80);

/**
 * 入力ファイルのパスから、持ち主のパッケージのフォルダーを求める。
 * node_modules が入れ子のときは、いちばん内側のパッケージを持ち主とする。
 * @returns パッケージのフォルダーの絶対パス。node_modules の外なら null
 */
function packageDirOf(absPath) {
  const parts = absPath.split(sep);
  const index = parts.lastIndexOf("node_modules");
  if (index < 0 || index + 1 >= parts.length) return null;
  const nameLength = parts[index + 1].startsWith("@") ? 2 : 1;
  if (index + nameLength >= parts.length) return null;
  return parts.slice(0, index + 1 + nameLength).join(sep);
}

/**
 * metafile の outputs から、出力に 1 バイト以上入った入力ファイルを集める。
 * tree shaking で中身が残らなかった入力は数えない。
 */
function bundledInputs(metafile) {
  const inputs = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const [input, info] of Object.entries(output.inputs)) {
      if (info.bytesInOutput > 0) inputs.add(input);
    }
  }
  return inputs;
}

/** package.json の license を文字列にする（古い形式の { type } も受ける）。無ければ null。 */
function licenseOf(pkg) {
  if (typeof pkg.license === "string" && pkg.license.trim()) return pkg.license.trim();
  if (pkg.license && typeof pkg.license.type === "string" && pkg.license.type.trim()) {
    return pkg.license.type.trim();
  }
  return null;
}

/** repository の書き方（文字列・オブジェクト・短縮形）を、ブラウザーで開ける URL にそろえる。 */
function normalizeRepositoryUrl(repository) {
  let url = typeof repository === "string" ? repository : repository?.url;
  if (typeof url !== "string" || !url.trim()) return null;
  url = url.trim();
  // 短縮形（"github:owner/repo" や "owner/repo"）
  const shorthand = url.match(/^(?:(github|gitlab|bitbucket):)?([\w.-]+\/[\w.-]+)$/);
  if (shorthand) {
    const host = { gitlab: "gitlab.com", bitbucket: "bitbucket.org" }[shorthand[1]] ?? "github.com";
    return `https://${host}/${shorthand[2]}`;
  }
  url = url.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/\.git$/, "");
  // "ssh://git@github.com/owner/repo" と "git@github.com:owner/repo"
  url = url.replace(/^ssh:\/\/git@/, "https://").replace(/^git@([^:]+):/, "https://$1/");
  return url;
}

/** 入手元: repository の URL、無ければ homepage、どちらも無ければ npm のパッケージのページ。 */
function sourceOf(pkg) {
  const repository = normalizeRepositoryUrl(pkg.repository);
  if (repository) return repository;
  if (typeof pkg.homepage === "string" && pkg.homepage.trim()) return pkg.homepage.trim();
  return `https://www.npmjs.com/package/${pkg.name}`;
}

/** パッケージのフォルダー直下にあるライセンス本文のファイルを、名前順にすべて読む。 */
function licenseTextsOf(packageDir) {
  return readdirSync(packageDir)
    .filter((name) => LICENSE_FILE_PATTERN.test(name) && !CODE_FILE_PATTERN.test(name))
    .filter((name) => statSync(join(packageDir, name)).isFile())
    .sort()
    .map((name) => ({
      name,
      // 行末をそろえ、末尾の空行を落とす（実行環境で内容が変わらないように）
      text: readFileSync(join(packageDir, name), "utf8").replace(/\r\n?/g, "\n").trimEnd(),
    }));
}

/**
 * metafile（複数可）から、バンドルに入ったパッケージの一覧を作る。
 * @param {object[]} metafiles esbuild の metafile
 * @param {string} workingDir metafile のパスの基準（esbuild の absWorkingDir）
 */
export function collectBundledPackages(metafiles, workingDir) {
  const packageDirs = new Set();
  for (const metafile of metafiles) {
    for (const input of bundledInputs(metafile)) {
      // "(disabled):..." などファイルでない入力は飛ばす
      if (/^\(|^<|:/.test(input) && !/^[A-Za-z]:[\\/]/.test(input)) continue;
      const dir = packageDirOf(resolve(workingDir, input));
      if (dir) packageDirs.add(dir);
    }
  }

  const byKey = new Map();
  const missingLicense = [];
  for (const dir of packageDirs) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const key = `${pkg.name}@${pkg.version}`;
    if (byKey.has(key)) continue; // 同じ版が別の場所に入っていても 1 回だけ載せる
    let license = licenseOf(pkg);
    if (!license && LICENSE_OVERRIDES[key]) {
      license = `${LICENSE_OVERRIDES[key]} (package.json に license の表記なし。同梱のライセンス本文で確認 / not declared in package.json; confirmed from the bundled license text)`;
    }
    if (!license) missingLicense.push(key);
    byKey.set(key, {
      name: pkg.name,
      version: pkg.version,
      license,
      source: sourceOf(pkg),
      texts: licenseTextsOf(dir),
    });
  }

  if (missingLicense.length > 0) {
    throw new Error(
      `[notices] package.json に license の表記が無いパッケージがバンドルに入っています: ${missingLicense.sort().join(", ")}。` +
        "ライセンスを人が確かめてから進めてください（docs/DISTRIBUTION.md 5 節）。",
    );
  }

  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...byKey.values()].sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
}

/** 一覧から THIRD_PARTY_NOTICES.txt の中身を作る。 */
export function renderNotices(packages) {
  const lines = [
    "DriveWebPreviewer 第三者ライセンス表示 (Third-Party Notices)",
    "",
    "この拡張機能には、次の npm パッケージのコードが含まれています。",
    "This extension includes code from the following npm packages.",
    "",
    "ライセンスの表記は各パッケージの package.json の license をそのまま載せています",
    "（package.json に表記が無いものは、同梱のライセンス本文で確かめた表記に、その旨を書き添えています）。",
    "「A OR B」は、A と B のどちらかを選んで従う形のライセンスです。",
    "",
    `パッケージ数 (packages): ${packages.length}`,
  ];
  for (const pkg of packages) {
    lines.push("", RULE, `${pkg.name} ${pkg.version}`, `License: ${pkg.license}`, `Source: ${pkg.source}`, RULE);
    if (pkg.texts.length === 0) {
      lines.push("", "（同梱のライセンス本文なし / no license file in the package）");
      continue;
    }
    for (const { name, text } of pkg.texts) {
      lines.push("", `--- ${name} ---`, "", text);
    }
  }
  lines.push("", SUB_RULE, "");
  return lines.join("\n");
}
