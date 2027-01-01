import { describe, expect, it } from "vitest";
import type { ExpressionSuggestCandidate } from "./suggest";
import { indexExpressionSuggest, keyJamo, readExpressionSuggestText } from "./suggestMeaning";
import { EXPRESSION_SUGGEST_TIMING, initialExpressionSuggestPace, stepExpressionSuggest, type ExpressionSuggestEvent, type ExpressionSuggestPace, type ExpressionSuggestTiming } from "./suggestPace";
import replay from "./suggestReplay.json";
import office from "./suggestOffice.json";
import lexicon from "./suggestLexicon.json";

const INDEX = indexExpressionSuggest<ExpressionSuggestCandidate>(replay.catalog);
type Pace = ExpressionSuggestPace<ExpressionSuggestCandidate>;

/** 화면이 하는 일 그대로: 깨울 때가 오면 tick 을 넣고, 새 답이 오면 앞의 예약은 버린다. */
class Screen {
  state: Pace = initialExpressionSuggestPace();
  wakeAt: number | null = null;
  onChange: (at: number) => void = () => undefined;
  constructor(readonly timing: ExpressionSuggestTiming = EXPRESSION_SUGGEST_TIMING, public index = INDEX) {}
  private put(event: ExpressionSuggestEvent): void {
    ({ state: this.state, wakeAt: this.wakeAt } = stepExpressionSuggest(this.state, event, this.index, {}, this.timing));
    this.onChange(event.now);
  }
  until(now: number): this {
    for (let guard = 0; this.wakeAt !== null && this.wakeAt <= now; guard += 1) {
      if (guard > 50) throw new Error("stepExpressionSuggest keeps waking");
      this.put({ type: "tick", now: this.wakeAt });
    }
    return this;
  }
  send(event: ExpressionSuggestEvent): this {
    this.until(event.now).put(event);
    return this;
  }
  text(text: string, now: number): this {
    return this.send({ type: "text", text, caret: text.length, now });
  }
  get row(): string {
    return this.state.shown?.meaning ?? "-";
  }
  get ids(): string[] {
    return this.state.shown?.items.map((item) => item.id) ?? [];
  }
}

