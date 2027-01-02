import { useEffect } from "react";
import { Lock } from "lucide-react";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { StatusChip } from "@/design/ui/status-chip";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  AI_DEFAULT_ROWS,
  AI_DEFAULT_UNSET_LABEL,
  aiDefaultRow,
  credentialKey,
  credentialName,
  credentialSource,
  modelLine,
  optionsFor,
  resolveRow,
  withChoice,
  type AiDefaultOption,
  type AiDefaultRow,
  type AiDefaultsInput,
  type AiDefaultsPrefs,
  type AiDefaultsTeamKey,
  type PersonalRowId,
} from "@momo/core/features/settings/aiDefaults";
import {
  linkUnresolvedSentence,
  TEAM_DEFAULTS_CHECK_FIRST,
  TEAM_DEFAULTS_APPLIED,
  teamChoiceText,
  teamModelNote,
  teamOptionKey,
  teamOptions,
  type ProviderDefaultAi,
  type TeamDefaultAiInput,
  type TeamDefaultRowId,
  type TeamLinkModels,
} from "@momo/core/features/settings/defaultAi";
import {
  AI_HUB_DEFAULT_ROWS,
  AI_TEAM_KEYS_KEYS,
  aiDefaultFeatureRow,
  defaultAiUnsetSentence,
} from "@momo/core/features/ai/aiHubModel";
import { cn } from "@/design/lib/cn";
import { HarnessLoginDialog } from "@/features/welcome/harnessLogin/HarnessLoginDialog";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { AiFoot } from "./aiAccountsParts";
import { readAiDefaults as readAiDefaultsNow, useAiDefaults, useMyAccounts, writeAiDefaults } from "./aiDefaultsStore";
import {
  chooseRemoteWorkAccount,
  remoteLoginClosed,
  remoteLoginConnected,
  syncRemoteWorkAccount,
  useRemoteWork,
  type RemoteWorkView,
} from "./remoteWorkStore";
import { readDesignParam } from "./aiMyAccountsModel";
import { REMOTE_WORK_APPLYING } from "@momo/core/features/settings/remoteWorkProfile";
import { useBlockedReason } from "@/features/common/BlockedReason";

// Reading this as: settings (AI 연결 · 기본 AI) for internal team users on web+Tauri,
// density 6/10, motion 1/10 (none added).

// =============================================================================
// AI › 기본 AI (#2881 AA-8, 시안 §5 왼쪽 판, brief §4).
//
// 여섯 줄: 개인 셋(앱 명령·로컬 터미널·원격 작업)은 이 기기에 저장되는 선택 칸이고,
// 팀 셋(팀 에이전트·요약·가드레일)은 운영자 서버 설정이다. 선택지·폴백·저장은 코어
// `aiDefaults.ts`(개인)·`defaultAi.ts`(팀)가 판정한다. 이 파일은 그리기만 한다.
//
// 팀 에이전트·요약 줄은 운영자에게 선택 칸이다(#3042, `PUT /v1/provider/default-ai`).
// 고를 수 있는지는 서버 답이다: default-ai GET 이 200 이면 칸을 열고, 403 이면 점선
// 칸으로 읽기만 한다. 모델 선택지는 연결 확인의 `modelIds`뿐이다. 가드레일은 서버가
// `off`만 받아 읽기 전용이다.
// =============================================================================

/** 허브 표의 묶음 차례(시안 10 H4): 「팀 모두」 → 「나만」. 줄의 묶음은 코어 `AI_HUB_DEFAULT_ROWS`의 `serves`가 정한다. */
const HUB_GROUPS = ["team", "me"] as const;

/**
 * 팀 줄의 서버 값(#3042). `ready` = default-ai GET 200(운영자), `hidden` = 403,
 * `error` = 그 밖(옛 서버 404 포함), `loading` = 아직 모름.
 */
