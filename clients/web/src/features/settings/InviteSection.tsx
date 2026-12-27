import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import {
  fetchWorkspace,
  listInvites,
  resolveServerBaseUrl,
} from "@momo/core/features/settings/api";
import {
  errorMessage,
  formatDay,
  INVITE_EXPIRY_DAYS,
  inviteRoleName,
  inviteStatus,
  isOperatorDenied,
} from "@momo/core/features/settings/model";
import { inviteExpiresAtMs, inviteInput, inviteRoleChoices, inviteShare } from "@momo/core/features/settings/inviteShare";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { inviteIssueErrorCopy } from "./inviteIssueError";
import { workspaceIdentityKey } from "@/features/workspace/useWorkspace";
import { INVITE_CREATE_BUSY_KEY, INVITE_CREATE_LABEL_KEY } from "./inviteLabels";
import { IssuedInviteCard } from "./IssuedInviteCard";
import { ChoiceRadios, Field, OperatorNotice } from "./SettingsFields";
import { SettingsSection } from "./shell/SettingsSection";
import { CardBody } from "./workTierPolicy";
import { useInviteMaker, useIssueInvite } from "./useIssueInvite";
import { BlockedReason, type BlockedFrame } from "@/features/common/BlockedReason";

// =============================================================================
// 멤버와 초대 (R-1 §5, 온보딩 감사 W-O1/W-O5): issue an invite code and hand
// the new member a link that opens the app already pointed at this server.
//
// The link format is not invented here: docs/onboarding-deeplink.md is the
// contract that the macOS/iOS clients parse, so the assembly lives in model.ts
// beside its test. The raw code comes back exactly once (the server keeps only
// a hash), which is why the panel shows it as a one-time block with the paste
// card and a mail draft, not as a row that can be re-read later.
//
// 설정 > 멤버와 초대 (#3578 S5b): 카드 둘. 「발급한 초대 링크」(목록 또는 빈 상태)와 「새 초대
// 링크」(폼). 목록을 읽는 것부터 서버가 소유자·관리자에게만 열어 두므로(invites.rs `list`),
// 403은 카드 안 `OperatorNotice`다. 발급 직후 코드는 세 번째 카드로 한 번만 보인다.
// =============================================================================

/** 상태는 그릇 없는 글자다(#8108). 색은 낱말을 거들 뿐이다. */
const INVITE_STATUS_TEXT = { ok: "text-ok", warn: "text-warn", muted: "text-ink-muted" } as const;

/**
 * 잠긴 발급이 가리키는 사유 (#1559, #1542 동형).
 *
 * 모듈 상수 id 인 이유는 `CHAIN_FULL_NOTE_ID` 와 같다: 이 패널에 이 폼은 하나뿐이라
 * `useId` 가 벌어 주는 유일성이 살 자리가 없고, 상수는 계약 테스트가 배선을
 * 문자열로 확인할 수 있게 한다.
 *
 * 뒷문장이 「다시 연결되면 그대로 보내집니다」가 **아닌** 이유: 이 클라이언트에
 * 오프라인 큐는 존재하지 않는다(`clients/web/src` 어디에도 `networkMode` 도
 * `onlineManager` 도 없고, 위 `submit` 은 `create.mutate()` 앞에서 하드 리턴한다).
 * 다시 연결된 뒤 이 사람이 한 번 더 눌러야 하고, 문장은 그 사실을 말한다.
 *
 * 형제 표면(이벤트 구독 만들기)은 그 거짓 약속을 들고 있었고, 이 goal 이 그 문장을
 * 이 문장과 같은 뜻으로 고쳤다 (#1559 회전 1 · design-review #1595 H4). 두 표면은
 * 이제 같은 잠금에 같은 사실을 말한다 — 스캔이 그 금지를 전 파일에 건다.
 */
const OFFLINE_NOTE_ID = "invite-create-offline-note";
const OFFLINE_CREATE_REASON: BlockedFrame = "createInviteLink";

