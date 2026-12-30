import type { AttachAnswer, AttachBlock, AttachedList, AttachedRow, AttachLeftover, AttachStep, AttachTool, PreparedAttach, WaitingAttach } from "@/lib/tauriRepoAttach";

/**
 * 셸의 붙이기(`repo_attach/mod.rs`)의 메모리 대역 (#8080). 진짜 규칙은 Rust 시험이 잰다. 여기서는 화면 코드가 그 규칙 위에서 언제 무엇을 부르는지만
 * 잰다: 네 명령(C1 ~ C4)이 몇 번 돌았는지, 읽기가 몇 번이었는지, 값이 어디로 갔는지. IPC 자리에 선다(`invoke`).
 */
export class FakeRepoAttachShell {
  static readonly OORT = "/Applications/oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort";
  server = "https://oort.example";
  rows: AttachedRow[] = [];
  /** 준비가 막히는 까닭. */
  blocked: AttachBlock | null = null;
  readable = true;
  /** 0이 아닌 종료 코드로 끝날 명령. */
  exits: { attach?: number; add?: number; detach?: number } = {};
  /** 돌던 C1을 붙들어 둔다. 멈추면 끝난다. */
  slow = false;
  /** 돈 명령, 차례대로. 읽기는 따로 센다. */
  readonly ran: ("attach" | "add" | "detach" | "remove")[] = [];
  reads = 0;
  /** 셸이 받은 말 전부: 명령 이름과 인자. */
  readonly heard: [string, unknown][] = [];
  toEnd: (AttachLeftover & { server: string })[] = [];
  claude: string | null = null;
  codex: string | null = null;
  private attempts: (Omit<WaitingAttach, "workspaceId" | "memberId" | "connectionId"> & { held: { value: string; one: AttachLeftover } | null })[] = [];
  private stopNow: (() => void) | null = null;
  private made = 0;

  /** 셸이 메모리에 든 값. 웹의 상태가 아니라 셸의 것이다. */
  get values(): string[] {
    return this.attempts.flatMap((one) => (one.held ? [one.held.value] : []));
  }

  readonly invoke = async (command: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    this.heard.push([command, args]);
    const request = (args.request ?? {}) as Record<string, string>;
    switch (command) {
      case "repo_attach_list":
        return this.read(), this.list();
      case "repo_attach_prepare":
        return this.prepare(request.tool as AttachTool, request.folder!, request.projectId!);
      case "repo_attach_hold":
        return this.hold(request);
      case "repo_attach_run":
        return this.run(request.prepared!, (args.onStep as { onmessage: (step: AttachStep) => void }).onmessage);
      case "repo_attach_detach":
        return this.detach(request.connectionId!);
      case "repo_attach_stop":
        return this.stopNow?.(), null;
      case "repo_attach_forget":
        return this.forget(), null;
      case "repo_attach_codex_placed":
        this.codex = FakeRepoAttachShell.OORT;
        return true;
      case "repo_attach_leftovers":
        if (this.toEnd.length > 0) this.read();
        return this.leftovers();
      case "repo_attach_ended":
        this.drop(request.connectionId!);
        return true;
      default:
        throw new Error(`no such command: ${command}`);
    }
  };

  /** 로그아웃, 계정 바꾸기, 화면 다시 읽기, 앱 종료. */
  forget(): void {
    this.stopNow?.();
    this.attempts = [];
  }

  row(over: Partial<AttachedRow> & Pick<AttachedRow, "folder" | "connectionId" | "workspaceId" | "memberId" | "projectId">): AttachedRow {
    return { tool: "claude_code", server: this.server, attachedAtMs: 1_798_000_000_000, state: "on", ...over };
  }

  private read(): void {
    this.reads += 1;
  }

  private list(): AttachedList {
    const entry = (noted: string | null) => (noted === null ? "none" : noted === FakeRepoAttachShell.OORT ? "here" : "elsewhere");
    const waiting = this.attempts.flatMap(({ held, ...one }) => (held ? [{ ...one, ...held.one }] : []));
    return structuredClone({
      oort: FakeRepoAttachShell.OORT, blocked: null, readable: this.readable, rows: this.readable ? this.rows : [], changing: [],
      claude: entry(this.claude), codex: entry(this.codex), waiting, leftovers: this.leftovers(),
    } satisfies AttachedList);
  }

  private leftovers(): AttachLeftover[] {
    if (!this.readable) return [];
    const isHeld = (id: string) => this.attempts.some((one) => one.held?.one.connectionId === id);
    return this.toEnd
      .filter((one) => one.server === this.server && !this.rows.some((row) => row.connectionId === one.connectionId) && !isHeld(one.connectionId))
      .map(({ workspaceId, memberId, connectionId }) => ({ workspaceId, memberId, connectionId }));
  }

  private note({ workspaceId, memberId, connectionId }: AttachLeftover): void {
    this.drop(connectionId);
    this.toEnd.push({ server: this.server, workspaceId, memberId, connectionId });
  }

  private drop(connectionId: string): void {
    this.toEnd = this.toEnd.filter((one) => one.connectionId !== connectionId);
  }

