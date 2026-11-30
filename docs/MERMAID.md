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
- 配信パスは **`assets/mermaid-runtime.js`**（`preview/` 配下を避ける）。`preview/` は SW の fetch インターセプト対象のため、ここに置くとセッション URL と誤認される。`assets/` 直下なら通常の同梱リソースとしてそのまま配信される
- SW は MV3 の既定 CSP に加えて、Markdown の応答に `Content-Security-Policy` を設定する。Mermaid を含むページでは `script-src` に `chrome.runtime.getURL("assets/")` のみを許可し、通常の Markdown では `script-src 'none'` を指定する。いずれも `object-src 'none'; base-uri 'self'` を付ける
- Markdown 内の生 HTML から `preview/` 配下の JavaScript を読み込む要求は SW で `403` になる
- 同一オリジンのページが自分自身のリソースを読むため **`web_accessible_resources` への登録は不要**
- Mermaid は図種別を動的 import で遅延ロードするため、ビルドは **コード分割（esbuild `splitting`）**して `assets/` にチャンクを出力する。チャンクも同一オリジン読み込みのため WAR 不要

## 4. 注入条件（パフォーマンス）

Mermaid バンドルは大きい。**Markdown 内に Mermaid ブロックが 1 つ以上ある場合のみ** `<script>` を注入する。Mermaid を含まない通常の Markdown には注入せず、従来どおり軽量に表示する。

判定は Mermaid コードブロックを `<pre class="mermaid">` に変換するレンダラで行う。変換ごとのフラグを使うため、Markdown 内の生 HTML の `class="mermaid"` だけではランタイムを読み込まず、同時に変換するページにも影響しない。

## 5. レンダリングフロー

1. SW が `renderMarkdownPage(md, title, { mermaidRuntimeUrl })` を呼ぶ
2. `marked` のレンダラで ` ```mermaid ` を `<pre class="mermaid">`（中身はエスケープした図ソース）に変換し、Mermaid 使用フラグを立てる
3. フラグが立っていて `mermaidRuntimeUrl` がある場合のみ、HTML 末尾に `<script type="module" src="<mermaidRuntimeUrl>">` を追加
4. SW は `chrome.runtime.getURL("assets/mermaid-runtime.js")` を渡し、変換結果のランタイム有無に応じて応答 CSP を選ぶ
5. プレビュータブで `mermaid-runtime.js` が `DOMContentLoaded` 後に `mermaid.run()` を呼び、`.mermaid` 要素を SVG に置換する

## 6. エラーハンドリング

- 不正な Mermaid 構文はブロック単位で失敗しうる。`mermaid.run()` は失敗要素にエラー表示を出すが、**ページ全体は壊さない**（他のブロック・本文は表示される）
- Mermaid スクリプトの読み込み失敗時も、プレースホルダ（図ソースの `<pre>`）はテキストとして残る（劣化表示）

## 7. キャッシュ

変換後の HTML は従来どおりセッションキャッシュに載る（`CACHE.md`）。`mermaidRuntimeUrl` は拡張機能 ID 由来で安定しているためキャッシュ整合性に問題はない。

## 8. テスト

`samples/06-mermaid/` に Mermaid を含む Markdown を用意し、Drive 上でプレビューして図が描画されることを確認する（`samples/README.md`）。基本の Markdown 描画は `samples/05-markdown/` で確認する。

## 9. 関連

`CONTENT_TYPE.md`（3.5 Markdown） / `SERVICE_WORKER.md` / `CACHE.md` / `PERFORMANCE.md`