export interface TeamDefaultsState {
  readonly status: "loading" | "ready" | "hidden" | "error";
  readonly value: ProviderDefaultAi | null;
  /** 방금 한 연결 확인이 알려 준 연결과 모델. 확인 전이면 빈 목록. */
  readonly links: readonly TeamLinkModels[];
  /** 저장이 날고 있는 줄과 그 값. */
  readonly pending: { rowId: TeamDefaultRowId; input: TeamDefaultAiInput | null } | null;
  readonly saveError: { rowId: TeamDefaultRowId; message: string } | null;
  /** 실시간 연결이 끊겼다: 팀 AI 키 절의 다른 쓰기처럼 칸을 잠그고 이유를 적는다. */
  readonly offline: boolean;
  readonly onChoose: (rowId: TeamDefaultRowId, input: TeamDefaultAiInput | null) => void;
}

export function AiDefaultsTable({
  teamKey,
  operator,
  browserTab,
  team,
  variant = "settings",
  summaryResting = false,
  mineOnly = false,
}: {
  teamKey: AiDefaultsTeamKey;
  /** 서버가 운영자라고 답했나(200)·아니라고 답했나(403). 모르면 null. */
  operator: boolean | null;
  browserTab: boolean;
  /** 팀 줄의 서버 값. 없으면 팀 줄은 읽기 전용이다. */
  team?: TeamDefaultsState;
  /**
   * `hub` = AI 허브 「팀 AI 키」 구획(AIH-6): 기능 이름을 평문으로 바꾸고, 줄마다 누구를 위한
   * 것인지와 「고르지 않으면」 문장을 붙인다. 선택 칸·저장·폴백 판정은 그대로다.
   */
  variant?: "settings" | "hub";
  /**
   * 허브(「모델과 키」, 시안 10 H4 · #6741): 팀 기억은 켜져 있는데 요약 AI가 비어 새 요약을 만들지 않는 상태
   * (`judgeAiMemoryStatus(...).summaryPaused`, 기억 탭 · 탭의 점과 같은 판정). 참이면 「첫 인사 · 채널 요약」 줄에
   * 경고 칩 하나와 까닭 띠 한 줄이 선다. 설정 판은 이 값을 읽지 않는다.
   */
  summaryResting?: boolean;
  /** 허브에서 「나만」 줄만. 팀 줄은 「모델」 카드(#8099)가 말한다. */
  mineOnly?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const prefs = useAiDefaults();
  const accounts = useMyAccounts();
  const input: AiDefaultsInput = { accounts: accounts ?? [], teamKey, browserTab };
  const remote = useRemoteWork();
  // 허브는 기능 이름 순서(팀 줄 먼저)를 모델이 정한다. 설정의 옛 표는 코어의 행 순서 그대로.
  const tableRows: readonly AiDefaultRow[] =
    variant === "hub" ? AI_HUB_DEFAULT_ROWS.map((hubRow) => aiDefaultRow(hubRow.rowId)) : AI_DEFAULT_ROWS;
  // 저장된 원격 작업 계정이 이 맥에 있는지 맞춘다(#3157). 브라우저 탭에는 이 맥이 없다.
  const savedRemote = prefs.remoteWork;
  const savedRemoteKey = savedRemote?.kind === "profile" ? `${savedRemote.harness}/${savedRemote.label ?? ""}` : "";
  useEffect(() => {
    if (browserTab) return;
    void syncRemoteWorkAccount(readAiDefaultsNow());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserTab, savedRemoteKey]);
  return (
    <>
      {remote.login && (
        <HarnessLoginDialog
          harness={remote.login.harness}
          profile={remote.login.label}
          remote
          // design 캡처: PTY 없이 「기다리는 중」 상태로 세운다.
          fixture={readDesignParam("aiRemote") === "login" ? { status: { phase: "waiting" } } : null}
          onClose={remoteLoginClosed}
          onConnected={remoteLoginConnected}
          // 원격 작업 폴더의 로그인은 명령 복사로 대신하지 않는다(다른 폴더에 로그인된다).
          onFallbackStarted={remoteLoginClosed}
        />
      )}
      {variant === "hub" ? (
        // 허브: 한 표를 묶음 둘로 가른다(「팀 모두」 → 「나만」). 줄은 그대로이고 묶음은 코어의 `serves`가 정한다.
        <div className="flex min-w-0 flex-col gap-4" data-testid="ai-defaults-table">
          {HUB_GROUPS.filter((serves) => !mineOnly || serves === "me").map((serves) => {
            const groupRows = tableRows.filter((row) => aiDefaultFeatureRow(row.id).serves === serves);
            const headId = `ai-defaults-group-${serves}-title`;
            return (
              <section
                key={serves}
                aria-labelledby={headId}
                className="flex min-w-0 flex-col gap-1"
                data-testid={`ai-defaults-group-${serves}`}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" data-defaults-group-head="">
                  <h3 id={headId} className="text-body font-bold text-ink">
                    {formatMessage(aiDefaultFeatureRow(groupRows[0]!.id).servesTextKey)}
                  </h3>
                  {serves === "team" ? (
                    <PermissionIndicator scope="operator" canChange={operator} testId="ai-defaults-group-team-permission" />
                  ) : (
                    <span className="text-meta text-ink-muted" data-testid="ai-defaults-group-me-note">
                      {formatMessage("aiHub.modelsKeys.groupMineNote")}
                    </span>
                  )}
                </div>
                <ul className="@container flex min-w-0 flex-col" aria-labelledby={headId}>
                  {groupRows.map((row) => (
                    <DefaultRow
                      key={row.id}
                      row={row}
                      hub
                      operator={operator}
                      last
                      prefs={prefs}
                      input={input}
                      accountsKnown={accounts !== null}
                      team={team}
                      remote={remote}
                      summaryResting={row.id === "summary" && summaryResting}
                    />
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      ) : (
        <ul
          className="flex min-w-0 flex-col"
          aria-label={formatMessage("settings.aiDefaults.tableLabel")}
          data-testid="ai-defaults-table"
        >
          {tableRows.map((row, index) => (
            <DefaultRow
              key={row.id}
              row={row}
              hub={false}
              operator={operator}
              last={index === tableRows.length - 1}
              prefs={prefs}
              input={input}
              accountsKnown={accounts !== null}
              team={team}
              remote={remote}
              summaryResting={false}
            />
          ))}
        </ul>
      )}
      {/* 허브에서는 줄마다 「고르지 않으면」이 내 구독을 쓰는지 말하므로 되풀이하지 않는다(#8108). */}
      {variant !== "hub" && <AiFoot>{formatMessage("settings.aiDefaults.personalFoot")}</AiFoot>}
      {operator !== null && !mineOnly && (
        <AiFoot>
          <span data-testid="ai-defaults-team-foot" data-operator={operator ? "yes" : "no"}>
            {!operator
              ? variant === "hub"
                ? formatMessage("aiHub.modelsKeys.readOnlyFoot")
                : formatMessage("settings.aiDefaults.teamFootMember")
              : team?.status === "ready"
                ? variant === "hub"
                  ? formatMessage(AI_TEAM_KEYS_KEYS.defaultsFootTeam)
                  : TEAM_DEFAULTS_APPLIED
                : team?.status === "error"
                  ? formatMessage("settings.aiDefaults.teamFootOperator")
                  : formatMessage("settings.aiDefaults.teamFootOperatorLoading")}
          </span>
        </AiFoot>
      )}
    </>
  );
}

function DefaultRow({
  row,
  hub,
  operator,
  last,
  prefs,
  input,
  accountsKnown,
  team,
  remote,
  summaryResting,
}: {
  row: AiDefaultRow;
  hub: boolean;
  /** 허브의 요약 줄: 팀 기억이 켜져 있는데 요약 AI가 비어 있다(경고 칩 + 까닭 띠). */
  summaryResting: boolean;
  operator: boolean | null;
  last: boolean;
  prefs: AiDefaultsPrefs;
  input: AiDefaultsInput;
  accountsKnown: boolean;
  team: TeamDefaultsState | undefined;
  remote: RemoteWorkView;
}) {
  const titleId = `ai-default-${row.id}-title`;
  // 잠겼을 때의 줄: 막은 원인(기기 오프라인 · 서버에 닿지 못함)을 말한다(#5260). 코어 상수는 폰의 몫이다.
  const offlineNote = useBlockedReason("changeIt");
  const resolved = resolveRow(row.id, prefs, input);
  const personal = row.audience === "me";
  const lines: { key: string; text: string; tone: "muted" | "warn" }[] = [];
  // 칸 밑 줄(모델·안내·폴백)은 선택 칸의 설명이다: 낭독기가 칸에서 경고를 듣는다.
  const lineId = (key: string) => `ai-default-${row.id}-${key}`;
  const describedBy = ["model", "note", "fallback", "saved", "error"].map(lineId).join(" ");

  let choice;
  // 허브 「바꾸는 사람」 칸의 잠긴 개인 줄 문장. 바꿀 수 있으면 null(표시하지 않는다).
  let personalWho: string | null = null;
  // 운영자에게 열린 팀 줄: 「운영자」 표지에 자물쇠를 달지 않는다(잠김이 아니다).
  let teamEditable = false;
  const formatMessage = useFormatMessage();
  if (personal) {
    const id = row.id as PersonalRowId;
    const saved = prefs[id] ?? null;
    if (id !== "appCommand" && input.browserTab) {
      choice = (
        <ReadOnlyBox hub={hub} locked lockTestId={`ai-default-${row.id}-locked`}>
          {formatMessage("settings.aiDefaults.pickInDesktop")}
        </ReadOnlyBox>
      );
      personalWho = formatMessage("settings.aiDefaults.changeInDesktop");
    } else if (id !== "appCommand" && !accountsKnown) {
      choice = <ReadOnlyBox hub={hub}>{formatMessage("settings.aiDefaults.checkingMacAccounts")}</ReadOnlyBox>;
    } else if (id === "appCommand" && input.teamKey.status !== "present") {
      // 팀 키가 있다고 읽은 때만 고르는 칸이다. 그 밖에는 이유를 적은 읽기 전용 칸.
      choice = (
        <ReadOnlyBox hub={hub} locked lockTestId={`ai-default-${row.id}-locked`}>
          {resolved.state === "blocked" ? formatMessage("settings.aiDefaults.noUsableCredential") : resolved.using}
        </ReadOnlyBox>
      );
      personalWho = formatMessage("settings.aiDefaults.teamKeyOnlyNow");
    } else {
      const options = optionsFor(id, input);
      // 저장한 계정이 목록에서 사라졌으면 그 값을 선택지로 남겨 둔다: 칸이 다른 값을
      // 가리키는 척하지 않게(폴백 문장이 바로 밑에서 이유를 말한다).
      const orphan =
        saved && !options.some((option) => option.key === credentialKey(saved))
          ? {
              key: credentialKey(saved),
              name: credentialName(saved, input.teamKey),
              source: credentialSource(saved),
              unavailable: formatMessage("settings.aiDefaults.notInList"),
            }
          : null;
      const value = saved ? credentialKey(saved) : id === "appCommand" ? "teamKey" : "";
      // WebKit(Tauri)은 네이티브 선택 칸에 말줄임을 그리지 않는다: 잘린 값도 끝까지
      // 읽히게 고른 글자 전체를 title로 둔다(#3010 design-review M2).
      const current = [...options, ...(orphan ? [orphan] : [])].find((option) => option.key === value);
      const fullText = current ? optionText(current) : id === "appCommand" ? undefined : AI_DEFAULT_UNSET_LABEL[id];
      choice = (
        <ListboxSelect
          aria-labelledby={titleId}
          aria-describedby={describedBy}
          value={value}
          title={fullText}
          placeholder={
            id === "appCommand" ? formatMessage("settings.aiDefaults.selectPlaceholder") : AI_DEFAULT_UNSET_LABEL[id]
          }
          options={[
            ...(id !== "appCommand" ? [{ value: "", label: AI_DEFAULT_UNSET_LABEL[id] }] : []),
            ...options.map((option) => ({ value: option.key, label: optionText(option) })),
            ...(orphan ? [{ value: orphan.key, label: optionText(orphan) }] : []),
            ...(id === "appCommand"
              ? [
                  {
                    value: "profile-pending",
                    label: formatMessage("settings.aiDefaults.mySubscriptionPending"),
                    disabled: true,
                  },
                ]
              : []),
          ]}
          className={cn(hub ? "h-field" : "h-control", "rounded-md text-meta")}
          // 이 맥에 넘기는 동안(로그인 창 포함)은 두 번째 고름이 끼지 않게 잠근다.
          disabled={id === "remoteWork" && remote.applying}
          onValueChange={(next) => {
            const picked = options.find((option) => option.key === next)?.ref ?? null;
            if (id === "remoteWork") {
              // 이 맥의 workd가 받은 뒤에만 저장한다(거부되면 칸은 이전 값 그대로).
              void chooseRemoteWorkAccount(picked);
              return;
            }
            // 앱 명령의 기본값은 팀 키다: 같은 값을 따로 적어 두지 않는다.
            const store = id === "appCommand" && picked?.kind === "teamKey" ? null : picked;
            writeAiDefaults(withChoice(prefs, id, store));
          }}
          data-testid={`ai-default-${row.id}-select`}
        />
      );
      if (id !== "appCommand" && saved && resolved.state === "ok") {
        lines.push({ key: "model", text: modelLine(saved, input.teamKey), tone: "muted" });
      }
      if (id === "appCommand" && resolved.state === "ok") {
        lines.push({ key: "model", text: modelLine({ kind: "teamKey" }, input.teamKey), tone: "muted" });
      }
      if (id === "remoteWork") {
        if (remote.applying) lines.push({ key: "saved", text: REMOTE_WORK_APPLYING, tone: "muted" });
        else if (remote.note) {
          lines.push({ key: remote.note.tone === "warn" ? "error" : "saved", text: remote.note.text, tone: remote.note.tone });
        }
      }
    }
  } else if (
    (row.id === "teamAgent" || row.id === "summary") &&
    team?.status === "ready" &&
    team.value !== null &&
    input.teamKey.status === "present"
  ) {
    // 운영자(서버 200)에게 팀 줄은 서버에 저장되는 선택 칸이다(#3042).
    const id = row.id;
    const saved = team.value[id];
    const pending = team.pending?.rowId === id ? team.pending.input : undefined;
    const selected: TeamDefaultAiInput | null =
      pending !== undefined ? pending : saved ? { linkPosition: saved.linkPosition, modelId: saved.modelId } : null;
    const canPick = team.links.length > 0;
    if (!canPick) {
      // 확인 전에는 고를 모델을 모른다. 지어낸 목록 대신 저장된 값과 할 일을 말한다.
      // 저장된 연결이 바뀌었으면 그 문장(밑)이 할 일까지 순서대로 말한다.
      choice = (
        <ReadOnlyBox hub={hub} labelledBy={titleId} describedBy={describedBy}>
          {teamChoiceText(id, saved)}
        </ReadOnlyBox>
      );
      if (team.offline) {
        // 확인 버튼도 잠긴 동안에는 「연결 확인을 하면」을 말하지 않는다.
        lines.push({ key: "note", text: offlineNote, tone: "muted" });
      } else if (!saved || saved.linkResolved) {
        lines.push({ key: "model", text: TEAM_DEFAULTS_CHECK_FIRST, tone: "muted" });
      }
    } else {
      teamEditable = true;
      const busy = pending !== undefined;
      const options = teamOptions(id, saved, team.links);
      const value = teamOptionKey(selected);
      const current = options.find((option) => option.key === value);
      choice = (
        <ListboxSelect
          aria-labelledby={titleId}
          aria-describedby={describedBy}
          value={value}
          title={current?.text}
          placeholder={formatMessage("settings.aiDefaults.selectPlaceholder")}
          options={options.map((option) => ({ value: option.key, label: option.text }))}
          className={cn(
            hub ? "h-field" : "h-control",
            "rounded-md text-meta aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          )}
          // 오프라인이면 잠근다(팀 AI 키 절의 확인·끊기와 같다). 저장이 날고 있는 동안은
          // 초점을 뺏지 않게 aria-disabled 로만 막는다: 두 번째 고름이 첫 저장과 경합하지 않게.
          disabled={team.offline}
          aria-disabled={busy || undefined}
          onValueChange={(next) => {
            if (busy) return;
            const picked = options.find((option) => option.key === next);
            if (picked) team.onChoose(id, picked.input);
          }}
          data-testid={`ai-default-${row.id}-select`}
        />
      );
      const note = teamModelNote(selected, team.links);
      if (note) lines.push({ key: "model", text: note, tone: "muted" });
    }
    if (pending !== undefined) {
      lines.push({ key: "saved", text: formatMessage("settings.aiDefaults.saving"), tone: "muted" });
    }
    if (saved && !saved.linkResolved && pending === undefined) {
      lines.push({ key: "saved", text: linkUnresolvedSentence(saved, canPick), tone: "warn" });
    }
    if (canPick && team.offline) {
      lines.push({ key: "note", text: offlineNote, tone: "muted" });
    }
    if (team.saveError?.rowId === id) {
      lines.push({ key: "error", text: team.saveError.message, tone: "warn" });
    }
  } else {
    // 이 사람에게 영구히 막힌 팀 줄(운영자가 아님 · 서버가 `off`만 받는 가드레일)에만 자물쇠를 단다.
    choice = (
      <ReadOnlyBox
        hub={hub}
        labelledBy={titleId}
        describedBy={describedBy}
        locked={operator === false || row.id === "guardrail"}
        lockTestId={`ai-default-${row.id}-locked`}
      >
        {resolved.using}
      </ReadOnlyBox>
    );
    if (row.id === "summary" && input.teamKey.status === "present" && resolved.state === "ok") {
      lines.push({ key: "model", text: modelLine({ kind: "teamKey" }, input.teamKey), tone: "muted" });
    }
  }
  // 원격 작업 행이 거부를 말하는 동안에는 「이 계정으로 떠요」 안내를 함께 세우지 않는다.
  if (resolved.state === "ok" && resolved.note && !(row.id === "remoteWork" && remote.note?.tone === "warn")) {
    lines.push({ key: "note", text: resolved.note, tone: "muted" });
  }
  // 허브의 팀 줄은 아래 「고르지 않으면」 문장이 같은 사실을 말한다: 한 칸에 같은 말을 두 번 하지 않는다.
  if (resolved.state !== "ok" && !(hub && !personal)) {
    lines.push({ key: "fallback", text: resolved.sentence, tone: "warn" });
  }

  const hubRow = hub ? aiDefaultFeatureRow(row.id) : null;
  if (hubRow) {
    // 허브(「모델과 키」, 시안 10 H4 · #6741): 이름 / 고르개 두 칸(좁으면 두 층). 「고르지 않으면」 도움말은 고르개 바로 아래,
    // 누구 몫인지는 묶음 머리(「팀 모두」 · 「나만」)가 말한다.
    return (
      <li
        className="ai-default-row-hub py-2"
        data-testid={`ai-default-${row.id}`}
        data-audience={row.audience}
        data-state={resolved.state}
      >
        <div data-slot="feature" className="flex min-w-0 flex-col gap-px">
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span id={titleId} className="break-keep text-body font-medium text-ink">
              {formatMessage(hubRow.featureKey)}
            </span>
            {summaryResting ? (
              <StatusChip tone="warn" testId={`ai-default-${row.id}-resting-chip`}>
                {formatMessage("aiHub.memory.chipSummaryPaused")}
              </StatusChip>
            ) : null}
          </span>
          <span className="break-keep text-meta text-ink-muted">{formatMessage(hubRow.hintKey)}</span>
        </div>
        <div data-slot="choice" className="flex min-w-0 flex-col gap-1">
          {choice}
          <span className="break-keep text-timestamp text-ink-muted" data-testid={`ai-default-${row.id}-unset`}>
            <b className="font-semibold text-ink">{formatMessage(AI_TEAM_KEYS_KEYS.defaultsColumns.unset)} </b>
            {formatMessage(defaultAiUnsetSentence(row.id, input.teamKey.status))}
          </span>
          {lines.map((line) => (
            <span
              key={line.key}
              id={lineId(line.key)}
              className={cn("break-keep text-timestamp", line.tone === "warn" ? "text-warn" : "text-ink-muted")}
              data-testid={`ai-default-${row.id}-${line.key}`}
              role={line.key === "error" ? "alert" : undefined}
            >
              {line.text}
            </span>
          ))}
          {/* 잠긴 내 줄의 까닭(앱 명령은 팀 키만). 브라우저 탭 줄은 값 자체가 「데스크탑 앱에서 고를 수 있어요」라 되풀이하지 않는다. */}
          {personal && personalWho !== null && !(row.id !== "appCommand" && input.browserTab) ? (
            <span className="break-keep text-timestamp text-ink-muted" data-testid={`ai-default-${row.id}-who`}>
              {personalWho}
            </span>
          ) : null}
        </div>
        {summaryResting ? (
          <div data-slot="band" className="min-w-0">
            <InlineBanner
              variant="band"
              tone="warn"
              message={formatMessage("aiHub.modelsKeys.summaryRestingReason")}
              testId={`ai-default-${row.id}-resting-band`}
            />
          </div>
        ) : null}
      </li>
    );
  }
  return (
    <li
      className={cn("ai-default-row px-2 py-2", !last && "border-b border-line")}
      data-testid={`ai-default-${row.id}`}
      data-audience={row.audience}
      data-state={resolved.state}
    >
      <div data-slot="feature" className="flex min-w-0 flex-col">
        <span id={titleId} className="break-keep text-body font-semibold text-ink">
          {row.title}
        </span>
        <span className="break-keep text-meta text-ink-muted">{row.hint}</span>
      </div>
      <div data-slot="choice" className="flex min-w-0 flex-col gap-1">
        {choice}
        {lines.map((line) => (
          <span
            key={line.key}
            id={lineId(line.key)}
            className={cn(
              "break-keep text-timestamp",
              line.tone === "warn" ? "text-warn" : "text-ink-muted"
            )}
            data-testid={`ai-default-${row.id}-${line.key}`}
            role={line.key === "error" ? "alert" : undefined}
          >
            {line.text}
          </span>
        ))}
      </div>
      <span data-slot="who" className="flex h-control items-center text-meta">
        {personal ? (
          <span className="text-agent">{formatMessage("settings.aiDefaults.whoMyAccount")}</span>
        ) : teamEditable ? (
          <span className="text-ink-muted">{formatMessage("settings.aiDefaults.whoOperator")}</span>
        ) : (
          <span className="inline-flex items-center gap-1 text-ink-muted">
            <Lock className="size-3 shrink-0" aria-hidden="true" />
            {formatMessage("settings.aiDefaults.whoOperator")}
          </span>
        )}
      </span>
    </li>
  );
}
function optionText(option: Pick<AiDefaultOption, "name" | "source" | "unavailable">): string {
  const base = option.source ? `${option.name} · ${option.source}` : option.name;
  return option.unavailable ? `${base} (${option.unavailable})` : base;
}

/**
 * 고를 수 없는 칸은 공용 고르개의 읽기 전용 상태(테두리 0 · 화살표 0, 시안 10 H3 · #6590)로 값만 보인다.
 *
 * 허브(시안 10 H4 · #6741)에서는 그 값을 높이 36 · 면 `--surface-muted` · 테두리 없는 자리에 놓고, 이 사람에게 영구히 막힌
 * 줄에만 자물쇠(12)를 단다. 고르개 부품 자체의 규격은 건드리지 않는다(면은 이 자리의 그릇이다).
 */
function ReadOnlyBox({
  children,
  hub = false,
  labelledBy,
  describedBy,
  locked = false,
  lockTestId,
}: {
  children: string;
  hub?: boolean;
  labelledBy?: string;
  describedBy?: string;
  locked?: boolean;
  lockTestId?: string;
}) {
  // 잘린 값도 끝까지 읽을 수 있게 공용 고르개의 읽기 전용 공용 Tooltip이 전체 글자를 보여 준다(서버 주소는 길다).
  const value = (
    <ListboxSelect
      readOnly
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      value=""
      options={[]}
      placeholder={children}
      onValueChange={() => undefined}
      className={hub ? "h-auto min-w-0 text-meta text-ink" : "h-control text-meta"}
    />
  );
  if (!hub) return value;
  return (
    <div
      className="flex h-field min-w-0 items-center gap-2 rounded-md bg-surface-muted px-3"
      data-readonly-value=""
      data-locked={locked ? "true" : undefined}
    >
      {locked ? (
        <Lock className="size-3 shrink-0 text-ink-muted" aria-hidden="true" data-testid={lockTestId} />
      ) : null}
      <div className="flex min-w-0 flex-1">{value}</div>
    </div>
  );
}
