import type { LocalWorkSource } from "./store";

// 업데이트 뒤 다시 시작하면 끊길 이 맥의 작업(`localWorkSource.ts`)은 터미널 칸 관리자까지 끌고 온다. 묻는 것은 맥 앱뿐이라 브라우저는
// 받지 않는다(#8029). 받기 전과 받지 못했을 때의 답은 「모름」이다: 끊길 것이 없다고 말하지 않는다.

let source: LocalWorkSource | null = null;

async function receive(): Promise<LocalWorkSource | null> {
  try {
    source ??= (await import("./localWorkSource")).localWorkSource;
  } catch {
    // 다음에 물을 때 다시 받는다.
  }
  return source;
}

export const lazyLocalWorkSource: LocalWorkSource & { preload(): Promise<void> } = {
  async preload() {
    await receive();
  },
  async refresh() {
    await (await receive())?.refresh();
  },
  read: () => source?.read() ?? { panes: [], workHost: null, hostSessions: null },
};
