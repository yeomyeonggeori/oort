# 계정 제거 뒤 이 기기에 지워지는 것 · 남는 것 (웹 · 데스크탑)

> 다중 워크스페이스 계정 묶음([ADR-0227](../adr/0227-multi-workspace-account-set.md) D5 · D7 · I-5) 기준으로,
> 웹 브라우저와 데스크탑(Tauri)에서 계정을 지웠을 때 이 기기에서 **무엇이 지워지고 무엇이 남는지** 정리한 운영 기준표예요.
> 저장소 분류 정본은 [`clients/web/src/testing/storageAccess.test.ts`](../../clients/web/src/testing/storageAccess.test.ts),
> 폐기 배선 정본은 [`clients/web/src/app/accountData.ts`](../../clients/web/src/app/accountData.ts)와
> [`clients/web/src/lib/session.ts`](../../clients/web/src/lib/session.ts)예요.

## 세 가지 종료 길 구분

| 종료 길 | 언제 일어나나 | 이 기기 처리 범위 |
|---|---|---|
| **한 계정 로그아웃** (`○○에서 로그아웃` · `forgetAccount`) | 기기에 둔 여러 계정 중 하나만 빼거나, 현재 계정 하나를 로그아웃할 때 | 그 칸(slot)의 비밀·계정 자료만 지움. 다른 정상 계정의 자료와 기기 설정은 남음. |
| **모든 워크스페이스에서 로그아웃** (`forgetAllAccounts`) | 이 기기의 계정을 전부 비울 때 | 장부에 적힌 칸뿐 아니라 닫힌 범위 1~9칸 전체의 비밀·계정 자료·배경 사진·전체 표현 디스크를 지움. 기기 설정은 남음. |
| **세션 만료** (`reauth`, 갱신 거절) | 서버가 갱신 토큰을 거절해 다시 로그인해야 할 때 | 그 칸의 비밀과 대부분의 계정 자료는 지우되, 같은 계정의 재로그인을 위해 **초안·AI 기본값·장부의 재로그인 안내 줄**만 남김(`retainDrafts=true`). |

## 이 기기에서 지워지는 것

