import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Check } from "lucide-react";
import { connectionToolName } from "@momo/core/features/projects/words";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { RadioTile } from "@/design/ui/radio-tile";
import { SecretInput } from "@/design/ui/secret-input";
import { useOffline } from "@/features/common/useOffline";
import type { PasswordBox } from "@/features/settings/devAccessQuery";
import { Field } from "@/features/settings/SettingsFields";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { ATTACH_TOOLS, type AttachTool, type PreparedAttach } from "@/lib/tauriRepoAttach";
import { AttachToolMark } from "./AttachToolMark";
import { blockedKey, REACHED, unstartedWords } from "./attachWords";
import type { AttachEnd } from "./useRepoAttach";

// Reading this as: the 붙이기 dialog for one folder of this Mac, for internal team users on the macOS app, density 7/10, motion 1/10.
//
// 비밀번호는 칸의 DOM에만 있다. 상태에 싣지 않고, 요청이 읽는 순간 빈다. 명령이 돌기 시작하면 부르는 쪽이 이 창을 닫는다: 그 전에 막히거나 거절되면
// 열린 채 까닭을 말한다.

export function AttachDialog({ folder, name, only, taken, usesProfile, opener, look, onAttach, onClose, limitLink }: {
  folder: string;
  name: string;
  /** 「다시」는 그 도구로만 간다. */
  only?: AttachTool;
  /** 이 폴더에 이미 붙은 도구. */
  taken: ReadonlySet<AttachTool>;
  /** 앱의 터미널이 고른 계정 프로필로 그 도구를 여나. 프로필은 다른 설정 폴더를 본다. */
  usesProfile: (tool: AttachTool) => boolean;
  opener: HTMLElement | null;
  look: (tool: AttachTool, folder: string) => Promise<PreparedAttach | null>;
  onAttach: (tool: AttachTool, password: PasswordBox) => Promise<AttachEnd>;
  onClose: () => void;
  /** 연결이 꽉 찼을 때 지우러 가는 길. */
  limitLink: React.ReactNode;
}) {
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const id = useId();
  const tools = only === undefined ? ATTACH_TOOLS : [only];
  const [tool, setTool] = useState<AttachTool>(() => tools.find((one) => !taken.has(one)) ?? tools[0]!);
  const [seen, setSeen] = useState<PreparedAttach | null | undefined>(undefined);
  const [typed, setTyped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [end, setEnd] = useState<AttachEnd | null>(null);
  const password = useRef<HTMLInputElement>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);
  const lookNow = useRef(look);
  lookNow.current = look;
  useEffect(() => {
    let isOn = true;
    setSeen(undefined);
    void lookNow.current(tool, folder).then((found) => { if (isOn) setSeen(found); });
    return () => { isOn = false; };
  }, [tool, folder]);

  const isWrong = end?.outcome === "refused" && end.failure.kind === "password_incorrect";
  const isFull = end?.outcome === "refused" && end.failure.kind === "limit";
  const said = end === null ? null : unstartedWords(end, formatMessage);
  const blocked = seen === undefined || seen?.outcome === "ready" ? null : formatMessage(blockedKey(seen?.reason));
  const reach = seen?.outcome === "ready" ? REACHED[seen.reach] : null;
  const canSubmit = typed && !offline && blocked === null && !taken.has(tool);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const box = password.current;
    if (box === null || busy || !canSubmit) return;
    setBusy(true);
    setEnd(null);
    const ended = await onAttach(tool, box);
    if (!shown.current) return;
    setBusy(false);
    setTyped(false);
    if (unstartedWords(ended, formatMessage) === null) return onClose();
    setEnd(ended);
    box.focus();
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* 폴더 목록에서 열면 닫히던 메뉴가 초점을 되가져가고, 그다음은 공용 창이 「취소」에 준다. 치던 비밀번호와 Enter가 그리로 가지 않게 여기서 준다. */}
      <DialogContent opener={opener} onOpenAutoFocus={(event) => { event.preventDefault(); password.current?.focus(); }} data-testid="attach-dialog">
        <DialogHeader title={formatMessage("workItems.attach.title", { folder: name })} description={formatMessage("workItems.attach.scope")} />
        <DialogBody>
          <form id={id} onSubmit={(event) => void submit(event)} className="attach-form">
            <fieldset className="attach-tools" disabled={busy}>
              <legend>{formatMessage("workItems.attach.tool")}</legend>
              <div>
                {tools.map((one) => (
                  <RadioTile key={one} name={`${id}-tool`} value={one} checked={tool === one} disabled={taken.has(one)} onSelect={() => { setTool(one); setEnd(null); }} className="attach-tool-choice has-[:focus-visible]:focus-ring">
                    <AttachToolMark tool={one} />
                    {connectionToolName(one)}
                    {taken.has(one) ? <Check role="img" aria-label={formatMessage("workItems.attach.toolOn", { tool: connectionToolName(one) })} className="text-ok" /> : null}
                  </RadioTile>
                ))}
              </div>
            </fieldset>
            {blocked !== null ? <p role="alert" className="text-meta text-danger">{blocked}</p> : reach !== null || usesProfile(tool) ? (
              <p className="attach-reach">
                {reach === null ? null : <span>{formatMessage(reach)}</span>}
                {usesProfile(tool) ? <span>{formatMessage("workItems.attach.profile")}</span> : null}
              </p>
            ) : null}
            <Field label={formatMessage("workItems.attach.password")} htmlFor={`${id}-password`} error={isWrong ? said : null}>
              <SecretInput
                id={`${id}-password`}
                ref={password}
                autoFocus
                autoComplete="current-password"
                readOnly={busy}
                onInput={(event) => setTyped(event.currentTarget.value !== "")}
                data-testid="attach-password"
              />
            </Field>
            {said !== null && !isWrong ? <p role="alert" className="text-meta text-danger">{said} {isFull ? limitLink : null}</p> : null}
          </form>
        </DialogBody>
        <DialogFooter
          leading={offline ? <p className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeLater")}</p> : undefined}
          cancelLabel={formatMessage("workItems.create.cancel")}
          onCancel={onClose}
          primaryLabel={formatMessage(busy ? "workItems.attach.checking" : "workItems.attach.submit")}
          primaryType="submit"
          primaryForm={id}
          primaryBusy={busy}
          primaryDisabled={!busy && !canSubmit}
          primaryTestId="attach-submit"
        />
      </DialogContent>
    </Dialog>
  );
}
