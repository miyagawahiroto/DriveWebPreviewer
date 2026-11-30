# SERVICE_WORKER - Service Worker（仮想 Web サーバー）

`background/service-worker.ts` の責務・ライフサイクル・fetch インターセプト方式を定義する。

## 1. 責務

1. content-script / popup からのメッセージ受信（`start_preview` 等）
2. `PreviewSession` の生成・保存・プレビュータブのオープン
3. `preview/` 配下への `fetch` をインターセプトし、Drive 上のファイルを解決して `Response` を返す（仮想 Web サーバー）

## 2. Manifest V3 ライフサイクル前提（最重要）

MV3 の Service Worker は **イベント駆動**で、アイドル数分でスリープし、メモリ（グローバル変数）はリセットされる。

### 設計ルール

- **永続が必要な状態はメモリに持たない**。`PreviewSession` は `chrome.storage.session` に保存し、`fetch` のたびに復元する（`session-state.ts`）
- **イベントリスナはトップレベルで同期登録する**。`chrome.runtime.onMessage` / `self.addEventListener("fetch", ...)` を非同期処理の中で登録しない（SW 再起動で取りこぼす）
- **インメモリはキャッシュ用途のみ**。消えても再構築可能なもの（フォルダ内ファイル一覧の一時キャッシュ等）に限定し、欠落時は再取得にフォールバックする

## 3. メッセージ処理

```
onMessage(start_preview { fileId, parentId, fileName })
  → sessionId 採番（crypto.randomUUID）
  → PreviewSession { sessionId, rootFolderId: parentId, entryFileName: fileName }
  → session-state.save(session)
  → chrome.tabs.create({ url: previewUrl(sessionId, fileName) })
```

`previewUrl(sessionId, path)` = `chrome.runtime.getURL("preview/" + sessionId + "/" + path)`

認証の問い合わせとサインインも background が受ける（popup は認証フローを自分で起動しない。`AUTH.md`・`UI.md`）。

| 種別 | 処理 | 応答 |
|------|------|------|
| `get_auth_state` | `isSignedIn()`（非対話の取得を試す） | `{ signedIn }` |
| `sign_in` | `getToken(true)`（対話的な取得） | 成功で `{ signedIn: true }`、失敗で `{ signedIn: false, error }` |

## 4. fetch インターセプト

```
self.addEventListener("fetch", (event) => {
  if (!isPreviewUrl(event.request.url)) return; // preview/ 以外は素通し
  event.respondWith(handlePreviewRequest(event.request));
});
```

`handlePreviewRequest(request)` の流れ：

1. `request.destination` が `script`、`worker`、`sharedworker`、`serviceworker`、`audioworklet`、`paintworklet`、`sharedstorageworklet` のいずれかなら、セッション・キャッシュ・配信元を参照する前に `403` のプレーンテキストを返す。
2. `parsePreviewUrl(url)` で `sessionId` と `relativePath` を取り出す。`relativePath` が空なら `index.html` を使う。
3. `session = await session-state.load(sessionId)`。無ければ `404`。
4. `Range` ヘッダがなければ `cache.match(sessionId, relativePath)` を呼ぶ。現行のセキュリティ見出しが付いたキャッシュだけを返す。
5. **配信元の切り替え**（`session.source`）
   - `demo` は `lib/demo-content.ts` のバンドル資産から取得する。HTML ナビゲーションでは `wrapHtmlForPreview` に渡す（`DEMO.md`）。
   - `drive` は以下の手順で処理する。
6. `resolved = await resolvePathCached(session, relativePath)`（パス解決のメモ化＋in-flight 重複排除。`PERFORMANCE.md`）
   - 見つからなければ 404
7. `driveRes = await drive-api.getMediaRaw(fileId, rangeHeader?)`
   - 認証エラーは 401、権限エラーは 403、その他は 502
8. `contentType = content-type.resolve(relativePath, mimeType)`
9. **応答の組み立て（メモリ方針は `PERFORMANCE.md`）**:
   - **Markdown（`.md` / `.markdown`）** → テキスト取得 → `lib/markdown.ts` で HTML 変換 → `text/html` で返す（キャッシュする）
   - 全文の HTML ナビゲーション要求で `Content-Length` が `LARGE_FILE_THRESHOLD` 以下（ちょうど同じ値を含む。不明なときも含む）なら `wrapHtmlForPreview` に渡す（キャッシュする）。自己完結または相対参照をすべてインライン化できればサンドボックスのホストページを返し、未解決なら見た目だけを表示する HTML を返す（切り替えた理由をログに出す。後述の「ログ」）。
   - `Range` あり → `206` を `Content-Range` 付きでストリーミング透過（非キャッシュ）
   - `Content-Length` が `LARGE_FILE_THRESHOLD` 超 → `body` をストリーミング透過（非キャッシュ）
   - それ以外（小ファイル）→ `arrayBuffer()` 化して `Response` を作り、`cache.put` してから返す
10. Drive ファイルを直接配信する応答には `Accept-Ranges: bytes` を付ける。

### セキュリティ見出し

