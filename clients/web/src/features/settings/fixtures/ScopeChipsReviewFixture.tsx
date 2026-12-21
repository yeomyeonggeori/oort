import { useState } from "react";
import {
  CheckCheck,
  ClipboardList,
  MessageSquare,
  MessageSquarePlus,
  Search,
  Send,
  SmilePlus,
  Terminal,
  Users,
} from "lucide-react";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/design/ui/dialog";
import { StatusChip } from "@/design/ui/status-chip";
import {
  ScopeChips,
  type ScopeChipBlockedReason,
  type ScopeChipItem,
  type ScopeChipsCopy,
} from "../ScopeChips";

// Reading this as: dedicated visual review fixture for ScopeChips (#7489 D4)
// on web+Tauri, density 6/10, motion 0/10.

// =============================================================================
// #7489 전용 검수 견본 (공용 갤러리 `Gallery.tsx`는 수정하지 않는다).
//
// 화면 검수 장면:
//   1. 전(기존 세로 목록)
//   2. 후 · 기본 7개 · 막힘 없음
//   3. 후 · 기본 7개 · 막힘 1종 + 고르지 않음 3개 (M2(a))
//   4. 후 · 업무 포함 9개 · 켬 5 · 막힘 3(까닭 2종) · 미선택 1 (M2(a′))
//   5. 후 · 큰 글자 줄바꿈(`data-text-scale="large"`) + 대화상자 열기/Esc/초점 복귀
// =============================================================================

const REVIEW_COPY: ScopeChipsCopy = {
  heading: "할 수 있는 일",
  formatAvailableCount: (count) => `쓸 수 있음 ${count}`,
  formatBlockedCount: (count) => `막힘 ${count}`,
  groups: {
    read: "읽기",
    write: "쓰기",
    work: "업무",
  },
  formatUnselectedLine: (items) => `고르지 않음: ${items.join(" · ")}`,
};

const ADMIN_BLOCKED_REASON: ScopeChipBlockedReason = {
  key: "admin_policy",
  formatLine: (items) =>
    `관리자가 막음: ${items.join(" · ")}. 다시 허락하면 바로 열려요.`,
};

const WORK_READONLY_REASON: ScopeChipBlockedReason = {
  key: "work_readonly_policy",
  formatLine: (items) =>
    `워크스페이스 정책이 막음: ${items.join(" · ")}. 지금은 읽기만 열려 있어요.`,
};

function sample7Clear(): readonly ScopeChipItem[] {
  return [
    {
      id: "channels_read",
      group: "read",
      label: "채널 · 메시지 · 인박스",
      status: "enabled",
      icon: <MessageSquare aria-hidden="true" />,
    },
    {
      id: "search_read",
      group: "read",
      label: "검색",
      status: "enabled",
      icon: <Search aria-hidden="true" />,
    },
    {
      id: "members_read",
      group: "read",
      label: "멤버 보기",
      status: "enabled",
      icon: <Users aria-hidden="true" />,
    },
    {
      id: "messages_write",
      group: "write",
      label: "보내기",
      status: "enabled",
      icon: <Send aria-hidden="true" />,
    },
    {
      id: "reactions_write",
      group: "write",
      label: "반응",
      status: "enabled",
      icon: <SmilePlus aria-hidden="true" />,
    },
    {
      id: "dm_create",
      group: "write",
      label: "새 DM 열기",
      status: "enabled",
      icon: <MessageSquarePlus aria-hidden="true" />,
    },
    {
      id: "read_state_write",
      group: "write",
      label: "읽음 처리",
      status: "enabled",
      icon: <CheckCheck aria-hidden="true" />,
    },
  ];
}

function sample7Mixed(): readonly ScopeChipItem[] {
  return [
    {
      id: "channels_read",
      group: "read",
      label: "채널 · 메시지 · 인박스",
      status: "enabled",
      icon: <MessageSquare aria-hidden="true" />,
    },
    {
      id: "search_read",
      group: "read",
      label: "검색",
      status: "enabled",
      icon: <Search aria-hidden="true" />,
    },
    {
      id: "members_read",
      group: "read",
      label: "멤버 보기",
      status: "unselected",
      icon: <Users aria-hidden="true" />,
    },
    {
      id: "messages_write",
      group: "write",
      label: "보내기",
      status: "enabled",
      icon: <Send aria-hidden="true" />,
    },
    {
      id: "reactions_write",
      group: "write",
      label: "반응",
      status: "blocked",
      reason: ADMIN_BLOCKED_REASON,
    },
    {
      id: "dm_create",
      group: "write",
      label: "새 DM 열기",
      status: "unselected",
      icon: <MessageSquarePlus aria-hidden="true" />,
    },
    {
      id: "read_state_write",
      group: "write",
      label: "읽음 처리",
      status: "unselected",
      icon: <CheckCheck aria-hidden="true" />,
    },
  ];
}

