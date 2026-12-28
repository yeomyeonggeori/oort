import {
  INITIAL_NAV,
  navReducer,
  visibleTabs,
  workConsoleAvailable,
  type NavState,
  type OpenHostedConnection,
} from '../src/nav/state';

// =============================================================================
// Navigation is a reducer so that "어디서 왔든 뒤로 가면 왔던 곳" can be asserted
// rather than clicked through. Every case below is a way a hand-rolled shell
// normally goes wrong.
//
// DS2-2 (#2714, ADR-0189 D1): 탭이 넷(대화·인박스·에이전트·작업)에서 셋(홈·인박스·
// 검색)으로 줄었다. 에이전트와 작업은 FAB 시트가 여는 **층**이 되었고, 검색은 층에서
// 탭이 되었다. 아래 단정들은 그 옮김 뒤에도 같은 성질(한 겹씩 벗겨지는 뒤로가기,
// 탭 탭이 모든 층을 걷는다)을 잰다.
//
// 폰 홈 새 구조(#8126, owner 2026-12-24): 층이던 「내 업무」가 하단 줄의 탭이 되고, 검색은 탭으로 남되 하단 줄에서 빠졌다(문은 홈 머리의 찾기 단추).
// =============================================================================

const OPEN = {channelId: 'CH-1', title: '#general'};

/** 기본값 위에 필요한 필드만 얹는다. 모양이 바뀌어도 단정이 뜻을 잃지 않게. */
function nav(over: Partial<NavState> = {}): NavState {
  return {...INITIAL_NAV, ...over};
}

describe('the tabs (ADR-0189 D1, #8126)', () => {
  it('starts on 홈 with nothing pushed over it', () => {
    expect(INITIAL_NAV).toEqual({
      tab: 'home',
      conversation: null,
      searchSeed: null,
      agentList: false,
      agent: null,
      workList: false,
      workSession: null,
      workItem: null,
      hosted: null,
      apps: null,
      incomingAddresses: null,
      outgoingNotifications: null,
      settings: false,
      channelBrowse: null,
      channelPreview: null,
      teamMemoryGrants: false,
      workspacePage: null,
      reportsAsked: 0,
    });
  });

  it('신고 알림(ADR-0241 D7)은 층을 모두 걷고 인박스로 가며, 누를 때마다 「처리함을 열어 달라」는 수가 오른다', () => {
    const deep = nav({conversation: OPEN, settings: true, agentList: true});
    const first = navReducer(deep, {type: 'openReportsFromNotification'});
    expect(first).toEqual(nav({tab: 'inbox', reportsAsked: 1}));
    expect(navReducer(first, {type: 'openReportsFromNotification'}).reportsAsked).toBe(2);
  });

  it('채널 미리 보기(#5847): 둘러보기 위의 층 — 뒤로 한 번이면 둘러보기, 참여하면 둘 다 걷고 그 대화, 둘러보기 없이는 안 선다', () => {
    const preview = {channelId: 'ch-design-review', name: '디자인-리뷰', memberCount: 8};
    expect(navReducer(INITIAL_NAV, {type: 'openChannelPreview', preview})).toBe(INITIAL_NAV);
    const browse = navReducer(INITIAL_NAV, {type: 'openChannelBrowse'});
    const open = navReducer(browse, {type: 'openChannelPreview', preview});
    expect(open.channelPreview).toEqual(preview);
    const back = navReducer(open, {type: 'back'});
    expect(back.channelPreview).toBeNull();
    expect(back.channelBrowse).toEqual(browse.channelBrowse);
    const joined = navReducer(open, {
      type: 'openChannelFromBrowse',
      conversation: {channelId: 'ch-design-review', title: '디자인-리뷰'},
    });
    expect(joined.channelPreview).toBeNull();
    expect(joined.channelBrowse).toBeNull();
    expect(navReducer(joined, {type: 'back'})).toEqual(INITIAL_NAV);
  });

  it('채널 둘러보기(#5846): 뒤로 한 번에 걷히고, 참여한 채널은 둘러보기를 걷고 그 대화로, 알림 입구는 걷는다', () => {
    const open = navReducer(INITIAL_NAV, {type: 'openChannelBrowse', initialQuery: '디자인'});
    expect(open.channelBrowse).toEqual({initialQuery: '디자인', seq: 1});
    expect(navReducer(open, {type: 'back'}).channelBrowse).toBeNull();
    const entered = navReducer(open, {
      type: 'openChannelFromBrowse',
      conversation: {channelId: 'ch-design-review', title: '#디자인-리뷰'},
    });
    expect(entered.channelBrowse).toBeNull();
    expect(entered.conversation?.channelId).toBe('ch-design-review');
    expect(navReducer(entered, {type: 'back'})).toEqual(INITIAL_NAV);
    const pushed = navReducer(open, {
      type: 'openFromNotification',
      conversation: {channelId: 'ch-general', title: '#general'},
    });
    expect(pushed.channelBrowse).toBeNull();
  });

  it('하단 줄은 홈 · 인박스 · 내 업무이고, 업무가 꺼진 곳에서는 홈 · 인박스다 — 검색 · 에이전트 · 작업은 칸이 없다', () => {
    expect(visibleTabs(true)).toEqual(['home', 'inbox', 'work']);
    expect(visibleTabs(false)).toEqual(['home', 'inbox']);
  });

  it('switches tabs', () => {
    const next = navReducer(INITIAL_NAV, {type: 'selectTab', tab: 'inbox'});
    expect(next.tab).toBe('inbox');
  });

  it('returns the SAME object when the tab did not change', () => {
    // Identity, not equality. A new object here re-renders the whole shell —
    // including two mounted lists — on every stray tap of the current tab.
    const next = navReducer(INITIAL_NAV, {type: 'selectTab', tab: 'home'});
    expect(next).toBe(INITIAL_NAV);
  });
});

