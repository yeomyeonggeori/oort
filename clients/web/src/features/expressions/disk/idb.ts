import {
  EXPRESSION_DISK_ACCESS,
  EXPRESSION_DISK_BUDGET_BYTES,
  EXPRESSION_DISK_LIFETIME_MS,
  EXPRESSION_DISK_PREFIX,
  EXPRESSION_DISK_STORES,
  expressionDiskName,
  isExpressionDiskName,
  isStoredDiskMeta,
  isText,
  planTrim,
  registeredDiskNames,
  shouldTouchLastRead,
  type DiskEntryMeta,
  type DiskImage,
  type ExpressionDiskBackend,
  type ExpressionDiskCompartment,
  type StoredDiskMeta,
} from "@momo/core/features/expressions/diskCache";
import { FIRST_SLOT, slotScopedName } from "@momo/core/lib/accountSet";

// =============================================================================
// 이모티콘 그림의 기기 캐시: IndexedDB 구현 (ADR-0218 §14 M5 「웹 구현에서 정해진 값」, #5455 B-1).
//
// 보관 칸 하나 = DB 하나(`oort-expr-img-v1.<워크스페이스>.<멤버>`). 지우기는 `deleteDatabase` 한 번이라 키 접두어를 훑다 놓치는 일이 없다.
// object store 둘: `meta`(키 → `{mime, size, writtenAt, lastReadAt}`)와 `blobs`(키 → `ArrayBuffer`). 둘로 나눈 까닭은 읽을 때마다 하는
// 「마지막 읽은 시각」 갱신이 바이트를 다시 쓰지 않게 하려는 것이고, 상한·수명 청소가 메타만 훑게 하려는 것이다.
// 바이트는 `ArrayBuffer`다: WebKit의 IndexedDB `Blob` 저장이 파일 참조 때문에 깨진 전례가 있어(`design/wallpaper/idb.ts`) 가장 이식성 있는 형태를 쓴다.
//
// 이 파일은 **잎(leaf)**이다: 앱 모듈을 import하지 않는다(`lib/session.ts`의 `clearSession`이 로그아웃 때 `signOut.ts`를 거쳐 여기까지 온다).
// 포트의 계약대로 **던지는 것은 `write` 하나**다. 읽기·청소·지우기는 어떤 실패도 「캐시 없음」으로 삼킨다.
// 이 IndexedDB가 실제 Tauri WKWebView(macOS)에서 앱 재시작을 넘어 남는지는 이 PR이 재지 못했다 `runtime-unverified`(ADR §14 M5).
// =============================================================================

const DB_VERSION = 1;
const META = EXPRESSION_DISK_STORES.meta;
const BLOBS = EXPRESSION_DISK_STORES.blobs;
const { read: READ, write: WRITE } = EXPRESSION_DISK_ACCESS;
/** `indexedDB.databases()`가 없는 엔진(Firefox 125 이하)을 위한 칸 이름 장부. 비밀이 아니다(이름에는 id 둘뿐). */
const REGISTRY_KEY = "oort.expressions.disk.names.v1";
/** 다른 탭이 칸을 열어 둬 `deleteDatabase`가 막혀도 흐름이 이만큼 이상 기다리지 않는다. */
const DESTROY_WAIT_MS = 3000;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("idb request"));
  });
}

/** 트랜잭션이 **끝난** 뒤에 풀린다(요청 성공과 디스크에 닿은 것은 다르다). */
function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("idb transaction"));
    tx.onabort = () => reject(tx.error ?? new Error("idb transaction aborted"));
  });
}

