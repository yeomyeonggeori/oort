// 붙인 폴더의 이름 (#8080, ADR-0190 D3-m). 폴더 이름은 명령에 들어가지 않고 이 맥의 화면에만 보인다.

/** 한 이름이 보이는 글자 수. */
export const FOLDER_NAME_MOST = 60;

/** 셸이 붙이지 않는 글자(줄바꿈 · 제어 · 글 방향). 고르는 목록에는 그런 폴더도 설 수 있다. */
const NOT_PLAIN = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/** 그려도 보이지 않는 글자. 그림 글자의 이음 글자처럼 제 일이 있는 것도 있어서, 이것 말고는 다른 데가 없는 두 폴더에서만 보이게 바꾼다. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
const asSeen = (text: string): string => text.replace(UNSEEN, "").normalize("NFC");

const letters = (text: string): string[] => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((part) => part.segment);

/** 가운데를 줄인다. 이름은 앞과 끝이 가장 많이 말한다. */
function shorten(text: string, most: number): string {
  const all = letters(text);
  if (all.length <= most) return text;
  const kept = most - 1;
  return [...all.slice(0, Math.ceil(kept / 2)), "…", ...all.slice(all.length - Math.floor(kept / 2))].join("");
}

/** `by`로 같은 것끼리 묶어, 둘 이상인 묶음만. */
function twins(paths: readonly string[], by: (path: string) => string): string[][] {
  const groups = new Map<string, string[]>();
  for (const path of paths) groups.set(by(path), [...(groups.get(by(path)) ?? []), path]);
  return [...groups.values()].filter((group) => group.length > 1);
}

/**
 * 경로마다 화면에 보일 이름. **그려서 같은 이름이 둘이면** 서로 달라질 때까지 위 폴더의 이름을 붙이고, 줄인 뒤에도 같으면 번호를 붙인다.
 * 보이는 글로 견준다: 자모가 풀린 한글과 붙은 한글은 화면에서 같고, 보이지 않는 글자는 없는 것과 같다.
 */
export function folderNames(folders: readonly string[]): Map<string, string> {
  const paths = [...new Set(folders)];
  const drawn = new Map(paths.map((path) => [path, path.normalize("NFC").replace(NOT_PLAIN, "\ufffd")]));
  // 끝까지 올라가도 갈리지 않을 것들이다.
  for (const path of twins(paths, (one) => asSeen(drawn.get(one)!)).flat()) drawn.set(path, drawn.get(path)!.replace(UNSEEN, "\ufffd"));
  const parts = new Map(paths.map((path) => [path, drawn.get(path)!.split("/").filter(Boolean)]));
  const depth = new Map(paths.map((path) => [path, 1]));
  const name = (path: string, tag = "") => shorten(parts.get(path)!.slice(-depth.get(path)!).join("/") || "/", FOLDER_NAME_MOST - tag.length) + tag;
  const sameAs = () => twins(paths, (path) => asSeen(name(path)));
  for (;;) {
    const more = sameAs().flat().filter((path) => depth.get(path)! < parts.get(path)!.length);
    if (more.length === 0) break;
    for (const path of more) depth.set(path, depth.get(path)! + 1);
  }
  const names = new Map(paths.map((path) => [path, name(path)]));
  for (const group of sameAs()) group.sort().forEach((path, at) => names.set(path, name(path, ` (${at + 1})`)));
  return names;
}

/** 붙은 목록을 못 읽을 때 사람이 칠 것. 앱은 이 명령을 돌리지 않는다. */
export const startOverLine = (oort: string | null): string => [oort ?? "oort", "attached", "--start-over"].join(" ");

/** 홈 안의 폴더만 붙으므로(`check_folder`) 홈의 자리를 줄여 보인다. */
export const shortFolder = (folder: string): string => folder.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");

/** 사람이 고칠 자리의 이름. 앱은 읽지도 고치지도 않는다. */
export const CODEX_SETTINGS = "~/.codex/config.toml";

/** Codex에 넣을 세 줄. 토큰이 없다. 경로는 셸이 말해 준 앱의 자리이고, 따옴표가 들 수 없는 글자뿐이다(D3-h). */
export const codexLines = (oort: string): string =>
  ["[mcp_servers.oort]", `command = "${oort}"`, 'args = ["mcp", "--tool", "codex"]'].join("\n");