describe('내 업무는 탭이다 (#8126)', () => {
  const ITEM = {number: 7};

  it('내 업무로 가는 길은 열려 있던 층을 걷고 그 탭으로 온다', () => {
    const next = navReducer(nav({conversation: OPEN, agentList: true}), {type: 'openMyWork'});
    expect(next).toEqual(nav({tab: 'work'}));
  });

  it('업무 하나와 대화는 그 위의 층이다 — 뒤로 한 번씩 벗겨지고 탭은 그대로다', () => {
    const work = nav({tab: 'work'});
    const item = navReducer(work, {type: 'openWorkItem', workItem: ITEM});
    expect(item).toEqual(nav({tab: 'work', workItem: ITEM}));
    const talk = navReducer(item, {type: 'openConversation', conversation: OPEN});
    expect(navReducer(talk, {type: 'back'})).toEqual(item);
    expect(navReducer(item, {type: 'back'})).toEqual(work);
    expect(navReducer(work, {type: 'back'})).toBe(work);
  });

  it('업무가 꺼지면 그 탭에 있던 사람만 홈으로 옮기고, 그 위에서 읽던 것은 걷지 않는다', () => {
    expect(navReducer(nav({tab: 'work', conversation: OPEN}), {type: 'workTabGone'})).toEqual(nav({conversation: OPEN}));
    const inbox = nav({tab: 'inbox'});
    expect(navReducer(inbox, {type: 'workTabGone'})).toBe(inbox);
  });
});

