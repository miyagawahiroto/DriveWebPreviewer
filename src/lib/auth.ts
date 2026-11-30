// chrome.identity.launchWebAuthFlow による OAuth トークン管理（implicit flow）
// 方針・背景は docs/AUTH.md を参照。トークンは外部送信せず、再利用は chrome.storage.session のみ。
//
// getAuthToken は Google の「OAuth カスタム URI スキーム制限」により
// 「Error 400: invalid_request / Custom URI scheme is not supported on Chrome apps」で
// 失敗する（とくに Chrome 以外の Chromium ブラウザ）。そのため launchWebAuthFlow に移行している。

// Web アプリケーション型 OAuth クライアント ID（公開値）。ビルド時に build.mjs が注入する
// （dev: DWP_DEV_CLIENT_ID / release: DWP_RELEASE_CLIENT_ID、いずれも .env.local 由来）。
// 管理者が Google Cloud Console で「ウェブ アプリケーション(Web application)」型として作成し、
// 「承認済みのリダイレクト URI」に chrome.identity.getRedirectURL() の値
// （https://<拡張機能ID>.chromiumapp.org/）を登録すること。手順は docs/SETUP_OAUTH.md。
// 注意: 旧来の「Chrome 拡張機能」型クライアント ID では launchWebAuthFlow は通らない。
const OAUTH_CLIENT_ID = __OAUTH_CLIENT_ID__;
// 「Web プレビュー」ボタンで現在開いているフォルダ ID から即プレビューするため drive.readonly を使う。
// スコープ変更は人間が判断する（CLAUDE.md）。一般公開時は restricted スコープのため CASA が必要。
const OAUTH_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"];
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

/** 取得済みトークンの保存キー（chrome.storage.session）。 */
const TOKEN_STORAGE_KEY = "dwp_oauth_token";
/** 失効判定の安全マージン（ミリ秒）。期限ギリギリのトークンを使わない。 */
const EXPIRY_SKEW_MS = 60_000;
/** expires_in が得られないときのフォールバック有効期間（秒）。 */
const DEFAULT_EXPIRES_IN = 3600;
const AUTH_FLOW_ALREADY_OPEN =
  "Google のサインイン画面がすでに開いています。サインインを完了するか画面を閉じてから、もう一度お試しください。";

let silentFlight: Promise<string> | undefined;
// 非対話フローの終了を待っている対話要求も、この Promise を共有する。
let interactiveFlight: Promise<string> | undefined;

interface StoredToken {
  accessToken: string;
  /** epoch ミリ秒。 */
  expiresAt: number;
}

async function readStoredToken(): Promise<StoredToken | null> {
  const obj = await chrome.storage.session.get(TOKEN_STORAGE_KEY);
  const t = obj[TOKEN_STORAGE_KEY] as StoredToken | undefined;
  if (t && typeof t.accessToken === "string" && typeof t.expiresAt === "number") {
    return t;
  }
  return null;
}

async function writeStoredToken(token: StoredToken | null): Promise<void> {
  if (token) {
    await chrome.storage.session.set({ [TOKEN_STORAGE_KEY]: token });
  } else {
    await chrome.storage.session.remove(TOKEN_STORAGE_KEY);
  }
}

function isValid(token: StoredToken | null): token is StoredToken {
  return token !== null && token.expiresAt - EXPIRY_SKEW_MS > Date.now();
}

/** implicit flow の認可 URL を組み立てる。 */
function buildAuthUrl(interactive: boolean, state: string): string {
  const params = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    response_type: "token",
    redirect_uri: chrome.identity.getRedirectURL(),
    scope: OAUTH_SCOPES.join(" "),
    state,
  });
  // 非対話時は UI を出さずに（既存セッションがあれば）サイレント取得する。
  if (!interactive) params.set("prompt", "none");
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

/** Chrome が別の認証フローの進行中に返すエラーかを判定する。 */
export function isAuthFlowAlreadyOpen(message: string | undefined): boolean {
  return message?.includes("Only one web auth flow is allowed at a time") ?? false;
}

/** launchWebAuthFlow を Promise でラップし、リダイレクト URL を返す。 */
function launchFlow(interactive: boolean, state: string): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    chrome.identity.launchWebAuthFlow(
      { url: buildAuthUrl(interactive, state), interactive },
      (responseUrl) => {
        const err = chrome.runtime.lastError;
        if (err || !responseUrl) {
          const message = err?.message;
          reject(new Error(isAuthFlowAlreadyOpen(message) ? AUTH_FLOW_ALREADY_OPEN : message ?? "auth flow failed"));
          return;
        }
        resolvePromise(responseUrl);
      },
    );
  });
}

