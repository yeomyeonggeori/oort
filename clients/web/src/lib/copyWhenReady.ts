/**
 * 아직 오지 않은 글을 누른 자리에서 클립보드에 건다.
 *
 * WebKit(맥 앱도 같다)은 누름의 권한을 서버의 답을 기다린 뒤까지 들고 있지 않아서, `await` 뒤의 `writeText`가 거절된다.
 * 그래서 누른 순간 `write`를 부르고 글은 약속으로 넘긴다. 그 꼴을 모르는 브라우저에서는 글이 온 뒤 `writeText`로 쓴다.
 * 글은 기록하지 않는다. 글이 오지 않거나 두 길이 모두 막히면 `false`다.
 */
export async function copyWhenReady(text: Promise<string>): Promise<boolean> {
  const blob = text.then((value) => new Blob([value], { type: "text/plain" }));
  // 아래 어느 길이 먼저 끝나도 버려진 약속이 「처리되지 않은 거절」로 남지 않게 한다.
  blob.catch(() => undefined);
  try {
    if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      return true;
    }
  } catch {
    // 아래 길로 간다.
  }
  try {
    await navigator.clipboard.writeText(await text);
    return true;
  } catch {
    return false;
  }
}
