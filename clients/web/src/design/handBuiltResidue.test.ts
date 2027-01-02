import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// =============================================================================
// 「공용 부품 밖」 잔량 (DS-02, #6017)
//
// 화면이 공용 부품(`design/ui`) 대신 손으로 그린 컨트롤이 **늘지 않게** 천장으로 막는다.
// 소스를 읽어 세고(수를 베끼지 않는다), 폴더 단위 천장보다 늘면 빨갛다. 줄면 통과하고
// 안내 줄만 찍는다 — 「0이 된 줄이 표에 남으면 빨강」은 걸지 않는다: 나란히 도는
// 칸이 같은 표를 고치면 착륙 순서가 서로를 빨갛게 만들기 때문이다(폰
// `designSystem.test.ts` 가 웹 쪽 표에 그 방향을 두지 않은 까닭과 같다).
//
// 천장 표는 이 파일 안 상수로 둔다: `chipVessel.test.ts` 의 `RESIDUE` 와 같은 관례이고,
// 옮기는 칸이 시험과 같은 diff 에서 자기 폴더 줄만 낮춘다.
//
// 세는 단위는 다섯이다(주석·문자열 속 글자는 세지 않도록 TypeScript 구문 트리로 읽는다):
//   button   손 <button>
//   input    손 <input>  (체크·라디오 포함)
//   textarea 손 <textarea>
//   dialogPad <DialogContent> 에 p-* 여백을 덮어쓴 자리
//   outline  variant="outline" (공용 단추의 옛 변형 이름)
//
// 범위: src/features, src/app 의 시험이 아닌 .tsx. 새 폴더는 표에 없으면 0 천장이다.
// =============================================================================

const WEB_SRC = fileURLToPath(new URL("..", import.meta.url));

const KINDS = ["button", "input", "textarea", "dialogPad", "outline"] as const;
type Kind = (typeof KINDS)[number];