describe('a conversation covers the shell', () => {
  it('opens over whichever tab was current', () => {
    const next = navReducer(nav({tab: 'inbox'}), {
      type: 'openConversation',
      conversation: OPEN,
    });
    expect(next).toEqual(nav({tab: 'inbox', conversation: OPEN}));
  });

  it('goes back to the tab it was opened from, not to a default', () => {
    // The bug this prevents: opening a channel from 인박스 and landing on 홈
    // when you press back, having lost the list you were reading.
    expect(
      navReducer(nav({tab: 'inbox', conversation: OPEN}), {type: 'back'}),
    ).toEqual(nav({tab: 'inbox'}));
  });

  it('ignores back when there is nothing to go back from', () => {
    expect(navReducer(INITIAL_NAV, {type: 'back'})).toBe(INITIAL_NAV);
  });

  it('replaces one conversation with another rather than stacking', () => {
    const second = {channelId: 'CH-2', title: '김인턴'};
    const next = navReducer(nav({conversation: OPEN}), {
      type: 'openConversation',
      conversation: second,
    });
    expect(next.conversation).toEqual(second);
    expect(navReducer(next, {type: 'back'}).conversation).toBeNull();
  });

  it('closes the conversation when a tab is selected', () => {
    expect(
      navReducer(nav({conversation: OPEN}), {type: 'selectTab', tab: 'inbox'}),
    ).toEqual(nav({tab: 'inbox'}));
  });

  it('closes the conversation even when the SAME tab is re-selected', () => {
    expect(
      navReducer(nav({conversation: OPEN}), {type: 'selectTab', tab: 'home'}),
    ).toEqual(INITIAL_NAV);
  });
});

describe('검색 is a tab now, and a query handed to it arrives (ADR-0189 D1)', () => {
  it('opens the search tab carrying what was typed into the sidebar filter', () => {
    const next = navReducer(INITIAL_NAV, {type: 'openSearch', initialQuery: '배포'});
    expect(next.tab).toBe('search');
    expect(next.searchSeed).toEqual({initialQuery: '배포', seq: 1});
  });

  it('a second hand-over is a NEW seed, so the search screen is rebuilt with it', () => {
    const first = navReducer(INITIAL_NAV, {type: 'openSearch', initialQuery: '배포'});
    const away = navReducer(first, {type: 'selectTab', tab: 'home'});
    const second = navReducer(away, {type: 'openSearch', initialQuery: '장애'});
    expect(second.searchSeed).toEqual({initialQuery: '장애', seq: 2});
  });

  it('opening search without words keeps whatever the tab was holding', () => {
    const seeded = navReducer(INITIAL_NAV, {type: 'openSearch', initialQuery: '배포'});
    const away = navReducer(seeded, {type: 'selectTab', tab: 'inbox'});
    expect(navReducer(away, {type: 'openSearch'}).searchSeed).toEqual(
      seeded.searchSeed,
    );
  });

  it('closing search goes home with a new, empty seed: the next opening starts clean (#8126)', () => {
    const seeded = navReducer(INITIAL_NAV, {type: 'openSearch', initialQuery: '배포'});
    const closed = navReducer(seeded, {type: 'closeSearch'});
    expect(closed).toEqual({...INITIAL_NAV, searchSeed: {initialQuery: '', seq: 2}});
    expect(navReducer(closed, {type: 'openSearch'}).searchSeed).toEqual({initialQuery: '', seq: 2});
  });

  it('a result opened from search comes back to the search tab', () => {
    const onSearch = navReducer(INITIAL_NAV, {type: 'openSearch', initialQuery: '배포'});
    const reading = navReducer(onSearch, {type: 'openConversation', conversation: OPEN});
    expect(navReducer(reading, {type: 'back'})).toEqual(onSearch);
  });
});

