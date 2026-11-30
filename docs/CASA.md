# CASA - 一般公開のための年次セキュリティ評価（restricted スコープ）

`drive.readonly` は **restricted（制限付き）スコープ**のため、OAuth 同意画面を **「外部(External)＋本番(In production)」** で一般公開するには、Google の OAuth 検証に加えて **CASA（Cloud Application Security Assessment）= 年次の第三者セキュリティ評価**を通す必要がある。本書はその申請・通過・更新の手順をまとめる。

> **役割分担（CLAUDE.md 準拠）**: Google Cloud Console の検証提出・同意画面設定・評価機関とのやり取り・費用承認は**人間（管理者）が行う**。AI は本手順書の整備、申請素材（説明文・データフロー図のたたき台）の作成、コード側のセキュリティ要件確認までを担当する。
>
> **注意**: CASA のポータル URL・料金・認定ラボの一覧・Tier 判定は Google / App Defense Alliance 側で随時更新される。**最終的な正は、検証提出後に Google から届くメールに記載される CASA 案内（リンク・期限・要求 Tier）**とする。本書は全体像と準備事項の整理用。

---

## 0. そもそも CASA が要るのか（最終確認）

| 条件 | CASA |
|------|------|
| 外部(External)＋本番＋`drive.readonly` | **必要**（本書の対象） |
| 内部(Internal) / 管理コンソールで「信頼済み」/ テスト中(≤100) | 不要（`DISTRIBUTION.md`） |
| `drive.file` に移行 | 不要（`PICKER.md` の方式・要改修） |

→ **一般公開を続ける前提**なら CASA を通すか、`drive.file` 化で回避するかの二択。本書は前者の手順。

---

## 1. 全体フロー

```
[準備] 申請素材を揃える
   ↓
[ルートB-1] GCP で OAuth 検証を提出（ブランド+スコープ+デモ動画）
   ↓
Google が「restricted スコープ → CASA 必須」とメール通知（期限つき）
   ↓
[ルートB-2] CASA を実施（App Defense Alliance 経由）
   ├─ パスA: セルフスキャン（SAST 等を自分で実施しアップロード）… 安価・小規模向き
   └─ パスB: 認定ラボによる独立評価 …… 高コスト・規模が大きい/高リスク時
   ↓
OWASP ASVS L2 ベースで検査 → 指摘を是正
   ↓
Letter of Validation（LoV）発行 → Google へ連携
   ↓
Google が検証完了 → 一般公開で警告なし
   ↓
[毎年] 12 か月ごとに再評価（LoV 更新）
```

ルート A（Chrome ウェブストアの審査）は別系統。両方そろって「誰でもインストール＋ログインで利用」になる（`PUBLISHING.md`）。

---

## 2. 事前準備（検証提出の前に揃える）

| 項目 | 状態 | 補足 |
|------|------|------|
| 公開された**プライバシーポリシー URL** | **未整備**（`docs/PRIVACY.md` が無い） | **要作成 → Web 公開して URL 化**。CASA・OAuth 検証の必須要件 |
| **ドメイン所有権の確認** | 要対応 | プライバシーポリシー/ホームページのドメインを Search Console 等で確認 |
| アプリのホームページ URL | 要確認 | GitHub リポジトリ等で可 |
| 同意画面のブランディング（アプリ名・ロゴ・サポートメール） | 要確認 | ロゴは検証対象 |
| **各スコープの利用目的説明** | 要作成 | 「`drive.readonly` を、ユーザーが選んだフォルダ配下の HTML/CSS/JS/画像を読み取りプレビュー描画するために使う」旨を具体的に |
| **デモ動画** | 要作成 | スコープを実際に使う画面（フォルダを開く→Web プレビュー→同意→描画）を録画。限定公開でも可 |
| 連絡先メール | 要確認 | 同意画面・ストアと一致させる |

> プライバシーポリシーには「取得データ（Drive ファイル内容・OAuth トークン）」「保存先（ブラウザ内のみ・外部送信なし）」「第三者提供なし」「Google API のみ通信」を明記する。本アプリの `SECURITY.md` の方針がそのまま強みになる。

---

## 3. ルート B-1: OAuth 検証の提出（人間）

1. Google Cloud Console（プロジェクト `162512121004`）→「Google Auth Platform」→ 対象・データアクセス・ブランディングを確定
2. スコープに `https://www.googleapis.com/auth/drive.readonly` が登録されていることを確認
3. **「アプリを公開」**（テスト中 → 本番）して**検証を申請**
4. 各スコープの利用目的・デモ動画・プライバシーポリシー URL・ドメイン所有権を提出
5. Google のレビュー後、restricted スコープに対して **CASA 要求のメール**（実施期限・ポータルリンク・要求 Tier 付き）が届く

> 期限内に CASA を完了しないと、restricted スコープの新規ユーザー認可が制限される場合がある。早めに着手する。

---

## 4. ルート B-2: CASA の実施

### 4.1 Tier とベンチマーク
- Google の restricted スコープは通常 **Tier 2** が要求される（メール記載の指示が正）
- 検査ベンチマークは **OWASP ASVS（Application Security Verification Standard）Level 2** 相当
- 運営は **App Defense Alliance（ADA）**。Google のメールから CASA ポータルへ進む

### 4.2 パス選択
| パス | 内容 | 向き | コスト感（目安・要確認） |
|------|------|------|------------------------|
| **セルフスキャン** | 承認済み SAST ツールでコード解析し、結果をポータルにアップロード。ラボが確認 | バックエンドが無い小規模アプリ（本アプリ向き） | 低（無償〜数百ドル規模のことが多い・要確認） |
| **認定ラボの独立評価** | NCC Group / Bishop Fox / Leviathan / Tevora 等の認定ラボがペンテスト等を実施 | 規模大・高リスク | 高（数千ドル〜・要確認） |

