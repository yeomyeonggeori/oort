import { useId, type MouseEvent } from "react";
import { ArrowRight, Lock } from "lucide-react";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useChannels } from "@/features/workspace/useWorkspace";
import { useOpenExternalAgentDoor } from "@/features/hostedAgents/ExternalAgentDoor";
import { useExternalAgentEntry } from "@/features/hostedAgents/personalRegistration";
import type { ExternalConnectSlotProps } from "@/features/timeline/commandSuggestSlot";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { COMMAND_SUGGEST_SETTINGS_OPEN_KEY } from "@momo/core/features/timeline/commandSuggest";
import { memberFor } from "@momo/core/features/workspace/directory";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { uuidEq } from "@momo/core/lib/api";

// =============================================================================
// 코메토 카드 「바깥 에이전트 연결」 (입구 덧장 E-4a · E-4a2 · E-4a3 · E-4b · E-4d · E-7a5, ADR-0162 증보 14 EN4).
//
// 꼴은 「설정 열기」 카드(`SettingsOpenCard`) 그대로다: 머리 「{에이전트}가 제안했어요」, 이름 · 설명 한 줄, 「열기」.
// 카드는 서버를 바꾸지 않는다. 「열기」는 걸음 창을 지금 대화 위에 여는 것이 전부다(문 `ExternalAgentDoor`).
// 문장은 메시지의 글이 아니라 사전 키로 다시 만든다(피싱 문구 차단, 「설정 열기」 카드와 같은 규칙).
//
// - 부탁한 사람(`for_member_id`)만 「열기」를 본다(E-4a). 그 밖의 사람 · 읽기 전용 표면은 안내 한 줄, 조작 0(E-4a2).
// - 열면 채널에서는 그 채널의 추가 요청, DM(코메토와의 1:1)에서는 1:1로 이어진다(E-4a3, 코어 `externalAgentEntry`).
// - 이 빌드 · 서버가 바깥 연결을 싣지 않으면 카드를 세우지 않는다: 코메토의 글이 갈 곳을 말한다(E-4d).
// - 입구 판정이 아직 「없음」(등록 값 읽는 중 · 게스트 · 채널 목록 읽는 중)이면 서지 않는다(E-4b, 떴다 잠기는 카드 없음).
// - 잠긴 입구(등록 꺼짐 · 오프라인)는 「열기」 없이 흐린 이름 · 자물쇠 · 까닭 한 줄로 선다(E-6e, 까닭은 코어 판정의 키).
// - 좁은 자리(스레드 판 폭 300): 글 칸의 바닥이 `pane-sm`(192)이라 「열기」가 설명 아래로 내려간다(E-7a5).
// =============================================================================

export function ExternalConnectSuggestion(props: ExternalConnectSlotProps) {
  if (!isSurfaceProvided("hostedAgentPairing")) return null;
  const { viewerMemberId, suggestion } = props;
  const target = viewerMemberId !== undefined && uuidEq(viewerMemberId, suggestion.forMemberId);
  return target ? <TargetCard {...props} /> : <OtherLine {...props} />;
}

function OtherLine({ suggestion }: ExternalConnectSlotProps) {
  const formatMessage = useFormatMessage();
  const { name, handle } = suggestion.forMemberName;
  return (
    <div className="ai-card mt-2 flex min-w-0 flex-col" data-testid="external-connect-suggest" data-viewer="other">
      <p
        className="min-w-0 break-keep rounded-lg bg-sheet px-3 py-2 text-meta text-ink-muted"
        data-testid="external-connect-suggest-line"
      >
        {formatMessage("hostedAgents.entry.otherSuggestion", { member: handle ? `${name}(${handle})` : name })}
      </p>
    </div>
  );
}

function TargetCard({ directory, channelId, authorMemberId }: ExternalConnectSlotProps) {
  const formatMessage = useFormatMessage();
  const headingId = useId();
  const titleId = useId();
  const { workspaceId } = useSession();
  const { groups } = useChannels(workspaceId);
  const openDoor = useOpenExternalAgentDoor();
  const isDm = groups.dms.some((channel) => uuidEq(channel.id, channelId));
  const known = isDm || groups.channels.some((channel) => uuidEq(channel.id, channelId));
  // DM(코메토와의 1:1)은 채널 자리에 null을 넘긴다: 「연결됨」 뒤가 1:1로 이어진다(코어 EN1).
  const entry = useExternalAgentEntry({ source: "card", channelId: isDm ? null : channelId });
  if (!known || entry.kind === "hidden") return null;
  let open: ((event: MouseEvent<HTMLButtonElement>) => void) | null = null;
  if (entry.kind === "open") {
    if (openDoor === null) return null;
    open = (event) => openDoor({ entry, opener: event.currentTarget });
  }
  const locked = entry.kind === "locked";

  const author = memberFor(directory, authorMemberId);
  const agentName = author === null ? "" : author.displayName.trim() === "" ? `@${author.handle}` : author.displayName;
  const initial = [...agentName.replace(/^@/, "")][0]?.toUpperCase() ?? "";
  return (
    <section
      aria-labelledby={headingId}
      className="ai-card mt-2 min-w-0 overflow-hidden rounded-2xl border border-line bg-surface shadow-sm"
      data-testid="external-connect-suggest"
      data-viewer="target"
      data-locked={locked || undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2">
        <span
          aria-hidden="true"
          className="grid size-6 shrink-0 place-items-center rounded-sm bg-agent-soft text-timestamp font-bold text-agent"
        >
          {initial}
        </span>
        <h3 id={headingId} className="min-w-0 break-keep text-meta font-semibold text-agent">
          {formatMessage("timeline.commandSuggest.head", {
            name: agentName,
            josa: takesFinalForm(agentName) ? "final" : "other",
          })}
        </h3>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-3 px-3 py-3" data-testid="external-connect-suggest-row">
        <span className="flex min-w-0 flex-1 basis-pane-sm flex-col gap-1" data-testid="external-connect-suggest-text">
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span id={titleId} className={`break-keep text-body font-semibold ${locked ? "text-ink-muted" : "text-ink"}`}>
              {formatMessage("hostedAgents.entry.channelTitle")}
            </span>
            {locked && <Lock aria-hidden="true" className="size-3 shrink-0 text-ink-muted" />}
          </span>
          <span className="break-keep text-meta text-ink-muted">{formatMessage("hostedAgents.entry.cardDetail")}</span>
          {entry.kind === "locked" && (
            <span className="break-keep text-meta text-ink" data-testid="external-connect-suggest-reason">
              {formatMessage(entry.reasonKey)}
            </span>
          )}
        </span>
        {open !== null && (
          <Button
            type="button"
            size="sm"
            // 눌리는 면은 좁은 폭에서 44(`tap-target`), 보이는 모양은 「설정 열기」 카드와 같다.
            className="tap-target"
            aria-describedby={titleId}
            onClick={open}
            data-testid="external-connect-suggest-open"
          >
            <ArrowRight aria-hidden="true" />
            {formatMessage(COMMAND_SUGGEST_SETTINGS_OPEN_KEY)}
          </Button>
        )}
      </div>
    </section>
  );
}
