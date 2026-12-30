import { useState, type ReactNode } from "react";
import { LOCAL_TOOL_NAME } from "@momo/core/features/hostedAgents/detect";
import type { RosterMember } from "@momo/core/lib/api";
import { WORK_PRIORITIES, WORK_PRIORITY_KEY, WORK_STATE_KEY, WORK_STATES, type WorkPriority } from "@momo/core/features/workItems/workState";
import { agentFaceTone, memberIdHash } from "@momo/core/features/workspace/agentFace";
import { Ellipsis, Plus } from "lucide-react";
import { Button } from "@/design/ui/button";
import { GroupHead, ProgressBar } from "@/design/ui/group-head";
import { IconButton } from "@/design/ui/icon-button";
import { Picker, PickerList, type PickerItem } from "@/design/ui/picker";
import { WorkStateMark } from "@/design/ui/work-state-mark";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { EmptyMemberFace, MemberFaces } from "@/features/common/MemberFaces";
import { MEMBER_AVATAR_PX } from "@/features/common/avatarFaceSize";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { PriorityMark, StageTicks } from "../WorkMarks";
import { WorkProperty, WorkPropertyTable } from "../WorkPropertyTable";
import { WorkViewBar, type WorkQuickFilter } from "../WorkViewBar";
import photo from "./specimen-photo.png";

// 업무 부품의 견본 (#8146). `#/design`의 한 구획이고 제품에는 실리지 않는다. 이름과 수는 확정된 화면 3판의 것이라 나란히 놓고 견줄 수 있다.

const uuid = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
/** 확정 화면과 같은 단이 서도록 고른 id. 단은 제품처럼 id만 보고 정해진다. */
const pickId = (fits: (id: string) => boolean) => {
  let n = 1;
  while (!fits(uuid(n))) n += 1;
  return uuid(n);
};
const agentId = (tone: number) => pickId((id) => agentFaceTone(id) === tone);
const humanId = (tone: number) => pickId((id) => memberIdHash(id) % 6 === tone);
const member = (id: string, displayName: string, extra: Partial<RosterMember> = {}): RosterMember => ({
  id, workspaceId: uuid(0), kind: "agent", status: "active", displayName, handle: displayName, channelCount: 0, channelIds: [],
  capabilities: [], createdAtMs: 0, updatedAtMs: 0, ...extra,
});
const AGENTS = ["가람", "도담", "하늘", "모아", "마루", "도윤", "글샘"].map((name, index) => member(agentId(index + 1), name));
const [GARAM, DODAM, HANEUL, MOA, MARU, DOYUN, GEULSAEM] = AGENTS as [RosterMember, RosterMember, RosterMember, RosterMember, RosterMember, RosterMember, RosterMember];
const COMETTO = member(uuid(0xa1), "코메토", { defaultIdentity: true });
const HERMES = member(uuid(0xa2), "헤르메스", { executionPlace: "same_server", authLocation: "hermes" } as Partial<RosterMember>);
const CLAUDE = member(uuid(0xa3), LOCAL_TOOL_NAME.claude, {
  personalAgent: { label: "내 맥", ownerId: "o", ownerDisplayName: "한지후", harness: "claude_code", enabled: true, mentionable: true },
} as unknown as Partial<RosterMember>);
const JIHU = member(humanId(2), "한지후", { kind: "human" });
const SEOYEON = member(humanId(0), "이서연", { kind: "human" });
const JIHUN = member(uuid(0xb1), "박지훈", { kind: "human", avatarUrl: photo });

