// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { KeyRound } from "lucide-react";
import { CONFIRM_ARM_MS, ConfirmDialog, ConfirmStage } from "@/design/ui/confirm-dialog";
import { Dialog, DialogContent } from "@/design/ui/dialog";
import { ChannelLeaveConfirmDialog, type ChannelActions } from "@/features/chat/channelActions";

// #5780 · #7487 — 공용 확인 창의 계약: 여백 24px, 선택 정체 타일 · 대상 줄, 설명 상자 0개,
// 취소는 secondary 채움 알약 1개(ghost 취소 0 · X 0), 초점은 취소로, 위험 확정만 destructive 채움,
// 499ms까지 누름·Enter·Space 0회 · 500ms 뒤 1회, 진행 중에는 취소·중복·Esc·바깥 누름 0회,
// 잠긴 까닭과 실패가 읽히고, 본문 넘침 시 가려진 쪽의 동적 선만 보인다.

afterEach(() => {
  cleanup();
});

const COPY = {
  title: "이서연 님의 역할을 바꿀까요?",
  confirmLabel: "역할 바꾸기",
  busyLabel: "바꾸는 중",
  cancelLabel: "취소",
  testId: "c",
};

function DialogHarness({
  busy = false,
  tone = "destructive",
  error = null,
  lockedReason,
  icon,
  subject,
  children,
  onConfirm = () => {},
}: {
  busy?: boolean;
  tone?: "default" | "destructive";
  error?: string | null;
  lockedReason?: React.ReactNode;
  icon?: React.ReactNode;
  subject?: React.ReactNode;
  children?: React.ReactNode;
  onConfirm?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button ref={openerRef} type="button" data-testid="opener" onClick={() => setOpen(true)}>
        열기
      </button>
      <span data-testid="state">{open ? "open" : "closed"}</span>
      <ConfirmDialog
        {...COPY}
        open={open}
        onOpenChange={setOpen}
        opener={openerRef.current}
        busy={busy}
        tone={tone}
        icon={icon}
        subject={subject}
        warning="되돌릴 수 없어요."
        description="관리자 → 소유자"
        error={error}
        lockedReason={lockedReason}
        onConfirm={onConfirm}
      >
        {children}
      </ConfirmDialog>
    </>
  );
}

