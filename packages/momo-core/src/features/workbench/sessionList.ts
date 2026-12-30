import type { GitDiffTotals, GitReadResult, GitWorktree } from "./gitRead";

// =============================================================================
// 작업 탭 세션 목록 (#2856, 제안서 §3.2, 시안 ①②의 `.slist`).
//
// 저장소 → worktree → 세션 세 단. 모든 git 사실은 칸마다 `readWorkbenchGit`
// (#2855 G1~G8)이 준 것만 쓴다. 이 모듈은 새 git 호출을 하지 않는다.
//
// - **저장소 열쇠는 G3의 첫 항목(주 worktree 폴더)**이다. G1(`--show-toplevel`)은
//   연결된 worktree에서 그 worktree 폴더를 준다. G1로 묶으면 한 저장소가 worktree
//   수만큼 쪼개진다.
// - **worktree**는 G3 목록에서 G1 폴더와 같은 항목이다. 첫 항목이 「기본」이다.
//   브랜치는 그 항목의 것, 없으면 G2다.
// - **diff 숫자**는 G7(`@{upstream}...HEAD`)뿐이다. 기준점이 없으면 숫자를 보이지
//   않는다. G6(작업 폴더 대 HEAD)을 같은 숫자인 것처럼 대신 쓰지 않는다.
// - 칸 폴더는 셸이 칸을 열 때 기록한 폴더다(`pty_spawn` cwd). 셸 안에서 `cd`해도
//   바뀌지 않는다.
//
// 상태 어휘는 제안서 §3.4의 모양 + 글자다. 이 목록은 상태를 **판정하지 않는다**.
// 「응답 필요」「검토 대기」「대기」의 출처(OSC·hook)는 #2776이 세운다. 그 전에는
// 칸의 프로세스 단계(`running`·`exited`·`failed`)가 주는 것만 보인다.
// =============================================================================

export type SessionStatus = "waiting" | "running" | "review" | "idle" | "done" | "stopped";

/** 정렬 순서: 응답 필요 → 실행 중 → 검토 대기 → 나머지(§3.2, ADR-0188 D4). */
export const SESSION_STATUS_ORDER: readonly SessionStatus[] = [
  "waiting",
  "running",
  "review",
  "idle",
  "done",
  "stopped",
];

export const SESSION_STATUS_LABEL: Readonly<Record<SessionStatus, string>> = {
  waiting: "응답 필요",
  running: "실행 중",
  review: "검토 대기",
  idle: "대기",
  done: "끝남",
  stopped: "멈춤",
};

/**
 * 실패한 턴의 글자(design-review #5584 H1). 팀 보드가 실패한 일에 쓰는 낱말 그대로다(`teamBoard.stateChipLabel`).
 * 상태 어휘(`SessionStatus`)가 아니라 「끝남」 위의 표지다: 칸 표지 어휘(`paneStatus.PANE_MARK_LABEL`)와 「상태로
 * 묶기」의 실패 묶음 머리가 이 한 값을 읽는다.
 */
export const FAILED_MARK_LABEL = "실패";

export type SessionPhaseInput = "starting" | "running" | "exited" | "failed";

/**
 * 칸의 프로세스 단계를 상태 어휘로 읽는다. #2776 전에는 이것이 전부다.
 * 종료 코드 0은 「끝남」, 그 밖의 종료와 시작 실패는 「멈춤」(§3.4 표).
 */
export function statusFromPhase(
  phase: SessionPhaseInput | null,
  exitCode: number | null = null,
  exitSignal: string | number | null = null
): SessionStatus {
  if (phase === "running") return "running";
  if (phase === "failed") return "stopped";
  if (phase === "exited") return exitCode === 0 && exitSignal === null ? "done" : "stopped";
  return "idle";
}

