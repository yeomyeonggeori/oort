import { createElement, useCallback, type ClipboardEvent } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useComposerDropZone } from "./useComposerDropZone";

interface PasteResult {
  scenario: string;
  attached: number;
  attachedTypes: string[];
  refused: number;
  defaultPrevented: boolean;
  text: string;
}

interface HarnessWindow extends Window {
  __pasteHarness?: {
    prepare: (scenario: string, enabled: boolean) => boolean;
    last: PasteResult | null;
  };
  webkit?: {
    messageHandlers?: {
      probe?: { postMessage: (value: PasteResult) => void };
    };
  };
}

const harnessWindow = window as HarnessWindow;
let scenario = "";
let attached: File[] = [];
let refused = 0;

function Harness({ enabled }: { enabled: boolean }) {
  const onFiles = useCallback((files: File[]) => {
    attached = files;
  }, []);
  const onRefused = useCallback(() => {
    refused += 1;
  }, []);
  const drop = useComposerDropZone(onFiles, enabled, onRefused);

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const target = event.currentTarget;
    drop.onPaste(event);
    const defaultPrevented = event.defaultPrevented;
    window.setTimeout(() => {
      const result: PasteResult = {
        scenario,
        attached: attached.length,
        attachedTypes: attached.map((file) => file.type),
        refused,
        defaultPrevented,
        text: target.value,
      };
      if (harnessWindow.__pasteHarness) harnessWindow.__pasteHarness.last = result;
      harnessWindow.webkit?.messageHandlers?.probe?.postMessage(result);
    }, 120);
  };

  return createElement("textarea", { id: "paste-target", onPaste });
}

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);

harnessWindow.__pasteHarness = {
  last: null,
  prepare(nextScenario, enabled) {
    scenario = nextScenario;
    attached = [];
    refused = 0;
    this.last = null;
    flushSync(() => root.render(createElement(Harness, { enabled })));
    const target = document.getElementById("paste-target") as HTMLTextAreaElement | null;
    if (target === null) return false;
    target.value = "";
    target.focus();
    return document.activeElement === target;
  },
};
