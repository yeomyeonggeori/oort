import type { MessageService } from "../../i18n/types";
import { takesFinalForm } from "../../lib/koreanParticle";

/** 화면 읽기에 한 번 하는 말: 「코메토가 하고 있어요: 〈하는 일〉」 (#8097). 그림은 읽지 않는다. 하는 일을 모르면 부르는 쪽의 지금 말을 쓴다. */
export const comettoSpoken = (formatMessage: MessageService["formatMessage"], name: string, what: string): string =>
  formatMessage("timeline.agentRail.cometto", { name, what, josa: takesFinalForm(name) ? "final" : "other" });