/** 칸 하나의 git 사실. 모르면 필드가 null이다. */
export interface PaneGitFacts {
  /** 저장소 표시 이름(G3 첫 항목의 폴더). null = 저장소가 아니거나 모름. */
  repo: string | null;
  /**
   * 저장소를 가르는 열쇠. G1·G3은 경로의 마지막 요소만 주므로(ADR-0190 D3-c) 이름만으로는
   * `~/a/web`과 `~/b/web`이 합쳐진다. G3 worktree 폴더 이름 **전체 집합**을 섞어
   * 가른다. 폴더 이름 집합까지 같은 두 저장소는 여전히 합쳐진다(전체 경로를 받지 않는
   * 경계의 한계, PR에 적었다).
   */
  repoKey: string | null;
  /** 이 칸의 worktree 폴더(G1). */
  worktree: string | null;
  branch: string | null;
  detached: boolean;
  /** G3의 첫 항목(주 worktree)인가. */
  isDefault: boolean;
  /** G7 합계. null = 기준점 없음 또는 모름. */
  diff: Pick<GitDiffTotals, "added" | "deleted"> | null;
}

export const PANE_GIT_UNKNOWN: PaneGitFacts = {
  repo: null,
  repoKey: null,
  worktree: null,
  branch: null,
  detached: false,
  isDefault: false,
  diff: null,
};

/**
 * G1·G2·G3·G7 네 답을 칸 하나의 사실로 합친다. G1이나 G3을 모르면 저장소가
 * 아닌 것으로 본다(「폴더」 묶음).
 */
export function paneGitFacts(reads: {
  g1: GitReadResult | null;
  g2: GitReadResult | null;
  g3: GitReadResult | null;
  g7: GitReadResult | null;
}): PaneGitFacts {
  const top = reads.g1?.outcome === "ok" && reads.g1.value.kind === "repo" ? reads.g1.value.name : null;
  const list: GitWorktree[] | null =
    reads.g3?.outcome === "ok" && reads.g3.value.kind === "worktrees" ? reads.g3.value.worktrees : null;
  if (top === null || list === null || list.length === 0) return PANE_GIT_UNKNOWN;
  const main = list[0]!;
  // bare 저장소(`git clone --bare … .bare` 관례): 셸이 bare 줄을 버리므로 첫 항목은
  // 브랜치도 분리 표시도 없다. 그런 항목은 체크아웃이 아니라서 「기본」이 없다.
  const bare = main.branch === null && !main.detached;
  const g2Branch =
    reads.g2?.outcome === "ok" && reads.g2.value.kind === "branch" ? reads.g2.value.name : null;
  // 폴더 이름이 겹치면(연결 worktree가 주 worktree와 같은 이름) G2 브랜치로 가른다.
  const named = list.filter((w) => w.folder === top);
  const mine =
    (named.length > 1 ? named.find((w) => w.branch === g2Branch) : undefined) ?? named[0] ?? null;
  const branch = mine?.branch ?? g2Branch;
  const diff =
    reads.g7?.outcome === "ok" && reads.g7.value.kind === "diff"
      ? { added: reads.g7.value.totals.added, deleted: reads.g7.value.totals.deleted }
      : null;
  return {
    repo: bare ? bareRepoName(main.folder) : main.folder,
    repoKey: [...list.map((w) => w.folder)].sort().join("\u0000"),
    worktree: top,
    branch,
    detached: mine?.detached ?? branch === null,
    isDefault: !bare && mine === main,
    diff,
  };
}

/** bare 저장소의 표시 이름: `repo.git` → `repo`. `.bare`처럼 이름이 없으면 「bare 저장소」. */
function bareRepoName(folder: string): string {
  const name = folder.replace(/\.git$/, "");
  return name === "" || name.startsWith(".") ? "bare 저장소" : name;
}

