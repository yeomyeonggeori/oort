import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ChevronsUpDown, Check, MicOff, PhoneOff } from "lucide-react";
import {
  uuidEq,
  type Huddle,
  type HuddleParticipant,
} from "@momo/core/lib/api";
import { memberFor } from "@momo/core/features/workspace/directory";
import type { RosterMember } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { cn } from "@/design/lib/cn";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { supportsAudioOutputSelection } from "./audioOutput";
import { formatHuddleElapsed } from "./huddleElapsed";
import {
  PARTICIPANT_NOTICE_MS,
  SPEAKING_HOLD_MS,
  createParticipantNoticeLine,
  createSpeakingHold,
  diffParticipants,
  peerFor,
  type HuddlePeerState,
  type ParticipantNotice,
} from "./huddlePeers";
import type { HuddleSessionValue, HuddleSessionView } from "./huddleSession";
import { HUDDLE_MIC_KEYS } from "./micKeys";
import {
  useAudioDevices,
  type AudioInputDevice,
  type AudioInputPermission,
} from "./useAudioInputDevices";

// =============================================================================
// 허들 참가자 판 (#2765, 시안 19 U3 · U5 확정, ADR-0122 증보 D-H3 · D-H7).
//
// 떠 있는 줄(#2764)의 펼치기 단추가 줄 위로 여는 폭 320의 판이다. 오른쪽 패널이 아니라서 보던 대화를 밀어내지 않고,
// 다른 채널을 보는 동안에도 통화가 열린 채널의 판을 보여 준다(판은 줄에 붙어 있고, 줄은 셸 하나다).
//
// 참가자는 얼굴 격자가 아니라 목록이다. 이름과 상태를 글자로 말한다: 「말하는 중」(초록 2px 링 + 글자) · 「마이크 꺼짐」
// (아이콘 + 글자), 내 줄에는 「나」와 지금 입력 장치. 색만으로 말하지 않는다. 판에서 움직이는 것은 「내 소리」 띠 하나뿐이다.
//
// 이름은 서버의 참가자 투영(REST)에서, 말하는 중 · 마이크 상태는 통화 서버의 이벤트(`live`)에서 온다. 통화 서버가 아직
// 모르는 사람(막 들어와 이벤트가 오기 전)에게는 상태 글자를 붙이지 않는다: 모르는 것을 「꺼짐」이라 말하지 않는다.
// 전사 · 녹음 자리는 그리지 않는다(없는 기능은 말하지 않기).
// =============================================================================

const METER_BARS = 24;
/** 띠가 소리 크기를 다시 읽는 간격(프레임 시계의 하한). */
const METER_FRAME_MS = 50;
/** 말소리의 RMS(보통 0.05-0.2)를 띠의 0-1로 늘리는 배율. */
const METER_GAIN = 5;

function useLivePeers(call: HuddleSessionValue): readonly HuddlePeerState[] {
  return useSyncExternalStore(call.live.subscribe, call.live.getSnapshot);
}

/** 말하는 중 표시는 켜짐은 바로, 꺼짐은 무음이 이어진 뒤에(깜빡임 방지). 켜진 사람의 소문자 UUID 집합. */
function useHeldSpeakers(
  peers: readonly HuddlePeerState[],
): ReadonlySet<string> {
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
  const holdRef = useRef<ReturnType<typeof createSpeakingHold> | null>(null);
  useEffect(() => {
    const hold = createSpeakingHold(SPEAKING_HOLD_MS, setHeld);
    holdRef.current = hold;
    return () => {
      hold.dispose();
      holdRef.current = null;
    };
  }, []);
  useEffect(() => {
    holdRef.current?.update(
      peers.filter((peer) => peer.speaking).map((peer) => peer.identity),
      peers.map((peer) => peer.identity),
    );
  }, [peers]);
  return held;
}

type NoticeEvent = Pick<ParticipantNotice, "kind" | "name">;

/**
 * 판 맨 위 한 줄: 들어온 사람 · 나간 사람. 판이 열린 뒤의 변화만 알린다(처음 목록과 내 들어옴 · 나감은 알리지 않는다).
 * 보이는 줄(`notices`)은 5초 뒤 만료되고, 낭독용 `latest`는 새로 온 사건만 한 번씩 실어 만료 때 다시 읽히지 않게 한다.
 */
