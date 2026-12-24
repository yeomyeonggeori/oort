import * as React from "react";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";

// 나란히 선 단추의 차례 (ADR-0189 증보 9, #8126): 조용한 → 보조 → 주(또는 위험). 주 단추는 언제나 오른쪽 끝이다.
//
// 차례는 부르는 쪽이 외우지 않는다. 이 줄이 자식 단추의 종류를 읽어 DOM 차례로 세우므로 눈에 보이는 차례와 Tab 차례가 같다.
// 단추가 아닌 것(글 · 표식 · 아이콘 단추)은 제자리에 남고, 단추끼리만 자리를 바꾼다. 같은 종류끼리는 적은 차례 그대로다.
// `<div>` 에 단추를 직접 나란히 두면서 주 단추를 앞에 적으면 `buttonRules.test.ts` 가 빨개진다.

const RANK: Record<string, number> = { ghost: 0, secondary: 1, outline: 1, default: 2, destructive: 2 };

function flatten(children: React.ReactNode, prefix = ""): React.ReactNode[] {
  return React.Children.toArray(children).flatMap((child) => {
    if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return [child];
    const key = `${prefix}${child.key ?? ""}`;
    if (child.type === React.Fragment) return flatten(child.props.children, `${key}/`);
    return [prefix ? React.cloneElement(child, { key }) : child];
  });
}

function rankOf(node: React.ReactNode): number | null {
  if (!React.isValidElement<{ variant?: string | null; size?: string | null }>(node) || node.type !== Button) return null;
  if (node.props.size === "icon") return null;
  return RANK[node.props.variant ?? "default"] ?? null;
}

/** 단추만 종류 차례로 다시 세운다. */
export function orderButtons(children: React.ReactNode): React.ReactNode[] {
  const nodes = flatten(children);
  const buttons = nodes
    .map((node) => ({ node, rank: rankOf(node) }))
    .filter((entry): entry is { node: React.ReactNode; rank: number } => entry.rank !== null)
    .sort((a, b) => a.rank - b.rank);
  let next = 0;
  return nodes.map((node) => (rankOf(node) === null ? node : buttons[next++]!.node));
}

export interface ButtonRowProps extends React.HTMLAttributes<HTMLElement> {
  /** 글 안에 서는 줄이면 `span`. */
  as?: "div" | "span";
}

export const ButtonRow = React.forwardRef<HTMLElement, ButtonRowProps>(
  ({ as = "div", className, children, ...props }, ref) =>
    React.createElement(
      as,
      { ...props, ref, className: cn("flex flex-wrap items-center gap-2", className) },
      ...orderButtons(children)
    )
);
ButtonRow.displayName = "ButtonRow";
