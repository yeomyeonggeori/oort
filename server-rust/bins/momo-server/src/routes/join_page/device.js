// Which of the app's homes this device is (ADR-0243 D8): "mac", "ios" (iPhone and iPad), or "other", which has no app.
// An iPad says it is a Mac; it is the one with a touch screen.
function deviceOf({ agent, platform, touches }) {
  if (/iPhone|iPad|iPod/.test(agent)) return "ios";
  if (!/^mac/i.test(platform)) return "other";
  return touches > 1 ? "ios" : "mac";
}