function sample9TwoReasons(): readonly ScopeChipItem[] {
  return [
    {
      id: "channels_read",
      group: "read",
      label: "채널 · 메시지 · 인박스",
      status: "enabled",
      icon: <MessageSquare aria-hidden="true" />,
    },
    {
      id: "search_read",
      group: "read",
      label: "검색",
      status: "enabled",
      icon: <Search aria-hidden="true" />,
    },
    {
      id: "members_read",
      group: "read",
      label: "멤버 보기",
      status: "enabled",
      icon: <Users aria-hidden="true" />,
    },
    {
      id: "messages_write",
      group: "write",
      label: "보내기",
      status: "enabled",
      icon: <Send aria-hidden="true" />,
    },
    {
      id: "reactions_write",
      group: "write",
      label: "반응",
      status: "blocked",
      reason: ADMIN_BLOCKED_REASON,
    },
    {
      id: "dm_create",
      group: "write",
      label: "새 DM 열기",
      status: "blocked",
      reason: ADMIN_BLOCKED_REASON,
    },
    {
      id: "read_state_write",
      group: "write",
      label: "읽음 처리",
      status: "unselected",
      icon: <CheckCheck aria-hidden="true" />,
    },
    {
      id: "work_read",
      group: "work",
      label: "업무 보기",
      status: "enabled",
      icon: <ClipboardList aria-hidden="true" />,
    },
    {
      id: "work_write",
      group: "work",
      label: "업무 고치기",
      status: "blocked",
      reason: WORK_READONLY_REASON,
    },
  ];
}

const BEFORE_VERTICAL_ROWS = [
  { label: "채널 · 메시지 · 인박스", state: "허용됨" },
  { label: "검색", state: "허용됨" },
  { label: "멤버 보기", state: "허용됨" },
  { label: "보내기", state: "허용됨" },
  { label: "반응", state: "막힘 (관리자가 막음)" },
  { label: "새 DM 열기", state: "막힘 (관리자가 막음)" },
  { label: "읽음 처리", state: "고르지 않음" },
  { label: "업무 보기", state: "허용됨" },
  { label: "업무 고치기", state: "막힘 (워크스페이스 정책이 막음)" },
] as const;

export function ScopeChipsReviewFixture() {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);

  return (
    <main
      className="mx-auto flex w-full max-w-pane-md flex-col gap-6 bg-surface p-6 text-ink"
      data-testid="scope-chips-review-fixture"
    >
      <section
        className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface-raised p-6"
        data-testid="scope-chips-review-before-list"
      >
        <h2 className="text-meta font-semibold text-ink-muted">
          전 · 기존 세로 목록 (9개)
        </h2>
        <ul className="divide-y divide-line rounded-lg bg-sheet">
          {BEFORE_VERTICAL_ROWS.map((row) => (
            <li
              key={row.label}
              className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 px-3 py-2 text-label"
            >
              <span className="min-w-0 font-medium text-ink break-keep">
                {row.label}
              </span>
              <span className="text-meta text-ink-muted break-keep">
                {row.state}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section
        className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface-raised p-6"
        data-testid="scope-chips-review-7-clear"
      >
        <h2 className="text-meta font-semibold text-ink-muted">
          후 · 기본 7개 (막힘 없음)
        </h2>
        <ScopeChips
          items={sample7Clear()}
          copy={REVIEW_COPY}
          testId="review-7-clear"
        />
      </section>

      <section
        className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface-raised p-6"
        data-testid="scope-chips-review-7-mixed"
      >
        <h2 className="text-meta font-semibold text-ink-muted">
          후 · 기본 7개 (켬 3 · 막힘 1 · 고르지 않음 3)
        </h2>
        <ScopeChips
          items={sample7Mixed()}
          copy={REVIEW_COPY}
          testId="review-7-mixed"
        />
      </section>

      <section
        className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface-raised p-6"
        data-testid="scope-chips-review-9-two-reasons"
      >
        <h2 className="text-meta font-semibold text-ink-muted">
          후 · 업무 포함 9개 (켬 5 · 막힘 3 · 까닭 2종 · 미선택 1)
        </h2>
        <ScopeChips
          items={sample9TwoReasons()}
          copy={REVIEW_COPY}
          testId="review-9-two-reasons"
        />
      </section>

      <section
        data-text-scale="large"
        className="flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-surface-raised p-6"
        data-testid="scope-chips-review-large-text"
      >
        <h2 className="text-meta font-semibold text-ink-muted">
          후 · 글자 크게 줄바꿈 (9개)
        </h2>
        <ScopeChips
          items={sample9TwoReasons()}
          copy={REVIEW_COPY}
          testId="review-large-text"
        />
      </section>

      <section
        className="flex min-w-0 flex-col gap-2"
        data-testid="scope-chips-review-dialog-stage"
      >
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            onClick={(event) => {
              setOpener(event.currentTarget);
              setDialogOpen(true);
            }}
            data-testid="scope-chips-review-open-dialog"
          >
            보기 창에서 확인하기
          </Button>
        </div>
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent opener={opener} data-testid="scope-chips-review-dialog">
            <DialogHeader
              icon={<Terminal aria-hidden="true" />}
              title="노트북 Claude Code"
              chip={<StatusChip tone="neutral">카드 토큰</StatusChip>}
              description="이 연결이 할 수 있는 일과 막힌 범위를 한눈에 확인해요."
              showClose
            />
            <DialogBody>
              <ScopeChips
                items={sample9TwoReasons()}
                copy={REVIEW_COPY}
                testId="review-dialog-scope-chips"
              />
            </DialogBody>
            <DialogFooter
              dangerEntry={{
                label: "연결 지우기",
                onClick: () => setDialogOpen(false),
              }}
            />
          </DialogContent>
        </Dialog>
      </section>
    </main>
  );
}
