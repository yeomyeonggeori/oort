import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeQr } from "../../lib/qr";
import held from "./__fixtures__/join-page-scripts.json";
import { parseJoinDeepLink, parseJoinFromPageUrl } from "./deepLink";
import { classifyEntry, serverLabel } from "./entryInput";

// 서버가 그리는 초대 페이지(ADR-0243, #4253)는 앱의 묶음을 쓰지 않아서, QR 함수와 기기를 가르는 규칙과 주소를 만드는 규칙을
// 자기 글 안에 한 벌 더 갖는다. 여기서 서버의 그 세 파일을 실제로 돌려 앱의 것과 견준다. 파일의 해시도 함께 적어 두고 서버의
// 시험이 붙든다(join_page/tests.rs): 서버 쪽 글만 고치면 거기서 빨강이 되어 이 시험으로 오고, 앱의 함수만 고치면 여기서
// 빨강이 된다. 그 셋을 쓰는 page.js 는 맨 아래에서 통째로 돌려 눌러 본다.

// Read repository sources in Vitest only, as in channels/model.test.ts.
const nodeModule = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>;
const { readFileSync } = await nodeModule<{ readFileSync(path: URL, encoding: "utf8"): string }>("node:fs");
const { createHash } = await nodeModule<{ createHash(name: string): { update(text: string): { digest(as: "hex"): string } } }>("node:crypto");
// eslint-disable-next-line no-restricted-syntax
const PAGE = new URL("../../../../../server-rust/bins/momo-server/src/routes/join_page/", (import.meta as unknown as { url: string }).url);
const source = (file: string) => readFileSync(new URL(file, PAGE), "utf8");
/** 페이지의 스크립트 한 파일이 만드는 함수 하나. */
const made = <T>(file: string, name: string) => new Function(`"use strict";\n${source(file)}\nreturn ${name};`)() as T;

