import {idKey} from '@momo/core/features/workspace/directory';
import type {RosterMember} from '@momo/core/lib/api';

import type {ApprovalReceipt} from '../conversation/approvalGate';
import type {DecisionDirection} from '../conversation/rowContexts';
import type {AskTurns} from './useAskTurns';

// =============================================================================
// 시킨 일과 쓰던 말의 자리 (#8126). 층보다 오래 산다: 층은 닫히면 사라지지만 시킨 일은 계속되고, 다시 열면 그 일이 선다.
//
// 사람과 워크스페이스마다 한 권이다(`scope`). 다른 사람이 들어오거나 워크스페이스를 옮기면 새 책이라, 앞의 일도 쓰던 말도 따라오지 않는다. 앞사람이 쓰던 말과 나가지
// 못한 말은 그 사람의 자리에 맡겨 두었다가(`openAskBook`) 돌아오면 돌려준다(#4289).
// 이 앱 실행 안의 메모리에만 있다. 리액트 밖의 작은 저장소인 까닭: 글자 하나마다 셸 전체를 다시 그리지 않으려는 것이다.
//
// - **일은 에이전트마다 한 자리다**(`desks`). 하나가 일하는 동안 다른 에이전트에게 시킬 수 있고, 둘이 함께 일한다. 쓰던 말은 하나다: 누구에게 시킬지는
//   쓰면서 바꾼다.
// - **사실은 자리마다 한 벌이다**(`facts`). 셸의 `AskDesks` 가 자리마다 대화를 읽어 올려 두고, 층과 하단 줄이 같은 것을 읽는다. 그래서 두 곳이 늘 같은 말을 한다.
// - **결정은 층보다 오래 산다.** 「승인」을 누르고 답이 오기 전에 층을 닫거나 다른 에이전트로 옮겨도, 그 답에 실려 오는 한 번만 보이는 값(연결 코드 ·
//   초대 링크)을 잃지 않게 결과(`receipts`)와 값(`secrets`)을 여기서 받는다. 메모리에만 있고 층이 닫히면 지운다(ADR-0186 D4) — 아직 한 번도 보이지
//   못한 값만 남고, 셸이 그 자리로 층을 다시 세운다(`raise`).
// - 열쇠는 모두 `idKey(에이전트의 member id)` 다.
// =============================================================================

export interface AskSession {
  readonly agent: RosterMember;
  /** 1:1 대화. 여는 중이면 `null`. */
  readonly channelId: string | null;
  /** 층이 보여 줄 첫 글의 바로 앞. 그 앞의 옛 대화는 여기 서지 않는다. */
  readonly floorSeq: number;
  /** 시키기 전에 안 읽은 글이 있었거나 모른다. 그러면 층이 읽음을 앞으로 옮기지 않는다: 여기 보이지 않는 글이다. */
  readonly hadUnread: boolean;
  /** 이번에 시킨 말, 차례대로. */
  readonly asks: readonly string[];
  /** 그 말들의 보내기 열쇠. 이 대화에 남아 있던 옛 못 보낸 글과 가른다. */
  readonly sendIds: readonly string[];
  /** 마지막으로 시킨 때. */
  readonly sentAtMs: number;
}

/** 대화를 열지 못했다. */
export interface AskTrouble {
  readonly agent: RosterMember;
  /** 못 연 까닭. 그 뒤에 다시 열렸으면 `null` 이다: 나가지 못한 말만 남아 있다. */
  readonly message: string | null;
  /**
   * 나가지 못한 말. 하나면 그 에이전트 앞에 설 때 쓰던 말의 자리로 돌아온다. 그 자리에 다른 말을 쓰고 있거나 둘 이상이면 못 보낸 말풍선으로 선다 — 다시
   * 보내거나 지울 때까지 사라지지 않는다.
   */
  readonly bodies: readonly string[];
}

/** 떠 있는, 한 번만 보이는 값. 복사하지 않고 닫으려 하면 층이 그 카드를 한 번 붙잡는다. */
export interface AskSecret {
  /** 그 카드가 선 자리(에이전트). 다른 에이전트를 보고 있으면 그 자리로 돌아가 보여 준다. */
  readonly deskKey: string;
  readonly turnKey: string;
  readonly approvalId: string;
  copied: boolean;
  /** 층이 그 카드 앞에 선 적이 있다. */
  shown: boolean;
  /** 붙잡은 때. 아직이면 0. */
  heldAtMs: number;
}