function useParticipantNotices(
  participants: readonly HuddleParticipant[],
  selfMemberId: string,
): {
  notices: readonly ParticipantNotice[];
  latest: { seq: number; events: readonly NoticeEvent[] } | null;
} {
  const line = useMemo(
    () => createParticipantNoticeLine(PARTICIPANT_NOTICE_MS),
    [],
  );
  const previous = useRef(participants);
  const [latest, setLatest] = useState<{
    seq: number;
    events: readonly NoticeEvent[];
  } | null>(null);
  useEffect(() => () => line.dispose(), [line]);
  useEffect(() => {
    const events = diffParticipants(previous.current, participants, selfMemberId);
    previous.current = participants;
    if (events.length === 0) return;
    line.push(events);
    setLatest((current) => ({ seq: (current?.seq ?? 0) + 1, events }));
  }, [line, participants, selfMemberId]);
  const notices = useSyncExternalStore(line.subscribe, line.getSnapshot);
  return { notices, latest };
}

function deviceName(
  devices: readonly AudioInputDevice[],
  deviceId: string,
  unnamed: (number: number) => string,
  systemDefault: string,
): string {
  const index = devices.findIndex((device) => device.deviceId === deviceId);
  if (deviceId === "" || index < 0) return systemDefault;
  return devices[index]?.label || unnamed(index + 1);
}

function HuddleInputMeter({
  read,
  muted,
}: {
  read: () => number;
  muted: boolean;
}) {
  const [lit, setLit] = useState(0);
  useEffect(() => {
    if (muted) {
      setLit(0);
      return;
    }
    if (typeof requestAnimationFrame !== "function") return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last >= METER_FRAME_MS) {
        last = now;
        setLit(
          Math.round(
            Math.min(1, Math.max(0, read()) * METER_GAIN) * METER_BARS,
          ),
        );
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [muted, read]);
  return (
    <span
      aria-hidden="true"
      className="flex items-center gap-meter"
      data-lit={lit}
      data-testid="huddle-panel-meter"
    >
      {Array.from({ length: METER_BARS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "h-3 w-meter rounded-sm",
            index < lit ? "bg-ok" : "bg-line",
          )}
        />
      ))}
    </span>
  );
}

function ParticipantRow({
  participant,
  member,
  self,
  speaking,
  micOff,
  inputName,
}: {
  participant: HuddleParticipant;
  member: RosterMember | null;
  self: boolean;
  speaking: boolean;
  micOff: boolean;
  inputName: string;
}) {
  const formatMessage = useFormatMessage();
  const name = member?.displayName ?? participant.displayName;
  return (
    <li
      className="flex items-center gap-2 rounded-md px-2 py-1"
      data-testid="huddle-panel-peer"
      data-member-id={participant.memberId}
      data-speaking={speaking || undefined}
      data-mic-off={micOff || undefined}
    >
      <MemberAvatar
        member={member}
        size="md"
        className={cn(
          "ring-2 transition-shadow",
          speaking ? "ring-ok" : "ring-transparent",
        )}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-1">
          <span className="truncate text-label">{name}</span>
          {self && (
            <>
              <span
                aria-hidden="true"
                className="shrink-0 text-meta text-ink-muted"
              >
                ·
              </span>
              <span
                className="shrink-0 text-meta text-ink-muted"
                data-testid="huddle-panel-self"
              >
                {formatMessage("huddles.panel.self")}
              </span>
            </>
          )}
        </span>
        {self && (
          <span
            className="truncate text-meta text-ink-muted"
            data-testid="huddle-panel-self-input"
          >
            {inputName}
          </span>
        )}
      </span>
      {speaking ? (
        <span
          className="shrink-0 text-meta text-ok"
          data-testid="huddle-panel-speaking"
        >
          {formatMessage("huddles.panel.speaking")}
        </span>
      ) : micOff ? (
        <span
          className="flex shrink-0 items-center gap-1 text-meta text-danger"
          data-testid="huddle-panel-mic-off"
        >
          <MicOff aria-hidden="true" className="size-4" />
          {formatMessage("huddles.panel.micOff")}
        </span>
      ) : null}
    </li>
  );
}

