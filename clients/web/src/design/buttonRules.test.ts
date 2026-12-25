import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { contrast } from "@momo/core/design/color";
import { CONTROL_LOOK } from "@momo/core/design/controlLook";
import { THEMES } from "@momo/core/design/themes";

/**
 * 단추의 모양과 차례는 부품과 토큰이 정한다 (ADR-0189 증보 9, owner 2026-12-24, #8126).
 *
 * 앞서 보조 단추의 회색은 회색 칸 위에서 사라졌고(「놓기」 1.05:1), 그때마다 부르는 쪽이 면과 그림자를 손으로 다시 입혔다. 손질을 잊은 자리는
 * 단추로 보이지 않았다. 거꾸로 눌리지 않는 꼬리표가 테두리를 둘러 단추처럼 읽혔고, 주 단추는 화면마다 왼쪽이거나 오른쪽이었다.
 * 이 파일은 다섯 가지가 어긋나면 빨개진다: 테두리의 세기 · 부르는 쪽의 덧칠 · 주 단추의 자리 · 꼬리표의 테두리 · 창 발치에서 취소보다 작은 확인.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const CSS = readFileSync(join(SRC, "design/tokens.css"), "utf8");

/** 공용 단추에 제 면을 입혀도 되는 자리. 까닭이 있는 것만 적는다. */
const PAINTED: Record<string, string> = {
  "features/channels/AddChannelMemberDialog.tsx": "나눔 단추의 고른 칸",
  "features/huddles/HuddleJoinPill.tsx": "허들 참가의 초록 · 가득 참",
  "features/plugins/PluginSection.tsx": "고르기 전의 확정 단추(까닭을 말하는 글자의 대비)",
  "features/settings/appearance/TryOnHeadSlot.tsx": "대화 위에 뜨는 입어 보기 알약",
  "features/timeline/ReactionChips.tsx": "반응 알약",
  "features/updates/UpdateButton.tsx": "업데이트 알약의 신호색",
  "features/workItems/WorkItemsRoute.tsx": "고른 탭의 채움",
};
const PAINT = /^(?:[a-z-]+:)*(?:bg-(?!transparent$)|shadow-|border(?:-|$)|band-surface$)/;

interface Found {
  painted: string[];
  misplaced: string[];
  framedTags: string[];
  handmade: string[];
  smallConfirms: string[];
}

const words = (node: ts.Node): string => {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) out.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out.join(" ");
};
const opening = (n: ts.Node) => (ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null);
const attribute = (o: ts.JsxOpeningLikeElement, name: string): ts.Node | undefined => {
  for (const a of o.attributes.properties) if (ts.isJsxAttribute(a) && a.name.getText() === name) return a.initializer ?? a;
  return undefined;
};
/** 한 갈래에 함께 설 수 있는 자식들. 삼항의 두 갈래는 따로 본다. */
type Slot = ts.JsxOpeningLikeElement | Slot[][];
const slots = (children: readonly ts.Node[]): Slot[] =>
  children.flatMap((c): Slot[] => {
    const o = opening(c);
    if (o) return [o];
    if (ts.isJsxFragment(c)) return slots(c.children);
    if (ts.isJsxExpression(c)) return c.expression ? slots([c.expression]) : [];
    if (ts.isParenthesizedExpression(c)) return slots([c.expression]);
    if (ts.isBinaryExpression(c)) return slots([c.right]);
    if (ts.isConditionalExpression(c)) return [[slots([c.whenTrue]), slots([c.whenFalse])]];
    return [];
  });
/** 공용 단추를 감싼 부품이 `variant` 없이 그리는 종류. 저장은 늘 주 단추이고, 확인을 묻는 단추는 보조다. */
const WRAPPED: Record<string, string> = { Button: "default", SaveButton: "default", CopyButton: "outline", ConfirmButton: "secondary" };
const strength = (o: ts.JsxOpeningLikeElement): "primary" | "lesser" | null => {
  const plain = WRAPPED[o.tagName.getText()];
  if (plain === undefined) return null;
  const size = attribute(o, "size");
  if (size && words(size) === "icon") return null;
  const variant = attribute(o, "variant");
  const names = variant ? words(variant).split(" ").filter(Boolean) : [plain];
  if (names.length === 0) return null;
  // 조건에 따라 주가 되는 단추도 주 단추의 자리에 선다.
  return names.some((n) => n === "default" || n === "destructive") ? "primary" : "lesser";
};
/** 주 단추 뒤에 그보다 약한 글자 단추가 서는가. */
const primaryFirst = (row: Slot[], seen = false): boolean => {
  for (const s of row) {
    if (Array.isArray(s)) {
      if (s.some((branch) => primaryFirst(branch, seen))) return true;
      const flat = (x: Slot[]): ts.JsxOpeningLikeElement[] => x.flatMap((y) => (Array.isArray(y) ? y.flatMap(flat) : [y]));
      if (s.flatMap(flat).some((o) => strength(o) === "primary")) seen = true;
    } else if (strength(s) === "primary") seen = true;
    else if (seen && strength(s) === "lesser") return true;
  }
  return false;
};

