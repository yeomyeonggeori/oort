import { lazyScreen } from "@/features/common/lazyScreen";

// 채널 카드와 그 재료(#4276)는 첫 화면에 필요하지 않다. 셸이 선 뒤에 받고, 못 받으면 카드가 없을 뿐이다.

export const ChannelActivityCard = lazyScreen(() => import("./ChannelActivityCard").then((m) => m.ChannelActivityCard), {
  frame: () => null,
});
export const LatestLinesSync = lazyScreen(() => import("./LatestLinesSync").then((m) => m.LatestLinesSync), {
  frame: () => null,
});