| 갈래 | 대상 항목 | 저장 위치 / 코드 근거 | 한 계정 제거 | 전체 로그아웃 | 세션 만료(`reauth`) |
|---|---|---|---|---|---|
| **세션 · 비밀** | 접근 토큰 | 메모리 (`lib/session.ts`) | 해당 칸 즉시 삭제 | 전체 삭제 | 해당 칸 즉시 삭제 |
| **세션 · 비밀** | 갱신 토큰 · 세션 메타데이터 | 웹 `localStorage` / 데스크탑 OS 키체인 (`lib/session.ts`) | 해당 칸 즉시 삭제(데스크탑 키체인 삭제 완료 뒤 장부 줄 제거) | 1~9칸 전체 삭제 | 해당 칸 삭제(장부 줄은 `state: "reauth"`로 유지) |
| **초안 · 전송** | 채널 초안 · 스레드 답글 초안 · 보내지 못한 글 | `localStorage` (`features/chat/draftStore.ts`) | 해당 칸 전부 삭제 + 쓰기 문 닫음(늦은 저장 차단, 같은 칸 재입장 시 다시 열림) | 전체 삭제 + 쓰기 문 닫음 | **유지**(같은 계정이 다시 로그인할 때 이어 쓰기; 다른 계정이면 삭제) |
| **초안 · 전송** | 올리던 첨부 트레이 | 메모리 (`features/attachments/draftStore.ts`) | 해당 칸 삭제 | 전체 삭제 | 해당 칸 삭제 |
| **계정 저장소** | 최근 명령(`commandUsageStore`), 받은 파일 **목록 기록**(`downloadsStore`), 표현 사용·즐겨찾기(`ExpressionStore`), 표현 제안(`suggestSetting`), 첫 멘션 안내(`firstMentionStore`), 온보딩 대기 표지(`durableSlot`), 숨긴 기본 AI 계정(`aiMyAccountsModel`), 함께 호스팅 안내(`cohostedPrompt`), 기기 연결 진행 표지(`deviceLinkLive`), 닫은 DM(`sidebarDmClosure`), DM 보임 캐시(`dmClosureCache`), 사이드바 묶음 접힘(`sidebarSectionPreference`), 알림 확인 기준점(`reminders/watermark`), 업무 화면 기억(`projectMemory`), 알림 종류 설정(`notifications/preference`), 첫 에이전트 대기 표지(`firstAgentStore`), 폰 연결 카드(`phoneLinkCardStore`), 환영 시작 표시(`welcomeKickoff`), 작업대 에이전트 창 묶음(`agentPanes`), 저장소↔채널 공유(`repoChannelStore`) | `localStorage` · `sessionStorage` (`app/accountData.ts`, `testing/storageAccess.test.ts`) | 해당 칸 전부 삭제 | 전체 삭제 | 해당 칸 전부 삭제 |
| **계정 저장소** | AI 기본값 개인 행 선택(`aiDefaultsStore`) | `localStorage` (`features/settings/aiDefaultsStore.ts`) | 해당 칸 삭제 | 전체 삭제 | **유지**(`retainDrafts=true`) |
| **기기 캐시(계정별)** | 표현 그림 디스크 캐시(IndexedDB) | `indexedDB` (`features/expressions/disk/idb.ts`) | 해당 칸 DB 삭제 + 세대 올림 | 전체 삭제 + 세대 올림 | 해당 칸 DB 삭제 + 세대 올림 |
| **메모리 캐시** | 쿼리 캐시(`QueryClient`), 사용량·할당량 캐시(`usageModel`·`quotaModel`), 첨부 미리보기(`attachments/content.ts`), 링크 이미지 캐시(`useUnfurlImage.ts`), 아바타 이미지 캐시(`avatarImageStore.ts`), 결정 영수증(`settledApprovals.ts`), 스레드 추적 장부(`threadFollowStore.ts`), 첨부 자연 크기(`AttachmentList.tsx`), 테마 파일 카드 캐시(`ThemeFileCardBody.tsx`), 아티팩트 열림 메모리(`ArtifactCard.tsx`) | 메모리 (지움 구독 · `app/accountData.ts`) | 해당 칸 삭제 + 지움 세대 증가로 늦은 응답 재오염 차단 | 전체 삭제 | 해당 칸 삭제 |
| **일회성 탭 저장소** | 이 탭이 들고 있는 초대 코드(길어도 30분, [ADR-0243](../adr/0243-invite-page-card-and-qr.md) D9) | `sessionStorage` (`features/auth/heldInvite.ts`) | 화면의 계정이면 삭제(다른 탭에서 로그아웃해도) | 같음 | **유지**(같은 사람이 다시 로그인해 이어서 참여) |
| **일회성 탭 메모리** | 대화상자 입력(`entryDrafts`), 승인 아바타 미리보기, 열린 초안 채널, 세션 안내(서버 전환 안내 제외), ADE 서랍, 타이핑·작업 로그·실행 진행·깨우기 쿨다운·DM 나가기 확인창·온보딩 불러오기·킥오프 보류·원격 작업 안내 | 메모리 (`app/accountData.ts`) | 현재 화면의 칸이 지워질 때 비움(계정 전환 시에도 비움) | 비움 | 현재 화면의 칸이면 비움 |

## 조건부로 지워지는 것

| 항목 | 저장 위치 / 코드 근거 | 다른 정상 계정이 남아 있을 때 | 마지막 정상 계정이 떠날 때(또는 전체 로그아웃) |
|---|---|---|---|
| **커스텀 배경 사진** | `indexedDB` (`design/wallpaper/idb.ts`, `design/wallpaper/signOut.ts`, `lib/session.ts`) | **남음** (단색·기본 제공 배경 포함) | **지워짐** (만료 `reauth` 칸만 남고 정상 로그인 계정이 0이 될 때도 함께 지워짐 · ADR-0189 증보 3 D4) |
| **전체 표현 디스크 일괄 청소** | `indexedDB` (`features/expressions/disk/signOut.ts`, `lib/session.ts`) | 나가는 칸의 보관 칸만 지우고 다른 활성 칸은 유지 | 기기의 모든 표현 보관 칸을 함께 지움 |

## 이 기기에 남는 것