const STAGES = [{ name: "정하기" }, { name: "만들기" }, { name: "검토" }, { name: "확인", person: true }, { name: "출시" }];
const face = (of: RosterMember, off = false) => <MemberAvatar member={of} size="sm" off={off} />;
const agent = (of: RosterMember, group: string, rest: Partial<PickerItem>): PickerItem => ({
  id: of.id, label: of.displayName, lead: face(of, rest.locked !== undefined), group, ...rest,
});
const AGENT_ITEMS: PickerItem[] = [
  agent(DOYUN, "비어 있어요", { note: "이 단계를 맡아요" }),
  agent(DODAM, "일하고 있어요", { note: "결제 실패 안내 외 2개" }),
  agent(CLAUDE, "일하고 있어요", { note: "사진 서버 옮기기 외 1개" }),
  agent(GARAM, "일하고 있어요", { note: "간편결제 약관 외 2개" }),
  agent(HANEUL, "일하고 있어요", { note: "첫 채널이 비어 있을 때" }),
  agent(MOA, "일하고 있어요", { note: "결제 승인 서버 외 3개" }),
  agent(MARU, "일하고 있어요", { note: "영수증 메일" }),
  agent(GEULSAEM, "지금은 못 맡겨요", { locked: "이 프로젝트에 없어요", unlock: "넣고 맡기기" }),
  agent(HERMES, "지금은 못 맡겨요", { locked: "맥 앱이 꺼져 있어요" }),
];
const LOCKED_ITEMS: PickerItem[] = AGENT_ITEMS.slice(-2).concat(
  agent(COMETTO, "지금은 못 맡겨요", { locked: "사람이 확인하는 단계라 에이전트에게는 맡길 수 없어요" })
);
const PEOPLE_ITEMS: PickerItem[] = [JIHU, SEOYEON, JIHUN].map((of) => ({ id: of.id, label: of.displayName, lead: face(of), note: of === JIHU ? "나" : undefined }));
const STAGE_ITEMS: PickerItem[] = [
  ...STAGES.map((stage, index): PickerItem => ({
    id: String(index), label: stage.name, lead: <StageTicks stages={STAGES} at={index} />, digit: index + 1, note: stage.person ? "사람" : undefined,
  })),
  { id: "5", label: "끝남", lead: <StageTicks stages={STAGES} at={5} />, digit: 6 },
];
const MILESTONES: PickerItem[] = [
  { id: "easy", label: "간편결제", note: "12월 26일" }, { id: "refund", label: "환불", note: "1월 9일" },
  { id: "receipt", label: "영수증과 알림", note: "1월 15일" }, { id: "sales", label: "정산 화면" },
];
const PREDECESSORS: PickerItem[] = [
  { id: "card", label: "카드 등록 화면", lead: <WorkStateMark state="needsReply" />, group: "간편결제" },
  { id: "server", label: "결제 승인 서버", lead: <WorkStateMark state="doing" />, group: "간편결제" },
  { id: "expire", label: "저장해 둔 카드가 만료되면 새 카드로 바꾸라고 먼저 알려 주기", lead: <WorkStateMark state="waiting" />, group: "간편결제" },
  { id: "photo", label: "사진 서버 옮기기", lead: <WorkStateMark state="blocked" />, group: "환불" },
  { id: "part", label: "부분 환불", lead: <WorkStateMark state="ready" />, group: "환불", locked: "이 업무 다음이에요" },
];

function Specimen({ title, name, children }: { title: string; name?: string; children: ReactNode }) {
  return (
    <figure className="flex min-w-0 flex-col gap-2" data-work-specimen={title}>
      <figcaption className="text-meta text-ink-muted">{title}</figcaption>
      <div data-gallery-export={name} className="min-w-0">{children}</div>
    </figure>
  );
}
function Part({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section data-testid={`work-part-${id}`} className="flex min-w-0 flex-col gap-4">
      <h3 className="text-heading font-semibold text-ink">{title}</h3>
      {children}
    </section>
  );
}
const Panel = ({ width = "md", children }: { width?: "sm" | "md"; children: ReactNode }) => (
  <div data-picker-width={width} className="picker-panel overflow-hidden rounded-lg border border-line bg-surface-raised shadow-lg">{children}</div>
);
const Card = ({ children }: { children: ReactNode }) => <div className="rounded-2xl bg-surface shadow-sm">{children}</div>;
const nothing = () => undefined;
const SHARES = [{ done: 0, total: 8 }, { done: 1, total: 300 }, { done: 3, total: 8 }, { done: 7, total: 8 }, { done: 8, total: 8 }];

