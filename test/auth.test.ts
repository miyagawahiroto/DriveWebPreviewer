import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REDIRECT_URL = "https://extension.chromiumapp.org/";
const TOKEN_STORAGE_KEY = "dwp_oauth_token";
const FLOW_ALREADY_OPEN_ERROR = "Only one web auth flow is allowed at a time.";
const FLOW_ALREADY_OPEN_MESSAGE =
  "Google のサインイン画面がすでに開いています。サインインを完了するか画面を閉じてから、もう一度お試しください。";

type FlowCallback = (responseUrl?: string) => void;

function createChromeMock() {
  const storage: Record<string, unknown> = {};
  const session = {
    async get(key: string) {
      return { [key]: storage[key] };
    },
    async set(items: Record<string, unknown>) {
      Object.assign(storage, items);
    },
    async remove(key: string) {
      delete storage[key];
    },
  };

  const runtime: { lastError: { message: string } | undefined } = { lastError: undefined };
  let pendingFlow: { callback: FlowCallback; state: string | null } | undefined;
  let overlapCount = 0;
  const launchWebAuthFlow = vi.fn((details: chrome.identity.WebAuthFlowDetails, callback: FlowCallback) => {
    if (pendingFlow) {
      overlapCount += 1;
      runtime.lastError = { message: FLOW_ALREADY_OPEN_ERROR };
      try {
        callback();
      } finally {
        runtime.lastError = undefined;
      }
      return;
    }
    pendingFlow = { callback, state: new URL(details.url).searchParams.get("state") };
  });

  return {
    chrome: {
      identity: { launchWebAuthFlow, getRedirectURL: () => REDIRECT_URL },
      runtime,
      storage: { session },
    },
    get flowModes() {
      return launchWebAuthFlow.mock.calls.map(([details]) => details.interactive);
    },
    get overlapCount() {
      return overlapCount;
    },
    completeFlow(fragment: string, options: { state?: string | null; inQuery?: boolean } = {}) {
      if (!pendingFlow) throw new Error("進行中の認証フローがありません。");
      const { callback, state: sentState } = pendingFlow;
      const { state = sentState, inQuery = false } = options;
      pendingFlow = undefined;
      const redirect = new URL(REDIRECT_URL);
      const params = new URLSearchParams(fragment);
      if (state !== null) (inQuery ? redirect.searchParams : params).set("state", state);
      redirect.hash = params.toString();
      callback(redirect.href);
    },
    cacheToken(accessToken: string) {
      return session.set({
        [TOKEN_STORAGE_KEY]: { accessToken, expiresAt: Date.now() + 3_600_000 },
      });
    },
  };
}

let chromeMock: ReturnType<typeof createChromeMock>;
let auth: typeof import("../src/lib/auth.js");

beforeEach(async () => {
  vi.resetModules();
  chromeMock = createChromeMock();
  vi.stubGlobal("chrome", chromeMock.chrome);
  auth = await import("../src/lib/auth.js");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OAuth state の検証", () => {
  it.each([false, true])("認可 URL とリダイレクトの state が一致すれば保存する（クエリ: %s）", async (inQuery) => {
    const token = auth.getToken();
    const launch = chromeMock.chrome.identity.launchWebAuthFlow;
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    const state = new URL(launch.mock.calls[0][0].url).searchParams.get("state");
    expect(state).toMatch(/^[0-9a-f]{32}$/);
    chromeMock.completeFlow("access_token=verified-token", { inQuery });

    await expect(token).resolves.toBe("verified-token");
    const stored = await chromeMock.chrome.storage.session.get(TOKEN_STORAGE_KEY);
    expect(stored[TOKEN_STORAGE_KEY]).toMatchObject({ accessToken: "verified-token" });
  });

  it.each(["different", null])("state が異なるか欠落していれば保存しない（%s）", async (state) => {
    const token = auth.getToken();
    const rejected = expect(token).rejects.toThrow("oauth state mismatch");
    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false]));
    chromeMock.completeFlow("access_token=unverified-token", { state });

    await rejected;
    const stored = await chromeMock.chrome.storage.session.get(TOKEN_STORAGE_KEY);
    expect(stored[TOKEN_STORAGE_KEY]).toBeUndefined();
  });
});