| 갈래 | 대상 항목 | 저장 위치 / 코드 근거 | 남는 이유 및 공용 기기 주의 |
|---|---|---|---|
| **다른 계정 자료** | 로그아웃하지 않은 다른 칸의 세션·초안·계정 저장소·캐시 | 칸별 저장소 (`lib/session.ts` 등) | 한 계정만 뺄 때는 다른 계정에 영향을 주지 않음. 기기를 비우려면 「모든 워크스페이스에서 로그아웃」을 사용. |
| **기기 모양 · 언어** | 테마, 테마 캐시, 내 테마 목록(`userThemes`), 언어(`localeStore`), 링크 미리보기 접힘, 업무 탭 보기 방식 | `localStorage` (`testing/storageAccess.test.ts` `device` 행) | 계정이 아닌 이 기기의 화면 취향(ADR-0227 D5). |
| **손버릇 · 창 배치** | 단축키, 보내기 키, 이모지 사용 빈도·살색, 길게 누르기 힌트, 목록 칸 접힘, 작업대 배치, 마이크 장치, 안내·업데이트 소식 본 표시, 연결 진단 기록 | `localStorage` (`testing/storageAccess.test.ts` `device` 행) | 이 기기의 입력·창 습관. |
| **서버 · 로그인 기억** | 이 기기가 고른 서버 주소(`serverBase`), 최근 서버 목록(`recentServers`), 로그인 화면이 기억하는 서버·이메일(`rememberedLogin`) | `localStorage` (`lib/serverBase.ts`, `features/auth/rememberedLogin.ts`) | 같은 서버 재접속 편의용. 공용 기기에서는 로그인 화면의 「이메일 기억하기」를 끄거나 브라우저 사이트 데이터를 지움. |
| **데스크탑 로컬 터미널** | 이 Mac의 터미널 배치·목록 열림·자리와 크기·로컬 세션·시작 폴더·터미널 테마 | `localStorage` (`features/workbench/local/*`) | 서버 계정이 아니라 이 Mac 자체의 터미널 환경. |
| **정적 자산 캐시** | PWA 서비스 워커 정적 번들 캐시 | Cache Storage (`features/pwa/sw.js`) | 앱 정적 파일만 담고 API 데이터 요청은 캐시하지 않음. |
| **OS 디스크 파일** | 사용자가 이미 내려받은 첨부 파일 본체 | OS 다운로드 폴더 (`features/downloads/downloadsStore.ts`) | 앱은 **목록 기록만** 지우며, 운영체제 디스크에 저장된 실제 파일은 직접 삭제하지 않음. 공용 기기에서는 다운로드 폴더를 따로 정리. |
| **지연 쓰기 차단 표지** | 칸별 초안 로그아웃 닫힘 표지(`momo.drafts.signed-out-mark.v1`), 표현 디스크 세대 표지(`oort.expressions.disk.generation.v1`) | `localStorage` (`features/chat/draftStore.ts`, `features/expressions/disk/generation.ts`) | 글 본문이나 비밀이 없는 무작위 표지 값 1개. 다른 탭의 지연 쓰기가 지운 자리를 되살리지 못하게 남김. |

## 운영자 · 공용 기기 확인 사항

- **오프라인 로그아웃 한계**: 기기 쪽 삭제는 서버 응답을 기다리지 않고 즉시 끝나요. 서버에 닿지 못한 채 로그아웃하면 기기에서 토큰은 지워지지만, 서버 쪽 세션은 수명이 끝날 때까지 남아 있을 수 있어요(ADR-0227 D7).
- **공용 기기 반납·인계 시**: 「모든 워크스페이스에서 로그아웃」 뒤에도 로그인 화면의 기억 이메일, 로컬 터미널 기록, OS 다운로드 폴더의 실제 파일이 남을 수 있으므로 브라우저 사이트 데이터 초기화와 다운로드 폴더 정리를 함께 진행해요.
- **분류표·폐기 배선 검증**: 웹 저장소에 닿는 모든 파일은 AST 분류표 시험과 격리 시험으로 잠겨 있어요.

```bash
npm --prefix clients/web test -- --run src/testing/storageAccess.test.ts src/app/accountDataIsolation.test.ts
```
