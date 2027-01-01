// =============================================================================
// 메신저 지도의 「도움말」 갈래 (ADR-0230 증보 2026-12-30, #8097).
//
// 명령과 설정의 장부에는 대화의 기본(답글 · 태그 · 고정 · 예약 · 이모티콘 · 에이전트 부르기)이 없다. 사람이 쓰는 말로 그것을
// 찾게 하는 짧은 묶음이고, 지도 생성기만 읽는다(화면에 그리지 않는다).
//
// 옮겨 적은 설명서가 되지 않게 하는 것:
//   · 단추와 화면의 이름은 `{{사전 키}}`로만 적는다. 생성할 때 그 언어의 사전에서 읽어 넣으므로, 키가 없어지면 생성이
//     멈추고 이름이 바뀌면 지도도 바뀐다(`gate:messenger-map`).
//   · `evidence`: 그 기능이 사는 코드. 파일이 없어지면 생성이 멈춘다. **근거를 댈 수 없는 기능은 적지 않는다.**
//   · `related`: 이어진 지도 경로. 지도에 없는 경로면 생성이 멈춘다.
//   · `requires`: 서버의 스위치. 하나라도 꺼진 서버의 지도에는 그 항목이 없다(`switches.ts`).
//
// `aliases`는 사람이 실제로 쓰는 말이다. 띄어 쓴 낱말이 모두 물음에 들어 있으면 맞는다(차례와 사이에 낀 말은 보지 않는다:
// 「팀원 초대」는 「팀원을 새로 초대하려면」에도 맞는다). 「화면」 「설정」 「예약」처럼 다른 일에도 쓰는 말은 홀로 적지 않는다:
// 없는 기능(회의실 예약)을 물었을 때 엉뚱한 답이 나온다.
// =============================================================================

import type { MessengerMapSwitch } from "../switches";

export interface HelpText {
  readonly ko: string;
  readonly en: string;
}

export interface HelpTopic {
  /** 지도 경로의 마지막 토막(`help/<id>`). */
  readonly id: string;
  readonly title: HelpText;
  readonly aliases: { readonly ko: readonly string[]; readonly en: readonly string[] };
  readonly what: HelpText;
  /** 웹과 맥 앱에서 하는 곳. `null`: 거기서는 할 수 없다. */
  readonly desktop: HelpText | null;
  readonly phone: HelpText | null;
  readonly evidence: readonly string[];
  readonly related: readonly string[];
  readonly requires: readonly MessengerMapSwitch[];
}

