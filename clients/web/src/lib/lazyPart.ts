import type { ComponentType } from "react";
import { loadChunk, reloadForRefusedChunks } from "./refusedChunks";

// 첫 묶음 밖에 두는 화면 · 창 하나를 받는 자리 (#8029). `React.lazy`를 쓰지 않는 까닭은 둘이다.
//
//   1. 이미 받은 것(한가할 때 미리 받은 화면)은 뼈대 없이 **같은 그리기에서** 선다. `React.lazy`는 받아 둔 묶음도 한 번은
//      멈췄다 그려서 화면을 옮길 때마다 뼈대가 한 번 번쩍인다.
//   2. 실패를 기억하지 않는다. `React.lazy`는 한 번 거절된 묶음을 영영 거절로 들고 있다.
//
// 브라우저도 실패한 `import()`를 문서가 살아 있는 동안 기억할 수 있다(`i18n/README.md` #4915). 그래서 다시 시도는
// 제자리에서 한 번 더 부르고, 또 거절되면 서버가 답할 때만 새 문서로 간다(`refusedChunks.ts`). 새 판이 배포되어 옛 묶음 이름이
// 서버에서 사라진 경우도 이 길로 풀린다. 서버가 답하지 않으면(오프라인) 화면을 잃지 않게 그 자리에 머문다.

type Load<P> = () => Promise<ComponentType<P>>;

export type PartState<P> =
  | { status: "waiting"; Part: null }
  | { status: "failed"; Part: null; busy: boolean }
  | { status: "ready"; Part: ComponentType<P> };

export interface LazyPart<P> {
  getState(): PartState<P>;
  subscribe(listener: () => void): () => void;
  /** 필요해졌다: 받는 중이면 합류하고, 앞서 실패했으면 다시 받는다. 또 실패하면 그때 알린다. */
  need(): void;
  /** 미리 받는다. 실패해도 화면에 알리지 않는다: 정말 필요해졌을 때 다시 받는다. */
  preload(): Promise<void>;
  /** 사람이 「다시 시도」를 눌렀다. */
  retry(): Promise<void>;
}

/** 미리 받을 수 있는 것: `createLazyPart` · `lazyScreen` · `lazyDialog`가 낸 부품. */
interface Preloadable {
  preload(): Promise<void>;
}

/**
 * 곧 누를 것을 받아 둔다(#8029): 그것을 여는 메뉴가 열릴 때. 오프라인이면 받지 않는다(브라우저가 실패를 기억할 수 있다, `preloadWhenIdle`과 같은
 * 까닭).
 */
export function warm(...parts: readonly Preloadable[]): void {
  if (navigator.onLine !== false) for (const part of parts) void part.preload();
}

/** 마우스가 올라오거나 초점이 오면 받아 두게 하는 속성. 누르는 자리나 그것을 감싼 칸에 펼친다. */
export function warmOn(...parts: readonly Preloadable[]): { onPointerEnter: () => void; onFocus: () => void } {
  const now = () => warm(...parts);
  return { onPointerEnter: now, onFocus: now };
}

export function createLazyPart<P>(
  load: Load<P>,
  /** 새 문서로 간다. 가지 못하면(서버가 답하지 않음) `false`다. */
  reload: () => Promise<boolean> = reloadForRefusedChunks
): LazyPart<P> {
  let state: PartState<P> = { status: "waiting", Part: null };
  let pending: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: PartState<P>) => {
    state = next;
    listeners.forEach((listener) => listener());
  };
  const request = (): Promise<boolean> => {
    if (state.status === "ready") return Promise.resolve(true);
    pending ??= loadChunk(load)
      .then((Part) => {
        set({ status: "ready", Part });
        return true;
      }, () => false)
      .finally(() => {
        pending = null;
      });
    return pending;
  };
  const fail = () => set({ status: "failed", Part: null, busy: false });
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    need() {
      if (state.status === "ready" || (state.status === "failed" && state.busy)) return;
      if (state.status === "failed") set({ status: "waiting", Part: null });
      void request().then((ok) => {
        if (!ok) fail();
      });
    },
    async preload() {
      await request();
    },
    async retry() {
      if (state.status !== "failed" || state.busy) return;
      // 단추가 선 채로(누른 자리의 초점 그대로) 다시 받는다.
      set({ status: "failed", Part: null, busy: true });
      if (await request()) return;
      await reload();
      fail();
    },
  };
}