describe("ConfirmDialog", () => {
  it("alertdialog 로 뜨고, 초점은 취소에 있고, 위험 확정은 위험 채움이다", async () => {
    render(<DialogHarness />);
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain(COPY.title);
    expect(dialog.getAttribute("aria-describedby")).not.toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("c-cancel")));
    expect(screen.getByTestId("c-confirm").dataset.tone).toBe("destructive");
    expect(screen.getByTestId("c-confirm").className).toContain("bg-danger-fill");
    expect(screen.getByTestId("c-warning").textContent).toBe("되돌릴 수 없어요.");
  });

  it("여백 24px, 선택 대상 줄·정체 타일, 설명 상자 0개, secondary 채움 알약 취소 1개, ghost 취소·X 0개, 위험만 destructive (#7487)", () => {
    const { rerender } = render(
      <DialogHarness
        tone="default"
        icon={<KeyRound aria-hidden="true" data-testid="tile-icon" />}
        subject={<div data-testid="subject-row">대상 줄</div>}
      />
    );
    const dialog = screen.getByRole("alertdialog");
    const header = dialog.querySelector("[data-dialog-header]")!;
    const footer = dialog.querySelector("[data-dialog-footer]")!;
    const subjectWrap = dialog.querySelector("[data-confirm-subject]")!;
    const tile = dialog.querySelector("[data-dialog-header-tile]")!;
    const cancel = screen.getByTestId("c-cancel");
    const confirm = screen.getByTestId("c-confirm");

    // 24px 여백 규격(px-6 pt-6 / p-6)과 대상 줄이 제목보다 앞에 선다.
    expect(subjectWrap.className).toContain("px-6");
    expect(subjectWrap.className).toContain("pt-6");
    expect(subjectWrap.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header.className).toContain("px-6");
    expect(footer.className).toContain("p-6");
    expect(tile.getAttribute("data-dialog-header-tile")).toBe("muted");
    expect(tile.className).toContain("size-control-lg");
    expect(tile.querySelector('[data-testid="tile-icon"]')).not.toBeNull();

    // 짧은 설명을 둘러싼 상자 0개(배경·테두리·둥근 상자 없음).
    const desc = document.getElementById(dialog.getAttribute("aria-describedby") ?? "")!;
    expect(desc.className).not.toMatch(/\bbg-|\bborder\b|\bborder-|\brounded-/);

    // 취소는 secondary 채움 알약 1개, ghost 취소 0개, 닫기 X 0개.
    expect(cancel.className).toContain("bg-control");
    expect(cancel.className).toContain("rounded-button");
    expect(cancel.className).toContain("h-pill");
    expect(dialog.querySelectorAll("[data-dialog-close]")).toHaveLength(0);

    // 기본 톤은 주 단추(bg-primary), 위험 채움 없음.
    expect(confirm.dataset.tone).toBe("default");
    expect(confirm.className).toContain("bg-primary");
    expect(confirm.className).not.toContain("bg-danger-fill");

    // 위험 최종 확정만 destructive 채움.
    rerender(<DialogHarness tone="destructive" />);
    expect(screen.getByTestId("c-confirm").className).toContain("bg-danger-fill");
  });

  it("창의 접근 가능한 이름은 제목이다(aria-labelledby 가 실제 제목 요소를 가리킨다) (#5818 검수 r2)", () => {
    render(<DialogHarness />);
    // 이름으로 찾아져야 한다: 가리키는 요소가 없으면 이름이 비어 0건이다.
    expect(screen.getByRole("alertdialog", { name: COPY.title })).toBeTruthy();
    const dialog = screen.getByRole("alertdialog");
    const target = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
    expect(target?.textContent).toBe(COPY.title);
  });

  it("취소는 닫고 초점을 opener로 되돌린다", async () => {
    function OpenerHarness() {
      const [open, setOpen] = useState(false);
      const openerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <>
          <button ref={openerRef} type="button" data-testid="opener" onClick={() => setOpen(true)}>
            열기
          </button>
          <span data-testid="state">{open ? "open" : "closed"}</span>
          <ConfirmDialog
            {...COPY}
            open={open}
            onOpenChange={setOpen}
            opener={openerRef.current}
            description="관리자 → 소유자"
            onConfirm={() => undefined}
          />
        </>
      );
    }
    render(<OpenerHarness />);
    const opener = screen.getByTestId("opener");
    opener.focus();
    fireEvent.click(opener);
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("c-cancel")));
    fireEvent.click(screen.getByTestId("c-cancel"));
    expect(screen.getByTestId("state").textContent).toBe("closed");
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));

    // Esc로 닫아도 opener로 초점이 돌아온다.
    fireEvent.click(opener);
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("c-cancel")));
    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    expect(screen.getByTestId("state").textContent).toBe("closed");
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("500밀리초 보호가 지난 뒤에도 진행 중에는 확정이 진행 낱말이고 다시 눌러도 부르지 않으며 Esc·바깥 누름이 닫지 않지만, 평상시에는 확정과 바깥 누름·Esc 닫기가 모두 동작한다", () => {
    vi.useFakeTimers();
    try {
      const onConfirm = vi.fn();
      const { rerender } = render(<DialogHarness busy onConfirm={onConfirm} />);
      // 500ms 보호 시간과 Radix의 setTimeout(0) 바깥 누름 리스너 등록이 모두 지난 뒤 비교한다.
      act(() => {
        vi.advanceTimersByTime(CONFIRM_ARM_MS);
      });
      const confirm = screen.getByTestId("c-confirm");
      expect(confirm.dataset.armed).toBe("true");
      expect(confirm.textContent).toBe("바꾸는 중");
      expect(confirm.getAttribute("aria-busy")).toBe("true");
      fireEvent.click(confirm);
      expect(onConfirm).not.toHaveBeenCalled();
      act(() => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      });
      expect(screen.getByTestId("state").textContent).toBe("open");
      act(() => {
        fireEvent.pointerDown(document.body);
      });
      expect(screen.getByTestId("state").textContent).toBe("open");

      // 같은 창이 평상시(busy=false)로 돌아오면 확정 1회와 바깥 누름·Esc 닫기가 정상 동작한다.
      rerender(<DialogHarness busy={false} onConfirm={onConfirm} />);
      const idleConfirm = screen.getByTestId("c-confirm");
      expect(idleConfirm.dataset.armed).toBe("true");
      expect(idleConfirm.getAttribute("aria-busy")).toBeNull();
      fireEvent.click(idleConfirm);
      expect(onConfirm).toHaveBeenCalledTimes(1);
      act(() => {
        fireEvent.pointerDown(document.body);
      });
      expect(screen.getByTestId("state").textContent).toBe("closed");

      fireEvent.click(screen.getByTestId("opener"));
      act(() => {
        vi.advanceTimersByTime(CONFIRM_ARM_MS);
      });
      expect(screen.getByTestId("state").textContent).toBe("open");
      act(() => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      });
      expect(screen.getByTestId("state").textContent).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("진행 중에는 취소도 잠긴다: aria-disabled 이고 눌러도 닫히지 않는다(요청이 이미 나갔다, #5780 검수 r1 H1)", () => {
    render(<DialogHarness busy />);
    const cancel = screen.getByTestId("c-cancel");
    expect(cancel.getAttribute("aria-disabled")).toBe("true");
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(cancel);
    expect(screen.getByTestId("state").textContent).toBe("open");
  });

  it("실패(error)는 role=alert 로 읽히고, 몸이 넘칠 때 가려진 쪽의 동적 선(DialogBody)만 켠다 (#7487)", () => {
    render(
      <DialogHarness error="저장에 실패했어요.">
        <div data-testid="extra-body">긴 영향 목록</div>
      </DialogHarness>
    );
    const errorEl = screen.getByTestId("c-error");
    expect(errorEl.getAttribute("role")).toBe("alert");
    expect(errorEl.textContent).toBe("저장에 실패했어요.");

    const dialog = screen.getByRole("alertdialog");
    const header = dialog.querySelector("[data-dialog-header]")!;
    const footer = dialog.querySelector("[data-dialog-footer]")!;
    // 머리 아래 고정 선 0, 발 위 고정 선 0.
    expect(header.className).not.toMatch(/\bborder-b\b/);
    expect(footer.className).not.toMatch(/\bborder-t\b/);

    const body = dialog.querySelector<HTMLElement>("[data-dialog-body]")!;
    const scrollport = dialog.querySelector<HTMLElement>("[data-dialog-scrollport]")!;
    expect(body.className).toContain("dialog-scroll-edge");
    expect(body.querySelectorAll("[data-dialog-sentinel]")).toHaveLength(2);
    expect(body.dataset.scrollTop).toBe("false");
    expect(body.dataset.scrollBottom).toBe("false");

    Object.defineProperty(scrollport, "clientHeight", { configurable: true, value: 120 });
    Object.defineProperty(scrollport, "scrollHeight", { configurable: true, value: 360 });
    Object.defineProperty(scrollport, "scrollTop", { configurable: true, writable: true, value: 0 });
    fireEvent.scroll(scrollport);
    expect(body.dataset.scrollTop).toBe("false");
    expect(body.dataset.scrollBottom).toBe("true");

    scrollport.scrollTop = 100;
    fireEvent.scroll(scrollport);
    expect(body.dataset.scrollTop).toBe("true");
    expect(body.dataset.scrollBottom).toBe("true");

    scrollport.scrollTop = 240;
    fireEvent.scroll(scrollport);
    expect(body.dataset.scrollTop).toBe("true");
    expect(body.dataset.scrollBottom).toBe("false");
  });
});