/** 서버에 나가 있는 결정 하나. */
export interface AskDecision {
  readonly deskKey: string;
  readonly direction: DecisionDirection;
}

export type AskReceipts = ReadonlyMap<string, ApprovalReceipt>;
const NO_RECEIPTS: AskReceipts = new Map();
const NOWHERE: ReadonlySet<string> = new Set();

type PerAgent<T> = Readonly<Record<string, T>>;

interface AskPage {
  readonly desks: PerAgent<AskSession>;
  readonly facts: PerAgent<AskTurns>;
  readonly troubles: PerAgent<AskTrouble>;
  /** 여기까지 봤다(글의 차례). */
  readonly seen: PerAgent<number>;
  /** 층이 지금 보여 주는 에이전트. 층이 닫혀 있으면 `null`. */
  readonly at: string | null;
  /** 쓰던 말. */
  readonly draft: string;
  /** 그 말을 받을 쪽. 쓰는 사이 그 에이전트가 쉬게 되어도 말없이 다른 에이전트로 바뀌지 않게 붙들어 둔다. 쓰던 말이 없으면 `null`. */
  readonly to: RosterMember | null;
  /** 서버에 나가 있는 결정: 승인 id → 자리와 방향. */
  readonly deciding: ReadonlyMap<string, AskDecision>;
  /** 이 층에서 정한 승인의 결과. 다른 에이전트를 보고 와도 그대로이고, 층이 닫히면 사라진다. */
  readonly receipts: AskReceipts;
  /** 결정이 나가 있거나 한 번만 보이는 값이 떠 있는 자리. 다 본 일이어도 걷지 않는다. */
  readonly kept: ReadonlySet<string>;
  /** 이 층에서 마지막으로 승인한 때. 승인한 일이 다시 돌기까지의 틈에 그 자리를 걷지 않는다(`AskDesks`). */
  readonly approvedAtMs: PerAgent<number>;
  /** 층이 닫힌 뒤에 한 번만 보이는 값이 왔다: 셸이 이 자리로 층을 다시 세운다. */
  readonly raise: string | null;
}

export interface AskBook {
  readonly scope: string;
  read: () => AskPage;
  write: (next: Partial<AskPage>) => void;
  subscribe: (onChange: () => void) => () => void;
  /** 자리 하나를 세우거나 고치거나(`AskSession`) 걷는다(`null`). */
  desk: (key: string, session: AskSession | null) => void;
  /** 대화를 열지 못했다: 자리를 걷고 까닭과 말을 남긴다. */
  fail: (agent: RosterMember, message: string, body: string) => void;
  /** 이 사람이 다른 계정으로 옮긴 사이 나가지 못한 말을 돌려준다. 돌아와 새로 시킨 일의 자리는 그대로 둔다. */
  giveBack: (agent: RosterMember, message: string | null, body: string) => void;
  /** 나가지 못한 말 하나를 치운다(다시 보내거나 지운다). */
  dropUnsent: (key: string, at: number) => void;
  /** 그 에이전트 앞에 선다. 나가지 못한 말이 있으면 쓰던 말의 자리로 돌려놓는다. `null` 은 층이 닫힌 것이다. */
  stand: (key: string | null) => void;
  see: (key: string, seq: number) => void;
  /** 자리마다 지금까지 본 가장 새 글. 다음 글의 메아리를 옛 같은 말과 가른다. 대화마다 차례가 따로라 섞으면 안 된다. */
  readonly newest: Map<string, number>;
  /** 결정이 나갔다(`direction`) · 끝났다(`null`). */
  decide: (key: string, approvalId: string, direction: DecisionDirection | null) => void;
  /** 결정의 답이 왔다. 한 번만 보이는 값이 있으면 함께 받는다. */
  settle: (approvalId: string, receipt: ApprovalReceipt, secret: AskSecret | null) => void;
  /** 떠 있는, 한 번만 보이는 값. */
  secrets: () => readonly AskSecret[];
}

