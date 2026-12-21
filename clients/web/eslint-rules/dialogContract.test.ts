import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DIALOG_MODAL_BODY_LEGACY_FILES,
  DIALOG_PRIMITIVES_FILE,
  DIALOG_RAW_ROLE_LEGACY_FILES,
} from "./dialogContractScope.js";

/**
 * 웹 모달 공용 틀 계약 린트 규칙(`dialogContract.js`)의 양성·음성 대조 및 허용 목록 검증 (#7627).
 *
 * 실제 `eslint.config.js`로 린트하여 규칙 본문과 파일 범위·허용 목록 연결을 함께 검증한다.
 */

const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
const eslint = new ESLint({ cwd: WEB_ROOT });

beforeAll(async () => {
  await eslint.lintText("export {};\n", {
    filePath: join(WEB_ROOT, "src/features/channels/CreateChannelDialog.tsx"),
  });
}, 60_000);

const NEW_FEATURE_FILE = "src/features/channels/__synthetic_new_modal__.tsx";

async function lintMomoDialogEntries(
  code: string,
  file: string
): Promise<Array<{ messageId: string; line: number }>> {
  const [result] = await eslint.lintText(code, { filePath: join(WEB_ROOT, file) });
  const fatal = result.messages.filter((m) => m.fatal);
  expect(fatal.map((m) => m.message), "fixture 구문 오류").toEqual([]);
  return result.messages
    .filter(
      (m) =>
        m.ruleId === "momo/no-raw-dialog-role" ||
        m.ruleId === "momo/dialog-modal-body" ||
        m.ruleId === "momo/dialog-contract-primitives"
    )
    .map((m) => ({ messageId: m.messageId ?? m.message, line: m.line }));
}

async function lintMomoDialog(code: string, file: string): Promise<string[]> {
  return (await lintMomoDialogEntries(code, file)).map((entry) => entry.messageId);
}

function lineOf(code: string, needle: string): number {
  const lines = code.split("\n");
  const idx = lines.findIndex((line) => line.includes(needle));
  if (idx === -1) throw new Error(`needle not found: ${needle}`);
  return idx + 1;
}

describe("momo/no-raw-dialog-role (#7627)", () => {
  it("음성 대조: 새 feature 파일에서 원시 role=dialog / role=alertdialog를 직접 쓰면 차단한다", async () => {
    const rawDivDialog = `export function Bad() { return <div role="dialog">hi</div>; }\n`;
    expect(await lintMomoDialog(rawDivDialog, NEW_FEATURE_FILE)).toEqual(["rawDialogRole"]);

    const rawAlert = `export function Bad() { return <div role="alertdialog">hi</div>; }\n`;
    expect(await lintMomoDialog(rawAlert, NEW_FEATURE_FILE)).toEqual(["rawDialogRole"]);

    const exprRole = `export function Bad() { return <section role={"dialog"}>hi</section>; }\n`;
    expect(await lintMomoDialog(exprRole, NEW_FEATURE_FILE)).toEqual(["rawDialogRole"]);

    const tmplRole = "export function Bad() { return <section role={`alertdialog`}>hi</section>; }\n";
    expect(await lintMomoDialog(tmplRole, NEW_FEATURE_FILE)).toEqual(["rawDialogRole"]);

    const spreadRole = `export function Bad() { return <div {...{ role: "dialog" }}>hi</div>; }\n`;
    expect(await lintMomoDialog(spreadRole, NEW_FEATURE_FILE)).toEqual(["rawDialogRole"]);

    const rawOnDialogContent = `export function Bad() {
      return <DialogContent role="alertdialog"><DialogBody>hi</DialogBody></DialogContent>;
    }\n`;
    expect(await lintMomoDialog(rawOnDialogContent, NEW_FEATURE_FILE)).toEqual(["rawDialogRole"]);
  });

  it("양성 대조: 다른 role이나 DialogContent/ConfirmDialog 사용은 통과한다", async () => {
    const ok = `export function Good() {
      return (
        <div role="region">
          <DialogContent>
            <DialogHeader title="제목" />
            <DialogBody>본문</DialogBody>
          </DialogContent>
        </div>
      );
    }\n`;
    expect(await lintMomoDialog(ok, NEW_FEATURE_FILE)).toEqual([]);
  });
});