/** 폴더(`features/<이름>` · `app`) -> 종류별 천장. 표에 없는 종류·폴더는 0. */
const CEILING: Readonly<Record<string, Partial<Record<Kind, number>>>> = {
  // #8125 ⌘K의 속을 받는 동안 서는 입력칸: 속의 cmdk 입력칸과 모양 · 자리가 같아야 글자와 캐럿을 그대로 넘긴다. 테두리와 높이가 있는
  // 공용 Input으로 바꾸면 넘기는 순간 칸이 튄다.
  app: { input: 1 },
  "features/ade": { button: 4 },
  "features/agentHub": { button: 4, input: 2, textarea: 2 },
  // features/agents: #8126 에이전트를 고르는 목록과 그 판의 전폭 줄 단추 하나(`AgentsPanelRow`, +1). 이웃한 목록 줄처럼 채움으로만 눌려(B4-3) 눌림 스케일이
  // 붙는 공용 Button이 맞지 않는다.
  "features/agents": { button: 10 },
  "features/aiHub": { button: 3, input: 1, dialogPad: 3 },
  // features/appIcon: #8158. button = 고르는 줄 끝의 「만들기」(이웃한 그림 라디오와 같은 칸: 위에 그림, 아래에 이름. 공용 Button의 알약이
  // 설 자리가 아니다). textarea = 부탁하는 글(에이전트 고르는 단추와 한 상자를 쓰는 여러 줄 칸, 공용 여러 줄 부품이 아직 없다).
  "features/appIcon": { button: 1, textarea: 1 },
  "features/attachments": { button: 4, input: 1 },
  "features/auth": { button: 4 },
  "features/channels": { button: 2, input: 1, dialogPad: 1 },
  // features/chat: #7506 시안 I1-d 멘션 자동완성 팝업 하단 「에이전트 추가」 전폭 줄(+1).
  // 공용 Button은 전폭에서 눌림 스케일이 붙어(B4-3) 위 후보 줄과 같은 채움 전용 행 단추로 짠다.
  // features/chat: #8126 이름으로 프로필 또는 정보를 열고, 옆 단추로 에이전트 판을 연다. 머리의 치수를 따른다.
  "features/chat": { button: 9, textarea: 1 },
  "features/common": { button: 1 },
  // features/directory: #8175 프로필 창의 「신고하기」 전폭 줄(+1). 이웃한 관리 줄(정지 · 내보내기)과 같은 채움 전용 줄이라(B4-3) 눌림 스케일이
  // 붙는 공용 Button이 맞지 않는다.
  "features/directory": { button: 3 },
  "features/downloads": { button: 2 },
  "features/emoji": { button: 4, dialogPad: 1 },
  // features/expressions: #8136. button +1 = 이모티콘 창의 전폭 줄 「‘배고파’ 만들기」(확정 시안 「없을 때」). 공용 Button은
  // 전폭에서 눌림 스케일이 붙고(B4-3) `ListRow`는 아바타와 두 층 글의 줄이라, #7506 줄처럼 채움 전용 행 단추로 짠다.
  // input +1 = 입력창 위 등록 줄의 「등록해도 되는 그림이에요」 체크(ADR-0218 D6 저장 권한 확인). 공용 체크 부품이 없다
  // (components.md 「입력」). 켜고 끄는 설정이 아니라 한 번의 확인이라 Switch가 아니고, ExpressionDraftCard의 체크와 같은 꼴이다.
  "features/expressions": { button: 8, input: 6, textarea: 2 },
  "features/github": { input: 3, textarea: 1, dialogPad: 1 },
  // input +1 = 데려오는 에이전트의 사진을 고르는 숨은 파일 칸(#8092). 공용 파일 칸이 없고, 보이는 것은 공용 단추다
  "features/hostedAgents": { button: 1, input: 2, textarea: 1 },
  "features/huddles": { button: 1, input: 1 },
  "features/inbox": { button: 2, textarea: 1 },
  "features/memory": { button: 7, textarea: 1, dialogPad: 1 },
  // features/moderation: #8175 가린 글(시안 A). 하나는 말풍선이 곧 단추다(겹친 장과 흐린 무늬가 제자리의 말풍선이어야 한다). 하나는 말풍선
  // 머리의 전폭 인용 줄이고 이웃한 `QuoteBlock`과 같은 칸이다. 둘 다 공용 Button의 알약과 높이가 설 자리가 아니다.
  // input 1 = 내보내기를 물을 때 함께 고르는 「이 글도 지우기」(ADR-0241 D7). 공용 체크 부품이 없고, 켜고 끄는 설정이 아니라 그 물음 하나에 딸린
  // 고르기라 Switch가 아니다(위 expressions의 체크와 같은 꼴).
  "features/moderation": { button: 2, input: 1 },
  "features/plugins": { button: 1, input: 1 },
  // features/projects: #8202 업무 설명을 제자리에서 고치는 여러 줄 칸. 공용 여러 줄 부품이 아직 없다.
  "features/projects": { textarea: 1 },
  "features/releaseNotes": { dialogPad: 1 },
  "features/reminders": { textarea: 1, dialogPad: 3 },
  "features/routing": { button: 1, input: 1 },
  "features/scheduled": { textarea: 1, dialogPad: 4 },
  // features/settings: #7470 밖으로 보내는 알림의 채널 다중 선택 · 본문 포함 체크박스 둘(공용 부품에 Checkbox가 없다).
  // features/settings: #6245 입어 보기 띠(ThemeTryOnBar)의 전폭 얇은 띠 단추 하나(8→9). 높이 6px의 장식 띠가 곧 단추라
  // 공용 Button(press 스케일·40px 규격)을 쓸 수 없고, 전폭 행 규칙(B4-3)상 스케일 없는 채움 눌림이 필요하다.
  "features/settings": { button: 9, input: 15, textarea: 1, dialogPad: 5 },
  // features/sidebar: #6657 시안 5 K1 레일 타일(20)에서 #6673 아이콘 단추 9곳을 IconButton으로 옮겨 11.
  // #8124 아직 대화가 없는 개인 에이전트의 DM 줄(+1): 갈 주소가 없고 누르면 대화를 만드는 줄이라 링크인 SidebarRow를 쓸 수 없다.
  // 이웃 DM 줄과 같은 상자(`sidebar-row`)의 전폭 줄이라 눌림 스케일이 붙는 공용 Button도 맞지 않는다(B4-3).
  // #8125 접힌 레일의 「찾거나 시키기」 문(+1): 갈 주소가 없고 칸을 여는 일이라 이웃 목적지 줄(RailLink)이 될 수 없다. 그림 대신 얼굴이
  // 서는 칸(`rail-item`)이고 이웃과 같은 채움 눌림이어야 해서 공용 Button · IconButton도 맞지 않는다.
  "features/sidebar": { button: 13, input: 1, dialogPad: 5 },
  "features/timeline": { button: 20, input: 1, textarea: 2, dialogPad: 3 },
  // features/updates: #8126 물음 ③ C. 「업데이트」 단추는 「찾거나 시키기」 칸과 같은 유리 한 줄(접으면 44 × 36의 같은 면)이고, 왼쪽부터 차오르는 면이
  // 그 안에 선다. 공용 Button은 높이 · 반경 · 여백 · 굵기를 모두 덮어써야 하고 전폭에서 눌림 스케일이 붙는다(B4-3).
  "features/updates": { button: 1 },
  // features/welcome: #6839 모양 장(O2)의 그림 카드 라디오 둘(색 구성 카드 · 목록을 못 받았을 때의 기본 테마 타일).
  // 공용 부품에 그림 카드 라디오가 없고, 설정 갤러리 타일(`ThemeTile`)과 같은 `radio-cover` 꼴이다.
  // input +1 = #8091 연결할 에이전트를 여럿 고르는 그림 카드 체크(시안 O4). 공용 체크 부품이 없고, 켜고 끄는 설정이 아니라
  // 「계속」이 이을 것을 고르는 자리다.
  "features/welcome": { button: 4, input: 3, dialogPad: 3 },
  "features/work": { button: 9, textarea: 1 },
  // features/workbench: #8091 대화 옆 터미널의 탭(`role=tab`: 이름 · 상태 점 · 공유 표지가 한 단추 안에 선다)과 그 안의 16px ×(마우스만 쓴다.
  // 키보드는 탭에서 Delete, 터미널에서 ⌘W다). 공용 아이콘 단추의 가장 작은 크기(28)는 탭 안에 들어가지 않는다.
  "features/workbench": { button: 11, input: 1, textarea: 2, dialogPad: 2 },
  "features/workConsole": { button: 1 },
  // features/workItems: #7269 시안 W8 「중간 과정 n개 펼치기」 — 테두리 있는 전폭 줄 + 줄 끝 화살표. 공용 Button은 전폭에서 눌림 스케일이 붙어(B4-3) 채움만 하는 줄 단추로 짠다.
  // features/workItems: #8146 보기 줄의 바로 거르기 · 거르기 · 묶기(글 · 수 · 고른 표시가 한 단추 안에 서고 고르면 흰 면이 된다)와 속성 표의 값 단추(값이 곧 단추,
  // 폭을 다 쓰는 왼쪽 맞춤). 공용 Button의 굵은 가운데 글 · 누름 크기 효과가 맞지 않아 채움만 하는 단추로 짠다(1→5).
  // features/workItems: #8080 input 1 = 프로젝트로 옮길 업무를 줄에서 여럿 고르는 체크(확정 시안 5A). 공용 체크 부품이 없고, 켜고 끄는 설정이 아니라
  // 「프로젝트로 옮기기」가 옮길 것을 고르는 자리라 Switch가 아니다(위 welcome · moderation의 체크와 같은 꼴).
  "features/workItems": { button: 5, input: 1 },
  "features/workspace": { button: 1 },
  "features/workTab": { button: 4 },
};

