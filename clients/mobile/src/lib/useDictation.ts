import {useEffect, useRef, useState} from 'react';
import {Animated, AppState} from 'react-native';

import {useMobileLocale} from '../i18n/LocaleProvider';
import {dictationNative, joinSpoken, type DictationEnd, type MomoDictationNative} from './dictation';

// =============================================================================
// 받아쓰기의 상태 (#8098 · #4306, ADR-0232 증보 1). 쉼 → 여는 중 → 듣는 중 → 끝맺는 중 → 쉼, 또는 안 됨(까닭).
//
//   - 말은 쓰던 글 뒤에 붙는다. 붙이는 순간의 글을 읽으므로 듣는 동안 자판으로 고친 것도 남는다.
//   - **보내지 않는다.** 쓰던 글을 읽고 고치는 길만 받고 보내는 길은 받지 않는다. 보내기를 막을 값(`waiting`)을 줄 뿐이다.
//   - 언어는 앱의 언어다. 이 기기가 그 언어를 스스로 알아듣지 못하면 듣기를 시작하지 않는다.
//   - 스스로 다시 듣지 않는다: 권한을 묻는 사이 버렸거나 앱을 벗어났으면, 허용해도 마이크는 열리지 않는다.
// =============================================================================

export type DictationPhase =
  | 'idle'
  /** 권한을 묻거나 마이크를 여는 중. */
  | 'asking'
  | 'listening'
  /** 마이크는 닫혔고 마지막 말이 확정되는 중. */
  | 'finishing'
  | 'unavailable';

/** 안 되는 까닭. `unsupported` 이 기기 · 이 언어로는 안 됨 · `denied` 권한이 꺼져 있음 · `failed` 이번에는 마이크를 못 엶. */
export type DictationBlock = 'unsupported' | 'denied' | 'failed';

export interface DictationView {
  phase: DictationPhase;
  /** `unavailable` 일 때만 있다. */
  block: DictationBlock | null;
  /** 이번에 들은 글. 아직 바뀌고, 쓰던 글에는 없다. */
  heard: string;
  /** 듣는 동안 남은 초(60 → 0). */
  secondsLeft: number | null;
  /** 바로 앞의 듣기가 끝난 까닭. 다시 누르면 지워진다. */
  ended: DictationEnd | null;
}

export interface Dictation extends DictationView {
  /**
   * 듣는 중이거나 끝맺는 중이다(끝낸 뒤 적어도 400ms). 이동안 보내면 방금 한 말이 빠진다. `SendBar` 의 `waiting` 은 단추만 끄고
   * 자판의 보내기는 그대로라, `onSubmit` 쪽에서도 이 값을 본다.
   */
  waiting: boolean;
  /** 지금 소리의 크기 0~1(물결). 화면을 다시 그리지 않고 흐른다. */
  level: Animated.Value;
  /** 마이크를 누름. 권한은 이때 처음 묻는다. `unavailable` 에서도 누를 수 있고 그때마다 새로 확인한다. */
  start: () => void;
  /** 끝(✓). 지금까지 한 말이 확정되어 쓰던 글 뒤에 붙는다. */
  stop: () => void;
  /** 취소(✕). 이번에 한 말만 버린다. */
  cancel: () => void;
}

/**
 * 쓰던 글이 있는 곳. `read` 는 부른 순간의 글을 돌려줘야 한다(저장소의 읽기, 또는 ref). 듣는 중에 화면이 사라지면 마지막 말은 그 뒤에
 * 확정되므로, 그 말까지 남기려면 둘 다 화면보다 오래 사는 저장소의 것이어야 한다.
 */
export interface DictationDraft {
  read: () => string;
  write: (draft: string) => void;
}

/** 끝낸 뒤 보내기를 막는 가장 짧은 시간(ADR-0232 D4): 끝(✓)을 두 번 누른 것이 보내기가 되지 않게. */
const HOLD_MS = 400;
/** 네이티브는 3초 안에 꼭 끝을 알린다. 그래도 오지 않으면 보내기를 영영 막지 않고 놓는다. */
const GIVE_UP_SECONDS = 5;

const REST: DictationView = {phase: 'idle', block: null, heard: '', secondsLeft: null, ended: null};
const blocked = (block: DictationBlock): DictationView => ({...REST, phase: 'unavailable', block});

/** 듣기 한 번. */
interface Go {
  id: number;
  heard: string;
  /** 마이크가 닫힌 때. 듣는 동안은 null. */
  closedAt: number | null;
  /** 확정된 글이 쓰던 글에 들어갔다. */
  settled: boolean;
  /** 끝날 때 거둘 것(구독 · 시계). */
  undo: (() => void)[];
}

/** 앱 전체에서 하나씩 는다: 화면이 바뀌어도 번호가 겹치지 않는다. */
let lastId = 0;

