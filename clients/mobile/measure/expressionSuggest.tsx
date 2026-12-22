import {
  FIXTURE_EXPRESSIONS,
  FIXTURE_MEMBER_ID,
  FIXTURE_WORKSPACE_ID,
} from '@momo/core/features/expressions/fixtures';
import {createExpressionFixtureServer} from '@momo/core/features/expressions/fixtureServer';
import type {Expression} from '@momo/core/features/expressions/types';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import type {Message, RosterMember} from '@momo/core/lib/api';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Settings, StyleSheet, TextInput, View, type LayoutChangeEvent} from 'react-native';

import {Screen} from '../src/design/atoms';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {Timeline} from '../src/features/conversation/Timeline';
import {PhoneExpressions} from '../src/features/expressions/ExpressionProvider';
import {createPhoneExpressionStore, type ExpressionFiles} from '../src/features/expressions/store';
import type {ExpressionTransport} from '../src/features/expressions/transport';
import {EdgeSwipeBack} from '../src/nav/EdgeSwipeBack';

// =============================================================================
// #8110 캡처 · 계측 표면 — 치는 동안 뜨는 이모티콘 줄. **배송되는 머리 · 대화 목록 · 입력창 · 추천 줄이 그대로 서고**, 서버 자리만 코어 가짜 서버(합성 그림 · 가상 이름)다.
//
//   xcrun simctl launch <udid> app.momo.ios --args -momoMeasure [LIGHT-]EXPRESSIONSUGGEST -RCT_jsLocation 127.0.0.1:<metro>
//   (선택) -momoExpressionArt 127.0.0.1:<port>   보관함과 그림을 이 주소에서 받는다(`GET /library.json` = 등록 목록, `GET /<id>/<size>` = 그림 바이트).
//          같은 주소의 `POST /probe` 로 도크 · 목록의 높이가 바뀔 때마다, 화면이 뒤로 밀려 닫힐 때, 보낼 때를 적는다: 줄이 서고 지는 동안 한 줄도 오지 않아야 한다.
// =============================================================================

const WS = FIXTURE_WORKSPACE_ID;
const SELF = FIXTURE_MEMBER_ID;
const PEER = '00000000-0000-7000-8000-0000000000e2';
const CHANNEL = '00000000-0000-7000-8000-0000000000e3';
const member = (id: string, displayName: string, handle: string): RosterMember =>
  ({
    workspaceId: WS,
    id,
    kind: 'human',
    status: 'active',
    displayName,
    handle,
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
  } as unknown as RosterMember);
const DIRECTORY = makeDirectory([member(SELF, '박서연', 'seoyeon'), member(PEER, '이도현', 'dohyun')]);
const NOW = Date.now();
const MESSAGES = [
  [PEER, '시안 올렸어요. 한번 봐 주세요'],
  [PEER, '오늘 안에 정하면 좋겠어요'],
  [SELF, '보고 있어요'],
  [PEER, '색은 두 가지로 뽑아 봤어요'],
  [SELF, '첫 번째가 더 좋아 보여요'],
  [PEER, '그럼 그걸로 갈게요'],
].map(
  ([authorMemberId, body], index) =>
    ({
      id: `00000000-0000-7000-8000-00000000f1${String(index).padStart(2, '0')}`,
      channelId: CHANNEL,
      seq: index + 1,
      hlcTs: index + 1,
      hlcCount: 0,
      authorMemberId,
      type: 'text',
      body,
      state: 'sent',
      createdAtMs: NOW - (10 - index) * 60_000,
    } as unknown as Message),
);

const artHost = (): string | null => {
  const value = Settings.get('momoExpressionArt');
  return typeof value === 'string' && value !== '' ? value : null;
};
function probe(record: Record<string, unknown>): void {
  const host = artHost();
  if (host === null) return;
  void fetch(`http://${host}/probe`, {method: 'POST', body: JSON.stringify({...record, at: Date.now()})}).catch(() => {});
}

