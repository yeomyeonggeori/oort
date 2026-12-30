import {comettoSpoken} from '@momo/core/features/cometto/spoken';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import type {MessageService} from '@momo/core/i18n/types';

import {silentWord} from './RequestThinkingLine';
import {agentTurnsInChannel, useAgentWorkingSignals} from './workingSignal';

export interface DoingNow {
  /** 이 대화에서 이 에이전트의 열린 턴. 끝났으면 없다. */
  turn: AgentWorkingSignal | undefined;
  /** 지금 하는 일 한마디. 모르면 빈 글이다. */
  what: string;
  /** 소식이 끊겼다. 그때의 한마디는 얼마나 조용한지다. */
  silent: boolean;
}

/**
 * 대화 맨 아래의 하는 일 줄이 하는 말 (#8097 · #8126). 하는 일은 초 단위로 바뀐다. **줄이 스스로 듣는다**: 목록의 항목에 실으면 그 박자로 목록 전체가
 * 다시 그려진다(`WorkingRow` 의 계약 그대로).
 */
export function useDoingNow(channelId: string, memberId: string, nowMs: number): DoingNow {
  const turn = agentTurnsInChannel(useAgentWorkingSignals(), channelId, Date.now()).find(each => each.memberId.toLowerCase() === memberId.toLowerCase());
  const quiet = turn?.server === undefined ? undefined : silentWord(turn.server, nowMs);
  return {turn, what: quiet ?? (turn?.headlines[0]?.trim() || turn?.server?.latestStage?.trim() || ''), silent: quiet !== undefined};
}

/** 그 줄의 이름표. */
export function doingLabel(formatMessage: MessageService['formatMessage'], name: string, {what, silent}: DoingNow): string {
  if (what === '') return formatMessage('chat.working.spoken', {name});
  return silent ? `${name} · ${what}` : comettoSpoken(formatMessage, name, what);
}

/**
 * 그 줄을 누르면 무엇이 열리는가(화면 읽기의 도움말). 서버가 진행을 적는 일이면 작업 기록이고, 짧은 답에는 기록이 없어 「일하는 에이전트」
 * (그만하기가 있는 시트)다. 채널에서는 늘 「일하는 에이전트」다(`opensAgents`, `OpenWork`).
 */
export const doorHint = (formatMessage: MessageService['formatMessage'], name: string, {turn}: DoingNow, opensAgents: boolean): string =>
  opensAgents || turn?.server === undefined
    ? formatMessage('timeline.agentRail.open', {label: ''}).trim()
    : formatMessage('timeline.agentRail.openRecord', {name});