/** 목록이 받는 칸 하나. */
export interface SessionListInput {
  paneId: string;
  /** 칸 번호(격자 순서, 1부터). ⌃1–9와 같은 번호다. */
  index: number;
  /** 작업 이름(OSC 제목, 없으면 프로그램 이름). */
  title: string;
  /** 하네스 표시(claude·codex·셸). */
  harness: string;
  status: SessionStatus;
  /**
   * 상태는 「끝남」이지만 프로그램이 턴 실패를 보고했다(OSC 7501 `error`, #5584 H1). 줄은
   * 「실패」로 그린다. 정렬·묶기는 `status`를 따른다.
   */
  failed?: boolean;
  /**
   * 말할 상태가 없다(#8126): 신호가 없는 셸은 쉬는지 도는지 모른다. 줄에 표지도 글자도 세우지 않고, 상태로 묶을 때는 머리 없이 맨 앞에 선다.
   * 정렬은 `status`를 따른다.
   */
  quiet?: boolean;
  /**
   * 상태가 그 프로그램의 말일 때의 출처 한 줄(`paneStatus.paneStatusSource`, 「Codex가 알린 상태예요」). 줄의 칩
   * 툴팁과 읽기 도구의 설명에 실린다(design-review #5584 r2 M3). 없으면 생명주기나 사람의 입력이 정한 상태다.
   */
  source?: string;
  /** 팀에 공유 중인가(ADR-0190 D4). L 세션 공유가 서기 전에는 늘 false. */
  shared: boolean;
  /** null = 아직 확인 중(첫 git 읽기 전). 묶지 않고 「확인 중」 줄로 따로 보인다. */
  git: PaneGitFacts | null;
}

export type SessionFilter = "all" | "waiting" | "shared";
export type SessionGrouping = "repo" | "status";

export interface SessionRow {
  kind: "session";
  paneId: string;
  index: number;
  title: string;
  harness: string;
  status: SessionStatus;
  /** `SessionListInput.failed` 그대로. 없으면 실패가 아니다. */
  failed?: boolean;
  /** `SessionListInput.quiet` 그대로. 없으면 상태를 말한다. */
  quiet?: boolean;
  /** `SessionListInput.source` 그대로. 없으면 출처 줄이 없다. */
  source?: string;
  shared: boolean;
  /**
   * 평탄화된 줄(worktree에 세션 하나, 또는 상태로 묶기)이면 worktree 줄을 함께 싣는다:
   * 폴더·브랜치(분리된 HEAD면 null)·diff·「기본」.
   */
  worktree: string | null;
  branch: string | null;
  detached: boolean;
  diff: PaneGitFacts["diff"];
  isDefault: boolean;
  /** 저장소가 둘 이상일 때, 저장소로 묶지 않으면 행마다 저장소 이름(Orca #13937). */
  repo: string | null;
  /** 들여쓰기 깊이: 0 = 머리 없이 맨 위, 1 = worktree 밑. */
  depth: 0 | 1;
}

export interface WorktreeRow {
  kind: "worktree";
  key: string;
  branch: string | null;
  folder: string;
  isDefault: boolean;
  diff: PaneGitFacts["diff"];
}

export interface GroupHeader {
  kind: "group";
  key: string;
  label: string;
  count: number;
  /** 상태로 묶을 때의 상태. */
  status?: SessionStatus;
  /**
   * 상태로 묶을 때, 「끝남」 가운데 실패한 턴만 모은 묶음이다(design-review #5584 r2 H1 (c)). 머리는 「실패」이고
   * 표지도 실패다(`paneStatus.rowMark`). 없으면 실패 묶음이 아니다.
   */
  failed?: boolean;
}

export type SessionListRow = GroupHeader | WorktreeRow | SessionRow;

/** 저장소 선택기의 한 줄. `id`는 선택 값(저장소 열쇠, 「폴더」는 null)이다. */
export interface SessionRepoOption {
  id: string | null;
  name: string;
  worktrees: number;
  sessions: number;
}

