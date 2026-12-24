import type {Directory} from '@momo/core/features/workspace/directory';
import type {MutableRefObject} from 'react';

import type {PressDragSink} from '../../conversation/useLongPress';
import type {ChannelRowTarget} from '../../sidebar/channelRowActions';
import type {SidebarRow} from '../../sidebar/rows';
import type {RowHands} from './homeParts';
import type {HomeRow} from './homeRows';

/**
 * 홈이 아는 대화들과 그 줄의 손 (#8126). 찾기가 홈과 같은 줄을 세우는 데 쓴다 — 마지막 글을 따로 읽으면 두 곳의 새 글이 어긋난다.
 * 늘 서 있는 홈 화면이 내주고(`shell/HomeDock`), 첫 목록이 오기 전에는 없다.
 */
export interface HomeShelf {
  /** 모든 대화, 최근 글부터. 아직 1:1 이 없는 에이전트도 있다. 옛 서버면 마지막 글 없이 이름과 안 읽은 수뿐이다. */
  rows: readonly HomeRow[];
  directory: Directory;
  pinned: ReadonlySet<string>;
  canPin: boolean;
  actionTargetFor: (row: SidebarRow) => ChannelRowTarget | null;
  hands: Omit<RowHands, 'open'>;
  dragRef: MutableRefObject<PressDragSink | null>;
  /** 꾹 누른 메뉴가 서 있다. 그 뒤의 목록은 구르지 않는다. */
  menuOpen: boolean;
}
