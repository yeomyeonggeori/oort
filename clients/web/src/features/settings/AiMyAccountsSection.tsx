import { forwardRef, useCallback, useEffect, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import type {
  LocalHarnessId,
  LocalHarnessProbe,
} from "@momo/core/features/hostedAgents/detect";
import {
  AI_CONNECT_ROW_COPY,
  AI_CONNECT_SERVER_OFF_NOTE_KEY,
  harnessPill,
  type HarnessPill,
} from "@momo/core/features/onboarding/aiConnect";
import { harnessPillView } from "@momo/core/features/settings/aiLinkPill";
import {
  RELOGIN_LABEL,
  addSubscriptionCreateFailed,
  destructiveActionLabel,
  myAccountRowDetail,
  myAccountRowTitle,
  myAccountRows,
  restoreHiddenLine,
  type HarnessProfileRef,
  type MyAccountRow,
} from "@momo/core/features/settings/harnessProfiles";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { Skeleton } from "@/features/common/States";
import { IS_TAURI } from "@/lib/env";
import {
  harnessProfileCreate,
  harnessProfileList,
  harnessProfileRemove,
  harnessProfileStatus,
} from "@/lib/tauri";
import { AI_CONNECT_REENTRY_PATH } from "@/features/welcome/aiConnectReentry";
import { HarnessLoginDialog } from "@/features/welcome/harnessLogin/HarnessLoginDialog";
import { HarnessUnlinkDialog } from "@/features/welcome/harnessLogin/HarnessUnlinkDialog";
import { useSubscriptionEntryState } from "@/features/welcome/SubscriptionAgentEntry";
import { useLocalHarnessWatch } from "@/features/welcome/useLocalHarnessWatch";
import {
  forgetAccount,
  rowsUsingAccount,
  type AiDefaultsAccount,
} from "@momo/core/features/settings/aiDefaults";
import {
  publishMyAccounts,
  readAiDefaults,
  useAiDefaults,
  writeAiDefaults,
} from "./aiDefaultsStore";
import {
  AddSubscriptionDialog,
  type AddSubscriptionDraft,
} from "./AddSubscriptionDialog";
import {
  AiFoot,
  AiLineRow,
  AiLogo,
  AiPill,
  AiSection,
  AiSectionHead,
  AiSource,
} from "./aiAccountsParts";
import {
  MY_ACCOUNTS_BROWSER_LINE_KEY,
  MY_ACCOUNTS_DENIED_DETAIL_KEY,
  MY_ACCOUNTS_EMPTY_DETAIL_KEY,
  MY_ACCOUNTS_EMPTY_LINE_KEY,
  myAccountsBrowserTab,
  readHiddenDefaults,
  readProbeFixture,
  readDesignParam,
  readProfilesFixture,
  readUnlinkFixture,
  writeHiddenDefaults,
} from "./aiMyAccountsModel";

// =============================================================================
// AI › 내 계정 · 이 맥 (#2877 틀, #2938 감지, #2878 연결 지점).
//
// 이 절이 싣는 것은 이 맥의 공식 CLI 구독이다. 줄은 두 종류다(코어
// `harnessProfiles.ts`).
//
// - **기본 로그인**: 설치된 CLI마다 한 줄. 사용자가 원래 터미널에서 쓰던 로그인이다.
//   ⋯ › 「목록에서 빼기」만 있고 로그아웃하지 않는다(Q2). 뺀 목록은 이 기기에만 둔다.
// - **oort 프로필**: 「구독 추가」가 만든 계정 폴더(ADR-0191 D1). ⋯ › 「다시 로그인」은
//   #2816 로그인 모달을 **그 프로필로** 열고, 「연결 해제」는 숨은 PTY에서 공식 CLI
//   로그아웃 → 셸이 확인한 뒤 폴더 삭제(ADR-0190 D3-f).
//
// 「구독 추가」는 CLI와 라벨을 받아 셸에 폴더를 만들게 하고, 로그인 모달을 그 프로필로
// 연다. 연결되면 목록에 새 줄이 선다. 실패·취소면 그 폴더를 지우고(셸이 로그인 안 됨을
// 확인한 뒤) 추가 창으로 돌아온다(시안 §4 2a).
//
// 로그인 모달·해제 창은 채팅 연결 카드(#2961)·온보딩과 **같은 부품**이다
// (`HarnessLoginDialog`). 이 절은 프로필 인자만 더 넘긴다.
//
// 브라우저 탭에는 이 맥의 CLI가 없다. 그 탭에서는 이유 한 줄만 둔다(시안 §6).
// =============================================================================

export const MY_ACCOUNTS_HEADING_ID = "ai-my-accounts-title";

const PROFILES_KEY = ["local", "harness-profiles"] as const;

export function AiMyAccountsSection({
  onAddApiKey,
  title,
  scope,
}: {
  /** 운영자면 팀 AI 키 절의 키 폼을 연다. 없으면 추가 창의 API 키 선택이 잠긴다. */
  onAddApiKey?: () => void;
  title?: string;
  scope?: string;
}) {
  const formatMessage = useFormatMessage();
  const resolvedTitle = title ?? formatMessage("settings.aiAccounts.title");
  const resolvedScope = scope ?? formatMessage("settings.aiAccounts.scopeThisMac");
  const state = useSubscriptionEntryState();
  const browserTab = myAccountsBrowserTab(state, IS_TAURI);
  useReentryFocusReturn();

  return (
    <AiSection labelledBy={MY_ACCOUNTS_HEADING_ID} testId="ai-my-accounts">
      <AiSectionHead
        id={MY_ACCOUNTS_HEADING_ID}
        title={resolvedTitle}
        scope={resolvedScope}
      />
      {state === "pending" && !browserTab ? (
        <Skeleton ready={false} rows={1} className="py-3" />
      ) : browserTab ? (
        <AiLineRow testId="subscription-entry" surface="desktop-only" last>
          <span data-testid="subscription-entry-detail">
            {formatMessage(MY_ACCOUNTS_BROWSER_LINE_KEY)}
          </span>
        </AiLineRow>
      ) : state === "rows" ? (
        <MyAccountRows onAddApiKey={onAddApiKey} />
      ) : (
        <AiLineRow testId="subscription-entry" surface={state} last>
          <span>{formatMessage(MY_ACCOUNTS_EMPTY_LINE_KEY)}</span>
          {state === "server-off" && (
            <span
              className="text-meta text-ink-muted"
              data-testid="subscription-entry-detail"
            >
              {formatMessage(AI_CONNECT_SERVER_OFF_NOTE_KEY)}
            </span>
          )}
          {state === "denied" && (
            <span
              className="text-meta text-ink-muted"
              data-testid="subscription-entry-detail"
            >
              {formatMessage(MY_ACCOUNTS_DENIED_DETAIL_KEY)}
            </span>
          )}
        </AiLineRow>
      )}
    </AiSection>
  );
}

/**
 * 재진입(AI 연결 화면)을 닫고 설정으로 돌아오면 초점을 「구독 추가」로 돌린다
 * (#2909 review M3). 재진입은 셸 위의 층이라 이 절은 그동안 마운트돼 있다.
 */
function useReentryFocusReturn() {
  useEffect(() => {
    let last = window.location.hash;
    const onHash = () => {
      const was = last;
      last = window.location.hash;
      if (
        !was.startsWith(`#${AI_CONNECT_REENTRY_PATH}`) ||
        last.startsWith(`#${AI_CONNECT_REENTRY_PATH}`)
      ) {
        return;
      }
      // 셸의 inert가 풀린 다음 프레임에 옮긴다.
      window.requestAnimationFrame(() => {
        const target =
          document.querySelector<HTMLElement>(
            "[data-testid='subscription-entry-open']",
          ) ?? document.getElementById(MY_ACCOUNTS_HEADING_ID);
        target?.focus({ preventScroll: false });
      });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
}

interface LoginTarget {
  harness: LocalHarnessId;
  profile: string | null;
  /** 「구독 추가」가 방금 만든 폴더인가: 연결되지 않고 닫히면 지운다. */
  fresh: AddSubscriptionDraft | null;
}

function profileKey(profile: HarnessProfileRef): string {
  return `${profile.harness}/${profile.label}`;
}

function MyAccountRows({ onAddApiKey }: { onAddApiKey?: () => void }) {
  const formatMessage = useFormatMessage();
  const client = useQueryClient();
  const probeFixture = readProbeFixture();
  const profilesFixture = readProfilesFixture(formatMessage);
  const unlinkFixture = readUnlinkFixture();
  // design 캡처: `?aiLogin=waiting` 이면 로그인 모달을 PTY 없이 그 상태로 그린다.
  const loginFixture =
    readDesignParam("aiLogin") === "waiting"
      ? { status: { phase: "waiting" as const } }
      : null;
  const harness = useLocalHarnessWatch({
    enabled: true,
    fixture: probeFixture ? { probes: probeFixture } : null,
  });
  const profilesQuery = useQuery({
    queryKey: PROFILES_KEY,
    queryFn: harnessProfileList,
    enabled: profilesFixture === null,
    retry: false,
  });
  const profiles = profilesFixture?.profiles ?? profilesQuery.data ?? [];
  const statusQueries = useQueries({
    queries: profiles.map((profile) => ({
      queryKey: [...PROFILES_KEY, "status", profile.harness, profile.label],
      queryFn: () => harnessProfileStatus(profile),
      enabled: profilesFixture === null,
      retry: false,
    })),
  });
  const statusOf = (profile: HarnessProfileRef): LocalHarnessProbe | null => {
    if (profilesFixture)
      return profilesFixture.status[profileKey(profile)] ?? null;
    const at = profiles.findIndex(
      (row) => profileKey(row) === profileKey(profile),
    );
    return at === -1 ? null : (statusQueries[at]?.data ?? null);
  };

  const [hidden, setHidden] = useState<LocalHarnessId[]>(readHiddenDefaults);
  const [login, setLogin] = useState<LoginTarget | null>(null);
  const [noCli, setNoCli] = useState(false);
  const loginConnected = useRef(false);
  const pendingDiscard = useRef<AddSubscriptionDraft | null>(null);
  const [adding, setAdding] = useState<{
    draft: AddSubscriptionDraft | null;
  } | null>(null);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [unlink, setUnlink] = useState<Pick<
    MyAccountRow,
    "harness" | "profile"
  > | null>(
    unlinkFixture && profilesFixture
      ? { harness: "claude", profile: formatMessage("settings.aiAccounts.demoLabelWork") }
      : null,
  );
  const addRef = useRef<HTMLButtonElement>(null);
  const unlinkOpener = useRef<HTMLElement | null>(null);

  const refreshProfiles = useCallback(() => {
    void client.invalidateQueries({ queryKey: PROFILES_KEY });
  }, [client]);

  // 해제·목록에서 빼기가 끝나면 그 줄(과 연 ⋯)이 사라진다. 초점이 <body>로 떨어지지
  // 않게 줄 목록이 바뀐 뒤 「구독 추가」로 옮긴다(design-review #2878 H-1).
  const [refocusAfterRemoval, setRefocusAfterRemoval] = useState(false);
  const rowsKey =
    harness.probes === null
      ? ""
      : myAccountRows({ probes: harness.probes, profiles, hiddenDefaults: hidden })
          .map((row) => row.key)
          .join("|");
  // 한 번 쓰고 버리는 표지: 줄이 곧 사라지지 않으면(드문 경우) 5초 뒤 내린다.
  // 나중의 관련 없는 목록 변화가 초점을 끌어가지 않게(2차 design-review L-1).
  useEffect(() => {
    if (!refocusAfterRemoval) return;
    const timer = window.setTimeout(() => setRefocusAfterRemoval(false), 5_000);
    return () => window.clearTimeout(timer);
  }, [refocusAfterRemoval]);
  useEffect(() => {
    if (!refocusAfterRemoval || unlink !== null) return;
    const opener = unlinkOpener.current;
    if (opener && opener.isConnected) return;
    setRefocusAfterRemoval(false);
    addRef.current?.focus();
  }, [refocusAfterRemoval, unlink, rowsKey]);

  // 기본 AI 표(#2881)가 같은 줄을 선택지로 쓴다: 감지를 한 번 더 돌리지 않게 알린다.
  const accountsSnapshot: AiDefaultsAccount[] | null =
    harness.probes === null
      ? null
      : myAccountRows({ probes: harness.probes, profiles, hiddenDefaults: hidden }).map((row) => {
          const probe =
            row.profile === null
              ? (harness.probes?.find((p) => p.id === row.harness) ?? null)
              : statusOf({ harness: row.harness, label: row.profile });
          return { harness: row.harness, label: row.profile, auth: probe?.auth ?? "unknown" };
        });
  const accountsSnapshotKey =
    accountsSnapshot === null
      ? null
      : accountsSnapshot.map((a) => `${a.harness}/${a.label ?? ""}=${a.auth}`).join("|");
  const latestAccounts = useRef(accountsSnapshot);
  latestAccounts.current = accountsSnapshot;
  useEffect(() => {
    publishMyAccounts(latestAccounts.current);
  }, [accountsSnapshotKey]);
  useEffect(() => () => publishMyAccounts(null), []);
  const aiDefaults = useAiDefaults();

  if (harness.probes === null) {
    return <Skeleton ready={false} rows={1} className="py-3" />;
  }
  const installed = harness.probes
    .filter((probe) => probe.installed)
    .map((probe) => probe.id);
  const rows = myAccountRows({
    probes: harness.probes,
    profiles,
    hiddenDefaults: hidden,
  });
  const hiddenInstalled = hidden.filter((id) => installed.includes(id));
  const takenLabels = {
    claude: profiles.filter((p) => p.harness === "claude").map((p) => p.label),
    codex: profiles.filter((p) => p.harness === "codex").map((p) => p.label),
  } as const;

  const openAdd = () => {
    // 설치된 CLI가 없으면 추가할 곳이 없다: 이유 한 줄만 말한다.
    if (installed.length === 0) {
      setNoCli(true);
      return;
    }
    setNoCli(false);
    setAddError(null);
    setAdding({ draft: null });
  };

  const submitAdd = (draft: AddSubscriptionDraft) => {
    setAddBusy(true);
    setAddError(null);
    void harnessProfileCreate({
      harness: draft.harness,
      label: draft.label,
    }).then(
      () => {
        setAddBusy(false);
        setAdding(null);
        loginConnected.current = false;
        setLogin({
          harness: draft.harness,
          profile: draft.label,
          fresh: draft,
        });
      },
      (error: unknown) => {
        setAddBusy(false);
        setAddError(addSubscriptionCreateFailed(String(error)));
      },
    );
  };

  const closeLogin = () => {
    const target = login;
    setLogin(null);
    if (!target) return;
    if (target.fresh && !loginConnected.current) {
      // 방금 만든 폴더인데 연결되지 않았다. 추가 창으로 돌아오고(값을 들고),
      // 폴더 정리는 로그인 CLI가 정말 끝난 뒤(`onLoginEnded`)에 셸에 맡긴다. 셸은
      // 해제와 같은 조건(CLI의 구조화된 「로그인 안 됨」)으로만 지운다(#2996 M-1).
      pendingDiscard.current = target.fresh;
      setAdding({ draft: target.fresh });
      return;
    }
    refreshProfiles();
  };

  const onLoginEnded = (ended: boolean) => {
    const draft = pendingDiscard.current;
    pendingDiscard.current = null;
    if (!draft || !ended) {
      // 끝나지 않은 CLI 옆에서는 치우지 않는다: 폴더는 「로그인 필요」 줄로 남는다.
      refreshProfiles();
      return;
    }
    void harnessProfileRemove({ harness: draft.harness, label: draft.label })
      .catch(() => "unknown" as const)
      .finally(refreshProfiles);
  };

  const moreId = (row: Pick<MyAccountRow, "harness" | "profile">) =>
    row.profile === null
      ? `my-account-${row.harness}-more`
      : `my-account-${row.harness}/${row.profile}-more`;

  return (
    <>
      {rows.length === 0 ? (
        <AiLineRow
          testId="subscription-entry"
          surface="rows"
          action={<AddButton ref={addRef} onClick={openAdd} />}
        >
          <span>{formatMessage(MY_ACCOUNTS_EMPTY_LINE_KEY)}</span>
          <span
            className="text-meta text-ink-muted"
            data-testid="subscription-entry-detail"
          >
            {formatMessage(MY_ACCOUNTS_EMPTY_DETAIL_KEY)}
          </span>
        </AiLineRow>
      ) : (
        <>
          <ul
            className="flex min-w-0 flex-col"
            aria-label={formatMessage("settings.aiAccounts.listLabel")}
          >
            {rows.map((row) => {
              const probe =
                row.profile === null
                  ? (harness.probes?.find((p) => p.id === row.harness) ?? null)
                  : statusOf({ harness: row.harness, label: row.profile });
              const pill: HarnessPill =
                row.profile === null
                  ? harness.pill(row.harness)
                  : probe === null
                    ? "checking"
                    : harnessPill(probe);
              return (
                <MyAccountRowView
                  key={row.key}
                  row={row}
                  pill={pill}
                  moreTestId={moreId(row)}
                  onLogin={() => {
                    loginConnected.current = false;
                    setLogin({
                      harness: row.harness,
                      profile: row.profile,
                      fresh: null,
                    });
                  }}
                  onDestructive={(opener) => {
                    unlinkOpener.current = opener;
                    setUnlink({ harness: row.harness, profile: row.profile });
                  }}
                />
              );
            })}
          </ul>
          <AiLineRow
            testId="subscription-entry"
            surface="rows"
            action={<AddButton ref={addRef} onClick={openAdd} />}
            last
          >
            <span
              className="text-meta text-ink-muted"
              data-testid="subscription-entry-detail"
            >
              {formatMessage("settings.aiAccounts.addAnotherHint")}
            </span>
          </AiLineRow>
        </>
      )}
      {hiddenInstalled.length > 0 && (
        <button
          type="button"
          className="harness-login-disclosure press focus-visible:focus-ring self-start pt-2"
          onClick={() => {
            writeHiddenDefaults([]);
            setHidden([]);
          }}
          data-testid="my-account-restore-hidden"
        >
          {restoreHiddenLine(hiddenInstalled.length)}
        </button>
      )}
      {noCli && (
        <p className="break-keep pt-2 text-meta text-ink-muted" role="status" data-testid="my-account-no-cli">
          {formatMessage("settings.aiAccounts.noCliInstalled")}
        </p>
      )}
      <AiFoot>{formatMessage("settings.aiAccounts.ownAccountFoot")}</AiFoot>

      <AddSubscriptionDialog
        open={adding !== null}
        opener={addRef}
        installed={installed}
        takenLabels={takenLabels}
        initial={adding?.draft ?? null}
        busy={addBusy}
        error={addError}
        onCancel={() => setAdding(null)}
        onSubmit={submitAdd}
        onAddApiKey={
          onAddApiKey
            ? () => {
                setAdding(null);
                onAddApiKey();
              }
            : undefined
        }
      />

      <HarnessLoginDialog
        harness={login?.harness ?? null}
        profile={login?.profile ?? null}
        onClose={closeLogin}
        onConnected={(id) => {
          loginConnected.current = true;
          if (login?.profile === null) harness.recheck(id);
          refreshProfiles();
        }}
        onFallbackStarted={(id) => harness.recheck(id)}
        fixture={loginFixture}
        onLoginEnded={onLoginEnded}
        focusAfterConnected={() =>
          login
            ? document.querySelector<HTMLElement>(
                `[data-testid="${moreId(login)}"]`,
              )
            : null
        }
      />

      <HarnessUnlinkDialog
        row={unlink}
        opener={unlinkOpener}
        onClose={() => {
          setUnlink(null);
          // 진행 중에 닫혀도 폴더 상태가 바뀌었을 수 있다: 목록을 다시 묻는다.
          refreshProfiles();
        }}
        impact={unlink ? rowsUsingAccount(aiDefaults, { harness: unlink.harness, label: unlink.profile }) : []}
        onRemoveFromList={(row) => {
          setRefocusAfterRemoval(true);
          // 창이 이미 알린 대로, 이 로그인을 고른 기본 AI 칸은 기본값으로 돌아간다.
          writeAiDefaults(forgetAccount(readAiDefaults(), { harness: row.harness, label: null }));
          const next = [
            ...hidden.filter((id) => id !== row.harness),
            row.harness,
          ];
          writeHiddenDefaults(next);
          setHidden(next);
        }}
        onUnlinked={(done) => {
          if (done) setRefocusAfterRemoval(true);
          if (done && unlink && unlink.profile !== null) {
            writeAiDefaults(forgetAccount(readAiDefaults(), { harness: unlink.harness, label: unlink.profile }));
          }
          refreshProfiles();
        }}
        fixture={unlinkFixture ? { status: unlinkFixture } : null}
      />
    </>
  );
}

const AddButton = forwardRef<HTMLButtonElement, { onClick: () => void }>(
  function AddButton({ onClick }, ref) {
    const formatMessage = useFormatMessage();
    return (
      <Button
        ref={ref}
        type="button"
        size="sm"
      variant="secondary"
        className="tap-target"
        onClick={onClick}
        data-testid="subscription-entry-open"
      >
        {formatMessage("settings.aiAccounts.addButton")}
      </Button>
    );
  },
);

function MyAccountRowView({
  row,
  pill,
  moreTestId,
  onLogin,
  onDestructive,
}: {
  row: MyAccountRow;
  pill: HarnessPill;
  moreTestId: string;
  onLogin: () => void;
  onDestructive: (opener: HTMLElement | null) => void;
}) {
  // 판정은 코어 한 곳(#2941): 채팅 연결 카드의 같은 줄과 같은 알약이다.
  const formatMessage = useFormatMessage();
  const view = harnessPillView(formatMessage, pill);
  const title = myAccountRowTitle(row);
  const moreLabel = formatMessage("settings.aiAccounts.moreLabel", { title });
  const loginActionLabel =
    row.profile === null ? formatMessage("settings.aiAccounts.login") : RELOGIN_LABEL;
  const moreRef = useRef<HTMLButtonElement>(null);
  const testId =
    row.profile === null
      ? `my-account-${row.harness}`
      : `my-account-${row.harness}/${row.profile}`;
  const needsLogin = pill === "login" || pill === "recheck";
  return (
    // 좁은 폭에서는 이름 줄이 한 줄을 다 쓰고 상태·행동이 그 밑 오른쪽으로 내려간다
    // (라벨이 「Claud…」로 잘리지 않게).
    <li
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-2 py-3"
      data-testid={testId}
      data-pill={pill}
      data-kind={row.kind}
    >
      <div className="flex min-w-0 flex-1 basis-full items-center gap-3 sm:basis-0">
        <AiLogo tool={row.harness} mark={formatMessage(AI_CONNECT_ROW_COPY[row.harness].markKey)} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="break-keep text-body font-semibold text-ink [overflow-wrap:anywhere]">
            {title}
          </span>
          <span className="truncate text-meta text-ink-muted">
            <AiSource>{formatMessage("settings.aiAccounts.sourceSubscription")}</AiSource>
            {myAccountRowDetail(row)}
          </span>
        </div>
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-3">
        <span className="shrink-0" data-testid={`${testId}-state`}>
          <AiPill tone={view.tone}>{view.text}</AiPill>
        </span>
        {/* 로그인이 필요한 줄은 알약만으로 끝나지 않는다: 같은 줄(같은 프로필)로 로그인
          모달을 바로 연다(시안 §3 「재연동 연결 지점」). */}
        {needsLogin && (
          <Button
            type="button"
            size="sm"
            // 로그인 필요 줄의 회복 행동은 한 무게(시안 §3 `.btn pri`). 「구독 추가」는 윤곽 보조다.
            className="tap-target shrink-0"
            aria-label={formatMessage("settings.aiAccounts.loginAriaLabel", {
              title,
              action: loginActionLabel,
            })}
            onClick={onLogin}
            data-testid={`${testId}-login`}
          >
            {loginActionLabel}
          </Button>
        )}
        <DropdownMenu>
          <Tooltip label={moreLabel} side="bottom">
            <DropdownMenuTrigger asChild>
              <IconButton
                ref={moreRef}
                size="sm"
                label={moreLabel}
                tooltip={false}
                className="ai-more tap-target rounded-md text-icon"
                data-testid={moreTestId}
              >
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </IconButton>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent align="end" data-testid={`${testId}-menu`}>
            {row.profile !== null && (
              <DropdownMenuItem
                onSelect={onLogin}
                data-testid={`${testId}-menu-relogin`}
              >
                {RELOGIN_LABEL}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              tone={row.profile === null ? undefined : "danger"}
              onSelect={() => onDestructive(moreRef.current)}
              data-testid={`${testId}-menu-destructive`}
            >
              {destructiveActionLabel(row)}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
}
