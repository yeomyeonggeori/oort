import { useMemo, useRef, type ReactNode } from "react";
import { CircleAlert, Hash } from "lucide-react";
import type { ServerWorkArrival } from "@momo/core/features/inbox/serverInbox";
import type { AppearanceSuggestionEnvelope } from "@momo/core/features/timeline/commandSuggest";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import type { RosterMember } from "@momo/core/lib/api";
import { cn } from "@/design/lib/cn";
import { AppearanceSuggestCard } from "@/features/chat/AppearanceSuggestCard";
import { COMPOSER_TEXTAREA_CLASS, ComposerCard, ComposerSend, ComposerTools } from "@/features/chat/ComposerCard";
import { InlineBanner } from "@/features/common/States";
import type { WorkMoves } from "@/features/projects/useWorkSteps";
import { ToolReport } from "@/features/workItems/ToolReport";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { MailboxList, type ArrivalRow } from "../MailboxList";
import type { ArrivalOnScreen } from "../useWorkArrivals";
import { WorkArrivalRow } from "../WorkArrivalRow";

// v0.1.52에 들어온 부품의 견본 (#8126, 규격: docs/design-system/components.md 「v0.1.52」). `#/design`의 한 구획이고 제품에는 실리지 않는다.
// 모두 화면이 쓰는 그 부품이고, 사람 · 프로젝트 이름은 지어낸 것이다. 제안 카드의 단추는 실제로 이 기기의 모양을 바꾸고 「되돌리기」로 돌아온다.

const uuid = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const member = (n: number, displayName: string, handle: string, kind: RosterMember["kind"] = "human"): RosterMember => ({
  id: uuid(n), workspaceId: uuid(0), kind, status: "active", displayName, handle, channelCount: 1, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
});
const JIHU = member(0xe01, "한지후", "jihu");
const JIAN = member(0xe02, "백지안", "jian");
const DODAM = member(0xe03, "도담", "dodam", "agent");
const PEOPLE = [JIHU, JIAN, DODAM];

const nothing = () => undefined;
/** 누르기 전의 줄. 견본의 「받기」는 아무 데도 보내지 않는다. */
const MOVES = { offline: false, busy: () => null, failure: () => null, settled: () => null } as unknown as WorkMoves;
const from = { projectId: uuid(0xf01), projectName: "겨울 꾸러미", byMemberId: JIAN.id };
const stand = (key: string, row: ServerWorkArrival, extra: Partial<ArrivalOnScreen> = {}): ArrivalOnScreen =>
  ({ key, row, firstText: row.kind === "joined" ? null : row.textVersion, taken: false, folding: false, ...extra });
const CAME: ArrivalOnScreen[] = [
  stand("a", { ...from, kind: "returned", number: 2, title: "안내문 쓰기", reason: "둘째 줄이 길어요. 배송 날짜를 앞으로 옮겨 주세요.", hasDescription: true, textVersion: null }),
  stand("b", { ...from, kind: "assigned", number: 3, title: "책갈피 종이 고르기", hasDescription: false, textVersion: "v1" }),
  stand("c", { ...from, kind: "assigned", number: 4, title: "봉투 색 고르기", hasDescription: false, textVersion: "v1" }, { taken: true }),
  stand("d", { ...from, kind: "joined", projectName: "새 홈페이지" }),
];
const ENVELOPE: AppearanceSuggestionEnvelope = {
  kind: "appearance_suggest", commandId: "appearance.accent", args: { accent: "seongun" },
  forMemberId: JIHU.id, forMemberName: { name: JIHU.displayName }, agentName: DODAM.displayName,
};

function Specimen({ name, children }: { name: string; children: ReactNode }) {
  return (
    <figure className="flex min-w-0 flex-col gap-2" data-release-specimen={name}>
      <figcaption className="text-meta text-ink-muted">{name}</figcaption>
      {children}
    </figure>
  );
}