describe('the agent list — a layer opened from the FAB sheet (was the 에이전트 tab)', () => {
  const AGENT = {
    memberId: 'cccccccc-1111-4111-8111-cccccccccccc',
    displayName: '김인턴',
    handle: 'kim-intern',
  };

  it('opens over the current tab without changing it', () => {
    const next = navReducer(nav({tab: 'inbox'}), {type: 'openAgentList'});
    expect(next).toEqual(nav({tab: 'inbox', agentList: true}));
  });

  it('one agent opens over the list and peels back to it', () => {
    const list = navReducer(INITIAL_NAV, {type: 'openAgentList'});
    const one = navReducer(list, {type: 'openAgent', agent: AGENT});
    expect(one).toEqual(nav({agentList: true, agent: AGENT}));
    expect(navReducer(one, {type: 'back'})).toEqual(list);
    expect(navReducer(list, {type: 'back'})).toEqual(INITIAL_NAV);
  });

  it('작성자 프로필에서 에이전트를 열면 뒤에 가려질 대화층을 걷는다', () => {
    const next = navReducer(nav({conversation: OPEN}), {
      type: 'openAgent',
      agent: AGENT,
    });
    expect(next.conversation).toBeNull();
    expect(next.agent).toEqual(AGENT);
  });

  it('sits UNDER a conversation, so the DM comes back to the agent', () => {
    const open = nav({agentList: true, agent: AGENT});
    const withDm = navReducer(open, {type: 'openConversation', conversation: OPEN});
    expect(withDm.agent).toEqual(AGENT);
    const back = navReducer(withDm, {type: 'back'});
    expect(back).toEqual(open);
    expect(navReducer(back, {type: 'back'}).agent).toBeNull();
  });

  it('is closed by a tab tap, like everything else stacked over the tabs', () => {
    expect(
      navReducer(nav({agentList: true, agent: AGENT}), {
        type: 'selectTab',
        tab: 'home',
      }),
    ).toEqual(INITIAL_NAV);
  });

  it('opening the work list closes the agent list — two FAB doors do not stack', () => {
    const agents = navReducer(INITIAL_NAV, {type: 'openAgentList'});
    expect(navReducer(agents, {type: 'openWorkList'})).toEqual(nav({workList: true}));
  });
});

describe('one work session, over the work list (was the 작업 tab)', () => {
  const WORK = {sessionId: 'SESSION-1'};

  it('keeps the detail under the origin conversation it opens', () => {
    const onWork = navReducer(INITIAL_NAV, {type: 'openWorkList'});
    const detail = navReducer(onWork, {type: 'openWorkSession', workSession: WORK});
    expect(detail.workSession).toEqual(WORK);

    const conversation = navReducer(detail, {
      type: 'openConversation',
      conversation: OPEN,
    });
    expect(navReducer(conversation, {type: 'back'})).toEqual(detail);
    expect(navReducer(detail, {type: 'back'})).toEqual(onWork);
    expect(navReducer(onWork, {type: 'back'})).toEqual(INITIAL_NAV);
  });

  it('is cleared by a tab selection', () => {
    expect(
      navReducer(nav({workList: true, workSession: WORK}), {
        type: 'selectTab',
        tab: 'home',
      }),
    ).toEqual(INITIAL_NAV);
  });
});

describe('호스티드 연결, opened from the agent list (goal HAP-UX3)', () => {
  const CONNECTION: OpenHostedConnection = {
    connectionId: 'dddddddd-1111-4111-8111-dddddddddddd',
    agentMemberId: 'cccccccc-1111-4111-8111-cccccccccccc',
    title: '김인턴',
  };

  const onAgents = nav({agentList: true});

  it('opens the list over the agent list', () => {
    expect(navReducer(onAgents, {type: 'openHostedList'})).toEqual({
      ...onAgents,
      hosted: {kind: 'list'},
    });
  });

  it('is exclusive with 「one agent」 — opening the list closes an open agent', () => {
    const onAgent = nav({
      agentList: true,
      agent: {
        memberId: CONNECTION.agentMemberId,
        displayName: '김인턴',
        handle: 'kim-intern',
      },
    });
    expect(navReducer(onAgent, {type: 'openHostedList'})).toEqual({
      ...onAgents,
      hosted: {kind: 'list'},
    });
  });

  it('peels the detail back to the list, then the list, then the agent list', () => {
    const list = navReducer(onAgents, {type: 'openHostedList'});
    const detail = navReducer(list, {
      type: 'openHostedConnection',
      connection: CONNECTION,
    });
    expect(detail.hosted).toEqual({kind: 'detail', connection: CONNECTION});
    const backToList = navReducer(detail, {type: 'back'});
    expect(backToList.hosted).toEqual({kind: 'list'});
    const closed = navReducer(backToList, {type: 'back'});
    expect(closed).toEqual(onAgents);
    expect(navReducer(closed, {type: 'back'})).toEqual(INITIAL_NAV);
  });

  it('is cleared by a tab selection, list or detail', () => {
    const detail = navReducer(navReducer(onAgents, {type: 'openHostedList'}), {
      type: 'openHostedConnection',
      connection: CONNECTION,
    });
    expect(navReducer(detail, {type: 'selectTab', tab: 'home'})).toEqual(
      INITIAL_NAV,
    );
  });
});

