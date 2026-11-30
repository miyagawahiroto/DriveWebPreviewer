// ポップアップ UI のロジック
// 認証状態の表示とサインインを行う（docs/UI.md）。

import type {
  AuthStateResponse,
  GetAuthStateMessage,
  SignInMessage,
  StartDemoMessage,
  StartPreviewResponse,
} from "../types/message.js";

const statusEl = document.getElementById("status") as HTMLDivElement;
const signinBtn = document.getElementById("signin") as HTMLButtonElement;
const demoBtn = document.getElementById("demo") as HTMLButtonElement;
const optionsLink = document.getElementById("open-options") as HTMLAnchorElement;
let signInRequested = false;

function renderStatus(signedIn: boolean): void {
  if (signedIn) {
    statusEl.innerHTML = '<span class="signed-in">サインイン済み</span>';
    signinBtn.style.display = "none";
  } else {
    statusEl.innerHTML = '<span class="signed-out">未サインイン</span>';
    signinBtn.style.display = "block";
  }
}

function refresh(): void {
  const message: GetAuthStateMessage = { type: "get_auth_state" };
  chrome.runtime.sendMessage(message, (res: AuthStateResponse | undefined) => {
    // 初回の状態取得が遅れても、サインイン操作の表示を上書きしない。
    if (chrome.runtime.lastError || signInRequested || !res) return;
    renderStatus(res.signedIn);
  });
}

signinBtn.addEventListener("click", async () => {
  signInRequested = true;
  signinBtn.disabled = true;
  statusEl.textContent = "サインイン中…";
  const message: SignInMessage = { type: "sign_in" };
  try {
    const res: AuthStateResponse | undefined = await chrome.runtime.sendMessage(message);
    renderStatus(res?.signedIn ?? false);
    if (res?.error) statusEl.textContent = res.error;
  } catch {
    // 認証画面が開いて popup が閉じても、background で認証は続く。
    renderStatus(false);
  } finally {
    signinBtn.disabled = false;
  }
});

demoBtn.addEventListener("click", () => {
  const message: StartDemoMessage = { type: "start_demo" };
  chrome.runtime.sendMessage(message, (res: StartPreviewResponse | undefined) => {
    if (chrome.runtime.lastError || !res?.ok) {
      statusEl.textContent = `デモの起動に失敗しました: ${res?.error ?? chrome.runtime.lastError?.message ?? "不明なエラー"}`;
    }
  });
});

optionsLink.addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

refresh();
