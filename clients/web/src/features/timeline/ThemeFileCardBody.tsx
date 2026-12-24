import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { THEME_FILE_MAX_BYTES, themeFileOverrideCount } from "@momo/core/design/themeFile";
import { formatTryOnRemaining, tryOnRemainingMs } from "@momo/core/design/themeTryOn";
import type { Mode } from "@momo/core/design/themes";
import type { UserThemeOrigin } from "@momo/core/design/userTheme";
import { fetchAttachmentContent } from "@momo/core/lib/api";
import { currentAccountKey } from "@/app/queryClient";
import { useAppearance, useSystemScheme } from "@/design/theme";
import {
  endThemeTryOn,
  startThemeTryOn,
  undoLastAppliedTheme,
  useAppliedUndo,
  useThemeTryOn,
} from "@/design/themeTryOn";
import { baseModes, deriveUserThemeMode, userPaintFor } from "@/design/themes/derived";
import { paintElement } from "@/design/themes/paint";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { subscribeAccountErased } from "@/lib/session";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ImportDialog, baseLabel, inspectThemeText, type ImportState } from "@/features/settings/appearance/ThisSettingBody";
import { THEME_CARD_CLASS, THEME_CARD_SWATCH_CLASS, ThemeFileCardFrame, type ThemeFileCardProps } from "./ThemeFileCard";

// =============================================================================
// 대화 안 세팅 카드의 몸통 (#6244, 지연 청크). 시안 20 S4 「같은 카드」 · S5 「바꾼 뒤」(입어 보기는 #6245 몫이라 없다).
//
// 1. **받기.** 메타데이터 크기는 후보를 고를 때 이미 봤다(8,192바이트 이하만 여기 온다). 기존 첨부 읽기 프록시로 한 번 받고, 받은 Blob의
//    실제 크기를 **글자로 풀기 전에** 다시 본다. 받은 텍스트는 계정마다 따로(`content.ts`와 같은 열쇠) 기억해 스크롤로 다시 그려도 다시 받지
//    않는다.
// 2. **판정.** 설정의 가져오기 창과 같은 `inspectThemeText`(→ 코어 `judgeThemeFileText`)다. 지면 평범한 파일 줄이다(채널에 거절 문장 0).
//    남이 건넨 카드라 내 글자 크기를 지킨다(`keepFontSize`).
// 3. **견본.** 사진이 아니다: 판정을 지난 모양을 이 기기의 파생 엔진에 넣어 나온 색만 칠한 작은 대화 한 장이다(C10-22 2: 사이드바 띠 ·
//    말풍선 둘 · 주 단추 · 바닥). 파일의 글자가 CSS · 주소로 가는 길은 없다(엔진이 낸 `#RRGGBB`만 변수가 된다). 배경 칸은 그리지 않는다.
// 4. **단추.** 「적용」과 ⋯ › 「내 테마에 저장」은 앞 칸(#6243)의 가져오기 확인 창을 연다 — 카드에서 바로 적용 · 저장하지 않는다. 창을 여는
//    순간 같은 판정을 다시 거친다. 내가 보낸 카드는 「내가 건넨 세팅」이고 단추가 없다. 반출이 막힌 채널은 단추 0개와 까닭 한 줄이다.
// =============================================================================

const RESULT_MS = 1600;

type Fetched = { text: string; bytes: number } | null;
/** 받지 못함(오프라인 · 서버 오류): 이번 그리기만 파일 줄이고 기억하지 않는다 — 다시 보이면 다시 받는다. */
const FAILED = Symbol("failed");

const fetched = new Map<string, Fetched>();
const inflight = new Map<string, Promise<Fetched>>();

// 칸이 비워지면(로그아웃) 그 계정의 기억과 진행 중 읽기를 함께 놓는다. 놓은 읽기의 답은 늦게 와도 기억에 남지 않는다(아래 `useThemeText`).
subscribeAccountErased(({ slot, generation }) => {
  const prefix = `${slot}:${generation}|`;
  for (const key of [...fetched.keys()]) if (key.startsWith(prefix)) fetched.delete(key);
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key);
});

