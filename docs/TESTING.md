# TESTING - テスト方針

## 1. レイヤー別方針

| 対象 | 方式 |
|------|------|
| `lib/` の純粋ロジック（path-resolver / content-type / markdown） | ユニットテスト（Vitest 等。`chrome` 非依存に分離して書く） |
| `drive-api` / `auth`（`chrome.*` / fetch 依存） | `chrome` API・`fetch` をモックしたユニットテスト |
| Service Worker のルーティング | リクエスト URL → 期待 Response のテーブルテスト（依存をモック） |
| 拡張全体（E2E） | 手動 + Playwright（拡張をロードした Chromium）で代表シナリオ |

## 2. ユニットテスト指針

- **`chrome` 非依存ロジックを優先的に切り出す**: `content-type.resolve` / `path-resolver.normalize` は純関数として書き、テストしやすくする
- `drive-api` は `fetch` をモックし、同名複数ヒット時に更新日時最新を選ぶことを検証する
- `content-type` は主要拡張子・未知拡張子フォールバックを網羅する
- `markdown` は `marked` が実際に動くため `chrome` 非依存でテスト可能。HTML 変換・タイトルエスケープに加え、**mermaid ブロック → `<pre class="mermaid">` 変換**と**スクリプト注入判定**（mermaid 有/無・runtime URL 有/無・リテラル表示で無駄注入しない）を検証する。実際の図 SVG 描画と CSP 適合は実ブラウザが必要なため E2E 側（3 節）で確認する
- **Service Worker のプレビュー応答**（`test/preview-service-worker.test.ts`）: 本物の `service-worker.ts` を読み込み、境目（`chrome`・キャッシュ・パス解決・Drive 取得）だけをモックにする。防御用の見出し・CSP（Mermaid 入りの Markdown の `script-src` が `assets/mermaid/` だけを許し、`assets/` 全体や `assets/preview-host.js` を許さないことを含む）、`LARGE_FILE_THRESHOLD` ちょうどの扱い、エラーページのエスケープ、script・worker 系の要求の拒否、壊れたパーセント符号化、キャッシュの再利用、失敗時のログに理由の区分と例外のクラス名（Drive の例外は `DriveAuthError` などの名前）だけが出て `err.message` が出ないこと（`SERVICE_WORKER.md` 4 節）を確かめる
- **Service Worker のメッセージ処理**（同じファイル）: `chrome.runtime.onMessage` に登録されたリスナーを取り出して直接呼ぶ。`sign_in` が対話的な取得を行い、成功で `{ signedIn: true }`、失敗で `{ signedIn: false, error }` を返すこと、`get_auth_state` が `{ signedIn }` を返すことを確かめる
- **認証の入口の再発防止**（`test/auth-entrypoints.test.ts`）: `popup.ts`・`content-script.ts`・`options.ts` のソースを読み、`launchWebAuthFlow`・`getToken`・`ensureToken`・`isSignedIn` を参照していないことを確かめる。認証フローを起動するのは background だけ（`AUTH.md`・`UI.md`）。popup が自分で認証フローを起動して多重起動になった不具合を、同じ変更で再び起こさないためのテスト
- **処理中表示**（`test/busy-indicator.test.ts`）: `lib/busy-indicator.ts` を偽のタイマーで動かし、200ms 未満で終われば表示しないこと、表示したら 500ms 経つまで消さないこと、500ms を超えていればすぐ消すこと、`stop()` を 2 回呼んでも壊れないことを確かめる（`UI.md` 1 節）

## 3.5 Markdown / Mermaid の確認範囲

- **ユニットで確認できる（ブラウザ不要）**: 変換結果の HTML 文字列・mermaid プレースホルダ出力・スクリプト注入の有無（`test/markdown.test.ts`）
- **実機が必要（ユニット不可）**: `assets/mermaid/mermaid-runtime.js` による実 SVG 描画、拡張オリジン（`chrome-extension://`）の CSP 違反が出ないこと。実ブラウザーの自動検査の C・D（3.1 節）で確かめる。実際の Drive では `samples/06-mermaid/` を使い `chrome://extensions` の unpacked で確認する（`MERMAID.md` 8）

## 3. E2E 代表シナリオ

