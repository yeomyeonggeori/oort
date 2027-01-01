import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { clampSelection, insertHeard, type DraftSelection } from "@momo/core/features/dictation/insert";
import { nearName, type NearName } from "@momo/core/features/dictation/names";
import { BEFORE_RELAUNCH_EVENT } from "@/features/updates/relaunchFlush";
import { useOptionalHuddleSession } from "@/features/huddles/huddleSession";
import { useLocaleService } from "@/i18n/useLocaleService";
import { isMacDesktop } from "@/lib/tauri";
import { VoiceParts } from "./LazyVoiceParts";
import { NO_WORDS, answered, closeTalk, createVoiceStore, voiceHolder, voiceMic, type VoiceName, type VoiceNotice, type VoiceStore } from "./voice";

// =============================================================================
// 입력창에서 말로 쓰기 (#8098, ADR-0232 D4 마이크 · 증보 2의 1 · 5 · 7 · 8). 맥 앱에서만 선다.
//
// **듣는 동안 초안은 한 글자도 바뀌지 않는다.** 들은 글은 글 칸 자리에 따로 그려지고(`VoiceText`), 끝난 뒤 커서 자리에 한 번 들어간다. 그래서
// Esc는 되돌릴 것이 없고, 초안 저장 · 링크 미리보기 · 「작성 중」은 아직 바뀔 수 있는 글을 보지 못한다. 대화를 옮기거나 입력창이 내려가면
// 마이크를 닫고 확정된 글까지만 떠나는 대화의 초안에 넣는다.
//
// 이 훅은 보내지 않는다. `holding`인 동안 두 입력창의 보내기가 막힌다: 듣는 동안, 끝맺는 동안, 글이 들어온 뒤 400ms(끝내려고 두 번 누른
// Enter가 아직 읽지 않은 글을 보내지 않게).
// =============================================================================

/** 「끝」 뒤, 그리고 글이 들어온 뒤 보내기가 쉬는 시간(D4). */
export const SEND_HOLD_MS = 400;
/** 앱이 마지막 글을 주지 않을 때 기다리는 끝. 그때는 마이크를 닫고 확정된 글까지만 둔다. */
const LAST_WORDS_MS = 15_000;
/** 시작하는 중에 그만두면 앱의 답을 이만큼까지 기다린다. 맥의 허락 창이 떠 있으면 답이 오지 않는다(그 시작은 앱이 이미 버렸다). */
const START_ANSWER_MS = 1_000;

/** 누르고 있는 Esc가 돌아온 글 칸에서 다른 것까지 닫지 않게, 손을 뗄 때까지 되풀이를 막는다. */
function swallowRepeat(key: string) {
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== key) return;
    if (event.type === "keydown" && event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKey, true);
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
}

type Phase = "idle" | "starting" | "hearing" | "settling";

interface Near extends NearName<VoiceName> {
  /** 이번에 말한 글의 자리. 다음 이름도 이 안에서만 찾는다. */
  range: { from: number; to: number };
}

interface Run {
  id: number | null;
  /** 말한 글이 들어갈 자리. */
  at: DraftSelection;
  /** 받는 중이다: 듣지 않고, 글을 쓰고 보낼 수 있다. */
  getting: boolean;
  /** 「끝」을 눌렀다. */
  ending: boolean;
  /** 마지막 글이 왔다. */
  done: boolean;
  /** 시작을 청한 일. 그사이 그만두었으면 늦게 열린 마이크를 닫는 데까지다. */
  opened: Promise<void>;
}

export interface Dictation {
  /** 맥 앱인가. 아니면 마이크도, 아래 어느 것도 서지 않는다. */
  on: boolean;
  phase: Phase;
  /** 들은 글이 글 칸 자리에 서 있다(듣는 중 · 끝맺는 중). */
  live: boolean;
  /** 지금은 보내지 않는다. */
  holding: boolean;
  /** 다른 입력창이 듣거나 받고 있다. */
  taken: boolean;
  notice: VoiceNotice | null;
  near: Near | null;
  store: VoiceStore;
  at: DraftSelection;
  press(settings?: boolean): void;
  finish(): void;
  cancel(): void;
  closeNotice(): void;
  replaceNear(): void;
  keepNear(): void;
}

