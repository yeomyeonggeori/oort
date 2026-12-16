import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Hash, Lock } from "lucide-react";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogGroup,
  DialogHeader,
  restoreDialogOpenerFocus,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { cn } from "@/design/lib/cn";
import { PRIMARY_ACTION_SHORTCUT } from "@/app/keyboardShortcuts";
import {
  channelNameIssue,
  channelTopicIssue,
  channelTopicIssueMessage,
  type CreateChannelFailure,
  normalizeChannelName,
  normalizeChannelTopic,
} from "@momo/core/features/channels/model";
import type { MessageKey } from "@momo/core/i18n";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import {
  CreateChannelOpenContext,
  CreateChannelOpenStateContext,
  useCreateChannel,
} from "./useCreateChannel";
import {
  useOpenAddChannelMember,
  type AddChannelMemberTarget,
} from "./useAddChannelMember";
import { BlockedReason } from "@/features/common/BlockedReason";
import { ChannelNameField, useChannelNameField } from "./ChannelNameField";

// =============================================================================
// 채널 만들기 다이얼로그 (AX-1a / MOMO-614). The web sibling of
// MomoChannelCreationSheet: same fields, same rules, same words.
//
// What this ticket actually repairs is a dead end. 채널 만들기 used to send the
// reader to /settings, which has no such form, so the one action a new
// workspace offers ended nowhere. The form now lives where the action is
// offered, and on success the app lands IN the channel that was just made,
// because a channel you cannot see is not a channel you made.
//
// Validation is the server's own rule (model.ts), run before the request, and
// a server rejection lands beside the field it is about: "같은 이름의 채널이
// 이미 있습니다" belongs under the name box with the name still in it.
// =============================================================================

const FORM_ID = "create-channel-form";

const KINDS: {
  id: "public" | "private";
  labelKey: Extract<MessageKey, "channels.create.public" | "channels.create.private">;
  detailKey: Extract<
    MessageKey,
    "timeline.createChannel.publicDetail" | "timeline.createChannel.privateDetail"
  >;
  icon: ReactNode;
}[] = [
  {
    id: "public" as const,
    labelKey: "channels.create.public",
    // 공개 채널을 「찾아서 들어오는」 길은 아직 없다(둘러보기·스스로 참여 라우트가 없음, #5784). 그래서 이 줄은 지금
    // 동작 그대로 말한다: 소유자·관리자가 「멤버 추가」로 넣은 사람이 들어오고, 초대 링크로 새로 합류하는 사람은 그
    // 순간의 공개 채널에 자동으로 들어간다(서버 `join_public_channels`). 문장은 폰 「새 채널」 시트와 같은 사전 키다.
    detailKey: "timeline.createChannel.publicDetail",
    icon: <Hash className="size-4" />,
  },
  {
    id: "private" as const,
    labelKey: "channels.create.private",
    // 「초대」가 아니라 「추가」다 (#1573 예약 · #1584). 채널에 사람을 넣는 문은
    // 「멤버 추가」 다이얼로그 하나뿐이고, 「초대」는 워크스페이스에 새 사람을
    // 부르는 행위의 낱말로 예약돼 있다(`features/timeline/model.ts` 머리말).
    // 여기서 초대라고 말하면 읽는 사람은 이 제품에 없는 액션을 찾으러 간다.
    // 두 줄 모두 「추가」 가족이다: 공개도 지금은 누군가 추가해야 들어오고, 다른 점은 새로 합류하는 사람이다.
    detailKey: "timeline.createChannel.privateDetail",
    icon: <Lock className="size-4" />,
  },
];

/** 다이얼로그를 닫아도 남는 입력. 지운 적 없는 글은 지워지지 않는다. */
export interface ChannelDraft {
  kind: "public" | "private";
  name: string;
  topic: string;
}

const EMPTY_DRAFT: ChannelDraft = { kind: "public", name: "", topic: "" };

/**
 * Label, control, then one line under it that is either the hint or the error.
 *
 * The settings `Field` renders the same shape but does not wire `aria-invalid`
 * or `aria-describedby` onto the control, and a rejection that only exists as
 * red text below the box is a rejection a screen reader never hears. Here the
 * control is handed both ids, so the message is part of the field rather than
 * next to it.
 */