function without<T>(all: PerAgent<T>, key: string): PerAgent<T> {
  return key in all ? Object.fromEntries(Object.entries(all).filter(([each]) => each !== key)) : all;
}

export function createAskBook(scope: string): AskBook {
  let page: AskPage = {
    desks: {}, facts: {}, troubles: {}, seen: {}, at: null, draft: '', to: null,
    deciding: new Map(), receipts: NO_RECEIPTS, kept: NOWHERE, approvedAtMs: {}, raise: null,
  };
  let secrets: AskSecret[] = [];
  const watchers = new Set<() => void>();
  const write = (next: Partial<AskPage>) => {
    page = {...page, ...next};
    for (const watcher of [...watchers]) watcher();
  };
  /** 나가지 못한 말을 쓰던 말의 자리로. 이미 다른 말을 쓰고 있으면 그대로 둔다. */
  const returned = (key: string, troubles: PerAgent<AskTrouble>): Partial<AskPage> => {
    const trouble = troubles[key];
    const [body, ...more] = trouble?.bodies ?? [];
    if (trouble === undefined || body === undefined || more.length > 0 || page.draft.trim() !== '') return {troubles};
    return {troubles: {...troubles, [key]: {...trouble, bodies: []}}, draft: body, to: trouble.agent};
  };
  /** 나가지 못한 말 하나를 남긴다. 그 에이전트 앞에 서 있으면 곧바로 쓰던 말의 자리로 간다. */
  const unsent = (agent: RosterMember, message: string | null, body: string): Partial<AskPage> => {
    const key = deskKey(agent);
    const troubles = {...page.troubles, [key]: {agent, message, bodies: [...(page.troubles[key]?.bodies ?? []), body]}};
    return page.at === key ? returned(key, troubles) : {troubles};
  };
  const keeping = (deciding: AskPage['deciding']): ReadonlySet<string> =>
    new Set([...[...deciding.values()].map(({deskKey: key}) => key), ...secrets.map(({deskKey: key}) => key)]);
  const newest = new Map<string, number>();
  return {
    scope,
    newest,
    secrets: () => secrets,
    read: () => page,
    write,
    subscribe: onChange => {
      watchers.add(onChange);
      return () => watchers.delete(onChange);
    },
    desk: (key, session) => {
      if (session === null) {
        newest.delete(key);
        write({
          desks: without(page.desks, key),
          facts: without(page.facts, key),
          seen: without(page.seen, key),
          approvedAtMs: without(page.approvedAtMs, key),
        });
        return;
      }
      // 다시 열렸어도 나가지 못한 말은 남는다. 까닭만 지난 것이 된다.
      const trouble = page.troubles[key];
      write({
        desks: {...page.desks, [key]: session},
        troubles: trouble === undefined || trouble.bodies.length === 0 ? without(page.troubles, key) : {...page.troubles, [key]: {...trouble, message: null}},
      });
    },
    dropUnsent: (key, at) => {
      const trouble = page.troubles[key];
      const bodies = trouble?.bodies.filter((_, nth) => nth !== at) ?? [];
      write({troubles: trouble === undefined || bodies.length === 0 ? without(page.troubles, key) : {...page.troubles, [key]: {...trouble, bodies}}});
    },
    fail: (agent, message, body) => {
      const key = deskKey(agent);
      write({desks: without(page.desks, key), facts: without(page.facts, key), ...unsent(agent, message, body)});
    },
    giveBack: (agent, message, body) => write(unsent(agent, message, body)),
    stand: key => {
      if (key === null) {
        // 말을 이미 돌려받은 까닭은 읽은 것이다.
        const left = Object.entries(page.troubles).filter(([, trouble]) => trouble.bodies.length > 0);
        // 한 번만 보이는 값은 층과 함께 사라진다. 닫히는 사이에 와서 아직 보이지 못한 것만 남는다.
        secrets = secrets.filter(({shown}) => !shown);
        const unshown = secrets.map(({approvalId}) => approvalId);
        write({
          at: null,
          troubles: Object.fromEntries(left),
          receipts: new Map([...page.receipts].filter(([id]) => unshown.includes(id))),
          kept: keeping(page.deciding),
          raise: secrets[0]?.deskKey ?? null,
        });
        return;
      }
      write({at: key, ...returned(key, page.troubles)});
    },
    decide: (key, approvalId, direction) => {
      const deciding = new Map(page.deciding);
      if (direction === null) deciding.delete(approvalId);
      else deciding.set(approvalId, {deskKey: key, direction});
      write({deciding, kept: keeping(deciding)});
    },
    settle: (approvalId, receipt, secret) => {
      if (secret === null) {
        const key = page.deciding.get(approvalId)?.deskKey;
        if (key !== undefined && receipt.status === 'approved') write({approvedAtMs: {...page.approvedAtMs, [key]: Date.now()}});
        // 닫힌 뒤에 온, 보여 줄 것 없는 답은 대화의 카드가 말한다.
        if (page.at !== null) write({receipts: new Map(page.receipts).set(approvalId, receipt)});
        return;
      }
      secrets = [...secrets, secret];
      write({
        receipts: new Map(page.receipts).set(approvalId, receipt),
        kept: keeping(page.deciding),
        raise: page.at === null ? secret.deskKey : page.raise,
      });
    },
    see: (key, seq) => {
      if (seq > (page.seen[key] ?? 0)) write({seen: {...page.seen, [key]: seq}});
    },
  };
}

