import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 컨트롤 경계는 `--line` 이 아니라 `--line-strong` 이다 (#1210 D1).
 *
 * ## 왜 grep 이 못 잡았나
 *
 * `tokens.css:33-34` 가 규칙을 선언한다 — `--line` 은 **나누고**, `--line-strong` 은
 * **컨트롤을 그린다**(WCAG 1.4.11 의 3:1). `tokens.contrast.test.ts` 는 그 **토큰
 * 쌍**을 두 스킴에서 재고 있었다. 없던 것은 그 사이다: 어느 컴포넌트가 어느 쪽을
 * 쓰는지 아무도 안 봤다. 실측 사용 빈도는 `border-line` 198회 · `border-line-strong`
 * 18회이고, 셸 프리플라이트도 이것을 분류할 수 없다 — 「이 테두리가 컨트롤 경계인가」
 * 는 문법 질문이 아니라 **의미 질문**이라 정규식이 답할 수 없기 때문이다.
 *
 * 그래서 감사(2026-08-09 §B-4 ①)가 특정한 위반은 사람이 픽셀을 샘플링해 찾았다:
 * `button.tsx` 의 `secondary` 가 경계 1.32/1.43:1 · 채움 1.07/1.10:1 로 **둘 다**
 * 3:1 미달이었고, 바로 아래 형제 `outline` 은 같은 모양으로 규칙을 지키고 있었다.
 *
 * ## 이 파일이 하는 일
 *
 * 의미 질문을 **한 번만** 사람이 답하고, 그 답을 표로 고정한다. `design/ui/` 는
 * 프리미티브 디렉터리라 파일 수가 적고 각각이 컨트롤인지 컨테이너인지가 분명하다.
 * 표에 없는 프리미티브가 생기면 통과할 수 없으므로, 다음 사람은 새 파일을 어느
 * 쪽에 넣을지 **판정하지 않고는** 초록을 얻지 못한다.
 *
 * 숫자는 여기서 다시 재지 않는다. `--line-strong` 이 컨트롤이 설 수 있는 모든
 * 표면에서 3:1 을 넘는다는 사실은 `tokens.contrast.test.ts` 의
 * "control borders meet the 3:1 non-text minimum" 이 이미 두 스킴에서 진다. 이
 * 파일이 지는 것은 **그 토큰이 실제로 컨트롤에 닿는가**이고, 둘이 합쳐져야 화면의
 * 단정이 된다.
 */

const UI_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * 프리미티브의 역할. 사람이 한 판정이고, 근거를 값과 함께 둔다.
 *
 * `control`  누를 수 있거나 값을 받는 것. 자기 경계가 곧 어포던스라 3:1 을 진다.
 * `container` 내용을 담는 것. 경계는 안팎을 **나누는** 선이고, 그 안의 컨트롤이
 *            각자 자기 경계를 진다. `--line` 이 옳은 자리다.
 */
const ROLE: Record<string, "control" | "filled" | "container"> = {
  // `filled`  누르는 것이되 **경계가 아니라 채움**이 어포던스를 진다 (ADR-0189 D6,
  //           DS2-1). 새벽하늘의 버튼은 다섯 변형 모두 채움 알약이거나(default·
  //           destructive·secondary·outline) 채움 없는 ghost 다. 경계를 들이면
  //           3:1 테두리는 텍스트 입력 그릇에만 남는다. 보조 단추의 옅은 선은 `border` 가 아니라
  //           `control-edge`(증보 9)이고 세기는 `buttonRules.test.ts` 가 잰다.
  "button.tsx": "filled",
  // 공용 아이콘 단추(DS-12 #6080): `Button`의 채움·조용한 변형을 그대로 감싸므로 경계를 들지 않는다.
  "icon-button.tsx": "filled",
  // 단추를 차례로 세우는 줄(ADR-0189 증보 9 #8126). 자기 면도 경계도 없다.
  "button-row.tsx": "container",
  // 세그먼트(트랙 `surface-muted` + 고른 칸 `surface` 채움)와 스위치(켬 잉크 채움, 끔
  // `line-strong` 채움 3:1)도 어포던스가 경계가 아니라 채움이다(#3578 S1).
  "radio-tile.tsx": "filled",
  "segmented-control.tsx": "filled",
  "switch.tsx": "filled",
  // 슬라이더도 같다(AP-3 #4190): 채움이 값을 말한다(트랙의 잉크 채움, 빈 트랙은 `line-strong`
  // 3:1)이고 알은 잉크 채움에 면 색 고리다. 경계 클래스는 없다(규칙은 `slider.css`).
  "slider.tsx": "filled",
  // 값을 받는 상자. 비어 있을 때 경계 말고는 자기가 있다고 말할 것이 없다.
  "input.tsx": "control",
  // 같음. 닫힌 상태의 `<select>` 는 경계와 글자뿐이다.
  "select.tsx": "control",
  // 같음. 앱이 목록을 그리는 닫힌 칸(#4106)도 경계와 글자뿐이라 `--line-strong` 을 진다.
  "listbox-select.tsx": "control",
  // 담는 것. 달력 격자와 30분 시각 목록의 틀이고, 내부의 시각 입력 칸은 `Input`(`--line-strong`)이
  // 자기 경계를 진다(시안 7 D7 · #6492). 오류일 때만 `--danger` 테두리로 바뀐다.
  "calendar.tsx": "container",
  // 담는 것. 카드 경계가 3:1 이면 목록이 격자로 읽히고, 그 안의 버튼이 카드보다
  // 조용해진다 — 위계가 뒤집힌다.
  "card.tsx": "container",
  // 관리 화면 카드 머리(#6625, 시안 10 H9). 아이콘 칸 · 제목 · 수 칩 · 오른쪽 끝 자리를 담는 행이고 경계가 없다.
  "card-head.tsx": "container",
  // 관리 화면 권한 표시(#6625, 시안 10 H9). 자물쇠 12 + 흐린 글 12의 정적 표식이고 경계가 없다.
  "permission-indicator.tsx": "container",
  // 카메라가 읽는 QR(#4253). 밝은 바탕의 그림이고 경계도 눌림도 없다.
  "qr-code.tsx": "container",
  // 관리 화면 상태 칩(#6625, 시안 10 H9). 테두리 없는 옅은 면 채움 칩이고 눌리는 컨트롤이 아니다.
  "state-word.tsx": "container",
  "status-chip.tsx": "container",
  // 담는 것. 다이얼로그를 앞으로 세우는 것은 경계가 아니라 스크림과 고도다.
  "dialog.tsx": "container",
  // 담는 것. 다이얼로그의 몸을 확인 문법으로 채운 판이고(#5780), 경계는 그 다이얼로그의 것이다.
  "confirm-dialog.tsx": "container",
  // 담는 것. 떠 있는 판이고, 그 안의 항목은 호버/포커스 채움으로 자기를 말한다.
  "dropdown-menu.tsx": "container",
  // 같은 판을 우클릭 좌표에서 여는 프리미티브. 경계 역할도 dropdown과 같다.
  "context-menu.tsx": "container",
  // 담는 것. 트리거에 붙는 떠 있는 판이고, 안의 검색/그리드가 자기 경계를 진다.
  "popover.tsx": "container",
  // 작은 안내 면. 눌리지도 값을 받지도 않고(`pointer-events: none`), 경계는 면을 나누는 선이다(#4324).
  "tooltip.tsx": "container",
  // 목록 묶음(#5782). 카드 하나가 줄들을 담고 줄 사이 `--line` 은 나누는 선이다. 줄 단추는 경계가 아니라
  // 가리킴 채움으로 자기를 말한다(전폭 줄 — README §2.6).
  "list-row.tsx": "container",
  // 관리 화면 한 줄 밑줄 탭(#6488, 시안 10 H1). 바닥 1px은 나누는 선(`bg-line`)이고, 고른 탭의
  // 어포던스는 4면 외곽 경계가 아니라 아래 2px 잉크 밑줄(`border-b-2 border-ink`)과 굵기 600이다.
  "underline-tabs.tsx": "container",
};

function primitives(): string[] {
  return readdirSync(UI_DIR)
    .filter((name) => name.endsWith(".tsx"))
    .sort();
}

describe("#1210 D1 — 프리미티브의 테두리 토큰", () => {
  it("경계를 가진 컨트롤은 실제로 --line-strong 을 든다", () => {
    // 위 단정은 「없음」을 잰다. 이것은 「있음」을 잰다 — 누가 테두리를 통째로
    // 지워서 초록을 얻는 길을 닫는다. ADR-0189 D6 이후 경계를 진 컨트롤은 텍스트
    // 입력 그릇(input·select)과 앱이 목록을 그리는 닫힌 칸(listbox-select, #4106)이다.
    const bordered = primitives().filter((file) => ROLE[file] === "control");
    expect(bordered).toEqual(["input.tsx", "listbox-select.tsx", "select.tsx"]);
    for (const file of bordered) {
      const source = readFileSync(`${UI_DIR}/${file}`, "utf8");
      expect(source, `${file}`).toContain("border-line-strong");
    }
  });

  it("채움 컨트롤은 경계를 들지 않는다 — outline 테두리는 입력 그릇에만 (ADR-0189 D6)", () => {
    for (const file of primitives()) {
      if (ROLE[file] !== "filled") continue;
      const code = readFileSync(`${UI_DIR}/${file}`, "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("\n");
      expect(code, file).not.toMatch(/(?<![\w-])border(?:-[a-z-]+)?(?=[\s"])/);
    }
    // 채움이 실제로 있다 — 테두리와 채움을 함께 지워 초록을 얻는 길을 닫는다.
    const button = readFileSync(`${UI_DIR}/button.tsx`, "utf8");
    for (const fill of ["bg-primary", "bg-danger-fill", "bg-control"]) {
      expect(button, fill).toContain(fill);
    }
  });
});
