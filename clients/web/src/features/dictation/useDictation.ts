import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { clampSelection, insertHeard, type DraftSelection } from "@momo/core/features/dictation/insert";
import { nearName, type NearName } from "@momo/core/features/dictation/names";
import { BEFORE_RELAUNCH_EVENT } from "@/features/updates/relaunchFlush";
import { useOptionalHuddleSession } from "@/features/huddles/huddleSession";
import { useLocaleService } from "@/i18n/useLocaleService";
import { isMacDesktop } from "@/lib/tauri";
import { VoiceParts } from "./LazyVoiceParts";
import { NO_WORDS, createVoiceStore, voiceHolder, type VoiceName, type VoiceNotice, type VoiceStore } from "./voice";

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
/** 앱이 마지막 글을 주지 않을 때 기다리는 끝. 그때는 확정된 글까지만 둔다. */
const LAST_WORDS_MS = 15_000;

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
  done: boolean;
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
    if (!on || blocked || phase !== "idle" || run.current !== null) return;
    setNear(null);
    if (inCall) {
      setNotice("call");
      return;
    }
    if (!voiceHolder.take(me)) return;
    const mine: Run = { id: null, at, getting: false, done: false };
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
    void (async () => {
      const [bridge] = await Promise.all([import("@/lib/tauriDictation"), VoiceParts.preload()]);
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
        if (started.kind === "listening") void bridge.dropDictation("talk");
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
    })().catch(() => stop("noMicrophone"));
  };
  const finishedAt = useRef(0);

  const finish = () => {
    const mine = run.current;
    if (mine === null || mine.id === null || phase !== "hearing") return;
    const id = mine.id;
    finishedAt.current = Date.now();
    setPhase("settling");
    void import("@/lib/tauriDictation").then((bridge) => bridge.finishDictation(id)).catch(() => undefined);
    later(LAST_WORDS_MS, () => settle(mine, store.get().fixed));
  };

  /** 이번 말만 버린다. 초안은 바뀐 적이 없다. */
  const cancel = () => {
    const mine = run.current;
    if (mine === null) return;
    run.current = null;
    voiceHolder.release(me);
    void import("@/lib/tauriDictation").then((bridge) => bridge.dropDictation("talk")).catch(() => undefined);
    if (phase === "hearing" || phase === "settling") caret.current = mine.at;
    setPhase("idle");
  };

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

  // 통화가 시작되거나 칸이 막히면 들은 데까지 끝맺는다: 마이크는 바로 닫힌다.
  const finishNow = useRef(finish);
  finishNow.current = finish;
  useEffect(() => {
    if (phase === "hearing" && (inCall || blocked)) finishNow.current();
  }, [phase, inCall, blocked]);
  useEffect(() => {
    if (notice === "call" && !inCall) setNotice(null);
  }, [notice, inCall]);

  // 이 자리를 떠난다. 입력창의 정리(초안 저장)가 이어서 불리므로 그 전에 남긴다.
  const leave = useRef(() => {});
  leave.current = () => {
    const mine = run.current;
    timers.current.forEach((id) => window.clearTimeout(id));
    timers.current.clear();
    if (mine === null || mine.getting) return;
    run.current = null;
    voiceHolder.release(me);
    void import("@/lib/tauriDictation").then((bridge) => bridge.dropDictation("talk")).catch(() => undefined);
    const put = mine.id === null ? null : insertHeard(latest.current.readText(), mine.at, store.get().fixed);
    if (put !== null) latest.current.keep(put.value);
  };
  useEffect(() => {
    if (!on) return;
    const go = () => leave.current();
    window.addEventListener("pagehide", go);
    window.addEventListener(BEFORE_RELAUNCH_EVENT, go);
    return () => {
      window.removeEventListener("pagehide", go);
      window.removeEventListener(BEFORE_RELAUNCH_EVENT, go);
      go();
      setPhase("idle");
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
