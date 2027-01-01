// 시험이 정한 때로 페이지의 시계를 옮긴다 (#8448). 「올해면 해를 붙이지 않는다」 같은 글은 오늘에 따라 바뀌므로, 글의 시각을 못 박은 시험은
// 페이지의 오늘도 못 박아야 한다: 고정한 메시지 게이트는 2027-01-01에 저절로 빨개졌다.
//
// 멈춰 세우지 않고 옮기기만 한다. 시계가 흐르지 않으면 지난 시간을 재는 화면(1초 보호 · 입력 신호의 만료)이 서지 않는다. 타이머와 rAF는
// 건드리지 않는다. 기계의 날짜는 어디에도 남지 않으므로 목이 답하는 시각도 `nowMs`에서 셈한다.

/** `target`(page 나 context)에서 여는 모든 문서의 시계가 문서가 열린 때 `nowMs`를 가리키고 거기서 흐른다. */
export async function startPageClockAt(target, nowMs) {
  await target.addInitScript((start) => {
    const Real = Date;
    const shift = start - Real.now();
    const now = () => Real.now() + shift;
    window.Date = new Proxy(Real, {
      construct: (_, args, self) => Reflect.construct(Real, args.length === 0 ? [now()] : args, self),
      apply: () => new Real(now()).toString(),
      get: (real, key) => (key === "now" ? now : Reflect.get(real, key)),
    });
  }, nowMs);
}
