import type { LocaleService } from "../../i18n";
import type { Message } from "../../lib/api";
import requestText from "./makeRequest.ko.json";

// =============================================================================
// 말만으로 부탁한 글을 사람에게 보이는 한 줄 (#8136). 순수 모듈이고 웹과 폰이 같이 쓴다.
//
// 보낸 글은 에이전트와의 약속이라 그대로 둔다(`make.ts`): 움직임 · 크기 · 꼬리표 줄은 에이전트가 읽고, 사람에게는 무엇을 부탁했는지만 보인다.
// 서버의 표시(`props.expressionMake`)가 있고 **양식이 만든 글 그대로일 때만** 줄인다. 사람이 고친 글이나 모르는 줄이 섞인 글은 줄이지 않는다:
// 사람이 쓴 말을 숨기지 않는다.
// =============================================================================

const FIRST_LINES: readonly string[] = [requestText.stillWordsRequest, requestText.animatedWordsRequest];
const FIELDS = ["motion", "size", "name", "tags", "note"] as const;

/** 짧게 보일 글. 말만으로 부탁한 글이 아니면 null 이고, 부르는 쪽은 원문을 그대로 쓴다. */
export function makeRequestLine(formatMessage: LocaleService["formatMessage"], message: Pick<Message, "body" | "props">): string | null {
  if (message.props?.expressionMake !== true) return null;
  const [first, ...rest] = (message.body ?? "").trim().split("\n");
  if (!FIRST_LINES.includes(first)) return null;
  const said: Partial<Record<(typeof FIELDS)[number], string>> = {};
  for (const line of rest) {
    const field = FIELDS.find((key) => line.startsWith(requestText[key]));
    if (field === undefined || said[field] !== undefined) return null;
    said[field] = line.slice(requestText[field].length).trim();
  }
  const line = said.name ? formatMessage("expressions.request.named", { name: said.name }) : formatMessage("expressions.request.plain");
  // 덧붙인 한마디는 사람이 쓴 말이라 그대로 보인다.
  return said.note ? `${line}\n${said.note}` : line;
}