describe("momo/dialog-modal-body (#7627)", () => {
  it("음성 대조: 기본 modal 및 variant=modal의 DialogContent에서 DialogBody가 빠지면 차단한다", async () => {
    const missingDefault = `export function Bad() {
      return (
        <DialogContent>
          <DialogTitle>제목</DialogTitle>
          <div>본문</div>
        </DialogContent>
      );
    }\n`;
    expect(await lintMomoDialog(missingDefault, NEW_FEATURE_FILE)).toEqual(["missingDialogBody"]);

    const missingExplicitModal = `export function Bad() {
      return (
        <DialogContent variant="modal">
          <DialogHeader title="제목" />
          <DialogFooter cancelLabel="닫기" />
        </DialogContent>
      );
    }\n`;
    expect(await lintMomoDialog(missingExplicitModal, NEW_FEATURE_FILE)).toEqual([
      "missingDialogBody",
    ]);
  });

  it("양성 대조: DialogBody가 있거나 variant가 sheet · lightbox · full이면 통과한다", async () => {
    const withBody = `export function Good() {
      return (
        <DialogContent>
          <DialogHeader title="제목" />
          <DialogBody><p>내용</p></DialogBody>
          <DialogFooter cancelLabel="닫기" />
        </DialogContent>
      );
    }\n`;
    expect(await lintMomoDialog(withBody, NEW_FEATURE_FILE)).toEqual([]);

    const withConditionalBody = `export function Good({ ready }: { ready: boolean }) {
      return (
        <DialogContent variant="modal">
          <DialogHeader title="제목" />
          {ready ? <DialogBody><p>내용</p></DialogBody> : null}
        </DialogContent>
      );
    }\n`;
    expect(await lintMomoDialog(withConditionalBody, NEW_FEATURE_FILE)).toEqual([]);

    for (const variant of ["sheet", "lightbox", "full"] as const) {
      const nonModal = `export function Good() {
        return <DialogContent variant="${variant}"><div>내용</div></DialogContent>;
      }\n`;
      expect(await lintMomoDialog(nonModal, NEW_FEATURE_FILE), variant).toEqual([]);
    }
  });

  it("스코프 격리: 두 함수가 같은 이름 지역 변수를 써도 선언 순서와 무관하게 본문이 빠진 창 위치만 잡는다 (#7627 r1 High)", async () => {
    const badFirst = `import { DialogBody, DialogContent } from "@/design/ui/dialog";
export function BadFirst() {
  const body = <p>일반 문단</p>;
  return <DialogContent data-testid="bad-first">{body}</DialogContent>;
}
export function GoodSecond() {
  const body = <DialogBody><p>본문</p></DialogBody>;
  return <DialogContent data-testid="good-second">{body}</DialogContent>;
}
`;
    expect(await lintMomoDialogEntries(badFirst, NEW_FEATURE_FILE)).toEqual([
      { messageId: "missingDialogBody", line: lineOf(badFirst, 'data-testid="bad-first"') },
    ]);

    const goodFirst = `import { DialogBody, DialogContent } from "@/design/ui/dialog";
export function GoodFirst() {
  const body = <DialogBody><p>본문</p></DialogBody>;
  return <DialogContent data-testid="good-first">{body}</DialogContent>;
}
export function BadSecond() {
  const body = <p>일반 문단</p>;
  return <DialogContent data-testid="bad-second">{body}</DialogContent>;
}
`;
    expect(await lintMomoDialogEntries(goodFirst, NEW_FEATURE_FILE)).toEqual([
      { messageId: "missingDialogBody", line: lineOf(goodFirst, 'data-testid="bad-second"') },
    ]);

    const shadowed = `import { DialogBody, DialogContent } from "@/design/ui/dialog";
export function Outer() {
  const body = <DialogBody><p>바깥</p></DialogBody>;
  function Inner() {
    const body = <p>안쪽 가림</p>;
    return <DialogContent data-testid="shadowed-inner">{body}</DialogContent>;
  }
  return (
    <DialogContent data-testid="outer-ok">
      {body}
      <Inner />
    </DialogContent>
  );
}
`;
    expect(await lintMomoDialogEntries(shadowed, NEW_FEATURE_FILE)).toEqual([
      { messageId: "missingDialogBody", line: lineOf(shadowed, 'data-testid="shadowed-inner"') },
    ]);
  });

  it("중첩 창 격리: 안쪽 DialogContent의 본문은 바깥 창의 본문으로 인정하지 않고 위반한 창 줄을 정확히 잡는다 (#7627 r1 High)", async () => {
    const outerMissingInnerHasBody = `import { Dialog, DialogBody, DialogContent } from "@/design/ui/dialog";
export function NestedOuterMissing() {
  return (
    <DialogContent data-testid="outer-missing">
      <p>바깥 창 본문 누락</p>
      <Dialog open>
        <DialogContent data-testid="inner-has-body">
          <DialogBody><p>안쪽 창 본문</p></DialogBody>
        </DialogContent>
      </Dialog>
    </DialogContent>
  );
}
`;
    expect(await lintMomoDialogEntries(outerMissingInnerHasBody, NEW_FEATURE_FILE)).toEqual([
      {
        messageId: "missingDialogBody",
        line: lineOf(outerMissingInnerHasBody, 'data-testid="outer-missing"'),
      },
    ]);

    const outerHasBodyInnerMissing = `import { Dialog, DialogBody, DialogContent } from "@/design/ui/dialog";
export function NestedInnerMissing() {
  return (
    <DialogContent data-testid="outer-has-body">
      <DialogBody><p>바깥 창 본문</p></DialogBody>
      <Dialog open>
        <DialogContent data-testid="inner-missing">
          <p>안쪽 창 본문 누락</p>
        </DialogContent>
      </Dialog>
    </DialogContent>
  );
}
`;
    expect(await lintMomoDialogEntries(outerHasBodyInnerMissing, NEW_FEATURE_FILE)).toEqual([
      {
        messageId: "missingDialogBody",
        line: lineOf(outerHasBodyInnerMissing, 'data-testid="inner-missing"'),
      },
    ]);

    const helperReturnsInnerDialog = `import { Dialog, DialogBody, DialogContent } from "@/design/ui/dialog";
function InnerModal() {
  return (
    <Dialog open>
      <DialogContent data-testid="helper-inner-ok">
        <DialogBody><p>안쪽 창 본문</p></DialogBody>
      </DialogContent>
    </Dialog>
  );
}
export function OuterUsingHelper() {
  return (
    <DialogContent data-testid="outer-helper-missing">
      <p>바깥 창 본문 누락</p>
      <InnerModal />
    </DialogContent>
  );
}
`;
    expect(await lintMomoDialogEntries(helperReturnsInnerDialog, NEW_FEATURE_FILE)).toEqual([
      {
        messageId: "missingDialogBody",
        line: lineOf(helperReturnsInnerDialog, 'data-testid="outer-helper-missing"'),
      },
    ]);
  });

  it("양성 대조 유지: 같은 파일의 일반 폼 헬퍼 컴포넌트(MyPersonalKeysSection 패턴) 안 DialogBody는 계속 인정한다 (#7627 r1 High)", async () => {
    const withLocalForm = `import { DialogBody, DialogContent, DialogHeader } from "@/design/ui/dialog";
export function Parent() {
  return (
    <DialogContent data-testid="parent-with-form">
      <AgentForm />
    </DialogContent>
  );
}
function AgentForm() {
  return (
    <>
      <DialogHeader title="에이전트" />
      <DialogBody><form /></DialogBody>
    </>
  );
}
`;
    expect(await lintMomoDialogEntries(withLocalForm, NEW_FEATURE_FILE)).toEqual([]);

    const personalKeysPath = "src/features/aiHub/MyPersonalKeysSection.tsx";
    const personalKeysSrc = readFileSync(join(WEB_ROOT, personalKeysPath), "utf8");
    expect(await lintMomoDialogEntries(personalKeysSrc, personalKeysPath)).toEqual([]);
  });

  it("가져오기 선언 연결: 별칭 import · 네임스페이스 import의 DialogContent/DialogBody도 본문 누락을 차단한다 (#7627 r1 Medium)", async () => {
    const aliasedMissing = `import { DialogContent as ModalBox } from "@/design/ui/dialog";
export function BadAlias() {
  return (
    <ModalBox variant="modal" data-testid="alias-missing">
      <div>본문 없음</div>
    </ModalBox>
  );
}
`;
    expect(await lintMomoDialogEntries(aliasedMissing, NEW_FEATURE_FILE)).toEqual([
      { messageId: "missingDialogBody", line: lineOf(aliasedMissing, 'data-testid="alias-missing"') },
    ]);

    const aliasedWithBody = `import { DialogContent as ModalBox, DialogBody as ModalBody } from "@/design/ui/dialog";
export function GoodAlias() {
  return (
    <ModalBox variant="modal">
      <ModalBody><p>내용</p></ModalBody>
    </ModalBox>
  );
}
`;
    expect(await lintMomoDialogEntries(aliasedWithBody, NEW_FEATURE_FILE)).toEqual([]);

    const aliasedFakeBody = `import { DialogContent as ModalBox } from "@/design/ui/dialog";
import { DialogBody } from "./unrelatedDialog";
export function BadFakeBody() {
  return (
    <ModalBox variant="modal" data-testid="fake-body">
      <DialogBody><p>다른 모듈</p></DialogBody>
    </ModalBox>
  );
}
`;
    expect(await lintMomoDialogEntries(aliasedFakeBody, NEW_FEATURE_FILE)).toEqual([
      { messageId: "missingDialogBody", line: lineOf(aliasedFakeBody, 'data-testid="fake-body"') },
    ]);

    const namespaceMissing = `import * as DialogUI from "@/design/ui/dialog";
export function BadNamespace() {
  return (
    <DialogUI.DialogContent variant="modal" data-testid="ns-missing">
      <div>본문 없음</div>
    </DialogUI.DialogContent>
  );
}
`;
    expect(await lintMomoDialogEntries(namespaceMissing, NEW_FEATURE_FILE)).toEqual([
      {
        messageId: "missingDialogBody",
        line: lineOf(namespaceMissing, 'data-testid="ns-missing"'),
      },
    ]);

    const namespaceWithBody = `import * as DialogUI from "@/design/ui/dialog";
export function GoodNamespace() {
  return (
    <DialogUI.DialogContent variant="modal">
      <DialogUI.DialogBody><p>내용</p></DialogUI.DialogBody>
    </DialogUI.DialogContent>
  );
}
`;
    expect(await lintMomoDialogEntries(namespaceWithBody, NEW_FEATURE_FILE)).toEqual([]);

    const relativeAliasMissing = `import { DialogContent as LocalModal } from "../../design/ui/dialog";
export function BadRelative() {
  return (
    <LocalModal data-testid="relative-missing">
      <div>본문 없음</div>
    </LocalModal>
  );
}
`;
    expect(await lintMomoDialogEntries(relativeAliasMissing, NEW_FEATURE_FILE)).toEqual([
      {
        messageId: "missingDialogBody",
        line: lineOf(relativeAliasMissing, 'data-testid="relative-missing"'),
      },
    ]);
  });
});