export interface SessionListModel {
  rows: SessionListRow[];
  /** 아직 git을 확인 중인 세션(묶지 않는다). 번호순. */
  pending: SessionListInput[];
  /** 필터 칩의 숫자(저장소 선택 뒤, 필터 전). */
  counts: Record<SessionFilter, number>;
  /** 저장소 선택기의 목록(이름순, 「폴더」는 끝). */
  repos: SessionRepoOption[];
  /** 필터를 거친 세션 수(확인 중 포함). */
  visible: number;
}

export interface SessionListOptions {
  filter: SessionFilter;
  grouping: SessionGrouping;
  /** 한 저장소만 보기(`SessionRepoOption.id`). undefined = 전부. null = 「폴더」. */
  repo?: string | null;
  /** 검색어(작업 이름·브랜치·하네스·저장소). */
  query?: string;
}

/** 「폴더」 묶음 이름(저장소가 아닌 폴더의 셸, §3.2). */
export const FOLDER_GROUP_LABEL = "폴더";

const rank = (s: SessionStatus) => SESSION_STATUS_ORDER.indexOf(s);

function compareSessions(a: SessionListInput, b: SessionListInput): number {
  return rank(a.status) - rank(b.status) || a.index - b.index;
}

function matchesFilter(s: SessionListInput, filter: SessionFilter): boolean {
  if (filter === "waiting") return s.status === "waiting";
  if (filter === "shared") return s.shared;
  return true;
}

/** git 사실이 있는 세션. */
type Resolved = SessionListInput & { git: PaneGitFacts };

/** 저장소 열쇠(이름이 같아도 worktree 집합이 다르면 다른 저장소). 「폴더」는 null. */
const repoIdOf = (s: Resolved) => (s.git.repo === null ? null : `${s.git.repo}\u0001${s.git.repoKey ?? ""}`);

function matchesQuery(s: SessionListInput, query: string, repoLabel: string | null): boolean {
  if (query === "") return true;
  const hay = [s.title, s.harness, s.git?.branch ?? "", s.git?.worktree ?? "", repoLabel ?? "", String(s.index)]
    .join("\n")
    .toLocaleLowerCase();
  return hay.includes(query);
}

function sessionRow(
  s: Resolved,
  depth: 0 | 1,
  flattened: boolean,
  repoLabel: string | null
): SessionRow {
  const withWorktree = flattened && s.git.worktree !== null;
  return {
    kind: "session",
    paneId: s.paneId,
    index: s.index,
    title: s.title,
    harness: s.harness,
    status: s.status,
    ...(s.failed ? { failed: true } : {}),
    ...(s.quiet ? { quiet: true } : {}),
    ...(s.source ? { source: s.source } : {}),
    shared: s.shared,
    worktree: withWorktree ? s.git.worktree : null,
    branch: withWorktree ? s.git.branch : null,
    detached: withWorktree ? s.git.detached : false,
    diff: withWorktree ? s.git.diff : null,
    isDefault: withWorktree ? s.git.isDefault : false,
    repo: repoLabel,
    depth,
  };
}

/** 저장소 안의 worktree 묶음과 그 세션. 정렬: 기본 → 가장 급한 세션 → 가장 작은 번호. */
function worktreeGroups(sessions: Resolved[]) {
  const byWorktree = new Map<string, Resolved[]>();
  for (const s of sessions) {
    const key = s.git.worktree ?? `pane:${s.paneId}`;
    const list = byWorktree.get(key);
    if (list) list.push(s);
    else byWorktree.set(key, [s]);
  }
  const groups = [...byWorktree.entries()].map(([key, list]) => ({
    key,
    list: [...list].sort(compareSessions),
  }));
  groups.sort((a, b) => {
    const da = a.list[0]!.git.isDefault ? 0 : 1;
    const db = b.list[0]!.git.isDefault ? 0 : 1;
    return da - db || compareSessions(a.list[0]!, b.list[0]!);
  });
  return groups;
}