function dictating(
  native: MomoDictationNative | null,
  level: Animated.Value,
  draft: () => DictationDraft,
  show: (view: DictationView) => void,
) {
  let view = native === null ? blocked('unsupported') : REST;
  let go: Go | null = null;

  const set = (next: DictationView) => {
    view = next;
    show(next);
  };
  /** 이번 듣기에서 손을 뗀다. 늦게 온 답과 사건은 이제 아무것도 바꾸지 않는다. */
  const rest = (next: DictationView) => {
    go?.undo.forEach(undo => undo());
    go = null;
    level.setValue(0);
    set(next);
  };
  const drop = (mine: Go) => void native?.cancel(mine.id).catch(() => {});

  /** 마이크가 닫혔다. 여기서부터 보내기를 막는 시간을 잰다. */
  const closed = (mine: Go, why: DictationEnd) => {
    if (mine.closedAt !== null) return;
    mine.closedAt = Date.now();
    level.setValue(0);
    set({...view, phase: 'finishing', secondsLeft: null});
    // 1초씩 센다: 앱이 잠든 동안은 흐르지 않아서, 돌아온 순간을 「오래 안 왔다」로 읽지 않는다.
    let seconds = 0;
    const giveUp = setInterval(() => {
      if (mine.settled || ++seconds < GIVE_UP_SECONDS) return;
      drop(mine);
      settle(mine, why === 'stopped' || why === 'limit' ? mine.heard : '', why);
    }, 1000);
    mine.undo.push(() => clearInterval(giveUp));
  };

  /** 확정된 글이 왔다. 듣기 한 번에 한 번만 붙인다. */
  const settle = (mine: Go, text: string, why: DictationEnd) => {
    if (mine.settled) return;
    mine.settled = true;
    closed(mine, why);
    if (text.trim() !== '') {
      const {read, write} = draft();
      write(joinSpoken(read(), text));
    }
    set({...view, heard: ''});
    const hold = setTimeout(() => rest({...REST, ended: why}), Math.max(0, HOLD_MS - (Date.now() - (mine.closedAt ?? 0))));
    mine.undo.push(() => clearTimeout(hold));
  };

  const open = async (from: MomoDictationNative, mine: Go, locale: string) => {
    const {onDevice, permission} = await from.availability(locale);
    if (go !== mine) return;
    if (!onDevice) return rest(blocked('unsupported'));
    const answer = permission === 'undetermined' ? await from.askPermission() : permission;
    if (go !== mine) return;
    if (answer !== 'granted') return rest(blocked('denied'));
    await from.start(mine.id, locale);
    // 마이크가 열리는 사이에 버렸다.
    if (go !== mine) return drop(mine);
    if (view.phase === 'asking') set({...view, phase: 'listening'});
  };

  const cancel = () => {
    // 이미 붙은 글은 버릴 수 없다.
    if (go === null || go.settled) return;
    drop(go);
    rest({...REST, ended: 'cancelled'});
  };

  return {
    /** 누르기 전에도 되는지 안다. 아무것도 묻지 않는다. */
    async look(locale: string) {
      if (native === null) return;
      const {onDevice, permission} = await native.availability(locale);
      if (view.phase !== 'idle' && view.phase !== 'unavailable') return;
      if (!onDevice) set(blocked('unsupported'));
      else if (permission === 'denied') set(blocked('denied'));
      else if (view.phase === 'unavailable') set(REST);
    },
    start(locale: string) {
      if (native === null || go !== null) return;
      const mine: Go = {id: ++lastId, heard: '', closedAt: null, settled: false, undo: []};
      const heard = [
        native.addListener('onHeard', ({id, text}) => {
          if (id !== mine.id || mine.settled) return;
          mine.heard = text;
          set({...view, heard: text});
        }),
        native.addListener('onLevel', event => {
          if (event.id !== mine.id || mine.closedAt !== null) return;
          level.setValue(event.level);
          const secondsLeft = Math.ceil(event.left);
          if (view.secondsLeft !== secondsLeft) set({...view, secondsLeft});
        }),
        native.addListener('onClosing', ({id, why}) => {
          if (id === mine.id) closed(mine, why);
        }),
        native.addListener('onEnded', ({id, text, why}) => {
          if (id === mine.id) settle(mine, text, why);
        }),
      ];
      mine.undo.push(() => heard.forEach(listener => listener.remove()));
      go = mine;
      set({...REST, phase: 'asking'});
      open(native, mine, locale).catch((error: {code?: unknown} | null) => {
        if (go !== mine) return;
        const code = error?.code;
        rest(blocked(code === 'unsupported' || code === 'denied' ? code : 'failed'));
      });
    },
    stop() {
      if (go === null || native === null) return;
      // 아직 여는 중이면 한 말이 없다.
      if (view.phase === 'asking') return cancel();
      if (view.phase !== 'listening') return;
      const {id} = go;
      closed(go, 'stopped');
      native.stop(id).catch(() => {});
    },
    cancel,
    /** 앱을 벗어났다. 듣는 중이면 네이티브가 스스로 닫고 확정된 글을 알린다. 여는 중이면 여기서 그만둔다. */
    leave() {
      if (view.phase === 'asking') cancel();
    },
  };
}

export function useDictation(draft: DictationDraft, native: MomoDictationNative | null = dictationNative): Dictation {
  const locale = useMobileLocale()?.effectiveLocale ?? 'ko-KR';
  const [view, setView] = useState<DictationView>(native === null ? blocked('unsupported') : REST);
  const level = useRef(new Animated.Value(0)).current;
  const latest = useRef(draft);
  useEffect(() => {
    latest.current = draft;
  });
  const [mine] = useState(() => dictating(native, level, () => latest.current, setView));

  useEffect(() => {
    const look = () => void mine.look(locale).catch(() => {});
    look();
    // 설정에서 권한이나 언어를 바꾸고 돌아오면 다시 본다. 권한 창이 뜨는 것은 inactive 라 여기에 걸리지 않는다.
    const app = AppState.addEventListener('change', state => {
      if (state === 'active') look();
      if (state === 'background') mine.leave();
    });
    // 화면이 사라지거나 앱의 언어가 바뀌면 거기서 끝낸다. 마이크는 바로 닫히고, 이미 한 말은 확정되는 대로 쓰던 글에 남는다(ADR-0232 D2).
    return () => {
      app.remove();
      mine.stop();
    };
  }, [mine, locale]);

  return {
    ...view,
    waiting: view.phase === 'listening' || view.phase === 'finishing',
    level,
    start: () => mine.start(locale),
    stop: mine.stop,
    cancel: mine.cancel,
  };
}