export function InviteSection({
  workspaceId,
  offline,
}: {
  workspaceId: string;
  offline: boolean;
}) {
  const invites = useQuery({
    queryKey: ["settings", "invites", workspaceId],
    queryFn: () => listInvites(workspaceId),
    retry: false,
  });
  const workspace = useQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });

  const [role, setRole] = useState("member");
  const [maxUses, setMaxUses] = useState("1");
  const [days, setDays] = useState("7");
  const [formError, setFormError] = useState<string | null>(null);
  const { issued, issuedRef, create, clearIssued } = useIssueInvite(workspaceId);
  const maker = useInviteMaker(workspaceId);
  const formatMessage = useFormatMessage();
  // 「관리자」는 소유자의 선택지다(ADR-0243 D13). 고른 뒤에 내 역할이 바뀌어 사라졌으면 멤버로 돌아간다.
  const roles = inviteRoleChoices(maker.role, workspace.data?.roleLabels, formatMessage);
  const chosen = roles.some((choice) => choice.id === role) ? role : "member";
  const admin = chosen === "admin";
  const workspaceName = workspace.data?.name ?? "oort";
  // 눌러서 여는 초대가 서면 이 화면의 주 단추는 「초대 복사」다. 여섯 줄 글이 서면(옛 서버 · 바깥에서 안 열리는 주소) 만들기 그대로다.
  const handingOver =
    issued !== null &&
    inviteShare({ workspaceName, appBaseUrl: resolveServerBaseUrl(), issued }, formatMessage).kind === "page";

  function submit(event: React.FormEvent) {
    event.preventDefault();
    // `aria-disabled` 는 클릭도 Enter 도 막지 않으므로(초점을 잃지 않는 것이
    // 요점이다) 거절은 여기서 한다. 사용 횟수 칸에서 누른 Enter(암묵적 제출)도
    // 같은 발급을 내므로 `onClick` 이 아니라 폼이 가드를 진다 (#1559).
    if (offline || create.isPending) return;
    const uses = Number(maxUses);
    if (!admin && (!Number.isInteger(uses) || uses < 1 || uses > 10_000)) {
      setFormError(formatMessage("settings.invite.maxUsesInvalid"));
      return;
    }
    setFormError(null);
    clearIssued();
    create.mutate(inviteInput(chosen, uses, Number(days)));
  }

  const description = formatMessage("settings.invite.description");

  if (invites.isPending) {
    return (
      <div className="flex min-w-0 flex-col gap-8" data-testid="members-page">
        <SettingsSection title={formatMessage("settings.invite.listTitle")} description={description}>
          <CardBody>
            <Skeleton ready={false} rows={4} />
          </CardBody>
        </SettingsSection>
      </div>
    );
  }

  if (invites.isError) {
    return (
      <div className="flex min-w-0 flex-col gap-8" data-testid="members-page">
        <SettingsSection title={formatMessage("settings.invite.listTitle")} description={description}>
          <CardBody>
            {isOperatorDenied(invites.error) ? (
              <OperatorNotice
                bare
                who={formatMessage("settings.invite.operatorOnly")}
                contact={formatMessage("settings.invite.operatorContact")}
              />
            ) : (
              <InlineBanner
                message={errorMessage(invites.error)}
                actionLabel={formatMessage("common.action.retry")}
                onAction={() => void invites.refetch()}
                separator={false}
                className="px-0"
                testId="invite-error"
              />
            )}
          </CardBody>
        </SettingsSection>
      </div>
    );
  }

  const rows = invites.data;
  const createError = create.isError ? inviteIssueErrorCopy(create.error) : null;

  return (
    <div className="flex min-w-0 flex-col gap-8" data-testid="members-page">
      <SettingsSection
        title={formatMessage("settings.invite.listTitle")}
        description={formatMessage("settings.invite.listDescription")}
        testId="invite-list-card"
      >
        {rows.length === 0 ? (
          <EmptyInvite
            headline={formatMessage("settings.invite.emptyHeadline")}
            detail={formatMessage("settings.invite.emptyDetail")}
            testId="invite-empty"
          />
        ) : (
          // 줄마다 값이 같은 열에 선다(#8108). 열 폭은 목록이 한 번만 정하고 줄은 그대로 물려받는다. 좁으면 두 줄로 접힌다. 창이 아니라 이
          // 목록의 폭을 본다: 설정의 옆 목차가 서면 창이 넓어도 이 자리는 좁고, 그때 다섯 칸을 세우면 역할이 한 글자씩 꺾인다.
          <div className="@container">
            <ul
              className="flex flex-col divide-y divide-line @lg:grid @lg:grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] @lg:gap-x-6"
              data-testid="invite-list"
            >
              {rows.map((invite) => {
                const status = inviteStatus(invite);
                return (
                  <li
                    key={invite.id}
                    className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3 @lg:col-span-full @lg:grid @lg:grid-cols-subgrid @lg:gap-x-6"
                  >
                    <span className="font-mono text-body text-ink" data-numeric>
                      {invite.codePreview}
                    </span>
                    <span className={cn("text-meta", INVITE_STATUS_TEXT[status.tone])}>{status.label}</span>
                    <span className="text-meta text-ink-muted">
                      {inviteRoleName(invite.role, workspace.data?.roleLabels, formatMessage)}
                    </span>
                    <span className="text-meta text-ink-muted @lg:text-right" data-numeric>
                      {formatMessage("settings.invite.usedCount", { used: invite.usedCount, max: invite.maxUses })}
                    </span>
                    <span className="text-meta text-ink-muted @lg:text-right" data-numeric>
                      {formatMessage("settings.invite.until", { date: formatDay(invite.expiresAtMs) })}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title={formatMessage("settings.invite.newTitle")}
        description={description}
        testId="invite-create-card"
      >
        <form
          className="flex min-w-0 flex-col divide-y divide-line"
          onSubmit={submit}
          data-testid="invite-create-form"
        >
          {/* 날고 있는 발급은 `busy` 로 말한다 — `disabled` 가 아니다 (#1559 회전 1).
              `ChoiceRadios.busy` 의 독스트링이 그 용도로 그 prop 이 있는 이유를 적어
              두었다: `disabled` 는 `<fieldset disabled>` 가 되고, 초점을 쥔 라디오가
              그렇게 꺼지면 초점이 <body> 로 떨어져 발급 한 번에 패널 꼭대기로
              튕긴다. 형제 셋(`WebhookSection` 의 수신 방식, `WorkHostSection` 의
              엔진·티어)이 이미 그렇게 한다. */}
          {roles.length > 1 && (
            <div className="p-4">
              <ChoiceRadios
                name="invite-role"
                legend={formatMessage("settings.invite.roleLegend")}
                choices={roles}
                value={chosen}
                onChange={setRole}
                busy={create.isPending}
                hint={admin ? formatMessage("settings.invite.adminTerms") : undefined}
              />
            </div>
          )}

          {/* 관리자로 들어오는 초대는 언제나 한 명 · 7일이라 고를 것이 없다. */}
          {!admin && (
            <>
              <div className="px-4 py-3">
                <Field
                  label={formatMessage("settings.invite.maxUsesLabel")}
                  htmlFor="invite-max-uses"
                  hint={formatMessage("settings.invite.maxUsesHint")}
                >
                  {/* A count is not a URL: it gets the named narrow pane, not the
                      full form width. max-w rather than a flat width so a window
                      narrower than the pane shrinks the field instead of pushing a
                      sideways scroll into the settings body (MOMO-610). */}
                  <Input
                    id="invite-max-uses"
                    name="maxUses"
                    type="number"
                    min={1}
                    max={10000}
                    value={maxUses}
                    onChange={(e) => setMaxUses(e.target.value)}
                    className="w-full max-w-pane"
                  />
                </Field>
              </div>

              <div className="p-4">
                <ChoiceRadios
                  name="invite-expiry"
                  legend={formatMessage("settings.invite.expiryLegend")}
                  choices={INVITE_EXPIRY_DAYS.map((d) => ({
                    id: String(d),
                    label: formatMessage("settings.invite.expiryDays", { days: d }),
                    detail: formatMessage("settings.invite.expiryDetail", { date: formatDay(inviteExpiresAtMs(d)) }),
                  }))}
                  value={days}
                  onChange={setDays}
                  busy={create.isPending}
                />
              </div>
            </>
          )}

          {(formError || createError) && (
            <div className="flex flex-col gap-1 px-4 py-3">
              {formError && (
                <p className="text-meta text-danger" role="alert">
                  {formError}
                </p>
              )}
              {createError && (
                <p className="text-meta text-danger" role="alert" title={createError.detail}>
                  {createError.key ? formatMessage(createError.key) : createError.message}
                </p>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 px-4 py-3">
            {/* 잠긴 컨트롤은 사유를 든다 (#1542 · design-review #1557 M). 회색이
                혼자 서면 「당신에게는 권한이 없다」로 읽히는데, 이 사람은 발급할 수
                있고 지금 rail 이 내려가 있을 뿐이다. 문장이 무엇을 약속하고 무엇을
                약속하지 않는지는 위 `OFFLINE_CREATE_REASON` 독스트링이 진다. */}
            {offline && (
              <span
                id={OFFLINE_NOTE_ID}
                className="min-w-0 flex-1 break-keep text-meta text-ink-muted"
                data-testid="invite-create-offline"
              >
                <BlockedReason frame={OFFLINE_CREATE_REASON} />
              </span>
            )}
            {/* 진행과 잠금은 다른 축이다 (#1486 회전 · #1541 · #1559). 이 자리는
                그 문법의 어느 쪽도 갖고 있지 않았다: 낱말은 바뀌는데 `aria-busy` 가
                없어 낭독은 「초대 링크 만들기」에 머물렀고, native `disabled` 가
                진행 프레임에서까지 버튼을 흐리고 tab order 에서 뺐다.
                잠그는 사실은 오프라인 하나이고, 진행은 낱말과 `aria-busy` 가 진다.
                가드는 폼이 진다(위 `submit`). */}
            <Button
              type="submit"
              size="sm"
              variant={handingOver ? "secondary" : "default"}
              aria-disabled={offline || undefined}
              aria-busy={create.isPending || undefined}
              aria-describedby={offline ? OFFLINE_NOTE_ID : undefined}
              className={cn(offline && "opacity-50")}
              data-testid="invite-create"
            >
              {create.isPending ? formatMessage(INVITE_CREATE_BUSY_KEY) : formatMessage(INVITE_CREATE_LABEL_KEY)}
            </Button>
          </div>
        </form>
      </SettingsSection>

      {issued && (
        <SettingsSection title={formatMessage("settings.invite.issuedTitle")} testId="invite-issued-card">
          <IssuedInviteCard
            place="section"
            issued={issued}
            workspaceName={workspaceName}
            makerName={maker.name}
            issuedRef={issuedRef}
          />
        </SettingsSection>
      )}
    </div>
  );
}