function DevicePicker({
  testId,
  label,
  pickerLabel,
  value,
  devices,
  permission,
  unnamed,
  emptyText,
  disabled,
  onSelect,
}: {
  testId: string;
  label: string;
  pickerLabel: string;
  value: string;
  devices: readonly AudioInputDevice[];
  permission: AudioInputPermission;
  unnamed: (number: number) => string;
  emptyText: string;
  disabled: boolean;
  onSelect: (deviceId: string) => void;
}) {
  const formatMessage = useFormatMessage();
  const systemDefault = formatMessage(HUDDLE_MIC_KEYS.systemDefault);
  const current = devices.some((device) => device.deviceId === value)
    ? value
    : "";
  const currentName = deviceName(devices, current, unnamed, systemDefault);
  const listed = permission === "granted" && devices.length > 0;
  return (
    <div
      className="col-span-2 grid grid-cols-subgrid items-center"
      data-testid={`${testId}-row`}
    >
      <span className="whitespace-nowrap text-meta text-ink-muted">
        {label}
      </span>
      {listed ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled}
              aria-label={`${pickerLabel}: ${currentName}`}
              data-testid={testId}
              className="min-w-0 flex-1 justify-between"
            >
              <span className="min-w-0 truncate">{currentName}</span>
              <ChevronsUpDown aria-hidden="true" className="size-4 shrink-0" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="max-w-menu-available"
            data-testid={`${testId}-menu`}
          >
            <DropdownMenuRadioGroup
              value={current === "" ? "__momo_default__" : current}
              aria-label={pickerLabel}
            >
              <DropdownMenuRadioItem
                value="__momo_default__"
                className="min-w-0"
                onSelect={() => onSelect("")}
              >
                <span className="min-w-0 flex-1 truncate">{systemDefault}</span>
                {current === "" && (
                  <Check
                    aria-hidden="true"
                    className="size-4 shrink-0 text-ink-muted"
                  />
                )}
              </DropdownMenuRadioItem>
              {devices.map((device, index) => (
                <DropdownMenuRadioItem
                  key={device.deviceId}
                  value={device.deviceId}
                  className="min-w-0"
                  onSelect={() => onSelect(device.deviceId)}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {device.label || unnamed(index + 1)}
                  </span>
                  {device.deviceId === current && (
                    <Check
                      aria-hidden="true"
                      className="size-4 shrink-0 text-ink-muted"
                    />
                  )}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span
          className="min-w-0 flex-1 truncate text-meta text-ink-muted"
          data-testid={`${testId}-empty`}
        >
          {permission === "granted"
            ? emptyText
            : formatMessage(
                permission === "denied"
                  ? HUDDLE_MIC_KEYS.permissionDenied
                  : HUDDLE_MIC_KEYS.permissionPrompt,
              )}
        </span>
      )}
    </div>
  );
}

function noticeLine(
  notices: readonly NoticeEvent[],
  formatMessage: ReturnType<typeof useFormatMessage>,
): string {
  const named = (kind: ParticipantNotice["kind"]) =>
    notices
      .filter((notice) => notice.kind === kind)
      .map((notice) => notice.name)
      .join(", ");
  const joined = named("joined");
  const left = named("left");
  return [
    joined ? formatMessage("huddles.panel.joined", { name: joined }) : "",
    left ? formatMessage("huddles.panel.left", { name: left }) : "",
  ]
    .filter((part) => part !== "")
    .join(" · ");
}

export function HuddlePanelContent({
  view,
  call,
  title,
  selfMemberId,
  directory,
}: {
  view: HuddleSessionView;
  call: HuddleSessionValue;
  /** 「#디자인」: 통화가 열린 채널의 이름. */
  title: string;
  selfMemberId: string;
  directory: Parameters<typeof memberFor>[0];
}) {
  const formatMessage = useFormatMessage();
  // 지난 시간은 판이 열려 있는 동안 1초마다 다시 센다(줄의 시계와 같은 값).
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const huddle: Huddle | null = view.huddle;
  const participants = useMemo(() => {
    const all = huddle?.participants ?? [];
    // 시안 U3: 내 줄은 맨 아래. 나머지는 서버가 준 들어온 차례 그대로.
    return [
      ...all.filter((p) => !uuidEq(p.memberId, selfMemberId)),
      ...all.filter((p) => uuidEq(p.memberId, selfMemberId)),
    ];
  }, [huddle, selfMemberId]);
  const peers = useLivePeers(call);
  const held = useHeldSpeakers(peers);
  const { notices, latest } = useParticipantNotices(
    huddle?.participants ?? [],
    selfMemberId,
  );
  const input = useAudioDevices("audioinput");
  const output = useAudioDevices("audiooutput");
  const outputSupported = useMemo(() => supportsAudioOutputSelection(), []);
  const locked = call.busy !== null;
  const systemDefault = formatMessage(HUDDLE_MIC_KEYS.systemDefault);
  const inputName = deviceName(
    input.devices,
    view.microphoneDeviceId,
    (number) => formatMessage("huddles.mic.unnamed", { number }),
    systemDefault,
  );
  const meta = huddle
    ? formatMessage("huddles.panel.meta", {
        elapsed: formatHuddleElapsed(now - huddle.startedAtMs),
        count: huddle.participants.length,
      })
    : null;
  const line = noticeLine(notices, formatMessage);
  const announced = latest ? noticeLine(latest.events, formatMessage) : "";

  return (
    <div className="flex min-h-0 flex-col gap-3" data-testid="huddle-panel">
      <header className="flex min-w-0 flex-col">
        <h2 className="truncate text-label font-semibold">
          {formatMessage("huddles.panel.title", { channel: title })}
        </h2>
        {meta && (
          <span
            className="truncate text-meta text-ink-muted"
            data-numeric
            data-testid="huddle-panel-meta"
          >
            {meta}
          </span>
        )}
      </header>
      {/* 보이는 줄은 5초 뒤 숨김(`empty:hidden`)이라 낭독에서 빼고, 아래의 늘 트리에 남는 `sr-only`가 새 사건만 한 번씩 읽는다. */}
      <p
        aria-hidden="true"
        className="truncate text-meta text-ink-muted empty:hidden"
        data-testid="huddle-panel-notice"
      >
        {line}
      </p>
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="huddle-panel-notice-live"
      >
        {latest ? <span key={latest.seq}>{announced}</span> : null}
      </p>
      {/* 참가자 줄 안에 초점을 받는 요소가 없어 목록 자체가 초점을 받아야 방향키 · PageDown으로 끝까지 내린다(`WorkPlanDock`과 같은 방식). */}
      <ul
        aria-label={formatMessage("huddles.panel.participants")}
        tabIndex={0}
        className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto rounded-md focus-visible:focus-ring"
        data-testid="huddle-panel-list"
      >
        {participants.map((participant) => {
          const self = uuidEq(participant.memberId, selfMemberId);
          const peer = peerFor(peers, participant.memberId);
          const micOff = self ? view.muted : peer ? !peer.micOn : false;
          const speaking =
            peer !== undefined &&
            held.has(participant.memberId.toLowerCase()) &&
            !micOff;
          return (
            <ParticipantRow
              key={participant.memberId}
              participant={participant}
              member={memberFor(directory, participant.memberId) ?? null}
              self={self}
              speaking={speaking}
              micOff={micOff}
              inputName={inputName}
            />
          );
        })}
      </ul>
      <div className="grid grid-cols-label-field gap-x-2 gap-y-2">
        <div
          className="col-span-2 grid grid-cols-subgrid items-center"
          data-testid="huddle-panel-level"
        >
          <span className="whitespace-nowrap text-meta text-ink-muted">
            {formatMessage("huddles.panel.level")}
          </span>
          <HuddleInputMeter read={call.readInputLevel} muted={view.muted} />
        </div>
        <DevicePicker
          testId="huddle-panel-input"
          label={formatMessage("huddles.panel.input")}
          pickerLabel={formatMessage(HUDDLE_MIC_KEYS.picker)}
          value={view.microphoneDeviceId}
          devices={input.devices}
          permission={input.permission}
          unnamed={(number) => formatMessage("huddles.mic.unnamed", { number })}
          emptyText={formatMessage(HUDDLE_MIC_KEYS.empty)}
          disabled={locked}
          onSelect={(deviceId) => void call.setMicrophoneDevice(deviceId)}
        />
        {outputSupported ? (
          <DevicePicker
            testId="huddle-panel-output"
            label={formatMessage("huddles.panel.output")}
            pickerLabel={formatMessage("huddles.panel.outputPicker")}
            value={view.speakerDeviceId}
            devices={output.devices}
            permission={output.permission}
            unnamed={(number) =>
              formatMessage("huddles.panel.outputUnnamed", { number })
            }
            emptyText={formatMessage("huddles.panel.outputEmpty")}
            disabled={locked}
            onSelect={(deviceId) => void call.setSpeakerDevice(deviceId)}
          />
        ) : (
          <div
            className="col-span-2 grid grid-cols-subgrid items-start"
            data-testid="huddle-panel-output-row"
          >
            <span className="whitespace-nowrap text-meta text-ink-muted">
              {formatMessage("huddles.panel.output")}
            </span>
            <span
              className="min-w-0 flex-1 text-meta text-ink-muted"
              data-testid="huddle-panel-output-unsupported"
            >
              {formatMessage("huddles.panel.outputUnsupported")}
            </span>
          </div>
        )}
      </div>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        busy={call.busy === "leave"}
        onClick={() => void call.leave()}
        data-testid="huddle-panel-leave"
      >
        <PhoneOff aria-hidden="true" />
        {formatMessage("huddles.control.leave")}
      </Button>
    </div>
  );
}
