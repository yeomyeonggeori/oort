import {act, fireEvent, render, renderHook, screen} from '@testing-library/react-native';
import {readFileSync} from 'fs';
import {join} from 'path';
import React, {useRef, useState} from 'react';
import {AppState} from 'react-native';
import * as ts from 'typescript';

import {SendBar} from '../src/design/SendBar';
import {
  joinSpoken,
  type DictationEnd,
  type DictationEvents,
  type DictationPermission,
  type MomoDictationNative,
} from '../src/lib/dictation';
import {useDictation, type Dictation} from '../src/lib/useDictation';

// =============================================================================
// 받아쓰기의 상태 (#8098, ADR-0232 증보 1). 네이티브는 가짜다: 마이크와 인식기의 규칙은 `modules/momo-dictation-native/sim-check` 가
// 재고, 여기서는 사건이 왔을 때 쓰던 글과 보내기에 무슨 일이 생기는지를 잰다.
// =============================================================================

let mockLocale: string | null = null;
jest.mock('../src/i18n/LocaleProvider', () => ({
  useMobileLocale: () => (mockLocale === null ? null : {effectiveLocale: mockLocale}),
}));

class FakeNative implements MomoDictationNative {
  onDevice = true;
  permission: DictationPermission = 'granted';
  readonly calls: string[] = [];
  answerPermission: (answer: DictationPermission) => void = () => {};
  refuse: unknown = null;
  private readonly listeners = new Set<{event: string; run: (event: never) => void}>();

  availability = async (locale: string) => {
    this.calls.push(`availability ${locale}`);
    return {onDevice: this.onDevice, permission: this.permission};
  };
  askPermission = () => {
    this.calls.push('ask');
    return new Promise<DictationPermission>(resolve => {
      this.answerPermission = resolve;
    });
  };
  start = async (id: number, locale: string) => {
    if (this.refuse !== null) throw this.refuse;
    this.calls.push(`start ${locale}`);
    this.id = id;
  };
  stop = async (id: number) => void this.calls.push(`stop ${id - this.id}`);
  cancel = async (id: number) => void this.calls.push(`cancel ${id - this.id}`);
  /** 마지막으로 시작한 듣기의 번호. */
  id = 0;

  addListener<K extends keyof DictationEvents>(event: K, run: (event: DictationEvents[K]) => void) {
    const listener = {event, run: run as (event: never) => void};
    this.listeners.add(listener);
    return {remove: () => void this.listeners.delete(listener)};
  }
  get listening() {
    return this.listeners.size;
  }
  private emit<K extends keyof DictationEvents>(event: K, body: DictationEvents[K]) {
    act(() => [...this.listeners].filter(one => one.event === event).forEach(one => one.run(body as never)));
  }
  hears = (text: string, id = this.id) => this.emit('onHeard', {id, text});
  ticks = (left: number, level = 0.5, id = this.id) => this.emit('onLevel', {id, level, left});
  closes = (why: DictationEnd, id = this.id) => this.emit('onClosing', {id, why});
  ends = (text: string, why: DictationEnd = 'stopped', id = this.id) => this.emit('onEnded', {id, text, why});
}

const settle = () => act(async () => {});
const pass = (ms: number) => act(() => void jest.advanceTimersByTime(ms));
let appState: (state: string) => void = () => {};

