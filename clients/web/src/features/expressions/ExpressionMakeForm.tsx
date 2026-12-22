import type { MessageRef, PlainMessageKey } from "@momo/core/i18n/keys";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { fetchRoster, type Channel, type RosterMember } from "@momo/core/lib/api";
import { rosterPaused } from "@momo/core/features/agents/agentOps";
import { upsertChannel } from "@momo/core/features/directory/model";
import {
  MAKE_DEFAULT_SIZE,
  MAKE_NOTE_MAX,
  MAKE_PRESET_MAX,
  MOTION_PRESETS,
  STILL_MOTION,
  buildMakeRequest,
  checkMakeSelection,
  fitsStillInput,
  makeNoteLength,
  toggleMotionChoice,
  type MakeIssue,
  type MotionChoice,
  type MotionPick,
} from "@momo/core/features/expressions/make";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { Select } from "@/design/ui/select";
import { EmptyInvite, Skeleton } from "@/features/common/States";
import { LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import type { UploadHandle } from "@/features/attachments/uploadTransport";
import { EXPRESSION_FILE_ACCEPT, validExpressionFile } from "./media";
import { useExpressions } from "./context";
import { ExpressionMakePreview } from "./ExpressionMakePreview";
import { MakeStepError, makeFailureKey, resumeAttempt, runMakeAttempt, type MakeAttempt, type MakeStep } from "./makeFlow";
import { useReduceMotion } from "./useReduceMotion";
import { BlockedReason } from "@/features/common/BlockedReason";

// =============================================================================
// 「AI와 만들기」 양식 (#4820 B, ADR-0218 §7 G8의 B 줄).
//
// 사람이 원본 사진, 움직임, 만들 에이전트, 메모를 고르면 그 에이전트와의 DM에 사진을
// 첨부한 요청 한 통이 나간다. 만드는 일은 에이전트가, 움직임을 입히는 일은 서버 조립이
// 하고, 결과는 그 DM에 승인 카드로 온다(카드 화면은 이 양식 밖이다). 이 양식의 책임은
// 「검사하고, 보내고, 그 대화로 데려다 준다」까지다.
//
// =============================================================================

type PhotoIssue = "empty" | "type" | "size" | "dimensions" | "unreadable";

const PHOTO_KEYS: Record<PhotoIssue | "missing", PlainMessageKey> = {
  missing: "expressions.make.photoMissing",
  empty: "expressions.make.photoEmpty",
  type: "expressions.make.photoType",
  size: "expressions.make.photoSize",
  dimensions: "expressions.make.photoDimensions",
  unreadable: "expressions.photo.errorMedia",
};

const MAKE_ISSUE_REFS = {
  motion_missing: { key: "expressions.make.motionMissing" },
  presets_unknown: { key: "expressions.make.motionUnknown" },
  presets_duplicate: { key: "expressions.make.motionDuplicate" },
  presets_too_many: { key: "expressions.make.motionLimit", values: { max: String(MAKE_PRESET_MAX) } },
  still_mixed: { key: "expressions.make.motionStillMixed" },
  note_too_long: { key: "expressions.make.noteLimit", values: { max: String(MAKE_NOTE_MAX) } },
  size_invalid: { key: "expressions.make.sizeInvalid" },
} as const satisfies Record<MakeIssue, MessageRef>;
type MakeIssueRef = MessageRef<(typeof MAKE_ISSUE_REFS)[MakeIssue]["key"]>;

const STEP_KEYS: Record<MakeStep, PlainMessageKey> = {
  dm: "expressions.make.stepDm",
  upload: "expressions.make.stepUpload",
  send: "expressions.make.stepSend",
};

const PREVIEW_EDGE = 192;

// `error`는 목록 읽기가 던진 오류 객체다(#5279 C): 버리지 않고 들고 있어야 실패 줄이 오프라인인지 서버에 닿지 못했는지를 말한다.
type RosterState = { kind: "loading" } | { kind: "error"; error: unknown } | { kind: "ready"; agents: RosterMember[] };
type Phase = { kind: "idle" } | { kind: "busy"; step: MakeStep } | { kind: "failed"; key: PlainMessageKey } | { kind: "sent"; channel: Channel };
interface Invalid { photo?: PlainMessageKey; motion?: MakeIssueRef; agent?: PlainMessageKey; note?: MakeIssueRef }

function fileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("preview"));
    reader.onerror = () => reject(new Error("preview"));
    reader.readAsDataURL(file);
  });
}

