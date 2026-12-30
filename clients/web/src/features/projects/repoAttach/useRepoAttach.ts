import { useEffect, useRef, useState } from "react";
import { connectionToolName } from "@momo/core/features/projects/words";
import type { PasswordBox } from "@/features/settings/devAccessQuery";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { codexLinesPlaced, stopAttach, type AttachStep, type AttachTool } from "@/lib/tauriRepoAttach";
import { showAttached, useAttachedList, useMe } from "./attachedList";
import { again, attach, detach, look, type AttachEnd, type AttachPress } from "./repoAttach";

export { isMine, type AttachEnd } from "./repoAttach";

// 프로젝트의 「내 컴퓨터」가 쓰는 손잡이 (#8080). 그려지기만 하면 읽기 하나만 돌고, 명령은 `attach` · `again` · `detach`를 부른 그때만 돈다:
// 붙이기 창의 「붙이기」, 줄의 「다시」, 떼기 창의 「떼기」. 다른 곳에서 부르면 시험이 막는다(`repoAttach.wiring.test.ts`).

/** 붙이는 칸이 보이는 것. 첫 명령이 돌 때 생기고(앞의 칸을 그때 바꾼다) 닫을 때까지 남는다. 연결 값도 프로그램이 낸 글도 없다. */
export interface AttachPane {
  tool: AttachTool;
  folder: string;
  steps: readonly AttachStep[];
}

export function useRepoAttach(projectId: string) {
  const formatMessage = useFormatMessage();
  const me = useMe();
  const list = useAttachedList(me);
  const [pane, setPane] = useState<AttachPane | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  /** 붙이는 동안만 있다. 떼기는 칸을 열지 않아서 끝까지 간다. */
  const open = useRef<AbortController | null>(null);

  const close = () => {
    if (open.current === null) return;
    open.current.abort();
    void stopAttach();
  };
  // 칸이 사라지면 돌던 것을 끝낸다.
  useEffect(() => close, []);

  const press = async (work: () => Promise<AttachEnd>): Promise<AttachEnd> => {
    if (running.current) return { outcome: "busy" };
    running.current = true;
    setBusy(true);
    try {
      const end = await work();
      if (end.list) showAttached(me, end.list);
      return end;
    } finally {
      running.current = false;
      open.current = null;
      setBusy(false);
    }
  };
  const pressInPane = (tool: AttachTool, folder: string, work: (press: AttachPress) => Promise<AttachEnd>) =>
    press(() => {
      const { signal } = (open.current = new AbortController());
      let steps: readonly AttachStep[] = [];
      const onStep = (step: AttachStep) => {
        // 닫는 말이 돌리는 말을 앞질렀다: 그때 셸에는 끝낼 것이 없었다.
        if (signal.aborted) return void (step.state === "running" && stopAttach());
        steps = [...steps.filter((one) => one.step !== step.step), step];
        setPane({ tool, folder, steps });
      };
      return work({ me, tool, folder, projectId, onStep, signal });
    });

  return {
    list,
    pane,
    busy,
    look: (tool: AttachTool, folder: string) => look({ me, tool, folder, projectId }),
    /**
     * 서버로 가는 이름은 정해진 말이다. 폴더 이름은 이 맥 밖으로 나가지 않는다(ADR-0216 D37). 비밀번호 상자는 어떻게 끝나든 비워진다.
     */
    attach: async (tool: AttachTool, folder: string, password: PasswordBox, instead?: string): Promise<AttachEnd> => {
      const name = formatMessage("workItems.attach.connectionName", { tool: connectionToolName(tool) });
      try {
        return await pressInPane(tool, folder, (press) => attach(press, name, password, instead));
      } finally {
        password.value = "";
      }
    },
    again: (tool: AttachTool, folder: string, waiting?: string) => pressInPane(tool, folder, (press) => again(press, waiting)),
    detach: (connectionId: string) => press(() => detach(me, connectionId)),
    /** 창이나 칸을 닫는다. 돌던 프로그램은 끝나고 「안 붙었어요」다. */
    closePane: () => {
      close();
      setPane(null);
    },
    codexPlaced: async () => {
      if ((await codexLinesPlaced()) && list) showAttached(me, { ...list, codex: "here" });
    },
  };
}