function usePriorities(): PickerItem[] {
  const formatMessage = useFormatMessage();
  return WORK_PRIORITIES.map((priority, index) => ({
    id: priority, label: formatMessage(WORK_PRIORITY_KEY[priority]), lead: <PriorityMark priority={priority} />, digit: index + 1,
  }));
}

function LivePicker({ items, first, multiple, width, label, ...rest }: {
  items: PickerItem[]; first: string[]; label: string; multiple?: boolean; width?: "sm" | "md"; clear?: string; create?: boolean;
}) {
  const [value, setValue] = useState(first);
  const [made, setMade] = useState<PickerItem[]>([]);
  const all = [...items, ...made];
  const shown = all.filter((item) => value.includes(item.id)).map((item) => item.label).join(", ");
  return (
    <Picker
      label={label} width={width} multiple={multiple} items={all} value={value}
      onPick={(id) => setValue(multiple ? (value.includes(id) ? value.filter((other) => other !== id) : [...value, id]) : [id])}
      clear={rest.clear ? { label: rest.clear, onClear: () => setValue([]) } : undefined}
      onCreate={rest.create ? (name) => { setMade([...made, { id: name, label: name }]); setValue([name]); } : undefined}
      trigger={<Button size="sm" variant="secondary" data-testid={`work-picker-${label}`}>{label}: {shown || "-"}</Button>}
    />
  );
}

function Bar({ start = {}, zero = false }: { start?: { quick?: WorkQuickFilter; picked?: string[]; query?: string; byTime?: boolean }; zero?: boolean }) {
  const formatMessage = useFormatMessage();
  const [quick, setQuick] = useState<WorkQuickFilter | null>(start.quick ?? null);
  const [picked, setPicked] = useState(start.picked ?? []);
  const [query, setQuery] = useState(start.query ?? "");
  const [group, setGroup] = useState("milestone");
  const [byTime, setByTime] = useState(start.byTime ?? false);
  const priorities = usePriorities();
  return (
    <WorkViewBar
      counts={zero ? { needsReply: 0, blocked: 0, doing: 0 } : { needsReply: 3, blocked: 1, doing: 8 }}
      quick={quick} onQuick={setQuick} query={query} onQuery={setQuery} picked={picked} onPicked={setPicked}
      filters={[
        ...priorities.map((item) => ({ ...item, digit: undefined, group: formatMessage("workItems.property.priority"), chip: <PriorityMark priority={item.id as WorkPriority} /> })),
        ...[JIHU, SEOYEON].map((of) => ({ id: of.id, label: of.displayName, lead: face(of), group: formatMessage("workItems.field.assignee"), chip: <MemberAvatar member={of} size="2xs" /> })),
        ...AGENTS.slice(0, 4).map((of) => ({ id: of.id, label: of.displayName, lead: face(of), group: formatMessage("workItems.property.agent"), chip: <MemberAvatar member={of} size="2xs" /> })),
        ...STAGES.map((stage, index) => ({ id: `stage${index}`, label: stage.name, lead: <StageTicks stages={STAGES} at={index} />, group: formatMessage("workItems.property.stage") })),
      ]}
      onClear={() => { setQuick(null); setPicked([]); setQuery(""); }}
      groups={[
        { id: "milestone", label: formatMessage("workItems.property.milestone") }, { id: "stage", label: formatMessage("workItems.property.stage") },
        { id: "agent", label: formatMessage("workItems.property.agent") },
      ]}
      group={group} onGroup={(next) => { setGroup(next); setByTime(false); }} byTime={byTime} onByTime={setByTime} onNew={nothing}
    />
  );
}