beforeEach(() => {
  jest.useFakeTimers();
  mockLocale = null;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    appState = state => act(() => (listener as (state: string) => void)(state));
    return {remove: () => {}} as ReturnType<typeof AppState.addEventListener>;
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function mount(native: FakeNative, text = '') {
  const draft = {text, writes: 0};
  const hook = renderHook(() =>
    useDictation({
      read: () => draft.text,
      write: next => {
        draft.text = next;
        draft.writes += 1;
      },
    }, native),
  );
  await settle();
  const now = (): Dictation => hook.result.current;
  const press = async (what: 'start' | 'stop' | 'cancel') => {
    act(() => now()[what]());
    await settle();
  };
  return {draft, now, press, unmount: hook.unmount, rerender: hook.rerender};
}

describe('받아쓰기 상태', () => {
  it('듣고, 끝맺고, 쓰던 글 뒤에 한 번 붙인 뒤 쉰다', async () => {
    const native = new FakeNative();
    const {draft, now, press} = await mount(native, '지수야');
    expect(now()).toMatchObject({phase: 'idle', waiting: false, secondsLeft: null});
    expect(native.calls).toEqual(['availability ko-KR']);

    await press('start');
    expect(now()).toMatchObject({phase: 'listening', waiting: true, heard: ''});
    native.ticks(59.4);
    native.hears('내일 회의');
    expect(now()).toMatchObject({secondsLeft: 60, heard: '내일 회의'});
    // 확정 전의 글은 쓰던 글에 들어가지 않는다. 듣는 동안 자판으로 고친 것은 남는다.
    expect(draft.text).toBe('지수야');
    draft.text = '지수야, 안녕.';

    await press('stop');
    expect(native.calls.at(-1)).toBe('stop 0');
    expect(now()).toMatchObject({phase: 'finishing', waiting: true, secondsLeft: null});
    native.ends('내일 회의를 세 시로 옮겨 줘.');
    native.ends('내일 회의를 세 시로 옮겨 줘.');
    expect(draft).toEqual({text: '지수야, 안녕. 내일 회의를 세 시로 옮겨 줘.', writes: 1});
    pass(400);
    expect(now()).toMatchObject({phase: 'idle', waiting: false, heard: '', ended: 'stopped'});
    expect(native.listening).toBe(0);
  });

  it('아무 말도 없었으면 쓰던 글을 건드리지 않는다', async () => {
    const native = new FakeNative();
    const {draft, now, press} = await mount(native, '그대로');
    await press('start');
    await press('stop');
    native.ends('  ');
    pass(400);
    expect(draft).toEqual({text: '그대로', writes: 0});
    expect(now().phase).toBe('idle');
  });

  it('취소는 이번 말만 버리고, 늦게 온 글은 아무 데도 들어가지 않는다', async () => {
    const native = new FakeNative();
    const {draft, now, press} = await mount(native, '쓰던 글');
    await press('start');
    const old = native.id;
    native.hears('버릴 말');
    await press('cancel');
    expect(native.calls.at(-1)).toBe('cancel 0');
    expect(now()).toMatchObject({phase: 'idle', heard: '', ended: 'cancelled'});
    await press('start');
    native.hears('버릴 말', old);
    native.ends('버릴 말.', 'stopped', old);
    expect(now()).toMatchObject({phase: 'listening', heard: ''});
    native.ends('새 말.');
    expect(draft.text).toBe('쓰던 글 새 말.');
  });

  it('두 번 눌러도 듣기는 하나다', async () => {
    const native = new FakeNative();
    const {now, press} = await mount(native);
    act(() => {
      now().start();
      now().start();
    });
    await settle();
    await press('start');
    expect(native.calls.filter(call => call.startsWith('start'))).toHaveLength(1);
  });

  it('화면이 사라지면 마이크를 닫고, 이미 한 말은 확정되는 대로 쓰던 글에 남는다', async () => {
    const native = new FakeNative();
    const {draft, press, unmount} = await mount(native, '쓰던 글');
    await press('start');
    native.hears('한 말');
    unmount();
    expect(native.calls.at(-1)).toBe('stop 0');
    native.ends('한 말.');
    native.ends('한 말.');
    expect(draft).toEqual({text: '쓰던 글 한 말.', writes: 1});
    pass(400);
    expect(native.listening).toBe(0);
  });

  it('권한을 묻는 사이 화면이 사라지면, 허용해도 마이크는 열리지 않는다', async () => {
    const native = new FakeNative();
    native.permission = 'undetermined';
    const {press, unmount} = await mount(native);
    await press('start');
    unmount();
    native.answerPermission('granted');
    await settle();
    expect(native.calls.some(call => call.startsWith('start'))).toBe(false);
    expect(native.listening).toBe(0);
  });
});

describe('보내기를 막는 시간', () => {
  it('확정이 바로 와도 400ms 는 막는다', async () => {
    const native = new FakeNative();
    const {now, press} = await mount(native);
    await press('start');
    await press('stop');
    native.ends('네.');
    pass(399);
    expect(now().waiting).toBe(true);
    pass(1);
    expect(now().waiting).toBe(false);
  });

  it('확정이 늦으면 그때까지 막고, 네이티브가 스스로 끝낼 때도 같다', async () => {
    const native = new FakeNative();
    const {now, press} = await mount(native);
    await press('start');
    native.closes('limit');
    pass(2500);
    expect(now()).toMatchObject({phase: 'finishing', waiting: true});
    native.ends('길게 한 말.', 'limit');
    pass(0);
    expect(now()).toMatchObject({phase: 'idle', waiting: false, ended: 'limit'});
  });

  it('끝이 영영 오지 않으면 5초 뒤 들은 데까지 두고 놓는다', async () => {
    const native = new FakeNative();
    const {draft, now, press} = await mount(native);
    await press('start');
    native.hears('들은 데까지');
    await press('stop');
    pass(4999);
    expect(now().waiting).toBe(true);
    // 다섯째 초에 놓고, 그 뒤 곧 쉰다.
    pass(2);
    expect(now()).toMatchObject({phase: 'idle', waiting: false});
    expect(draft.text).toBe('들은 데까지');
    expect(native.calls.at(-1)).toBe('cancel 0');
  });
});

describe('저절로 보내지 않는다 (ADR-0232 D6)', () => {
  it('듣기부터 쉼까지 보내기는 0번이고, 끝맺는 동안에는 눌러도 나가지 않는다', async () => {
    const native = new FakeNative();
    const onSubmit = jest.fn();
    function Box() {
      const [text, setText] = useState('쓰던 글');
      const latest = useRef(text);
      latest.current = text;
      const dictation = useDictation({read: () => latest.current, write: setText}, native);
      return (
        <>
          <SendBar
            value={text}
            onChangeText={setText}
            onSubmit={onSubmit}
            waiting={dictation.waiting}
            placeholder=""
            accessibilityLabel=""
            sendLabel=""
            testID="box"
          />
          <SendBar value="마이크" onChangeText={dictation.start} onSubmit={dictation.stop} placeholder="" accessibilityLabel="" sendLabel="" testID="mic" />
        </>
      );
    }
    render(<Box />);
    await settle();
    fireEvent.changeText(screen.getByTestId('mic-input'), '');
    await settle();
    native.hears('보내 줘');
    fireEvent.press(screen.getByTestId('box-send'));
    fireEvent.press(screen.getByTestId('mic-send'));
    fireEvent.press(screen.getByTestId('box-send'));
    native.ends('지수한테 보내 줘.');
    fireEvent.press(screen.getByTestId('box-send'));
    pass(60_000);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('box-input').props.value).toBe('쓰던 글 지수한테 보내 줘.');
    // 막던 것이 풀리면 사람이 누른 한 번만 나간다.
    fireEvent.press(screen.getByTestId('box-send'));
    expect(onSubmit.mock.calls).toEqual([['쓰던 글 지수한테 보내 줘.']]);
  });

  it('받아쓰기 코드에는 보내는 길이 없다: 가져오는 것이 이 다섯뿐이고 보내기 · 서버의 이름이 없다', () => {
    const files = ['dictation.ts', 'useDictation.ts'].map(name => {
      const source = readFileSync(join(__dirname, '../src/lib', name), 'utf8');
      const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
      return ts.createPrinter({removeComments: true}).printFile(file);
    });
    const imports = files.flatMap(code => [...code.matchAll(/from ['"]([^'"]+)['"]/g)].map(match => match[1]));
    expect([...new Set(imports)].sort()).toEqual(['../i18n/LocaleProvider', './dictation', 'expo-modules-core', 'react', 'react-native']);
    expect(files.join('\n').match(/\b(?:send|submit|post|publish|fetch|require|import\()\w*|\bon(?:Send|Submit)\w*/gi)).toEqual(
      // `requireOptionalNativeModule`: 들여오기 한 번, 부르기 한 번.
      ['requireOptionalNativeModule', 'requireOptionalNativeModule'],
    );
  });
});

describe('권한과 되는 기기', () => {
  it('이 기기가 그 언어를 스스로 못 알아들으면 권한도 묻지 않고 듣지도 않는다', async () => {
    const native = new FakeNative();
    native.onDevice = false;
    native.permission = 'undetermined';
    const {now, press} = await mount(native);
    expect(now()).toMatchObject({phase: 'unavailable', block: 'unsupported', waiting: false});
    await press('start');
    expect(now()).toMatchObject({phase: 'unavailable', block: 'unsupported'});
    expect(native.calls).toEqual(['availability ko-KR', 'availability ko-KR']);
    // 「안 됨」을 외워 두지 않는다: 언어를 내려받은 뒤에는 다시 눌러 쓸 수 있다.
    native.onDevice = true;
    native.permission = 'granted';
    await press('start');
    expect(now().phase).toBe('listening');
  });

  it('부품이 없는 앱에서는 안 됨이고, 눌러도 아무 일이 없다', () => {
    const hook = renderHook(() => useDictation({read: () => '', write: () => {}}));
    expect(hook.result.current).toMatchObject({phase: 'unavailable', block: 'unsupported'});
    act(() => hook.result.current.start());
    expect(hook.result.current.phase).toBe('unavailable');
  });

  it('권한은 처음 누를 때만 묻고, 허용해야 듣는다', async () => {
    const native = new FakeNative();
    native.permission = 'undetermined';
    const {now, press} = await mount(native);
    expect(native.calls).not.toContain('ask');
    await press('start');
    expect(now()).toMatchObject({phase: 'asking', waiting: false});
    expect(native.calls.at(-1)).toBe('ask');
    native.answerPermission('granted');
    await settle();
    expect(now().phase).toBe('listening');
  });

  it('거절하면 안 됨이고, 설정에서 켜고 돌아오면 다시 쉼이다', async () => {
    const native = new FakeNative();
    native.permission = 'undetermined';
    const {now, press} = await mount(native);
    await press('start');
    native.permission = 'denied';
    native.answerPermission('denied');
    await settle();
    expect(now()).toMatchObject({phase: 'unavailable', block: 'denied'});
    expect(native.calls.some(call => call.startsWith('start'))).toBe(false);
    native.permission = 'granted';
    appState('active');
    await settle();
    expect(now()).toMatchObject({phase: 'idle', block: null});
  });

  it('마이크를 못 열면 이번에는 안 됨이고, 다시 누를 수 있다', async () => {
    const native = new FakeNative();
    native.refuse = Object.assign(new Error('no'), {code: 'microphone'});
    const {now, press} = await mount(native);
    await press('start');
    expect(now()).toMatchObject({phase: 'unavailable', block: 'failed'});
    native.refuse = null;
    await press('start');
    expect(now()).toMatchObject({phase: 'listening', block: null});
  });

  it('앱의 언어로 듣는다', async () => {
    mockLocale = 'en-US';
    const native = new FakeNative();
    const {press} = await mount(native);
    await press('start');
    expect(native.calls).toEqual(['availability en-US', 'availability en-US', 'start en-US']);
  });

  it('듣는 중에 앱의 언어가 바뀌면 거기서 끝낸다', async () => {
    mockLocale = 'ko-KR';
    const native = new FakeNative();
    const {now, press, rerender} = await mount(native);
    await press('start');
    mockLocale = 'en-US';
    rerender({});
    await settle();
    expect(native.calls).toContain('stop 0');
    expect(now().phase).toBe('finishing');
  });
});

describe('앱을 벗어남', () => {
  it('듣는 중이면 확정된 글만 남고, 돌아와도 스스로 다시 듣지 않는다', async () => {
    const native = new FakeNative();
    const {draft, now, press} = await mount(native, '쓰던 글');
    await press('start');
    native.hears('하나. 둘');
    native.closes('left');
    appState('background');
    expect(now()).toMatchObject({phase: 'finishing', waiting: true});
    native.ends('하나.', 'left');
    pass(400);
    appState('active');
    await settle();
    expect(draft.text).toBe('쓰던 글 하나.');
    expect(now()).toMatchObject({phase: 'idle', ended: 'left'});
    expect(native.calls.filter(call => call.startsWith('start'))).toHaveLength(1);
  });

  it('권한을 묻는 사이 벗어났으면, 허용해도 마이크는 열리지 않는다', async () => {
    const native = new FakeNative();
    native.permission = 'undetermined';
    const {now, press} = await mount(native);
    await press('start');
    // 권한 창이 뜨는 것만으로는 그만두지 않는다.
    appState('inactive');
    expect(now().phase).toBe('asking');
    appState('background');
    expect(now().phase).toBe('idle');
    native.answerPermission('granted');
    await settle();
    expect(native.calls.some(call => call.startsWith('start'))).toBe(false);
  });

  it('마이크가 열리는 사이에 버렸으면 열리자마자 닫는다', async () => {
    const native = new FakeNative();
    let opened: () => void = () => {};
    native.start = id =>
      new Promise<void>(resolve => {
        native.id = id;
        opened = resolve;
      });
    const {now, press} = await mount(native);
    await press('start');
    await press('stop');
    expect(now().phase).toBe('idle');
    native.calls.length = 0;
    opened();
    await settle();
    expect(native.calls).toEqual(['cancel 0']);
    expect(now().phase).toBe('idle');
  });
});

describe('말을 붙이는 법', () => {
  it.each([
    ['', ' 안녕 ', '안녕'],
    ['쓰던 글', '안녕', '쓰던 글 안녕'],
    ['쓰던 글 ', '안녕', '쓰던 글 안녕'],
    ['첫 줄\n', '안녕', '첫 줄\n안녕'],
    ['  쓰던 글', '', '  쓰던 글'],
  ])('%j 뒤에 %j → %j', (draft, spoken, joined) => {
    expect(joinSpoken(draft, spoken)).toBe(joined);
  });
});