  /** `oort`는 한 폴더에 서버 · 워크스페이스 · 멤버 · 프로젝트가 하나라도 다른 줄을 함께 세우지 않는다. 준비는 앞뒤 둘만, 돌리기는 넷을 다 본다. */
  private isElsewhere(folder: string, projectId: string, who?: AttachLeftover): boolean {
    const isOther = (row: AttachedRow) =>
      row.server !== this.server || row.projectId !== projectId || (who !== undefined && (row.workspaceId !== who.workspaceId || row.memberId !== who.memberId));
    return this.rows.some((row) => row.folder === folder && row.state === "on" && isOther(row));
  }

  private prepare(tool: AttachTool, folder: string, projectId: string): PreparedAttach {
    this.read();
    if (this.blocked !== null) return { outcome: "blocked", reason: this.blocked };
    const here = this.rows.filter((row) => row.folder === folder);
    if (this.isElsewhere(folder, projectId)) return { outcome: "blocked", reason: "other_project" };
    const prepared = `prepared-${(this.made += 1)}`;
    this.attempts = [...this.attempts.filter((one) => one.held), { prepared, tool, folder, projectId, held: null }];
    return structuredClone({ outcome: "ready", prepared, reach: "repository", rows: here });
  }

  private hold(request: Record<string, string>): boolean {
    const one = { workspaceId: request.workspaceId!, memberId: request.memberId!, connectionId: request.connectionId! };
    this.note(one);
    const attempt = this.attempts.find((each) => each.prepared === request.prepared && each.held === null);
    if (attempt === undefined) return false;
    attempt.held = { value: request.value!, one };
    this.attempts = this.attempts.filter((each) => each === attempt || each.tool !== attempt.tool || each.folder !== attempt.folder);
    return true;
  }

  private async run(prepared: string, say: (step: AttachStep) => void): Promise<AttachAnswer> {
    const attempt = this.attempts.find((one) => one.prepared === prepared);
    if (attempt === undefined) return { outcome: "unknown" };
    if (this.blocked !== null) return { outcome: "blocked", reason: this.blocked };
    const { tool, folder, projectId, held } = attempt;
    if (this.isElsewhere(folder, projectId)) return { outcome: "blocked", reason: "other_project" };
    if (held !== null && this.isElsewhere(folder, projectId, held.one)) return { outcome: "blocked", reason: "other_account" };
    const isHere = (row: AttachedRow) => row.folder === folder && row.tool === tool;
    if (held !== null) {
      const line = `oort login --server ${this.server} --with-token --here`;
      for (const row of this.rows.filter(isHere)) this.note(row);
      this.ran.push("attach");
      const stopped = new Promise<"cut">((cut) => (this.stopNow = () => cut("cut")));
      say({ step: "attach", state: "running", line });
      const ended = this.slow ? await stopped : (this.exits.attach ?? 0);
      this.stopNow = null;
      this.read();
      if (ended !== 0) {
        say({ step: "attach", state: "failed", line });
        for (const row of this.rows.filter(isHere)) this.drop(row.connectionId);
        return { outcome: "not_attached", ...(ended === "cut" ? {} : { exit: ended }), list: this.list() };
      }
      this.rows = [...this.rows.filter((row) => !isHere(row)), this.row({ tool, folder, projectId, ...held.one })];
      this.drop(held.one.connectionId);
      attempt.held = null;
      say({ step: "attach", state: "done", line });
    } else if (!this.rows.some((row) => isHere(row) && row.state === "on")) {
      return { outcome: "needs_value" };
    }
    if (tool === "claude_code" && this.claude !== FakeRepoAttachShell.OORT) {
      if (this.claude !== null) {
        this.ran.push("remove");
        this.claude = null;
      }
      const line = "claude mcp add --scope user oort -- oort mcp --tool claude_code";
      this.ran.push("add");
      say({ step: "add", state: "running", line });
      if (this.exits.add) {
        say({ step: "add", state: "failed", line });
        return { outcome: "tool_failed", exit: this.exits.add, byHand: "claude mcp remove --scope user oort", list: this.list() };
      }
      this.claude = FakeRepoAttachShell.OORT;
      say({ step: "add", state: "done", line });
    }
    this.attempts = this.attempts.filter((one) => one !== attempt);
    return { outcome: "attached", list: this.list() };
  }

  private detach(connectionId: string): AttachAnswer {
    const wasHeld = this.attempts.some((one) => one.held?.one.connectionId === connectionId);
    this.attempts = this.attempts.filter((one) => one.held?.one.connectionId !== connectionId);
    this.read();
    const row = this.rows.find((one) => one.connectionId === connectionId);
    if (row === undefined) return { outcome: wasHeld ? "detached" : "unknown", list: this.list() };
    this.note(row);
    this.ran.push("detach");
    this.read();
    const exit = this.exits.detach ?? 0;
    // 7: 서버에 못 닿았고 줄은 사라졌다. 그 밖의 실패는 아무것도 안 바뀐 것이다.
    if (exit === 0 || exit === 7) this.rows = this.rows.filter((one) => one !== row);
    if (exit !== 7) this.drop(connectionId);
    if (this.claude !== null && !this.rows.some((one) => one.tool === "claude_code")) {
      this.ran.push("remove");
      this.claude = null;
    }
    return { outcome: this.rows.includes(row) ? "not_detached" : "detached", exit, list: this.list() };
  }
}