function DialogField({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string;
  htmlFor: string;
  hint: string;
  error: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={htmlFor} className="text-meta text-ink-muted">
        {label}
      </label>
      {children}
      {error ? (
        <p
          className="text-meta text-danger"
          role="alert"
          id={`${htmlFor}-error`}
          data-testid={`${htmlFor}-error`}
        >
          {error}
        </p>
      ) : (
        <p className="text-meta text-ink-muted" id={`${htmlFor}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

function CreateChannelPanel({
  open,
  draft,
  setDraft,
  onOpenChange,
  onCreated,
  opener,
}: {
  open: boolean;
  draft: ChannelDraft;
  setDraft: (next: ChannelDraft) => void;
  onOpenChange: (open: boolean) => void;
  /** 채널이 만들어졌다 — 이 다이얼로그를 닫고 「멤버 추가」로 넘긴다(#5784, 공개·비공개 모두). */
  onCreated: (target: AddChannelMemberTarget) => void;
  opener?: DialogFocusTarget | null;
}) {
  const { pending, failure, create, clearFailure } = useCreateChannel();
  const offline = useOffline();
  const formatMessage = useFormatMessage();
  // 「멤버 추가」로 넘겼는가. 넘긴 닫힘에서는 이 다이얼로그가 열었던 자리로 캐럿을 돌려주지 않는다 — 캐럿은 이어서 뜬
  // 「멤버 추가」 안에 있어야 하고, 그 창이 닫힐 때 같은 자리로 돌려준다(여는 자리를 넘겨받는다).
  const handedOff = useRef(false);

  const { kind, name, topic } = draft;
  const [attempted, setAttempted] = useState(false);
  // 실패 문장은 모두 사전 키로 화면 언어를 따른다(400·409·403·429·망·그 밖).
  const failureText = (f: CreateChannelFailure) => formatMessage(f.messageKey);
  const serverNameError = failure?.field === "name" ? failureText(failure) : null;
  const nameField = useChannelNameField({
    name,
    attempted,
    serverError: serverNameError,
    previewKey: "channels.nameRule.preview",
  });
  const thawName = nameField.thaw;
  // 이름 칸 아래 줄(안내 · 저장될 이름 · 거절)과 한글 조합 중 얼리기는 이름 바꾸기 창과 같은 칸 부품(`ChannelNameField`)의 일이다.
  const nameRef = useRef<HTMLInputElement>(null);
  const topicRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const formErrorRef = useRef<HTMLParagraphElement>(null);

  // 제출할 때만 단추가 두 줄로 갈리면 취소 단추가 한 줄 위로 밀린다 (#7571).
  // 같은 폭에서 두 상태 중 더 긴 쪽이 줄을 바꾸는지 재고, 그때만 처음부터 두 줄로 둔다.
  const cancelLabel = formatMessage("common.action.cancel");
  const createLabel = formatMessage("channels.create.title");
  const busyLabel = formatMessage("channels.create.creating");
  const [actionProbe, setActionProbe] = useState<HTMLDivElement | null>(null);
  const [stackActions, setStackActions] = useState(false);
  useLayoutEffect(() => {
    if (!actionProbe) return;
    const [cancel, primary] = actionProbe.children;
    const measure = () => setStackActions(cancel.getBoundingClientRect().top !== primary.getBoundingClientRect().top);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(actionProbe);
    return () => observer.disconnect();
  }, [actionProbe]);

  // 이 다이얼로그가 닫힌 적이 있는가 — 마지막 제출 이후로(#5058). 만드는 동안 알림 클릭이 착지하면 다이얼로그는 걷히고(Esc 와 바깥
  // 클릭을 막는 것은 Radix 의 입력이라 방송은 그 규칙을 지나지 않는다) 요청은 계속 간다. 늦은 응답이 알림이 세운 목적지를
  // 덮어쓰지 않게 이 값으로 이동을 가른다. 다시 열렸어도 「닫힌 적 있음」은 남는다 — 새로 연 다이얼로그를 이 요청이 닫지 않는다.
  const closedSinceSubmit = useRef(false);

  // Keep the panel mounted through close so Radix Presence can play the exit
  // (UX-R1a H-1). Reset attempt/rejection on open; the draft stays on the
  // provider, which is why this is not `{open && <Panel/>}`.
  useEffect(() => {
    if (!open) {
      closedSinceSubmit.current = true;
      return;
    }
    handedOff.current = false;
    setAttempted(false);
    thawName();
    clearFailure();
  }, [open, clearFailure, thawName]);

  const nameIssue = channelNameIssue(name);
  const topicIssue = channelTopicIssue(topic);

  const topicError =
    topicIssue !== null && (attempted || topic.trim() !== "")
      ? channelTopicIssueMessage(topicIssue)
      : null;
  const formError = failure && failure.field === null ? failureText(failure) : null;

  // 실패 문장은 스크롤 칸의 맨 아래에 선다. 작은 창(720×480)·큰 글자(200%)에서는 그 자리가 칸 밖이라 누른 뒤 아무 일도
  // 없는 것처럼 보였다(#5965). 문장이 설 때(같은 실패를 다시 받을 때도 새 `failure`다) 그 자리가 보이게 칸 안쪽만 옮긴다.
  useEffect(() => {
    if (formError) formErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [failure, formError]);

  // A rejection about the name is a request to change the name, so the caret
  // goes there. Editing clears the failure, so this fires once per rejection
  // and never fights the person for the cursor afterwards.
  useEffect(() => {
    if (failure?.field === "name") nameRef.current?.focus();
  }, [failure]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    // 제출은 얼린 줄을 녹인다. 한글이 아닌 조합이 진행 중이었으면 만들지 않는다: 얼린 줄이 말하던 이름과 칸 값으로 만들어질 이름이
    // 다를 수 있다. 녹은 줄이 칸 값을 말하고 단추가 풀리니, 다시 누르면 줄이 말하는 그 이름으로 만들어진다(⌘↵는 잠긴 단추를 거치지 않는다).
    nameField.thaw();
    if (nameField.frozen) return;
    setAttempted(true);
    if (pending || offline) return;
    if (nameIssue !== null || topicIssue !== null) {
      // Land the caret on the field that has to change, the same way the mac
      // sheet does, so the message and the cursor are in one place. The name
      // comes first when both are wrong, because it is the field the form
      // starts on and the only required one; a valid name with a 300자 주제
      // sends the caret to 주제, where the message actually is (R2 M1).
      const target = nameIssue !== null ? nameRef : topicRef;
      target.current?.focus();
      return;
    }
    const normalizedTopic = normalizeChannelTopic(topic);
    closedSinceSubmit.current = false;
    const created = await create(
      {
        kind,
        name: normalizeChannelName(name),
        topic: normalizedTopic === "" ? undefined : normalizedTopic,
      },
      { navigateIf: () => !closedSinceSubmit.current }
    );
    if (created) {
      // 만들어진 채널의 초안은 더 이상 초안이 아니다.
      setDraft(EMPTY_DRAFT);
      // 이미 걷힌 다이얼로그를 다시 닫지 않는다 — 닫기는 열었던 자리로 초점을 돌려주는데(`onOpenChange`), 그 사이 사람은 알림의 대화로
      // 가 있다. 같은 까닭으로 「멤버 추가」도 잇지 않는다: 알림이 세운 목적지 위에 창을 띄우지 않는다.
      if (closedSinceSubmit.current) return;
      // 채널은 만든 사람 한 명으로 시작하고(공개도 지금은 앞으로 워크스페이스에 들어오는 사람만 자동이다), 다른 사람은 누군가
      // 추가해야 들어온다. 만든 그 자리에서 「멤버 추가」를 이어서 연다 — 「나중에」로 건너뛸 수 있다(#5784, 공개·비공개 모두).
      handedOff.current = true;
      onCreated({
        id: created.id,
        name: created.name ?? normalizeChannelName(name),
        afterCreate: created.kind === "private" ? "private" : "public",
      });
    }
  }

  // Editing invalidates the answer the server gave about the old input, so the
  // rejection goes with it instead of hanging over a name that has changed.
  const onInput = useCallback(
    (key: "name" | "topic") => (event: React.ChangeEvent<HTMLInputElement>) => {
      setDraft({ ...draft, [key]: event.target.value });
      clearFailure();
    },
    [draft, setDraft, clearFailure]
  );

  return (
    <DialogContent
      opener={opener}
      data-testid="create-channel-dialog"
      onKeyDown={(event) => {
        // ⌘↵ = 다이얼로그 기본 액션 (R-1 5장). On the <form> this reached the
        // fields and nothing else: [취소]와 [채널 만들기]는 form 밖에서 form=
        // 속성으로만 묶여 있어 keydown이 폼까지 올라가지 않았다. 패널 루트에
        // 걸면 액션 행을 포함해 다이얼로그 어디서든 같은 키가 같은 일을 한다.
        if (PRIMARY_ACTION_SHORTCUT.matches(event)) {
          event.preventDefault();
          formRef.current?.requestSubmit();
        }
      }}
      onEscapeKeyDown={(event) => {
        if (pending) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (pending) event.preventDefault();
      }}
      onCloseAutoFocus={(event) => {
        // 「멤버 추가」로 넘긴 닫힘이면 열었던 자리로 캐럿을 끌어오지 않는다(위 `handedOff`).
        if (handedOff.current) event.preventDefault();
      }}
    >
      <DialogHeader
        icon={<Hash aria-hidden="true" />}
        title={createLabel}
        description={formatMessage("channels.create.description")}
      />

      <DialogBody>
        {/* 오프라인이면 만들 수 없다고 말하고 버튼을 잠근다 (R-1 5장). 생성은
            REST 한 번이고 그 경로에는 데드라인이 걸려 있어(lib/http) 끊긴 채로
            누르면 15초 뒤 실패가 돌아온다. "지금 만들 수 있다"고 약속했다가 그
            실패로 반박당하느니, 설정 화면과 같은 문장으로 같은 사실을 말한다. */}
        {offline && (
          <InlineBanner
            tone="neutral"
            separator={false}
            message={<BlockedReason frame="createChannelLater" />}
            testId="create-channel-offline"
          />
        )}

        <form
          id={FORM_ID}
          ref={formRef}
          onSubmit={submit}
          className="flex min-w-0 flex-col gap-4"
        >
          {/* 이름은 첫 입력 칸이고, 공개 범위·주제와 함께 세 항목을 차례로 둔다.
              열릴 때의 첫 초점은 공용 DialogFooter의 취소 단추다(Q7). */}
          <ChannelNameField
            id="create-channel-name"
            label={formatMessage("channels.create.nameLabel")}
            placeholder={formatMessage("channels.nameRule.placeholder")}
            value={name}
            onChange={onInput("name")}
            field={nameField}
            inputRef={nameRef}
            disabled={pending}
          />

          <DialogField
            label={formatMessage("channels.create.topicLabel")}
            htmlFor="create-channel-topic"
            hint={formatMessage("channels.create.topicHint")}
            error={topicError === null ? null : formatMessage(topicError.key, topicError.values as never)}
          >
            <Input
              id="create-channel-topic"
              ref={topicRef}
              name="topic"
              value={topic}
              onChange={onInput("topic")}
              placeholder={formatMessage("channels.create.topicPlaceholder")}
              autoComplete="off"
              disabled={pending}
              aria-invalid={topicError ? true : undefined}
              aria-describedby={
                topicError ? "create-channel-topic-error" : "create-channel-topic-hint"
              }
              data-testid="create-channel-topic"
            />
          </DialogField>

          <fieldset
            className="flex min-w-0 flex-col gap-2"
            disabled={pending}
            data-testid="create-channel-kind"
          >
            <legend className="text-meta font-semibold text-ink-muted">
              {formatMessage("channels.create.visibilityLabel")}
            </legend>
            {/* 바탕 묶음(M5-1): DialogGroup의 bg-sheet + divide-y 그릇 안에 두 선택지를 둔다. */}
            <DialogGroup>
              {KINDS.map((choice) => (
                <label
                  key={choice.id}
                  htmlFor={`create-channel-kind-${choice.id}`}
                  className={cn(
                    "flex min-w-0 cursor-pointer items-start gap-2 px-3 py-2",
                    kind === choice.id
                      ? "bg-accent-soft active:bg-surface-pressed"
                      : "hover:bg-surface-hover active:bg-surface-pressed"
                  )}
                >
                  <input
                    type="radio"
                    id={`create-channel-kind-${choice.id}`}
                    name="create-channel-kind"
                    value={choice.id}
                    checked={kind === choice.id}
                    onChange={() => {
                      setDraft({ ...draft, kind: choice.id });
                      clearFailure();
                    }}
                    className="mt-1 accent-accent focus-visible:focus-ring"
                  />
                  <span aria-hidden="true" className="mt-px shrink-0 text-ink-muted">
                    {choice.icon}
                  </span>
                  <span className="flex min-w-0 flex-col gap-px">
                    <span className="text-body text-ink">{formatMessage(choice.labelKey)}</span>
                    {/* 공개 설명이 두 문장으로 길어져 좁은 폭에서 「워크스페/이스」처럼 어절 가운데서 꺾였다 — 어절에서 꺾는다. */}
                    <span className="break-keep text-meta text-ink-muted">
                      {formatMessage(choice.detailKey)}
                    </span>
                  </span>
                </label>
              ))}
            </DialogGroup>
          </fieldset>

          {/* A rejection that belongs to the whole attempt rather than to one box
              (권한, 네트워크). Inline in the form, never a toast. */}
          {formError && (
            <p ref={formErrorRef} className="text-meta text-danger" role="alert" data-testid="create-channel-error">
              {formError}
            </p>
          )}
        </form>
      </DialogBody>

      {/* 진행 중은 비활성이 아니라 바쁜 것이다(공용 Button busy 상태). 오프라인과 한글 외 조합
          진행 중(얼린 줄)만 진짜 disabled다. */}
      <DialogFooter
        className={cn("relative", stackActions && "[&_:has(>button)]:flex-col [&_button]:self-end")}
        leading={
          <div
            ref={setActionProbe}
            aria-hidden="true"
            className="invisible absolute inset-x-6 top-0 flex flex-wrap gap-2 overflow-hidden text-label font-bold whitespace-nowrap"
          >
            <span className="px-pill-inline">{cancelLabel}</span>
            <span className="grid px-pill-inline">
              <span className="col-start-1 row-start-1">{createLabel}</span>
              <span className="col-start-1 row-start-1 flex items-center gap-2">
                <span className="size-4 shrink-0" />
                {busyLabel}
              </span>
            </span>
          </div>
        }
        cancelLabel={cancelLabel}
        onCancel={() => onOpenChange(false)}
        cancelDisabled={pending}
        cancelTestId="create-channel-cancel"
        primaryLabel={pending ? busyLabel : createLabel}
        primaryType="submit"
        primaryForm={FORM_ID}
        primaryBusy={pending}
        primaryDisabled={offline || nameField.frozen}
        primaryTestId="create-channel-submit"
      />
    </DialogContent>
  );
}

export function CreateChannelDialog({
  open,
  onOpenChange,
  onCreated,
  draft,
  setDraft,
  opener,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (target: AddChannelMemberTarget) => void;
  draft: ChannelDraft;
  setDraft: (next: ChannelDraft) => void;
  opener?: DialogFocusTarget | null;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Content stays mounted while `open` is false so Presence can run the
          close (ShortcutHelpDialog). Attempt/rejection reset on open, above;
          opener is the trigger captured at openCreate, not a remount. Draft
          lives on the provider, so 280자를 쓰다가 바깥을 한 번 클릭해도 글은
          그대로 있고 다시 열면 이어서 쓴다. */}
      <CreateChannelPanel
        open={open}
        draft={draft}
        setDraft={setDraft}
        onOpenChange={onOpenChange}
        onCreated={onCreated}
        opener={opener}
      />
    </Dialog>
  );
}

/**
 * Holds the one dialog for the whole signed-in shell and hands its entry points
 * the verb that opens it (sidebar header +, empty workspace, ⌘K 팔레트).
 *
 * 셸의 「멤버 추가」 provider 안에 있어야 한다(#5784): 채널을 만들면 그 창을 이어서 연다. 밖에 두면 여는 동사가 없어
 * 렌더에서 바로 던진다 — 조용히 안 뜨는 쪽보다 낫다(`AppShell.tsx` 의 순서, 시험이 소스로 잰다).
 */
export function CreateChannelProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ChannelDraft>(EMPTY_DRAFT);
  const openerRef = useRef<DialogFocusTarget | null>(null);
  const openAddMember = useOpenAddChannelMember();
  const openCreate = useCallback((opener?: DialogFocusTarget | null) => {
    openerRef.current = opener ?? null;
    setOpen(true);
  }, []);
  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (next) return;
    const opener = openerRef.current;
    queueMicrotask(() => {
      restoreDialogOpenerFocus(opener);
    });
  }, []);
  // 만들기 창을 닫고 「멤버 추가」를 연다. 캐럿은 여기서 돌려주지 않고, 이 창을 열었던 자리를 「멤버 추가」에 넘겨 그 창이 닫힐
  // 때 그리로 돌아가게 한다 — 사람에게는 만들기에서 멤버 추가까지가 한 걸음이다.
  const onCreated = useCallback(
    (target: AddChannelMemberTarget) => {
      setOpen(false);
      openAddMember({ ...target, opener: openerRef.current });
    },
    [openAddMember]
  );
  return (
    <CreateChannelOpenContext.Provider value={openCreate}>
      {/* 열림 상태는 별도 컨텍스트다. 셸의 전역 단축키가 모달 위에서 발화하지
          않으려면 이 값을 읽어야 하고(R2 M4), verb만 쓰는 진입점 셋은 이
          상태 변화로 다시 그릴 이유가 없다. */}
      <CreateChannelOpenStateContext.Provider value={open}>
        {children}
      </CreateChannelOpenStateContext.Provider>
      <CreateChannelDialog
        open={open}
        onOpenChange={onOpenChange}
        onCreated={onCreated}
        draft={draft}
        setDraft={setDraft}
        opener={openerRef.current}
      />
    </CreateChannelOpenContext.Provider>
  );
}