/**
 * 칩 미리보기용 `data:` 그림과 원본의 가로세로. 배포 CSP 가 `blob:` 이미지를 막으므로 `data:` 다.
 * 디코드할 수 있으면 작게 줄여 다섯 칸이 큰 비트맵을 따로 들지 않게 하고, 디코드 도구가 없으면
 * 원본을 그대로 쓴다(그때 가로세로는 모른다).
 */
async function readPreview(file: File): Promise<{ src: string; width: number | null; height: number | null }> {
  if (typeof createImageBitmap !== "function") return { src: await fileDataUrl(file), width: null, height: null };
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, PREVIEW_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (context === null) return { src: await fileDataUrl(file), width: bitmap.width, height: bitmap.height };
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return { src: canvas.toDataURL("image/png"), width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

function photoIssueOf(file: File): PhotoIssue | null {
  if (validExpressionFile(file)) return null;
  if (!EXPRESSION_FILE_ACCEPT.split(",").includes(file.type)) return "type";
  return file.size === 0 ? "empty" : "size";
}

/** 성공한 뒤에만 서는 자리: 새 DM을 목록에 넣고 그 대화로 가고 고르개를 닫는다. useOpenDm 과 같은 길이다. */
function LandOnDm({ workspaceId, channel, onLanded }: { workspaceId: string; channel: Channel; onLanded?: () => void }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    client.setQueryData<Channel[]>(["channels", workspaceId], (current) => current ? upsertChannel(current, channel) : [channel]);
    void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
    navigate(`/c/${channel.id}`);
    onLanded?.();
  }, [client, navigate, workspaceId, channel, onLanded]);
  return null;
}

