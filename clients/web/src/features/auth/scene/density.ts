/**
 * 배율이 다른 모니터로 창을 옮긴 때 부른다. 상자의 크기는 그대로라 ResizeObserver가 부르지 않는다. 지금 배율에서 벗어나는 때를 듣고, 새 배율로 다시 건다.
 */
export function onDensity(run: () => void, signal: AbortSignal): void {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener(
    "change",
    () => {
      run();
      onDensity(run, signal);
    },
    { once: true, signal }
  );
}