describe("momo/dialog-contract-primitives (#7627)", () => {
  it("정의 파일에서 DialogContent 또는 DialogBody export가 사라지면 빨개진다", async () => {
    const broken = `export const DialogContent = () => null;\n`;
    expect(await lintMomoDialog(broken, DIALOG_PRIMITIVES_FILE)).toEqual(["missingPrimitive"]);

    const healthy = `export const DialogContent = () => null;\nexport const DialogBody = () => null;\n`;
    expect(await lintMomoDialog(healthy, DIALOG_PRIMITIVES_FILE)).toEqual([]);
  });
});

describe("줄어드는 허용 목록 ratchet 검증 (#7627)", () => {
  it("DIALOG_MODAL_BODY_LEGACY_FILES의 모든 파일은 존재하고 중복이 없으며 아직 DialogBody 미이관 상태다", async () => {
    expect(new Set(DIALOG_MODAL_BODY_LEGACY_FILES).size).toBe(DIALOG_MODAL_BODY_LEGACY_FILES.length);
    for (const rel of DIALOG_MODAL_BODY_LEGACY_FILES) {
      const abs = join(WEB_ROOT, rel);
      expect(existsSync(abs), `${rel} 파일이 존재해야 합니다`).toBe(true);
      const src = readFileSync(abs, "utf8");
      // 허용 목록에 없는 새 경로로 린트했을 때 실제로 missingDialogBody가 나와야 한다.
      // 이관이 끝나면 이 단정이 실패해 목록에서 빼도록 강제한다.
      const ids = await lintMomoDialog(src, NEW_FEATURE_FILE);
      expect(ids, `${rel}은 이관 완료되었으므로 DIALOG_MODAL_BODY_LEGACY_FILES에서 제거하세요`).toContain(
        "missingDialogBody"
      );
    }
  }, 60_000);

  it("DIALOG_RAW_ROLE_LEGACY_FILES의 모든 파일은 존재하고 실제로 rawDialogRole 위반을 갖고 있다", async () => {
    expect(new Set(DIALOG_RAW_ROLE_LEGACY_FILES).size).toBe(DIALOG_RAW_ROLE_LEGACY_FILES.length);
    for (const rel of DIALOG_RAW_ROLE_LEGACY_FILES) {
      const abs = join(WEB_ROOT, rel);
      expect(existsSync(abs), `${rel} 파일이 존재해야 합니다`).toBe(true);
      const src = readFileSync(abs, "utf8");
      const ids = await lintMomoDialog(src, NEW_FEATURE_FILE);
      expect(ids, `${rel}은 raw role이 제거되었으므로 DIALOG_RAW_ROLE_LEGACY_FILES에서 제거하세요`).toContain(
        "rawDialogRole"
      );
    }
  }, 30_000);
});
