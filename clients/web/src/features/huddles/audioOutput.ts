// =============================================================================
// 소리 나갈 곳 고르기를 이 환경이 지원하는가 (#2765, 시안 19 U3).
//
// 통화 서버 SDK도 같은 판정으로 `switchActiveDevice('audiooutput')`을 막는다: 엘리먼트의 `setSinkId`가 있고 WebKit 계열
// (사파리 · 데스크탑 앱의 WKWebView)이 아닐 때만 고를 수 있다. SDK를 가져오지 않고 판이 미리 알 수 있게 같은 식을 둔다.
// =============================================================================

export function supportsAudioOutputSelection(): boolean {
  if (typeof document === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  const webkitOnly = /^((?!chrome|chromium|android).)*safari/i.test(
    navigator.userAgent
  );
  if (webkitOnly) return false;
  return "setSinkId" in document.createElement("audio");
}
