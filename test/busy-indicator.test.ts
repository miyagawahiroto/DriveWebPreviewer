import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBusyIndicator } from "../src/lib/busy-indicator.js";

// 処理中表示の「遅らせて出す・最低限の表示時間」（docs/UI.md 1 節）。既定は 200ms／500ms。

function setup() {
  const show = vi.fn();
  const hide = vi.fn();
  const indicator = createBusyIndicator({ show, hide });
  return { show, hide, indicator };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("処理中表示の遅延と最低表示時間", () => {
  it("200ms 未満で終われば show も hide も呼ばない", async () => {
    const { show, hide, indicator } = setup();
    indicator.start();
    await vi.advanceTimersByTimeAsync(199);
    await indicator.stop();
    await vi.advanceTimersByTimeAsync(2000);

    expect(show).not.toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
  });

  it("200ms 経った時点で show を 1 回だけ呼ぶ", async () => {
    const { show, hide, indicator } = setup();
    indicator.start();
    indicator.start(); // 進行中の start は無視する
    await vi.advanceTimersByTimeAsync(199);
    expect(show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(show).toHaveBeenCalledOnce();
    expect(hide).not.toHaveBeenCalled();
  });

  it.each([0, 250, 499])("表示してから %ims で終わっても、500ms 経つまで hide しない", async (visibleMs) => {
    const { show, hide, indicator } = setup();
    indicator.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(show).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(visibleMs);

    const stopped = vi.fn();
    void indicator.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(500 - visibleMs - 1);
    expect(hide).not.toHaveBeenCalled();
    expect(stopped).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(hide).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledOnce();
  });

  it("表示してから 500ms を超えていれば、stop ですぐ hide する", async () => {
    const { hide, indicator } = setup();
    indicator.start();
    await vi.advanceTimersByTimeAsync(200 + 501);

    const stopping = indicator.stop();
    // タイマーを進めずに、その場で hide されている
    expect(hide).toHaveBeenCalledOnce();
    await expect(stopping).resolves.toBeUndefined();
  });

  it("stop を 2 回呼んでも hide は 1 回で、どちらの stop も終わる", async () => {
    const { hide, indicator } = setup();
    indicator.start();
    await vi.advanceTimersByTimeAsync(300);

    const first = indicator.stop();
    const second = indicator.stop();
    await vi.advanceTimersByTimeAsync(400);
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(hide).toHaveBeenCalledOnce();

    // 終わったあとにもう一度呼んでも hide は増えない
    await indicator.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(hide).toHaveBeenCalledOnce();
  });

  it("表示前に stop を 2 回呼んでも、あとから show されない", async () => {
    const { show, hide, indicator } = setup();
    indicator.start();
    await vi.advanceTimersByTimeAsync(100);
    await indicator.stop();
    await indicator.stop();
    await vi.advanceTimersByTimeAsync(2000);

    expect(show).not.toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
  });

  it("start せずに stop しても何も呼ばない", async () => {
    const { show, hide, indicator } = setup();
    await indicator.stop();
    expect(show).not.toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
  });

  it("delayMs と minVisibleMs を指定できる", async () => {
    const show = vi.fn();
    const hide = vi.fn();
    const indicator = createBusyIndicator({ show, hide, delayMs: 50, minVisibleMs: 100 });
    indicator.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(show).toHaveBeenCalledOnce();

    const stopping = indicator.stop();
    await vi.advanceTimersByTimeAsync(99);
    expect(hide).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(hide).toHaveBeenCalledOnce();
  });
});
