// =============================================================================
// 사람의 초대가 글 속에 서는 모양 모두와, 그 글의 사본이 하는 말 (ADR-0243 D12, #4253).
//
// 서버의 시험(`momo_test_support::invite_shapes`)이 읽는 바로 그 파일이다. 읽는 쪽(`inviteAddress`)과 가리는 쪽(`inviteMask`)이 함께
// 쓴다. 저장소의 파일이라 Vitest에서만 읽힌다.
// =============================================================================

const FILE = "../../../../server-rust/crates/momo-wire/tests/fixtures/invite_link_shapes.json";

export interface InviteShape {
  name: string;
  code: string;
  /** 글. */
  text: string;
  /** 그 글의 사본. 초대가 아닌 것은 글 그대로다. */
  copy: string;
}

interface Row {
  name: string;
  text: string;
  copy?: string;
}

/** 코드 하나의 앞 아홉 글자와 나머지. 서버의 시험과 같은 자리에서 가른다. */
const filled = (text: string, code: string) =>
  text.replaceAll("{code}", code).replaceAll("{head}", code.slice(0, 9)).replaceAll("{tail}", code.slice(9));

export async function readInviteShapes() {
  const nodeModule = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>;
  const { readFileSync } = await nodeModule<{ readFileSync(path: URL, encoding: "utf8"): string }>("node:fs");
  // eslint-disable-next-line no-restricted-syntax
  const here = (import.meta as unknown as { url: string }).url;
  const list = JSON.parse(readFileSync(new URL(FILE, here), "utf8")) as {
    placeholder: string;
    codes: string[];
    masked: Row[];
    kept: Row[];
  };
  const cases = (rows: Row[]): InviteShape[] =>
    rows.flatMap(({ name, text, copy }) =>
      list.codes.map((code) => ({ name, code, text: filled(text, code), copy: filled(copy ?? text, code) }))
    );
  return { placeholder: list.placeholder, codes: list.codes, masked: cases(list.masked), kept: cases(list.kept) };
}