/** page.js 가 만지는 만큼만 흉내 낸 맥의 페이지. 무엇이 서 있고 초점이 어디인지를 이름으로 말한다. */
function openedOnAMac() {
  const standing = new Set(["told", "ways", "web", "say"]);
  let focus = "body";
  let clicked: (event: unknown) => void = () => undefined;
  /** 조각의 이름 → 그 조각이 세우는 것의 이름. */
  const named = (piece: string) => (piece === "piece-mac" ? "app-ways" : piece.replace(/^piece-|-mac$/g, ""));
  const add = (one: { id: string }) => standing.add(one.id);
  const remove = (id: string) => {
    standing.delete(id);
    if (focus === id) focus = "body";
  };
  const part = (id: string): Record<string, unknown> & { id: string } => ({
    id,
    dataset: {},
    textContent: id === "told" ? '{"code":"made-up"}' : "",
    content: { cloneNode: () => part(named(id)) },
    querySelectorAll: () => [],
    querySelector: (what: string) => (what === "b" ? part("b") : what === ".app-ways" && standing.has("app-ways") ? part("app-ways") : null),
    prepend: add,
    append: add,
    after: add,
    remove: () => remove(id),
    replaceWith: (one: { id: string }) => {
      remove(id);
      add(one);
    },
    focus: () => (focus = id),
    scrollIntoView: () => undefined,
  });
  type Part = ReturnType<typeof part>;
  const document = {
    documentElement: { lang: "ko" },
    getElementById: (id: string) => (id.startsWith("piece-") || standing.has(id) ? part(id) : null),
    querySelector: (what: string) => (what === ".cometto" ? part("cometto") : null),
    querySelectorAll: () => [],
    addEventListener: (_: string, heard: typeof clicked) => (clicked = heard),
  };
  const script = ["device.js", "address.js", "qr.js", "page.js"].map(source).join("\n");
  new Function("document", "navigator", "location", `"use strict";\n${script}`)(
    document,
    { userAgent: "Mozilla/5.0 (Macintosh)", platform: "MacIntel", maxTouchPoints: 0 },
    new URL("https://team.example.com/join?code=made-up"),
  );
  return {
    /** `where` 안의 단추를 글쇠로 누른다: 초점이 거기 있다가, 그것이 사라지면 잃는다. */
    press(what: "app" | "get", where: string) {
      focus = where;
      const pressed: Part = { ...part(where), dataset: { [what]: "" }, closest: () => (where === "app-ways" ? part(where) : null) };
      clicked({ target: { closest: () => pressed } });
    },
    now: () => ({ standing: ["app-ways", "steps", "tried"].filter((id) => standing.has(id)), focus }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("초대 페이지의 스크립트 (ADR-0243 D8)", () => {
  it("적어 둔 해시가 서버에 있는 글의 것이다", () => {
    const now = Object.fromEntries(Object.keys(held.sha256).map((file) => [file, createHash("sha256").update(source(file)).digest("hex")]));
    expect(now).toEqual(held.sha256);
  });

  it("페이지가 그리는 QR은 앱이 그리는 QR과 칸까지 같다", () => {
    const qrModules = made<(text: string) => boolean[][]>("qr.js", "qrModules");
    const code = "Zr7-mAdE_uP-fOr-A-tEsT_oNlY-0qXw";
    const seen = new Set<number>();
    const same = (text: string) => {
      const app = encodeQr(text);
      seen.add(app.version);
      expect(qrModules(text), text).toEqual(app.modules);
    };
    // 서버 이름이 짧은 것부터 가장 긴 것까지, 그리고 판의 경계마다 다른 글.
    for (const host of ["a.co", "team.example.com", "192.168.0.12:8080", "[2001:db8::1]:8443", `${"long-name.".repeat(24)}example.com`]) {
      for (const scheme of ["https", "http"]) same(`${scheme}://${host}/join?code=${code}`);
    }
    for (let length = 1; length <= 360; length += 7) same(`${code}${"초대 Invite 0123 ".repeat(40)}`.slice(0, length));
    expect(seen.size).toBeGreaterThanOrEqual(14);
    expect(() => qrModules("a".repeat(2_000))).toThrow();
  });

  it("페이지가 만드는 주소를 앱이 그 서버와 그 코드로 읽는다", () => {
    type Opened = Pick<URL, "origin" | "protocol" | "host">;
    const addressesOf = made<(opened: Opened, code?: string) => { link: string; app: string; server: string }>("address.js", "addressesOf");
    const code = "Zr7-mAdE_uP-fOr-A-tEsT_oNlY-0qXw";
    for (const origin of ["https://team.example.com", "https://team.example.com:8443", "http://192.168.0.12:8080"]) {
      const { link, app, server } = addressesOf(new URL(`${origin}/join?code=${code}&from=elsewhere`), code);
      // QR과 「주소 복사」: 이 페이지의 주소 그대로이고, 군더더기는 없다.
      expect(link).toBe(`${origin}/join?code=${code}`);
      expect(parseJoinFromPageUrl(link)).toEqual({ serverUrl: "", inviteCode: code });
      // 앱을 여는 주소: 서버와 코드가 모두 들어 있다.
      expect(app.startsWith("oort://join?")).toBe(true);
      expect(parseJoinDeepLink(app)).toEqual({ serverUrl: origin, inviteCode: code });
      expect(classifyEntry(app)).toEqual({ kind: "invite", serverUrl: origin, inviteCode: code });
      // 「직접 입력」: 보이는 대로 앱에 옮겨 적으면 그 서버다. https가 아닌 주소만 앞머리까지 보인다.
      expect(server).toBe(origin.startsWith("https:") ? serverLabel(origin) : origin);
      expect(classifyEntry(server)).toEqual({ kind: "server", base: origin });
      expect(classifyEntry(code)).toEqual({ kind: "invite", serverUrl: "", inviteCode: code });
      // 쓸 수 없는 초대의 「oort에서 로그인」: 서버만 알려 준다.
      const bare = addressesOf(new URL(`${origin}/join`));
      expect(bare.app).not.toContain("code");
      expect(classifyEntry(bare.app)).toEqual({ kind: "server", base: origin });
    }
  });

  it("끝나는 날은 읽는 사람이 있는 곳의 날이다", () => {
    const untilHere = made<(told: { until: string; ends: number }, language: string, timeZone?: string) => string>("address.js", "untilHere");
    const ends = Date.UTC(2026, 11, 31, 15, 30); // 서울은 1월 1일 0시 30분, 뉴욕은 12월 31일 오전.
    const says = (until: string, language: string, zone?: string) => untilHere({ until, ends }, language, zone);
    expect(says("{day}까지 · 한 명", "ko", "Asia/Seoul")).toBe("1월 1일까지 · 한 명");
    expect(says("{day}까지 · 한 명", "ko", "America/New_York")).toBe("12월 31일까지 · 한 명");
    expect(says("Until {day} · 1 person", "en", "America/New_York")).toBe("Until December 31 · 1 person");
    expect(says("{day}まで", "ja", "Asia/Tokyo")).toBe("1月1日まで");
    expect(says("有效期至{day}", "zh-Hans", "Asia/Shanghai")).toBe("有效期至12月31日");
    expect(says("有效至{day}", "zh-Hant", "Asia/Taipei")).toBe("有效至12月31日");
    expect(says("Hasta el {day}", "es", "America/Mexico_City")).toBe("Hasta el 31 de diciembre");
    expect(says("Jusqu’au {day}", "fr", "Europe/Paris")).toBe("Jusqu’au 31 décembre");
    // 시간대를 말하지 않으면 브라우저의 것이다.
    expect(says("{day}", "ko")).toBe(says("{day}", "ko", Intl.DateTimeFormat().resolvedOptions().timeZone));
  });

  it("맥 · 아이폰과 아이패드 · 그 밖을 가른다", () => {
    const deviceOf = made<(device: { agent: string; platform: string; touches: number }) => string>("device.js", "deviceOf");
    const SAFARI = "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5";
    const MAC = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${SAFARI} Safari/605.1.15`;
    for (const [name, agent, platform, touches, device] of [
      ["맥 사파리", MAC, "MacIntel", 0, "mac"],
      ["맥 크롬(새 이름)", MAC, "macOS", 0, "mac"],
      ["아이폰 사파리", `Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) ${SAFARI} Mobile/15E148 Safari/604.1`, "iPhone", 5, "ios"],
      ["아이폰의 메신저 안", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 KAKAOTALK 25.1.0", "iPhone", 5, "ios"],
      ["맥이라고 말하는 아이패드", MAC, "MacIntel", 5, "ios"],
      ["옛 아이패드", `Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) ${SAFARI} Safari/604.1`, "iPad", 5, "ios"],
      ["안드로이드", "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36", "Linux armv81", 5, "other"],
      ["손가락 화면이 있는 윈도우", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36", "Win32", 10, "other"],
      ["리눅스", "Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/140.0", "Linux x86_64", 0, "other"],
      ["아무 말도 하지 않는 브라우저", "", "", 0, "other"],
    ] as const) {
      expect(deviceOf({ agent, platform, touches }), name).toBe(device);
    }
  });

  it("앱을 받으러 가면 남은 두 걸음이 서고 초점이 그리로 간다", () => {
    vi.useFakeTimers();
    const page = openedOnAMac();
    expect(page.now().standing).toEqual(["app-ways"]);
    page.press("get", "app-ways");
    expect(page.now()).toEqual({ standing: ["steps"], focus: "steps" });
    page.press("app", "steps");
    vi.advanceTimersByTime(700);
    expect(page.now().standing).toEqual(["steps", "tried"]);
    // 「안 열렸나요?」의 「앱 받기」: 누른 단추는 사라지고 두 걸음은 이미 서 있다.
    page.press("get", "tried");
    expect(page.now()).toEqual({ standing: ["steps"], focus: "steps" });
  });

  it("앱을 받으러 간 사람에게 뒤늦게 「안 열렸나요?」라고 묻지 않는다", () => {
    vi.useFakeTimers();
    const page = openedOnAMac();
    page.press("app", "app-ways");
    vi.advanceTimersByTime(300);
    page.press("app", "app-ways");
    vi.advanceTimersByTime(300);
    page.press("get", "app-ways");
    vi.advanceTimersByTime(5_000);
    expect(page.now()).toEqual({ standing: ["steps"], focus: "steps" });
  });
});