function readRegistry(): string[] {
  try {
    return registeredDiskNames(JSON.parse(localStorage.getItem(REGISTRY_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

function writeRegistry(names: readonly string[]): void {
  try {
    if (names.length === 0) localStorage.removeItem(REGISTRY_KEY);
    else localStorage.setItem(REGISTRY_KEY, JSON.stringify([...new Set(names)]));
  } catch {
    // 장부는 선택 사항이다(`databases()`가 있는 엔진은 그것으로 센다).
  }
}

function remember(name: string): void {
  const names = readRegistry();
  if (!names.includes(name)) writeRegistry([...names, name]);
}

function forget(name: string): void {
  writeRegistry(readRegistry().filter((known) => known !== name));
}

export function indexedDbExpressionDisk(
  factory?: IDBFactory | null,
  clock: () => number = () => Date.now(),
  limits: { budgetBytes?: number; lifetimeMs?: number } = {},
): ExpressionDiskBackend {
  const budgetBytes = limits.budgetBytes ?? EXPRESSION_DISK_BUDGET_BYTES;
  const lifetimeMs = limits.lifetimeMs ?? EXPRESSION_DISK_LIFETIME_MS;
  const idb = factory === undefined ? (globalThis.indexedDB ?? null) : factory;
  /** 이름 → 열린 연결의 약속. 닫히거나 지워지면 비운다. `null` 은 「그 칸이 없다」(읽으려고 열었다가 없던 칸이라 만들지 않았다) — 기억하지 않는다. */
  const connections = new Map<string, Promise<IDBDatabase | null>>();

  /**
   * 칸에 연결한다. **`create` 가 거짓이면 없는 칸을 만들지 않는다**(읽기·색인·지우기·청소가 이미 지워진 칸을 빈 DB 로 되살려 로그아웃 뒤에 칸 이름이 남지 않게 한다): 없던 칸이면 `null`.
   * 쓰기만 칸을 만든다.
   */
  function connect(name: string, create: boolean): Promise<IDBDatabase | null> {
    if (idb === null) return Promise.reject(new Error("indexedDB unavailable"));
    let opened = connections.get(name);
    if (opened === undefined) {
      opened = new Promise<IDBDatabase | null>((resolve, reject) => {
        let req: IDBOpenDBRequest;
        try {
          req = idb.open(name, DB_VERSION);
        } catch (error) {
          reject(error);
          return;
        }
        let missing = false;
        req.onupgradeneeded = (event) => {
          if (event.oldVersion === 0 && !create) {
            // 없던 칸을 읽으려고 만들지 않는다: 업그레이드를 중단하면 DB 는 만들어지지 않는다.
            missing = true;
            req.transaction?.abort();
            return;
          }
          const db = req.result;
          if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
          if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS);
        };
        req.onsuccess = () => {
          const db = req.result;
          // 다른 탭이 칸을 지우려 하면(`deleteDatabase`) 연결을 놓아 준다. 막지 않는다.
          db.onversionchange = () => {
            db.close();
            connections.delete(name);
          };
          db.onclose = () => {
            connections.delete(name);
          };
          resolve(db);
        };
        req.onerror = () => {
          if (missing) resolve(null);
          else reject(req.error ?? new Error("idb open"));
        };
        req.onblocked = () => reject(new Error("idb open blocked"));
      });
      connections.set(name, opened);
      // 실패한 열기와 「없는 칸」을 기억하지 않는다: 다음 호출이 다시 시도한다(쓰기는 칸을 만든다).
      const pending = opened;
      opened.then(
        (db) => { if (db === null && connections.get(name) === pending) connections.delete(name); },
        () => { if (connections.get(name) === pending) connections.delete(name); },
      );
    }
    return opened;
  }
  /** 쓰기 전용 연결: 칸을 만든다. 같은 이름의 「없으면 만들지 않는」 열기가 진행 중이라 `null` 을 받았다면 한 번 더 만들어 연다. */
  async function connectForWrite(name: string): Promise<IDBDatabase> {
    const first = await connect(name, true);
    if (first !== null) return first;
    const again = await connect(name, true);
    if (again === null) throw new Error("idb open");
    return again;
  }

  async function removeKeys(name: string, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const db = await connect(name, false);
    if (db === null) return;
    const tx = db.transaction([META, BLOBS], WRITE);
    for (const key of keys) {
      tx.objectStore(META).delete(key);
      tx.objectStore(BLOBS).delete(key);
    }
    await done(tx);
  }

  function compartment(name: string): ExpressionDiskCompartment {
    return {
      async read(key) {
        try {
          const db = await connect(name, false);
          if (db === null) return null;
          const tx = db.transaction([META, BLOBS], READ);
          const metaRequest = tx.objectStore(META).get(key) as IDBRequest<unknown>;
          const blobRequest = tx.objectStore(BLOBS).get(key) as IDBRequest<unknown>;
          await done(tx);
          const meta = metaRequest.result;
          const bytes = blobRequest.result;
          if (meta === undefined && bytes === undefined) return null;
          if (!isStoredDiskMeta(meta) || !(bytes instanceof ArrayBuffer)) {
            // 반쪽짜리 항목(메타만 있거나 바이트만 있다)은 읽을 수 없다. 치워서 같은 키가 영원히 막히지 않게 한다.
            await removeKeys(name, [key]).catch(() => undefined);
            return null;
          }
          const now = clock();
          if (shouldTouchLastRead(meta, now)) {
            // 바이트는 건드리지 않고 메타만 다시 쓴다. 실패해도 읽기는 성공이다.
            void (async () => {
              const touch = db.transaction([META], WRITE);
              touch.objectStore(META).put({ ...meta, lastReadAt: now }, key);
              await done(touch);
            })().catch(() => undefined);
          }
          return { bytes, mime: meta.mime };
        } catch {
          return null;
        }
      },
      async write(key, image: DiskImage) {
        const db = await connectForWrite(name);
        const now = clock();
        const tx = db.transaction([META, BLOBS], WRITE);
        const meta: StoredDiskMeta = { mime: image.mime, size: image.bytes.byteLength, writtenAt: now, lastReadAt: now };
        tx.objectStore(META).put(meta, key);
        tx.objectStore(BLOBS).put(image.bytes, key);
        await done(tx);
        remember(name);
      },
      async keys() {
        try {
          const db = await connect(name, false);
          if (db === null) return []; // 없는 칸에는 디스크에 남은 것이 없다(청소할 것도 없다)
          const tx = db.transaction([META], READ);
          const all = request(tx.objectStore(META).getAllKeys());
          await done(tx);
          return (await all).filter(isText);
        } catch {
          return null;
        }
      },
      async remove(keys) {
        try {
          await removeKeys(name, keys);
        } catch {
          // 지우기 실패는 「캐시 없음」이 아니라 「다음 청소가 다시 지운다」이다.
        }
      },
      async removeIds(ids) {
        if (ids.length === 0) return;
        try {
          const db = await connect(name, false);
          if (db === null) return;
          const tx = db.transaction([META, BLOBS], WRITE);
          for (const id of ids) {
            // 키는 `<id>:<size>:<sha>`라서 `<id>:` 로 시작하는 구간이 그 표현의 모든 항목이다.
            const range = IDBKeyRange.bound(`${id}:`, `${id}:￿`);
            tx.objectStore(META).delete(range);
            tx.objectStore(BLOBS).delete(range);
          }
          await done(tx);
        } catch {
          // 위와 같다.
        }
      },
      async trim() {
        try {
          const db = await connect(name, false);
          if (db === null) return;
          const tx = db.transaction([META], READ);
          const entries = new Map<string, DiskEntryMeta>();
          await new Promise<void>((resolve, reject) => {
            const cursor = tx.objectStore(META).openCursor();
            cursor.onerror = () => reject(cursor.error ?? new Error("idb cursor"));
            cursor.onsuccess = () => {
              const at = cursor.result;
              if (at === null) {
                resolve();
                return;
              }
              if (isText(at.key) && isStoredDiskMeta(at.value)) {
                entries.set(at.key, { size: at.value.size, writtenAt: at.value.writtenAt, lastReadAt: at.value.lastReadAt });
              }
              at.continue();
            };
          });
          await removeKeys(name, planTrim(entries, clock(), budgetBytes, lifetimeMs));
        } catch {
          // 청소 실패는 다음 쓰기·시작이 다시 한다.
        }
      },
      async destroy() {
        await destroyDatabase(name);
      },
    };
  }

  async function destroyDatabase(name: string): Promise<void> {
    forget(name);
    const opened = connections.get(name);
    connections.delete(name);
    if (opened !== undefined) {
      try {
        (await opened)?.close();
      } catch {
        // 열리지 못한 연결은 닫을 것이 없다.
      }
    }
    if (idb === null) return;
    await new Promise<void>((resolve) => {
      let req: IDBOpenDBRequest;
      try {
        req = idb.deleteDatabase(name);
      } catch {
        resolve();
        return;
      }
      // 다른 탭이 열어 두어 막혀도(`onblocked`) 그 탭이 `onversionchange`에서 놓으면 곧 지워진다. 그때까지 흐름을 붙들지 않는다.
      const timer = setTimeout(resolve, DESTROY_WAIT_MS);
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      req.onsuccess = finish;
      req.onerror = finish;
    });
  }

  return {
    open(name) {
      if (idb === null || !isExpressionDiskName(name)) return null;
      return compartment(name);
    },
    async list() {
      const names = new Set(readRegistry());
      const databases = (idb as (IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }) | null)?.databases;
      if (idb !== null && databases !== undefined) {
        try {
          for (const database of await databases.call(idb)) {
            if (isText(database.name) && database.name.startsWith(EXPRESSION_DISK_PREFIX)) names.add(database.name);
          }
        } catch {
          // 장부만으로 센다.
        }
      }
      return [...names];
    },
    destroy: destroyDatabase,
  };
}

let shared: ExpressionDiskBackend | null = null;
/** 앱이 쓰는 백엔드(전역 `indexedDB`). 없는 환경(시험의 node·사생활 보호 모드)에서는 `open`이 `null`이다. */
export function defaultExpressionDiskBackend(): ExpressionDiskBackend {
  shared ??= indexedDbExpressionDisk();
  return shared;
}

/** 한 계정 칸의 표현 그림 디스크 보관 칸 이름(첫 칸은 옛 이름 그대로). */
export function expressionSlotDiskName(
  workspaceId: string,
  memberId: string,
  slot: number = FIRST_SLOT,
): string | null {
  const base = expressionDiskName(workspaceId, memberId);
  return base === null ? null : slotScopedName(base, slot);
}

/** 한 계정 칸의 보관 칸만 지우고 장부에서도 뺀다(다른 칸의 보관 칸은 남긴다, ADR-0227 D5 · I-5). */
export async function destroyExpressionDisksForSlot(
  slot: number,
  workspaceId: string | null,
  memberId: string | null,
  backend: ExpressionDiskBackend = defaultExpressionDiskBackend(),
): Promise<void> {
  try {
    const targets = new Set<string>();
    if (workspaceId && memberId) {
      const name = expressionSlotDiskName(workspaceId, memberId, slot);
      if (name !== null) targets.add(name);
    }
    for (const name of await backend.list()) {
      if (slot === FIRST_SLOT ? !/\.slot[2-9]$/.test(name) : name.endsWith(`.slot${slot}`)) {
        targets.add(name);
      }
    }
    for (const name of targets) await backend.destroy(name).catch(() => undefined);
  } catch {
    // 못 지운 칸은 다음 시작 청소가 다시 지운다.
  }
}