export function useDictation({
  scope,
  inputRef,
  text,
  readText,
  replace,
  keep,
  onStart,
  names,
  blocked = false,
  locked = false,
}: {
  /** 이 초안의 자리(계정 칸 · 공간 · 대화 · 스레드). 바뀌면 듣던 것을 앞 자리에서 끝낸다. */
  scope: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  text: string;
  readText: () => string;
  /** 입력과 같은 길로 초안을 바꾼다. */
  replace: (value: string, caret: number) => void;
  /** 떠나는 자리의 초안에 남긴다. 이 훅은 입력창이 초안을 저장하는 정리보다 먼저 불린다. */
  keep: (value: string) => void;
  /** 글 칸이 물러난다: 글 칸에 매달려 열린 것을 닫는다. */
  onStart: () => void;
  names: () => VoiceName[];
  /** 글을 쓸 수 없는 동안(보내는 중 · 잠긴 대화). */
  blocked?: boolean;
  /** 이 대화에 글을 쓸 수 없게 됐다: 입력창이 통째로 물러나므로 듣던 것을 그 자리에서 그만둔다. */
  locked?: boolean;
}): Dictation {
  const [on] = useState(isMacDesktop);
  const [me] = useState(() => Symbol("voice"));
  const [store] = useState(createVoiceStore);
  const [phase, setPhase] = useState<Phase>("idle");
  const [cooling, setCooling] = useState(false);
  const [notice, setNotice] = useState<VoiceNotice | null>(null);
  const [near, setNear] = useState<Near | null>(null);
  const [at, setAt] = useState<DraftSelection>({ start: 0, end: 0 });
  const holder = useSyncExternalStore(voiceHolder.subscribe, voiceHolder.get, voiceHolder.get);
  const locale = useLocaleService();
  const inCall = useOptionalHuddleSession()?.session != null;

  const run = useRef<Run | null>(null);
  const kept = useRef(new Set<string>());
  const caret = useRef<DraftSelection | null>(null);
  const timers = useRef(new Set<number>());
  const latest = useRef({ readText, replace, keep, onStart, names });
  latest.current = { readText, replace, keep, onStart, names };

  const later = (ms: number, then: () => void) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id);
      then();
    }, ms);
    timers.current.add(id);
  };

  const suggest = (value: string, range: { from: number; to: number }) => {
    const found = nearName(value, range, latest.current.names(), kept.current);
    setNear(found === null ? null : { ...found, range });
  };

  /** 듣기가 끝났다. 들은 것을 한 번 넣고 커서를 그 뒤에 둔다. */
  const settle = (mine: Run, heard: string) => {
    if (run.current !== mine) return;
    run.current = null;
    voiceHolder.release(me);
    const value = latest.current.readText();
    const put = insertHeard(value, mine.at, heard);
    const back = clampSelection(value, mine.at);
    caret.current = put === null ? back : { start: put.caret, end: put.caret };
    setPhase("idle");
    if (put === null) return;
    setCooling(true);
    later(SEND_HOLD_MS, () => setCooling(false));
    latest.current.replace(put.value, put.caret);
    kept.current.clear();
    suggest(put.value, { from: put.from, to: put.to });
  };

  const press = (settings = false) => {
    if (!on || blocked || locked || phase !== "idle" || run.current !== null) return;
    setNear(null);
    if (inCall) {
      setNotice("call");
      return;
    }
    if (!voiceHolder.take(me, () => letGo.current())) return;
    const mine: Run = { id: null, at, getting: false, ending: false, done: false, opened: Promise.resolve() };
    run.current = mine;
    finishedAt.current = 0;
    store.set(NO_WORDS);
    setPhase("starting");
    const stop = (next: VoiceNotice | null) => {
      if (run.current !== mine) return;
      run.current = null;
      voiceHolder.release(me);
      setPhase("idle");
      setNotice(next);
    };
    mine.opened = (async () => {
      const [bridge] = await Promise.all([import("@/lib/tauriDictation"), VoiceParts.preload()]);
      // 앞의 마이크가 닫힌 뒤에 연다.
      await voiceMic.closed();
      if (run.current !== mine) return;
      const started = await bridge.startDictation(locale.context.messageLocale.split("-")[0], settings, (told) => {
        if (run.current !== mine || mine.done) return;
        if (told.kind === "heard") store.set(told);
        else if (told.kind === "getting") store.set({ got: told.got, total: told.total });
        else if (told.kind === "got") stop("ready");
        else if (told.kind === "halted") stop("halted");
        else {
          // 마지막 글은 한 번만 받는다. 「끝」을 누르고 400ms가 안 됐으면 그만큼 기다린다.
          mine.done = true;
          store.set({ fixed: told.text, open: "" });
          setPhase("settling");
          later(Math.max(0, finishedAt.current + SEND_HOLD_MS - Date.now()), () => settle(mine, told.text));
        }
      });
      if (run.current !== mine) {
        // 허락 창이나 여는 동안 그만두었다.
        if (started.kind === "listening") await closeTalk();
        return;
      }
      if (started.kind === "listening") {
        mine.id = started.id;
        const input = inputRef.current;
        const end = latest.current.readText().length;
        mine.at = { start: input?.selectionStart ?? end, end: input?.selectionEnd ?? end };
        setAt(mine.at);
        setNotice(null);
        latest.current.onStart();
        setPhase(mine.done ? "settling" : "hearing");
      } else if (started.kind === "getting") {
        mine.getting = true;
        store.set({ total: started.total });
        setPhase("idle");
        setNotice("getting");
      } else {
        stop(started.kind === "cancelled" ? null : started.kind === "noLanguage" ? "language" : started.kind);
      }
    })().catch(async () => {
      await closeTalk();
      stop("noMicrophone");
    });
  };
  const finishedAt = useRef(0);

  /** 마이크를 닫고, 마지막 글이 오지 않았으면 확정된 글까지만 둔다. */
  const giveUp = async (mine: Run) => {
    if (run.current !== mine || mine.done) return;
    await closeTalk();
    if (!mine.done) settle(mine, store.get().fixed);
  };

  const finish = () => {
    const mine = run.current;
    if (mine === null || mine.id === null || mine.ending || mine.done) return;
    const id = mine.id;
    mine.ending = true;
    finishedAt.current = Date.now();
    setPhase("settling");
    voiceMic.closing(
      (async () => {
        const bridge = await import("@/lib/tauriDictation");
        // 앱이 닫았다고 답하지 않으면 화면만 끝내지 않는다.
        if (!(await answered(bridge.finishDictation(id)))) await giveUp(mine);
      })()
    );
    later(LAST_WORDS_MS, () => void giveUp(mine));
  };

  /** 이번 말만 버린다. 초안은 바뀐 적이 없다. */
  const cancel = () => {
    const mine = run.current;
    if (mine === null || mine.getting) return;
    run.current = null;
    voiceHolder.release(me);
    void closeTalk();
    if (mine.id === null) voiceMic.closing(Promise.race([mine.opened, new Promise((resolve) => window.setTimeout(resolve, START_ANSWER_MS))]));
    else caret.current = mine.at;
    setPhase("idle");
  };
  // 통화가 마이크를 켜려 한다: 들은 데까지 끝맺고, 아직 열리지 않았으면 그만둔다.
  const letGo = useRef(() => {});
  letGo.current = () => (run.current?.id == null ? cancel() : finish());

  const closeNotice = () => {
    if (notice === "getting") {
      run.current = null;
      voiceHolder.release(me);
      void import("@/lib/tauriDictation").then((bridge) => bridge.dropDictation("download")).catch(() => undefined);
    }
    setNotice(null);
    inputRef.current?.focus();
  };

  // 글 칸이 다시 선 뒤 커서를 돌려준다.
  useLayoutEffect(() => {
    if (phase !== "idle" || caret.current === null) return;
    const { start, end } = caret.current;
    caret.current = null;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.setSelectionRange(start, end);
  }, [phase, text, inputRef]);

  // 들은 글은 끝난 뒤 남지 않는다: 어떻게 끝났든 여기를 지난다. 받은 바이트는 「멈췄어요」가 아직 말한다.
  useLayoutEffect(() => {
    const { got, total } = store.get();
    if (phase === "idle") store.set({ ...NO_WORDS, got, total });
  }, [phase, store]);

  // 통화가 시작되거나 칸이 막히면 들은 데까지 끝맺는다: 마이크는 바로 닫힌다.
  useEffect(() => {
    if ((phase === "starting" || phase === "hearing") && (inCall || blocked)) letGo.current();
  }, [phase, inCall, blocked]);

  // 마이크를 누른 때부터 글이 들어올 때까지 Esc는 어디에 초점이 있든 버리기다: 듣는 줄이 아직 없거나 사라졌어도 마이크를 닫을 수 있어야 한다.
  // Enter는 「끝」인데, 초점이 입력 카드를 떠난 사이에는 다른 것의 키를 빼앗지 않는다.
  const keys = useRef({ finish, cancel });
  keys.current = { finish, cancel };
  useEffect(() => {
    if (phase === "idle") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        swallowRepeat("Escape");
        keys.current.cancel();
      } else if (event.key === "Enter" && phase !== "starting") {
        const target = event.target as HTMLElement | null;
        const card = inputRef.current?.closest("[data-composer-frame]");
        if (target !== document.body && !card?.contains(target)) return;
        if (target?.closest("[data-voice-cancel]")) return;
        if (!event.repeat) keys.current.finish();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [phase, inputRef]);
  useEffect(() => {
    if (notice === "call" && !inCall) setNotice(null);
  }, [notice, inCall]);

  // 이 자리를 떠난다. 입력창의 정리(초안 저장)가 이어서 불리므로 그 전에 남긴다.
  const leave = useRef((_keep: (value: string, caret: number) => void) => {});
  leave.current = (keep) => {
    const mine = run.current;
    if (mine === null || mine.getting) return;
    const { fixed } = store.get();
    cancel();
    caret.current = null;
    const put = mine.id === null ? null : insertHeard(latest.current.readText(), mine.at, fixed);
    if (put !== null) keep(put.value, put.caret);
  };
  // 칸이 잠겼다. 대화는 그대로라 보이는 초안에 바로 남긴다.
  useEffect(() => {
    if (locked && phase !== "idle") leave.current(latest.current.replace);
  }, [locked, phase]);
  useEffect(() => {
    if (!on) return;
    const go = () => {
      timers.current.forEach((id) => window.clearTimeout(id));
      timers.current.clear();
      leave.current((value) => latest.current.keep(value));
    };
    window.addEventListener("pagehide", go);
    window.addEventListener(BEFORE_RELAUNCH_EVENT, go);
    return () => {
      window.removeEventListener("pagehide", go);
      window.removeEventListener(BEFORE_RELAUNCH_EVENT, go);
      go();
      setCooling(false);
      setNear(null);
    };
  }, [on, scope]);
  // 입력창이 내려가도 받기는 앱이 이어서 한다. 기다리던 이 입력창만 손을 뗀다.
  useEffect(
    () => () => {
      run.current = null;
      voiceHolder.release(me);
    },
    [me]
  );

  // 사람이 그 낱말을 고쳤으면 권할 것이 없다.
  const standing = near !== null && text.slice(near.from, near.to) === near.heard ? near : null;

  const replaceNear = () => {
    if (standing === null) return;
    const value = text.slice(0, standing.from) + standing.text + text.slice(standing.to);
    const end = standing.from + standing.text.length;
    latest.current.replace(value, end);
    caret.current = { start: end, end };
    suggest(value, { from: standing.range.from, to: standing.range.to + standing.text.length - standing.heard.length });
  };
  const keepNear = () => {
    if (standing === null) return;
    kept.current.add(standing.heard);
    suggest(text, standing.range);
    inputRef.current?.focus();
  };

  const live = phase === "hearing" || phase === "settling";
  return {
    on,
    phase,
    live,
    holding: live || cooling,
    taken: holder !== null && holder !== me,
    notice,
    near: phase === "idle" ? standing : null,
    store,
    at,
    press,
    finish,
    cancel,
    closeNotice,
    replaceNear,
    keepNear,
  };
}
