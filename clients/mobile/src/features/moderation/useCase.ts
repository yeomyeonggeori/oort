import {
  agoWords,
  caseWhere,
  endedByMyPress,
  fetchCase,
  fetchCaseFile,
  pressCase,
  pressRefusal,
  PRESS_REFUSAL_KEYS,
  type CaseFile,
  type CasePress,
  type CaseSeen,
  type DeskCase,
} from '@momo/core/features/moderation/desk';
import {deskKey} from '@momo/core/features/moderation/deskList';
import {moderationPath} from '@momo/core/features/moderation/mine';
import {memberFor} from '@momo/core/features/workspace/directory';
import {isCurrentSession, sessionStamp} from '@momo/core/lib/sessionStamp';
import {useMutation, useQueryClient} from '@tanstack/react-query';
import {Directory, File, Paths} from 'expo-file-system';

import {useLocaleService} from '../../i18n/useLocaleService';
import {presentShareSheet} from '../../lib/shareSheet';
import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {useSession} from '../../session/useSession';
import {fetchToFile, safeFileName} from '../attachments/content';
import {readAsDataUrl} from '../conversation/unfurlImage';
import {useDirectory, workspaceKeys} from '../workspace/queries';

// =============================================================================
// 사건 하나를 읽고 끝낸다 (ADR-0241 D7).
//
// 읽는 것이 「열어 본 것」이다: 부르는 쪽이 화면에 보인 뒤에만 `open`을 켠다(`useSeen`). 누가 바꾸면 개인 통로의 신호로 `HiddenProvider`가
// `deskKey` 아래를 모두 다시 읽힌다. 그때도 지금 화면에 서 있는 것만 읽는다.
// =============================================================================

export function useCase(id: string, open: boolean) {
  const {workspaceId, member} = useSession();
  return useGuardedCachedQuery({
    queryKey: [...deskKey(workspaceId, member.id), 'case', id],
    queryFn: () => fetchCase(workspaceId, id),
    enabled: open,
    // 다시 읽다 끊겨도 펴 둔 카드를 거두지 않는다. 더는 볼 수 없다는 답(404)이면 거둔다.
    keepPrevious: true,
  });
}

/** 사건이 쥔 그림. 폰에 파일로 남기지 않는다. */
export function useCaseImage(caseId: string, fileId: string | undefined) {
  const {workspaceId, member} = useSession();
  return useGuardedCachedQuery({
    queryKey: [...deskKey(workspaceId, member.id), 'file', caseId, fileId],
    queryFn: async ({signal}) => readAsDataUrl(await fetchCaseFile(workspaceId, caseId, fileId!, signal)),
    enabled: fileId !== undefined,
    // 사본은 바뀌지 않는다.
    staleTime: Infinity,
  });
}

/** 그림이 아닌 파일은 받아서 공유 시트로 넘긴다. 시트가 걷히면 폰에서 지운다. */
export async function shareCaseFile(workspaceId: string, caseId: string, file: CaseFile): Promise<void> {
  const room = new Directory(Paths.cache, 'oort-reports');
  // 시트가 떠 있는 채 앱이 꺼졌으면 앞의 것이 남아 있다.
  if (room.exists) room.delete();
  room.create({intermediates: true, idempotent: true});
  try {
    const path = moderationPath(workspaceId, `cases/${encodeURIComponent(caseId)}/files/${encodeURIComponent(file.id)}`);
    const {uri} = await fetchToFile(path, new File(room, safeFileName(file.name)));
    await presentShareSheet({title: file.name, url: uri});
  } finally {
    if (room.exists) room.delete();
  }
}

/** 신고된 사람의 지금 명부 줄. 나간 사람이면 없다. */
export function useWhose(c: DeskCase) {
  const {workspaceId} = useSession();
  const {directory} = useDirectory(workspaceId);
  return {directory, member: memberFor(directory, c.whose.memberId)};
}

/** 「1:1 대화 · 어제 신고」. */
export function useCaseLine(c: DeskCase, nowMs: number): string {
  const locale = useLocaleService();
  const t = locale.formatMessage;
  return t('moderation.desk.head', {where: caseWhere(t, c), when: agoWords(locale, c.openedAtMs, nowMs)});
}

/** 이 사건이 어떻게 끝났나. `mine`이면 내가 누른 것이고, 아니면 남이 먼저 끝냈다. */
export interface CaseEnd {
  mine: boolean;
  outcome: string;
  by?: string;
}

export function useCasePress(c: DeskCase, seen: CaseSeen, onEnd: (end: CaseEnd) => void) {
  const {workspaceId, member} = useSession();
  const client = useQueryClient();
  const {mutate, isPending, variables, error, reset} = useMutation({
    // 끊긴 채 누른 것이 멈춰 있다가 이어진 뒤에 혼자 나가지 않는다.
    networkMode: 'always',
    mutationFn: async (press: CasePress): Promise<CaseEnd | null> => {
      const startedAs = sessionStamp();
      try {
        const outcome = await pressCase(workspaceId, c.id, press, seen);
        return press.action === 'note' || outcome === null ? null : {mine: true, outcome};
      } catch (failure) {
        // 그사이 다른 계정으로 옮겼으면 다시 읽지 않는다: 옮겨 간 계정의 토큰으로 나간다(#4289).
        if (pressRefusal(failure) !== 'closed' || !isCurrentSession(startedAs)) throw failure;
        // 남이 먼저 끝냈거나, 답을 못 받아 다시 누른 내 것이 벌써 되어 있다. 다시 읽어서 가른다.
        const now = await fetchCase(workspaceId, c.id);
        if (now.outcome === null || now.outcome === c.outcome) throw failure;
        return {mine: endedByMyPress(now, press, member.id), outcome: now.outcome, by: now.ended?.by?.name};
      }
    },
    onSuccess: (end, press) => {
      if (press.action === 'remove_member') void client.invalidateQueries({queryKey: workspaceKeys.roster(workspaceId)});
      if (end !== null) onEnd(end);
    },
    // 메모는 보일 때까지 기다린다: 적은 말이 칸에서 사라지고 잠시 아무 데도 없지 않게.
    onSettled: (_end, _error, press) => {
      const again = client.invalidateQueries({queryKey: deskKey(workspaceId, member.id)});
      return press.action === 'note' ? again : undefined;
    },
  });
  const refusal = error === null ? null : pressRefusal(error);
  return {
    press: mutate,
    /** 지금 보내고 있는 것. */
    sending: isPending ? variables.action : null,
    /** 안 된 까닭의 말. 메모는 끝내는 일이 아니라서 제 말이 있다. */
    failure: refusal === null ? null : variables!.action === 'note' && refusal !== 'missing' ? ('moderation.desk.noteFailed' as const) : PRESS_REFUSAL_KEYS[refusal === 'closed' ? 'retry' : refusal],
    reset,
  };
}