function Properties({ mode = "filled" }: { mode?: "filled" | "empty" | "states" }) {
  const formatMessage = useFormatMessage();
  const priorities = usePriorities();
  const filled = mode !== "empty";
  const [owner, setOwner] = useState<string[]>(filled ? [JIHUN.id] : []);
  const person = [JIHU, SEOYEON, JIHUN].find((of) => of.id === owner[0]);
  const plain = (items: PickerItem[], label: string, value: string[], width?: "sm" | "md") => (trigger: React.ReactElement) =>
    <Picker label={label} items={items} value={value} onPick={nothing} width={width} trigger={trigger} />;
  const name = {
    owner: formatMessage("workItems.field.assignee"), agent: formatMessage("workItems.property.agent"), stage: formatMessage("workItems.property.stage"),
    priority: formatMessage("workItems.property.priority"), milestone: formatMessage("workItems.property.milestone"),
    date: formatMessage("workItems.property.date"), after: formatMessage("workItems.property.predecessors"),
  };
  return (
    <WorkPropertyTable failed={mode === "states" ? { name: name.owner, onRetry: nothing } : undefined}>
      <WorkProperty name={name.owner} value={person?.displayName} lead={person && <MemberAvatar member={person} size="xs" />}>
        {(trigger) => <Picker label={name.owner} width="sm" items={PEOPLE_ITEMS} value={owner} onPick={(id) => setOwner([id])} clear={{ label: "비워 두기", onClear: () => setOwner([]) }} trigger={trigger} />}
      </WorkProperty>
      <WorkProperty name={name.agent} value={filled ? "모아" : undefined} lead={<MemberAvatar member={MOA} size="xs" />} busy={mode === "states"}>
        {plain(AGENT_ITEMS, name.agent, [MOA.id])}
      </WorkProperty>
      <WorkProperty name={name.stage} value={filled ? "검토" : undefined} locked={mode === "states" ? "터미널에서 정하는 프로젝트예요" : undefined}>
        {plain(STAGE_ITEMS, name.stage, ["2"], "sm")}
      </WorkProperty>
      <WorkProperty name={name.priority} value={filled ? formatMessage("workItems.workPriority.high") : undefined} lead={<PriorityMark priority="high" />}>
        {plain(priorities, name.priority, ["high"], "sm")}
      </WorkProperty>
      <WorkProperty name={name.milestone} value={filled ? "정산 화면" : undefined}>{plain(MILESTONES, name.milestone, ["sales"], "sm")}</WorkProperty>
      <WorkProperty name={name.date}>{plain([], name.date, [], "sm")}</WorkProperty>
      <WorkProperty name={name.after} wide value={mode === "states" ? "저장해 둔 카드가 만료되면 새 카드로 바꾸라고 먼저 알려 주기, 결제 승인 서버" : undefined}>
        {plain(PREDECESSORS, name.after, [])}
      </WorkProperty>
    </WorkPropertyTable>
  );
}

function Heads() {
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState(true);
  const actions = (name: string) => (
    <>
      <IconButton label={`${name} ${formatMessage("workItems.list.new")}`} size="sm" tooltip={false} className="tap-target"><Plus aria-hidden="true" /></IconButton>
      <IconButton label={`${name} ⋯`} size="sm" tooltip={false} className="tap-target"><Ellipsis aria-hidden="true" /></IconButton>
    </>
  );
  const body = <p className="px-4 py-3 text-label text-ink-muted">카드 등록 화면</p>;
  return (
    <div className="flex flex-col gap-3">
      <Card><GroupHead name="간편결제" meta="12월 26일" open={open} onToggle={() => setOpen(!open)} progress={{ done: 1, total: 8 }} alerts={{ needsReply: 2 }} actions={actions("간편결제")} />{open ? body : null}</Card>
      <Card><GroupHead name="환불" meta="1월 9일" open={false} onToggle={nothing} progress={{ done: 1, total: 7 }} alerts={{ needsReply: 1, blocked: 1 }} actions={actions("환불")} /></Card>
      <Card><GroupHead name="영수증과 알림" open={false} onToggle={nothing} progress={{ done: 5, total: 5 }} /></Card>
      <Card><GroupHead name="정산 화면" open={false} onToggle={nothing} count={3} /></Card>
      <Card><GroupHead name="아직 아무것도 없는 묶음" open={false} onToggle={nothing} progress={{ done: 0, total: 0 }} /></Card>
    </div>
  );
}

