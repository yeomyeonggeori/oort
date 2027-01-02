// 대화를 연 순간부터의 기록 (#8448). 「맨 아래에 붙은 목록이 떨어졌다」가 드물게 나는데, 끝난 모양만으로는 어느 차례였는지 알 수 없다.
// 화면이 뜰 때부터 줄의 높이 · 목록이 아는 높이 · 스크롤을 옮긴 호출을 바뀔 때만 적어 두고, 관문이 빨갈 때만 찍는다. 단정은 하지 않는다.

/** 문서가 뜨기 전에 심는다. 기록은 `window.__openTrace`. */
export function installOpenTrace({ selector, limit = 600 }) {
  const log = (window.__openTrace = []);
  const now = () => Math.round(performance.now());
  const add = (entry) => void (log.length < limit && log.push(entry));
  const scroller = () => document.querySelector(selector);
  const from = () =>
    (new Error().stack ?? "")
      .split("\n")
      .slice(2, 7)
      .map((line) => line.replace(/^.*\/assets\//, "").replace(/\)?$/, "").trim())
      .join(" < ");
  const own = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  Object.defineProperty(Element.prototype, "scrollTop", {
    ...own,
    set(value) {
      const before = this === scroller() ? own.get.call(this) : null;
      own.set.call(this, value);
      if (before !== null) add({ t: now(), call: "scrollTop", to: value, before, after: own.get.call(this), from: from() });
    },
  });
  for (const name of ["scrollTo", "scrollBy", "scrollIntoView"]) {
    const original = Element.prototype[name];
    Element.prototype[name] = function (...args) {
      const list = scroller();
      const mine = list !== null && (this === list || list.contains(this));
      const before = mine ? own.get.call(list) : null;
      const answer = original.apply(this, args);
      if (mine) add({ t: now(), call: name, to: JSON.stringify(args).slice(0, 80), before, after: own.get.call(list), from: from() });
      return answer;
    };
  }
  let last = "";
  const look = () => {
    const list = scroller();
    if (list !== null) {
      const rows = [...list.querySelectorAll("[data-index]")].map((row) => `${row.dataset.index}:${row.dataset.knownSize ?? "?"}/${Math.round(row.getBoundingClientRect().height)}`).join(" ");
      const top = own.get.call(list);
      const seen = `${Math.round(top)}|${list.scrollHeight}|${list.clientHeight}|${rows}`;
      if (seen !== last) {
        last = seen;
        add({ t: now(), top: Math.round(top * 10) / 10, height: list.scrollHeight, view: list.clientHeight, gap: Math.round(list.scrollHeight - list.clientHeight - top), rows });
      }
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

/** 여는 동안의 기록을 꺼낸다. 그 뒤의 것은 프레임 기록(`raw`)이 적는다. */
export const takeOpenTrace = (page) => page.evaluate(() => window.__openTrace?.splice(0) ?? []);

/** 빨간 회차의 기록을 한 줄에 하나씩 찍는다. */
export function printOpenTrace(where, trace) {
  console.log(`여는 동안의 기록 ${where} (${trace.length}줄)`);
  for (const entry of trace) console.log(`  ${JSON.stringify(entry)}`);
}
