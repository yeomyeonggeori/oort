import {NON_SECRET_KEYS, nonSecretStore} from './kv';

// =============================================================================
// 서버가 마지막으로 답한 것 둘을 워크스페이스마다 기억한다 (#8126).
//
// 앱을 켜면 답이 오기 전에 첫 화면을 그려야 한다. 모른 채 그리면 하단 줄에 칸이 끼어들며 단추가 옆으로 움직이고, 홈이 옛 목록으로
// 섰다가 바뀐다. 그래서 지난번 답으로 시작하고, 새 답이 오면 그 답을 따른다. 참 · 거짓 둘뿐이고 글은 적지 않는다(ADR-0239 D6).
// =============================================================================

export interface KnownServer {
  /** 「내 업무」 칸이 있다: 켜진 서버이고 내가 게스트가 아니다. */
  work?: boolean;
  /** 대화마다 마지막 글을 주는 서버다. */
  latest?: boolean;
}

type Shelf = Record<string, KnownServer>;

/** 망가진 값은 모르는 것으로 읽는다. */
export function parseKnownServers(raw: string | undefined): Shelf {
  if (raw === undefined) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    const shelf: Shelf = {};
    for (const [workspaceId, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === null || typeof entry !== 'object') continue;
      const {work, latest} = entry as Record<string, unknown>;
      shelf[workspaceId] = {
        ...(typeof work === 'boolean' ? {work} : {}),
        ...(typeof latest === 'boolean' ? {latest} : {}),
      };
    }
    return shelf;
  } catch {
    return {};
  }
}

const read = (): Shelf => parseKnownServers(nonSecretStore().getString(NON_SECRET_KEYS.knownServer));

export const knownServer = (workspaceId: string): KnownServer => read()[workspaceId] ?? {};

/** 서버의 답이 정해졌을 때만 부른다. 같은 답이면 쓰지 않는다. */
export function rememberServer(workspaceId: string, answer: KnownServer): void {
  const shelf = read();
  const before = shelf[workspaceId] ?? {};
  const after = {...before, ...answer};
  if (after.work === before.work && after.latest === before.latest) return;
  nonSecretStore().set(NON_SECRET_KEYS.knownServer, JSON.stringify({...shelf, [workspaceId]: after}));
}

/** 세션이 끝나면 지운다: 다음 사람은 게스트일 수도, 다른 서버일 수도 있다. */
export function forgetKnownServers(): void {
  nonSecretStore().remove(NON_SECRET_KEYS.knownServer);
}
