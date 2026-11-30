# MERMAID - Markdown 内 Mermaid 記法のプレビュー対応

Markdown プレビュー（`lib/markdown.ts`）で、` ```mermaid ` コードブロックを図としてレンダリングする。

## 1. 目的

Markdown 内に書かれた Mermaid 記法（フローチャート・シーケンス図・ガント等）を、ソースコードのままではなく**図として描画**してプレビューできるようにする。設計資料・仕様書を Drive に置いてそのまま図つきで確認できることを狙う。

## 2. なぜクライアント側で描画するか

Mermaid は描画に **DOM（`document` / SVG 生成）が必要**で、Service Worker には DOM が無いためサーバー側（SW 内）でレンダリングできない。したがって：

- SW（`renderMarkdown`）は Markdown → HTML 変換までを行い、Mermaid ブロックは **`<pre class="mermaid">…</pre>`** のプレースホルダとして出力する
- 実際の図描画は、プレビュータブ（`chrome-extension://<id>/preview/...`）の中で **バンドル済み Mermaid スクリプト**が行う

## 3. CSP とスクリプト配信

プレビューページは拡張オリジン（`chrome-extension://<拡張機能ID>`）で動作し、MV3 既定の CSP（`script-src 'self'`）が適用される。したがって：

- **インラインスクリプトは不可**。Mermaid 実行コードは外部ファイルとして同一オリジンから読み込む
- 配信パスは **`assets/mermaid/mermaid-runtime.js`**（`preview/` 配下を避ける）。`preview/` は SW の fetch インターセプト対象のため、ここに置くとセッション URL と誤認される。`assets/` 配下なら通常の同梱リソースとしてそのまま配信される
- SW は MV3 の既定 CSP に加えて、Markdown の応答に `Content-Security-Policy` を設定する。Mermaid を含むページでは `script-src` に `chrome.runtime.getURL("assets/mermaid/")` のみを許可し、通常の Markdown では `script-src 'none'` を指定する。いずれも `object-src 'none'; base-uri 'self'` を付ける
- 許可先を `assets/` 全体ではなく `assets/mermaid/` に絞るのは、`assets/` 直下にある Mermaid 以外の同梱スクリプト（サンドボックスのホスト用の `assets/preview-host.js` など）を、Markdown 内の生 HTML から読み込ませないため（`SECURITY.md` 4 節・4.5 節）
- Markdown 内の生 HTML から `preview/` 配下の JavaScript を読み込む要求は SW で `403` になる
- 同一オリジンのページが自分自身のリソースを読むため **`web_accessible_resources` への登録は不要**
- Mermaid は図種別を動的 import で遅延ロードするため、ビルドは **コード分割（esbuild `splitting`）**して `assets/mermaid/` にチャンクを出力する（`build.mjs` の `mermaidBuildOptions`）。ランタイムと分割された塊はすべてこのフォルダーに置き、Mermaid 以外の同梱スクリプトは置かない。チャンクも同一オリジン読み込みのため WAR 不要

## 4. 注入条件（パフォーマンス）

Mermaid バンドルは大きい。**Markdown 内に Mermaid ブロックが 1 つ以上ある場合のみ** `<script>` を注入する。Mermaid を含まない通常の Markdown には注入せず、従来どおり軽量に表示する。

判定は Mermaid コードブロックを `<pre class="mermaid">` に変換するレンダラで行う。変換ごとのフラグを使うため、Markdown 内の生 HTML の `class="mermaid"` だけではランタイムを読み込まず、同時に変換するページにも影響しない。

## 5. レンダリングフロー

1. SW が `renderMarkdownPage(md, title, { mermaidRuntimeUrl })` を呼ぶ
2. `marked` のレンダラで ` ```mermaid ` を `<pre class="mermaid">`（中身はエスケープした図ソース）に変換し、Mermaid 使用フラグを立てる
3. フラグが立っていて `mermaidRuntimeUrl` がある場合のみ、HTML 末尾に `<script type="module" src="<mermaidRuntimeUrl>">` を追加
4. SW は `chrome.runtime.getURL("assets/mermaid/mermaid-runtime.js")` を渡し、変換結果のランタイム有無に応じて応答 CSP を選ぶ（ランタイムを読み込むときだけ `script-src` に `assets/mermaid/` を許可する）
5. プレビュータブで `mermaid-runtime.js` が `DOMContentLoaded` 後に `mermaid.run()` を呼び、`.mermaid` 要素を SVG に置換する

## 6. エラーハンドリング

- 不正な Mermaid 構文はブロック単位で失敗しうる。`mermaid.run()` は失敗要素にエラー表示を出すが、**ページ全体は壊さない**（他のブロック・本文は表示される）
- Mermaid スクリプトの読み込み失敗時も、プレースホルダ（図ソースの `<pre>`）はテキストとして残る（劣化表示）
- `mermaid.run()` が例外を投げたときは `console.error("[mermaid] render failed", { errorName })` だけを出す。`errorName` は例外のクラス名（`err.name`。`Error` でない値は `non_error`）。例外そのものや `err.message` には図のソース（Drive のファイルの中身）が入りうるため出さない（`SERVICE_WORKER.md` 4 節の「ログ」と同じ方針）

## 7. キャッシュ

変換後の HTML は従来どおりセッションキャッシュに載る（`CACHE.md`）。`mermaidRuntimeUrl` は拡張機能 ID 由来で安定しているためキャッシュ整合性に問題はない。

## 7.5 対応する Chrome の版

mermaid 12 の usecase 図は `Object.groupBy`（Chrome 117 以降）を使う（ビルド後の `usecaseDiagram-*.js` と、分割された塊の 1 つに入る）。esbuild は API の polyfill をしないため、古い Chrome では usecase 図の描画が失敗する。そこで次のようにそろえる。

- `src/manifest.json` の `minimum_chrome_version` を `"117"` にする（116 以前の Chrome にはインストールさせない）
- `build.mjs` の esbuild の `target` を `chrome117` にする（本体・Mermaid の両方）

Mermaid を更新して、より新しい API を使うようになったときは、この節と最低版を合わせて見直す。

## 8. テスト

`samples/06-mermaid/` に Mermaid を含む Markdown を用意し、Drive 上でプレビューして図が描画されることを確認する（`samples/README.md`）。基本の Markdown 描画は `samples/05-markdown/` で確認する。

実ブラウザーの自動検査（`npm run test:e2e`。`TESTING.md` 3.1 節）でも次を確かめる。

- C: ランタイムが `assets/mermaid/` から読まれ、図が描画され、CSP 違反が出ない
- D: Mermaid 入りの Markdown に `<script src="chrome-extension://<拡張の ID>/assets/preview-host.js">` を書いても読み込まれない（許可先の絞り込みの確かめ）

## 9. 関連

`CONTENT_TYPE.md`（3.5 Markdown） / `SERVICE_WORKER.md` / `CACHE.md` / `PERFORMANCE.md`
