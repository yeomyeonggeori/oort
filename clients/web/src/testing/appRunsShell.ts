import type { DesktopAppRunLine, DesktopAppRuns, desktopAppRuns } from "@/lib/tauri";

/**
 * 셸 장부(`app_runs.rs`)의 메모리 대역 (#8174). 진짜 규칙은 Rust 시험이 잰다. 여기서는 화면 코드가 그 규칙 위에서 언제 무엇을 부르는지만
 * 잰다: 줄에서 덜어 내 묶는 일은 한 번에, 지워진 묶음은 늦은 답이 되살리지 못하고, 끄면 아무것도 남지 않는다.
 */
export class FakeAppRunsShell {
  counts = true;
  on = true;
  /** 거짓이면 파일에 적지 못한다(앱의 다른 벌이 세고 있거나 폴더에 쓸 수 없다). */
  writes = true;
  /** 지금 열려 있는 서버의 열쇠. 로그인 전은 null. */
  server: string | null = null;
  readonly lines = new Map<string | null, DesktopAppRunLine[]>();
  readonly pending = new Map<string, NonNullable<DesktopAppRuns["pending"]>>();
  /** 셸이 받은 말 전부. 주소나 이름이 새지 않는지 여기서 본다. */
  readonly heard: string[] = [];

  /** 장부에 남은 것이 있는가. */
  get holds(): boolean {
    return this.lines.size > 0 || this.pending.size > 0;
  }

  /** 지금 열린 서버에서 끝난 몫. */
  used(sessions: number, over: Partial<DesktopAppRunLine> = {}): void {
    if (!this.on) return;
    const line = { day: "2026-12-24", appVersion: "0.1.52", build: "0.1.52", sessions, crashed: 0, endedUnknown: 0, screenLost: 0, ...over };
    this.lines.set(this.server, [...(this.lines.get(this.server) ?? []), line]);
  }

  readonly bridge: typeof desktopAppRuns = {
    read: async () => ({ counts: this.counts, on: this.counts && this.on }),
    setOn: async (on) => {
      this.on = on;
      if (on) return;
      this.server = null;
      this.lines.clear();
      this.pending.clear();
    },
    openServer: async (server) => {
      this.hear(server);
      if (!this.on) return;
      this.server = server;
      const early = this.lines.get(null);
      if (server === null || early === undefined) return;
      this.lines.delete(null);
      this.lines.set(server, [...(this.lines.get(server) ?? []), ...early]);
    },
    forgetServer: async (server) => {
      if (!this.writes) return false;
      await this.bridge.dropUnsent(server);
      if (this.server === server) this.server = null;
      return true;
    },
    dropUnsent: async (server) => {
      this.hear(server);
      this.lines.delete(server);
      this.pending.delete(server);
    },
    unsent: async (server) =>
      this.on ? structuredClone({ lines: this.lines.get(server) ?? [], pending: this.pending.get(server) ?? null }) : null,
    seal: async (server, batch, lines) => {
      this.hear(server, batch, lines);
      const left = structuredClone(this.lines.get(server) ?? []) as { -readonly [Key in keyof DesktopAppRunLine]: DesktopAppRunLine[Key] }[];
      if (!this.on || this.pending.has(server)) return false;
      for (const part of lines) {
        const line = left.find((one) => one.day === part.day && one.appVersion === part.appVersion && one.build === part.build);
        if (line === undefined || line.sessions < part.sessions) return false;
        for (const count of ["sessions", "crashed", "endedUnknown", "screenLost"] as const) line[count] -= part[count];
      }
      this.lines.set(server, left.filter((line) => line.sessions > 0));
      this.pending.set(server, { batch, lines: [...lines], notBefore: null });
      return true;
    },
    keepPending: async (batch, lines, notBefore) => {
      this.hear(batch, lines, notBefore);
      for (const [server, known] of this.pending) {
        if (known.batch !== batch) continue;
        if (lines.length === 0) this.pending.delete(server);
        else this.pending.set(server, { batch, lines: [...lines], notBefore });
      }
    },
  };

  private hear(...said: unknown[]): void {
    this.heard.push(JSON.stringify(said));
  }
}
