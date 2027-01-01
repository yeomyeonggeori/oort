import { useEffect, useRef, useSyncExternalStore } from "react";
import { Check, Hash, Loader2, X } from "lucide-react";
import { spaceAfterHeard, spaceBeforeHeard } from "@momo/core/features/dictation/insert";
import type { MessageKey } from "@momo/core/i18n";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { Tooltip } from "@/design/ui/tooltip";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { Dictation } from "./useDictation";
import type { VoiceNotice, VoiceStore } from "./voice";

// Reading this as: 입력창(채널 · 스레드) 안의 말로 쓰기 for internal team users on the Mac app, density 6/10, motion 2/10.
//
// 시안 2027-01-01의 1 A(글 칸에 바로) · 3 A(누르면 바로 받기)다. 네 자리가 카드 안에 선다.
//   above  안내 한 줄: 받는 중 · 멈춤 · 이제 쓸 수 있음 · 허락 없음 · 언어 · 통화 중
//   text   글 칸 자리의 글: 쓰던 글은 그대로, 아직 바뀔 수 있는 글은 흐리게, 커서는 말이 서는 자리에
//   near   비슷하게 들린 이름 하나
//   row    도구 줄 자리의 듣는 줄: ✕ · 물결 · 시간 · 「끝」

export type VoicePlace = "above" | "text" | "near" | "row";

export function VoiceParts({ voice, place, text, testIdPrefix }: { voice: Dictation; place: VoicePlace; text: string; testIdPrefix: string }) {
  switch (place) {
    case "above":
      return voice.notice === null ? null : <Notice voice={voice} notice={voice.notice} testId={`${testIdPrefix}-voice-notice`} />;
    case "text":
      return <LiveText voice={voice} text={text} testId={`${testIdPrefix}-voice-text`} />;
    case "near":
      return <Near voice={voice} testId={`${testIdPrefix}-voice-near`} />;
    case "row":
      return <Row voice={voice} testId={`${testIdPrefix}-voice-row`} />;
  }
}

const useWords = (store: VoiceStore) => useSyncExternalStore(store.subscribe, store.get, store.get);

const NOTICE_KEYS: Record<VoiceNotice, MessageKey & `dictation.${string}`> = {
  getting: "dictation.getting.text",
  halted: "dictation.halted.text",
  ready: "dictation.ready.text",
  denied: "dictation.denied.text",
  language: "dictation.language.text",
  call: "dictation.call.text",
  noMicrophone: "dictation.noMicrophone.text",
};

const MB = 1_000_000;

function Notice({ voice, notice, testId }: { voice: Dictation; notice: VoiceNotice; testId: string }) {
  const formatMessage = useFormatMessage();
  const { got, total } = useWords(voice.store);
  const getting = notice === "getting";
  return (
    <div className="motion-fast-enter flex items-center gap-2 border-b border-line py-1 pl-3 pr-2" data-testid={testId} data-notice={notice}>
      <p role="status" className="min-w-0 flex-auto break-keep text-label">
        {formatMessage(NOTICE_KEYS[notice] as "dictation.getting.text")}
      </p>
      {getting && (
        <span className="voice-progress @max-sm:hidden">
          <progress className="progress-bar" value={got} max={total} aria-label={formatMessage("dictation.getting.text")} />
        </span>
      )}
      {(getting || notice === "halted") && total > 0 && (
        <span className="shrink-0 whitespace-nowrap text-meta text-ink-muted" data-numeric="">
          {formatMessage("dictation.getting.size", { got: Math.floor(got / MB), total: Math.ceil(total / MB) })}
        </span>
      )}
      <IconButton
        type="button"
        size="md"
        label={formatMessage(getting ? "dictation.getting.stop" : "dictation.notice.close")}
        className="tap-target shrink-0"
        onClick={voice.closeNotice}
      >
        <X aria-hidden="true" />
      </IconButton>
      {notice === "halted" && (
        <Button type="button" size="sm" variant="secondary" className="shrink-0" onClick={() => voice.press()}>
          {formatMessage("dictation.halted.again")}
        </Button>
      )}
      {notice === "denied" && (
        <Button type="button" size="sm" variant="secondary" className="shrink-0" onClick={() => voice.press(true)}>
          {formatMessage("dictation.denied.settings")}
        </Button>
      )}
      {notice === "ready" && (
        <Button type="button" size="sm" className="shrink-0" onClick={() => voice.press()}>
          {formatMessage("dictation.ready.speak")}
        </Button>
      )}
    </div>
  );
}

/** 글 칸과 같은 옷의 읽기 전용 글. 쓰던 글 `text`는 초안 그대로다. */
function LiveText({ voice, text, testId }: { voice: Dictation; text: string; testId: string }) {
  const formatMessage = useFormatMessage();
  const { fixed, open } = useWords(voice.store);
  const caret = useRef<HTMLSpanElement>(null);
  const before = text.slice(0, voice.at.end);
  const after = text.slice(voice.at.end);
  useEffect(() => {
    caret.current?.scrollIntoView({ block: "nearest" });
  }, [fixed, open]);
  const gap = fixed !== "" && open !== "" ? " " : "";
  return (
    <div className="voice-text px-3 py-2 text-body leading-relaxed" data-testid={testId}>
      <p role="status" className="sr-only">
        {formatMessage(voice.phase === "settling" ? "dictation.settling.status" : "dictation.hearing.status")}
      </p>
      {before}
      {fixed + open === "" ? "" : spaceBeforeHeard(before)}
      {fixed}
      {gap}
      {open !== "" && (
        <span className="text-ink-muted" data-voice-open="">
          {open}
        </span>
      )}
      <span ref={caret} aria-hidden="true" className="voice-caret" />
      {fixed + open === "" ? "" : spaceAfterHeard(after)}
      {text === "" && fixed + open === "" && (
        <span aria-hidden="true" className="text-ink-muted">
          {formatMessage("dictation.hearing.status")}
        </span>
      )}
      {after}
    </div>
  );
}