export function WorkPartsGallery() {
  const formatMessage = useFormatMessage();
  const priorities = usePriorities();
  return (
    <section data-testid="work-parts-gallery" className="flex min-w-0 flex-col gap-8 border-b border-line py-6">
      <h2 className="text-title font-medium text-ink">업무 부품</h2>
      <Part id="faces" title="얼굴">
        <Specimen title="에이전트의 단">
          <div className="flex flex-wrap gap-4">
            {AGENTS.map((of) => <span key={of.id} className="inline-flex items-center gap-2 text-label"><MemberAvatar member={of} size="lg" />{of.displayName}</span>)}
          </div>
        </Specimen>
        <Specimen title="정해진 얼굴과 사람">
          <div className="flex flex-wrap gap-4">
            {[COMETTO, HERMES, CLAUDE, JIHU, SEOYEON, JIHUN].map((of) => <span key={of.id} className="inline-flex items-center gap-2 text-label"><MemberAvatar member={of} size="lg" />{of.displayName}</span>)}
          </div>
        </Specimen>
        <Specimen title="크기 14 · 16 · 20 · 24 · 28 · 32 · 40 · 44, 꺼짐, 빈 자리">
          <div className="flex flex-col gap-3">
            {[DODAM, MARU, COMETTO, HERMES, CLAUDE, JIHU].map((of) => (
              <span key={of.id} className="flex flex-wrap items-center gap-3">
                {(Object.keys(MEMBER_AVATAR_PX) as (keyof typeof MEMBER_AVATAR_PX)[]).map((size) => <MemberAvatar key={size} member={of} size={size} />)}
                <MemberAvatar member={of} size="md" off />
              </span>
            ))}
            <span className="flex items-center gap-3"><EmptyMemberFace size="xs" /><EmptyMemberFace size="sm" /><EmptyMemberFace size="pair" /><EmptyMemberFace size="pair" kind="agent" /></span>
          </div>
        </Specimen>
        <Specimen title="얼굴 줄과 한 쌍">
          <div className="flex flex-wrap items-center gap-6">
            <span className="flex items-center gap-3"><MemberFaces members={[JIHU, SEOYEON, JIHUN]} label="사람 3명" /><MemberFaces members={[...AGENTS]} max={4} label="에이전트 7" /></span>
            <span className="flex items-center gap-1"><MemberAvatar member={JIHU} size="pair" /><MemberAvatar member={MOA} size="pair" /></span>
          </div>
        </Specimen>
      </Part>
      <Part id="states" title="상태 표시">
        <Specimen title="여섯" name="WorkStateMark">
          <ul className="flex flex-wrap gap-6">
            {WORK_STATES.map((state) => <li key={state} className="flex items-center gap-2 text-label"><WorkStateMark state={state} />{formatMessage(WORK_STATE_KEY[state])}</li>)}
          </ul>
        </Specimen>
        <Specimen title="곁에 글자가 없을 때(낭독 이름)">
          <span className="flex gap-3">{WORK_STATES.map((state) => <WorkStateMark key={state} state={state} named />)}</span>
        </Specimen>
        <Specimen title="우선순위">
          <ul className="flex flex-wrap gap-6">{priorities.map((item) => <li key={item.id} className="flex items-center gap-2 text-label">{item.lead}{item.label}</li>)}</ul>
        </Specimen>
      </Part>
      <Part id="picker" title="고르는 창">
        <Specimen title="눌러 보기" name="Picker">
          <div className="flex flex-wrap gap-2">
            <LivePicker label="맡길 에이전트" items={AGENT_ITEMS} first={[DODAM.id]} clear="비워 두기" />
            <LivePicker label="담당" width="sm" items={PEOPLE_ITEMS} first={[JIHU.id]} clear="비워 두기" />
            <LivePicker label="단계" width="sm" items={STAGE_ITEMS} first={["1"]} />
            <LivePicker label="우선순위" width="sm" items={priorities} first={["high"]} />
            <LivePicker label="중간 목표" width="sm" items={MILESTONES} first={["easy"]} create />
            <LivePicker label="먼저 할 업무" multiple items={PREDECESSORS} first={["card"]} />
          </div>
        </Specimen>
        <div className="flex flex-wrap items-start gap-6">
          <Specimen title="에이전트" name="PickerList"><Panel><PickerList label="맡길 에이전트" items={AGENT_ITEMS} value={[DODAM.id]} onPick={nothing} /></Panel></Specimen>
          <Specimen title="못 고르는 줄과 그 자리에서 풀 수 있는 줄"><Panel><PickerList label="맡길 에이전트" items={LOCKED_ITEMS} value={[]} onPick={nothing} clear={{ label: "비워 두기", onClear: nothing }} /></Panel></Specimen>
          <Specimen title="단계"><Panel width="sm"><PickerList label="단계" items={STAGE_ITEMS} value={["1"]} onPick={nothing} /></Panel></Specimen>
          <Specimen title="우선순위"><Panel width="sm"><PickerList label="우선순위" items={priorities} value={["high"]} onPick={nothing} /></Panel></Specimen>
          <Specimen title="여럿 고르기(먼저 할 업무)"><Panel><PickerList label="먼저 할 업무" multiple items={PREDECESSORS} value={["card", "server"]} onPick={nothing} /></Panel></Specimen>
          <Specimen title="맞는 것이 없음"><Panel width="sm"><PickerList label="중간 목표" items={[]} value={[]} onPick={nothing} /></Panel></Specimen>
        </div>
      </Part>
      <Part id="groups" title="묶음 머리와 진척 막대">
        <Specimen title="열림 · 접힘(급한 것) · 모두 끝남 · 수만 · 비었음" name="GroupHead"><div className="work-parts-phone rounded-2xl bg-ground p-4"><Heads /></div></Specimen>
        <Specimen title="진척: 0 · 300개 중 1 · 8개 중 3 · 8개 중 7 · 모두" name="ProgressBar">
          <div className="flex flex-wrap gap-4 py-2">{SHARES.map(({ done, total }) => <ProgressBar key={`${done}-${total}`} done={done} total={total} label={formatMessage("workItems.group.progress", { done, total })} />)}</div>
        </Specimen>
      </Part>
      <Part id="viewbar" title="보기 줄">
        <Specimen title="평소"><div className="work-parts-phone rounded-2xl bg-ground p-4"><Bar /></div></Specimen>
        <Specimen title="거르는 중"><div className="work-parts-phone rounded-2xl bg-ground p-4"><Bar start={{ quick: "needsReply", picked: ["urgent", "high", JIHU.id, MOA.id, "stage1"] }} /></div></Specimen>
        <Specimen title="찾는 중 · 시간대로"><div className="work-parts-phone rounded-2xl bg-ground p-4"><Bar start={{ query: "환불", byTime: true }} zero /></div></Specimen>
      </Part>
      <Part id="properties" title="속성 표">
        <div className="flex flex-wrap items-start gap-8">
          <Specimen title="채워짐"><div className="work-parts-detail rounded-2xl bg-surface p-4"><Properties /></div></Specimen>
          <Specimen title="비었음"><div className="work-parts-detail rounded-2xl bg-surface p-4"><Properties mode="empty" /></div></Specimen>
          <Specimen title="저장 못 함 · 저장하는 동안 · 못 바꿈"><div className="work-parts-detail rounded-2xl bg-surface p-4"><Properties mode="states" /></div></Specimen>
        </div>
      </Part>
    </section>
  );
}