describe('sign-out', () => {
  it('forgets where the previous person was', () => {
    const deep = nav({
      tab: 'search',
      conversation: OPEN,
      searchSeed: {initialQuery: '배포', seq: 3},
      agentList: true,
      agent: {
        memberId: 'cccccccc-1111-4111-8111-cccccccccccc',
        displayName: '김인턴',
        handle: 'kim-intern',
      },
    });
    expect(navReducer(deep, {type: 'reset'})).toEqual(INITIAL_NAV);
  });
});

describe('a notification is a new way in (#2569)', () => {
  const FROM_PUSH = {
    channelId: 'CH-9',
    title: '#배포',
    notification: {messageId: 'MSG-1', threadRootId: null, token: 1},
  };

  it('opens on 홈 with every other layer taken down', () => {
    // The person came from the lock screen, not from the agent they happened to
    // have open. Stacking the conversation over that layer would make 뒤로 land
    // somewhere they never walked through.
    const deep = nav({
      tab: 'search',
      conversation: OPEN,
      searchSeed: {initialQuery: '배포', seq: 1},
      agentList: true,
      agent: {
        memberId: 'cccccccc-1111-4111-8111-cccccccccccc',
        displayName: '김인턴',
        handle: 'kim-intern',
      },
      workList: true,
      workSession: {sessionId: 'ws-1'},
      hosted: {kind: 'list'},
    });
    expect(
      navReducer(deep, {type: 'openFromNotification', conversation: FROM_PUSH}),
    ).toEqual({
      ...deep,
      tab: 'home',
      conversation: FROM_PUSH,
      agentList: false,
      agent: null,
      workList: false,
      workSession: null,
      hosted: null,
    });
  });

  it('comes back to the conversation list in one step', () => {
    const opened = navReducer(nav({tab: 'inbox'}), {
      type: 'openFromNotification',
      conversation: FROM_PUSH,
    });
    expect(navReducer(opened, {type: 'back'})).toEqual(INITIAL_NAV);
  });
});

describe('「작업 끝남」 알림 입구 (#3342)', () => {
  it('열려 있던 층을 모두 걷고, 홈 탭 위에 작업 목록과 그 위의 세션을 깐다', () => {
    const stacked = nav({
      tab: 'inbox',
      conversation: OPEN,
      agentList: true,
      workList: true,
      searchSeed: {initialQuery: 'x', seq: 1},
    });
    const next = navReducer(stacked, {
      type: 'openWorkSessionFromNotification',
      workSession: {sessionId: 'S-1'},
    });
    expect(next).toMatchObject({
      tab: 'home',
      conversation: null,
      agentList: false,
      agent: null,
      workList: true,
      workSession: {sessionId: 'S-1'},
      hosted: null,
    });
  });

  it('뒤로는 한 겹씩이다 — 세션 → 작업 목록 → 홈', () => {
    const opened = navReducer(nav({tab: 'search'}), {
      type: 'openWorkSessionFromNotification',
      workSession: {sessionId: 'S-1'},
    });
    const toList = navReducer(opened, {type: 'back'});
    expect(toList).toMatchObject({tab: 'home', workSession: null, workList: true});
    const toHome = navReducer(toList, {type: 'back'});
    expect(toHome).toMatchObject({tab: 'home', workSession: null, workList: false});
  });
});