/** リダイレクト URL のフラグメント（またはクエリ）からトークン/エラーを取り出す。 */
function parseRedirect(responseUrl: string, expectedState: string): StoredToken {
  const url = new URL(responseUrl);
  // implicit flow はフラグメント（#）に access_token / expires_in を載せる。
  const frag = new URLSearchParams(url.hash.replace(/^#/, ""));

  // エラーはフラグメント／クエリどちらにも来うる。error_description があれば原因を添える。
  // エラー応答はトークンを含まないため、state の照合より先に判定して本来の原因を伝える。
  const error = frag.get("error") ?? url.searchParams.get("error");
  if (error) {
    const desc = frag.get("error_description") ?? url.searchParams.get("error_description");
    throw new Error(`oauth error: ${error}${desc ? `: ${desc}` : ""}`);
  }

  // トークンを受け取る前に state を照合する（不一致・欠落なら保存しない）。
  const state = frag.get("state") ?? url.searchParams.get("state");
  if (state !== expectedState) throw new Error("oauth state mismatch");

  const accessToken = frag.get("access_token");
  if (!accessToken) throw new Error("no access_token in response");

  const expiresIn = Number(frag.get("expires_in") ?? DEFAULT_EXPIRES_IN);
  const ttl = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN;
  return { accessToken, expiresAt: Date.now() + ttl * 1000 };
}

async function retrieveToken(interactive: boolean): Promise<string> {
  // 非対話フローを待ってから対話に切り替える場合も、起動直前にキャッシュを確認する。
  const cached = await readStoredToken();
  if (isValid(cached)) return cached.accessToken;

  const randomBytes = crypto.getRandomValues(new Uint8Array(16));
  const state = Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const token = parseRedirect(await launchFlow(interactive, state), state);
  await writeStoredToken(token);
  return token.accessToken;
}

/**
 * OAuth アクセストークンを取得する。
 * 有効なキャッシュがあれば再利用し、無ければ launchWebAuthFlow で取得・キャッシュする。
 * 「Web プレビュー」起点で初回のみ同意を出すため、background からは `ensureToken()` を使う。
 * @param interactive 未認証時に同意/アカウント選択フローを表示するか（既定: false）
 */
export function getToken(interactive = false): Promise<string> {
  if (!interactive && silentFlight) return silentFlight;
  if (interactiveFlight) return interactiveFlight;

  if (interactive) {
    const attempt = silentFlight
      ? silentFlight.catch(() => retrieveToken(true))
      : retrieveToken(true);
    interactiveFlight = attempt.finally(() => {
      interactiveFlight = undefined;
    });
    return interactiveFlight;
  }

  silentFlight = retrieveToken(false).finally(() => {
    silentFlight = undefined;
  });
  return silentFlight;
}

/**
 * トークンを確実に得る。非対話で取れなければ対話的サインイン（同意画面）にフォールバックする。
 * 「Web プレビュー」操作（ユーザー操作起点）から呼ぶことで「押す→（初回のみ同意）→表示」を実現する。
 */
export async function ensureToken(): Promise<string> {
  try {
    return await getToken(false);
  } catch {
    return await getToken(true);
  }
}

/** 失効したトークンをキャッシュから除去する。drive-api が 401 時に呼ぶ。 */
export async function invalidate(token: string): Promise<void> {
  const cached = await readStoredToken();
  if (!cached || cached.accessToken === token) {
    await writeStoredToken(null);
  }
}

/**
 * キャッシュ済みのアクセストークンを破棄する（ローカルのサインアウト相当）。
 * 次回 getToken は再取得になる。
 * ただし Google 側のアプリ許可は残るため、初回の同意画面まで再現したい場合は併せて
 * https://myaccount.google.com/connections でアプリのアクセスを削除する。
 */
export async function signOut(): Promise<void> {
  await writeStoredToken(null);
}

/** サインイン済みか（非対話で取得できるか）を返す。popup の状態表示用。 */
export async function isSignedIn(): Promise<boolean> {
  try {
    await getToken(false);
    return true;
  } catch {
    return false;
  }
}
