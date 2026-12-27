import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { ImageOff } from "lucide-react";
import type { MessageAttachment } from "@momo/core/lib/api";
import { APP_ICON_PICTURES } from "@momo/core/features/appIcon/card";
import { useSession } from "@/app/session";
import { RadioTile } from "@/design/ui/radio-tile";
import { useAttachmentPreview, type AttachmentPreviewState } from "@/features/attachments/content";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 만들기 창과 대화의 카드가 같이 쓰는 그림 바닥(#8158, 확정 시안 `icon-make-2`): 위에 큰 그림이나 후보, 아래에 작은 독. 독은 작은 크기에서
// 어떻게 보이는지를 보여 주는 그림일 뿐이라 읽어 주지 않는다.

export function AppIconStage({ dock, children }: { dock: string | null; children: ReactNode }) {
  return (
    <div className="app-icon-stage">
      <div className="app-icon-stage-top">{children}</div>
      <div aria-hidden="true" className="app-icon-dock">
        <i />
        <i />
        <b>{dock === null ? null : <img src={dock} alt="" draggable={false} />}</b>
        <i />
        <i />
      </div>
    </div>
  );
}

const PLACES = Array.from({ length: APP_ICON_PICTURES }, (_, place) => place);

/** 그림이 오기 전의 빈자리 넷. */
export function AppIconSlots() {
  return (
    <div aria-hidden="true" className="app-icon-choices" data-testid="app-icon-slots">
      {PLACES.map((place) => <span key={place} className="app-icon-choice app-icon-slot" />)}
    </div>
  );
}

/** 후보 넷의 그림. 늘 넷이다(코어 `appIconPicturesOf`). */
export function useAppIconPictures(channelId: string, pictures: readonly MessageAttachment[]): AttachmentPreviewState[] {
  const { workspaceId } = useSession();
  const [a, b, c, d] = pictures;
  return [
    useAttachmentPreview(workspaceId, channelId, a!.id, true),
    useAttachmentPreview(workspaceId, channelId, b!.id, true),
    useAttachmentPreview(workspaceId, channelId, c!.id, true),
    useAttachmentPreview(workspaceId, channelId, d!.id, true),
  ];
}

/** 후보 넷 가운데 하나를 고른다. `name`은 그 라디오 묶음의 이름이라 한 화면에서 겹치지 않아야 한다. */
export function AppIconChoices({ name, previews, picked, disabled, onPick }: {
  name: string;
  previews: readonly AttachmentPreviewState[];
  picked: number;
  disabled: boolean;
  onPick: (place: number) => void;
}) {
  const t = useFormatMessage();
  const radios = useRef<(HTMLInputElement | null)[]>([]);

  // 끝에서 처음으로 도는 것까지 엔진마다 같도록 방향키를 직접 옮긴다(설정의 아이콘 줄과 같다).
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    if (!forward && event.key !== "ArrowLeft" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const next = (picked + (forward ? 1 : previews.length - 1)) % previews.length;
    onPick(next);
    radios.current[next]?.focus();
  }

  return (
    <div role="radiogroup" aria-label={t("settings.appIcon.choices")} className="app-icon-choices" data-testid="app-icon-choices">
      {previews.map((preview, place) => (
        <RadioTile
          key={place}
          name={name}
          value={String(place)}
          checked={picked === place}
          disabled={disabled}
          onSelect={() => onPick(place)}
          onKeyDown={onKeyDown}
          inputRef={(el) => {
            radios.current[place] = el;
          }}
          inputTestId={`app-icon-choice-${place + 1}`}
          className="app-icon-choice"
        >
          <span className="sr-only">{t("settings.appIcon.choice", { number: place + 1 })}</span>
          {preview.status === "ready"
            ? <img src={preview.dataUrl} alt="" draggable={false} />
            : <span className="app-icon-slot">{preview.status === "failed" ? <ImageOff aria-hidden="true" /> : null}</span>}
        </RadioTile>
      ))}
    </div>
  );
}
