# UI - コンテンツスクリプト / ポップアップ / 設定

`content/` `popup/` `options/` の責務を定義する。

## 1. content-script（Drive 画面への注入）

対象: `https://drive.google.com/*`

責務:

- Drive のファイル一覧 / プレビュー画面に「Web プレビュー」ボタンを注入する
- ユーザーが対象 HTML を選択した状態でボタンを押すと、`fileId` / `parentId`（親フォルダ ID）/ `fileName` を取得し、`start_preview` メッセージを background へ送る
- `start_preview` の送信から応答までは、次の「処理中の表示」に従う。

### 処理中の表示（「Web プレビュー」ボタン）

| 時点 | ボタンの状態 |
|------|-------------|
| 押した瞬間 | 無効にし（二重押しの防止）、`aria-busy="true"` を付ける。文言はまだ変えない |
| 押してから 200ms 経っても応答が無い | 文言を「プレビューを準備しています…」に切り替える |
| 応答が来た（200ms 未満） | 文言を切り替えずに元へ戻す（短い処理でちらつかせない） |
| 応答が来た（文言を切り替えたあと） | 切り替えてから 500ms 経つまでは文言を出し続け、そのあと「Web プレビュー」に戻す |
| 元へ戻したあと | 無効化を解除し、`aria-busy` を外す。失敗していれば、そのあとに `alert` で理由を出す |

- 進行中（ボタンが無効の間）の再実行は無視する。成功・失敗・通信エラーのいずれでもボタンを元に戻す。
- 「遅らせて出す・最低限の表示時間」の制御は、DOM に触らない小さな部品 `lib/busy-indicator.ts` に切り出す。`createBusyIndicator({ show, hide, delayMs = 200, minVisibleMs = 500 })` が `start()` と `stop(): Promise<void>` を返す。`show` が呼ばれていなければ `stop()` は `hide` を呼ばずにすぐ終わる。`stop()` を 2 回以上呼んでも `hide` は 1 回だけ呼ぶ。

### プレビュー対象の取得（優先順位）

content-script は次の優先順位で対象を決める：

1. **ファイルを開いている**（URL: `/file/d/<fileId>/`）→ `fileId` を送る → **そのファイル単体**をプレビュー
2. **一覧で特定ファイルを選択中**（DOM の選択アイテムから `data-id` を抽出）→ その `fileId` を送る → **選択ファイル単体**（`index.html` 以外でも）。マイドライブ / フォルダ表示だけでなく、**ホーム（`/drive/home`）・履歴（`/drive/recent`）・共有アイテム等、URL にフォルダ ID を持たないビューでも**選択さえあれば対象にできる
3. **フォルダのみ**（URL: `/folders/<folderId>`）→ `parentId` を送り、エントリは `index.html` と仮定

`fileId` がある場合、親フォルダ ID とファイル名は background が Drive API（`files.get` の `parents` / `name`）で逆引きし、相対パスはそのファイルの親フォルダ基準で解決する。そのため、選択検出（2）で親フォルダ ID が URL から取れなくても（ホーム / 履歴など）問題なく単体プレビューできる。

> 選択中アイテムの DOM 取得（2）は Drive の DOM 構造に依存するため壊れやすい。Drive はビューによって選択行のマークアップが異なるため、`[aria-selected="true"]` だけに頼らず複数のセレクタ・祖先/子孫探索でフォールバックする（実装は `selectedFileIdFromDom()`）。取得できない場合は 1・3 にフォールバックする。最も確実なのは「ファイルを開いて実行」（1）。

注入する DOM・取得ロジックは Drive 側の変更に弱いため、`docs/` とコードコメントに「壊れたらここを直す」ポイントを明記する。

## 2. popup

責務:

- background に `get_auth_state` を送り、応答の `signedIn` で認証状態を表示する。popup は認証フロー（`launchWebAuthFlow`・`getToken` など）を自分で起動しない。
- サインインボタンは `sign_in` を送り、対話的な認証を background に依頼する。応答までボタンを無効にする。認証画面によって popup が閉じても、認証フローは background で継続する。
- 現在 Drive ファイルページを開いていれば、そこからのプレビュー起動導線
- 設定ページへのリンク

### 状態欄の表示

状態欄（`id="status"`）には `role="status"` を付け、文言が変わったことを読み上げソフトに伝える。

| 状態 | 状態欄の文言 | サインインボタン |
|------|-------------|-----------------|
| 確認中（開いた直後、`get_auth_state` の応答待ち） | 「認証状態を確認中…」 | 表示 |
| サインイン済み | 「サインイン済み」 | 非表示 |
| 未サインイン | 「未サインイン」 | 表示 |
| 確認できなかった（`chrome.runtime.lastError` がある、または応答が無い） | 「認証状態を確認できませんでした。」 | 表示（押せる） |
| サインイン中（`sign_in` の応答待ち） | 「サインイン中…」 | 表示（無効） |
| サインイン失敗（`sign_in` の応答に `error` がある） | 「サインインに失敗しました: <理由>」（理由は応答の `error`） | 表示（押せる） |

- サインイン操作を始めたあとに `get_auth_state` の応答が届いても、サインイン操作の表示を上書きしない（確認できなかった場合も同じ）。

## 3. options（設定ページ）

責務:

- キャッシュの削除（`cache.clearAll()`）
- 既定動作の設定（同名解決の優先キー＝更新日時/作成日時、キャッシュ有効/無効 等）
- 設定は `chrome.storage.local`（機密でない設定値のみ）に保存

## 4. メッセージ種別（`types/message.ts`）

| 種別（`snake_case`） | 方向 | ペイロード |
|---------------------|------|-----------|
| `start_preview` | content/popup → background | `{ fileId, parentId, fileName }` |
| `get_auth_state` | popup → background | `{ type: "get_auth_state" }` |
| `sign_in` | popup → background | `{ type: "sign_in" }` |
| `get_auth_state` / `sign_in` の応答 | background → popup | `{ signedIn: boolean, error?: string }` |

## 5. 関連

`SERVICE_WORKER.md` / `AUTH.md`
