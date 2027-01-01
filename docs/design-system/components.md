# 부품 장부 — 어느 일에 어느 공용 부품을 쓰는가

> 2026-11-20 기준. 정본 규칙은 [README](README.md)(오르트 구름)이고, 폰 시트 가족의 규격은 [phone-sheets.md](phone-sheets.md)다. 이 문서는 새 규칙이나 값을 정하지 않는다 — 예외는 「단추」 · 「아이콘 단추」 · 「폰 단추」 · 「업데이트 단추」 · 「밑줄 탭」 · 「달력과 시각 고르기」 · 「고르개」 · 「관리 화면」 여덟 절로, 각 부품의 종류 · 크기 · 상태 규격은 그 절이 정본이다(#6074 · #6075 · #6080 · #6083 · #6488 · #6492 · #6590 · #6625). **어느 부품이 있고, 그 규격이 어느 문서 어느 절에 있는지(또는 없는지)** 를 한 장에서 보게 할 뿐이다. 부품의 규격을 새로 쓰는 일은 부품마다 따로 칸에서 한다.

## 규격 없음의 수

19가지 일 × 웹 · 폰 = 38칸을 센 값이다.

| 판정 | 칸 수 | 뜻 |
|---|---|---|
| **없음** | **1** | 그 일의 규격 절이 문서 어디에도 없다 — 폰 「칩 · 배지」 |
| 부분 | 10 | 절은 있으나 치수 · 상태 표 없이 일부만 다룬다(규칙 한 문단, 한 화면의 사례, 표면 단위 규칙 등) |
| 있음 | 22 | 부품의 구성 · 치수 · 상태가 한 절에 있다 |
| 해당 없음 | 5 | 그 표면에는 그 부품이 필요 없다 |

규격 절이 생기거나 사라지면 이 표와 아래 표의 해당 칸을 같은 PR에서 고친다.

## 일 → 부품 → 규격 → 견본 → 시험

「웹」은 `clients/web/src`(데스크탑은 같은 번들), 「폰」은 `clients/mobile/src/design/`다. 견본 자리는 상태(rest · hover · focus · disabled 등)를 한 화면에서 볼 수 있는 곳이다.

| 일 | 웹 부품 | 폰 부품 | 규격(웹) | 규격(폰) | 상태 견본 | 지키는 시험 |
|---|---|---|---|---|---|---|
| 단추 | `Button` (`ui/button.tsx`) — 종류 4(+ 옛 이름 `outline`) · 크기 4 · 상태 6 | `PrimaryButton` · `OutlineButton` · `QuietButton` · `DangerButton` (`atoms.tsx`) — 종류 4 · 크기 2. 화면이 따로 만든 단추 6종은 공용이 아니다(아래 「폰 단추」 절) | 있음 — 이 문서 「단추」 절(종류 · 크기 · 상태 · 언제 무엇) | 있음 — 이 문서 「폰 단추」 절 | 웹 `Gallery.tsx`의 종류 × 상태 24칸 · 크기 줄 / 폰 `measure/buttons.tsx`(`BUTTONS` · `LIGHT-BUTTONS`) | 웹 `buttonSpec.test.tsx` · `designSystem.test.ts` · `controlBorders.test.ts` · `pressLedger.test.ts` · `focusRing.test.ts` / 폰 `buttonFamily.test.tsx`(규격 표) · `primaryButton.test.tsx`(주 = 잉크) · `designSystem.test.ts`(스윕) · `designSystemResidue.test.ts`(손 `Pressable` 천장) |
| 아이콘 단추 | `IconButton` (`ui/icon-button.tsx`) — 크기 4(`xs` 26 · `sm` 28 · `md` 32 · `default` 34) · 종류 4 · 상태 6 · 접근 이름(`label`) + 공용 `Tooltip` 필수 | 전용 공용 부품 없음(머리 원형 단추는 `SheetChrome.tsx`의 `CloseCircle` · `BackCircle` · `ConfirmCheck`) | 있음 — 이 문서 「아이콘 단추」 절(크기 · 종류 · 상태 · 필수 이름과 툴팁) | 부분 — phone-sheets §3(머리 원형 단추만) | 웹 `Gallery.tsx`의 크기 × 상태 24칸 · 종류 줄 · 열린 툴팁 / 폰 `measure/sheetKit.tsx`의 `headers` 장면 | 웹 `iconButtonSpec.test.tsx` · `iconButton.browser.test.ts` · `iconButtonTitle.test.ts` · `gallery.test.tsx` · `handBuiltResidue.test.ts` · `designSystem.test.ts` · `controlBorders.test.ts` · `pressLedger.test.ts` · `focusRing.test.ts` / 폰 `sheetKit.test.tsx` |
| 입력 | `Input` (`ui/input.tsx`) · `SecretInput`(키 · 토큰, `ui/secret-input.tsx`). 여러 줄 입력 · 체크박스는 부품 없음 | `InputPill` (`sheetParts.tsx`). `Field` · `TextArea` · `FieldLabel`은 `shell/sheetForm.tsx`에 임시 | 부분 — README §2.2(106 · 109행) · §2.4(입력 그릇 반경) | 부분 — phone-sheets §4 · §7(임시 표) | 웹 Gallery의 Input · Select 행(rest · focus · disabled) / 폰 `measure/sheetKit.tsx`의 `status` 장면 | 웹 `controlBorders.test.ts` · `fieldTextFloor.browser.test.ts` / 폰 `sheetForm.test.tsx` · `sheetKit.test.tsx`(입력 알약 외곽선) |
| 고르개 | `Select` · `ListboxSelect` · `SegmentedControl` · `Switch` · `Slider` · `RadioTile` (`ui/`), `FilterTabs` (`features/common`) | 전용 부품 없음. 라디오 행 `ChoiceRow` · 켜짐 줄은 `ListRow`의 `role="switch"` | 있음 — 이 문서 「고르개」 절(시안 10 H3 · 10b H11) | 부분 — phone-sheets §4(`ChoiceRow` · 행의 역할) | 웹 Gallery(Select · ListboxSelect · `ListboxSelectGallery`(묶음 머리 · 줄 안 · 읽기 전용) · SegmentedControl · Switch · Slider. `FilterTabs`는 없음) / 폰 `measure/sheetKit.tsx` | 웹 `ListboxSelect.test.tsx` · `listbox-select.browser.test.ts` · `segmentedControl.test.tsx` · `switch.test.tsx` · `slider.test.tsx` / 폰 `sheetParts.test.tsx` |
| 대화 상자 · 시트 | `Dialog` (`ui/dialog.tsx`) · `ConfirmDialog` · `ConfirmStage` (`ui/confirm-dialog.tsx`) | `PageSheet` · `SheetScroll` · `ConfirmStep` (`PageSheet.tsx` · `sheetParts.tsx`) | 부분 — README §2.14 ⑤(확인 창) · §3.4(겹침 층). `Dialog` 크기·여백 규격은 없음 | 있음 — phone-sheets §1 ~ §3 · §6 | 웹 Gallery의 「떠 있는 표면」 · 확인 창 견본 / 폰 `measure/sheetKit.tsx` | 웹 `dialog.test.ts` · `dialogEntryDismiss.test.tsx` · `ConfirmDialog.test.tsx` · `escapeLayer.test.ts` · `overlayLayers.test.ts` / 폰 `sheetKit.test.tsx` · `sheetDrag.test.tsx` · `sheetInventory.test.ts` |
| 메뉴 | `DropdownMenu` · `ContextMenu` (하위 메뉴 포함) | 해당 없음 — 메뉴는 `PageSheet` 안 `ListRow`로 선다 | 있음 — README §6 「행 액션 표면」 · 「메뉴」 · 「프로필 메뉴」(#6082: 판 폭 240 `w-menu-wide` · 머리 카드 · 잠기지 않는 「상태 ›」) | 해당 없음 — phone-sheets §1(시트로 대신) | 웹 Gallery의 `ContextMenuSpecimen` · 떠 있는 표면 / 폰 `measure/sheetKit.tsx` | 웹 `submenu.test.tsx` · `context-menu.gesture.test.ts` · `ProfileCard.test.tsx` / 폰 `conversationMenuSheet.test.tsx` |
| 툴팁 · 팝오버 | `Tooltip` · `Popover` (`ui/`) | 해당 없음 — 손가락에는 올려 두기가 없다 | 부분 — README §2.9(대화 머리 단추의 툴팁) · §2.18(떠 있는 것 표 · 툴팁 자판 칩) · §3.4(층) | 해당 없음 | 웹 Gallery(Tooltip · 떠 있는 것 자판 칩 · PopoverContent) | 웹 `tooltip.test.ts` · `tooltipDelay.test.ts` · `tooltipFit.test.ts` · `popover.test.ts` · `floatingSurface.test.tsx` · `iconButtonTitle.test.ts` |
| 목록 줄 | `ListRow` · `ListGroup` · `ListRowSkeleton` (`ui/list-row.tsx`). 사이드바 줄은 `tokens.css`의 `sidebar-row` 유틸 | `ListRow` · `ChoiceRow` · `RowIcon` · `RowEmoji` · `RowEndImage` · `RowStatusIcon` (`sheetParts.tsx`), `TapRow` (`atoms.tsx`) | 있음 — README §2.14 ① | 있음 — phone-sheets §4(`TapRow`만 절 없음) | 웹 Gallery의 ListGroup · ListRow · ListRowSkeleton / 폰 `measure/sheetKit.tsx` | 웹 `gallery.test.tsx` · `controlBorders.test.ts` · `designSystem.test.ts` / 폰 `sheetParts.test.tsx` |
| 묶음 | `Card` (`ui/card.tsx`) · `CardHead` (`ui/card-head.tsx`) · `PermissionIndicator` (`ui/permission-indicator.tsx`) · `ListGroup` | `GroupCard` · `GroupCardItem` · `GroupLabel` · `SectionLabel` · `ActionTile` · `ActionTileRow` · `TileIcon` | 있음 — 이 문서 「관리 화면」 절(구획 카드 · 카드 머리 · 권한 표시) · README §2.14 · §2.4 | 있음 — phone-sheets §4 | 웹 Gallery의 Card · `AdminComponentsGallery`(`CardHead` · `PermissionIndicator`) / 폰 `measure/sheetKit.tsx` | 웹 `adminComponents.test.tsx` · `aiHubOverview.browser.test.ts` · `controlBorders.test.ts` · `designSystem.test.ts` / 폰 `sheetParts.test.tsx` |
| 칩 · 배지 | `StatusChip` (`ui/status-chip.tsx`, `features/common/chip.ts` 재수출) — 한 꼴 · 다섯 뜻. 설정 · 외부 연결 · 플러그인 화면도 이 칩이다(#8126). 줄마다 서는 상태 · 방식은 `StateWord`(설정에서는 `StatusWord`): 보통 값은 그릇 없는 글자다. 내 답을 기다리는 자리는 칩이 아니라 `NeedsReply`. 이름 뒤에 서는 함께 있는 에이전트는 `DmAgentTag`(README의 대화 머리 절, #8126). 기존 화면용 기하 한 줄 `CHIP_CLASS` 병행 | 공용 부품 없음. 에이전트의 이름표는 `features/agents/DmAgentTag.tsx`다. 안 읽은 수는 홈의 `HomeCount`(`features/home/latest/homeParts.tsx`)가 홈과 찾기의 줄에 함께 선다 | 있음 — 이 문서 「관리 화면」 절(상태 칩 한 꼴 · 다섯 뜻) · README §2.2 칩 그릇 | 없음 | 웹 Gallery의 `AdminComponentsGallery`(`StatusChip` 5톤) · 「칩 그릇」 · ReactionChips / 폰 견본 자리 없음 | 웹 `adminComponents.test.tsx` · `aiHubOverview.browser.test.ts` · `chipVessel.test.ts` / 폰 `paletteContrast.test.ts`(상태 채움 대비) · `fillTokens.test.ts` |
| 아바타 | `MemberAvatar` (`features/common`) · `AvatarStatus` (`features/presence`). 타임라인의 `Avatar`는 공용 폴더 밖 | `Avatar` — `design/`이 아니라 `features/conversation/Avatar.tsx`에 있다 | 있음 — README §2.14 ④(상태 점 모양: 사람 오프라인 = 작은 회색 원, 에이전트 꺼짐 = 기본 지름의 속 빈 고리) | 있음 — README §2.14 ④의 웹·데스크탑·폰 공통 지름·틈 표 | 웹 Gallery에는 목록 줄 안 이니셜만 / 폰 견본 자리 없음 | 웹 `avatarStatus.browser.test.ts` · `avatarStatus.contrast.test.ts` · `avatarSurfaces.test.tsx` · `avatarTone.test.tsx` / 폰 `avatarRender.test.tsx` · `faceStatusDot5786.test.tsx` |
| 빈 · 로딩 · 오류 | `Skeleton` · `InlineBanner` (`bar` · `band` 안내 띠) · `EmptyInvite` (`States.tsx`), `LoadFailureBox` · `LoadFailureNote` · `LoadFailureLine`(데이터를 못 받음), `LoadFailed`(화면 묶음을 못 받음), `ConnectionBanner` | `EmptyState` · `LoadingState` · `ErrorState` · `NoticeBlock` · `FailureBanner` · `Sentence` (`atoms.tsx`) | 부분 — README §4(표면 단위 규칙) · 이 문서 「관리 화면」 절(안내 띠 · 빈 상태) | 부분 — README §4. 부품 치수 절은 없음 | 웹 Gallery의 States 행 · `AdminComponentsGallery`(안내 띠) / 폰 `measure/states.tsx`(실제 Timeline의 빈 · 오류 · 로딩) | 웹 `Skeleton.test.tsx` · `skel.test.ts` · `adminComponents.test.tsx` · `LoadFailureBox.test.tsx` · `ConnectionBanner.test.tsx` / 폰 `readFailureStates.test.tsx` |
| 로더 | `ComettoLoader`(큰 자리) · `ComettoMini`(문장 옆) · `ConnectionMark`. 재생기는 `ComettoSprite` (모두 `design/brand/`). 단추 안의 작은 돌림 표시는 부품 없이 `Loader2`를 직접 돌림 | `ComettoLoader`(156 · 58) · `ComettoPull`(당기기) · `ComettoMini`(문장 옆) (`design/brand/`), 말까지 함께는 `ComettoWait` (`features/waiting/`). 단추 안의 작은 돌림 표시는 `ActivityIndicator`를 직접 씀 | 있음 — README §2.6 기다리는 코메토 문단 · ADR-0179 증보 2026-12-26(서는 자리의 닫힌 목록) | 있음 — 동 | 웹 견본 자리 없음 / 폰 `measure/comettoWait.tsx` | 웹 `ComettoLoader.test.ts` · `ComettoLoader.browser.test.tsx` · `ComettoMini.test.tsx` · `WaitLayer.test.tsx` / 폰 `comettoLoader.test.tsx` · `launchLayer.test.tsx` · `entryWait.test.tsx` · `pullFoot.test.tsx` |
| 일하는 코메토 | `ComettoSpot` (`features/agents/`) — 얼굴 자리 하나를 받아 일하는 동안만 연다. 재생기(`ComettoAtWork`)는 처음 일할 때 받는다 | `ComettoSpot` (`features/agents/`) · 대화의 줄 `ComettoWorkingRow` · 업무의 카드 `ComettoWorkCard`. 1:1에서 다른 에이전트의 줄은 `TalkWorkingRow`(얼굴과 점 셋) | 있음 — README §2.6 일하는 코메토 문단 · ADR-0179 증보 2026-12-26(서는 자리의 닫힌 목록과 규칙 표) | 있음 — 동 | 견본 자리 없음 | 코어 `doing.test.ts` / 웹 `ComettoSpot.test.tsx` · `ComettoAtWork.browser.test.tsx` / 폰 `comettoAtWork.test.tsx` · `talkOneVoice.test.tsx`(1:1에서 말은 하나, [agent-request-loop](agent-request-loop.md) §3.4) |
| 키캡 | `Keycaps` (`app/ShortcutHelpDialog.tsx`, 상자 `block` · 글줄 `inline`) — 단축키 창 · ⌘K 팔레트 · 작성창 자동완성 · 설정 › 단축키가 같이 쓴다 | 해당 없음 — 폰에는 키보드 단축키가 없다 | 있음 — README §2.16(단축키 창) | 해당 없음 | 웹 견본 자리 없음(단축키 창 자체가 견본) | 웹 `ShortcutHelpDialog.test.tsx` · `ShortcutHelpDialog.rebind.test.tsx` |
| 업데이트 단추 | `UpdateButton`(`features/updates`) — 「찾거나 시키기」 칸과 같은 유리 한 줄(`update-entry`), 접으면 44 × 36 | 해당 없음 — 폰에는 앱 안 업데이트가 없다 | 있음 — 이 문서 「업데이트 단추」 절 | 해당 없음 | 웹 견본 자리 없음(네 상태는 시험이 그린다) | 웹 `UpdateButton.test.tsx`(네 상태의 글 · 그림 · 퍼센트 · 낭독 이름) · `WorkspaceRail.multi.browser.test.ts`(자리 · 폭 · 내 이름이 밀리지 않음) · `railCard.browser.test.ts`(카드의 자리 · 높이 · 초점) |
| 머리 | `CardHead` (`ui/card-head.tsx`) · 대화 머리(`channel-head` 유틸) · 관리 화면 머리(`admin-head-edge` 유틸) · 창 띠(`AppTitlebar`) · 창 머리 `DialogHeader`(`ui/dialog.tsx`, README §2.14 ⑥) | `SheetHeader` · `PageHeader` · `ScreenHeader` · `CloseCircle` · `BackCircle` · `ConfirmCheck` (`SheetChrome.tsx` · `atoms.tsx`). 대화 · 스레드 머리의 오른쪽은 한 부품 `HeaderActionGroup`(원이 하나면 원, 둘 이상이면 알약 하나)과 허들 칩 `HuddleChip`(`design/`, #6423) | 부분 — README §2.9(창 띠 · 대화 머리) · 이 문서 「관리 화면」 절(관리 화면 머리 · 카드 머리) | 있음 — phone-sheets §3 · 대화 머리 오른쪽 묶음은 phone-sheets 「대화 머리 오른쪽 단추 묶음 · 허들 칩」 행 | 웹 Gallery의 `AdminComponentsGallery`(`CardHead`) / 폰 `measure/sheetKit.tsx`의 `headers` 장면 | 웹 `adminComponents.test.tsx` · `aiHubOverview.browser.test.ts` · `desktopShell.band.browser.test.ts`(`src/app/`) / 폰 `sheetKit.test.tsx` |
| 탭 | `UnderlineTabs` (`ui/underline-tabs.tsx`) — 한 줄 밑줄 탭(링크 · 챙길 것 점 · 줄 끝 칸) | 해당 없음 — 폰은 하단 탭 바 · 시트 문법 | 있음 — 이 문서 「밑줄 탭」 절(시안 10 H1, ADR-0198 증보 3) | 해당 없음 | 웹 `Gallery.tsx`의 `UnderlineTabs`(고른 탭 · 올린 탭 · 점이 선 탭 · 줄 끝 탭 · 좁은 폭 580 · 320) | 웹 `underlineTabs.test.tsx` · `underline-tabs.browser.test.ts` · `gallery.test.tsx` · `designSystem.test.ts` · `controlBorders.test.ts` · `pressLedger.test.ts` · `focusRing.test.ts` |
| 날짜 · 시각 | `Calendar` · `TimePicker` (`ui/calendar.tsx`), 셈은 코어 `lib/calendar.ts` | `MonthCalendar` (`design/MonthCalendar.tsx`) — 「날짜로 찾기」와 업무의 날짜. `PauseUntilCustom`은 시각 칩과 한 몸이라 따로 그린다(`features/profile/pauseCalendar.ts`) | 있음 — 이 문서 「달력과 시각 고르기」 절(시안 7 D7 · #6492 · #6587) | 부분 — `scheduled-messages-ui.md` §2.3 · 이 문서 「v0.1.52」(한 달 달력) | 웹 Gallery의 `CalendarGallery`(기본 · 오류 테두리 · 잠김) / 폰 견본 자리 없음 | 웹 `calendar.test.tsx` · `ScheduleDialog.test.tsx` · `ScheduleDialog.browser.test.ts` · `calendarDialogs.browser.test.ts` / 코어 `calendar.test.ts` |

## 카드

「작업」 그리드 카드는 시안 W1의 반경 14px(`rounded-lg`)을 쓴다.

대화 카드의 props · 작성 주체 · 단추 ID · 폴백은 [코어 카드 장부](../../packages/momo-core/src/features/timeline/cardLedger.ts)에 있다. 승인과 요청 묶음에서 워크스페이스 행동을 결정할 때는 승인에 담긴 `action.id`를 쓴다. 제안 카드의 명령 ID는 연결 안내 · 설정 이동 · 작업 요청 중 어떤 카드를 보여 줄지 가리킨다. 폰의 설정 제안은 안내만 보여 준다. 상세 펼침 · 화면 이동 · 일반 승인 결정처럼 등록 ID가 없는 조작도 장부에 적는다.

| 카드 종류 | 작성 주체 | 웹 · 데스크탑 | 폰 |
|---|---|---|---|
| `approval` | 서버만 | `ApprovalBody` | `AgentCard` |
| `tool` | 서버만 | `ToolBody` | `AgentCard` |
| `turn` | 서버만 | `TurnBody` | `AgentCard` |
| `login_handoff` | 서버만 | `LoginHandoffBody` | `LoginHandoffCardView` |
| `completion_report` | 서버만 | `CompletionReportBody` | `CompletionReportCardView` |
| `action_result` | 서버만 | `ActionResultCard` | `ActionResultCardView` |
| `request_bundle` | 서버만 | `RequestBundleCard` | `RequestBundleCard` |
| `app_icon` | 서버만 | `AppIconMakeCard` | `AttachmentList` |
| `ai.connect` | 에이전트 제안 | `AiConnectSuggestion` | `AiConnectSuggestion` |
| `settings.open` | 에이전트 제안 | `SettingsOpenSuggestion` | `SettingsOpenSuggestion` |
| `work.request.open` | 에이전트 제안 | `WorkRequestOpenSuggestion` | `WorkRequestSuggestion` |

세 제안의 봉투는 서버가 검증된 입력으로 만든다. Rust의 서버 전용 `props.kind` 목록에는 일반 시스템 줄의 표식도 있다. [장부 시험](../../packages/momo-core/src/features/timeline/cardLedger.test.ts)은 그 표식을 포함한 Rust 목록 전체와 위 카드 표, 단추 ID를 대조한다.

### 결정 쌍의 차례

**결정 쌍의 차례(ADR-0189 증보 9, 2026-12-24):** 나란히 선 단추는 조용한 → 보조 → 주(또는 위험) 차례이고, **주 단추는 언제나 오른쪽 끝**이다. 그래서 같은 자리의 결정 쌍은 부정이 왼쪽, 긍정이 오른쪽이다(거부 → 승인, 거절 → 허용, 안 함 → 등록). 앞선 「긍정이 먼저」 규칙을 이 줄이 대신한다. 보이는 차례, 키보드 초점 차례, 보조 기술의 읽기 · 동작 차례는 모두 같다. 세로로 쌓는 자리는 주 단추가 맨 위다. 잠금 화면 알림의 단추는 iOS가 세로로 쌓으므로 승인이 먼저다.

| 자리 | 웹 · 데스크탑 | 폰 | 차례 | 잠그는 시험 |
|---|---|---|---|---|
| 일반 승인(대화 카드 · 인박스 · 결정 무대 · 스레드 요약) | `ApprovalActions` | `ApprovalDecision` | 웹 거부 → 승인 · 폰은 옮기는 칸까지 승인 → 거부 | 웹 `WorkJobsRoute.needsMe.test.tsx` / 폰 `approvalRotor.test.tsx` |
| 「작업」의 표 · 그리드 | `WorkJobResult`가 `ApprovalActions`를 그대로 씀 | 승인 단추 없음(카드가 있는 자리로 이동) | 거부 → 승인 | 웹 `WorkJobsRoute.needsMe.test.tsx` |
| 터미널 로그인 동의 | `CliConsentRoute` | 해당 없음 | 거절 → 허용 | 웹 `CliConsentRoute.test.tsx` |
| 호스티드 앱 OAuth 동의 | `OAuthConsentRoute` | 해당 없음 | 거절 → 허용 | 웹 `OAuthConsentRoute.lock.test.tsx` |
| 작업 권한 요청 | `AgentProgressView` | `SignedWorkControls` | 웹 거부 → 세션 허락 → 한 번 허락 · 폰(세로) 한 번 허락 → 세션 허락 → 거부 | 웹 `AgentProgressView.test.tsx` / 폰 `workPermissionLanding.test.tsx` |
| 기억 제안 | `ProposalCard` | `MemoryProposalCard` | 웹 기억하지 않기(거절) → 기억하기(수락) · 폰은 옮기는 칸까지 반대 | 웹 `ProposalCard.test.tsx` / 폰 `memoryProposal.test.tsx` |
| 그림 세트 승인 | `ExpressionSetApprovalCard` | `ExpressionSetApprovalCard` | 웹 안 함 → 등록 · 폰은 옮기는 칸까지 반대 | 웹 `ExpressionSetApprovalCard.test.tsx` / 폰 `expressionSetCards.test.tsx` |
| 잠금 화면 승인 | 해당 없음 | `PUSH_CATEGORY_ACTIONS` | 승인 → 거부 | 폰 `pushCategories.test.ts` |

## 단추 — 웹 규격 (DS-05, [#6074](https://github.com/yeomyeonggeori/oort/issues/6074))

부품은 `clients/web/src/design/ui/button.tsx`의 `Button` 하나다(데스크탑은 같은 번들). 2026-11-20 시안 장면 4의 추천안을 따른다. 보조 단추의 면 · 테두리, 가로 여백, 작은 크기, 나란히 선 차례는 ADR-0189 증보 9(owner 2026-12-24)가 정한 값이다. 값은 Chromium(배율 2)에서 잰 계산 값이다. 종류 · 크기 표의 코드 이름은 `buttonSpec.test.tsx`가 `button.tsx`의 변형 표와 맞춰 본다. 이름이 한쪽에만 있으면 그 시험이 빨개진다.

### 종류

모든 종류가 알약 모서리에 글자 14 · 600을 쓴다. 위계는 **채움**이 말하고, 보조만 옅은 테두리를 함께 두른다(README §2.2 · §3).

| 종류 | 코드 이름 | 채움 · 글자 | 쓰는 자리 |
|---|---|---|---|
| 주 | `default` | 잉크 채움 `--primary` · `--on-primary` | 그 묶음의 1급 행동 하나 |
| 보조 | `secondary` | `--control-fill` 면 + `--control-line` 1px 테두리(`control-edge`) · `--ink` | 주 옆의 취소, 줄 안 행동 |
| 조용한 | `ghost` | 채움 없음 · `--ink` | 툴바, 「더 보기」 같은 가벼운 행동 |
| 위험 | `destructive` | `--danger-fill` · `--on-danger-fill` | 파괴를 확정하는 단추(지우기 · 나가기) |
| (옛 이름) | `outline` | `secondary`와 같다 | **새 코드에 쓰지 않는다. `secondary`를 쓴다.** 남은 쓰임을 걷는 일은 DS-13 |

### 크기

| 크기 | 코드 이름 | 높이 | 가로 여백 | 글자 |
|---|---|---|---|---|
| 작게 | `sm` | 32 (`h-control`) | 16 (조용한 단추는 12) | 13 · 600 (`button-text-sm`) |
| 기본 | `default` | 38 (`h-pill`) | 18 (`px-pill-inline`) | 14 · 600 (`text-label`) |
| 크게 | `lg` | 40 (`h-control-lg`) | 24 | 14 · 600 |
| 원형 | `icon` | 34 × 34 (`size-icon-button`) | 0 | 글리프 16 |

`default` · `lg`는 폭 600 미만에서 `tap-target`으로 44까지 자라고, 그때 「닫기」처럼 두 글자 단추가 동그라미가 되지 않게 폭은 66 아래로 내려가지 않는다(README §2.7). `sm` · `icon`은 자라지 않는다. 손가락 자리가 필요하면 그 자리에서 `tap-target`을 단다. 글리프 · 돌림 표시는 모든 크기에서 16이고, 글자와의 사이는 8이다.

### 모양

모서리는 `rounded-button`(작게는 `rounded-button-sm`) 하나를 읽는다. 고르지 않은 기기는 알약 그대로다(`rounded-full`과 같은 계산 값). 이 기기의 단추 모양(`design/buttonShape.ts`, 고르는 화면은 다음 조각)에 따라 아래처럼 바뀌고, 높이 · 폭 · 가로 여백 · 글자 자리 · 초점 고리의 굵기는 바뀌지 않는다(초점 고리는 outline이라 모서리를 따라 그려진다). 호출처가 `className`으로 넘긴 `rounded-*`는 모양과 무관하게 그대로다. 로그인 전 화면 · 온보딩 틀(`.onboarding-frame` · `.onboarding-landing`)이 떠 있는 동안은 알약이다(ADR-0186 증보 v10 C10-16 3 · 4).

| 모양 | 저장 값 | 기본 · 크게 · 원형 · 아이콘 단추 · 보내기 | 작게 |
|---|---|---|---|
| 알약(기본) | `pill` 또는 값 없음 | pill | pill |
| 둥근 네모 | `rounded` | 10 | 8 |
| 각진 | `square` | 4 | 4 |

### 상태

| 상태 | 모양 | 부품에서 |
|---|---|---|
| 쉼 | 위 두 표 그대로 | — |
| 올림 | 주 · 위험은 흐림 90%(`hover:opacity-90`), 보조는 `--control-fill-hover`, 조용한은 `--surface-hover` 채움. 포인터가 올라가는 기기에서만 | 변형의 `hover:*` |
| 눌림 | 98%로 줄어든다(`press`, `--motion-instant` 0.12s) | 바탕 줄의 `press` |
| 초점 | 키보드 초점에서만(`:focus-visible`) 2px 인셋 링. 채움 단추(주 `focus-ring-on-primary` · 위험 `focus-ring-on-fill`)는 바깥 2px 채움을 남기고 안쪽으로 더 당겨(`-4px`) 알약이 작아져 보이지 않게 하며, 보조 · 조용한 단추는 신호색(`-2px`)이다 | `focus-visible:focus-ring` |
| 잠김 | 흐림 50%, 포인터가 닿지 않고 초점에서 빠진다. 초점을 남기는 자리는 `aria-disabled`로 잠그고, 그때도 올림 · 눌림 시각이 서지 않는다 | `disabled` · `aria-disabled` |
| 진행 중 | 글자 앞에 돌림 표시(`Loader2` 16, `spinner-busy` — 동작 줄이기에서는 8단으로 끊어 돈다) + 부르는 쪽이 넘긴 낱말(「저장 중」). **흐려지지 않고**, 올림 · 눌림 시각이 서지 않으며, 누름이 전달되지 않는다(마우스 · Enter · Space · 폼의 암묵 제출 모두 0회, 위로도 퍼지지 않는다). `aria-busy="true"` · `aria-disabled="true"`가 서고, `disabled`가 아니라서 초점은 그 자리에 남는다 | `busy` (새로) |

**진행 중의 폭과 높이.** 높이는 바뀌지 않는다(잰 값: 기본 38 → 38, 작게 32 → 32, 크게 40 → 40, 원형 34 → 34). 폭은 내용을 따른다. 같은 낱말이면 쉼 폭에 24(돌림 표시 16 + 사이 8)가 더해지고, 낱말이 바뀌면 그 길이 차이도 더해진다(가로 여백이 15이던 때의 잰 값: 기본 크기 「저장」 54.2 → 「저장 중」 93.8). 원형은 글리프 자리를 돌림 표시가 대신해서 34 그대로다. 옆 단추가 밀리면 안 되는 자리라면 부르는 쪽이 `min-w-*`를 준다.

**낱말은 부르는 쪽 몫이다.** 부품은 글을 박지 않는다. `<Button busy={saving}>{saving ? t("common.state.saving") : t("common.action.save")}</Button>`처럼 쉼 · 진행 중 낱말을 사전 키로 넘긴다. 진행 낱말은 「명사 + 중」으로 쓴다. `busy`와 `disabled`를 같이 주면 잠김으로 보인다(흐림 50%). 진행 중을 보이려면 `disabled`를 빼고 `busy`만 준다. 화면마다 손으로 `Loader2` + `aria-busy`를 단 자리를 이 상태로 옮기는 일은 그 화면을 고치는 칸에서 한다.

### 언제 무엇

| 자리 | 종류 · 크기 |
|---|---|
| 폼 · 대화 상자의 1급 단추(로그인, 확인 창의 확정) | 주 · 기본. 옆의 취소는 보조 · 기본 |
| 줄 안 보조 단추(목록 줄의 「참여」 등) | 보조 · 작게 |
| 툴바 | 조용한 · 작게. 글자 없는 아이콘만이면 원형 `icon` + 조용한 |
| 파괴 확인(지우기 · 나가기를 확정) | 위험 · 기본. 옆의 취소는 보조 · 기본 |

### 나란히 선 단추

단추 둘 이상이 한 줄에 서면 `ButtonRow`(`clients/web/src/design/ui/button-row.tsx`)로 묶는다. 자식 단추의 종류를 읽어 조용한 → 보조 → 주(또는 위험) 차례로 DOM을 세우므로 보이는 차례와 Tab 차례가 같다. 대화 상자의 `DialogFooter`도 같은 함수를 쓴다. 부르는 쪽은 차례를 외우지 않는다.

부르는 쪽은 공용 단추에 면 · 그림자 · 테두리를 다시 입히지 않는다. 까닭이 있는 자리(고른 칸 · 허들 초록 · 반응 알약 따위)는 `buttonRules.test.ts`의 목록에 이름을 적는다. 링크처럼 부품을 쓰지 못하는 자리는 `bg-control control-edge hover:bg-control-hover`를 쓴다. 눌리지 않는 꼬리표는 테두리 없이 채움(업무 화면의 `.work-tag`는 `--tag-fill`, 나머지는 `--muted-soft` · `--warn-soft`)으로만 그린다.

### 단추로 그리지 않는 것

| 일 | 갈 부품 |
|---|---|
| 글자 링크(문장 안에서 다른 곳으로 가기) | 단추가 아니라 `<a>` 글자다. 알약을 씌우지 않는다 |
| 줄 전체 단추(줄 전체가 누르는 자리) | `ListRow`(`ui/list-row.tsx`), 사이드바는 `sidebar-row` 유틸 |
| 아이콘 단추(글자 없이 아이콘만) | `IconButton`(`ui/icon-button.tsx`) — 아래 「아이콘 단추」 절 |

### 견본과 시험

- 견본: 웹 `#/design` 갤러리의 「Button 종류 × 상태」(종류 4 × 상태 6 = 24칸)와 「Button size」 줄.
- 시험: `buttonShape.test.ts`(저장 값 셋 · 테마와 따로 · 컴파일된 모서리 값) · `buttonShape.browser.test.ts`(모양 셋 × 종류 넷 × 크기 넷의 계산된 반경 · 크기 · 글자 자리, 온보딩 틀), `buttonRules.test.ts`(테두리 세기 · 덧칠 · 주 단추의 자리 · 꼬리표 테두리) · `buttonRow.test.tsx`(차례), `buttonSpec.test.tsx`(문서 표 ↔ 변형 표, 진행 중의 누름 0 · `aria-busy`), `gallery.test.tsx`(24칸), `pressLedger.test.ts` · `motion.test.ts` · `focusRing.test.ts` · `controlBorders.test.ts`(바탕 줄의 눌림 · 초점 · 테두리).

## 아이콘 단추 — 웹 규격 (DS-12, [#6080](https://github.com/yeomyeonggeori/oort/issues/6080))

부품은 `clients/web/src/design/ui/icon-button.tsx`의 `IconButton` 하나다(데스크탑은 같은 번들). 내부에서 공용 `Button`(`size="icon"`)과 공용 `Tooltip`을 감싸므로, 채움 · 올림 · 눌림 · 초점 고리 · 잠김 · 진행 중 규칙은 위 「단추 — 웹 규격」(DS-05)을 그대로 따른다. 아래 크기 · 종류 표의 코드 이름은 `iconButtonSpec.test.tsx`가 `icon-button.tsx`와 대조한다.

### 크기

모든 크기가 정사각(`shrink-0`)이고 글리프는 `lucide-react` 16px(`size-4`) 하나다. `xs`만 15px · 굵기 1.5다(`icon-button-xs`): 높이 38인 머리에 단추 여섯과 글자 탭이 함께 서는 자리라 아이콘이 글자보다 앞서지 않게 한 단 가늘다. `xs`는 **데스크탑에만 있는 표면**에서만 쓴다(폰 폭 44px 규칙이 닿지 않는 자리). 폰 폭 44px 터치 타깃이 필요한 자리는 부르는 쪽이 `tap-target` 또는 `touch-target`을 얹는다.

모서리 기본은 원(`rounded-full`과 같은 값 — 부품은 위 「단추」 절의 `rounded-button`을 읽어 단추 모양을 고르면 10 · 4가 된다)이다(보내기 원 · 메시지 행동 · 반응 · 카드/대화 상자 닫기 · 미리보기 취소처럼 독립해 서는 자리). 줄 · 머리 · 패널 · 입력 칸 안에 들어가는 자리는 `className`으로 반경 사다리 토큰을 덮어써도 된다(임의 픽셀 값 금지, 덮어쓴 반경은 단추 모양과 무관하다):

- `rounded-sm` (6px, `--radius-sm`): 사이드바 구역 `+` · 좁은 서랍과 터미널 독 도구 · 첨부 행동 · 이모지 탭 · 떠 있는 행 `⋯`
- `rounded-md` (10px, `--radius-md`): 대화 머리 · 창 띠 · 패널 도구 · 목록 `⋯` · 작업 격자/도크 도구
- `rounded-lg` (14px, `--radius-lg`): `rounded-lg` 입력 그릇 안쪽 모서리에 맞추는 토글(비밀번호 · 키 보기)

| 크기 | 코드 이름 | 한 변 | 토큰 | 쓰는 자리 |
|---|---|---|---|---|
| 아주 작게 | `xs` | 26 × 26 | `size-control-xs` | 대화 옆 터미널의 머리(#8091). 데스크탑 전용 |
| 작게 | `sm` | 28 × 28 | `size-control-sm` | 창 띠 · 패널 도구 · 좁은 닫기 · 구역 `+` |
| 중간 | `md` | 32 × 32 | `size-control` | 줄 도구 막대 · 첨부 파일 행동 · 목록 `⋯` · 이모지 탭 |
| 기본 | `default` | 34 × 34 | `size-icon-button` | 보내기 원 · 대화 머리 · 라이트박스 · 대화 상자 닫기(DS-05 `Button size="icon"`) |

### 종류

단추 규격의 네 종류만 두고 옛 이름 `outline`은 들이지 않는다. 기본값은 조용한(`ghost`)이다.

| 종류 | 코드 이름 | 채움 · 글자 | 쓰는 자리 |
|---|---|---|---|
| 조용한(기본) | `ghost` | 채움 없음 · `--ink` | 툴바 · 줄 끝 행동 · 닫기 |
| 주 | `default` | 잉크 채움 `--primary` · `--on-primary` | 보내기처럼 그 자리의 유일한 주 아이콘 행동 |
| 보조 | `secondary` | `--control-fill` + `control-edge` · `--ink` | 바닥과 구분이 필요한 보조 아이콘 |
| 위험 | `destructive` | `--danger-fill` · `--on-danger-fill` | 파괴를 즉시 확정하는 아이콘 행동 |

### 상태

DS-05 단추 규격의 여섯 상태(쉼 · 올림 · 눌림 · 초점 · 잠김 · 진행 중)와 같다. `busy`일 때는 글리프 자리를 `Loader2`(`spinner-busy`, `aria-hidden="true"`)가 대신하고, `aria-busy="true"` · `aria-disabled="true"`가 서며, `disabled`가 아니라서 초점은 남고 누름 · 폼 제출 · 바깥 클릭은 0회다. `aria-disabled="true"`가 함께 서므로 진행 중에는 보조 기술이 접근 이름 뒤에 「사용할 수 없음」 상태를 함께 낭독한다.

### 필수 이름과 툴팁

- **접근 이름(`label: string`)은 타입으로 필수다.** `label` 없이 `<IconButton>`을 쓰거나 `aria-label`을 대신 넘기면 typecheck가 실패한다. 빈 문자열 · 공백만 넘기면 개발 모드에서 경고하고, 넘겨받은 속성(`...props`)이 `aria-label`을 덮지 못하게 `label`을 뒤에 세운다.
- **네이티브 `title`은 타입으로 막는다(`title?: never`).** 눈으로 보는 이름은 공용 `Tooltip`이 진다(README §2.9, #5779).
- `tooltip`을 생략하면 `label`을 그대로 툴팁에 띄운다. 낭독 이름에 파일 이름 등을 덧붙이고 툴팁만 짧은 동사로 둘 때만 `tooltip` 문자열을 따로 넘긴다.
- `DropdownMenuTrigger asChild` · `PopoverTrigger asChild`처럼 툴팁이 트리거 바깥을 감싸야 하는 자리(README §2.9)에서는 바깥에 `<Tooltip>`을 두고 안쪽 `IconButton`에 `tooltip={false}`를 준다.

### 견본과 시험

- 견본: 웹 `#/design` 갤러리의 「IconButton 크기 × 상태」(크기 4 × 상태 6 = 24칸)와 종류 4 · 열린 툴팁 줄.
- 시험: `iconButtonSpec.test.tsx`(문서 표 ↔ 코드 이름, `label` 타입 필수 계약, 툴팁 · `busy` · `tooltip={false}`), `iconButton.browser.test.ts`(크기 · 자리 이동 0px · 키보드 초점 고리 실측), `iconButtonTitle.test.ts`, `gallery.test.tsx`, `handBuiltResidue.test.ts`, `designSystem.test.ts`, `controlBorders.test.ts`, `pressLedger.test.ts`, `focusRing.test.ts`.

## 업데이트 단추 — 웹 규격 ([#6083](https://github.com/yeomyeonggeori/oort/issues/6083) · [#8126](https://github.com/yeomyeonggeori/oort/issues/8126))

> 2026-12-26 확정 시안(접은 메뉴 · 업데이트, 물음 ③ C). 앞 모양 「알림 알약」(2026-11-20 시안 장면 3)을 바꾼다. 서는 곳은 셋이다 — 펼친 사이드바의 프로필 바로 위 · 접은 레일의 내 얼굴 바로 위 · 설정 목록 바닥(`features/updates/UpdateButton.tsx`).

새 판이 있는 동안만 서는 단추 하나다. 다른 자리에 점이나 띠를 더하지 않는다. 앞 모양은 프로필 줄 **안**에 서서 내 이름을 밀어냈다(97이 필요한 이름이 40만 보였다). 지금은 그 줄 위에 쌓이므로 뜨고 져도 내 이름과 얼굴의 자리가 그대로다. 값은 `tokens.css`의 `update-entry` · `update-fill`이다.

| 항목 | 펼침(`row`) | 접음(`rail`) |
|---|---|---|
| 크기 · 반경 | 「찾거나 시키기」 칸과 같은 폭 × 36 · 12 | 44 × 36 · 12 |
| 면 | `glass` + rest 그림자. 가리키면 `--surface` | 같다 |
| 속 | 그림 18(`--signal-text`) + 사이 10 + 낱말 14 굵기 500(`--ink`). 퍼센트는 줄 끝에 12(`--ink-muted`) | 하나만 선다: 그림 18, 받는 중이면 퍼센트 11 굵기 600(`--ink`) |
| 차오르는 면 | 왼쪽부터 받은 만큼 `--signal-soft`. 길이가 데이터라 `<progress>`의 `value` · `max`가 그린다(CSP) | 같다 |
| 대비(새벽하늘 기본색에서 잰 값. 차오른 면 위, 밝게 · 어둡게) | 낱말 15.19 · 12.93, 퍼센트 5.66 · 6.07, 그림 5.29 · 6.98. 차오른 면과 빈 면은 1.12라 양은 퍼센트가 말한다 | 퍼센트가 낱말과 같은 색이라 15.19 · 12.93 |
| 카드 | 단추 위 16, 왼쪽 끝을 맞춘다 | 단추 오른쪽 10, 아래 끝을 맞추되 입력창보다 위 |

| 상태 | 그림 | 낱말(펼침) | 접음 |
|---|---|---|---|
| 새 판 있음 · 설치 실패 | `ArrowDownToLine` | 업데이트 | 그림 |
| 받는 중 | `ArrowDownToLine` | 받는 중, 줄 끝에 「42%」 | 「42%」 |
| 받는 중(길이를 모름) | `Loader2` + `spinner-busy` | 받는 중 | 그림 |
| 다시 시작 대기 | `RefreshCw` | 다시 시작 | 그림 |

접은 칸에는 글이 없으므로 낭독 이름이 늘 상태까지 말한다(「업데이트. 받는 중 42%」). 눈으로는 공용 툴팁이 같은 말을 하고(펼침은 위, 접음은 오른쪽), 카드가 열려 있는 동안에는 뜨지 않는다. 받는 중에도 단추는 눌린다(닫은 카드를 다시 연다). 그래서 단추의 「진행 중」(`busy`)은 쓰지 않는다 — `busy`는 누름을 막는다. 다시 시작 대기의 단추도 카드를 열 뿐이고 앱을 바로 다시 시작하지 않는다.

### 누르면 서는 카드

> 2026-12-28 확정 시안 A 「창 하나로」. 앞에서는 받는 중(높이 222)과 다시 시작 물음(118)이 서로 다른 카드였다. 지금은 카드 하나가 **받는 중부터 다시 시작까지 같은 자리 · 같은 높이**로 서고, 아래 두 단추의 글과 색만 바뀐다. 값은 `tokens.css`의 `update-card`다.

| 항목 | 값 |
|---|---|
| 폭 | 펼침 242(업데이트 줄의 양 끝 = `--w-sidebar-list` − 26), 접음 272. 반경 20 · 안쪽 16 · `shadow-lg` |
| 머리 | 이 맥에서 고른 앱 아이콘 40 + 사이 12 + 「새 버전 {version}」 15/22 굵기 700, 그 아래 한 줄 12/18(`--ink-muted`) |
| 끊길 일이 있을 때 | 같은 한 줄이 「터미널 2개가 멈춰요」로 바뀐다: `--warn` + `SquareTerminal` 14. 갈래가 섞이면 「하던 일 3개가 멈춰요」. 늘 한 줄에 드는 문장이다(`model.ts` `cardStopLine`) |
| 바뀐 점 | 세 줄까지, 13/20, 그림 16(`--icon`) + 사이 10. 긴 줄은 두 줄까지 접힌다. 피드가 고른 그림(`CARD_CHANGE_ICONS`), 없으면 새로 생긴 것은 `Sparkles` · 고친 것은 `Check`. 그 아래 「전체 보기」 12 |
| 왼쪽 단추 | 보조. 받는 중 「닫기」, 다 받으면 「나중에」. 폭은 둘 가운데 긴 글에 맞춰 그대로다 |
| 오른쪽 단추 | 나머지 폭을 다 쓴다. 높이 36. 「받는 중 42%」(`--surface-muted` 위로 `--signal-soft`가 왼쪽부터 차오름, `aria-disabled`) → 「다시 시작」(`--primary`, `--motion-standard`) |

크기를 모르면 「받는 중」만 쓰고 옅은 면 한 조각이 흐른다. 바뀐 점이 없으면 목록과 「전체 보기」 없이 낮은 카드다(그래도 받는 중부터 다시 시작까지 높이는 같다). 못 받음 · 확인 중 · 최신은 같은 카드에 그 문장과 「닫기 · 다시 확인」이다. 위로 자리가 모자라면 바뀐 점만 스스로 밀리고 머리와 두 단추는 남는다.

같은 자리의 단추가 「다시 시작」이 되므로 그 순간의 누름과 초점은 다시 시작이 되지 않는다: 바뀐 뒤 0.4초 안의 누름은 버리고, 그 단추에 있던 초점은 카드 틀로 옮기며, Tab은 「받는 중」에 서지 않는다. 다 받았다는 말은 보이지 않는 한 줄이 낭독에 전한다. 시험은 `railCard.browser.test.ts`(열린 카드 하나를 끝까지 걷게 하며 카드와 두 단추의 상자를 잰다)와 `UpdateButton.test.tsx`다.

## 밑줄 탭 — 웹 규격 ([#6488](https://github.com/yeomyeonggeori/oort/issues/6488))

> 시안 10 H1 · ADR-0198 증보 3(AI 화면 한 줄 탭). 부품은 `clients/web/src/design/ui/underline-tabs.tsx`의 `UnderlineTabs` 하나다(데스크탑은 같은 번들). 주소가 바뀌는 관리 화면의 구획을 링크(`<nav>` + `<Link>`) 한 줄로 여는 부품이다. 알약 꼴(완전 둥근 모서리 + 면 채움)이나 단추 · 칩 클래스를 쓰지 않는다.

### 치수와 모양

| 항목 | 값 | 부품에서 |
|---|---|---|
| 탭 높이 | 36 (`--spacing-tab`), 손가락 기기(`hover: none` · `pointer: coarse`)에서는 44 이상(`--tap-target`) | `underline-tab-height` |
| 좌우 안쪽 여백 | 12 | `px-3` |
| 글자 | 14 (`--text-label`), 굵기 500 / 고른 탭 600 | `text-label font-medium` / `font-semibold` |
| 밑줄 | 고른 탭 아래 잉크 2px(`--ink`) / 고르지 않은 탭 0px(아래 여백 2px로 글자 세로 중심 유지) | `border-b-2 border-ink pb-0` / `border-b-0 pb-marker` |
| 올림 · 눌림 | 배경 없음(#8127). 올리면 잉크 글자 + 글자 폭의 옅은 밑줄(잉크 32%, 2px), 누르면 그 밑줄이 잉크. 고른 탭에는 서지 않는다 | `underline-tab-hint` |
| 초점 | 키보드 초점에서만(`:focus-visible`) 2px 안쪽 고리(밝게 · 어둡게 3:1 이상) | `focus-visible:focus-ring` |
| 챙길 것 점 | 지름 6 × 6(`--spacing-tab-dot`), 신호색 원(`bg-signal`). 눈에만 보이지 않게 `sr-only` 낭독 이름을 함께 둔다(점을 끄면 이름에서도 빠짐) | `attention` · `attentionLabel` |
| 줄 끝 칸 | 구분선(`w-px bg-line`) 뒤에 `lucide-react` 아이콘(`size-4`)과 함께 서는 탭 하나(개인 전용 영역을 자리로 구분) | `trailing` |
| 좁은 폭 | 탭이 한 줄에 다 들어가지 않으면 줄바꿈하지 않고 탭 줄(`underline-tab-strip`, `data-scroll-x`)만 가로로 민다. 넘침 신호는 넘치는 쪽 가장자리의 **흐림 띠 + 꾸밈 갈매기**(`ChevronLeft`/`ChevronRight`, 16px `w-4`, `text-ink-muted`, `aria-hidden`, 넘칠 때만 표시)다. 갈매기 16px 구획(`--strip-chevron: --spacing-4`)은 마스크를 완전 투명하게 비워 뒤로 잘린 글자 조각이 비치지 않게 하고, 갈매기 자체는 `pointer-events-auto` · `touch-pan-y` · `cursor-default`로 탭의 눌림 영역 밖에 두어 눌러도 밑의 탭으로 이동하지 않되, 갈매기 위에서 시작한 가로 · 세로 휠과 손가락 가로 밀기는 탭 줄을 움직인다. 흐림 폭 토큰 `--strip-fade`는 탭 줄 `24px`(`--spacing-6`, 16px 투명 구획 + 8px 흐림) · 첨부 줄(`tray-strip`) `16px`(`--spacing-4`) 두 값을 쓰며, 글꼴 · 글자 크기에 따라 「챙길 것」 점이 흐림 띠(16~24px)에 걸리면 해당 쪽만 `data-fade-tight`로 흐림을 `--strip-chevron`(16px)까지 한 단계 물려 점이 옅어지지 않게 한다. 고른 탭(처음 그릴 때 · 선택 변경 · 흐림 밑에 들어간 이미 고른 탭을 다시 누를 때)과 키보드 초점 탭(`:focus-visible`)은 흐림 · 갈매기 밖까지 통째로 보이게 즉시 밀고(마우스 · 터치 누름 시점에는 밀지 않아 첫 클릭이 유지됨), 넘친 상태에서는 세로 휠로 가로 이동한다(넘치지 않거나 끝에서는 페이지 스크롤 그대로) | `flex-nowrap underline-tab-strip` · `data-scroll-x` · `data-fade` · `data-fade-tight` · `data-underline-tab-overflow` · `useStripWheel` |

### 접근성

- 고른 탭은 정확히 하나이고 `aria-current="page"`가 그 탭에만 선다.
- 링크 목록이므로 `Tab`으로 탭마다 차례로 닿고, 키보드 초점 고리가 안쪽에 선다.

### 견본과 시험

- 견본: 웹 `#/design` 갤러리의 `UnderlineTabs`(고른 탭 · 올린 탭 · 점이 선 탭 · 줄 끝 탭 · 좁은 폭 580 · 320).
- 시험: `underlineTabs.test.tsx`(고른 탭 분기 · 점 낭독 이름 · 알약 금지 · 컴파일 CSS · 대비 · 장부 대조), `underline-tabs.browser.test.ts`(실제 엔진 계산 값 · 폭 580/320 · Tab 초점 대비 · 손가락 44px), `gallery.test.tsx`, `designSystem.test.ts`, `controlBorders.test.ts`, `pressLedger.test.ts`, `focusRing.test.ts`.
## 달력과 시각 고르기 — 웹 규격 ([#6492](https://github.com/yeomyeonggeori/oort/issues/6492))

> 시안 7 D7(확정 답 A-1130-37). 부품은 `clients/web/src/design/ui/calendar.tsx`의 `Calendar` · `TimePicker`이고, 달력 셈은 코어 `packages/momo-core/src/lib/calendar.ts`에 둔다(새 의존 0). 예약 대화 상자(`ScheduleDialog`)가 먼저 쓰며, 알림 다시 받기 · 일시 중지 · 상태 만료 대화 상자도 같은 부품을 쓴다.

| 항목 | 값 | 이름 |
|---|---|---|
| 대화 상자 폭 · 안쪽 여백 | 폭 560 · 안쪽 24 (예약 · 알림 다시 받기 · 일시 중지 · 상태 만료 네 상자 공통, #6587) | `max-w-pane-calendar` (`--spacing-pane-calendar`) · `p-6` |
| 달력 격자 · 날 칸 | 테두리 없는 7 × 36(252) 격자 · 36 × 36 원형 · 앞뒤 달 고를 수 있는 날은 옅은 글자(밝게·어둡게 3:1 이상) · 머리는 달 이름 왼쪽 + 화살표 둘 오른쪽 | `size-calendar-day` (`--spacing-calendar-day`) · `rounded-full` · `text-ink-muted` |
| 오늘 표시 | 1개 — 날 칸 안쪽 1px 테두리 + `aria-current="date"` (오늘이 고른 날이면 잉크 채움이 이김) | `inset-ring inset-ring-line-strong` (`--line-strong`) |
| 고른 날 | 1개 — 잉크 채움 + `aria-selected="true"` | `bg-primary text-on-primary font-semibold` · `focus-ring-on-primary` |
| 빠른 시각 칩 | 쉼은 보조 채움, 고른 칩은 잉크 채움 | `Button size="sm"` `variant="secondary"` / `"default"` (`bg-primary text-on-primary`) |
| 시각 칸 · 30분 목록 | `Input`(보이는 꼴은 화면 언어 시각, 초점 때도 보이는 표기 유지 · 전체 선택 · 12시간 표기 입력(`HHMM`/`HH:MM`도 받음) · 칸을 떠날 때 오류 · 오른쪽 시계 아이콘) + 30분 `listbox` 높이 220 | `h-field` · `Clock` · `h-calendar-list` (`--spacing-calendar-list`) |
| 범위 밖 · 오류 | 범위 밖은 흐림(`disabled:text-ink-muted disabled:opacity-50`) · 선택 불가, 오류 시 틀린 칸 위험 테두리(달력은 안쪽 여백 `p-2`로 가장자리 원과 분리) | `minAtMs` · `maxAtMs` · `invalid` |
| 달 · 요일 · 시각 글자 | 기기 언어 `Intl.DateTimeFormat`(손으로 적은 달 · 요일 0) | `formatCalendarMonthHeading` · `formatCalendarWeekdays` · `formatCalendarTimeSlot` |

- **키보드**: 격자(`role="grid"`)는 로빙 탭인덱스로 고른 날 1칸만 `tabIndex=0`이다. `← → ↑ ↓` · `PageUp` / `PageDown` · `Home` / `End`로 이동하고, `Tab`으로 시각 칸(`TimePicker`) → 「취소」 → 「예약하기」로 넘어간다. 30분 목록 틀(`role="listbox"`)과 항목 모두 `tabIndex=-1`(시각 칸의 `↑`/`↓` 또는 포인터 선택)이라 실제 브라우저(Chromium · WebKit)에서도 목록이 탭 정지점이 되지 않는다.
- **좁은 창 · 낮은 창**: 폭 720에서 가로 넘침 0, 높이 600에서는 대화 상자 안 본문만 스크롤되고(열릴 때 본문 `scrollTop=0`, 30분 목록 안에서만 고른 줄을 가운데쯤으로 굴림) 발치 단추가 가려지지 않는다.

## 고르개 — 웹 규격 ([#6590](https://github.com/yeomyeonggeori/oort/issues/6590))

> 시안 10 H3(확정 답 A-1207-04) · 시안 10b H11(선택 표식, 확정 답 A-1201-44). 부품은 `clients/web/src/design/ui/listbox-select.tsx`의 `ListboxSelect` 하나다(데스크탑은 같은 번들). 브라우저 기본 `<select>`(`ui/select.tsx`)와 메뉴(`DropdownMenu` · `ContextMenu`)는 이 절의 범위 밖이다.

### 치수와 모양

| 항목 | 값 | 부품에서 |
|---|---|---|
| 기본 단추(`field`) | 높이 36(`h-field`, 600 미만 `tap-target` 44) · 모서리 14(`rounded-lg`) · 테두리 1px `--line-strong` · 좌우 안쪽 여백 **12 · 12**(`px-3`) · 글자 14(`text-label`) · 틈 8(`gap-2`) | `variant="field"`(기본) · `px-3` |
| 줄 안 단추(`inline`) | 높이 32(`h-control`, 600 미만 `tap-target` 44) · 모서리 10(`rounded-md`) · 테두리 0 · 좌우 안쪽 8(`px-2`) · 글자 14 굵게(`font-semibold`) · 틈 4(`gap-1`) | `variant="inline"` |
| 화살표(`ChevronDown`) | 16 × 16(`size-4`) · `--ink-muted` · **열려도 회전 0**(`transform: none`, 아래 그대로) | `data-listbox-chevron` |
| 열림 표식 | 화살표를 돌리지 않는 대신 단추 `aria-expanded="true"`(`data-state="open"`, 단추 배경 투명 그대로)와 단추에서 4px(`sideOffset=4`) 떨어져 뜨는 목록 판(면 `--surface-raised` · 테두리 1px `--line` · 그림자 `shadow-lg`, 초점은 `role="listbox"`로 이동)으로 열림을 알린다 | `aria-expanded="true"` · `PopoverContent` |
| 열린 목록 판 | 면 `--surface-raised` · 테두리 1px `--line` · 그림자 `shadow-lg` · 모서리 14(`rounded-lg`) · 안쪽 4(`p-1`) · 열림 240ms / 닫힘 180ms(`POPOVER_MOTION`, README §2.18 D9 그대로) | `PopoverContent` |
| 목록 폭 | **바닥 240(`--spacing-select-list-min`) · 천장 360(`--spacing-select-list-max`)**. 단추 폭과 항목 내용에 맞춰 자라고, 좁은 창에서는 가용 폭(`--radix-popover-content-available-width`) 안에서 멈춘다 | `w-max listbox-panel-width` |
| 선택지 줄 | 최소 높이 32(`min-h-control`, 600 미만 `tap-target` 44) · 안쪽 `px-2 py-1` · 모서리 10(`rounded-md`) · 올림/활성 `--surface-hover` · 눌림 `--surface-pressed` · 긴 영문 id 칸 안 줄바꿈(`[overflow-wrap:anywhere]`) | `role="option"` |
| 선택 표식 | 고른 줄 오른쪽 끝 `Check` 16 × 16(`size-4 shrink-0`, `aria-hidden="true"`, 시안 10b H11) | `aria-selected="true"` |
| 묶음 머리 | 연속한 같은 `option.group`을 `role="group"` + `aria-labelledby`로 묶고 머리를 한 번만 세운다. 글자 12 중간(`text-meta font-medium text-ink-muted`) · 안쪽 `px-2 py-1` · 묶음 사이 1px `bg-line` 구분선. 닫힌 단추에서는 `hint`가 없을 때 `라벨 · 묶음`으로 함께 읽힌다 | `option.group` · `data-listbox-group-header` |
| 읽기 전용 상태 | **테두리 0 · 화살표 0 · 단추 0 · 밑줄 단추 0**. 현재 값(또는 안내 문구)만 줄 높이에 맞춰 보여 준다. `role="textbox"` · `aria-readonly="true"` · `tabIndex=0` · `focus-visible:focus-ring`으로 키보드 초점을 받고(잘린 값의 공용 `Tooltip`이 초점에서도 뜸) 화면 낭독기에 이름과 「못 고침」 상태를 말한다. 클릭 · 키보드로 열리지 않는다 | `readOnly` · `data-readonly="true"` · `role="textbox"` · `aria-readonly="true"` |
| 잠김 상태 | `disabled` · `aria-disabled`: 흐림 50%, 클릭 · 키보드로 열리지 않음. 열린 채 잠기면 즉시 닫힘 | `disabled` · `aria-disabled` |

### 키보드 계약

- 단추(`role="combobox"`, `aria-haspopup="listbox"`): `↓` · `↑` · `Enter` · `Space`로 열고, 열리면 초점은 `role="listbox"`로 이동하며 활성 항목은 `aria-activedescendant`로 말한다.
- 목록(`role="listbox"`): `↑` · `↓`(끝에서 멈춤), `Home` · `End`, 글자 키(500ms 접두사 타이프어헤드 · 같은 글자 반복 순환), `Enter` · `Space` 선택, `Esc` 닫기, `Tab` 닫고 흐름 잇기. 닫히면 초점은 단추로 돌아온다.
- **묶음 머리와 비활성 항목 건너뛰기**: 묶음 머리는 `role="option"`이 아니며 고를 수 없다. `↑` · `↓` · `Home` · `End` · 글자 키 · 클릭 모두 묶음 머리와 비활성(`disabled`) 항목을 건너뛴다.

### 첫 적용 자리(모델 고르개) · 견본 · 시험

- 모델 고르개(`features/settings/CohostedModelSection.tsx`): 공급자(`Anthropic` · `OpenAI Codex` 등)를 `option.group`으로 묶어 목록에서 공급자 이름 반복을 없애고, 모델 이름표(`modelPickerLabel`)를 한 꼴로 정리한다. 「전체 보기 / 추천만 보기」 단추는 밑줄 없이 공용 `Button`(`size="sm"`, `press` 눌림, 쉼 `ghost` · 고른 상태 `aria-pressed="true"` `secondary`)으로 그린다.
- 기본 AI 표(`features/settings/AiDefaultsTable.tsx`): 고를 수 없는 칸(`ReadOnlyBox`)을 공용 `<ListboxSelect readOnly />`로 그려 점선 테두리를 걷는다(테두리 0).
- 견본: 웹 `#/design` 갤러리의 `ListboxSelect`(상태 행)와 `ListboxSelectGallery`(공급자 묶음 · 줄 안 · 읽기 전용 값 · 읽기 전용 안내).
- 시험: `ListboxSelect.test.tsx`(오른쪽 안쪽 12 · 회전 0 · 폭 240~360 · 묶음 머리 건너뛰기/변조 감시 · 읽기 전용 테두리 0/밑줄 0 · 장부/7개 언어 대조), `listbox-select.browser.test.ts`(실제 브라우저 계산값 · 키보드 계약), `CohostedModelSection.test.tsx`, `AiDefaultsTable.test.tsx`, `gallery.test.tsx`, `designSystem.test.ts`, `controlBorders.test.ts`.

## 관리 화면 — 웹 규격 (시안 10 H9, [#6625](https://github.com/yeomyeonggeori/oort/issues/6625))

> 시안 10 H9 · H2(확정 답 A-1207-04). AI 화면과 관리 화면이 함께 쓰는 바탕 · 머리 · 카드 머리 · 상태 칩 · 안내 띠 · 권한 표시 · 구획 카드 · 줄 · 빈 상태의 정본 표다. 기존 화면은 건드리지 않고 AI 개요부터 이 부품으로 옮긴다.

### 바탕 · 머리와 구획

| 자리 | 값 | 부품 · 유틸 |
|---|---|---|
| 본문 바탕 · 여백 · 폭 | 바탕 `--ground`(#8107, README §2.2), 본문 안쪽 20(`p-admin-body`), 카드 사이 16(`gap-4`), 본문 폭 천장 960(`max-w-admin-max`) | `tokens.css` (`--spacing-admin-body` · `--spacing-admin-max`) |
| 관리 화면 머리 | 면 `--pane`, 아래 가장자리 그림자(`--head-edge`, 아래 가는 선 0px, 고대비에서만 3:1 선), 안쪽 위 12 / 좌우 20, 제목 17 / 600(`text-title font-semibold`), 제목 줄 높이 32(`min-h-control`), 제목 줄과 탭 줄 사이 6(`gap-admin-head-gap`), 오른쪽 끝 주 단추 하나(`Button size="sm"`, 높이 32) | `admin-head-edge` · `UnderlineTabs` (`ui/underline-tabs.tsx`) · `Button` (`ui/button.tsx`) |
| 구획 카드 | 모서리 20(`rounded-2xl`), 면 `--surface`(`--surface-raised`), 작은 그림자(`shadow-sm`), 안쪽 14(`p-card`), 안 사이 10(`gap-admin-card-gap`), 설명 14 흐림(`text-label text-ink-muted`). 두 칸 격자(`gap-4`), 좁은 창(900)에서는 한 칸 | `Card` (`ui/card.tsx`) |
| 줄 · 빈 상태 | 줄 높이 바닥 52 · 좌우 14(`ListRow` / `StaticListRow`), 빈 상태 아이콘 칸 44 · 위아래 28(`EmptyInvite`) | `ListRow` (`ui/list-row.tsx`) · `EmptyInvite` (`features/common/States.tsx`) |

### 관리 화면 부품 넷

| 부품 | 파일 | 치수와 모양 | 뜻 · 낱말 |
|---|---|---|---|
| 카드 머리 | `clients/web/src/design/ui/card-head.tsx` (`CardHead`) | 아이콘 칸 36 × 36(`size-admin-tile`, 모서리 10 `rounded-md`, 면 `--surface-muted`, 개인/에이전트 강조는 `--agent-soft`) · 칸과 이름 사이 8(`gap-2`) · 이름 15 / 600(`text-body font-semibold`) · 수 칩(`StatusChip`) · 오른쪽 끝 권한 표시나 단추 하나(`trailing`) | 구획 카드의 첫 줄. 아이콘은 `lucide-react` 16px 정적 import만 |
| 상태 칩 | `clients/web/src/design/ui/status-chip.tsx` (`StatusChip`, `features/common/chip.ts` 재수출) | 높이 20(`min-h-admin-chip`) · 좌우 안쪽 8(`px-2`) · 모서리 10(`rounded-md`) · 글자 12 / 500(`text-meta font-medium`) · 테두리 없음 | 다섯 뜻: `ok`(좋음, `--ok-soft`/`--ok`) · `warn`(챙길 것, `--warn-soft`/`--warn`) · `neutral`(보통, `--muted-soft`/`--ink-muted`) · `agent`(나만/에이전트, `--agent-soft`/`--agent`) · `danger`(위험, `--danger-soft`/`--danger`). 색만이 아니라 낱말로도 뜻이 읽힌다. 기존 타임라인·워크스트림의 `CHIP_CLASS`(모서리 6 `rounded-sm` · 좌우 8 · 위아래 1 · 글자 11/500)는 기존 화면 시각 유지용으로 남기고 `chipVessel.test.ts`가 계속 지킨다 |
| 안내 띠 | `clients/web/src/features/common/States.tsx` (`InlineBanner variant="band"`) | 모서리 14(`rounded-lg`) · 안쪽 10 × 12(`py-admin-band-y px-3`) · 아이콘 16(`size-4`) · 글 14(`text-label`) + 보조 글 12 흐림(`detail`, `text-meta text-ink-muted`) · 테두리 없음 · 오른쪽 끝 행동 하나(`Button variant="secondary" size="sm"`) | `tone="warn"`(챙길 것, `--warn-soft`, 아이콘 `--warn`) · `tone="neutral"`(알림, `--surface-muted`, 아이콘 `--ink-muted`). 기본 `variant="bar"`는 기존 판 폭 띠 그대로 |
| 권한 표시 | `clients/web/src/design/ui/permission-indicator.tsx` (`PermissionIndicator`) | 자물쇠 12(`Lock size-3`) + 글 12 흐림(`text-meta text-ink-muted`) | `scope` 열거형으로 두 낱말만 허용하고 섞지 않는다: `operator`(「운영자만 바꿔요」 — 서버 몫: 키 · Hermes · 팀의 기본 AI) / `workspaceAdmin`(「소유자·관리자만 바꿔요」 — 워크스페이스 몫: 에이전트 만들기 · 외부 연결 · 팀 기억 스위치). **못 바꾸는 사람에게만 선다**: 부르는 쪽이 서버의 답을 `canChange`로 넘기고, `true` 와 `null`(아직 모름)에는 아무것도 그리지 않는다(#8092) |

### 견본과 시험

- 견본: 웹 `#/design` 갤러리의 `AdminComponentsGallery`(`clients/web/src/design/Gallery.tsx` — `CardHead` · `StatusChip` 5톤 · `InlineBanner variant="band"` 챙길 것/알림 · `PermissionIndicator` 2종).
- 시험: `clients/web/src/design/adminComponents.test.tsx`(부품 규격 · 컴파일 CSS · 장부 · 7개 언어 사전 키), `clients/web/src/features/aiHub/aiHubOverview.browser.test.ts`(실제 브라우저 계산 값 · 운영자/멤버 403 경계 · 900 폭 · 영어 900 폭 · 갤러리 실측), `clients/web/src/design/chipVessel.test.ts`(기존 칩 그릇), `clients/web/src/design/gallery.test.tsx`, `clients/web/src/design/designSystem.test.ts`, `clients/web/src/design/ui/controlBorders.test.ts`.

## 대화 옆 터미널 — 데스크탑 규격 ([#8091](https://github.com/yeomyeonggeori/oort/issues/8091))

> ADR-0190 증보 2026-12-25(글꼴과 칸은 2026-12-26). 부품은 `clients/web/src/features/workbench/local/`의 `DockFrame`(판과 머리) · `DockTabs`(탭 · 세션 목록) · `DockPanes`(나눈 칸) · `DockPill`(창 머리의 알약), 값은 `dock.css` · `terminal.css` · `terminalFont.ts`(칸의 크기)다. 데스크탑에만 선다.

| 항목 | 값 |
|---|---|
| 판 | 본문 판과 같은 판이다: 둥글기 18 · 틈 8 · 바탕 `--pane`. 머리와 터미널에 따로 바탕도 선도 없다 |
| 머리 | 높이 38. 단추는 `IconButton` `xs`(26, 그림 15 · 굵기 1.5), 그림색은 `--ink-muted` 78%, 올리거나 열려 있으면 `--ink` |
| 탭 | 높이 26 · 글자 13. 보이는 세션만 `--ink` 600이고 나머지는 `--ink-muted`다. 밑줄과 채움이 없다: 링크로 화면을 옮기는 `UnderlineTabs`와 다른 일이다. 답을 기다리는 세션에 신호색 점 7 |
| 자리가 모자란 탭 줄 | 지금 탭만 이름을 보이고 나머지는 그림과 점만 남는다. 그림만 남은 탭에는 ×가 없고, 이름은 풍선과 ⌄ 목록에 있다 |
| 도구의 그림 | 받아 둔 공식 표식이 있으면 그것, 없으면 이름의 첫 글자(15 상자, 잉크 12%). 글자로 된 표식은 고르지 않은 탭에서도 옅게 하지 않는다(대비 4.5) |
| 탭의 풍선 | 접근성 이름과 같은 조각을 「 · 」로 잇는다: 이름 · 폴더 · 상태의 낱말 · 무엇을 기다리는지(또는 누가 알렸는지) · 에이전트 레인 · 공유 |
| 알림 한 줄 | 머리 아래 터미널에 겹쳐 선다. 3초 뒤나 글을 칠 때 거둔다. 뜻과 다르게 된 말(고른 계정 대신 셸 · 공유를 끄지 못함)은 글을 치거나 닫을 때까지, 저장 실패는 ×로 닫을 때까지 선다 |
| 나눈 칸 | 칸 사이 6 · 둥글기 12 · 바탕은 판에 잉크 4%(지금 칸 6%). 칸마다 30 높이의 이름 줄(그림 · 이름 · 폴더). 나누지 않으면 이름 줄이 없다 |
| 답을 기다림 | 신호색 테두리 1.5. 나눴으면 그 칸에만, 아니면 판 전체에 |
| 창 머리의 알약 | 높이 26, 사이드바 위 빈 줄의 오른쪽 끝(사이드바를 접으면 접기 단추 옆). 「응답 필요」는 신호색 점과 옅은 신호색 바탕, 「실행 중 N」은 숨 쉬는 점(2.4s, 움직임 줄이기에서는 멈춤). 「응답 필요」에 수를 적지 않는다 |
| 글 | 앱에 담은 D2Coding 15(`--text-body`). 칸은 어떤 글꼴이든 7.5 × 21이고 글자 크기 설정의 배율을 따른다. 한글 한 글자가 두 칸을 채우고, 상자 그림은 줄마다 이어진다. 설정에서 고정폭 글꼴을 고르면 그 글꼴이 먼저다. 흐린 글자까지 대비 4.5 이상 |

- 뜨는 목록 셋(⌄ · 「+」 · 알약)은 앱의 공용 메뉴(줄 32 · 둥글기 14)다.
- 견본: 웹 `#/design/local-terminal`(주소 값 `place` · `sessions` · `show` · `tools` · `work` · `wait` · `done` · `folder` · `closed`). 글꼴은 `scene=type`.
- 시험: `LocalTerminalDock.side.test.tsx` · `LocalTerminalDock.browser.test.ts` · `terminalFont.browser.test.ts` · `terminalFont.test.ts` · `DockPill.test.tsx` · `LocalTerminalPane.look.test.tsx` · `LocalTerminalPane.keep.test.tsx` · `AppTitlebar.shell.test.tsx` · `tokens.contrast.test.ts`.

## 웹 공용 부품 33개

`design/ui` 24파일과 `features/common` · `features/presence`의 9파일이다. 위 표의 어느 일에 드는지를 함께 적었다.

| # | 파일 | 일 |
|---|---|---|
| 1 | `design/ui/button.tsx` | 단추 |
| 2 | `design/ui/calendar.tsx` | 날짜 · 시각 |
| 3 | `design/ui/card.tsx` | 묶음 |
| 4 | `design/ui/card-head.tsx` | 묶음 · 머리 |
| 5 | `design/ui/confirm-dialog.tsx` | 대화 상자 · 시트 |
| 6 | `design/ui/context-menu.tsx` | 메뉴 |
| 7 | `design/ui/dialog.tsx` | 대화 상자 · 시트 |
| 8 | `design/ui/dropdown-menu.tsx` | 메뉴 |
| 9 | `design/ui/icon-button.tsx` | 아이콘 단추 |
| 10 | `design/ui/input.tsx` | 입력 |
| 11 | `design/ui/list-row.tsx` | 목록 줄 |
| 12 | `design/ui/listbox-select.tsx` | 고르개 |
| 13 | `design/ui/permission-indicator.tsx` | 묶음 |
| 14 | `design/ui/popover.tsx` | 툴팁 · 팝오버 |
| 15 | `design/ui/segmented-control.tsx` | 고르개 |
| 16 | `design/ui/select.tsx` | 고르개 |
| 17 | `design/ui/slider.tsx` | 고르개 |
| 18 | `design/ui/status-chip.tsx` | 칩 · 배지 |
| 19 | `design/ui/switch.tsx` | 고르개 |
| 20 | `design/ui/tooltip.tsx` | 툴팁 · 팝오버 |
| 21 | `design/ui/underline-tabs.tsx` | 탭 |
| 22 | `design/ui/radio-tile.tsx` | 고르개 |
| 23 | `design/ui/secret-input.tsx` | 입력 |
| 24 | `design/ui/state-word.tsx` | 칩 · 배지 |

| # | 파일 | 부품 | 일 |
|---|---|---|---|
| 25 | `features/common/States.tsx` | `Skeleton` · `InlineBanner` · `EmptyInvite` | 빈 · 로딩 · 오류 |
| 26 | `features/common/LoadFailureBox.tsx` | `LoadFailureBox` · `LoadFailureNote` · `LoadFailureLine` | 빈 · 로딩 · 오류 |
| 27 | `features/common/ConnectionBanner.tsx` | `ConnectionBanner` | 빈 · 로딩 · 오류 |
| 28 | `features/common/FilterTabs.tsx` | `FilterTabs` | 고르개 |
| 29 | `features/common/MemberAvatar.tsx` | `MemberAvatar` | 아바타 |
| 30 | `features/presence/AvatarStatus.tsx` | `AvatarStatus` | 아바타 |
| 31 | `features/common/LoadFailed.tsx` | `LoadFailed` | 빈 · 로딩 · 오류 |
| 32 | `features/common/NeedsReply.tsx` | `NeedsReply` | 칩 · 배지 |
| 33 | `features/common/DmAgentTag.tsx` | `DmAgentTag` | 칩 · 배지 |

이 밖에 `features/common/chip.ts`(`StatusChip` 재수출과 기존 화면용 기하 한 줄 `CHIP_CLASS`)와 `design/brand/ComettoLoader.tsx` · `ComettoMini.tsx`(로더)가 있다. 공용 부품이 **없는** 일은 여러 줄 입력 · 체크박스 · 작은 돌림 표시다.

## 판마다 들어온 부품과 값

승격마다 한 번([#8126](https://github.com/yeomyeonggeori/oort/issues/8126)) 그 판에 새로 생긴 것을 여기 적고, 같은 일을 하던 것은 합친다.

### v0.1.54

| 부품 | 파일 | 쓰는 일 | 비슷한 것과 가르기 |
|---|---|---|---|
| `GetAppDialog` | 웹 `features/getApp/`(값은 `getApp.css`) | 「앱 받기」 창([#8092](https://github.com/yeomyeonggeori/oort/issues/8092), 확정 시안 「가운데 창」). 컴퓨터는 맥 앱을 받고 두 걸음으로 바뀐다. 폰은 받는 법을 말한다. 계정 메뉴 · AI › 내 도구 · 주소 `#/get-app`이 같은 창을 연다(`openGetApp`) | 제목이 가운데인 창이라 화면의 한가운데 선다(폭 372). 글과 입력을 담는 창은 위에서 32에 서는 `Dialog` 그대로다. 앱 바깥(`GetAppHost`)에 한 번만 세우고 속은 처음 열 때 받는다 |

### v0.1.53

| 부품 | 파일 | 쓰는 일 | 비슷한 것과 가르기 |
|---|---|---|---|
| `QrCode` | 웹 `design/ui/qr-code.tsx` | QR 하나. 기기 연결 카드 둘과 초대 카드, 「앱 받기」 창이 같은 그리기를 쓴다. 화면이 설 때 따로 받는다(첫 묶음에 싣지 않는다) | 폰은 `features/invite/InviteQrCode.tsx`: 어두운 테마에서도 종이는 밝고, 앱을 떠나는 동안에는 그리지 않는다 |
| 초대 카드의 미리보기 · `--spacing-invite-card` | 웹 `features/settings/InviteCardPreview.tsx`, 폰 `features/invite/InviteCardPreview.tsx` | 받는 사람이 메신저에서 볼 카드를 보내기 전에 그대로 보여 준다. 그림과 말은 서버가 보내는 것과 같다(코어 `inviteCardPreview`) | 대화 안 링크 카드(`LinkCard`)는 받은 글에 서는 것이고 누르면 열린다. 이것은 누르지 않는다 |

### v0.1.52

값과 규칙이 다른 문서에 있는 것은 그곳을 가리키기만 한다.

| 부품 | 파일 | 쓰는 일 | 비슷한 것과 가르기 |
|---|---|---|---|
| 떠 있는 유리 머리 · 입력칸 | 웹 `tokens.css`의 `channel-head*` · `composer-card` · `talk-*`, `features/chat/ComposerCard.tsx`, 머리의 얼굴 · 표시 · 한 마디는 `features/chat/ChannelHead.tsx` | 대화가 머리와 입력칸 뒤로 지나간다. 규격은 README §2.9 · §2.18 | 재료는 `glass-clear` 하나다. 입력칸은 글을 쓰는 면이라 더 짙다(76% · 흐림 18). 입력칸은 말풍선 꼴의 대화와 한 칸이고 그 칸은 판 전체다(판의 끝에서 24, 얼굴 36). 폰 폭(600 아래)은 띠 그대로다 |
| `AppearanceSuggestCard` · 「되돌리기」 줄 | 웹 `features/chat/AppearanceSuggestCard.tsx`, `suggest-fold*` | 에이전트가 권한 모양을 그 자리에서 입어 보고 적용한다. 적용하면 한 줄(표시 16 · 「○○을 쓰고 있어요」 · 되돌리기)로 접힌다 | 단추 두 자리는 상태가 바뀌어도 같은 자리다: 조용한 쪽 왼쪽, 주 단추 오른쪽 끝. 접히지 않는 제안은 `SettingsOpenCard` 가족 |
| `AskRow` · `WorkArrivalRow` | 웹 `features/projects/Decisions.tsx` · `features/inbox/WorkArrivalRow.tsx`, 폰 `features/inbox/WorkConfirmRow.tsx` · `WorkArrivalRow.tsx` | 「처리할 일」의 한 줄: 확인할 차례 · 나에게 온 업무 | 얼굴 28 · 이름 15 굵기 650 · 말 13 · 꼬리표 오른쪽 위 · 단추 오른쪽 아래. 얼굴은 화면마다 다르다. 인박스 = 업무를 나에게 넘긴 쪽(온 업무는 맡기거나 되돌린 사람, 확인은 옮긴 사람이나 보고한 에이전트, 코어 `handedBy`). 업무 첫 화면 = 담당과 에이전트(쪽지를 넘긴 쪽, 없으면 지금 하는 쪽). 인박스의 얼굴은 읽는 동안 자리만 비워 두고 답한 뒤에도 남는다. 끝내 누군지 모를 때만 자리 없이 왼쪽 끝에서 시작한다. 폰의 확인 줄은 얼굴 대신 업무 타일이고 단추 둘이 글 아래 왼쪽에 선다(확정 시안) |
| 인박스의 에이전트가 든 대화 한 줄 | 코어 `features/inbox/agentTalks.ts`, 웹 `features/inbox/MailboxList.tsx`, 폰 `features/inbox/inboxRowModel.ts` | 에이전트가 앉은 DM은 답이 몇 개든 한 줄이다(#8126). 마지막 글을 말하고, 출처는 「DM」, 사람이 함께면 그 사람의 이름과 얼굴 뒤에 `DmAgentTag`. 웹의 알약은 안 읽은 글의 수다. 열면 그 대화의 읽은 자리가 마지막 글까지 간다 | 스레드의 답(「스레드 · DM」) · 채널의 답 · 승인 · 사람끼리의 DM은 접지 않는다 |
| 인박스의 들어온 에이전트 줄 | 웹 `features/inbox/MailboxList.tsx`(`ArrivalRow`) | 초대를 받고 들어온 에이전트. 메시지 줄과 같은 줄이고, 누르면 옆 칸이 아니라 그 채널로 간다 | 메시지가 아니라서 읽음 메뉴가 없다 |
| 화면 위 띠 | 웹 `features/hostedAgents/InviteReuseBand.tsx` = `InlineBanner`(`bar`) | 답하기 전에는 사라지지 않는 한 줄. 어느 화면 위에나 선다 | 단추가 있는 `InlineBanner`는 아이콘 · 글의 첫 줄 · 단추(32)의 가운데가 한 줄이고, 단추는 어느 바탕에서나 보조 단추 그대로다. 로그인 화면의 안내 줄만 그 화면의 단추(`onboarding-action-sm`)를 쓴다. 카드 안의 안내는 `variant="band"` |
| `ToolReport` | 웹 `features/workItems/ToolReport.tsx` | 「지금」 상자 안, 내 도구가 남긴 한 줄. 시각 · 앞서 남긴 줄 · 지우기는 쓴 본인에게만 | 단계를 넘기며 남긴 글은 「단계 기록」(`WorkDetail`) |
| `OpenRow` | 웹 `features/projects/OpenRow.tsx` | 줄을 통째로 여는 링크. 두 번 누름의 둘째는 받지 않는다 | 줄 안의 다른 단추는 이 위에 뜬다 |
| `QuickSwitcherProjects` | 웹 `app/QuickSwitcherProjects.tsx` | ⌘K의 프로젝트 줄 | 메시지 결과는 `QuickSwitcherMessages` |
| `AppIconCard` | 웹 `features/settings/appearance/AppIconCard.tsx` | 설정 › 모양의 「앱 아이콘」([#8158](https://github.com/yeomyeonggeori/oort/issues/8158), ADR-0240 D5). 하나를 누르면 이 맥의 Dock 아이콘이 바로 바뀐다. 저장 단추가 없다. 앱에 든 여섯 다음에 이 맥에서 만든 것(여섯까지), 끝에 「만들기」가 선다 | 맥 앱에서만, 창이 폰 폭이 아닐 때만 선다(`useAppIconCardOpen`). 그 밖에서는 건너뛰기 줄에도 자리가 없다. 고르는 칸은 `RadioTile`(칸 84 · 그림 54)이고, 고른 표시는 웹 저장소가 아니라 맥 셸의 답을 따른다(`appIconStore`: 설정 · 창 · 대화의 카드가 같은 것을 본다). 「만들기」는 서버가 부탁할 에이전트를 답할 때만 선다 |
| `AppIconMakeWindow` · `AppIconMakeCard` | 웹 `features/appIcon/` | 앱 아이콘 만들기([#8158](https://github.com/yeomyeonggeori/oort/issues/8158), ADR-0240). 창은 쓰기 → 그리는 중 → 고르기, 카드는 대화에 온 후보 넷에서 고르기 → 바꿨어요 → 되돌렸어요 | 창 폭 560. 둘이 같은 그림 바닥(`AppIconStage`: 후보나 큰 아이콘 + 작은 독)을 쓰고 카드 쪽이 한 단 작다. 카드는 부탁한 사람의 맥 앱에서만 서고(코어 `myAppIconPicturesOf`) 그 밖에서는 그림 넷이 붙은 보통 글이다 |
| 폰 홈의 줄 · 카드 · 하단 줄 | `features/home/latest/`(`LatestRow` · `HeldRow` · `HomeCount` · `LetterRail` · `WaitingCard`), `shell/HomeDock.tsx` | 규격과 자리의 값은 [phone-sheets.md](phone-sheets.md) §5.1 | 찾기의 줄(`ShelfRows`)은 홈의 줄을 빌려 쓴다. 인박스의 줄은 `FeedRow` |
| `MonthCalendar` | 폰 `design/MonthCalendar.tsx` | 한 달 달력: 달 이름 17 굵기 700과 화살표 둘(44) · 요일 13 · 날 칸 44 안의 원 36. 고른 날은 신호색이 차고 오늘은 1px 테. 고른 두 날 사이는 옅은 신호색 | 웹의 `Calendar`는 고른 날이 먹색이다. 폰은 고른 줄(`ChoiceRow`)이 강조색이라 달력도 그 색이다 |
| `WorkPickSheet` · `WorkDateSheet` | 폰 `features/workItemDetail/` | 업무 속성 하나를 고르는 시트. 줄은 `ChoiceRow`(여럿이면 `many`) | 대화 안 찾기의 사람 고르기는 한 사람만 고르고 「모든 사람」이 맨 위다 |

견본: 웹의 것은 `#/design` 갤러리의 `TalkAndInboxGallery`(`features/inbox/fixtures/`)가 실제 부품으로 그린다. `QuickSwitcherProjects`는 ⌘K 창 안에서만, `AppIconCard`는 맥 앱에서만 서서 견본이 없다. 폰은 갤러리가 없다.

**합친 것**: 폰의 달력 둘(「날짜로 찾기」 · 업무의 날짜) → `MonthCalendar`. 쓰는 곳이 없던 폰의 `CountBadge`는 지웠다(같은 일은 `HomeCount`). 손으로 칠하던 보조 단추 셋(화면 위 띠의 「확인하기」, 멤버 추가 창의 「초대」 · 「열기」) → 보조 단추.
**합치지 않은 것**: `PauseUntilCustom`의 달력(시각 칩과 한 몸이고 오늘 앞을 막는다) · 폰 `SearchGlass`(`GlassSurface`에 고른 색을 얹는 껍데기라 이미 한 재료다) · 웹의 `AskRow`와 `FeedRow`꼴 메시지 줄(하나는 그 자리에서 답하고 하나는 옆 칸을 연다).
**맞춘 것**: 메뉴에서 여는 화면의 제목은 모두 17(`text-title`)이다. 인박스 · 멤버 · 활동 · 초안 · 예약됨 · 검색 · 기억이 15였다. 목록 화면의 제목은 본문의 줄과 같은 왼쪽 16에서, 카드를 늘어놓는 AI · 업무는 20에서 시작한다. 설정은 큰 제목(22), 대화는 유리 머리(16 굵기 700)로 따로다.

### v0.1.49

| 부품 | 파일(`clients/web/src`) | 쓰는 일 | 비슷한 것과 가르기 |
|---|---|---|---|
| `NeedsReply` | `features/common/NeedsReply.tsx` | 「응답 필요」 한 낱말. 인박스 줄 · 입력창 위 줄 · 부른 글 아래 한 장 | 줄마다 상태 칩이 서는 목록만 `--signal-soft` 칩으로 같은 말을 한다(README §2.2) |
| `LoadFailed` | `features/common/LoadFailed.tsx` | 화면 · 언어 **묶음**을 받지 못한 자리. `lazyScreen` · `LocaleGate`가 세운다 | 화면은 떴는데 **데이터**를 못 받았으면 `LoadFailureBox` 가족. 첫 묶음에 실리므로 연결 문구를 끌어오지 않는다 |
| `StateWord` | `design/ui/state-word.tsx` | 줄마다 서는 상태 · 방식의 한 낱말(AI · 실행 호스트 · 외부 에이전트 · 들어오고 나가는 웹훅). 뜻이 있는 색만 `StatusChip`, 보통은 그릇 없는 글자 | 이름 옆에 붙는 꼬리표(「공식」 · 「개인 API 키」)는 `StatusChip tone="neutral"` |
| `SetupStep` | `features/aiHub/SetupStep.tsx` | 차례가 있는 준비 줄(번호 · 이름 · 설명 · 단추). 지금 걸음만 번호가 찬다 | 창 안의 단계 이동은 연결 창의 단계 줄 |
| `AgentNameLinks` | `features/aiHub/AgentNameLinks.tsx` | 얼굴 + 이름만 서는 에이전트 줄. 누르면 상세 | 둘째 줄 · 끝 칸이 있으면 `ListRow` |
| `Fold` | `features/hostedAgents/Fold.tsx` | 보조 내용을 접는 한 줄(연결 창 · 값 카드) | 테두리 있는 접는 카드는 설정의 `SETTINGS_COLLAPSIBLE_*` |
| `RequestCards` · `RailAskLine` | `features/agents/` | 부른 글 아래 한 장 · 입력창 위 답하는 줄 | 규격은 [agent-work-display.md](agent-work-display.md) §0 · §2 |
| `ConversationFindBar` · `QuickSwitcherMessages` | `features/search/` · `app/` | 대화 · 스레드 안 찾기 줄, ⌘K의 메시지 결과. 찾은 글자는 `--signal-soft`, 지금 보는 것만 `--signal` | 화면 전체 검색은 `SearchRoute` |

견본: 앞의 여섯은 웹 `#/design` 갤러리의 `NewPartsGallery`. 뒤의 둘은 실제 화면 게이트(`gate-request-card.mjs` · `gate-answer-in-place.mjs`)와 자기 시험이 그린다.

| 값 | 무엇 | 정본 |
|---|---|---|
| `--ground` · `--bubble-other` · `--hairline` | 카드를 늘어놓는 바탕 · 받은 말풍선 · 카드의 가는 테 | README §2.2 · §2.6 |
| `--selected` · `--selected-*` 여섯 | 고른 것의 회색과, 그 위에서 다시 묶는 톤 글자 다섯(신호 · 에이전트 · ok · warn · danger) · 입력 테두리 | README §2.2 |
| `--agent-teal` · `--agent-tone-1`~`7` · `--on-agent-tone-*` · `--agent-tone-line` | 에이전트 얼굴의 일곱 단 | README §2.2 |
| `--spacing-scroll-box` 240 | 안에서 스스로 스크롤하는 낮은 상자의 높이 상한(전달 기록 · 원본 데이터 · 공유 대상) | `tokens.css` 주석 |
| `--spacing-hex-field` 112 | 색 값(`#RRGGBB`) 입력 칸의 폭 | `tokens.css` 주석 |
| `--spacing-action-band` 216~240 | 연결 목록의 단추 셋이 서는 고정 열(창 1060부터 240) | `tokens.css` 주석 |
| `rounded-agent-face` · `agent-face-outline` · `agent-face-band-edge` | 얼굴 모서리(변의 28%) · 다섯째 단의 안쪽 테 · 남색 띠 위의 테 | README §2.2 · §2.4 |
| `needs-reply` | 「응답 필요」의 색과 굵기 650(굵기 사다리의 유일한 예외) | README §2.5 |
| `request-card*` 일곱 · `rail-ask-actions` · `rail-ask-target` | 부른 글 아래 한 장 · 답하는 줄의 기하와 누르는 면 | agent-work-display §0 · §2 |
| `image-actions-top` · `settings-nav-strip` | 낮은 그림의 행동 줄 자리 · 폰 폭 설정의 가로로 미는 목록 | README §2.10 · `tokens.css` 주석 |

**합친 것**: 설정 화면이 따로 그리던 테두리 칩 → `StatusChip`(`SettingsFields`의 이름은 뜻을 옮기는 얇은 껍데기로 남는다). 시스템 모드 미리보기의 덮어쓰기 CSS 파일 → `theme-preview-layer`.
**뜻을 맞춘 것**: 진행 막대 · 남은 양 막대의 주황 → 먹색(README §2.2 「주황은 응답이 필요할 때만」).

## 폰 `design/` 부품 전수

| 부품 | 파일 | 일 |
|---|---|---|
| `PageSheet` | `design/PageSheet.tsx` | 대화 상자 · 시트 |
| `SheetScroll` | `design/sheetParts.tsx` | 대화 상자 · 시트 |
| `ConfirmStep` | `design/sheetParts.tsx` | 대화 상자 · 시트 |
| `SheetHeader` · `PageHeader` · `CloseCircle` · `BackCircle` · `ConfirmCheck` | `design/SheetChrome.tsx` | 머리 |
| `ScreenHeader` | `design/atoms.tsx` | 머리 |
| `ListRow` · `ChoiceRow` · `RowIcon` · `RowEmoji` · `RowEndImage` · `RowStatusIcon` | `design/sheetParts.tsx` | 목록 줄 |
| `TapRow` | `design/atoms.tsx` | 목록 줄 |
| `GroupCard` · `GroupCardItem` · `GroupLabel` · `ActionTile` · `ActionTileRow` · `TileIcon` | `design/sheetParts.tsx` | 묶음 |
| `SectionLabel` | `design/atoms.tsx` | 묶음 |
| `InputPill` | `design/sheetParts.tsx` | 입력 |
| `PrimaryButton` · `OutlineButton` · `QuietButton` · `DangerButton` | `design/atoms.tsx` | 단추 |
| `MonthCalendar` | `design/MonthCalendar.tsx` | 날짜 · 시각 |
| `EmptyState` · `LoadingState` · `ErrorState` · `NoticeBlock` · `FailureBanner` · `Sentence` | `design/atoms.tsx` | 빈 · 로딩 · 오류 |
| `ComettoLoader` · `ComettoPull` · `ComettoMini` | `design/brand/ComettoLoader.tsx` · `ComettoPull.tsx` · `ComettoMini.tsx` | 로더 |
| `Screen` | `design/atoms.tsx` | 아래 「하는 일 표에 들지 않는 것」 |
| `GlassSurface` | `design/glass.tsx` | 아래 「하는 일 표에 들지 않는 것」 |
| `usePullRefresh` · `withPullScroll` · `usePullFoot` (+ `PULL_*` 치수) | `design/refresh.tsx · pullFoot.tsx · pullRefresh.ts` | 아래 「하는 일 표에 들지 않는 것」 |
| `ThemeControl` · `ThemePickerPage` · `ThemePickerModal` · `ThemePreview` | `design/ThemeControl.tsx · ThemePickerPage.tsx` | 아래 「하는 일 표에 들지 않는 것」 |
| `AppBackground` | `design/background/AppBackground.tsx` | 아래 「하는 일 표에 들지 않는 것」 |
| `GroupSection` · `GroupRow` | `design/atoms.tsx` | 옛 부품 — 쓰는 곳 없음(`ThemeControl`은 제 안에 같은 이름을 따로 정의) |

**하는 일 표에 들지 않는 것.** `Screen`(화면 틀) · `GlassSurface`(유리 재료) · 당겨서 새로고침 · 테마 고르기(`ThemeControl` · `ThemePickerPage`) · `AppBackground`(배경)는 위 13가지 일 어디에도 속하지 않는 폰 고유 부품이다. 이 부품들을 묶은 부품 규격 절은 없다(규격이 있다면 코드 주석이나 해당 기능 문서에 흩어져 있다).

`design/` 밖에 임시로 둔 공용(`shell/sheetForm.tsx`의 `Field` · `TextArea` · `FieldLabel` · `SheetNotice`)은 phone-sheets §7 표가 정식 자리를 적는다. 폰 `Avatar`는 `features/conversation/Avatar.tsx`에 있고 `design/`이 아니다.

## 폰 단추

> #6075 (2026-11-25). 모양은 2026-11-20 시안 장면 4의 추천안(알약)이다. 부품은 `clients/mobile/src/design/atoms.tsx`, 치수 이름은 `clients/mobile/src/design/tokens.ts`의 `BUTTON`, 견본은 `clients/mobile/measure/buttons.tsx`, 규격 표의 주인 시험은 `clients/mobile/__tests__/buttonFamily.test.tsx`다.

웹과 같은 네 종류 · 같은 낱말 · 같은 채움 규칙이다(부품은 두 표면이 공유하지 않는다 — ADR-0159). 네 종류는 몸이 하나라 props도 하나다: `label` · `onPress` · `busy` · `busyLabel` · `disabled` · `size` · `icon` · `accessory` · `flush` · `accessibilityLabel` · `accessibilityHint` · `testID`. 앞의 둘(`PrimaryButton` · `OutlineButton`)은 이름과 호출 모양을 그대로 두었다.

| 종류 | 부품 | 채움 | 글자색 | 언제 |
|---|---|---|---|---|
| 주 | `PrimaryButton` | 잉크 `primary` | `onPrimary` | 화면의 주 행동 하나. 신호색(`accent`) · 커스텀 강조색은 칠하지 않는다(ADR-0189 D3) |
| 보조 | `OutlineButton` | `controlLook` 면 + 1px 테두리(웹 `--control-fill` · `--control-line`과 같은 수, core `CONTROL_LOOK`). 카드 · 바닥 · 시트 어디서나 한 모양 | `text` | 주 행동 곁의 다른 길. 목록 줄의 「참여 · 참여 중」은 보조 · 작게 |
| 조용한 | `QuietButton` | 없음 | `text` | 막대 끝의 「뒤로」 · 「취소」 · 언어 칩. 막대 끝에서는 `flush` |
| 위험 | `DangerButton` | `dangerFill` | `onDangerFill` | 되돌리기 어려운 행동의 확인(「그만하기」 · 「거부 보내기」) |

| 치수 | 기본 | 작게 | 이름 |
|---|---|---|---|
| 높이 | 44 | 38 — 누르는 자리는 위아래 슬롭(`slopTo(38)` = 3)으로 44 | `BUTTON.height` · `BUTTON.smallHeight` |
| 옆 여백 | 22 | 18 | `BUTTON.padX` · `BUTTON.smallPadX` |
| 모서리 | 알약 | 알약 | `radius.pill` |
| 낱말 | `font.body` 16 · 600 · 줄 `line.body` | `font.label` 13 · 600 · 줄 `line.label` | 시안의 작게 14는 역할 표에 없어 가장 가까운 역할(13)로 둔다 |
| 표시기 · 아이콘과 낱말 사이 | 8 | 8 | `BUTTON.gap` |
| 두 줄로 접힐 때 위아래 | 8 | 8 | `BUTTON.padY` — 한 줄이면 높이는 `minHeight`가 정한다 |
| 큰 글자 상한 | `BUTTON_MAX_SCALE` = 바 컨트롤과 같은 1.6 | 같음 | 단추는 크롬이다(`atoms.tsx` 머리의 상한 정책). 곁의 설명 문장은 상한이 없다 |

| 상태 | 모양 | 값 |
|---|---|---|
| 쉼 | 제 채움 + 제 글자색 | — |
| 눌림 | 채움을 갈아 끼우지 않고 흐림만 | `PRESSED_OPACITY` 0.6 |
| 잠김 | 같은 채움을 흐리게(`disabled`이고 진행 중이 아닐 때). 눌러도 모양이 안 변한다 | 위험은 `DANGER_DISABLED_OPACITY` 0.7, 나머지는 `DISABLED_OPACITY` 0.55 |
| 진행 중 | 채움 그대로 + 표시기 + 낱말(`busyLabel`, 맨몸 「저장 중」 — 표시기가 돌므로 말줄임을 붙이지 않는다). 흐리지 않는다. `disabled`를 같이 줘도 진행이 이긴다 | — |

- **막대 끝(`flush`)**: 조용한 단추가 막대의 여백 선에 낱말을 맞춘다 — 옆 여백을 걷고 `justifyContent`를 그쪽 끝으로, 상자는 `TOUCH_TARGET` 아래로 좁아지지 않는다. 채움이 없어 걷은 여백은 보이지 않는다.
- **잠긴 낱말**은 글자와 채움을 각각 같은 바탕에 합성해 대비 3:1 이상을 지킨다. `buttonFamily.test.tsx`가 테마 3종의 밝은 모드와 어두운 모드에서 카드·바닥·시트 위 대비를 잰다.
- **보조 단추의 테두리**는 어느 바탕 위에서도 1.7:1 이상이다(ADR-0189 증보 9). `onCard` · `onMuted`는 받지만 모양을 바꾸지 않는다. 부르는 곳이 아직 남아 있고, 모양에는 영향이 없다.
- **폭을 반씩 나누는 두 단추**는 `sheetParts`의 `ButtonPair`가 세운다. 글자 배율이 1.3을 넘으면 위아래로 쌓고 주 단추를 맨 위에 둔다(`ConfirmStep`의 메뉴 배치와 같은 문턱).
- **글자 단추를 새로 손으로 그리지 않는다.** `__tests__/buttonRules.test.ts`가 `src` 전체를 훑어 손으로 그린 단추 · 옅은 테두리 · 나란히 선 차례 · 꼬리표의 테두리를 지킨다. 까닭이 있는 자리(고르는 칸 · 떠 있는 이동 알약 · 사진 카드 · 영상 위 유리)는 그 파일의 목록에 `파일#style`로 적는다. 아래 6종 가운데 글자 단추인 `PillButton`은 모양이 보조 · 주 단추와 같고, 동작 줄이기에서 표시기를 빼는 일이 남아 있어 그 목록에 있다.

**화면이 따로 만든 단추 6종**(공용 아님, 다음 옮기기 칸 DS-14의 몫): `GlassButton` · `PillButton` · `TabButton` · `PlusButton` · `CodeCopyButton` · `ProfileAvatarButton`. 옮긴 것(#6075): `OnboardingButton` · `OnboardingGhostButton`(온보딩) · `SecondaryButton`(AI 연결 · 작업, 두 파일) · `DangerButton`(작업)과 작업 멈추기의 손 단추 셋.

## 폰 상태 값

눌림 · 잠김의 흐림은 화면마다 숫자로 적지 않고(단추 네 종류는 위 절의 값을 부품이 진다) `clients/mobile/src/design/tokens.ts`의 이름으로 쓴다. 이름을 둔 것은 값이 같던 자리를 옮긴 것이고, 다른 흐림 값(눌림 0.85 · 0.8 · 0.86 · 0.7 · 0.5, 잠김 0.6 · 0.5 · 0.4 · 0.7)은 아직 화면마다 따로다 — 한 값으로 맞추면 화면이 바뀌므로 부품 칸에서 한다.

| 상태 | 이름 | 값 | 남은 숫자 | 지키는 시험 |
|---|---|---|---|---|
| 눌림 흐림 · 잠김 흐림 | `PRESSED_OPACITY` · `DISABLED_OPACITY` | 0.6 · 0.55 (`sheetParts`의 `rowDisabled`와 같은 값) | 폴더별 천장 — `designSystemResidue.test.ts`의 `OPACITY_CEILING` | 폰 `designSystemResidue.test.ts`(이름의 값 · `rowDisabled` 묶음 · 흐림 숫자 천장) |

## 다시 세는 법

수는 바뀐다. 아래로 다시 센다(주석을 벗기지 않은 값이라 조사 보고의 값과 몇 퍼센트 다를 수 있다).

```sh
ls clients/web/src/design/ui | rg '\.tsx$' | rg -v 'test|Kit'              # 웹 design/ui 부품 파일 21
cd clients/web/src && rg -o --no-filename -g '*.tsx' -g '!*.test.*' '<Button\b' features app | wc -l    # 공용 단추 쓰임
cd clients/web/src && rg -o --no-filename -g '*.tsx' -g '!*.test.*' '<button\b' features app | wc -l    # 손으로 쓴 단추
cd clients/mobile/src && rg -o --no-filename -g '*.tsx' -g '!*.test.*' -g '!design/**' '<Pressable\b' . | wc -l   # 폰 손으로 쓴 누를 것
```
