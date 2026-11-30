# UI - コンテンツスクリプト / ポップアップ / 設定

`content/` `popup/` `options/` の責務を定義する。

## 1. content-script（Drive 画面への注入）

対象: `https://drive.google.com/*`

責務:

- Drive のファイル一覧 / プレビュー画面に「Web プレビュー」ボタンを注入する
- ユーザーが対象 HTML を選択した状態でボタンを押すと、`fileId` / `parentId`（親フォルダ ID）/ `fileName` を取得し、`start_preview` メッセージを background へ送る
- `start_preview` の送信から応答まで、ボタンを無効にして「準備中…」と表示する。進行中の再実行は無視し、成功・失敗・通信エラーのいずれでもボタンを元に戻す。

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

- background に `get_auth_state` を送り、応答の `signedIn` で認証状態を表示する。
- サインインボタンは `sign_in` を送り、対話的な認証を background に依頼する。応答までボタンを無効にし、応答に `error` があれば状態欄に表示する。認証画面によって popup が閉じても、認証フローは background で継続する。
- 現在 Drive ファイルページを開いていれば、そこからのプレビュー起動導線
- 設定ページへのリンク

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
