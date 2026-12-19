import { useCallback, useRef, useState, type KeyboardEvent } from "react";
import type { MessageKey } from "@momo/core/i18n";
import { ArrowUp } from "lucide-react";
import {
  BUTTON_SHAPES,
  DEFAULT_BUTTON_SHAPE,
  readButtonShape,
  resetButtonShape,
  setButtonShape,
  type ButtonShape,
} from "@/design/buttonShape";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";
import { SettingsSection } from "../shell/SettingsSection";
import { APPEARANCE_SECTION_ID, APPEARANCE_SECTION_TITLE_KEY } from "./appearanceSections";
import "./buttonShapeCard.css";

// 카드 「부품 모양」 (#7661, ADR-0186 증보 v10 C10-16, 시안 8 C15 — 둘째 조각).
// 저장 · 적용은 이미 있는 `design/buttonShape.ts` 함수만 부른다. 이 기기만의 값이라 테마 · 강조색을 바꿔도 남는다.

const SHAPE_LABEL_KEY = {
  pill: "settings.buttonShape.pill",
  rounded: "settings.buttonShape.rounded",
  square: "settings.buttonShape.square",
} as const satisfies Record<ButtonShape, MessageKey>;

export function ButtonShapeCard() {
  const t = useFormatMessage();
  const [shape, setShape] = useState<ButtonShape>(() => readButtonShape());
  const radioRefs = useRef<Partial<Record<ButtonShape, HTMLInputElement | null>>>({});

  const selectShape = useCallback((next: ButtonShape) => {
    const applied = setButtonShape(next);
    setShape(applied);
  }, []);

  const handleReset = useCallback(() => {
    resetButtonShape();
    setShape(DEFAULT_BUTTON_SHAPE);
  }, []);

  const handleRadioKeyDown = useCallback(
    (index: number, event: KeyboardEvent<HTMLInputElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
      const backward = event.key === "ArrowLeft" || event.key === "ArrowUp";
      if (!forward && !backward) return;
      event.preventDefault();
      const nextIndex = forward
        ? (index + 1) % BUTTON_SHAPES.length
        : (index - 1 + BUTTON_SHAPES.length) % BUTTON_SHAPES.length;
      const nextShape = BUTTON_SHAPES[nextIndex]!;
      selectShape(nextShape);
      radioRefs.current[nextShape]?.focus();
    },
    [selectShape]
  );

  return (
    <SettingsSection
      id={APPEARANCE_SECTION_ID.componentShape}
      title={t(APPEARANCE_SECTION_TITLE_KEY.componentShape)}
      testId="button-shape-card"
    >
      <SettingsRow
        label={t("settings.buttonShape.label")}
        description={t("settings.buttonShape.description")}
        stack
        testId="button-shape-row"
      >
        <div className="button-shape-stack">
          <fieldset className="button-shape-fieldset" data-testid="button-shape-group">
            <legend className="sr-only">{t("settings.buttonShape.groupLegend")}</legend>
            <div className="button-shape-options" data-testid="button-shape-options">
              {BUTTON_SHAPES.map((option, index) => {
                const selected = shape === option;
                const optionLabel = t(SHAPE_LABEL_KEY[option]);
                return (
                  <label
                    key={option}
                    className="button-shape-option radio-cover press"
                    data-shape={option}
                    data-selected={selected ? "" : undefined}
                    data-testid={`button-shape-option-${option}`}
                  >
                    <input
                      ref={(el) => {
                        radioRefs.current[option] = el;
                      }}
                      type="radio"
                      name="appearance-button-shape"
                      value={option}
                      checked={selected}
                      onChange={() => selectShape(option)}
                      onKeyDown={(event) => handleRadioKeyDown(index, event)}
                      className="peer"
                      data-testid={`button-shape-radio-${option}`}
                    />
                    <span
                      aria-hidden="true"
                      className="button-shape-box"
                      data-testid={`button-shape-box-${option}`}
                    >
                      <span className="button-shape-sample-primary">
                        {t("settings.buttonShape.samplePrimary")}
                      </span>
                      <span className="button-shape-sample-send">
                        <ArrowUp className="size-3.5" aria-hidden="true" />
                      </span>
                    </span>
                    <span
                      className="button-shape-name"
                      data-testid={`button-shape-name-${option}`}
                    >
                      {optionLabel}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
          <div className="button-shape-footer" data-testid="button-shape-footer">
            <p className="break-keep text-meta text-ink-muted" data-testid="button-shape-note">
              {t("settings.buttonShape.persistNote")}
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleReset}
              className="button-shape-reset shrink-0"
              data-testid="button-shape-reset"
            >
              {t("settings.buttonShape.reset")}
            </Button>
          </div>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