1. 単一 HTML のプレビュー（`Content-Type: text/html` で表示）
2. CSS / 画像を含むページで相対パスが解決され崩れない
3. サブフォルダ（`css/style.css`）のパス解決
4. 同名ファイルがあるとき最新版が表示される
5. 未認証状態からのサインイン → プレビュー
6. Service Worker スリープ後の再リクエストで状態復元（`chrome.storage.session` から復元）

### 3.1 実ブラウザーの自動検査（Playwright）

`e2e/run-e2e.mjs` は、`dist/` を読み込んだ Chromium（Playwright）を起動し、Service Worker の中に**偽の Drive API**（`fetch` の差し替え）と**偽の認証**（トークンの直接保存・`chrome.identity.launchWebAuthFlow` の差し替え）を入れて、次の項目を確かめる。

**走らせ方**

```bash
npx playwright install chromium   # 初回だけ（Playwright 用の Chromium を入れる）
npm run test:e2e                  # ビルド（npm run build）してから検査を走らせる
```

- `node e2e/run-e2e.mjs --headed` で画面を出して走らせる。`--only=C,D` で項目を絞れる（E は B のセッションを使う）
- 項目ごとの合否を標準出力に出し、1 つでも不合格なら終了コードは 1、全体が 5 分を超えたら 124 になる
- 結果の詳細（`results.json`・`console.json`）と画面の写真は `e2e/out/` に出る（git 管理外）
- 拡張機能 ID は読み込んだ場所で決まる。検査の中では実行時に取り出して使い、スクリプトには書かない

**項目**

| 項目 | 内容 | 合格の条件 |
|------|------|-----------|
| A | デモ | `web_accessible_resources` なしでタブが開く。サンドボックス（不透明オリジン）の中で app.js が動き、`chrome.storage` に届かない |
| B | 従来表示 | `<script type="module">`・通常の `<script src>` とも実行されない（CSP で止まる）。CSS は当たる。応答に CSP・`nosniff` が付き、JS の MIME は `text/plain`。別の拡張ページから script・module・worker として読ませても `403` |
| C | Markdown ＋ Mermaid | ランタイムが `assets/mermaid/` から読まれ（`assets/` の読み込みはすべてこのフォルダー）、図が描画され、CSP 違反が出ない。応答の CSP は `script-src <拡張>/assets/mermaid/` |
| D | Markdown の生 HTML | `<script src>`・インラインの `<script>`・`onerror` は実行されない。Mermaid 入りの Markdown に `<script src="chrome-extension://<拡張の ID>/assets/preview-host.js">` を書いても読み込まれない（図は描画される） |
| E | エラーページ | URL に入れた `<b>` は要素にならず文字として表示される。`404` で CSP・`nosniff` が付く |
| F | 自己完結 HTML | インライン JS・`onclick` がサンドボックスの中で動く。サンドボックスから `chrome.runtime`・`chrome.storage` に届かない |
| G | 認証の多重起動 | プレビュー開始 2 本と状態確認 3 本を同時に送っても、認証フローは 1 回だけ（同時実行は最大 1）。`state` が違う応答ではトークンを保存しない。別のフローが進行中のときは日本語の案内に置き換える |
| H | popup のサインイン失敗 | popup でサインインを押し、偽の認証で失敗させると、状態欄に「サインインに失敗しました: 」で始まる文が出て、ボタンをもう一度押せる |

**範囲外**

- 実際の Google アカウントでのサインイン（OAuth の実リダイレクト・同意画面）と、実際の Drive API との通信はこの検査の範囲外。リリース前に手動で確かめる（`SETUP_OAUTH.md`）
- Drive の画面に注入するボタン（content-script）は扱わない

## 4. ビルド検証

CLAUDE.md 準拠で、編集後は `npm run build`（または `npm run typecheck`）を実行する。`manifest.json` は構文と必須フィールドを確認する。`npm run build` は `dist/THIRD_PARTY_NOTICES.txt` も作り、バンドルに入ったパッケージに `license` の表記が無ければ失敗する（`DISTRIBUTION.md` 5 節）。

Node.js は 22.12 以上が必要（`package.json` の `engines`。vitest 5 と mermaid 12 の要件）。`.nvmrc` の版（24.22.1）で検査が通ることを確かめている。

## 5. 関連

`ARCHITECTURE.md` / `SERVICE_WORKER.md`