async function loadThemeText(workspaceId: string, channelId: string, attachmentId: string): Promise<Fetched | typeof FAILED> {
  let blob: Blob;
  try {
    blob = await fetchAttachmentContent(workspaceId, channelId, attachmentId);
  } catch {
    return FAILED;
  }
  // 메타데이터가 거짓이어도 실제 크기로 한 번 더 막는다: 상한을 넘으면 글자로 풀지 않는다.
  if (blob.size > THEME_FILE_MAX_BYTES) return null;
  try {
    return { text: await blob.text(), bytes: blob.size };
  } catch {
    return FAILED;
  }
}

function useThemeText(workspaceId: string, channelId: string, attachmentId: string): Fetched | "loading" {
  const key = `${currentAccountKey()}|${attachmentId}`;
  const [state, setState] = useState<Fetched | "loading">(() => (fetched.has(key) ? (fetched.get(key) ?? null) : "loading"));
  useEffect(() => {
    if (fetched.has(key)) {
      setState(fetched.get(key) ?? null);
      return;
    }
    let live = true;
    setState("loading");
    let request = inflight.get(key);
    if (request === undefined) {
      const mine: Promise<Fetched> = loadThemeText(workspaceId, channelId, attachmentId).then((result) => {
        // 그사이 칸이 비워졌으면(진행 중 읽기에서 빠짐) 이 답은 기억하지 않는다.
        const current = inflight.get(key) === mine;
        if (current) inflight.delete(key);
        if (result === FAILED) return null;
        if (current) fetched.set(key, result);
        return result;
      });
      request = mine;
      inflight.set(key, request);
    }
    void request.then((result) => {
      if (live) setState(result);
    });
    return () => {
      live = false;
    };
  }, [key, workspaceId, channelId, attachmentId]);
  return state;
}

/**
 * 견본: 판정을 지난 모양의 한 모드(지금 보는 색 모드, 바탕에 없으면 있는 모드)를 엔진으로 파생해 작은 대화 한 장을 칠한다 — 바닥(바닥
 * 정지점 셋) · 사이드바 띠 · 남의 말풍선(면) · 내 말풍선(신호) · 주 단추(잉크, ADR-0189). 띠는 같은 바닥 그라데이션에 띠 한 색을 세 정지점
 * 모두로 칠해 세운다(띠가 없는 테마는 바닥 그대로). 띠 색은 판정(`judgeThemeFileText`의 `bands`)이 낸 파생 색이다. 세울 수 없으면 `null`.
 */
function Swatch({ state }: { state: Extract<ImportState, { kind: "ready" }> }) {
  const appearance = useAppearance();
  const system = useSystemScheme();
  const wanted: Mode = appearance.scheme === "light" || appearance.scheme === "dark" ? appearance.scheme : system;
  const theme = state.plan.theme;
  const modes = useMemo(() => baseModes(theme.base), [theme.base]);
  const mode = modes.includes(wanted) ? wanted : modes[0];
  const result = useMemo(() => (mode === undefined ? null : deriveUserThemeMode(theme, mode)), [theme, mode]);
  const paint = useMemo(() => (result === null ? null : userPaintFor(result)), [result]);
  // 띠는 판정이 낸 파생 색이다(띠만 든 파일은 저장할 테마에 띠가 없어 `plan.theme`만으로는 빠진다).
  const band = mode === undefined ? null : (state.bands[mode] ?? null);
  const node = useRef<HTMLSpanElement>(null);
  const bandNode = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (node.current && paint) paintElement(node.current, paint);
    if (bandNode.current && band !== null) paintElement(bandNode.current, { "--canvas-top": band, "--canvas-mid": band, "--canvas-bottom": band });
  }, [paint, band]);
  if (mode === undefined || paint === null) return null;
  return (
    <span className={THEME_CARD_SWATCH_CLASS} data-testid="theme-file-card-swatch">
      <span aria-hidden="true" className="theme-preview" data-tile-kind={mode}>
        <span ref={node} className="flex min-w-0 canvas-gradient" data-preview-mode={mode}>
          <span ref={bandNode} className="w-1/4 shrink-0 canvas-gradient" data-testid="theme-file-card-band" />
          <span className="flex min-w-0 flex-1 flex-col justify-center gap-1 p-2">
            <span className="h-2 w-3/5 rounded-full bg-surface" />
            <span className="h-2 w-1/2 self-end rounded-full bg-signal" />
            <span className="mt-1 h-2 w-1/3 self-end rounded-full bg-ink" />
          </span>
        </span>
      </span>
    </span>
  );
}