describe('세션 화면의 문 — 웹과 같은 판정 (#5593)', () => {
  const host = (over: Record<string, unknown> = {}) => ({online: true, revokedAtMs: null, ...over});

  it('지금 온라인인 호스트가 하나라도 있으면 선다 — 누구의 호스트든(관전 표면, #2854)', () => {
    expect(workConsoleAvailable([host()])).toBe(true);
    expect(workConsoleAvailable([host({online: false}), host()])).toBe(true);
  });

  it('호스트가 없거나, 모두 꺼졌거나, 해지됐거나, 아직 목록을 못 받았으면 서지 않는다', () => {
    expect(workConsoleAvailable([])).toBe(false);
    expect(workConsoleAvailable([host({online: false})])).toBe(false);
    expect(workConsoleAvailable([host({revokedAtMs: 1})])).toBe(false);
    expect(workConsoleAvailable(undefined)).toBe(false);
    expect(workConsoleAvailable(null)).toBe(false);
  });
});

describe('보낸 직후 그 세션으로 (#5593)', () => {
  it('열린 대화·에이전트 층을 걷고 작업 목록 위에 세션을 연다 — 탭은 그대로', () => {
    const stacked = nav({
      tab: 'inbox',
      conversation: OPEN,
      agentList: true,
      agent: {memberId: 'A-1', displayName: '그록봇', handle: 'grok'},
    });
    const next = navReducer(stacked, {
      type: 'enterWorkSession',
      workSession: {sessionId: 'S-1'},
    });
    expect(next).toEqual(nav({tab: 'inbox', workList: true, workSession: {sessionId: 'S-1'}}));
  });

  it('뒤로는 한 겹씩이다 — 세션 → 작업 목록 → 보낸 탭', () => {
    const opened = navReducer(nav({tab: 'search', conversation: OPEN}), {
      type: 'enterWorkSession',
      workSession: {sessionId: 'S-1'},
    });
    const toList = navReducer(opened, {type: 'back'});
    expect(toList).toEqual(nav({tab: 'search', workList: true}));
    expect(navReducer(toList, {type: 'back'})).toEqual(nav({tab: 'search'}));
  });

  it('(대조) 같은 자리에서 옛 `openWorkSession` 은 대화를 남긴다 — 대화 판이 세션 판 위에 그려져 새 화면이 가려진다', () => {
    const opened = navReducer(nav({conversation: OPEN}), {
      type: 'openWorkSession',
      workSession: {sessionId: 'S-1'},
    });
    expect(opened.conversation).toEqual(OPEN);
  });
});

describe('열려 있는 채널을 내가 나갔다 (#4229)', () => {
  it('그 대화 층을 걷어 아래 화면(사이드바)으로 돌아간다 — 대소문자가 달라도 같은 채널이다', () => {
    const next = navReducer(nav({conversation: OPEN}), {type: 'channelLeft', channelId: 'ch-1'});
    expect(next.conversation).toBeNull();
    expect(next.tab).toBe('home');
  });

  it('다른 채널이 열려 있거나 아무것도 안 열렸으면 상태를 건드리지 않는다', () => {
    const open = nav({conversation: OPEN});
    expect(navReducer(open, {type: 'channelLeft', channelId: 'CH-2'})).toBe(open);
    expect(navReducer(INITIAL_NAV, {type: 'channelLeft', channelId: 'CH-1'})).toBe(INITIAL_NAV);
  });
});

// ---- 「설정」 층 (#4457) ------------------------------------------------------------------
//
// 홈 머리의 내 얼굴이 여는 전체 화면. 시트였던 프로필이 페이지가 되면서 셸의 층이 되었다
// (`phone-sheets.md` §1: 페이지는 화면 스택에 쌓여 가장자리 밀기로 닫힌다). 층 중 가장 아래다 —
// 그래서 위에 얹힌 층이 먼저 벗겨지고 설정이 맨 마지막에 닫힌다.