const FILES: ExpressionFiles = {
  write: (key, bytes) => {
    let text = '';
    bytes.forEach(byte => {
      text += String.fromCharCode(byte);
    });
    return `data:${key.endsWith('.gif') ? 'image/gif' : 'image/png'};base64,${btoa(text)}`;
  },
  remove: () => {},
};
/** 그림 주소가 없을 때의 보관함: 코어의 합성 그림 다섯. */
const SYNTHETIC: Expression[] = Array.from({length: 5}, (_, index) => ({
  ...FIXTURE_EXPRESSIONS[1],
  id: `00000000-0000-4000-8000-0000000008${String(index).padStart(2, '0')}`,
  name: `laugh_${index}`,
  displayName: `웃음 ${index + 1}`,
  tags: ['ㅋㅋ'],
  kind: 'sticker',
}));

function transport(): ExpressionTransport {
  const server = createExpressionFixtureServer();
  const host = artHost();
  return {
    async request(request) {
      const [path, query = ''] = request.path.split('?');
      if (request.method === 'GET' && path.endsWith('/expressions')) {
        const items = host === null ? SYNTHETIC : ((await (await fetch(`http://${host}/library.json`)).json()) as Expression[]);
        const response = server.request(request);
        return {...response, json: {...(response.json as object), version: '60', items}};
      }
      const image = /\/expressions\/([^/]+)\/image$/.exec(path);
      if (image === null) return server.request(request);
      const size = /(?:^|&)size=(\w+)/.exec(query)?.[1] ?? 'thumb';
      if (host === null) {
        return server.request({...request, path: request.path.replace(image[1], FIXTURE_EXPRESSIONS[1].id)});
      }
      const body = await (await fetch(`http://${host}/${image[1]}/${size}`)).arrayBuffer();
      return {status: 200, bytes: new Uint8Array(body)};
    },
  };
}

const styles = StyleSheet.create({fill: {flex: 1}, page: {paddingTop: 0}});

export function ExpressionSuggestSurface(): React.JSX.Element {
  const store = useMemo(() => createPhoneExpressionStore(WS, SELF, transport(), FILES), []);
  const [messages, setMessages] = useState(MESSAGES);
  const input = useRef<TextInput | null>(null);
  useEffect(() => {
    store.start();
    void store.refresh(true).then(() => probe({part: 'library', state: store.snapshot().state, count: store.snapshot().items.length}));
    return () => store.dispose();
  }, [store]);
  const layout = (part: string) => (event: LayoutChangeEvent) => probe({part, height: event.nativeEvent.layout.height, y: event.nativeEvent.layout.y});
  return (
    <PhoneExpressions.Provider value={store}>
      <EdgeSwipeBack onBack={() => probe({part: 'back'})} style={styles.fill}>
        <Screen style={styles.page}>
          <ConversationHeader
            title="이도현"
            kind="dm"
            peerId={PEER}
            peerStatusTone="ok"
            directory={DIRECTORY}
            onBack={() => {}}
            onOpenMenu={() => {}}
            onOpenInfo={() => {}}
            railStatus="connected"
          />
          <ConversationLayout
            list={
              <View style={styles.fill} onLayout={layout('list')}>
                <Timeline messages={messages} directory={DIRECTORY} status="ready" channelKind="dm" myMemberId={SELF} nowMs={NOW} />
              </View>
            }
            composer={
              <View onLayout={layout('dock')}>
                <Composer
                  recipient="person"
                  channelLabel="이도현"
                  directory={DIRECTORY}
                  attachmentTarget={{workspaceId: WS, channelId: CHANNEL}}
                  inputRef={input}
                  expressionBundle
                  onSend={(body, options) => {
                    probe({part: 'send', body, expression: options?.expression?.name ?? null});
                    if (body === '') return;
                    setMessages(current => [
                      ...current,
                      {...current[0], id: `00000000-0000-7000-8000-00000000f2${String(current.length).padStart(2, '0')}`, seq: current.length + 1, hlcTs: current.length + 1, authorMemberId: SELF, body, createdAtMs: Date.now()},
                    ]);
                  }}
                />
              </View>
            }
          />
        </Screen>
      </EdgeSwipeBack>
    </PhoneExpressions.Provider>
  );
}
