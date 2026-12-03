// 시험 전용: 탭 공통 잠금의 대역 두 벌(Web Locks · IndexedDB 읽기쓰기 트랜잭션, #6186).
//
// 두 대역 모두 한 번에 하나만 쥐고 들어온 차례로 돌며, 다음 차례는 매크로 태스크 하나를 두고 시작한다(다른 탭이 끼어들 틈).
// `held()`는 지금 누가 잠금을 쥐고 있는가다: 시험이 저장소 쓰기마다 그것을 재서 「쓰기는 늘 잠금 안에서」를 단정한다
// (잠금 요청 이름 · 횟수만 보면 쓰기를 잠금이 풀린 뒤로 옮겨도 초록이다). `hold()`는 잠금을 붙잡아 다음 차례를 기다리게 하고,
// 돌려준 함수를 부르면 놓는다. `idle()`은 줄이 빌 때까지 기다린다.

export interface LockDouble {
  held(): boolean;
  requests: string[];
  hold(): () => void;
  idle(): Promise<void>;
}

const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function queue() {
  let tail: Promise<unknown> = Promise.resolve();
  let holding = 0;
  return {
    held: () => holding > 0,
    /** 앞 차례가 끝난 뒤 `body`를 쥔 채로 돌린다. */
    enqueue<T>(body: (enter: () => void, leave: () => void) => Promise<T>): Promise<T> {
      const run = tail.then(macrotask).then(() =>
        body(
          () => {
            holding += 1;
          },
          () => {
            holding -= 1;
          }
        )
      );
      tail = run.catch(() => undefined);
      return run;
    },
    hold(): () => void {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      tail = tail.then(() => gate);
      return release;
    },
    async idle(): Promise<void> {
      for (;;) {
        const seen = tail;
        await seen;
        await macrotask();
        if (seen === tail) return;
      }
    },
  };
}

/** `navigator.locks`의 대역. 콜백이 돌려준 약속이 끝날 때까지 쥔다. */
export function installWebLocks(): LockDouble {
  const line = queue();
  const requests: string[] = [];
  const locks = {
    request(name: string, callback: () => unknown) {
      requests.push(name);
      return line.enqueue(async (enter, leave) => {
        enter();
        try {
          return await callback();
        } finally {
          leave();
        }
      });
    },
  };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  return { held: line.held, requests, hold: line.hold, idle: line.idle };
}

type Handler = ((event: unknown) => void) | null;

/**
 * `indexedDB`의 대역. 같은 저장소의 읽기쓰기 트랜잭션은 한 번에 하나만 돈다(브라우저가 탭 사이에서 지키는 규칙): 요청의
 * `onsuccess`부터 트랜잭션의 `oncomplete`까지가 쥔 구간이다.
 */
export function installIndexedDb(): LockDouble {
  const line = queue();
  const requests: string[] = [];
  const stores = new Set<string>();
  const factory = {
    open(name: string) {
      requests.push(name);
      const request: { result: unknown; error: unknown; onsuccess: Handler; onerror: Handler; onupgradeneeded: Handler; onblocked: Handler } = {
        result: undefined,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      setTimeout(() => {
        const db = {
          objectStoreNames: { contains: (store: string) => stores.has(store) },
          createObjectStore(store: string) {
            stores.add(store);
            return {};
          },
          close() {},
          transaction(store: string) {
            if (!stores.has(store)) throw new DOMException("no store", "NotFoundError");
            const tx: { error: unknown; oncomplete: Handler; onerror: Handler; onabort: Handler; objectStore(): { put(): unknown } } = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: () => ({
                put() {
                  const put: { result: unknown; onsuccess: Handler; onerror: Handler } = { result: undefined, onsuccess: null, onerror: null };
                  void line.enqueue(async (enter, leave) => {
                    enter();
                    try {
                      put.onsuccess?.({ target: put });
                      await macrotask();
                    } finally {
                      leave();
                    }
                    tx.oncomplete?.({ target: tx });
                  });
                  return put;
                },
              }),
            };
            return tx;
          },
        };
        request.result = db;
        if (stores.size === 0) request.onupgradeneeded?.({ target: request });
        request.onsuccess?.({ target: request });
      }, 0);
      return request;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", { value: factory, configurable: true });
  return { held: line.held, requests, hold: line.hold, idle: line.idle };
}

/** 두 대역을 걷는다. */
export function uninstallTabLocks(): void {
  Reflect.deleteProperty(navigator, "locks");
  Reflect.deleteProperty(globalThis, "indexedDB");
}