describe('「설정」 층 (#4457)', () => {
  it('얼굴을 누르면 설정만 서고 탭과 다른 층은 그대로다', () => {
    expect(navReducer(INITIAL_NAV, {type: 'openSettings'})).toEqual(
      nav({settings: true}),
    );
  });

  it('이미 열려 있으면 같은 상태를 돌려준다 — 렌더가 늘지 않는다', () => {
    const open = navReducer(INITIAL_NAV, {type: 'openSettings'});
    expect(navReducer(open, {type: 'openSettings'})).toBe(open);
  });

  it('뒤로 한 번이면 닫히고 홈으로 돌아온다', () => {
    const open = navReducer(INITIAL_NAV, {type: 'openSettings'});
    expect(navReducer(open, {type: 'back'})).toEqual(INITIAL_NAV);
  });

  it('가장 아래 층이다 — 위에 얹힌 대화가 먼저 벗겨지고 설정은 남는다', () => {
    const open = navReducer(INITIAL_NAV, {type: 'openSettings'});
    const over = navReducer(open, {type: 'openConversation', conversation: OPEN});
    const peeled = navReducer(over, {type: 'back'});
    expect(peeled).toEqual(open);
    expect(navReducer(peeled, {type: 'back'})).toEqual(INITIAL_NAV);
  });

  it('탭 선택·검색 입구·알림 입구는 설정을 걷는다 — 새 입구는 지나온 적 없는 층 위에 서지 않는다', () => {
    const open = navReducer(INITIAL_NAV, {type: 'openSettings'});
    expect(navReducer(open, {type: 'selectTab', tab: 'inbox'}).settings).toBe(false);
    expect(navReducer(open, {type: 'selectTab', tab: 'home'}).settings).toBe(false);
    expect(navReducer(open, {type: 'openSearch', initialQuery: '배포'}).settings).toBe(false);
    expect(
      navReducer(open, {type: 'openFromNotification', conversation: OPEN}).settings,
    ).toBe(false);
    expect(
      navReducer(open, {
        type: 'openWorkSessionFromNotification',
        workSession: {sessionId: 'S-1'},
      }).settings,
    ).toBe(false);
  });

  it('로그아웃(reset)은 설정을 걷는다 — 다음 사람이 설정 페이지에 착지하지 않는다', () => {
    const open = navReducer(INITIAL_NAV, {type: 'openSettings'});
    expect(navReducer(open, {type: 'reset'})).toEqual(INITIAL_NAV);
  });
});

// ---- 대화 안의 「설정 열기」 (#4319) ----------------------------------------------------------------
//
// 내 프로필 시트(대화 화면 안)의 「설정 열기」가 부른다. 설정은 층 중 가장 아래라서 대화(와 그 밑의 층)가 남아 있으면 가려진다 —
// `openSettings` 만 부르면 설정이 서도 아무것도 안 보이고, 나중에 뒤로 가기에서 불쑥 나타난다.

describe('대화 안의 「설정 열기」 (#4319)', () => {
  const conversationOver = (over: Partial<NavState> = {}) =>
    navReducer(nav(over), {type: 'openConversation', conversation: OPEN});

  it('홈 위의 대화에서는 대화를 걷고 설정만 세운다', () => {
    const next = navReducer(conversationOver(), {type: 'openSettingsFromConversation'});
    expect(next).toEqual(nav({settings: true}));
    expect(next.conversation).toBeNull();
  });

  it('대화만 걷고 `openSettings` 를 부르면 에이전트 상세 위의 대화에서 설정이 가려진다 — 그래서 이 액션이 따로 있다', () => {
    const agent = {memberId: 'A-1', displayName: '달무리 도우미', handle: 'dalmuri-helper'};
    const over = conversationOver({agent});
    // 대화 하나만 걷는 `back` + `openSettings` 는 에이전트 상세를 남긴다 — 설정이 그 **밑**에 선다.
    const naive = navReducer(navReducer(over, {type: 'back'}), {type: 'openSettings'});
    expect(naive.settings).toBe(true);
    expect(naive.agent).toEqual(agent);
    // 이 액션은 그 밑의 층까지 걷는다.
    const next = navReducer(over, {type: 'openSettingsFromConversation'});
    expect(next.settings).toBe(true);
    expect(next.conversation).toBeNull();
    expect(next.agent).toBeNull();
  });

  it('작업 목록·작업 세션 위의 대화에서도 모든 층을 걷는다', () => {
    const next = navReducer(
      conversationOver({workList: true, workSession: {sessionId: 'S-1'}}),
      {type: 'openSettingsFromConversation'},
    );
    expect(next).toEqual(nav({settings: true}));
  });

  it('탭은 그대로다 — 설정을 닫으면 대화를 열던 탭으로 돌아온다', () => {
    const search = navReducer(INITIAL_NAV, {type: 'openSearch', initialQuery: '배포'});
    const open = navReducer(
      navReducer(search, {type: 'openConversation', conversation: OPEN}),
      {type: 'openSettingsFromConversation'},
    );
    expect(open.tab).toBe('search');
    expect(open.searchSeed).toEqual(search.searchSeed);
    expect(navReducer(open, {type: 'back'})).toEqual(search);
  });
});