> 本アプリは**外部サーバーを持たず通信先が Google API のみ**で攻撃面が小さいため、**セルフスキャン**で通せる可能性が高い。最終的な要求はメール指示に従う。

### 4.3 提出物
- アプリ構成図 / データフロー（本アプリ: ブラウザ内完結・外部送信なしを明示。`ARCHITECTURE.md` を基に作成）
- スコープと取得データの説明
- **SAST スキャン結果**（対象: 本リポジトリの TypeScript ソース＋ビルド成果物）
- 必要に応じて DAST / 構成レビュー

### 4.4 是正 → LoV
1. 検出された指摘を是正（多くは設定・依存パッケージ更新・ドキュメント補強）
2. 再スキャンで解消を確認
3. ラボが **Letter of Validation（LoV）** を発行し Google に連携
4. Google が OAuth 検証を完了 → 「未確認アプリ」警告が消える

---

## 5. 本アプリの ASVS 対応状況（強み・確認ポイント）

CASA（ASVS L2）で問われる主要項目と本アプリの実態。多くは**設計上すでに満たしている**（`SECURITY.md`）。

| ASVS 観点 | 本アプリの状態 | 確認/対応 |
|-----------|--------------|-----------|
| 秘密情報のハードコード禁止 | クライアントシークレット不使用（implicit flow）。`client_id` は公開値 | ◎ `auth.ts` |
| トークンのログ出力・外部送信禁止 | `console.log` 出力禁止・外部送信なし | 要レビュー（ログに token が出ていないか） |
| トークンの保存 | `chrome.storage.session` のみ（揮発）。永続平文保存なし | ◎ `auth.ts` |
| 通信の TLS / 宛先限定 | `https://www.googleapis.com/*` のみ | ◎ `manifest.json` host_permissions |
| 権限最小化 | `identity` / `storage` のみ、`content_scripts` は drive.google.com 限定 | ◎ `manifest.json` |
| 取得コンテンツ実行リスク | Drive 由来の JS は、不透明オリジンのサンドボックス（`sandbox.html`。`allow-same-origin` なし・`connect-src 'none'`）でだけ実行する。拡張オリジン（`chrome-extension://`）では、応答の CSP（`script-src 'none'` など）・script／worker 系の要求への `403`・JS の MIME の `text/plain` への置き換えで実行させない | ◎ `SECURITY.md` 3.5／4 節、`SANDBOX_PREVIEW.md`。拡張オリジンで動くのは同梱のコード（Mermaid のランタイムなど）だけ（`SECURITY.md` 4.5 節） |
| 依存パッケージの既知脆弱性 | ビルド依存（esbuild 等） | 申請前に `npm audit` で確認・更新 |

> 「取得したコンテンツ（Drive 由来の JS）をどこで実行するか」は評価で問われ得る。データフロー図で「拡張オリジンでは実行せず、トークンにも拡張 API にも届かないサンドボックスでだけ実行する」「外部に出さない」ことを明示し、`SECURITY.md` 3.5／4 節の対策を添えると説明しやすい。

---

## 6. 申請前チェックリスト

- [x] `docs/PRIVACY.md` を作成（草案）／ — Web 公開して URL 化は未（連絡先・URL 確定後）
- [ ] ドメイン所有権を確認
- [ ] 同意画面のブランディング（名前・ロゴ・サポート/連絡先メール）を確定
- [x] スコープ利用目的の文面を用意（`VERIFICATION_ASSETS.md` 2章）
- [ ] デモ動画を撮影（台本: `VERIFICATION_ASSETS.md` 3章）
- [x] `npm audit` を実施 — 検出された脆弱性は **devDependencies のみ（esbuild/vite/vitest）で配布バンドルに非同梱**。本番依存は `marked` のみで指摘なし。`npm audit fix --force` は破壊的変更のため要判断（CASA 必須ではない）
  - 追記（2026-11-30 時点）: 本番依存は `marked` と `mermaid` の 2 つ。依存を更新したあとの `npm audit` は 0 件
- [x] トークンのログ出力なしを確認（`console.*` は `service-worker.ts` のエラー出力1件のみ・トークン非出力）
  - 追記（2026-11-30 時点）: `service-worker.ts` の `console.*` は 3 か所（従来表示への切り替え 2 か所・エラー 1 か所）。出すのは理由コード・例外のクラス名・状態コードだけで、トークン・`err.message`・URL・パス・ID は出さない（`SERVICE_WORKER.md` 4 節の「ログ」）。このほか `preview/mermaid-runtime.ts` に図の描画失敗のログが 1 か所ある。出すのは例外のクラス名だけで、例外そのもの・`err.message`（図のソースが入りうる）は出さない（トークンは扱わない。`MERMAID.md` 6 節）
- [ ] アーキテクチャ/データフロー図を用意（`ARCHITECTURE.md` ベース）
- [ ] GCP で OAuth 検証を提出（人間）
- [ ] 届いた CASA メールの指示（Tier・ポータル・期限）に従い実施（人間）

---

## 7. 更新（年次）

- LoV の有効期限は概ね **12 か月**。期限前に再評価（再スキャン・再申請）が必要
- スコープ・データフロー・依存に変更があれば再評価時に反映
- 更新を失念すると restricted スコープの利用が制限されうるため、期限をカレンダー管理する

---

## 8. 関連

`DISTRIBUTION.md`（フェーズ・スコープ判断）/ `PUBLISHING.md`（公開2ルート）/ `SECURITY.md`（権限・トークン）/ `AUTH.md`（認証実装）/ `PRIVACY.md`（要作成）/ `ARCHITECTURE.md`（構成図の元）