describe("認証フローの同時実行制御", () => {
  it("10 本の非対話要求が 1 本のフローと結果を共有する", async () => {
    const requests = Array.from({ length: 10 }, () => auth.getToken(false));

    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false]));
    chromeMock.completeFlow("access_token=silent-token");

    await expect(Promise.all(requests)).resolves.toEqual(Array(10).fill("silent-token"));
    expect(chromeMock.flowModes).toEqual([false]);
    expect(chromeMock.overlapCount).toBe(0);
  });

  it("2 本の ensureToken が非対話の失敗後に同じ対話フローを使う", async () => {
    const requests = [auth.ensureToken(), auth.ensureToken()];

    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false]));
    chromeMock.completeFlow("error=interaction_required");
    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false, true]));
    const [silent, interactive] = chromeMock.chrome.identity.launchWebAuthFlow.mock.calls;
    const silentState = new URL(silent[0].url).searchParams.get("state");
    const interactiveState = new URL(interactive[0].url).searchParams.get("state");
    expect(interactiveState).not.toBe(silentState);
    chromeMock.completeFlow("access_token=interactive-token");

    await expect(Promise.all(requests)).resolves.toEqual(["interactive-token", "interactive-token"]);
    expect(chromeMock.flowModes).toEqual([false, true]);
    expect(chromeMock.overlapCount).toBe(0);
  });

  it("非対話フローの成功を待つ対話要求は同じトークンを得る", async () => {
    const silent = auth.getToken(false);
    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false]));

    const interactive = auth.getToken(true);
    chromeMock.completeFlow("access_token=silent-token");

    await expect(Promise.all([silent, interactive])).resolves.toEqual(["silent-token", "silent-token"]);
    expect(chromeMock.flowModes).toEqual([false]);
    expect(chromeMock.overlapCount).toBe(0);
  });

  it("待機中の対話要求は非対話の失敗後に 1 本の対話フローを共有する", async () => {
    const silent = auth.getToken(false);
    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false]));

    const interactive = [auth.getToken(true), auth.getToken(true)];
    const lateSilent = auth.getToken(false);
    const silentResults = Promise.allSettled([silent, lateSilent]);
    chromeMock.completeFlow("error=interaction_required");

    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false, true]));
    const joinedInteractive = auth.getToken(false);
    chromeMock.completeFlow("access_token=interactive-token");

    expect(await silentResults).toEqual(Array(2).fill({
      status: "rejected",
      reason: new Error("oauth error: interaction_required"),
    }));
    await expect(Promise.all([...interactive, joinedInteractive])).resolves.toEqual(Array(3).fill("interactive-token"));
    expect(chromeMock.flowModes).toEqual([false, true]);
    expect(chromeMock.overlapCount).toBe(0);
  });

  it("非対話フローの失敗を共有し、その後の要求で再取得できる", async () => {
    const requests = [auth.getToken(false), auth.getToken(false)];
    const results = Promise.allSettled(requests);
    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false]));
    chromeMock.completeFlow("error=interaction_required");

    const [first, second] = await results;
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    if (first.status === "rejected" && second.status === "rejected") {
      expect(first.reason).toEqual(new Error("oauth error: interaction_required"));
      expect(second.reason).toBe(first.reason);
    }
    expect(chromeMock.flowModes).toEqual([false]);

    const retry = auth.getToken(false);
    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false, false]));
    chromeMock.completeFlow("access_token=retry-token");
    await expect(retry).resolves.toBe("retry-token");
    expect(chromeMock.overlapCount).toBe(0);
  });

  it("対話に切り替える直前にキャッシュを再確認する", async () => {
    const silent = auth.getToken(false);
    await vi.waitFor(() => expect(chromeMock.flowModes).toEqual([false]));

    const interactive = auth.getToken(true);
    const silentResult = expect(silent).rejects.toThrow("oauth error: interaction_required");
    await chromeMock.cacheToken("cached-while-waiting");
    chromeMock.completeFlow("error=interaction_required");

    await silentResult;
    await expect(interactive).resolves.toBe("cached-while-waiting");
    expect(chromeMock.flowModes).toEqual([false]);
  });

  it("有効なキャッシュがあれば認証フローを起動しない", async () => {
    await chromeMock.cacheToken("cached-token");

    await expect(auth.getToken(false)).resolves.toBe("cached-token");
    await expect(auth.getToken(true)).resolves.toBe("cached-token");
    expect(chromeMock.flowModes).toEqual([]);
  });

  it("別の認証フローが開いているときの lastError を日本語に置き換える", async () => {
    chromeMock.chrome.identity.launchWebAuthFlow({ url: REDIRECT_URL, interactive: true }, () => {});

    await expect(auth.getToken(false)).rejects.toThrow(new Error(FLOW_ALREADY_OPEN_MESSAGE));
    expect(chromeMock.flowModes).toEqual([true, false]);
    expect(chromeMock.overlapCount).toBe(1);
    chromeMock.completeFlow("access_token=external-token");
  });

  it("lastError の文中にある重複エラーを判定する", () => {
    expect(auth.isAuthFlowAlreadyOpen(`Chrome: ${FLOW_ALREADY_OPEN_ERROR} Try again.`)).toBe(true);
    expect(auth.isAuthFlowAlreadyOpen("User cancelled.")).toBe(false);
    expect(auth.isAuthFlowAlreadyOpen(undefined)).toBe(false);
  });
});