describe('「팀 기억 허용」 모달 페이지 (#7411)', () => {
  it('인박스에서 열면 탭은 유지되고, 뒤로 한 번이면 인박스로 돌아온다', () => {
    const onInbox = nav({tab: 'inbox'});
    const opened = navReducer(onInbox, {type: 'openTeamMemoryGrants'});
    expect(opened).toEqual(nav({tab: 'inbox', teamMemoryGrants: true}));
    expect(navReducer(opened, {type: 'openTeamMemoryGrants'})).toBe(opened);
    expect(navReducer(opened, {type: 'back'})).toEqual(onInbox);
  });

  it('탭 선택 · 알림 입구 · 로그아웃은 허용 목록 층을 걷는다', () => {
    const opened = navReducer(nav({tab: 'inbox'}), {type: 'openTeamMemoryGrants'});
    expect(navReducer(opened, {type: 'selectTab', tab: 'home'}).teamMemoryGrants).toBe(false);
    expect(
      navReducer(opened, {type: 'openFromNotification', conversation: OPEN}).teamMemoryGrants,
    ).toBe(false);
    expect(navReducer(opened, {type: 'reset'})).toEqual(INITIAL_NAV);
  });
});

describe('「워크스페이스 추가」 와 「멤버 초대」 의 장 (#4289)', () => {
  const page = {kind: 'join' as const, serverUrl: '', inviteCode: 'one'};

  it('초대 링크는 알림처럼 새 입구다: 열려 있던 층을 걷고 서며, 뒤로 한 번이면 있던 탭이다', () => {
    const deep = nav({tab: 'inbox', conversation: OPEN, settings: true});
    const opened = navReducer(deep, {type: 'openWorkspacePage', page});
    expect(opened).toEqual(nav({tab: 'inbox', workspacePage: {page, seq: 1}}));
    expect(navReducer(opened, {type: 'back'})).toEqual(nav({tab: 'inbox'}));
  });

  it('장이 서 있는데 또 오면 새로 선다: 적던 이메일과 비밀번호가 다른 초대로 옮겨 가지 않는다', () => {
    const first = navReducer(INITIAL_NAV, {type: 'openWorkspacePage', page});
    const second = navReducer(first, {type: 'openWorkspacePage', page: {...page, inviteCode: 'two'}});
    expect(second.workspacePage).toEqual({page: {...page, inviteCode: 'two'}, seq: 2});
  });

  it('탭 선택 · 알림 입구 · 로그아웃은 이 장을 걷는다', () => {
    const opened = navReducer(INITIAL_NAV, {type: 'openWorkspacePage', page});
    expect(navReducer(opened, {type: 'selectTab', tab: 'home'}).workspacePage).toBeNull();
    expect(navReducer(opened, {type: 'openFromNotification', conversation: OPEN}).workspacePage).toBeNull();
    expect(navReducer(opened, {type: 'reset'})).toEqual(INITIAL_NAV);
  });
});
