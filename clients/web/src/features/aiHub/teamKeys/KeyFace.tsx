import type { ReactNode } from "react";
import type { KeyCompany } from "@momo/core/features/settings/providerKeys";
import { AiLogo } from "@/features/settings/aiAccountsParts";

/** 받아 둔 공식 표식이 있는 회사만 표식이고, 나머지는 첫 글자다. OpenRouter는 OpenAI와 갈리게 R이다(시안 A). */
const FACE: Readonly<Record<Exclude<KeyCompany, "other">, { tool?: string; mark: string }>> = {
  anthropic: { tool: "claude", mark: "A" },
  openai: { mark: "O" },
  openrouter: { mark: "R" },
  xai: { tool: "grok", mark: "X" },
};

export function KeyFace({ company = "other", name, mark }: { company?: KeyCompany; name?: string; mark?: ReactNode }) {
  const face = company === "other" ? { mark: name?.[0]?.toUpperCase() ?? "" } : FACE[company];
  return <AiLogo tool={"tool" in face ? face.tool : undefined} mark={mark ?? face.mark} />;
}
