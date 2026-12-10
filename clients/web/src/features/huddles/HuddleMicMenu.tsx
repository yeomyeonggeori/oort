import { useId } from "react";
import { Check, ChevronsUpDown, Loader2 } from "lucide-react";
import { Button } from "@/design/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { Tooltip } from "@/design/ui/tooltip";
import { clampGainPercent } from "./micGain";
import { useAudioInputDevices } from "./useAudioInputDevices";
import { HUDDLE_MIC_KEYS } from "./micKeys";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { PlainMessageKey } from "@momo/core/i18n";


const DEFAULT_DEVICE_VALUE = "__momo_default__";

function permissionKey(permission: "prompt" | "granted" | "denied"): PlainMessageKey {
  if (permission === "denied") return HUDDLE_MIC_KEYS.permissionDenied;
  return HUDDLE_MIC_KEYS.permissionPrompt;
}

export function HuddleMicMenu({
  selectedDeviceId,
  gainPercent,
  busy,
  disabled,
  split,
  triggerTestId = "huddle-mic-devices",
  side = "bottom",
  onSelectDevice,
  onGainChange,
}: {
  selectedDeviceId: string;
  gainPercent: number;
  busy?: boolean;
  disabled?: boolean;
  split?: boolean;
  /** 같은 화면에 메뉴가 둘(채널 머리 · 떠 있는 줄) 설 수 있어 트리거의 시험 이름을 자리마다 가른다(#2764). */
  triggerTestId?: string;
  /** 툴팁 방향. 머리는 아래, 사이드바 바닥의 떠 있는 줄은 위(#2764). */
  side?: "top" | "bottom";
  onSelectDevice: (deviceId: string) => void;
  onGainChange: (gainPercent: number) => void;
}) {
  const { devices, permission } = useAudioInputDevices();
  const formatMessage = useFormatMessage();
  const pickerLabel = formatMessage(HUDDLE_MIC_KEYS.picker);
  const menuLabelId = useId();
  const gainId = useId();
  const selectedInList = devices.some(
    (device) => device.deviceId === selectedDeviceId
  );
  const current = selectedInList ? selectedDeviceId : "";
  const radioValue = current === "" ? DEFAULT_DEVICE_VALUE : current;
  const showList = permission === "granted";
  const listEmpty = showList && devices.length === 0;
  const locked = Boolean(disabled);

  function nudgeGain(key: string): void {
    if (locked) return;
    if (key === "ArrowLeft") onGainChange(clampGainPercent(gainPercent - 1));
    if (key === "ArrowRight") onGainChange(clampGainPercent(gainPercent + 1));
  }

  const trigger = split ? (
    <button
      type="button"
      aria-label={pickerLabel}
      aria-busy={busy || undefined}
      disabled={locked}
      data-testid={triggerTestId}
      className="flex h-control w-6 shrink-0 items-center justify-center rounded-e-sm border-l border-line-strong text-ink-muted press hover:bg-surface-hover focus-visible:focus-ring data-[state=open]:bg-surface-hover data-[state=open]:text-ink disabled:pointer-events-none disabled:opacity-50"
    >
      {busy ? (
        <Loader2 aria-hidden="true" className="size-4 spinner-busy" />
      ) : (
        <ChevronsUpDown aria-hidden="true" className="size-4" />
      )}
    </button>
  ) : (
    <Button
      type="button"
      variant="secondary"
      size="icon"
      aria-label={pickerLabel}
      aria-busy={busy || undefined}
      disabled={locked}
      data-testid={triggerTestId}
      className="shrink-0 text-ink-muted data-[state=open]:bg-surface-hover data-[state=open]:text-ink"
    >
      {busy ? (
        <Loader2 aria-hidden="true" className="size-4 spinner-busy" />
      ) : (
        <ChevronsUpDown aria-hidden="true" className="size-4" />
      )}
    </Button>
  );

  // 툴팁은 트리거 바깥, 방향은 아래다(#4591). 네이티브 `title`은 두지 않는다: 같은 말이 두 번 뜬다.
  const tipped = (
    <Tooltip label={pickerLabel} side={side}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
    </Tooltip>
  );

  return (
    <DropdownMenu>
      {split ? <div className="wide-only">{tipped}</div> : tipped}
      <DropdownMenuContent
        align="end"
        data-testid="huddle-mic-menu"
        className="max-w-menu-available"
      >
        <DropdownMenuLabel id={menuLabelId}>
          {formatMessage(HUDDLE_MIC_KEYS.menu)}
        </DropdownMenuLabel>
        {!showList && (
          <p
            className="px-2 py-2 text-meta text-ink-muted"
            data-testid="huddle-mic-permission"
          >
            {formatMessage(permissionKey(permission))}
          </p>
        )}
        {listEmpty && (
          <p
            className="px-2 py-2 text-meta text-ink-muted"
            data-testid="huddle-mic-empty"
          >
            {formatMessage(HUDDLE_MIC_KEYS.empty)}
          </p>
        )}
        {showList && !listEmpty && (
          <DropdownMenuRadioGroup
            value={radioValue}
            aria-labelledby={menuLabelId}
            data-testid="huddle-mic-list"
          >
            <DropdownMenuRadioItem
              value={DEFAULT_DEVICE_VALUE}
              data-testid="huddle-mic-option-default"
              className="min-w-0"
              disabled={locked}
              onSelect={(event) => {
                event.preventDefault();
                onSelectDevice("");
              }}
            >
              <span className="min-w-0 flex-1 truncate">
                {formatMessage(HUDDLE_MIC_KEYS.systemDefault)}
              </span>
              {current === "" && (
                <Check
                  className="size-4 shrink-0 text-ink-muted"
                  aria-hidden="true"
                />
              )}
            </DropdownMenuRadioItem>
            {devices.map((device, index) => {
              const isCurrent = device.deviceId === current;
              // 이름을 주지 않는 장치는 목록 차례로 부른다(브라우저가 이름을 비운 채 넘기는 장치).
              const deviceName =
                device.label || formatMessage("huddles.mic.unnamed", { number: index + 1 });
              return (
                <DropdownMenuRadioItem
                  key={device.deviceId}
                  value={device.deviceId}
                  data-testid={`huddle-mic-option-${device.deviceId}`}
                  className="min-w-0"
                  disabled={locked}
                  onSelect={(event) => {
                    event.preventDefault();
                    onSelectDevice(device.deviceId);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{deviceName}</span>
                  {isCurrent && (
                    <Check
                      className="size-4 shrink-0 text-ink-muted"
                      aria-hidden="true"
                    />
                  )}
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        )}
        {showList && !listEmpty && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              layout="stack"
              data-testid="huddle-mic-gain-item"
              disabled={locked}
              onSelect={(event) => event.preventDefault()}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
                  return;
                }
                event.preventDefault();
                event.stopPropagation();
                nudgeGain(event.key);
              }}
            >
              <label htmlFor={gainId} className="text-meta text-ink-muted">
                {formatMessage(HUDDLE_MIC_KEYS.gain)}
              </label>
              <span className="flex w-full min-w-0 items-center gap-2">
                <input
                  id={gainId}
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={gainPercent}
                  disabled={locked}
                  tabIndex={-1}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={gainPercent}
                  aria-valuetext={`${gainPercent}%`}
                  data-testid="huddle-mic-gain"
                  className="h-2 w-full min-w-0 accent-accent focus-visible:focus-ring"
                  onPointerDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (
                      event.key === "ArrowLeft" ||
                      event.key === "ArrowRight"
                    ) {
                      event.preventDefault();
                      nudgeGain(event.key);
                    }
                  }}
                  onChange={(event) =>
                    onGainChange(Number(event.currentTarget.value))
                  }
                />
                <span
                  className="w-numeric-4 shrink-0 whitespace-nowrap text-right text-meta"
                  data-numeric
                  data-testid="huddle-mic-gain-value"
                >
                  {gainPercent}%
                </span>
              </span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