describe("뜨고 지기: 규칙마다 하나", () => {
  it("언제 뜸: 끝난 낱말은 곧바로, 확실한 말은 짧게, 이름말로도 쓰는 말은 길게 쉴 때", () => {
    expect(new Screen().text("웃겨 ", 0).row).toBe("laugh");
    expect(new Screen().text("감사합니다", 0).row).toBe("thanks");
    // 첫 타자 간격 어림 220 의 1.5배 = 330, 2.6배 = 572.
    const sure = new Screen().text("웃겨", 0);
    expect([sure.until(329).row, sure.until(330).row]).toEqual(["-", "laugh"]);
    const soft = new Screen().text("감사", 0);
    expect([soft.until(571).row, soft.until(572).row]).toEqual(["-", "thanks"]);
    // 빨리 치는 사람은 덜 기다린다.
    const fast = new Screen();
    [..."이거정말로너무길게쓴글"].forEach((_, i, all) => fast.text(all.slice(0, i + 1).join(""), i * 60));
    const at = fast.text("이거정말로너무길게쓴글 웃겨", 660).wakeAt as number;
    expect(at - 660).toBeLessThan(200);
  });
  it("유지: 다음 글자를 쳐도, 같은 뜻을 이어 쳐도 같은 그림 배열이 그대로 선다", () => {
    const screen = new Screen().text("웃겨 ", 0);
    const { items } = screen.state.shown!;
    for (const [i, text] of ["웃겨 ㅈ", "웃겨 죽", "웃겨 죽ㄱ", "웃겨 죽겠다", "웃겨 죽겠다 ㅋㅋ"].entries()) expect(screen.text(text, 150 * (i + 1)).state.shown?.items, text).toBe(items);
  });
  it("바뀜: 0.45초는 그대로 두고, 새 뜻이 앞에 앞 뜻이 뒤에 선다", () => {
    const screen = new Screen().text("ㅋㅋ ", 0).text("ㅋㅋ 고마워 ", 200);
    expect([screen.until(449).row, screen.until(450).row]).toEqual(["laugh", "thanks"]);
    expect(screen.ids).toEqual(["cometto_thanks", "cometto_kkk"]);
  });
  it("사라짐: 열 타를 더 치면, 낱말이 딴말이 되면 걷히고, 글을 비우면 바로 걷힌다", () => {
    const past = new Screen().text("ㅋㅋ ", 0);
    const row = [..."이번회의자료"].map((_, i, all) => past.text(`ㅋㅋ ${all.slice(0, i + 1).join("")}`, 300 * (i + 1)).row);
    expect(row).toEqual(["laugh", "laugh", "laugh", "-", "-", "-"]); // 낱자 2·5·8·11…
    // 빨리 열 타를 넘겨도 뜬 지 1.2초까지는 서 있다.
    const quick = new Screen().text("ㅋㅋ ", 0).text("ㅋㅋ 이번회의", 300);
    expect([quick.until(1199).row, quick.until(1200).row]).toEqual(["laugh", "-"]);
    const turned = new Screen().text("좋아요", 0).until(400).text("좋아요를", 500);
    expect([turned.row, turned.until(1000).row]).toEqual(["good", "-"]);
    expect(new Screen().text("ㅋㅋ ", 0).text("", 50).row).toBe("-");
  });
  it("얼림: 손이 줄에 있으면 바뀌지도 사라지지도 않고, 손을 떼면 밀린 일을 한다", () => {
    const screen = new Screen().text("ㅋㅋ ", 0).send({ type: "freeze", on: true, now: 50 }).text("ㅋㅋ 고마워 ", 900);
    expect([screen.until(9000).row, screen.wakeAt]).toEqual(["laugh", null]);
    expect(screen.send({ type: "freeze", on: false, now: 9000 }).row).toBe("thanks");
  });
  it("얼림은 줄이 없어지면 끝난다: 손을 올린 채 닫거나 끄거나 골라도 다음 말에 다시 뜬다", () => {
    for (const type of ["close", "mute", "pick"] as const) {
      const screen = new Screen().text("ㅋㅋ ", 0).send({ type: "freeze", on: true, now: 50 }).send({ type, now: 100 });
      expect(screen.text("ㅋㅋ 고마워 ", 900).row, type).toBe("thanks");
    }
    expect(new Screen().send({ type: "freeze", on: true, now: 0 }).text("ㅋㅋ ", 100).row).toBe("laugh");
  });
  it("닫기·고르기는 그 낱말까지다", () => {
    for (const type of ["close", "pick"] as const) {
      const screen = new Screen().text("ㅋㅋ", 0).send({ type, now: 100 });
      expect(screen.text("ㅋㅋㅋ", 200).text("ㅋㅋㅋ ", 300).until(3000).row, type).toBe("-");
      expect(screen.text("ㅋㅋㅋ 고마워 ", 3100).row, type).toBe("thanks");
    }
  });
  it("끄기는 보낸 뒤에도 그 뜻만 끄고, 되돌리면 아직 그 낱말에 있을 때 줄도 돌아온다", () => {
    const muted = new Screen().text("ㅋㅋ ", 0).send({ type: "mute", now: 100 }).text("", 200);
    expect([muted.text("웃겨 ", 500).until(3000).row, muted.text("고마워 ", 3100).row]).toEqual(["-", "thanks"]);
    for (const text of ["ㅋㅋ", "ㅋㅋ ", "감사"]) {
      const screen = new Screen().text(text, 0).until(1000);
      const before = screen.ids;
      expect(before.length, text).toBeGreaterThan(0);
      screen.send({ type: "mute", now: 1100 });
      expect(screen.until(2000).row, text).toBe("-");
      expect(screen.send({ type: "unmute", now: 2000 }).ids, text).toEqual(before);
    }
  });
  it("네 번 내리 안 고른 뜻은 쉴 때만 뜨고, 한 번 고르면 되돌아온다", () => {
    const screen = new Screen();
    for (let i = 0; i < 4; i += 1) screen.text("ㅋㅋ ", i * 5000).text("", i * 5000 + 1000);
    expect([screen.text("ㅋㅋ ", 30000).row, screen.until(31000).row]).toEqual(["-", "laugh"]);
    expect(screen.send({ type: "pick", now: 31100 }).text("", 31200).text("ㅋㅋ ", 32000).row).toBe("laugh");
  });
  it("글 가운데를 고칠 때는 글 끝의 부호를 보고 서두르지 않는다", () => {
    const screen = new Screen().send({ type: "text", text: "웃겨 그런데 회의해요!", caret: 2, now: 0 });
    expect([screen.row, screen.until(330).row]).toEqual(["-", "laugh"]);
  });
  it("보관함이 바뀌면 숨기거나 지운 그림은 얼린 줄에서도 빠진다", () => {
    const screen = new Screen().text("ㅋㅋ ", 0).text("ㅋㅋ 고마워 ", 500).send({ type: "freeze", on: true, now: 600 });
    screen.index = indexExpressionSuggest<ExpressionSuggestCandidate>(replay.catalog.filter((item) => item.id !== "cometto_thanks"));
    expect(screen.send({ type: "tick", now: 700 }).ids).toEqual(["cometto_kkk"]);
    screen.index = indexExpressionSuggest<ExpressionSuggestCandidate>([]);
    expect(screen.send({ type: "tick", now: 800 }).state).toMatchObject({ shown: null, frozen: false });
  });
});

