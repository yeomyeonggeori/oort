import { describe, expect, it } from "vitest";
import {
  pairRefMarker,
  refChipExcerpt,
  refMarkerOrdinals,
  splitRefMarkers,
  type MessageRefStub,
  type ResolvedMessageRef,
} from "./refMarkers";

const ROW_A = "00000000-0000-7000-8000-00000000000a";
const ROW_B = "00000000-0000-7000-8000-00000000000b";
const ORIGIN = "00000000-0000-7000-8000-00000000000c";
const CH = "00000000-0000-7000-8000-000000000101";
const MSG = "00000000-0000-7000-8000-000000000201";
const ROOT = "00000000-0000-7000-8000-000000000301";

const stubs: MessageRefStub[] = [
  { id: ORIGIN, role: "origin", kind: "message", ordinal: 0 },
  { id: ROW_A, role: "mention", kind: "message", ordinal: 1 },
  { id: ROW_B, role: "mention", kind: "channel", ordinal: 2 },
];
const readyA: ResolvedMessageRef = {
  id: ROW_A, role: "mention", kind: "message", state: "ready",
  channelId: CH, messageId: MSG, seq: 42, rootId: ROOT, excerpt: "deploy finished on staging", messageType: "text",
};
const readyB: ResolvedMessageRef = { id: ROW_B, role: "mention", kind: "channel", state: "ready", channelId: CH };

const pair = (over: Partial<Parameters<typeof pairRefMarker>[0]>) =>
  pairRefMarker({ ordinal: 1, raw: "{{ref:1}}", authorIsAgent: true, stubs, resolved: [readyA, readyB], ...over });

describe("splitRefMarkers — E1 grammar", () => {
  it("splits exact markers 1 to 5 and keeps the text around them", () => {
    expect(splitRefMarkers("see {{ref:1}} and {{ref:5}}.")).toEqual([
      { kind: "text", text: "see " },
      { kind: "marker", ordinal: 1, raw: "{{ref:1}}" },
      { kind: "text", text: " and " },
      { kind: "marker", ordinal: 5, raw: "{{ref:5}}" },
      { kind: "text", text: "." },
    ]);
  });
  it.each(["{{ ref:1 }}", "{{REF:1}}", "{{ref:01}}", "{{ref:6}}", "{{ref:0}}", "{{ref:15}}", "{ref:1}"])(
    "%s is plain text",
    (body) => expect(splitRefMarkers(body)).toEqual([{ kind: "text", text: body }])
  );
});

describe("refMarkerOrdinals — only outside code", () => {
  it("counts prose, emphasis, list items and links like the server, skips code spans and fences", () => {
    const body = [
      "first {{ref:1}} and `{{ref:2}}` here",
      "**{{ref:3}}** *{{ref:4}}*",
      "```",
      "{{ref:4}}",
      "```",
      "~~~",
      "{{ref:4}}",
      "~~~",
      "- item {{ref:5}}",
      "[{{ref:2}}](https://example.com/{{ref:1}})",
    ].join("\n");
    expect(refMarkerOrdinals(body)).toEqual([1, 3, 4, 5, 2, 1]);
  });
  it("finds a marker in a body with no markdown at all", () => {
    expect(refMarkerOrdinals("{{ref:1}}")).toEqual([1]);
  });
});

describe("pairRefMarker — the one pair rule", () => {
  it("a person's body stays the written text even with stubs and answers present", () => {
    expect(pair({ authorIsAgent: false })).toEqual({ kind: "literal", raw: "{{ref:1}}" });
  });
  it("an agent marker with no mention stub of that ordinal is the muted word", () => {
    expect(pair({ ordinal: 3, raw: "{{ref:3}}" })).toEqual({ kind: "word" });
    expect(pair({ stubs: undefined })).toEqual({ kind: "word" });
    // an origin row never answers a marker, even one carrying the same ordinal
    expect(pair({ stubs: [{ id: ORIGIN, role: "origin", kind: "message", ordinal: 1 }] })).toEqual({ kind: "word" });
  });
  it("a paired stub whose answers have not arrived is the fixed-width pending chip", () => {
    expect(pair({ resolved: undefined })).toEqual({ kind: "pending" });
  });
  it("answers that arrived without this row close to hidden, so no empty chip stays", () => {
    expect(pair({ resolved: [] })).toStrictEqual({ kind: "hidden" });
    expect(pair({ resolved: [readyB] })).toStrictEqual({ kind: "hidden" });
  });
  it("joins stub to answer by row id, not by array position", () => {
    expect(pair({ resolved: [readyB, readyA] })).toEqual({
      kind: "message", channelId: CH, messageId: MSG, seq: 42, rootId: ROOT,
      excerpt: "deploy finished on staging", messageType: "text",
    });
    expect(pair({ ordinal: 2, raw: "{{ref:2}}", resolved: [readyA, readyB] })).toEqual({ kind: "channel", channelId: CH });
  });
  it("deleted carries the conversation id only", () => {
    const deleted: ResolvedMessageRef = { ...readyA, state: "deleted" };
    expect(pair({ resolved: [deleted] })).toStrictEqual({ kind: "deleted", channelId: CH });
  });
  it("hidden carries nothing about the target even when the answer wrongly does", () => {
    const leaky: ResolvedMessageRef = { ...readyA, state: "hidden" };
    const view = pair({ resolved: [leaky] });
    expect(view).toStrictEqual({ kind: "hidden" });
    const text = JSON.stringify(view);
    for (const leaked of [CH, MSG, ROOT, "deploy"]) expect(text).not.toContain(leaked);
  });
  it("an answer that cannot be navigated or does not match its stub closes to hidden", () => {
    const { seq: _seq, ...noSeq } = readyA;
    expect(pair({ resolved: [noSeq] })).toStrictEqual({ kind: "hidden" });
    const { channelId: _ch, ...noChannel } = readyA;
    expect(pair({ resolved: [noChannel] })).toStrictEqual({ kind: "hidden" });
    expect(pair({ resolved: [{ ...readyA, kind: "channel" }] })).toStrictEqual({ kind: "hidden" });
  });
});

describe("refChipExcerpt", () => {
  it("keeps twelve code points and says whether it cut", () => {
    expect(refChipExcerpt("deploy finished on staging")).toEqual({ text: "deploy finis", cut: true });
    expect(refChipExcerpt("  short  ")).toEqual({ text: "short", cut: false });
    expect(refChipExcerpt("가나다라마바사아자차카타파하")).toEqual({ text: "가나다라마바사아자차카타", cut: true });
  });
  it("cuts only past twelve, counting code points rather than UTF-16 units", () => {
    expect(refChipExcerpt("abcdefghijkl")).toEqual({ text: "abcdefghijkl", cut: false });
    expect(refChipExcerpt("abcdefghijklm")).toEqual({ text: "abcdefghijkl", cut: true });
    const star = "\u{1F31F}";
    expect(refChipExcerpt(star.repeat(12))).toEqual({ text: star.repeat(12), cut: false });
    expect(refChipExcerpt(star.repeat(13))).toEqual({ text: star.repeat(12), cut: true });
  });
});