function Row({ voice, testId }: { voice: Dictation; testId: string }) {
  const formatMessage = useFormatMessage();
  const { sec } = useWords(voice.store);
  const done = useRef<HTMLButtonElement>(null);
  const drop = useRef<HTMLButtonElement>(null);
  const settling = voice.phase === "settling";
  const keys = useRef(voice);
  useEffect(() => {
    keys.current = voice;
  });
  // WebKit은 누른 단추에 초점을 주지 않는다. 글 칸이 물러났으니 초점은 「끝」에 선다.
  useEffect(() => done.current?.focus({ preventScroll: true }), []);
  // Enter는 「끝」이고 Esc는 버리기다. 초점이 입력 카드를 떠난 사이(대화를 눌러 읽는 중)에는 다른 것의 키를 빼앗지 않는다.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const card = done.current?.closest("[data-composer-frame]");
      const target = event.target as Node | null;
      if (target !== document.body && !card?.contains(target)) return;
      if (event.key === "Escape") keys.current.cancel();
      else if (event.key === "Enter" && target !== drop.current) keys.current.finish();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
  return (
    <div className="motion-fast-enter flex items-center gap-2 pb-2 pl-1 pr-2" data-testid={testId}>
      <IconButton ref={drop} type="button" label={formatMessage("dictation.hearing.cancel")} className="tap-target shrink-0" onClick={voice.cancel} data-testid={`${testId}-cancel`}>
        <X aria-hidden="true" />
      </IconButton>
      <Wave store={voice.store} still={settling} />
      <time className="shrink-0 text-label text-ink-muted" data-numeric="" aria-label={formatMessage("dictation.hearing.time")}>
        {`${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`}
      </time>
      <Tooltip label={formatMessage("dictation.hearing.doneHint")} side="top">
        <Button
          ref={done}
          type="button"
          size="sm"
          variant="secondary"
          className="shrink-0 px-3"
          aria-disabled={settling || undefined}
          aria-busy={settling || undefined}
          onClick={voice.finish}
          data-testid={`${testId}-done`}
        >
          {settling ? <Loader2 aria-hidden="true" className="spinner-busy" /> : <Check aria-hidden="true" />}
          {formatMessage("dictation.hearing.done")}
        </Button>
      </Tooltip>
    </div>
  );
}

const BAR = 2;
const PITCH = 4;
/** 막대 하나가 맡는 시간. */
const SLOT_MS = 80;

/** 소리 크기의 지난 몇 초. 앱이 준 열 단계만 그린다: 조용하면 점, 말하면 막대다. 움직임을 줄이면 지금 크기 하나만 천천히 바뀐다. */
function Wave({ store, still }: { store: VoiceStore; still: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const past = useRef<number[]>([]);
  useEffect(() => {
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    const draw = () => {
      const node = canvas.current;
      const pen = node?.getContext?.("2d");
      if (!node || !pen || node.clientWidth === 0) return;
      const ratio = window.devicePixelRatio || 1;
      const [width, height] = [node.clientWidth, node.clientHeight];
      if (node.width !== Math.round(width * ratio)) node.width = Math.round(width * ratio);
      if (node.height !== Math.round(height * ratio)) node.height = Math.round(height * ratio);
      const count = Math.floor(width / PITCH);
      if (!still) past.current = [...past.current, store.get().level].slice(-count);
      pen.setTransform(ratio, 0, 0, ratio, 0, 0);
      pen.clearRect(0, 0, width, height);
      pen.fillStyle = getComputedStyle(node).color;
      pen.globalAlpha = still ? 0.35 : 0.9;
      const quiet = count - past.current.length;
      for (let i = 0; i < count; i += 1) {
        const level = calm ? (past.current.at(-1) ?? 0) : (past.current[i - quiet] ?? 0);
        const tall = Math.max(BAR, (level / 9) * height);
        pen.beginPath();
        pen.roundRect(i * PITCH, (height - tall) / 2, BAR, tall, BAR / 2);
        pen.fill();
      }
    };
    draw();
    if (still) return;
    const timer = window.setInterval(draw, calm ? SLOT_MS * 8 : SLOT_MS);
    return () => window.clearInterval(timer);
  }, [store, still]);
  return <canvas ref={canvas} aria-hidden="true" className="voice-wave min-w-0 flex-1 text-agent" />;
}

function Near({ voice, testId }: { voice: Dictation; testId: string }) {
  const formatMessage = useFormatMessage();
  if (voice.near === null) return null;
  const { one, text } = voice.near;
  return (
    <div className="motion-fast-enter flex items-center gap-1 px-2 pb-2" data-testid={testId}>
      <Button type="button" size="sm" variant="secondary" className="min-w-0 px-3" onClick={voice.replaceNear}>
        {one.member ? <MemberAvatar member={one.member} size="xs" /> : <Hash aria-hidden="true" />}
        <span className="truncate">{formatMessage("dictation.near.replace", { name: text })}</span>
      </Button>
      <IconButton type="button" size="sm" label={formatMessage("dictation.near.keep")} className="tap-target shrink-0 text-ink-muted" onClick={voice.keepNear}>
        <X aria-hidden="true" />
      </IconButton>
    </div>
  );
}
