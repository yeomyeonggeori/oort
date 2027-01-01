import type { DictationStarted, DictationTold } from "@/lib/tauriDictation";

/**
 * 맥 앱의 받아쓰기(`src-tauri/src/dictation`)의 대역 (#8098). 듣고 받는 규칙은 Rust 시험이 잰다. 여기서는 화면이 그 말을 언제 어떻게 글로 옮기는지만
 * 잰다: 앱이 하는 말은 시험이 `tell`로 넣고, 화면이 앱에 한 말은 `asked`에 남는다.
 */
export class FakeDictationShell {
  next: DictationStarted = { kind: "listening", id: 7 };
  kept = 0;
  /** 시작의 답을 붙잡아 둔다: 맥의 허락 창이 떠 있거나 모델을 여는 동안. */
  waits: Promise<void> | null = null;
  /** 앱이 거절하는 「끝」과 버리기의 횟수. */
  refuses = { finish: 0, drop: 0 };
  readonly asked: string[] = [];
  /** 화면이 앱에 건넨 값 전부. 쓰던 글이나 이름이 새지 않는지 여기서 본다. */
  readonly heard: unknown[] = [];
  private page: ((told: DictationTold) => void) | null = null;

  tell(told: DictationTold): void {
    this.page?.(told);
  }

  words(fixed: string, open = "", sec = 1, level = 4): void {
    this.tell({ kind: "heard", fixed, open, sec, level });
  }

  readonly bridge = {
    startDictation: async (lang: string, settings: boolean, onTold: (told: DictationTold) => void): Promise<DictationStarted> => {
      this.asked.push("start");
      this.heard.push(lang, settings);
      this.page = onTold;
      await this.waits;
      return this.next;
    },
    finishDictation: async (id: number): Promise<void> => {
      this.asked.push("finish");
      this.heard.push(id);
      if (this.refuses.finish > 0) {
        this.refuses.finish -= 1;
        throw new Error("the microphone did not close");
      }
    },
    dropDictation: async (what: "talk" | "download" | "kept"): Promise<void> => {
      this.asked.push(`drop ${what}`);
      this.heard.push(what);
      if (what === "talk" && this.refuses.drop > 0) {
        this.refuses.drop -= 1;
        throw new Error("the microphone did not close");
      }
      if (what === "kept") this.kept = 0;
    },
    keptDictation: async (): Promise<number> => this.kept,
  };
}
