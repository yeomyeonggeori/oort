// =============================================================================
// 탭 공통 잠금 (꾸미기 CZ-2 #6186). 같은 기기의 탭들이 함께 쓰는 항목(내 테마 목록 · 외양 기록)을 「최신 기록 읽기 → 합치기 → 쓰기」
// 한 번으로 고칠 때 그 한 번을 감싼다. 감싸는 일은 **동기**여야 한다: 두 가지 잠금 모두 그 동안에만 다른 탭을 기다리게 한다.
//
//   1. Web Locks(`navigator.locks`): 보안 맥락(https · localhost)의 브라우저.
//   2. IndexedDB 읽기쓰기 트랜잭션: Web Locks가 없는 곳(보안 맥락이 아닌 http 셀프호스트 · 옛 엔진). 같은 저장소의 읽기쓰기
//      트랜잭션은 탭 사이에서도 한 번에 하나만 돈다. 요청의 `onsuccess` 안에서 감싼 일을 돌리면 트랜잭션이 끝나기 전에는 다른 탭의
//      트랜잭션이 시작하지 못한다.
//
// 둘 다 없거나 잠금을 얻기 전에 거절되면 `{ ran: false }`다: 감싼 일을 돌리지 않는다. 잠금 없이 쓸지(외양 기록) 실패를 말할지
// (내 테마 목록)는 부르는 쪽이 정한다. 잠금은 다시 들어갈 수 없다: 감싼 일 안에서 이 함수를 다시 부르지 않는다.
// =============================================================================

export type TabLockOutcome<T> = { ran: true; value: T } | { ran: false };

const LOCK_NAME = "momo.web.theme.write";
const DB_NAME = "momo.web.theme.lock";
const DB_STORE = "lock";

function webLocks(): LockManager | null {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks && typeof locks.request === "function" ? locks : null;
}

function database(): IDBFactory | null {
  try {
    return typeof indexedDB === "undefined" || !indexedDB ? null : indexedDB;
  } catch {
    return null;
  }
}

/** 탭 공통 잠금을 쓸 수 있는 환경인가(얻을 수 있는지는 해 봐야 안다). */
export function tabLockAvailable(): boolean {
  return webLocks() !== null || database() !== null;
}

function viaIndexedDb<T>(factory: IDBFactory, critical: () => T): Promise<TabLockOutcome<T>> {
  return new Promise((resolve, reject) => {
    let outcome: TabLockOutcome<T> = { ran: false };
    let failure: { error: unknown } | null = null;
    let open: IDBOpenDBRequest;
    try {
      open = factory.open(DB_NAME, 1);
    } catch {
      return resolve({ ran: false });
    }
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains(DB_STORE)) open.result.createObjectStore(DB_STORE);
    };
    open.onerror = () => resolve({ ran: false });
    open.onblocked = () => resolve({ ran: false });
    open.onsuccess = () => {
      const db = open.result;
      const finish = () => {
        db.close();
        if (failure) reject(failure.error);
        else resolve(outcome);
      };
      try {
        const tx = db.transaction(DB_STORE, "readwrite");
        const put = tx.objectStore(DB_STORE).put(1, "write");
        put.onsuccess = () => {
          try {
            outcome = { ran: true, value: critical() };
          } catch (error) {
            failure = { error };
          }
        };
        tx.oncomplete = finish;
        tx.onerror = finish;
        tx.onabort = finish;
      } catch {
        db.close();
        resolve({ ran: false });
      }
    };
  });
}

/**
 * `critical`을 탭 공통 잠금 안에서 한 번 돌린다(동기 함수만). 잠금을 얻지 못하면 돌리지 않고 `{ ran: false }`, 돌았으면 그 값이다.
 * `critical`이 던진 것은 그대로 거절로 돌아온다.
 */
export function withTabLock<T>(critical: () => T): Promise<TabLockOutcome<T>> {
  const locks = webLocks();
  if (locks) {
    let ran = false;
    return Promise.resolve()
      .then(() =>
        locks.request(LOCK_NAME, () => {
          ran = true;
          return critical();
        })
      )
      .then(
        (value): TabLockOutcome<T> => ({ ran: true, value }),
        (error: unknown): TabLockOutcome<T> => {
          if (ran) throw error;
          return { ran: false };
        }
      );
  }
  const factory = database();
  return factory ? viaIndexedDb(factory, critical) : Promise.resolve({ ran: false });
}