/** 에이전트의 자리 열쇠. */
export const deskKey = (agent: Pick<RosterMember, 'id'>): string => idKey(agent.id);

// ---- 떠난 사람의 말 (#4289) ------------------------------------------------------------
//
// 계정을 옮기면 책은 화면과 함께 사라진다. 시킨 일은 1:1 대화에 있지만, 아직 보내지 않은 말은 여기 말고 없다. 그래서 쓰던 말과 나가지 못한 말만 그 사람의
// 자리에 맡아 둔다. 그 계정이 폰에서 나가면 함께 지운다(`session/accountMove.ts`).

interface Kept {
  /** 쓰던 말과 그 말을 받을 쪽. */
  readonly draft: string;
  readonly to: RosterMember | null;
  /** 대화를 열지 못해 나가지 못한 말. */
  readonly unsent: readonly {readonly agent: RosterMember; readonly message: string | null; readonly body: string}[];
}

const NOTHING: Kept = {draft: '', to: null, unsent: []};
const kept = new Map<string, Kept>();
/** 지금 화면에 선 책. */
let standing: AskBook | null = null;

/** 책 한 권의 이름: 워크스페이스와 사람. */
export const askScope = (workspaceId: string, memberId: string): string => `${idKey(workspaceId)}|${idKey(memberId)}`;

/** 책이 화면에 선다: 맡아 둔 말을 돌려준다. 돌려주는 함수는 책이 내려갈 때 부른다. 그때 `stays` 면 다시 맡아 둔다. */
export function openAskBook(book: AskBook, stays: () => boolean): () => void {
  standing = book;
  const {draft, to, unsent} = kept.get(book.scope) ?? NOTHING;
  kept.delete(book.scope);
  if (draft !== '' && book.read().draft === '') book.write({draft, to});
  for (const {agent, message, body} of unsent) book.giveBack(agent, message, body);
  return () => {
    if (standing === book) standing = null;
    if (!stays()) return;
    const page = book.read();
    const left = Object.values(page.troubles).flatMap(({agent, message, bodies}) => bodies.map(body => ({agent, message, body})));
    if (page.draft.trim() !== '' || left.length > 0) kept.set(book.scope, {draft: page.draft, to: page.to, unsent: left});
  };
}

/** 시킨 사람이 자리를 떠난 뒤에 나가지 못한 말. 그 사람이 이미 돌아와 있으면 바로 돌려준다. */
export function returnAsk(scope: string, agent: RosterMember, message: string, body: string): void {
  if (standing?.scope === scope) return standing.giveBack(agent, message, body);
  const before = kept.get(scope) ?? NOTHING;
  kept.set(scope, {...before, unsent: [...before.unsent, {agent, message, body}]});
}

export function forgetKeptAsks(scope: string): void {
  kept.delete(scope);
}

/** 시험 이음새: 앱을 껐다 켠 것처럼. */
export function __resetAskBooks(): void {
  kept.clear();
  standing = null;
}