export default function ThemeFileCardBody({ workspaceId, channelId, attachment, authorName, sentAtMs, mine, exportBlocked, fallback }: ThemeFileCardProps) {
  const t = useFormatMessage();
  const fetchedText = useThemeText(workspaceId, channelId, attachment.id);
  const state = useMemo(
    () => (fetchedText === "loading" || fetchedText === null ? null : inspectThemeText(fetchedText.text, attachment.name, fetchedText.bytes, { keepFontSize: true })),
    [fetchedText, attachment.name]
  );
  const tryOn = useThemeTryOn();
  const appliedUndo = useAppliedUndo();
  const applyRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<{ mode: "apply" | "save"; state: ImportState; opener: HTMLElement | null } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sourceKey = `card:${attachment.id}`;
  const tryingThis = tryOn?.source.key === sourceKey;
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  useEffect(() => {
    if (!tryingThis) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [tryingThis]);

  if (fetchedText === "loading") return <ThemeFileCardFrame />;
  if (state === null || state.kind !== "ready") return <>{fallback}</>;

  const canUndoThis = appliedUndo?.sourceKey === sourceKey;
  const tryOnRemaining =
    tryingThis && tryOn !== null ? formatTryOnRemaining(tryOnRemainingMs(tryOn.expiresAtMs, nowMs)).text : "";
  const cardOrigin = (): UserThemeOrigin => ({
    kind: "received",
    from: authorName,
    receivedAtMs: sentAtMs ?? Date.now(),
  });

  const heading = mine ? t("attachments.themeCard.mine") : t("attachments.themeCard.from", { name: authorName });
  const overrides = themeFileOverrideCount(state.look.overrides);
  const base = baseLabel(state.look.base);
  const summary = overrides > 0 ? t("attachments.themeCard.summaryEdited", { base, count: overrides }) : t("attachments.themeCard.summary", { base });
  const kb = Math.max(0.1, Math.round(state.bytes / 102.4) / 10);
  // 고친 색이 없거나 사이드바 색뿐인 세팅은 기본 제공 테마를 고르는 것이라 「내 테마」로 저장할 것이 없다(#6243의 적용과 같은 줄).
  const savable = themeFileOverrideCount(state.plan.theme.overrides) > 0;

  const open = (mode: "apply" | "save", opener: HTMLElement | null) => {
    if (fetchedText === null) return;
    // 창을 여는 순간 같은 판정을 다시 거친다(그 사이 바뀐 내 모양 위에서).
    setDialog({ mode, state: inspectThemeText(fetchedText.text, attachment.name, fetchedText.bytes, { keepFontSize: true }), opener });
  };
  const startTryOn = () => {
    if (fetchedText === null) return;
    const fresh = inspectThemeText(fetchedText.text, attachment.name, fetchedText.bytes, { keepFontSize: true });
    if (fresh.kind !== "ready") return;
    startThemeTryOn(fresh.plan, fresh.look.name, {
      key: sourceKey,
      text: fetchedText.text,
      fileName: attachment.name,
      bytes: fetchedText.bytes,
      keepFontSize: true,
      origin: cardOrigin(),
    });
  };
  const say = (text: string) => {
    setNotice(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setNotice(null), RESULT_MS);
  };

  return (
    <div role="group" aria-label={`${heading} · ${state.look.name}`} data-testid="theme-file-card" className={THEME_CARD_CLASS}>
      <span className="flex min-w-0 items-baseline justify-between gap-2 text-meta text-ink-muted">
        <span className="min-w-0 truncate font-semibold" data-testid="theme-file-card-heading">
          {heading}
        </span>
        <span className="shrink-0" data-numeric="">
          {t("attachments.themeCard.size", { kb })}
        </span>
      </span>
      <span className="flex min-w-0 items-center gap-3">
        <Swatch state={state} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="min-w-0 truncate text-body font-semibold text-ink" data-testid="theme-file-card-name">
            {state.look.name}
          </span>
          <span className="min-w-0 truncate text-meta text-ink-muted">{summary}</span>
        </span>
      </span>
      <ButtonRow as="span" className="min-h-control min-w-0" data-testid="theme-file-card-actions">
        {mine ? (
          <span className="break-keep text-meta text-ink-muted">{t("attachments.themeCard.mineHint")}</span>
        ) : exportBlocked ? (
          <span className="break-keep text-meta text-ink-muted" data-testid="theme-file-card-blocked">
            {t("attachments.themeCard.blocked")}
          </span>
        ) : tryingThis ? (
          <>
            <Button ref={applyRef} type="button" size="sm" className="tap-target" onClick={() => open("apply", applyRef.current)} data-testid="theme-file-card-apply">
              {t("settings.thisSetting.apply")}
            </Button>
            <Button type="button" variant="secondary" size="sm" className="tap-target" onClick={() => endThemeTryOn()} data-testid="theme-file-card-revert">
              {t("settings.thisSetting.revert")}
            </Button>
          </>
        ) : (
          <>
            <Button type="button" size="sm" className="tap-target" onClick={startTryOn} data-testid="theme-file-card-try-on">
              {t("settings.thisSetting.tryOn")}
            </Button>
            <Button ref={applyRef} type="button" variant="secondary" size="sm" className="tap-target" onClick={() => open("apply", applyRef.current)} data-testid="theme-file-card-apply">
              {t("settings.thisSetting.apply")}
            </Button>
            {savable ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button ref={moreRef} type="button" variant="ghost" size="icon" className="tap-target" aria-label={t("attachments.themeCard.more")} data-testid="theme-file-card-more">
                    <MoreHorizontal aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={() => open("save", moreRef.current)} data-testid="theme-file-card-save">
                    {t("settings.thisSetting.saveToMine")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </>
        )}
      </ButtonRow>
      {!mine && !exportBlocked ? (
        <span className="flex min-w-0 flex-wrap items-center gap-2" data-testid="theme-file-card-footer">
          <span role="status" className="min-w-0 break-keep text-meta text-ink-muted" data-numeric={tryingThis ? "" : undefined} data-testid="theme-file-card-notice">
            {tryingThis
              ? t("attachments.themeCard.tryingOnFoot", { remaining: tryOnRemaining })
              : (notice ?? (canUndoThis ? t("attachments.themeCard.applied") : t("attachments.themeCard.thisDevice")))}
          </span>
          {!tryingThis && canUndoThis ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="tap-target"
              onClick={() => {
                if (undoLastAppliedTheme()) say(t("settings.thisSetting.reverted"));
              }}
              data-testid="theme-file-card-undo"
            >
              {t("settings.thisSetting.revert")}
            </Button>
          ) : null}
        </span>
      ) : null}
      {dialog ? (
        <ImportDialog
          state={dialog.state}
          mode={dialog.mode}
          origin={cardOrigin()}
          sourceKey={sourceKey}
          keepFontSize
          opener={dialog.opener}
          onClose={() => setDialog(null)}
          onApplied={() => say(t(dialog.mode === "save" ? "attachments.themeCard.saved" : "attachments.themeCard.applied"))}
        />
      ) : null}
    </div>
  );
}