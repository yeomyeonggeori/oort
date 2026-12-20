import { describe, expect, it } from "vitest";
import { RELEASE_NOTE_0_1_47 as note } from "../../../packages/momo-core/src/features/releaseNotes/notes/v0_1_47";
import ko from "../../../packages/momo-core/src/i18n/catalogs/ko-KR/releaseNotes.json";
import en from "../../../packages/momo-core/src/i18n/catalogs/en-US/releaseNotes.json";
import { updateFeedFields } from "./update-feed-notes";

describe("update feed notes", () => {
  it("reads the registered release and both title catalogs", () => {
    const keys = [
      "releaseNotes.v0147.channelBrowseTitle",
      "releaseNotes.v0147.dmLeaveTitle",
      "releaseNotes.v0147.channelNamesTitle",
    ] as const;
    expect(updateFeedFields("0.1.47")).toEqual({
      oort_notes: { v: 1, ko: keys.map(key => ko[key]), en: keys.map(key => en[key]) },
    });
  });

  it("selects desktop items in order for the assigned next build and caps long titles", () => {
    const [first, second, third, fourth, ...rest] = note.items;
    const next = "0.1.0-next.100";
    const longTitle = "releaseNotes.v0147.channelBrowseChanged";
    const items = [
      { ...first, surfaces: ["phone"] as const }, { ...second, title: longTitle } as const,
      third, fourth, ...rest,
    ];
    const fields = updateFeedFields(next, [{ ...note, items, desktopFrom: [next] }]);
    for (const [lang, catalog] of [["ko", ko], ["en", en]] as const) {
      const full = [...catalog[longTitle]];
      expect(full.length).toBeGreaterThan(120);
      expect(fields.oort_notes?.[lang]).toEqual([
        full.slice(0, 120).join(""), catalog["releaseNotes.v0147.channelNamesTitle"],
        catalog["releaseNotes.v0147.channelMembersTitle"],
      ]);
    }
  });

  it("omits the field if the build has no assigned note or no desktop changes", () => {
    expect(updateFeedFields("0.1.0-next.101", [note])).toEqual({});
    expect(updateFeedFields(note.version, [{ ...note, items: [] }])).toEqual({});
  });
});
