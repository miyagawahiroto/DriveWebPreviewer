// 処理中の表示を「遅らせて出す・一度出したら最低限の時間は出し続ける」ための部品（docs/UI.md 1 節）。
// DOM には触らず、表示と非表示は呼び出し側のコールバックに任せる。
// - start() から delayMs 経っても stop() されなければ show() を呼ぶ（短い処理でちらつかせない）
// - show() のあとは、minVisibleMs 経つまで hide() を呼ばない（一瞬だけ出て消えるのを防ぐ）

export interface BusyIndicatorOptions {
  /** 処理中の表示を出す。 */
  show: () => void;
  /** 処理中の表示を消す。show() を呼んだあとにだけ、1 回呼ぶ。 */
  hide: () => void;
  /** start() からこの時間（ミリ秒）経っても終わらなければ show() を呼ぶ。既定 200。 */
  delayMs?: number;
  /** show() のあと、少なくともこの時間（ミリ秒）は hide() を呼ばない。既定 500。 */
  minVisibleMs?: number;
}

export interface BusyIndicator {
  /** 処理の開始。delayMs 後の show() を予約する。進行中に呼んでも何もしない。 */
  start(): void;
  /**
   * 処理の終了。表示前なら予約を取り消し、表示中なら最低表示時間を待ってから hide() する。
   * hide() まで済んだら解決する。何度呼んでも hide() は 1 回だけ。
   */
  stop(): Promise<void>;
}

type State = "idle" | "waiting" | "visible" | "stopping";

export function createBusyIndicator({
  show,
  hide,
  delayMs = 200,
  minVisibleMs = 500,
}: BusyIndicatorOptions): BusyIndicator {
  let state: State = "idle";
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  /** 表示してから minVisibleMs 経ったか。 */
  let minVisibleElapsed = false;
  /** 最低表示時間を待っている stop() の続き。 */
  let afterMinVisible: (() => void) | undefined;
  let stopping: Promise<void> = Promise.resolve();

  const finish = (): void => {
    state = "idle";
    hide();
  };

  return {
    start() {
      if (state !== "idle") return;
      state = "waiting";
      showTimer = setTimeout(() => {
        showTimer = undefined;
        state = "visible";
        minVisibleElapsed = false;
        show();
        setTimeout(() => {
          minVisibleElapsed = true;
          const resume = afterMinVisible;
          afterMinVisible = undefined;
          resume?.();
        }, minVisibleMs);
      }, delayMs);
    },

    stop() {
      switch (state) {
        case "waiting":
          clearTimeout(showTimer);
          showTimer = undefined;
          state = "idle";
          return Promise.resolve();
        case "visible":
          if (minVisibleElapsed) {
            finish();
            return Promise.resolve();
          }
          state = "stopping";
          stopping = new Promise<void>((resolve) => {
            afterMinVisible = () => {
              finish();
              resolve();
            };
          });
          return stopping;
        case "stopping":
          return stopping;
        case "idle":
          return Promise.resolve();
      }
    },
  };
}
