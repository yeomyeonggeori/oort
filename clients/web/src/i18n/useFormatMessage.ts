import { useSyncExternalStore } from "react";
import type { LocaleService } from "@momo/core/i18n";
import { useAppLocale } from "./localeContext";
import { standaloneLocale } from "./standaloneLocale";

// The message formatter of the installed locale, re-rendering the caller when the language
// changes (the same subscription `LanguageRow` makes). Only an isolated fixture that skipped
// bootstrap reaches the fallback (`standaloneLocale`): `main.tsx` mounts the real locale before
// the first screen.

const noSubscription = () => () => {};
const noSnapshot = () => null;

export function useFormatMessage(): LocaleService["formatMessage"] {
  const locale = useAppLocale();
  useSyncExternalStore(
    locale ? locale.subscribe : noSubscription,
    locale ? locale.getSnapshot : noSnapshot,
    locale ? locale.getSnapshot : noSnapshot
  );
  return (locale ? locale.service : standaloneLocale()).formatMessage;
}