// ── 문장 254개를 한 타씩 쳐 본다. 문장·빠르기·쉼은 모두 지어낸 것이라 실제 비율이 아니라 「나빠졌는가」를 재는 자다. ──
/** 낱자 묶음 → 글자. */
const SYLLABLES = new Map(Array.from({ length: 11172 }, (_, i) => String.fromCharCode(0xac00 + i)).map((char) => [keyJamo(char), char]));
interface Stroke {
  text: string;
  wordStart: boolean;
  lone: boolean;
}
/** 두벌식으로 한 타씩 칠 때 입력칸의 글(조합 중인 꼴 포함). */
function strokesOf(sentence: string): Stroke[] {
  const out: Stroke[] = [];
  let done = "";
  let open = ""; // 조합 중인 글자의 낱자들
  const close = (keys: string): string => SYLLABLES.get(keys) ?? keys;
  [...sentence].forEach((char, i, all) => {
    [...keyJamo(char)].forEach((key, k) => {
      if (SYLLABLES.has(open + key)) open += key;
      else {
        // 끝소리 뒤에 홀소리가 오면 그 끝소리는 다음 글자의 첫소리가 된다(밥 + ㅏ → 바바).
        const moves = SYLLABLES.has(open.slice(-1) + key) && SYLLABLES.has(open.slice(0, -1));
        done += close(moves ? open.slice(0, -1) : open);
        open = moves ? open.slice(-1) + key : key;
      }
      out.push({ text: done + close(open), wordStart: k === 0 && all[i - 1] === " ", lone: /[ㄱ-ㅎㅏ-ㅣ]/u.test(char) });
    });
  });
  return out;
}
/** 씨앗이 같으면 같은 수열(mulberry32). */
function randomOf(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let r = Math.imul(s ^ (s >>> 15), s | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
/** 타마다 시각. 간격은 로그정규, 낱말 첫 타는 길고 가끔 멈칫하며, 자모 이어 치기는 짧다. 마지막 타 뒤 간격의 약 2.5배에 보낸다. */
function typed(sentence: string, perSecond: number, seed: number): { keys: Array<{ text: string; at: number }>; sendAt: number } {
  const random = randomOf(seed);
  const gauss = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(6.283185 * random());
  const base = 1000 / perSecond;
  let at = 0;
  const keys = strokesOf(sentence).map(({ text, wordStart, lone }, i) => {
    let gap = base * Math.exp(0.35 * gauss() - 0.061);
    if (wordStart) gap = gap * 1.4 + (random() < 0.05 ? 700 : 0);
    if (lone) gap *= 0.6;
    at += i === 0 ? 0 : gap;
    return { text, at };
  });
  return { keys, sendAt: at + base * 2.5 * Math.exp(0.25 * gauss()) };
}

type Sentence = [text: string, want: Array<[string, string]>];
const SENTENCES = replay.sentences as unknown as Record<"A" | "B" | "C" | "D", Sentence[]>;
/** 뜻을 더해도 나빠지면 안 되는 254개. D 는 더한 일곱 뜻(#8109)의 문장이라 자를 따로 둔다. */
const FIRST = ["A", "B", "C"] as const;
const MEANS = new Map(replay.catalog.map((item) => [item.id, item.means as string[]]));
const SPEED = { slow: 2.5, normal: 5, fast: 8 };
const SEEDS = [1, 2, 3, 4, 5];

/** 맞게 뜸(떠야 할 글 가운데) · 헛뜸(안 떠야 할 글 가운데) · 깜빡임(보내기 전에 1초도 못 서고 사라진 줄). */
function score(set: Sentence[], perSecond: number, timing = EXPRESSION_SUGGEST_TIMING): { hit: number; wrong: number; blinks: number; runs: number } {
  const count = { hits: 0, wanted: 0, wrongs: 0, unwanted: 0, blinks: 0 };
  set.forEach(([sentence, want], i) => {
    const wants = new Set(want.map(([, meaning]) => meaning));
    for (const seed of SEEDS) {
      const { keys, sendAt } = typed(sentence, perSecond, seed * 1000 + i);
      const screen = new Screen(timing);
      let shown = false;
      let hit = false;
      let since: number | null = null;
      screen.onChange = (now) => {
        const { ids } = screen;
        if (ids.length > 0) {
          shown = true;
          since ??= now;
          hit ||= ids.some((id) => MEANS.get(id)?.some((meaning) => wants.has(meaning)));
        } else if (since !== null) {
          if (now - since < 1000) count.blinks += 1;
          since = null;
        }
      };
      for (const { text, at } of keys) screen.text(text, at);
      screen.until(sendAt);
      if (want.length > 0) {
        count.wanted += 1;
        if (hit) count.hits += 1;
      } else {
        count.unwanted += 1;
        if (shown) count.wrongs += 1;
      }
    }
  });
  return { hit: count.hits / count.wanted, wrong: count.wrongs / count.unwanted, blinks: count.blinks, runs: set.length * SEEDS.length };
}

/** 2026-12-22 에 잰 값: [맞게 뜸의 바닥, 헛뜸의 천장]. 내려가거나 올라가면 빨강이다. 고칠 때 이 표를 새 결과에 맞춰 늦추지 않는다. */
const BAR: Record<"A" | "B" | "C" | "D", Record<keyof typeof SPEED, [number, number]>> = {
  A: { slow: [0.982, 0.113], normal: [0.975, 0.051], fast: [0.971, 0.032] },
  B: { slow: [1, 0.094], normal: [0.99, 0.019], fast: [0.967, 0.007] },
  C: { slow: [0.952, 0.154], normal: [0.934, 0.101], fast: [0.917, 0.085] },
  D: { slow: [0.978, 0.075], normal: [0.964, 0.038], fast: [0.957, 0.015] },
};
const SPEEDS = Object.keys(SPEED) as Array<keyof typeof SPEED>;

describe("문장 254개 재생", () => {
  it("맞게 뜸·헛뜸이 묶음과 빠르기마다 정한 값보다 나쁘지 않고, 깜빡임은 100문장에 5번을 넘지 않는다", () => {
    expect(FIRST.flatMap((name) => SENTENCES[name])).toHaveLength(254);
    for (const speed of SPEEDS) {
      const all = FIRST.map((name) => {
        const result = score(SENTENCES[name], SPEED[speed]);
        const [hit, wrong] = BAR[name][speed];
        expect(result.hit, `${name} ${speed} hit`).toBeGreaterThanOrEqual(hit);
        expect(result.wrong, `${name} ${speed} wrong`).toBeLessThanOrEqual(wrong);
        return result;
      });
      const sum = (key: "blinks" | "runs"): number => all.reduce((total, one) => total + one[key], 0);
      expect((100 * sum("blinks")) / sum("runs"), speed).toBeLessThanOrEqual(5);
    }
  });
  it("더한 일곱 뜻(#8109)의 문장도 정한 값보다 나쁘지 않다", () => {
    for (const speed of SPEEDS) {
      const { hit, wrong } = score(SENTENCES.D, SPEED[speed]);
      const [hitBar, wrongBar] = BAR.D[speed];
      expect(hit, `${speed} hit`).toBeGreaterThanOrEqual(hitBar);
      expect(wrong, `${speed} wrong`).toBeLessThanOrEqual(wrongBar);
    }
  });
  it("이 자는 빨개질 수 있다: 쉬기를 안 기다리면 헛뜸이, 딴말이 되자마자 걷으면 깜빡임이 정한 값을 넘는다", () => {
    const hasty = score(SENTENCES.A, SPEED.normal, { ...EXPRESSION_SUGGEST_TIMING, sure: { times: 0, min: 0, max: 0 } });
    expect(hasty.wrong).toBeGreaterThan(BAR.A.normal[1]);
    const jumpy = score(SENTENCES.C, SPEED.normal, { ...EXPRESSION_SUGGEST_TIMING, stay: 0, past: 1 });
    expect((100 * jumpy.blinks) / jumpy.runs).toBeGreaterThan(5);
  });
  it("「감사팀·안 웃겨·미안하다고·굿즈」는 다 치고 나면 어느 빠르기에서도 줄이 없다", () => {
    for (const text of ["감사팀", "안 웃겨", "미안하다고", "굿즈"]) for (const speed of SPEEDS) for (const seed of SEEDS) {
      const { keys, sendAt } = typed(text, SPEED[speed], seed);
      const screen = new Screen();
      for (const key of keys) screen.text(key.text, key.at);
      expect(screen.until(sendAt + 5000).row, `${text} ${speed} ${seed}`).toBe("-");
    }
  });
  it("한 타를 읽는 데 평균 1ms 안이다: 짧은 글도, 수천 자짜리 긴 글의 끝도", () => {
    // 세 번 재어 가장 빠른 것을 쓴다: 바쁜 기계의 끼어들기를 함수의 값으로 읽지 않는다.
    const mean = (texts: string[]): number => Math.min(...[1, 2, 3].map(() => {
      let state: Pace = initialExpressionSuggestPace();
      const start = performance.now();
      texts.forEach((text, i) => ({ state } = stepExpressionSuggest(state, { type: "text", text, caret: text.length, now: i * 200 }, INDEX)));
      return (performance.now() - start) / texts.length;
    }));
    readExpressionSuggestText("ㅋㅋ", null, INDEX); // 낱말표는 처음 한 번만 펼친다
    expect(mean(SENTENCES.A.flatMap(([text]) => strokesOf(text).map((key) => key.text)))).toBeLessThan(1);
    const long = "오늘 회의에서 정한 일정을 다시 적어요. ".repeat(180);
    expect(long.length).toBeGreaterThan(4000);
    expect(mean(Array.from({ length: 4 }, () => strokesOf("정말 고마워요 다들 수고했어요").map((key) => long + key.text)).flat())).toBeLessThan(1);
  });
});

// 네 가지 업무 문체로 새로 지은 문장이다. 모든 뜻에 그림을 둬서 그림이 없는 탓에 통과하지 않게 한다.
it("업무 문장 200개에서 한 타씩 칠 때 즉시 노출 0줄, 공백이나 문장 끝에서 쉴 때 5줄 이하", () => {
  const lines = Object.values(office).flat();
  expect(lines).toHaveLength(200);
  expect(new Set(lines).size).toBe(200);
  const index = indexExpressionSuggest<ExpressionSuggestCandidate>(
    Object.keys(lexicon.meanings).map((key) => ({ id: key, name: key, displayName: "", tags: [key] })),
  );
  const immediate = new Set<string>();
  const rested = new Set<string>();
  for (const line of lines) {
    const screen = new Screen(EXPRESSION_SUGGEST_TIMING, index);
    let now = 0;
    for (const { text } of strokesOf(line)) {
      screen.text(text, now += 80);
      if (screen.ids.length) immediate.add(line);
      if (text.endsWith(" ") || text === line) {
        // 이 자리에서 쉬었을 경우를 따로 재고, 연속 타자의 상태는 그대로 둔다.
        const { state } = stepExpressionSuggest(screen.state, { type: "tick", now: now + 1200 }, index);
        if (state.shown) rested.add(line);
      }
    }
  }
  expect([...immediate]).toEqual([]);
  expect(rested.size, [...rested].join("\n")).toBeLessThanOrEqual(5);
});