`lib/preview-security.ts` で共通の応答見出しを組み立てる。エラー・Range・ストリーミング・キャッシュ対象を含むすべてのプレビュー応答に `X-Content-Type-Options: nosniff` を付け、JavaScript の MIME タイプは `text/plain; charset=utf-8` に置き換える。

| 応答 | 追加する CSP |
|------|-------------|
| Drive・デモファイルの直接配信（HTML、SVG、XML、その他の形式すべて） | `script-src 'none'; object-src 'none'; base-uri 'self'` |
| サンドボックスのホスト | `script-src <preview-host.js の絶対 URL>; object-src 'none'; base-uri 'none'` |
| Markdown | 通常は直接配信と同じ CSP。Mermaid ランタイム（`assets/mermaid/mermaid-runtime.js`）を読み込む場合のみ、`script-src` で拡張機能の `assets/mermaid/` ディレクトリ（Mermaid のランタイムと塊だけを置く）を許可する。`assets/` 全体は許可しない（`MERMAID.md` 3 節） |
| エラーページ | `default-src 'none'; style-src 'unsafe-inline'` |

### エントリの決定（特定ファイル単体プレビュー）

`start_preview` 受信時、`resolveDriveTarget` が以下でエントリを確定する：

- **`fileId` がある**（ファイル/フォルダを開いている／選択中）→ `files.get` で `mimeType`・親フォルダ・名前を取得し分岐：
  - **フォルダだった場合** → そのフォルダをルートにして `pickFolderEntry` でエントリ判定（フォルダ選択時に本体ダウンロードして 403 になるのを防ぐ）
  - **ファイルだった場合** → 親フォルダをルートに、**そのファイル単体**をエントリにする（`index.html` 以外でも可）
- **`parentId` のみ**（フォルダを開いている）→ `pickFolderEntry` でエントリを自動判定：
  1. `index.html` があればそれ
  2. 無ければ **html → md → txt** の順で、名前順の最初のファイル（`listFolderFiles`）
  3. 該当なし → エラー（表示できるファイルが無い）

### エラー時の Response

| 状況 | ステータス | ボディ |
|------|-----------|--------|
| スクリプト・worker・worklet 系の要求 | 403 | プレーンテキスト |
| 不正なプレビュー URL | 404 | 簡易 HTML |
| セッション喪失 | 404 | 簡易 HTML（再実行を促す） |
| ファイル未発見 | 404 | 簡易 HTML |
| 認証切れ | 401 | 簡易 HTML（再認証導線） |
| 権限なし | 403 | 簡易 HTML |
| Drive API 失敗 | 502 | 簡易 HTML |

エラーページでは `message` と `detail` を HTML エスケープする。`respondWith` に `Response` を返し、タブが無限ローディングにならないようにする。

URL のパーセント符号化が壊れている（`decodeURIComponent` が失敗する）ときは「不正なプレビュー URL」として 404 を返す。

### ログ（観測可能性）

従来表示への切り替えとエラー応答では、なぜそうなったかを追えるよう、理由の区分だけを `console` に出す。Drive のファイル名や中身が混ざらないよう、出す項目を固定する。

| 場面 | 出力先 | 出す内容（例） |
|------|--------|---------------|
| インライン化の途中で例外が起き、従来表示へ切り替えた | `console.warn` | `[preview] fallback to plain` と `{ reason: "inline_error", errorName: "InlineSizeExceededError" }` |
| インライン化のあとも相対参照が残り、従来表示へ切り替えた | `console.warn` | `[preview] fallback to plain` と `{ reason: "unresolved_reference" }` |
| 応答の生成中に例外が起き、エラーページを返した | `console.error` | `[preview] failed` と `{ reason: "request_failed", status: 502, errorName: "TypeError" }` |

- **出す項目**: 決まった文言の理由コード（`inline_error`・`unresolved_reference`・`request_failed`）、例外のクラス名（`err.name`。`Error` でない値は `non_error`）、応答で返す HTTP の状態コード（401・403・502）
- **出さない項目**: `err.message`（Drive のエラー本文やファイル名が入りうる）、URL、相対パス、ファイル ID、セッション ID、OAuth トークン、ファイルの中身
- Drive API の例外（`DriveAuthError`・`DriveForbiddenError`・`DriveServerError`）は、`name` に自分のクラス名を設定している（`lib/drive-api.ts`）。そのため `errorName` で見分けられる（例: 401 のときは `DriveAuthError`）。
- エラーページの `detail` には、これまでどおり `err.message` を HTML エスケープして表示する。プレビュータブを開いた本人にだけ見える画面であり、ログとは扱いを分ける。

## 5. preview タブの初期 HTML

`preview/loading.html` は静的に同梱する。実際のエントリは、ブラウザが `preview/<sessionId>/index.html` をリクエストした時点で SW が返す。プレビュータブは background が `chrome.tabs.create` で開く。`web_accessible_resources` は登録せず、Drive のページからプレビュー URL を埋め込めないようにする。

## 6. 関連

`DRIVE_API.md` / `PATH_RESOLUTION.md` / `CONTENT_TYPE.md` / `CACHE.md` / `AUTH.md`
