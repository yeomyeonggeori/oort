import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ExternalLink, Plus } from "lucide-react";
import { COMPANY_LABEL } from "@momo/core/features/settings/keyLimits";
import {
  KEY_COMPANIES,
  KEY_CREATE_URL,
  keysErrorKey,
  type KeyCompany,
  type NewKeyPlace,
} from "@momo/core/features/settings/providerKeys";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { RadioTile } from "@/design/ui/radio-tile";
import { SecretInput } from "@/design/ui/secret-input";
import { validateBaseUrl } from "@/features/settings/oauthGrant";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { KeyFace } from "./KeyFace";

const ADDRESS_START = "https://";

/**
 * 키를 넣거나 바꾸는 자리 (#8099, 시안 A). 목록 안에서 그대로 열린다.
 *
 * 키는 이 칸의 DOM 값으로만 산다. 저장이 되면 비우고, 실패하면 친 것을 그대로 둔다. 비밀번호 관리자가 저장하자고 묻지 않게 칸에 표를 단다.
 */
export function KeyForm({
  company: fixed,
  name,
  busy,
  offlineNoteId,
  onSave,
  onClose,
  onRemove,
}: {
  /** 바꾸는 키의 회사. 없으면 새로 넣는 자리라 회사를 고른다. */
  company?: KeyCompany;
  /** 바꾸는 키의 이름. */
  name?: string;
  busy: boolean;
  /** 끊겨서 저장할 수 없을 때, 그 까닭이 적힌 글의 id. */
  offlineNoteId?: string;
  /** 저장됐으면 참. 거절은 던진다. 저장되지 않았으면 친 키를 지우지 않는다. */
  onSave: (place: NewKeyPlace, key: string) => Promise<boolean>;
  onClose: () => void;
  onRemove?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const id = useId();
  const keyRef = useRef<HTMLInputElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<KeyCompany>("anthropic");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<{ at: "key" | "address"; text: string } | null>(null);
  const company = fixed ?? picked;
  const adding = fixed === undefined;
  const label = company === "other" ? formatMessage("aiHub.keyList.keyLabelOther") : formatMessage("aiHub.keyList.keyLabel", { company: COMPANY_LABEL[company] });

  useEffect(() => keyRef.current?.focus(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const field = keyRef.current;
    if (busy || saving || offlineNoteId || !field) return;
    const baseUrl = addressRef.current?.value.trim() ?? "";
    const wrong = adding && company === "other" ? validateBaseUrl(baseUrl, formatMessage) : null;
    if (wrong) {
      setProblem({ at: "address", text: wrong.message });
      addressRef.current?.focus();
      return;
    }
    if (field.value.trim() === "") {
      setProblem({ at: "key", text: formatMessage("aiHub.keyList.keyRequired") });
      field.focus();
      return;
    }
    setProblem(null);
    setSaving(true);
    try {
      if (await onSave(company === "other" ? { company, baseUrl } : { company }, field.value.trim())) field.value = "";
    } catch (error) {
      setProblem({ at: "key", text: formatMessage(keysErrorKey(error)) });
    } finally {
      setSaving(false);
    }
  }

  const error = (at: "key" | "address") =>
    problem?.at === at ? (
      <p id={`${id}-${at}-error`} role="alert" className="break-keep text-meta text-danger" data-testid="team-key-form-error">
        {problem.text}
      </p>
    ) : null;

  return (
    <form
      onSubmit={(event) => void submit(event)}
      noValidate
      autoComplete="off"
      data-form-type="other"
      aria-labelledby={`${id}-title`}
      className="team-key-form"
      data-testid="team-key-form"
    >
      <h3 id={`${id}-title`} className="text-body font-semibold text-ink">
        {adding ? formatMessage("aiHub.keyList.add") : formatMessage("aiHub.keyList.changeTitle", { company: name ?? label })}
      </h3>
      {adding && (
        <fieldset className="min-w-0">
          <legend className="sr-only">{formatMessage("aiHub.keyList.companyLegend")}</legend>
          <div className="team-key-companies">
            {KEY_COMPANIES.map((one) => (
              <RadioTile
                key={one}
                name={`${id}-company`}
                value={one}
                checked={picked === one}
                disabled={saving}
                onSelect={() => {
                  setPicked(one);
                  setProblem(null);
                }}
                className="team-key-company"
                inputTestId={`team-key-company-${one}`}
              >
                {one === "other" ? <KeyFace mark={<Plus className="size-4" aria-hidden="true" />} /> : <KeyFace company={one} />}
                <span className="min-w-0 break-keep">{one === "other" ? formatMessage("aiHub.keyList.companyOther") : COMPANY_LABEL[one]}</span>
              </RadioTile>
            ))}
          </div>
        </fieldset>
      )}
      {adding && company === "other" && (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${id}-address`} className="text-label font-semibold text-ink">
            {formatMessage("aiHub.keyList.addressLabel")}
          </label>
          <Input
            id={`${id}-address`}
            ref={addressRef}
            type="url"
            inputMode="url"
            placeholder={ADDRESS_START}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={problem?.at === "address" || undefined}
            aria-describedby={problem?.at === "address" ? `${id}-address-error` : undefined}
            data-testid="team-key-address"
          />
          {error("address")}
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={`${id}-key`} className="text-label font-semibold text-ink">
          {label}
        </label>
        <SecretInput
          id={`${id}-key`}
          ref={keyRef}
          autoComplete="new-password"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          data-form-type="other"
          placeholder={formatMessage("aiHub.keyList.keyPlaceholder")}
          aria-invalid={problem?.at === "key" || undefined}
          aria-describedby={problem?.at === "key" ? `${id}-key-error` : undefined}
          data-testid="team-key-input"
        />
        {error("key")}
        {company !== "other" && (
          <Button asChild variant="ghost" size="sm" className="tap-target -ms-3 w-max max-w-full text-signal-text">
            <a href={KEY_CREATE_URL[company]} target="_blank" rel="noopener noreferrer" data-testid="team-key-create-link">
              {formatMessage("aiHub.keyList.createLink", { company: COMPANY_LABEL[company] })}
              <ExternalLink aria-hidden="true" />
            </a>
          </Button>
        )}
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
        {onRemove && (
          <Button type="button" variant="ghost" size="sm" className="tap-target -ms-3 me-auto text-danger" aria-disabled={busy || offlineNoteId !== undefined || undefined}
            aria-describedby={offlineNoteId} onClick={() => !busy && !offlineNoteId && onRemove()} data-testid="team-key-remove">
            {formatMessage("aiHub.keyList.remove")}
          </Button>
        )}
        <Button type="button" variant="secondary" size="sm" className="tap-target" onClick={onClose} data-testid="team-key-cancel">
          {formatMessage("common.action.cancel")}
        </Button>
        <Button type="submit" size="sm" className={offlineNoteId ? "tap-target opacity-50" : "tap-target"} busy={saving} aria-disabled={offlineNoteId !== undefined || undefined}
          aria-describedby={offlineNoteId} data-testid="team-key-save">
          {formatMessage(saving ? "aiHub.teamKeys.checking" : "aiHub.keyList.save")}
        </Button>
      </div>
    </form>
  );
}