export function ExpressionMakeForm({ onImport, onClose, initialAgentId }: {
  onImport: () => void;
  onClose?: () => void;
  /** 처음부터 골라 둘 에이전트(AI 화면의 Hermes 카드가 연다, #8153). 목록에 없으면 예전처럼 하나뿐일 때만 골라 둔다. */
  initialAgentId?: string;
}) {
  const formatMessage = useFormatMessage();
  const { store, offline } = useExpressions();
  const reduce = useReduceMotion();
  const uid = useId();
  const ids = { photo: `${uid}-photo`, photoLine: `${uid}-photo-line`, motion: `${uid}-motion`, agent: `${uid}-agent`, noteId: `${uid}-note`, offline: `${uid}-offline` };
  const [file, setFile] = useState<File | null>(null);
  const [photoIssue, setPhotoIssue] = useState<PhotoIssue | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [photoVersion, setPhotoVersion] = useState(0);
  const [replays, setReplays] = useState<Record<string, number>>({});
  const [pick, setPick] = useState<MotionPick>({ presets: [], still: false });
  const [motionRef, setMotionRef] = useState<MakeIssueRef | null>(null);
  const [agentId, setAgentId] = useState("");
  const [note, setNote] = useState("");
  const [roster, setRoster] = useState<RosterState>({ kind: "loading" });
  const [rosterTry, setRosterTry] = useState(0);
  const [invalid, setInvalid] = useState<Invalid>({});
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const lock = useRef(false);
  const alive = useRef(true);
  const attempt = useRef<MakeAttempt | null>(null);
  const upload = useRef<UploadHandle | null>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const firstChipRef = useRef<HTMLButtonElement>(null);
  const agentRef = useRef<HTMLSelectElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const busy = phase.kind === "busy";
  const sent = phase.kind === "sent";
  const locked = busy || sent;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; upload.current?.abort(); };
  }, []);

  useEffect(() => {
    if (!store) return;
    let live = true;
    setRoster({ kind: "loading" });
    void fetchRoster(store.workspaceId).then((members) => {
      if (!live) return;
      const agents = members.filter((member) => member.kind === "agent" && member.status === "active");
      setRoster({ kind: "ready", agents });
      // 하나뿐이면 미리 골라 둔다. 여럿이면 사람이 고른다.
      setAgentId((current) => agents.some((agent) => agent.id === current) ? current
        : agents.find((agent) => agent.id.toLowerCase() === initialAgentId?.toLowerCase())?.id ?? (agents.length === 1 ? agents[0].id : ""));
    }, (error: unknown) => { if (live) setRoster({ kind: "error", error }); });
    return () => { live = false; };
  }, [store, rosterTry, initialAgentId]);

  useEffect(() => {
    if (file === null) { setPreview(null); return; }
    let live = true;
    readPreview(file).then(({ src, width, height }) => {
      if (!live) return;
      if (width !== null && height !== null && !fitsStillInput(width, height)) { setPhotoIssue("dimensions"); setPreview(null); return; }
      setPreview(src);
      setPhotoVersion((value) => value + 1);
    }, () => { if (live) { setPhotoIssue("unreadable"); setPreview(null); } });
    return () => { live = false; };
  }, [file]);

  if (!store) return null;
  const agents = roster.kind === "ready" ? roster.agents : [];
  // 불러오는 중이거나 불러오지 못했거나 비어 있으면 고를 에이전트가 없다. 보내기는 그 셋 모두에서 잠긴다.
  const noAgents = agents.length === 0;
  const noteCount = makeNoteLength(note);
  const clear = (key: keyof Invalid) => setInvalid((current) => current[key] === undefined ? current : { ...current, [key]: undefined });

  function onPhoto(target: HTMLInputElement) {
    const picked = target.files?.item(0) ?? null;
    setPhotoIssue(null); setPreview(null); clear("photo");
    if (picked === null) { setFile(null); return; }
    const issue = photoIssueOf(picked);
    if (issue !== null) { target.value = ""; setFile(null); setPhotoIssue(issue); return; }
    setFile(picked);
  }

  function press(choice: MotionChoice) {
    // 누르면 그 칸의 미리보기가 다시 재생된다(고르든 막히든).
    setReplays((current) => ({ ...current, [choice]: (current[choice] ?? 0) + 1 }));
    const result = toggleMotionChoice(pick, choice);
    if (!result.ok) { setMotionRef(MAKE_ISSUE_REFS[result.issue]); return; }
    setPick(result.pick); setMotionRef(null); clear("motion");
  }

  /** 막힌 곳이 있으면 줄을 띄우고 첫 칸으로 초점을 옮긴다. */
  function validate(): boolean {
    const problems: Invalid = {};
    if (file === null) problems.photo = photoIssue !== null ? PHOTO_KEYS[photoIssue] : PHOTO_KEYS.missing;
    else if (photoIssue !== null) problems.photo = PHOTO_KEYS[photoIssue];
    const check = checkMakeSelection({ presets: pick.presets, still: pick.still, note, size: MAKE_DEFAULT_SIZE });
    if (!check.ok) {
      const issues = check.issues.filter((issue) => issue !== "note_too_long");
      if (issues.length > 0) problems.motion = MAKE_ISSUE_REFS[issues[0]];
      if (check.issues.includes("note_too_long")) problems.note = MAKE_ISSUE_REFS.note_too_long;
    }
    if (!agents.some((agent) => agent.id === agentId)) problems.agent = "expressions.make.agentMissing";
    setInvalid(problems);
    if (problems.photo) photoRef.current?.focus();
    else if (problems.motion) firstChipRef.current?.focus();
    else if (problems.agent) agentRef.current?.focus();
    else if (problems.note) noteRef.current?.focus();
    return Object.keys(problems).length === 0;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    // 이 양식은 컴포저 폼의 React 자손일 수 있다(포털 이벤트는 React 트리로 오른다).
    event.stopPropagation();
    if (!store || lock.current || locked || offline) return;
    if (!validate() || file === null) return;
    lock.current = true;
    const body = buildMakeRequest({ presets: pick.presets, still: pick.still, note, size: MAKE_DEFAULT_SIZE });
    const current = resumeAttempt(attempt.current, { agentId, file, body });
    attempt.current = current;
    setPhase({ kind: "busy", step: current.channel === undefined ? "dm" : current.attachmentId === undefined ? "upload" : "send" });
    try {
      const outcome = await runMakeAttempt(store.workspaceId, current, {
        step: (step) => { if (alive.current) setPhase({ kind: "busy", step }); },
        uploading: (handle) => { upload.current = handle; },
        cancelled: () => !alive.current,
      });
      if (outcome === "cancelled" || !alive.current) return;
      setPhase({ kind: "sent", channel: outcome.channel });
    } catch (error) {
      if (!alive.current) return;
      const step = error instanceof MakeStepError ? error.step : "send";
      setPhase({ kind: "failed", key: makeFailureKey(step, error instanceof MakeStepError ? error.cause : error) });
    } finally {
      lock.current = false;
    }
  }

  const chips: { id: MotionChoice; label: string; description: string }[] = [
    ...MOTION_PRESETS.map((entry) => ({ id: entry.id as MotionChoice, label: formatMessage(entry.labelKey), description: formatMessage(entry.descriptionKey) })),
    { id: STILL_MOTION.id, label: formatMessage(STILL_MOTION.labelKey), description: formatMessage(STILL_MOTION.descriptionKey) },
  ];
  const photoKey = invalid.photo ?? (photoIssue !== null ? PHOTO_KEYS[photoIssue] : null);
  const motionIssue = motionRef ?? invalid.motion;
  // 목록을 못 받았거나 에이전트가 없으면 이 양식으로 보낼 수 없다: 양식 대신 그 사실 한 줄과 행동 하나를 보인다.
  // 사람이 고른 것은 이 컴포넌트가 들고 있으므로 다시 시도로 목록이 돌아오면 그대로 이어진다.
  const gated = roster.kind === "error" || (roster.kind === "ready" && noAgents);

  return <form className="flex min-h-0 max-h-pane-lg flex-col gap-3" aria-label={formatMessage("expressions.add.make")} noValidate data-testid="expression-make-form" data-state={phase.kind} onSubmit={(event) => void submit(event)}>
    <p className="break-keep text-meta text-ink-muted">{formatMessage("expressions.make.intro")}</p>
    {roster.kind === "error" && <LoadFailureNote titleKey={CONNECTION_KEYS.loadAgentRosterTitle} cause={loadCauseOf(roster.error)} onRetry={() => setRosterTry((value) => value + 1)} separator={false} className="px-0" testId="expression-make-roster-error" />}
    {roster.kind === "ready" && noAgents && <EmptyInvite headline={formatMessage("expressions.make.noAgents")} detail={formatMessage("expressions.make.noAgentsDetail")} className="px-0 py-3" testId="expression-make-empty" actions={<Button type="button" variant="secondary" onClick={onImport}>{formatMessage("expressions.add.import")}</Button>} />}
    {/* 고르는 칸은 스크롤되고, 보내기와 그 결과 줄은 아래에 붙어 있어서 어디까지 내려가 있어도 보인다.
        막혀 있을 때는 지우지 않고 숨긴다: 고른 사진이 칸 안의 상태로 남아 다시 시도 뒤에도 어긋나지 않는다. */}
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto" hidden={gated} data-testid="expression-make-body">
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.photo} className="text-meta font-semibold">{formatMessage("expressions.make.photo")}</label>
        <Input ref={photoRef} id={ids.photo} type="file" accept={EXPRESSION_FILE_ACCEPT} disabled={locked} onChange={(event) => onPhoto(event.target)} aria-invalid={invalid.photo || photoIssue ? true : undefined} aria-describedby={ids.photoLine} data-testid="expression-make-photo" />
        {file !== null && preview !== null && photoIssue === null && <div className="flex items-center gap-2" data-testid="expression-make-photo-preview">
          <img src={preview} alt={formatMessage("expressions.make.photoPreview")} className="size-tray-thumb shrink-0 rounded-md bg-surface-hover object-contain" />
          <p className="min-w-0 break-all text-meta text-ink-muted">{file.name}<span className="block" data-numeric>{formatMessage("expressions.make.photoSizeKiB", { size: (file.size / 1024).toFixed(file.size < 10240 ? 1 : 0) })}</span></p>
        </div>}
        <p id={ids.photoLine} role="alert" className="break-keep text-meta text-danger" data-testid="expression-make-photo-error">{photoKey === null ? "" : formatMessage(photoKey)}</p>
        <p className="break-keep text-meta text-ink-muted">{formatMessage("expressions.make.photoRule")}</p>
      </div>

      <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0" aria-describedby={ids.motion}>
        <legend className="p-0 text-meta font-semibold">{formatMessage("expressions.make.motion")}</legend>
        <div className="grid grid-cols-2 gap-2">
          {chips.map((chip, index) => {
            const selected = chip.id === STILL_MOTION.id ? pick.still : pick.presets.includes(chip.id);
            return <button key={chip.id} ref={index === 0 ? firstChipRef : undefined} type="button" aria-pressed={selected} disabled={locked} onClick={() => press(chip.id)} data-testid={`expression-make-chip-${chip.id}`}
              className={cn("tap-target flex min-w-0 items-center gap-2 rounded-lg border border-line p-2 text-left press focus-visible:focus-ring disabled:opacity-50", selected ? "bg-surface-muted" : "hover:bg-surface-hover", chip.id === STILL_MOTION.id && "col-span-2")}>
              <ExpressionMakePreview motion={chip.id} src={preview} playKey={`${photoVersion}:${replays[chip.id] ?? 0}`} reduce={reduce} testId={`expression-make-preview-${chip.id}`} />
              <span className="flex min-w-0 flex-1 flex-col break-keep"><span className="text-body font-semibold">{chip.label}</span><span className="text-meta text-ink-muted">{chip.description}</span></span>
              {selected && <Check aria-hidden="true" className="size-4 shrink-0" />}
            </button>;
          })}
        </div>
        <p className="break-keep text-meta text-ink-muted">{formatMessage("expressions.make.motionPreviewHint", { max: String(MAKE_PRESET_MAX) })}</p>
        <p id={ids.motion} role="status" className="break-keep text-meta text-danger" data-testid="expression-make-motion-status">{motionIssue ? formatMessage(motionIssue.key, motionIssue.values as never) : ""}</p>
      </fieldset>

      <div className="flex flex-col gap-1">
        <label htmlFor={ids.agent} className="text-meta font-semibold">{formatMessage("expressions.make.agent")}</label>
        {roster.kind === "loading" && <Skeleton ready={false} rows={1} />}
        {roster.kind === "ready" && <>
          <Select ref={agentRef} id={ids.agent} value={agentId} disabled={locked} onChange={(event) => { setAgentId(event.target.value); clear("agent"); }} aria-invalid={invalid.agent ? true : undefined} data-testid="expression-make-agent">
            <option value="">{formatMessage("expressions.make.agentPlaceholder")}</option>
            {agents.map((agent) => <option key={agent.id} value={agent.id}>{rosterPaused(agent) === true ? formatMessage("expressions.make.agentPaused", { name: agent.displayName }) : agent.displayName}</option>)}
          </Select>
          <p className="break-keep text-meta text-ink-muted">{formatMessage("expressions.make.agentHint")}</p>
        </>}
        {invalid.agent && <p role="alert" className="text-meta text-danger">{formatMessage(invalid.agent)}</p>}
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={ids.noteId} className="text-meta font-semibold">{formatMessage("expressions.make.note")}</label>
        <textarea ref={noteRef} id={ids.noteId} rows={3} value={note} disabled={locked} placeholder={formatMessage("expressions.make.notePlaceholder")} onChange={(event) => { setNote(event.target.value); clear("note"); }} aria-invalid={invalid.note ? true : undefined}
          className="w-full resize-y rounded-lg border border-line-strong bg-transparent px-3 py-2 text-body text-ink placeholder:text-ink-muted focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50" data-testid="expression-make-note" />
        <p className={cn("font-mono text-meta", noteCount > MAKE_NOTE_MAX ? "text-danger" : "text-ink-muted")} data-numeric data-testid="expression-make-note-count">{noteCount}/{MAKE_NOTE_MAX}</p>
        {invalid.note && <p role="alert" className="text-meta text-danger">{formatMessage(invalid.note.key, invalid.note.values as never)}</p>}
      </div>
    </div>

    <div className="flex flex-col gap-2 border-t border-line pt-3" hidden={gated} data-testid="expression-make-footer">
      {offline && <p id={ids.offline} role="status" className="break-keep text-meta text-ink-muted"><BlockedReason frame="sendRequestLater" /></p>}
      {busy && <p role="status" className="text-meta text-ink-muted" data-testid="expression-make-status">{formatMessage(STEP_KEYS[phase.step])}</p>}
      {phase.kind === "failed" && <p role="alert" className="break-keep text-meta text-danger" data-testid="expression-make-error">{formatMessage(phase.key)}</p>}
      {sent && <p role="status" className="break-keep text-meta" data-testid="expression-make-sent">{formatMessage("expressions.make.sent")}</p>}
      <Button type="submit" className="self-end" aria-disabled={busy ? true : undefined} aria-describedby={offline ? ids.offline : undefined} disabled={offline || noAgents || sent} data-testid="expression-make-submit">{busy ? formatMessage("expressions.make.sending") : phase.kind === "failed" ? formatMessage("expressions.make.retry") : formatMessage("expressions.make.submit")}</Button>
    </div>
    {phase.kind === "sent" && <LandOnDm workspaceId={store.workspaceId} channel={phase.channel} onLanded={onClose} />}
  </form>;
}
