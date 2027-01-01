import React, {createContext, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {Image, StyleSheet, View} from 'react-native';

import {ASK_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {useStyles} from '../../design/theme';
import {homeLook, WORKSPACE_PANE, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useAccounts, type PhoneAccount} from '../../session/accounts';
import {COMETTO_FACE} from '../conversation/Avatar';
import type {WorkspaceLogo} from '../home/workspaceLogo';
import {WorkspaceLogoSlot} from '../home/WorkspaceLogoSlot';
import {arrivalText} from './accountCopy';

// =============================================================================
// 어느 워크스페이스에 들어왔는지 한 번 말한다 (#4289, 확정 시안 phone-home-3 의 `toast`).
//
// 계정이 바뀌면 앱의 화면이 통째로 새로 선다. 그래서 「방금 바뀌었다」 는 그 위(`App.tsx`)에 사는 공급자가 보고, 새 홈이 이름을 아는 대로 한 번 말한다.
// 앱을 켤 때와 첫 로그인은 바뀐 것이 아니다.
// =============================================================================

interface Arrival {
  workspaceId: string;
  /** 이 폰에 있던 곳으로 바꿨는가, 새로(또는 다시 로그인해) 들어왔는가. */
  how: 'switched' | 'entered';
  at: number;
}

const ArrivalContext = createContext<{arrival: Arrival | null; take: () => void} | null>(null);

export function WorkspaceArrivalProvider({children}: {children: React.ReactNode}): React.JSX.Element {
  const {accounts} = useAccounts();
  const [arrival, setArrival] = useState<Arrival | null>(null);
  /** 앞에 보던 계정과, 그때 이 폰에 로그인되어 있던 계정들. */
  const before = useRef<{key: string; workspaceId: string; ready: ReadonlySet<string>} | null>(null);
  useEffect(() => {
    const ready = accounts.filter(account => !account.needsLogin);
    // 로그인된 계정이 하나도 없으면 다음에 들어오는 것은 첫 로그인이다.
    if (ready.length === 0) {
      before.current = null;
      setArrival(null);
      return;
    }
    const now = ready.find(account => account.active);
    // 칸을 옮기는 사이다. 앞의 것을 그대로 기억한다.
    if (now === undefined) return;
    const was = before.current;
    before.current = {key: now.key, workspaceId: now.workspaceId, ready: new Set(ready.map(keyOf))};
    if (was === null || was.workspaceId === now.workspaceId) return;
    setArrival({workspaceId: now.workspaceId, how: was.ready.has(now.key) ? 'switched' : 'entered', at: Date.now()});
  }, [accounts]);
  const value = useMemo(() => ({arrival, take: () => setArrival(null)}), [arrival]);
  return <ArrivalContext.Provider value={value}>{children}</ArrivalContext.Provider>;
}

const keyOf = (account: PhoneAccount): string => account.key;

/** 이름이 이보다 늦게 오면 말하지 않는다. 이미 다른 일을 하고 있다. */
const STALE_MS = 15_000;

/** 새 홈이 부른다. 이름을 알게 되면 탭바 위의 한 줄로 한 번 말하고(낭독도 그 줄이 한다) 잊는다. */
export function useSayArrival({workspaceId, name, logo, visible, say}: {
  workspaceId: string;
  /** 서버에서 읽은 이름. 아직 모르면 빈 글자다. */
  name: string;
  logo: WorkspaceLogo;
  visible: boolean;
  say: (text: string, undo: undefined, mark: React.ReactNode) => void;
}): void {
  const formatMessage = useFormatMessage();
  const waiting = useContext(ArrivalContext);
  useEffect(() => {
    const arrival = waiting?.arrival ?? null;
    if (waiting === null || arrival === null || arrival.workspaceId !== workspaceId || !visible || name === '') return;
    waiting.take();
    if (Date.now() - arrival.at > STALE_MS) return;
    say(arrivalText(formatMessage, arrival.how, name), undefined, arrival.how === 'entered' ? <Met logo={logo} /> : <Done />);
  }, [waiting, workspaceId, name, logo, visible, say, formatMessage]);
}

/** 바꿨다: ✓. */
function Done(): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return <Image accessibilityElementsHidden source={ASK_ICONS.chosen} style={styles.done} testID="workspace-arrival-switched" />;
}

/** 새로 들어왔다: 코메토와 워크스페이스가 나란히. */
function Met({logo}: {logo: WorkspaceLogo}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.pair} accessibilityElementsHidden testID="workspace-arrival-entered">
      <Image source={COMETTO_FACE} style={styles.face} />
      {logo.kind === 'avatar' ? (
        <View style={styles.place}>
          <WorkspaceLogoSlot flat logo={logo} size={WORKSPACE_PANE.pair} corner={WORKSPACE_PANE.pairRadius} />
        </View>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    done: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.text},
    pair: {flexDirection: 'row'},
    face: {width: WORKSPACE_PANE.pair, height: WORKSPACE_PANE.pair, borderRadius: WORKSPACE_PANE.pairRadius},
    place: {marginLeft: WORKSPACE_PANE.pairOverlap, borderRadius: WORKSPACE_PANE.pairRadius + WORKSPACE_PANE.pairRing, borderWidth: WORKSPACE_PANE.pairRing, borderColor: homeLook(color).lift},
  });