describe("ConfirmStage", () => {
  it("진행 중에는 취소가 aria-disabled 이고 눌러도 부르지 않는다. 오프라인 잠김(lockedReason)만으로는 취소가 잠기지 않는다", () => {
    const onCancel = vi.fn();
    const { rerender } = render(<ConfirmStage {...COPY} busy onConfirm={() => {}} onCancel={onCancel} autoFocus={false} />);
    const cancel = screen.getByTestId("c-cancel");
    expect(cancel.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(cancel);
    expect(onCancel).not.toHaveBeenCalled();
    rerender(<ConfirmStage {...COPY} lockedReason="오프라인" onConfirm={() => {}} onCancel={onCancel} autoFocus={false} />);
    expect(screen.getByTestId("c-cancel").getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(screen.getByTestId("c-cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("표면 안의 단계: 대화상자를 더 세우지 않고, 여백 24px · secondary 채움 알약 취소 · 선택 타일 · 초점은 취소, 잠긴 까닭을 가리키며 확정을 막는다", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmStage
        {...COPY}
        icon={<KeyRound aria-hidden="true" />}
        description="멤버 → 관리자"
        lockedReason="오프라인이라 지금은 바꿀 수 없어요."
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    );
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    const stage = screen.getByTestId("c");
    expect(stage.getAttribute("role")).toBe("group");
    expect(stage.querySelector("[data-dialog-header]")?.className).toContain("px-6");
    expect(stage.querySelector("[data-dialog-header]")?.className).toContain("pt-6");
    expect(stage.querySelector("[data-dialog-footer]")?.className).toContain("p-6");
    expect(stage.querySelector("[data-dialog-header-tile]")?.getAttribute("data-dialog-header-tile")).toBe("muted");
    expect(stage.querySelectorAll("[data-dialog-close]")).toHaveLength(0);
    expect(document.getElementById(stage.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(COPY.title);
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("c-cancel")));
    const cancel = screen.getByTestId("c-cancel");
    expect(cancel.className).toContain("bg-control");
    expect(cancel.className).toContain("rounded-button");
    const confirm = screen.getByTestId("c-confirm");
    expect(confirm.dataset.tone).toBe("default");
    expect(confirm.className).not.toContain("bg-danger-fill");
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(confirm.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "오프라인이라 지금은 바꿀 수 없어요."
    );
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("열린 Dialog 안에 서도 겹친 창(alertdialog)을 만들지 않는다 (#7487)", () => {
    render(
      <Dialog open>
        <DialogContent>
          <ConfirmStage {...COPY} description="비공개 저장소 확인" onConfirm={() => {}} onCancel={() => {}} />
        </DialogContent>
      </Dialog>
    );
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(0);
    expect(screen.getByTestId("c").getAttribute("role")).toBe("group");
  });
});

// #5781 · #5818 검수 High · #7487: 메뉴 줄·관리 줄을 누른 자리에 위험 확정 단추가 서면, 더블클릭·떨리는 손의 둘째 누름(499ms 안)이
// 그대로 확정을 눌렀다. 확정은 선 뒤 `CONFIRM_ARM_MS`(500ms) 동안 누름·Enter·Space 를 받지 않고, 취소는 처음부터 받는다.
describe("확정의 첫 반 초 (#5781 · #7487)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["stage", "dialog"] as const)("%s: 0·250·400·499 밀리초의 누름·Enter·Space 는 확정을 부르지 않고, 모양은 그대로이며, 500밀리초 뒤 Enter·Space·클릭으로 활성화된다", async (host) => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    if (host === "stage") {
      render(<ConfirmStage {...COPY} tone="destructive" onConfirm={onConfirm} onCancel={onCancel} />);
    } else {
      render(<DialogHarness onConfirm={onConfirm} />);
    }
    expect(CONFIRM_ARM_MS).toBe(500);
    const confirm = screen.getByTestId("c-confirm");
    expect(confirm).toBeInstanceOf(HTMLButtonElement);
    expect((confirm as HTMLButtonElement).type).toBe("button");
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    expect(confirm.tabIndex).toBe(0);
    const look = { className: confirm.className, disabled: confirm.getAttribute("aria-disabled") };
    const user = userEvent.setup({ delay: null });
    const activateByKey = async (key: "Enter" | " ") => {
      confirm.focus();
      expect(document.activeElement).toBe(confirm);
      const events: KeyboardEvent[] = [];
      const record = (event: KeyboardEvent) => events.push(event);
      const activated = vi.fn();
      confirm.addEventListener("keydown", record);
      confirm.addEventListener("keyup", record);
      confirm.addEventListener("click", activated);
      const input = user.keyboard(key === "Enter" ? "{Enter}" : "[Space]");
      // testing-library/react가 키 입력 뒤 예약한 0ms 작업만 끝낸다.
      await vi.advanceTimersByTimeAsync(0);
      await input;
      confirm.removeEventListener("keydown", record);
      confirm.removeEventListener("keyup", record);
      confirm.removeEventListener("click", activated);
      expect(events.map((event) => [event.type, event.key])).toEqual([["keydown", key], ["keyup", key]]);
      expect(activated.mock.calls.length).toBeLessThanOrEqual(1);
      return {
        downAllowed: !events[0].defaultPrevented,
        upAllowed: !events[1].defaultPrevented,
        triggersClick: activated.mock.calls.length === 1,
      };
    };
    let elapsed = 0;
    for (const at of [0, 250, 400, 499]) {
      act(() => {
        vi.advanceTimersByTime(at - elapsed);
      });
      elapsed = at;
      fireEvent.pointerDown(confirm);
      fireEvent.click(confirm);
      const enter = await activateByKey("Enter");
      const space = await activateByKey(" ");
      expect(onConfirm).not.toHaveBeenCalled();
      // Enter·Space 의 기본 동작(단추 누름)도 막는다.
      expect(enter.downAllowed).toBe(false);
      expect(enter.triggersClick).toBe(false);
      expect(space.downAllowed).toBe(false);
      expect(space.upAllowed).toBe(false);
      expect(space.triggersClick).toBe(false);
      // 눈과 보조기술에는 평소 모양 그대로다(흐림·잠김 표시 없음).
      expect({ className: confirm.className, disabled: confirm.getAttribute("aria-disabled") }).toEqual(look);
    }
    act(() => {
      vi.advanceTimersByTime(CONFIRM_ARM_MS - elapsed);
    });
    expect(confirm.dataset.armed).toBe("true");
    const enterAfter = await activateByKey("Enter");
    expect(enterAfter.downAllowed).toBe(true);
    expect(enterAfter.triggersClick).toBe(true);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const spaceAfter = await activateByKey(" ");
    expect(spaceAfter.downAllowed).toBe(true);
    expect(spaceAfter.upAllowed).toBe(true);
    expect(spaceAfter.triggersClick).toBe(true);
    expect(onConfirm).toHaveBeenCalledTimes(2);
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(3);
  });

  it("누르고 있는 Enter는 한 번만 확정하고, 내용(armKey)이 바뀌면 반 초를 다시 센다 (#8080)", () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    const stage = (armKey: string) => <ConfirmStage {...COPY} armKey={armKey} onConfirm={onConfirm} onCancel={() => {}} />;
    const { rerender } = render(stage("가"));
    act(() => { vi.advanceTimersByTime(CONFIRM_ARM_MS); });
    const confirm = screen.getByTestId("c-confirm");
    // 브라우저는 막지 않은 Enter마다 단추를 누른다. user-event는 되풀이에 `repeat`를 달지 않아 손으로 보낸다.
    for (const repeat of [false, true, true]) if (fireEvent.keyDown(confirm, { key: "Enter", repeat })) fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    rerender(stage("나"));
    act(() => { vi.advanceTimersByTime(CONFIRM_ARM_MS - 1); });
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1); });
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("취소는 처음부터 받는다", () => {
    vi.useFakeTimers();
    const onCancel = vi.fn();
    render(<ConfirmStage {...COPY} tone="destructive" onConfirm={() => {}} onCancel={onCancel} />);
    fireEvent.click(screen.getByTestId("c-cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("확인 창과 일반 창 모두 좁은 폭(320·390)에서 좌우 16px 여백을 지키도록 dialog-panel-width가 역할 제한 없이 가로 여백을 건다 (#6644 · #7486)", () => {
    render(<DialogHarness />);
    const dialog = screen.getByRole("alertdialog");
    const classes = dialog.className.split(/\s+/);
    expect(classes).toContain("dialog-panel");
    expect(classes).toContain("dialog-panel-width");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    const tokensCss = readFileSync(resolve(process.cwd(), "src/design/tokens.css"), "utf8");
    const dialogPanelBlock = /@utility dialog-panel\s*\{([\s\S]*?)\n\}/.exec(tokensCss)?.[1] ?? "";
    expect(dialogPanelBlock).toContain("max-block-size: calc(100dvh - var(--spacing-8) * 2);");
    expect(dialogPanelBlock).not.toContain('&[role="alertdialog"]');
    const dialogWidthBlock = /@utility dialog-panel-width\s*\{([\s\S]*?)\n\}/.exec(tokensCss)?.[1] ?? "";
    expect(dialogWidthBlock).toContain("inline-size: calc(100% - var(--spacing-4) * 2);");
    expect(dialogWidthBlock).not.toContain('&[role="alertdialog"]');
  });

  it("이관 4곳에 직접 조립한 role=alertdialog · 고정 선 · 회색 안내 상자가 0건이다 (#7487)", () => {
    const migrated = [
      "src/features/aiHub/PersonalKeyRevokeDialog.tsx",
      "src/features/settings/TeamUnlinkDialog.tsx",
      "src/features/welcome/harnessLogin/HarnessUnlinkDialog.tsx",
      "src/features/github/GithubSubscribeForm.tsx",
    ] as const;
    for (const rel of migrated) {
      const code = readFileSync(resolve(process.cwd(), rel), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^[ \t]*\/\/.*$/gm, "");
      expect(code, `${rel}: 직접 조립한 role="alertdialog"`).not.toContain('role="alertdialog"');
      expect(code, `${rel}: 회색 안내 상자(bg-surface-muted)`).not.toContain("bg-surface-muted");
      const chrome = code.replace(/<li\b[^>]*>/g, "");
      expect(chrome, `${rel}: 머리·발 고정 선`).not.toMatch(/\bborder-[bt]\b/);
      expect(code, `${rel}: ghost 취소 단추`).not.toContain('variant="ghost"');
    }
    const confirmCode = readFileSync(resolve(process.cwd(), "src/design/ui/confirm-dialog.tsx"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(confirmCode).not.toContain('variant="ghost"');
    expect(confirmCode).not.toMatch(/\bborder-[bt]\b/);
  });

  it("채널 나가기 확인 창은 호출부 수정 없이 열리고 대상 채널 이름이 1번 보이며 취소로 닫힌다 (#7487)", async () => {
    const close = vi.fn();
    const actions = {
      leave: {
        kind: "public",
        browseListed: true,
        selfRole: "member",
        confirmOpen: true,
        open: () => undefined,
        close,
        error: null,
        pending: false,
        confirm: () => undefined,
      },
    } as unknown as ChannelActions;
    render(<ChannelLeaveConfirmDialog actions={actions} title="design-review-room" testId="leave-target-check" />);
    const dialog = screen.getByRole("alertdialog");
    const matches = (dialog.textContent ?? "").match(/design-review-room/g) ?? [];
    expect(matches).toHaveLength(1);
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("leave-target-check-cancel")));
    expect(screen.getByTestId("leave-target-check-cancel").className).toContain("bg-control");
    fireEvent.click(screen.getByTestId("leave-target-check-cancel"));
    expect(close).toHaveBeenCalledTimes(1);
  });
});