export const HELP_TOPICS: readonly HelpTopic[] = [
  {
    id: "reply",
    title: { ko: "답글과 스레드", en: "Replies and threads" },
    aliases: {
      ko: ["답글", "답장 달", "답장하는", "스레드", "댓글", "메시지에만 답", "글에만 답"],
      en: ["reply", "replies", "thread"],
    },
    what: {
      ko: "글 하나에 이어서 답하는 자리예요. 답글은 그 글의 스레드에 모여요. DM에서 코메토에게 “답글로 달아 줘”라고 하면 이번 답만 스레드에 달아요.",
      en: "Answer one message. Replies gather in that message's thread. In a DM, ask Cometto to “reply in the thread” for just this answer.",
    },
    desktop: {
      ko: "글 위에 마우스를 올리고 「{{timeline.actions.reply}}」를 눌러요.",
      en: "Hover over the message and choose “{{timeline.actions.reply}}”.",
    },
    phone: {
      ko: "글을 꾹 누르고 「{{chat.pressMenu.reply}}」이나 「{{chat.pressMenu.thread}}」를 골라요.",
      en: "Press and hold the message, then choose “{{chat.pressMenu.reply}}” or “{{chat.pressMenu.thread}}”.",
    },
    evidence: [
      "clients/web/src/features/timeline/messageActionModel.ts",
      "clients/mobile/src/features/conversation/MessageActionSheet.tsx",
    ],
    related: ["settings/customize/threadLayout"],
    requires: [],
  },
  {
    id: "mention",
    title: { ko: "사람 태그하기", en: "Mention someone" },
    aliases: {
      ko: ["태그하", "@ 태그", "태그 알림", "멘션", "사람 부르", "사람 태그", "@ 이름 알림", "@ 붙이", "골뱅이"],
      en: ["mention", "tag someone", "tag a person"],
    },
    what: {
      ko: "@와 이름을 쓰면 그 사람에게 알림이 가고 인박스에 모여요.",
      en: "Type @ and a name to notify that person. It also lands in their inbox.",
    },
    desktop: {
      ko: "입력칸에 @를 치고 목록에서 이름을 골라요.",
      en: "Type @ in the message box and pick a name.",
    },
    phone: {
      ko: "입력칸에 @를 치고 목록에서 이름을 골라요.",
      en: "Type @ in the message box and pick a name.",
    },
    evidence: [
      "clients/web/src/features/chat/ComposerAutocompleteList.tsx",
      "clients/mobile/src/features/conversation/Composer.tsx",
    ],
    related: ["screens/app/inbox"],
    requires: [],
  },
  {
    id: "pin",
    title: { ko: "글과 대화 고정하기", en: "Pin a message or a conversation" },
    aliases: {
      ko: ["고정", "맨 위에 붙", "위에 붙여", "공지로", "공지처럼", "공지 등록", "즐겨찾기"],
      en: ["pin", "pinned", "favorite"],
    },
    what: {
      ko: "글을 고정하면 그 대화의 고정 목록에 모여 모두가 봐요. 폰 홈에서는 대화도 목록 위쪽에 고정할 수 있어요.",
      en: "A pinned message joins that conversation's pinned list for everyone. On the phone home you can also pin a conversation to the top.",
    },
    desktop: {
      ko: "글의 메뉴에서 「{{timeline.pins.actionPin}}」를 눌러요.",
      en: "Open the message menu and choose “{{timeline.pins.actionPin}}”.",
    },
    phone: {
      ko: "글은 꾹 누르고 「{{chat.pressMenu.more}}」의 「{{timeline.pins.actionPin}}」, 대화는 홈에서 꾹 누르고 「{{mobile.home.pin}}」이에요.",
      en: "For a message: press and hold, “{{chat.pressMenu.more}}”, then “{{timeline.pins.actionPin}}”. For a conversation: press and hold it on Home, then “{{mobile.home.pin}}”.",
    },
    evidence: [
      "packages/momo-core/src/features/timeline/pins.ts",
      "clients/mobile/src/features/conversation/MessageActionSheet.tsx",
      "clients/mobile/src/features/home/latest/homeParts.tsx",
    ],
    related: ["commands/action/message.pin", "commands/action/message.unpin"],
    requires: [],
  },
  {
    id: "schedule",
    title: { ko: "예약해서 보내기", en: "Send later" },
    aliases: {
      ko: ["예약 메시지", "예약 글", "예약 보내", "예약 걸", "예약 취소", "예약해서", "나중에 보내", "시간 맞춰 보내", "시각 보내", "자동으로 보내", "자동으로 나가", "보내지게"],
      en: ["schedule a message", "schedule message", "scheduled message", "send later"],
    },
    what: {
      ko: "정한 시각에 글이 저절로 나가요. 50개까지 걸 수 있고, 나가기 전에는 고치거나 지울 수 있어요.",
      en: "The message goes out at the time you pick. Up to 50 can wait, and you can edit or delete one before it goes.",
    },
    desktop: {
      ko: "글을 쓰고 보내기 옆 「{{scheduled.trigger.label}}」 시계 단추를 눌러요. 걸어 둔 것은 「{{scheduled.nav.label}}」에 모여요.",
      en: "Write the message, then press the “{{scheduled.trigger.label}}” clock next to Send. Waiting ones are under “{{scheduled.nav.label}}”.",
    },
    phone: null,
    evidence: [
      "packages/momo-core/src/features/scheduled/copy.ts",
      "clients/web/src/features/scheduled/ScheduledRoute.tsx",
    ],
    related: [],
    requires: ["scheduler"],
  },
  {
    id: "emoticon",
    title: { ko: "이모티콘 쓰고 만들기", en: "Use and make emoticons" },
    aliases: {
      ko: ["이모티콘", "이모지 넣", "이모지 만들", "이모지 등록", "스티커", "짤", "움짤"],
      en: ["emoji", "emoticon", "sticker", "gif"],
    },
    what: {
      ko: "글에 이모티콘을 넣거나 팀만의 그림을 등록해 써요. 에이전트에게 만들어 달라고 부탁하면 결과가 승인 카드로 와요.",
      en: "Put emoticons in messages or add your team's own. Ask an agent to make one and the result comes back as an approval card.",
    },
    desktop: {
      ko: "입력칸의 「{{chat.composer.insertEmoticon}}」를 눌러 고르고, 새 그림은 그 창의 「{{expressions.add.trigger}}」로 더해요.",
      en: "Press “{{chat.composer.insertEmoticon}}” by the message box. Add new ones there with “{{expressions.add.trigger}}”.",
    },
    phone: {
      ko: "입력칸의 웃는 얼굴을 눌러 고르고, 새 그림은 그 창의 ＋로 더해요.",
      en: "Tap the smiley by the message box to pick one. Add new ones with ＋ in that panel.",
    },
    evidence: [
      "clients/web/src/features/chat/ComposerCard.tsx",
      "clients/web/src/features/expressions/TeamExpressionsPanel.tsx",
      "clients/mobile/src/features/expressions/ExpressionKeyboardPanel.tsx",
    ],
    related: ["commands/action/expression.create", "settings/customize/expressionSuggest"],
    requires: [],
  },
  {
    id: "reaction",
    title: { ko: "반응 남기기", en: "React to a message" },
    aliases: {
      ko: ["반응", "좋아요", "하트", "공감", "확인 표시"],
      en: ["reaction", "react", "like a message", "thumbs up"],
    },
    what: {
      ko: "글에 작은 그림 하나로 답해요. 다시 누르면 취소돼요.",
      en: "Answer a message with one small picture. Press it again to take it back.",
    },
    desktop: {
      ko: "글 위에 마우스를 올리고 그림을 누르거나 「{{timeline.actions.moreReactions}}」를 눌러요.",
      en: "Hover over the message and press a picture, or “{{timeline.actions.moreReactions}}”.",
    },
    phone: { ko: "글을 꾹 누르고 위에 뜨는 그림을 눌러요.", en: "Press and hold the message, then tap a picture above it." },
    evidence: [
      "clients/web/src/features/timeline/messageActionModel.ts",
      "clients/mobile/src/features/expressions/ReactionPicker.tsx",
    ],
    related: [],
    requires: [],
  },
  {
    id: "remind",
    title: { ko: "글을 나중에 다시 알림", en: "Remind me about a message" },
    aliases: {
      ko: ["나중에 알림", "나중에 다시", "다시 알려", "리마인", "나중에 볼", "나중에 읽"],
      en: ["remind", "reminder", "save for later"],
    },
    what: {
      ko: "글 하나를 잡아 두면 정한 때에 다시 알려 줘요. 나만 봐요.",
      en: "Keep one message and be reminded at the time you pick. Only you see it.",
    },
    desktop: {
      ko: "글의 메뉴에서 「{{reminders.menu.remind}}」을 눌러요. 인박스의 「{{reminders.tab.later}}」에 모여요.",
      en: "Open the message menu and choose “{{reminders.menu.remind}}”. They gather under “{{reminders.tab.later}}” in the inbox.",
    },
    phone: null,
    evidence: [
      "packages/momo-core/src/features/reminders/model.ts",
      "clients/web/src/features/reminders/RemindDialog.tsx",
    ],
    related: ["screens/app/inbox"],
    requires: [],
  },
  {
    id: "edit",
    title: { ko: "보낸 글 고치고 지우기", en: "Edit or delete a message" },
    aliases: {
      ko: ["글 고치", "글 수정", "메시지 수정", "메시지 고치", "글 지우", "글 지웠", "글 삭제", "메시지 삭제", "메시지 지우", "잘못 보낸", "잘못 썼", "오타"],
      en: ["edit message", "delete message", "unsend", "typo"],
    },
    what: {
      ko: "내가 쓴 글만 고치고 지울 수 있어요. 에이전트를 부른 글을 지우면 그 일도 멈춰요.",
      en: "You can edit and delete your own messages. Deleting the message that called an agent also stops that work.",
    },
    desktop: {
      ko: "글의 메뉴에서 「{{timeline.actions.edit}}」나 「{{timeline.actions.delete}}」를 눌러요.",
      en: "Open the message menu and choose “{{timeline.actions.edit}}” or “{{timeline.actions.delete}}”.",
    },
    phone: {
      ko: "글을 꾹 누르고 「{{chat.actionSheet.edit}}」를 눌러요. 지우기는 「{{chat.pressMenu.more}}」 안에 있어요.",
      en: "Press and hold the message and choose “{{chat.actionSheet.edit}}”. Delete is under “{{chat.pressMenu.more}}”.",
    },
    evidence: [
      "clients/web/src/features/timeline/messageActionModel.ts",
      "clients/mobile/src/features/conversation/MessageActionSheet.tsx",
    ],
    related: [],
    requires: [],
  },
  {
    id: "search",
    title: { ko: "사람 · 채널 · 지난 글 찾기", en: "Find people, channels and past messages" },
    aliases: {
      ko: ["얘기 찾", "글 찾", "메시지 찾", "대화 찾", "사람 찾", "이름 검색", "대화 검색", "메시지 검색", "글 검색", "검색하", "검색 기능", "예전에", "지난 글", "지난 대화"],
      en: ["search message", "find message", "old message", "search for", "how to search"],
    },
    what: {
      ko: "이름과 글 속 낱말로 찾아요. 내가 들어가 있는 대화의 글만 나와요.",
      en: "Search by name or by words in messages. Only conversations you belong to are searched.",
    },
    desktop: {
      ko: "왼쪽 위의 「{{search.input.placeholder}}」를 누르거나 ⌘K를 눌러요.",
      en: "Press “{{search.input.placeholder}}” at the top left, or ⌘K.",
    },
    phone: {
      ko: "검색 화면에서 찾고, 대화 하나 안에서는 대화 위쪽의 돋보기를 눌러요.",
      en: "Use the search screen. Inside one conversation, tap the magnifier at the top.",
    },
    evidence: [
      "packages/momo-core/src/features/search/searchModel.ts",
      "clients/web/src/app/QuickSwitcher.tsx",
      "clients/mobile/src/screens/SearchScreen.tsx",
    ],
    related: [],
    requires: [],
  },
  {
    id: "call-agent",
    title: { ko: "코메토나 에이전트 부르기", en: "Call Cometto or another agent" },
    aliases: {
      ko: ["코메토 부르", "코메토 불러", "코메토 어떻게", "코메토 뭐", "코메토한테", "코메토에게", "@ 코메토", "에이전트 부르", "에이전트 불러", "에이전트한테", "에이전트에게", "에이전트 쓰는", "에이전트 뭐", "에이전트 이름", "일 시키", "일 시켜", "AI한테", "AI에게", "골뱅이 없이"],
      en: ["cometto", "call agent", "ask agent", "use agent", "ask ai"],
    },
    what: {
      ko: "에이전트는 멤버처럼 부르는 AI예요. @이름과 할 일을 쓰면 그 자리에서 답해요. 1:1에서는 태그 없이 써도 답해요.",
      en: "Agents are AI members. Write @name and what you need, and it answers right there. In a one-to-one chat no tag is needed.",
    },
    desktop: {
      ko: "채널이나 DM의 입력칸에 @를 치고 에이전트를 골라요.",
      en: "Type @ in a channel or DM and pick the agent.",
    },
    phone: {
      ko: "대화에서 @로 부르거나, 아래쪽 가운데 코메토를 눌러 바로 시켜요.",
      en: "Call it with @ in a conversation, or tap Cometto at the bottom center to ask right away.",
    },
    evidence: [
      "clients/web/src/features/chat/ComposerAutocompleteList.tsx",
      "clients/mobile/src/features/quickAsk/QuickAskLayer.tsx",
      "server-rust/bins/momo-server/src/routes/agent_mentions.rs",
    ],
    related: ["screens/ai/agents"],
    requires: [],
  },
  {
    id: "seat-agent",
    title: { ko: "대화에 에이전트 앉히기", en: "Add an agent to a conversation" },
    aliases: {
      ko: ["에이전트 추가", "에이전트 앉", "에이전트 넣", "에이전트 데려", "에이전트 들이", "에이전트 내보내", "에이전트 빼", "에이전트 초대", "코메토 추가", "코메토 앉", "코메토 넣", "코메토 초대", "코메토 데려", "코메토 내보내", "코메토 빼"],
      en: ["add agent", "add cometto", "seat agent", "invite agent", "remove agent"],
    },
    what: {
      ko: "사람과의 DM에도 에이전트가 함께 앉아요. 상대가 허락하면 들어오고, 그 뒤의 글만 봐요. 누구든 다시 내보낼 수 있어요.",
      en: "An agent can sit in a DM between people. It joins once the other person agrees and only sees what is written after that. Anyone there can remove it.",
    },
    desktop: {
      ko: "대화 오른쪽 위 ⋮에서 「{{hostedAgents.quickAdd.mentionAddRow}}」를 누르거나, 대화에서 @이름으로 불러요.",
      en: "Open ⋮ at the top right and choose “{{hostedAgents.quickAdd.mentionAddRow}}”, or call it with @name in the conversation.",
    },
    phone: {
      ko: "대화 위 이름 옆의 ＋나 에이전트 얼굴을 눌러요.",
      en: "Tap ＋ or the agent's face next to the name at the top.",
    },
    evidence: [
      "clients/web/src/features/chat/DmAgentsPanel.tsx",
      "clients/mobile/src/features/conversation/DmAgentsPanel.tsx",
      "server-rust/bins/momo-server/src/routes/dm_agents.rs",
    ],
    related: ["commands/action/dm.agent.admit", "commands/action/channel.member.add"],
    requires: [],
  },
  {
    id: "answer-follow-up",
    title: { ko: "태그 없이 이어서 답하기", en: "Follow-up answers without a tag" },
    aliases: {
      ko: ["태그 없이", "태그 안", "@ 없이", "@ 안", "멘션 없이", "멘션 안", "이름 안 붙", "이름 없이", "안 불러도", "이어서 답"],
      en: ["without tag", "without tagging", "without mention"],
    },
    what: {
      ko: "두 사람과 에이전트가 있는 DM에서는 한 번 부른 뒤 몇 분 동안 태그 없이 이어 써도 답해요. 끄면 부를 때만 답해요.",
      en: "In a DM of two people and an agent, it keeps answering for a few minutes after you call it once. Turn it off and it answers only when called.",
    },
    desktop: {
      ko: "대화 위의 에이전트 얼굴을 누르고 판 아래쪽에서 정해요(「{{chat.dmAgents.answerAll}}」).",
      en: "Press the agent's face at the top of the conversation and set it at the bottom of the panel (“{{chat.dmAgents.answerAll}}”).",
    },
    phone: {
      ko: "대화 위의 에이전트 얼굴을 누르고 판 아래쪽에서 정해요(「{{chat.dmAgents.answerAll}}」).",
      en: "Tap the agent's face at the top of the conversation and set it at the bottom of the panel (“{{chat.dmAgents.answerAll}}”).",
    },
    evidence: [
      "server-rust/bins/momo-server/src/routes/dm_agent_answers.rs",
      "clients/web/src/features/chat/DmAgentsPanel.tsx",
      "clients/mobile/src/features/conversation/DmAgentsPanel.tsx",
    ],
    related: [],
    requires: [],
  },
  {
    id: "answer-untagged",
    title: { ko: "부르지 않아도 답하기", en: "Answer without being called" },
    aliases: {
      ko: ["부르지 않아도", "안 불러도", "알아서 답", "알아서 대답", "알아서 말", "스스로 답", "먼저 답", "먼저 말", "에이전트 끼어", "코메토 끼어", "태그 안", "태그 없이", "에이전트 말 거는", "코메토 말 거는"],
      en: ["without being called", "answer own", "answer itself", "without tag"],
    },
    what: {
      ko: "두 사람이 하는 DM에서 에이전트 하나가 부르지 않은 글도 읽고, 답할 말이 있을 때만 답해요. 글은 그 에이전트의 AI 회사로 가고, 둘 가운데 누구나 끌 수 있어요.",
      en: "In a DM of two people, one agent also reads messages that did not call it and answers only when it has something to say. The text goes to that agent's AI company, and either person can turn it off.",
    },
    desktop: {
      ko: "대화 위의 에이전트 얼굴을 누르고 「{{chat.dmAgents.speakerTitle}}」에서 골라요.",
      en: "Press the agent's face at the top of the conversation and pick one under “{{chat.dmAgents.speakerTitle}}”.",
    },
    phone: {
      ko: "대화 위의 에이전트 얼굴을 누르고 「{{chat.dmAgents.speakerTitle}}」에서 골라요.",
      en: "Tap the agent's face at the top of the conversation and pick one under “{{chat.dmAgents.speakerTitle}}”.",
    },
    evidence: [
      "server-rust/bins/momo-server/src/routes/dm_speaker.rs",
      "clients/web/src/features/chat/DmAgentsPanel.tsx",
      "clients/mobile/src/features/conversation/DmAgentsPanel.tsx",
    ],
    related: [],
    requires: ["dmListen"],
  },
  {
    id: "bring-assistant",
    title: { ko: "쓰던 비서 데려오기", en: "Bring the assistant you already use" },
    aliases: {
      ko: ["비서", "뮤즈", "닷츠", "챗지피티", "챗GPT", "chatgpt", "그록봇", "피클", "헤르메스", "쓰던 에이전트", "바깥 에이전트", "외부 에이전트"],
      en: ["muse", "dots", "grok bot", "pickle", "hermes", "my assistant", "personal assistant", "external agent"],
    },
    what: {
      ko: "뮤즈나 ChatGPT의 닷츠처럼 이미 쓰던 비서를 대화의 멤버로 들여요. 「팀 모두」와 「나만」 가운데 부를 사람을 골라요. 관리자가 할 수 있어요.",
      en: "Bring an assistant you already use, such as Muse or ChatGPT Dots, in as a member. Choose whether everyone or only you can call it. Admins can do this.",
    },
    desktop: {
      ko: "채널 오른쪽 위의 사람 수를 눌러 「{{channels.memberPanel.addAction}}」의 「{{hostedAgents.quickAdd.tabAgents}}」를 골라요.",
      en: "Press the member count at the top right of a channel, then “{{channels.memberPanel.addAction}}” and “{{hostedAgents.quickAdd.tabAgents}}”.",
    },
    phone: null,
    evidence: [
      "packages/momo-core/src/features/hostedAgents/brand.ts",
      "clients/web/src/features/channels/AddChannelMemberDialog.tsx",
      "server-rust/bins/momo-server/src/routes/agent_invites.rs",
    ],
    related: ["screens/ai/external/externalAgents", "commands/action/agent.invite"],
    requires: ["agentInvites"],
  },
  {
    id: "work",
    title: { ko: "업무 만들고 맡기기", en: "Create and hand over work" },
    aliases: {
      ko: ["업무", "할 일", "태스크", "일 맡기", "일 맡겨"],
      en: ["work item", "task", "to-do", "todo", "assign work"],
    },
    what: {
      ko: "할 일을 하나씩 만들어 사람이나 에이전트에게 맡기고, 어디까지 됐는지 봐요. 나에게 온 것은 인박스에도 서요.",
      en: "Make a work item, hand it to a person or an agent, and see how far it is. Work given to you also shows in the inbox.",
    },
    desktop: {
      ko: "왼쪽 메뉴의 「{{workItems.nav.title}}」를 열어요. 새로 만들기는 「{{workItems.list.new}}」예요.",
      en: "Open “{{workItems.nav.title}}” in the left menu. Create one with “{{workItems.list.new}}”.",
    },
    phone: {
      ko: "홈 아래 줄의 「{{mobile.home.myWork}}」에서 나에게 온 것을 봐요.",
      en: "See what is yours under “{{mobile.home.myWork}}” in the bottom bar.",
    },
    evidence: [
      "clients/web/src/features/workItems/NewWorkItemDialog.tsx",
      "clients/mobile/src/features/workItems/WorkLiveSync.tsx",
      "server-rust/bins/momo-server/src/routes/work_items.rs",
    ],
    related: ["screens/app/work"],
    requires: ["projects"],
  },
  {
    id: "project",
    title: { ko: "프로젝트로 묶기", en: "Group work into a project" },
    aliases: {
      ko: ["프로젝트", "저장소 붙", "저장소 연결", "마감일", "업무 묶", "목표 날짜"],
      en: ["project", "attach repository", "attach repo"],
    },
    what: {
      ko: "여러 업무를 목표와 날짜가 있는 한 묶음으로 보고, 단계마다 사람이 할지 에이전트가 할지 정해요. 맥 앱에서는 코드 저장소도 붙여요.",
      en: "See several work items as one goal with dates, and decide for each stage whether people or agents take it. The Mac app can also attach a code repository.",
    },
    desktop: {
      ko: "「{{workItems.nav.title}}」에서 「{{workItems.project.create}}」를 눌러요.",
      en: "In “{{workItems.nav.title}}”, press “{{workItems.project.create}}”.",
    },
    phone: null,
    evidence: [
      "clients/web/src/features/projects/NewProject.tsx",
      "clients/web/src/features/projects/ProjectPage.tsx",
    ],
    related: ["screens/app/work"],
    requires: ["projects"],
  },
  {
    id: "look",
    title: { ko: "화면 꾸미기", en: "Change how it looks" },
    aliases: {
      ko: ["꾸미", "꾸며", "테마", "다크", "라이트 모드", "어두운 화면", "어둡게", "밝은 화면", "밝게", "색 모드", "배경 사진", "배경화면", "배경 바꾸", "강조색", "색 바꾸", "색깔", "말풍선", "앱 아이콘", "사이드바 색", "화면 모양"],
      en: ["theme", "dark mode", "light mode", "wallpaper", "accent color", "customize", "appearance", "app icon"],
    },
    what: {
      ko: "색 모드(밝게 · 어둡게), 테마, 강조색, 배경화면, 글꼴, 사이드바 색을 내 기기에서만 바꿔요.",
      en: "Change light or dark, theme, accent color, wallpaper, font and sidebar color. Only this device changes.",
    },
    desktop: {
      ko: "설정의 「{{settings.navD.sectionAppearance}}」을 열어요. 어둡게는 「{{settings.themeCard.modeLabel}}」의 「{{settings.themeCard.modeDark}}」예요.",
      en: "Open “{{settings.navD.sectionAppearance}}” in Settings. For dark, choose “{{settings.themeCard.modeDark}}” under “{{settings.themeCard.modeLabel}}”.",
    },
    phone: {
      ko: "내 얼굴을 눌러 설정을 열고 테마에서 화면 모드, 테마, 강조색을 골라요. 배경화면과 글꼴은 웹과 맥에서만 바꿔요.",
      en: "Tap your face, open Settings, then the theme row for mode, theme and accent color. Wallpaper and fonts change on web and Mac only.",
    },
    evidence: [
      "packages/momo-core/src/design/customizeMap.ts",
      "clients/web/src/features/settings/settingsNav.ts",
      "clients/mobile/src/features/profile/ExpressionSuggestSetting.tsx",
    ],
    related: [
      "commands/client/appearance.guide",
      "settings/customize/scheme",
      "settings/customize/theme",
      "settings/customize/accent",
      "settings/customize/wallpaper",
      "settings/customize/sidebarColor",
    ],
    requires: [],
  },
  {
    id: "text-size",
    title: { ko: "글자 크기 바꾸기", en: "Change the text size" },
    aliases: {
      ko: ["글자 크기", "글씨", "글자 작", "글자 크게", "글자 키우", "폰트", "글꼴", "잘 안 보여"],
      en: ["text size", "font", "bigger text", "larger text"],
    },
    what: { ko: "대화와 화면의 글자를 크게 하거나 작게 해요.", en: "Make text larger or smaller." },
    desktop: {
      ko: "설정의 「{{settings.navD.sectionAppearance}}」에서 「{{settings.appearanceD.fontSizeLabel}}」를 골라요. 글꼴도 거기서 바꿔요.",
      en: "In Settings, open “{{settings.navD.sectionAppearance}}” and choose “{{settings.appearanceD.fontSizeLabel}}”. Fonts are there too.",
    },
    phone: {
      ko: "아이폰 설정의 글자 크기를 따라가요.",
      en: "The phone app follows the text size in iPhone Settings.",
    },
    evidence: [
      "clients/web/src/features/settings/appearance/FontSizeRow.tsx",
      "clients/mobile/src/features/workspace/add/AddForms.tsx",
    ],
    related: ["settings/customize/fontSize", "settings/customize/fontSans", "settings/customize/density"],
    requires: [],
  },
  {
    id: "notifications",
    title: { ko: "알림 끄기 · 방해 금지", en: "Mute and Do Not Disturb" },
    aliases: {
      ko: ["알림 끄", "알림 꺼", "알림 줄이", "알림 켜", "알림 설정", "알림 안", "알림 멈", "방해 금지", "조용히", "무음", "음소거"],
      en: ["notification", "mute", "do not disturb", "dnd", "silence"],
    },
    what: {
      ko: "한동안 모두 멈추거나 채널 하나만 조용히 해요. 정한 시각이 되면 다시 와요. 요일마다 되풀이하는 시간표는 없어요.",
      en: "Pause everything for a while, or mute one channel. They come back at the time you pick. There is no repeating weekly schedule.",
    },
    desktop: {
      ko: "내 얼굴을 눌러 「{{presence.status.dnd}}」를 켜고 기한을 정해요. 채널 하나는 채널 이름 메뉴에서, 종류별로는 설정의 「{{settings.navD.sectionNotifications}}」에서 정해요.",
      en: "Press your face, turn on “{{presence.status.dnd}}” and pick until when. Mute one channel from its name menu, and set kinds under “{{settings.navD.sectionNotifications}}” in Settings.",
    },
    phone: {
      ko: "내 얼굴을 눌러 설정에서 「{{presence.status.dnd}}」와 기한을 정해요. 대화 하나는 홈에서 꾹 눌러 알림을 꺼요.",
      en: "Tap your face, then set “{{presence.status.dnd}}” and until when in Settings. For one conversation, press and hold it on Home.",
    },
    evidence: [
      "packages/momo-core/src/features/presence/pauseUntil.ts",
      "clients/web/src/features/sidebar/PresenceControl.tsx",
      "clients/mobile/src/features/sidebar/ChannelRowMenu.tsx",
    ],
    related: ["screens/settings/notifications", "settings/notifications/phoneDelaySecs"],
    requires: [],
  },
  {
    id: "status",
    title: { ko: "내 상태 알리기", en: "Set your status" },
    aliases: {
      ko: ["상태 메시지", "상태 설정", "상태 표시", "상태 바꾸", "상태 띄", "내 상태", "회의 중", "휴가 표시", "휴가 띄", "자리 비움", "재택"],
      en: ["status", "in a meeting", "away"],
    },
    what: {
      ko: "이모지와 짧은 글로 지금 하는 일(회의 중, 휴가, 재택)을 이름 옆에 띄워요. 사라질 때를 정할 수 있어요. 대신 답하지는 않아요.",
      en: "Show what you are doing (in a meeting, on vacation, working from home) next to your name, and pick when it clears. It does not answer for you.",
    },
    desktop: {
      ko: "내 얼굴을 누르고 「{{presence.menu.setStatusMessage}}」을 골라요.",
      en: "Press your face and choose “{{presence.menu.setStatusMessage}}”.",
    },
    phone: { ko: "내 얼굴을 눌러 설정의 상태 줄을 열어요.", en: "Tap your face and open the status row in Settings." },
    evidence: [
      "packages/momo-core/src/features/presence/customStatus.ts",
      "clients/web/src/features/sidebar/ProfileCard.tsx",
    ],
    related: [],
    requires: [],
  },
  {
    id: "profile",
    title: { ko: "내 이름과 사진 바꾸기", en: "Change your name and photo" },
    aliases: {
      ko: ["프로필", "내 사진", "내 이름", "이름 바꾸", "닉네임"],
      en: ["profile", "my photo", "my name", "display name", "avatar"],
    },
    what: {
      ko: "이 워크스페이스에서 보이는 내 이름과 사진을 바꿔요. 코메토에게 부탁하면 승인 카드로 바꿔 줘요.",
      en: "Change the name and photo others see in this workspace. You can also ask Cometto, which sends an approval card.",
    },
    desktop: {
      ko: "설정의 「{{settings.navD.sectionProfile}}」을 열어요.",
      en: "Open “{{settings.navD.sectionProfile}}” in Settings.",
    },
    phone: { ko: "내 얼굴을 눌러 사진과 이름을 바꿔요.", en: "Tap your face to change your photo and name." },
    evidence: [
      "clients/web/src/features/settings/settingsNav.ts",
      "server-rust/crates/momo-agent/src/actions.rs",
    ],
    related: ["screens/settings/profile", "commands/action/member.display_name.set", "commands/action/member.avatar.set"],
    requires: [],
  },
  {
    id: "invite-people",
    title: { ko: "팀원 초대하기", en: "Invite people" },
    aliases: {
      ko: ["팀원 초대", "사람 초대", "멤버 초대", "동료 초대", "초대 링크", "초대 QR", "초대 방법", "초대하는", "팀원 추가"],
      en: ["invite people", "invite link", "invite teammate", "invite someone", "invite qr"],
    },
    what: {
      ko: "링크와 QR이 함께 나와요. 역할과 쓸 수 있는 횟수, 기한을 정해요. 소유자와 관리자가 만들어요.",
      en: "You get a link and a QR code, with a role, a number of uses and an end date. Owners and admins can make one.",
    },
    desktop: {
      ko: "설정의 「{{settings.navD.sectionMembers}}」에서 「{{settings.invite.createLabel}}」를 눌러요.",
      en: "In Settings, open “{{settings.navD.sectionMembers}}” and press “{{settings.invite.createLabel}}”.",
    },
    phone: {
      ko: "설정의 「{{mobile.invite.title}}」에서 「{{settings.invite.createLabel}}」를 눌러요.",
      en: "In Settings, open “{{mobile.invite.title}}” and tap “{{settings.invite.createLabel}}”.",
    },
    evidence: [
      "clients/web/src/features/settings/inviteLabels.ts",
      "clients/mobile/src/features/invite/InviteMemberPage.tsx",
    ],
    related: ["commands/action/invite.create", "screens/settings/members"],
    requires: [],
  },
  {
    id: "voice-ask",
    title: { ko: "말로 시키기", en: "Ask by voice" },
    aliases: {
      ko: ["말로 시키", "말로 부탁", "말로 쓰", "말로 메시지", "말로 입력", "목소리로", "음성으로 시키", "음성 입력", "마이크", "받아쓰기", "말로 해"],
      en: ["by voice", "voice input", "dictate", "dictation", "microphone"],
    },
    what: {
      ko: "폰이나 맥 앱에서 말하면 글로 바뀌고, 읽어 본 뒤 직접 보내요. 소리는 저장하지 않아요. 대화에 소리를 보내는 기능은 아니에요.",
      en: "Speak on the phone or in the Mac app and it turns into text. You read it and send it yourself. No audio is kept, and it does not send audio to a conversation.",
    },
    desktop: {
      ko: "맥 앱의 입력칸에서 마이크(「{{dictation.mic.label}}」)를 눌러요. 지금은 한국어만 돼요.",
      en: "In the Mac app, press the microphone (“{{dictation.mic.label}}”) in the message box. Only Korean works for now.",
    },
    phone: {
      ko: "아래쪽 가운데 코메토를 누르고 마이크(「{{quickAsk.voice.start}}」)를 눌러요.",
      en: "Tap Cometto at the bottom center, then the microphone (“{{quickAsk.voice.start}}”).",
    },
    evidence: [
      "clients/web/src/features/dictation/VoiceMicButton.tsx",
      "clients/mobile/src/features/quickAsk/QuickAskLayer.tsx",
    ],
    related: [],
    requires: [],
  },
  {
    id: "switch-workspace",
    title: { ko: "워크스페이스 오가기", en: "Switch workspaces" },
    aliases: {
      ko: ["워크스페이스 옮", "워크스페이스 바꾸", "워크스페이스 오가", "워크스페이스 왔다", "워크스페이스 추가", "워크스페이스 들어가", "워크스페이스 여러", "다른 워크스페이스", "다른 회사", "다른 팀으로", "워크스페이스 두", "워크스페이스 번갈"],
      en: ["switch workspace", "another workspace", "add workspace", "change workspace"],
    },
    what: {
      ko: "로그아웃하지 않고 같은 서버의 여러 워크스페이스를 오가요. 초대로 참여하거나 로그인해서 더해요.",
      en: "Move between workspaces on the same server without signing out. Add one by invite or by signing in.",
    },
    desktop: {
      ko: "왼쪽 위의 워크스페이스 줄에서 고르거나 「{{workspace.add.title}}」를 눌러요.",
      en: "Pick one at the top left, or press “{{workspace.add.title}}”.",
    },
    phone: {
      ko: "홈 왼쪽 위의 로고나 이름을 눌러요.",
      en: "Tap the logo or name at the top left of Home.",
    },
    evidence: [
      "clients/web/src/features/sidebar/WorkspaceRail.tsx",
      "clients/mobile/src/features/workspace/WorkspaceSheet.tsx",
    ],
    related: [],
    requires: [],
  },
  {
    id: "report",
    title: { ko: "글이나 사람 신고하기", en: "Report a message or a person" },
    aliases: {
      ko: ["신고", "욕설", "불쾌한", "불편한 글", "불편한 사람"],
      en: ["report message", "report someone", "report person", "report abuse"],
    },
    what: {
      ko: "불편한 글이나 사람을 관리자에게 알려요. 보내기 전에 누가 무엇을 보는지 보여 주고, 신고한 글은 내 화면에서 흐려져요.",
      en: "Tell the admins about a message or a person. You see who will read it before you send, and the message is blurred for you.",
    },
    desktop: {
      ko: "글의 메뉴나 그 사람의 프로필에서 「{{moderation.report.action}}」를 눌러요.",
      en: "Choose “{{moderation.report.action}}” in the message menu or on the person's profile.",
    },
    phone: {
      ko: "글을 꾹 누르고 「{{chat.pressMenu.more}}」에서 「{{moderation.report.action}}」를 눌러요.",
      en: "Press and hold the message, then “{{chat.pressMenu.more}}” and “{{moderation.report.action}}”.",
    },
    evidence: [
      "clients/web/src/features/moderation/ReportCard.tsx",
      "clients/mobile/src/features/moderation/ReportForm.tsx",
    ],
    related: ["screens/settings/myReports"],
    requires: [],
  },
];