export function inspect(name: string, source: string): Found {
  const found: Found = { painted: [], misplaced: [], framedTags: [], handmade: [], smallConfirms: [] };
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const at = (n: ts.Node) => `${name}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const consts = new Map<string, string>();
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isStringLiteralLike(n.initializer)) consts.set(n.name.text, n.initializer.text);
    ts.forEachChild(n, collect);
  };
  collect(file);
  const named = (node: ts.Node): string => {
    const out: string[] = [];
    const walk = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) out.push(consts.get(n.text) ?? "");
      ts.forEachChild(n, walk);
    };
    walk(node);
    return out.join(" ");
  };
  const visit = (n: ts.Node): void => {
    // 부품을 쓰지 못하는 링크 · 전폭 줄도 옛 회색 면 대신 같은 면(`bg-control control-edge`)을 입는다.
    if (ts.isStringLiteralLike(n) && /(?:^| )rounded-/.test(n.text) && /(?:^| )bg-surface-muted(?: |$)/.test(n.text) && /(?:^| )hover:bg-surface-hover(?: |$)/.test(n.text))
      found.handmade.push(at(n));
    const o = opening(n);
    if (o) {
      const tag = o.tagName.getText();
      const className = attribute(o, "className");
      const classes = className ? words(className).split(/\s+/).filter(Boolean) : [];
      // 띠의 단추(`actionClassName`)도, 파일 위에 이름으로 빼 둔 클래스도 부르는 쪽의 덧칠이다.
      const action = attribute(o, "actionClassName");
      const worn = [...(tag === "Button" && className ? [className] : []), ...(action ? [action] : [])];
      if (worn.some((w) => `${words(w)} ${named(w)}`.split(/\s+/).some((c) => PAINT.test(c)))) found.painted.push(at(n));
      // 발치가 스스로 세우는 취소(`cancelLabel`)는 보통 크기다. 그 옆에 작은 단추를 두면 확인이 취소보다 작아진다.
      if (tag === "DialogFooter" && attribute(o, "cancelLabel") && ts.isJsxElement(n)) {
        const inFooter = (x: Slot[]): ts.JsxOpeningLikeElement[] => x.flatMap((y) => (Array.isArray(y) ? y.flatMap(inFooter) : [y]));
        for (const b of inFooter(slots(n.children))) {
          const size = attribute(b, "size");
          if (size && words(size) === "sm") found.smallConfirms.push(at(b));
        }
      }
      // 세로로 쌓는 자리는 위가 먼저다. 부품(ButtonRow · DialogFooter)은 스스로 차례를 세운다.
      const stacked = classes.some((c) => c === "flex-col" || c === "onboarding-frame-col");
      if (/^[a-z]/.test(tag) && !stacked && ts.isJsxElement(n) && primaryFirst(slots(n.children))) found.misplaced.push(at(n));
      const has = (re: RegExp) => classes.some((c) => re.test(c));
      if (
        tag === "span" &&
        !attribute(o, "onClick") &&
        !attribute(o, "aria-hidden") &&
        has(/^(?:border(?:-(?!transparent$)|$)|ring-1$)/) &&
        has(/^rounded-(?:sm|md|full)$/) &&
        has(/^text-(?:meta|timestamp)$/) &&
        has(/^px-/) &&
        !has(/^(?:peer|cursor-pointer|tap-target|flex-col|w-full)/)
      )
        found.framedTags.push(at(n));
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [path] : [];
  });
}
const all = sources(SRC).map((path) => {
  const name = relative(SRC, path).replaceAll("\\", "/");
  return { name, ...inspect(name, readFileSync(path, "utf8")) };
});

describe("단추의 모양과 차례 (ADR-0189 증보 9)", () => {
  it("부르는 쪽은 공용 단추의 면 · 그림자 · 테두리를 다시 입히지 않는다", () => {
    const painted = all.filter((f) => f.painted.length > 0);
    expect(painted.filter((f) => !(f.name in PAINTED)).flatMap((f) => f.painted)).toEqual([]);
    // 까닭이 사라진 예외는 지운다.
    expect(Object.keys(PAINTED).filter((name) => !painted.some((f) => f.name === name))).toEqual([]);
    expect(all.flatMap((f) => f.handmade)).toEqual([]);
  });

  it("나란히 선 단추에서 주 단추는 오른쪽 끝이다", () => {
    // WorkPanel 의 두 동사는 함께 주 단추가 되지 않는다(이어서 보기 · 인수 가운데 하나).
    expect(all.filter((f) => f.name !== "features/work/WorkPanel.tsx").flatMap((f) => f.misplaced)).toEqual([]);
  });

  it("눌리지 않는 꼬리표는 테두리를 두르지 않는다", () => {
    expect(all.flatMap((f) => f.framedTags)).toEqual([]);
    const workTag = /\n\.work-tag \{[^}]*\}/.exec(readFileSync(join(SRC, "design/styles/work-projects.css"), "utf8"))?.[0] ?? "";
    expect(workTag).toContain("background-color: var(--tag-fill)");
    expect(workTag).not.toMatch(/box-shadow|border:/);
  });

  it("창 발치의 확인 단추는 취소보다 작지 않다", () => {
    expect(all.flatMap((f) => f.smallConfirms)).toEqual([]);
  });

  it("검사 자신이 잡는다", () => {
    const row = (a: string, b: string) => inspect("x.tsx", `<div className="flex">${a}${b}</div>`).misplaced.length;
    const primary = "<Button>저장</Button>";
    const cancel = '<Button variant="ghost">취소</Button>';
    expect([row(primary, cancel), row(cancel, primary), row(primary, `{open && ${cancel}}`), row(`{open ? ${primary} : ${cancel}}`, "")]).toEqual([1, 0, 1, 0]);
    // 단추를 감싼 부품도 같은 차례를 지킨다.
    const [save, copy, ask] = ["<SaveButton />", '<CopyButton variant="default" />', "<ConfirmButton />"] as const;
    expect([row(save, cancel), row(save, ask), row(copy, cancel), row(ask, save), row("<CopyButton />", primary)]).toEqual([1, 1, 1, 0, 0]);
    expect(inspect("x.tsx", '<Button variant="secondary" className="shrink-0 bg-surface shadow-sm">x</Button>').painted).toHaveLength(1);
    expect(inspect("x.tsx", '<InlineBanner actionClassName="band-surface bg-surface shadow-sm" />').painted).toHaveLength(1);
    expect(inspect("x.tsx", 'const worn = "shrink-0 bg-surface"; const x = <Button className={cn(worn, off && "opacity-50")}>x</Button>;').painted).toHaveLength(1);
    expect(inspect("x.tsx", '<span className="rounded-sm border border-line px-1 text-meta">x</span>').framedTags).toHaveLength(1);
    expect(inspect("x.tsx", '<span className="rounded-full px-2 text-meta ring-1 ring-line">x</span>').framedTags).toHaveLength(1);
    expect(inspect("x.tsx", '<a className="rounded-md bg-surface-muted px-3 hover:bg-surface-hover">x</a>').handmade).toHaveLength(1);
    const footer = (button: string) => inspect("x.tsx", `<DialogFooter cancelLabel="취소">{busy ? null : ${button}}</DialogFooter>`).smallConfirms.length;
    expect([footer('<Button size="sm">지우기</Button>'), footer("<Button>지우기</Button>")]).toEqual([1, 0]);
  });

  it("보조 단추의 테두리는 제 면 위 1.9 이상, 어느 면 위에서도 1.7 이상이다 (테마 셋 × 두 모드)", () => {
    const share = (name: string) => {
      const m = new RegExp(`--${name}: light-dark\\((.*)\\);`).exec(CSS)?.[1] ?? "";
      return [...m.matchAll(/var\(--ink\) (\d+)%/g)].map((x) => Number(x[1]) / 100);
    };
    const [light, dark] = share("control-line") as [number, number];
    const [darkFill] = share("control-fill") as [number];
    // 폰이 읽는 값(core)과 웹의 토큰은 같은 수다.
    expect({ light: { fill: 0, line: light }, dark: { fill: darkFill, line: dark } }).toEqual(CONTROL_LOOK);
    const mix = (from: string, to: string, t: number) =>
      "#" + [1, 3, 5].map((i) => Math.round(parseInt(from.slice(i, i + 2), 16) * (1 - t) + parseInt(to.slice(i, i + 2), 16) * t).toString(16).padStart(2, "0")).join("");
    const weak: string[] = [];
    for (const [id, theme] of Object.entries(THEMES))
      for (const mode of ["light", "dark"] as const) {
        const c = theme[mode].color;
        const fill = mode === "light" ? c.surface : mix(c.surface, c.ink, darkFill);
        const line = mix(fill, c.ink, mode === "light" ? light : dark);
        const seen = { fill: contrast(line, fill), surface: contrast(line, c.surface), sheet: contrast(line, c.sheet), muted: contrast(line, c["surface-muted"]) };
        if (seen.surface < 1.9 || seen.sheet < 1.7 || seen.muted < 1.7) weak.push(`${id} ${mode} ${JSON.stringify(seen)}`);
      }
    expect(weak).toEqual([]);
  });
});