/** 종류마다 대신 쓸 공용 부품. 실패 문장이 이것을 이름으로 가리킨다. */
const SHARED: Readonly<Record<Kind, string>> = {
  button: "Button(design/ui/button)",
  input: "Input(design/ui/input) · 켜고 끄기는 Switch",
  textarea: "Input 과 같은 입력 그릇(공용 여러 줄 부품은 아직 없다)",
  dialogPad: "DialogContent 의 기본 여백(className 의 p-* 를 빼기)",
  outline: 'Button variant="secondary"',
};

const fix = (kind: Kind): string =>
  `공용 부품을 쓰거나(${SHARED[kind]}), 고유 표면이면 표를 올리고 이유를 적는다`;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx$/.test(p) && !/\.test\.tsx$/.test(p)) out.push(p);
  }
  return out;
}

function folderOf(rel: string): string {
  const parts = rel.split("/");
  return parts[0] === "features" ? `features/${parts[1]}` : parts[0];
}

// `p-4` `px-2` `md:pt-1` `!p-0` 등 여백 유틸. `placeholder-` `pointer-` 는 `p` 뒤가 달라 걸리지 않는다.
const PAD = /(^|[\s:!"'`])-?p[xytblrse]?-[\w[]/;

function countFile(src: string): Record<Kind, number> {
  const c: Record<Kind, number> = {
    button: 0,
    input: 0,
    textarea: 0,
    dialogPad: 0,
    outline: 0,
  };
  const sf = ts.createSourceFile("f.tsx", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (n: ts.Node): void => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(sf);
      if (tag === "button" || tag === "input" || tag === "textarea") c[tag]++;
      if (tag === "DialogContent") {
        const cls = n.attributes.properties.find(
          (a): a is ts.JsxAttribute =>
            ts.isJsxAttribute(a) && a.name.getText(sf) === "className"
        );
        if (cls?.initializer && PAD.test(cls.initializer.getText(sf))) c.dialogPad++;
      }
    }
    if (
      ts.isJsxAttribute(n) &&
      n.name.getText(sf) === "variant" &&
      n.initializer &&
      ts.isStringLiteral(n.initializer) &&
      n.initializer.text === "outline"
    )
      c.outline++;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return c;
}

function sweep(): { files: number; byFolder: Map<string, Record<Kind, number>> } {
  const byFolder = new Map<string, Record<Kind, number>>();
  let files = 0;
  for (const root of ["features", "app"]) {
    for (const f of walk(join(WEB_SRC, root))) {
      files++;
      const folder = folderOf(relative(WEB_SRC, f));
      const cur =
        byFolder.get(folder) ??
        ({ button: 0, input: 0, textarea: 0, dialogPad: 0, outline: 0 } as Record<Kind, number>);
      const got = countFile(readFileSync(f, "utf8"));
      for (const k of KINDS) cur[k] += got[k];
      byFolder.set(folder, cur);
    }
  }
  return { files, byFolder };
}

describe("공용 부품 밖 잔량 천장 (#6017)", () => {
  const { files, byFolder } = sweep();

  it("소스를 실제로 읽었다 — 읽은 파일이 0이면 실패", () => {
    expect(files).toBeGreaterThan(0);
    expect(byFolder.size).toBeGreaterThan(0);
    // 훑기가 눈멀지 않았다는 증거: 천장 표의 합이 0이 아니면 실제 수도 0일 수 없다.
    const total = KINDS.reduce(
      (s, k) => s + [...byFolder.values()].reduce((a, r) => a + r[k], 0),
      0
    );
    expect(total).toBeGreaterThan(0);
  });

  for (const kind of KINDS) {
    it(`${kind}: 폴더마다 천장을 넘지 않는다`, () => {
      const over: string[] = [];
      const room: string[] = [];
      for (const [folder, row] of [...byFolder].sort(([a], [b]) => a.localeCompare(b))) {
        const cap = CEILING[folder]?.[kind] ?? 0;
        if (row[kind] > cap) over.push(`${folder}: ${row[kind]} > 천장 ${cap}`);
        else if (row[kind] < cap) room.push(`${folder}: ${row[kind]} < 천장 ${cap}`);
      }
      if (room.length > 0)
        console.info(`[${kind}] 천장보다 낮아진 폴더 — 옮기는 칸이 낮춘다: ${room.join(" · ")}`);
      expect(over, `[${kind}] 손으로 그린 것이 늘었다 — ${fix(kind)}`).toEqual([]);
    });
  }
});