export function buildSessionList(
  inputs: readonly SessionListInput[],
  options: SessionListOptions
): SessionListModel {
  const resolved = inputs.filter((s): s is Resolved => s.git !== null);

  // 저장소 선택기의 목록은 선택·필터 전의 전부다. 이름이 같은 다른 저장소는
  // 「web」「web 2」로 가른다.
  const repoMap = new Map<string | null, { name: string | null; worktrees: Set<string>; sessions: number }>();
  for (const s of resolved) {
    const id = repoIdOf(s);
    const entry = repoMap.get(id) ?? { name: s.git.repo, worktrees: new Set<string>(), sessions: 0 };
    entry.sessions += 1;
    // 저장소가 아닌 폴더의 셸은 worktree가 아니다(「폴더 · 0 worktree」).
    if (s.git.worktree !== null) entry.worktrees.add(s.git.worktree);
    repoMap.set(id, entry);
  }
  const sortedIds = [...repoMap.keys()].sort((a, b) => {
    if (a === null) return 1;
    if (b === null) return -1;
    return a.localeCompare(b);
  });
  const labelOf = new Map<string | null, string>();
  const seen = new Map<string, number>();
  for (const id of sortedIds) {
    const name = repoMap.get(id)!.name;
    if (id === null || name === null) {
      labelOf.set(id, FOLDER_GROUP_LABEL);
      continue;
    }
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    labelOf.set(id, n === 1 ? name : `${name} ${n}`);
  }
  const repos: SessionRepoOption[] = sortedIds.map((id) => {
    const e = repoMap.get(id)!;
    return { id, name: labelOf.get(id)!, worktrees: e.worktrees.size, sessions: e.sessions };
  });

  const inRepo =
    options.repo === undefined
      ? [...inputs]
      : inputs.filter((s) => s.git !== null && repoIdOf(s as Resolved) === options.repo);
  const counts: Record<SessionFilter, number> = {
    all: inRepo.length,
    waiting: inRepo.filter((s) => matchesFilter(s, "waiting")).length,
    shared: inRepo.filter((s) => matchesFilter(s, "shared")).length,
  };
  const query = (options.query ?? "").trim().toLocaleLowerCase();
  const label = (s: SessionListInput) => (s.git === null ? null : labelOf.get(repoIdOf(s as Resolved)) ?? null);
  const shown = inRepo.filter((s) => matchesFilter(s, options.filter) && matchesQuery(s, query, label(s)));
  const pending = shown.filter((s) => s.git === null).sort((a, b) => a.index - b.index);
  const visible = shown.filter((s): s is Resolved => s.git !== null);
  // planner 결정(#2856, 2026-09-27): 저장소가 하나일 때는 어떤 묶기에서도 행마다
  // 저장소 이름을 반복하지 않는다. 범위(저장소 선택 뒤)에 저장소가 둘 이상일 때만.
  const scopeRepos = new Set(inRepo.filter((s): s is Resolved => s.git !== null).map(repoIdOf));
  const manyRepos = scopeRepos.size > 1;

  const rows: SessionListRow[] = [];
  if (options.grouping === "status") {
    const pushGroup = (list: Resolved[], status: SessionStatus, failed: boolean) => {
      if (list.length === 0) return;
      rows.push(
        failed
          ? { kind: "group", key: "status:failed", label: FAILED_MARK_LABEL, count: list.length, status, failed: true }
          : { kind: "group", key: `status:${status}`, label: SESSION_STATUS_LABEL[status], count: list.length, status }
      );
      for (const s of list) rows.push(sessionRow(s, 0, true, manyRepos ? label(s) : null));
    };
    // 말할 상태가 없는 세션은 어느 머리 아래에도 들지 않는다. 뒤에 두면 앞 묶음의 줄로 읽히고 함께 접히므로 맨 앞이다.
    for (const s of visible.filter((s) => s.quiet).sort((a, b) => a.index - b.index)) rows.push(sessionRow(s, 0, true, manyRepos ? label(s) : null));
    for (const status of SESSION_STATUS_ORDER) {
      const list = visible.filter((s) => s.status === status && !s.quiet).sort(compareSessions);
      if (status !== "done") {
        pushGroup(list, status, false);
        continue;
      }
      // 「끝남」 가운데 실패한 턴은 「실패」 묶음으로 따로 선다(design-review #5584 r2 H1 (c)): 머리가 실패 줄 위에
      // 초록 ✓ 「끝남」을 달지 않는다. 볼 일이 더 큰 실패가 먼저다. 정렬 순위·필터는 그대로 「끝남」이다.
      pushGroup(list.filter((s) => s.failed === true), status, true);
      pushGroup(list.filter((s) => s.failed !== true), status, false);
    }
    return { rows, pending, counts, repos, visible: shown.length };
  }

  const byRepo = new Map<string | null, Resolved[]>();
  for (const s of visible) {
    const id = repoIdOf(s);
    const list = byRepo.get(id);
    if (list) list.push(s);
    else byRepo.set(id, [s]);
  }
  const repoOrder = [...byRepo.keys()].sort((a, b) => {
    // 가장 급한 세션이 있는 저장소가 먼저, 「폴더」는 끝.
    if (a === null) return 1;
    if (b === null) return -1;
    const ra = Math.min(...byRepo.get(a)!.map((s) => rank(s.status)));
    const rb = Math.min(...byRepo.get(b)!.map((s) => rank(s.status)));
    return ra - rb || labelOf.get(a)!.localeCompare(labelOf.get(b)!);
  });
  // 자식이 하나뿐인 단계는 접는다: 저장소가 하나뿐이면 저장소 머리를 숨긴다.
  const showRepoHeader = repoOrder.length > 1;
  for (const id of repoOrder) {
    const sessions = byRepo.get(id)!;
    if (showRepoHeader) {
      rows.push({
        kind: "group",
        key: `repo:${id ?? ""}`,
        label: labelOf.get(id)!,
        count: sessions.length,
      });
    }
    for (const group of worktreeGroups(sessions)) {
      const first = group.list[0]!;
      // 저장소가 아닌 폴더의 셸은 worktree 단이 없다.
      if (id === null || first.git.worktree === null) {
        for (const s of group.list) rows.push(sessionRow(s, 0, false, null));
        continue;
      }
      // 세션 하나뿐인 worktree는 worktree 행이 곧 세션 행이다.
      if (group.list.length === 1) {
        rows.push(sessionRow(first, 0, true, null));
        continue;
      }
      rows.push({
        kind: "worktree",
        key: `wt:${id}:${group.key}`,
        branch: first.git.branch,
        folder: first.git.worktree,
        isDefault: first.git.isDefault,
        diff: first.git.diff,
      });
      for (const s of group.list) rows.push(sessionRow(s, 1, false, null));
    }
  }
  return { rows, pending, counts, repos, visible: shown.length };
}

/** 목록에서 세션 행만(⌘J 뒤 ↑↓ 이동 순서). */
export function sessionRowsOf(model: SessionListModel): SessionRow[] {
  return model.rows.filter((r): r is SessionRow => r.kind === "session");
}

/** 필터가 비었을 때 한 줄(§5 states: 한 문장 + 한 행동). */
export const SESSION_LIST_EMPTY: Readonly<Record<SessionFilter, string>> = {
  all: "이 기기에서 연 세션이 없어요. 세션은 이 기기에서만 돌고 서버에 기록하지 않아요.",
  waiting: "응답이 필요한 세션이 없어요",
  shared: "팀에 공유한 세션이 없어요",
};

export const SESSION_FILTER_LABEL: Readonly<Record<SessionFilter, string>> = {
  all: "전부",
  waiting: "응답 필요",
  shared: "공유",
};

export const SESSION_GROUPING_LABEL: Readonly<Record<SessionGrouping, string>> = {
  repo: "저장소",
  status: "상태",
};
