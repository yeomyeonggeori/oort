import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  CARD_CHANGE_MAX_CHARS,
  desktopCardItems,
  type ReleaseNote,
} from "../../../packages/momo-core/src/features/releaseNotes/model";
import { RELEASE_NOTES } from "../../../packages/momo-core/src/features/releaseNotes/notes";
import ko from "../../../packages/momo-core/src/i18n/catalogs/ko-KR/releaseNotes.json";
import en from "../../../packages/momo-core/src/i18n/catalogs/en-US/releaseNotes.json";

/** Only publish notes assigned to this exact release or next-channel build. */
export function updateFeedFields(version: string, notes: readonly ReleaseNote[] = RELEASE_NOTES) {
  const note = notes.find(note => note.version === version || note.desktopFrom.includes(version));
  if (!note) return {};
  const items = desktopCardItems(note);
  if (!items.length) return {};
  function titles(catalog: Readonly<Record<string, string>>) {
    return items.map(({ title }) => {
      const text = catalog[title];
      if (!text?.trim()) throw new Error(`Missing desktop release title: ${title}`);
      return [...text].slice(0, CARD_CHANGE_MAX_CHARS).join("");
    });
  }
  return { oort_notes: { v: 1, ko: titles(ko), en: titles(en) } };
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.stdout.write(JSON.stringify(updateFeedFields(process.argv[2])));
}