export function TalkAndInboxGallery() {
  const t = useFormatMessage();
  const input = useRef<HTMLTextAreaElement>(null);
  const directory = useMemo(() => makeDirectory(PEOPLE), []);
  const entered: ArrivalRow = {
    kind: "arrival", key: "gallery-arrival", member: DODAM, actor: DODAM.displayName, actorIsAgent: true, sourceLine: "#배송",
    preview: t("hostedAgents.invite.enteredNotice"), atMs: 1, timeLabel: "09:12", unread: true, unreadCount: 1,
  };
  return (
    <section className="flex flex-col gap-4 border-b border-line py-6" data-testid="talk-and-inbox-gallery">
      <h2 className="text-title font-medium text-ink">대화의 유리와 인박스의 줄</h2>
      <div className="grid gap-6 md:grid-cols-2">
        <Specimen name="channel-head-main">
          <div className="canvas-gradient rounded-xl">
            <div className="channel-head flex items-center">
              <div className="channel-head-main flex items-center gap-2">
                <span aria-hidden="true" data-head-icon="" className="shrink-0 text-icon"><Hash className="size-4" /></span>
                <div className="channel-head-body flex items-center gap-2">
                  <p className="channel-head-title min-w-0 truncate text-ink">겨울-꾸러미</p>
                </div>
              </div>
            </div>
          </div>
        </Specimen>
        <Specimen name="ComposerCard">
          <div className="canvas-gradient rounded-xl p-4">
            <ComposerCard
              testIdPrefix="composer"
              inputRef={input}
              tools={<ComposerTools testIdPrefix="composer" onPickFiles={nothing} onInsertMention={nothing} onOpenEmoji={nothing} format={{ available: true, open: false, hasText: false, onPress: nothing }} />}
              send={
                <ComposerSend
                  testIdPrefix="composer" type="button" disabled label={t("chat.composer.send")} title={t("chat.composer.send")} showsSchedule={false}
                  schedule={{ gate: { entry: "hidden", block: null, lines: null, limitReached: false, secretKey: false, routingNote: false }, busy: false, presets: [], zoneLine: "", onOpen: nothing, onPickPreset: nothing, onPickCustom: nothing, onBlockedPress: nothing, returnFocus: nothing, blockedTitle: null, testIdPrefix: "composer" }}
                />
              }
            >
              {/* 글 칸은 화면(`Composer`)이 넣는다. 여기는 안내 글만 같은 옷으로 세운다. */}
              <p className={cn(COMPOSER_TEXTAREA_CLASS, "text-ink-muted")}>겨울-꾸러미에 메시지 보내기</p>
            </ComposerCard>
          </div>
        </Specimen>
        <Specimen name="AppearanceSuggestCard">
          <AppearanceSuggestCard envelope={ENVELOPE} messageId="gallery-suggest" viewerMemberId={JIHU.id} directory={directory} authorMemberId={DODAM.id} />
        </Specimen>
        <Specimen name="WorkArrivalRow">
          <div className="inbox-asks">
            <ul className="work-card work-asks">
              {CAME.map((row) => <WorkArrivalRow key={row.key} stand={row} moves={MOVES} directory={directory} onTake={nothing} />)}
            </ul>
          </div>
        </Specimen>
        <Specimen name="MailboxList">
          <MailboxList entries={[]} arrivals={[entered]} selectedKey={null} onSelect={nothing} onOpenArrival={nothing} directory={directory} testId="gallery-mailbox" />
        </Specimen>
        <Specimen name="InlineBanner">
          <InlineBanner
            tone="warn"
            icon={<CircleAlert className="size-4 text-warn" />}
            message={t("hostedAgents.invite.reusedTitle")}
            actionLabel={t("hostedAgents.invite.check")}
            onAction={nothing}
            testId="gallery-top-band"
          />
        </Specimen>
        <Specimen name="ToolReport">
          <ToolReport
            box="any"
            panel={input}
            report={{
              view: { mine: true, latest: { id: "l2", text: "두 장을 고쳤어요. 나머지 두 장을 보고 있어요.", atMs: 2 }, earlier: [{ id: "l1", text: "사진 네 장을 받아 두었어요.", atMs: 1 }] },
              failed: false, retry: nothing, remove: async () => undefined,
            }}
          />
        </Specimen>
      </div>
    </section>
  );
}
