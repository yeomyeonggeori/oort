# oort iOS 앱 개인정보 보호 입력표

App Store Connect에서 데이터 수집은 **예**, 추적은 **아니요**로 답해요. 아래 항목은 모두 수집에 체크하고 목적은 **App Functionality** 하나만 선택해요. 선택 기능을 쓸 때만 받는 자료도 포함해요. 마지막 열은 [앱 매니페스트](../../clients/mobile/ios/MomoMobile/PrivacyInfo.xcprivacy)의 `NSPrivacyCollectedDataType` 뒤에 붙는 정확한 값이에요.

| 분류 | 선택할 항목 | 사용자와 연결 | 추적 | 실제 전송 내용과 근거 | 값 |
|---|---|---|---|---|---|
| Contact Info | Email Address | 예 | 아니요 | [가입](../../packages/momo-core/src/lib/api.ts)의 requestJoin에서 email 전송 | EmailAddress |
| Contact Info | Name | 예 | 아니요 | [초대 가입](../../clients/mobile/src/session/accounts.ts)에서 받은 displayName을 같은 요청에 전송 | Name |
| Identifiers | User ID | 예 | 아니요 | 가입 때 handle, [그룹 대화](../../clients/mobile/src/features/conversation/GroupDraftPage.tsx) 생성 때 참여자 ID | UserID |
| User Content | Other User Content | 예 | 아니요 | [글 본문](../../clients/mobile/src/features/conversation/sendLine.ts)과 [일반 첨부 파일](../../clients/mobile/src/features/attachments/draftStore.ts)을 한 항목으로 신고 | OtherUserContent |
| User Content | Emails or Text Messages | 예 | 아니요 | 앱 안의 개인 메시지(DM) 본문과 참여자. [Apple 사례](https://developer.apple.com/app-store/app-privacy-details/#additional-guidance)는 SMS가 아닌 앱 내 개인 대화도 포함해요 | EmailsOrTextMessages |
| User Content | Photos or Videos | 예 | 아니요 | [첨부 전송](../../clients/mobile/src/features/attachments/uploadTransport.ts)의 사진·영상과 [프로필 사진](../../clients/mobile/src/features/profile/avatarPhotoNative.ts) | PhotosorVideos |
| Identifiers | Device ID | 예 | 아니요 | [알림 등록](../../clients/mobile/src/push/devices.ts)의 deviceId와 apnsToken | DeviceID |
| User Content | Customer Support | 예 | 아니요 | [신고](../../packages/momo-core/src/features/moderation/report.ts)의 대상, 이유, 선택한 설명 | CustomerSupport |
| Diagnostics | Crash Data | 아니요 | 아니요 | [일별 전송](../../packages/momo-core/src/features/appRuns/api.ts)의 충돌·비정상 종료 횟수 | CrashData |
| Usage Data | Product Interaction | 아니요 | 아니요 | 같은 요청의 앱 실행 횟수 | ProductInteraction |

[Apple 항목 이름](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacycollecteddatatypes/nsprivacycollecteddatatype)과 [목적·연결·추적 키](https://developer.apple.com/documentation/bundleresources/describing-data-use-in-privacy-manifests)를 기준으로 했어요. 글과 파일은 한 번만 체크해요. 개인 대화 항목을 선택해도 휴대전화 문자함이나 메일함에 접근한다는 뜻은 아니에요.

## 기존 집계와 확장

- [앱 실행 동기화](../../clients/mobile/src/features/appRuns/useAppRuns.ts)는 설정, 서버 수신 여부와 안내 확인 상태를 검사해요. 인증은 필요하지만 [ADR-0238 D3·D7](../adr/0238-app-run-and-crash-counts.md)에 따라 서버는 요청 한도에만 메모리에서 회원을 구분하고 날짜·앱·버전·빌드별 수치에 계정을 저장하지 않아요. 안정성 확인 목적이라 기존 두 행을 유지해요.
- [Live Activity 위젯](../../clients/mobile/ios/LiveActivity/MomoLiveActivityWidget.swift)은 받은 상태만 표시해요. [알림 확장](../../clients/mobile/ios/NotificationService/NotificationService.swift)은 키체인에서 세션을 읽고 메시지·명단·사진을 조회해요. 두 확장과 공유하는 MomoPushKit에서 별도 수집, 추적, [사용 사유 신고 대상 API](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api) 호출을 찾지 못해 확장용 파일은 추가하지 않았어요. 제출 전 아카이브에서 확장별 링크 SDK와 Xcode 개인정보 보고서를 다시 대조해요.
- 에이전트에게 넘긴 글과 이모티콘용 사진도 해당 내용 유형에 포함해요. 제출할 빌드의 실제 제공 업체와 SDK 사용은 [Apple 표시 지침](https://developer.apple.com/app-store/app-privacy-details/)에 따라 별도로 확인해요.

## 처리방침 대조

[개인정보처리방침 2절](../../legal/privacy-policy.md#2-무엇을-왜-모으나요)의 위치 문장은 파일·웹·맥 사진에 위치가 남을 수 있다고 포괄해요. 지원하는 사진은 이 경로에서도 지워요. 다시 그릴 수 없는 미지원 형식과 영상에는 남을 수 있어요. 기기 위치를 요청하지 않아요. 같은 절의 계정·글·파일·신고·푸시·앱 실행 및 충돌 집계는 위 항목과 대응해요. 방침은 변경하지 않았어요.
