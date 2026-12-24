import type { LocaleService, MessageKey, PlainMessageKey } from "@momo/core/i18n";
import { formatFailureWithReason, type NetworkErrorRef } from "@momo/core/lib/http";

type ChannelFailure = {
  kind: string;
  key: MessageKey;
  values?: { reason: string };
  reasonRef?: NetworkErrorRef;
};

const FIXED_NETWORK_COPY: Readonly<Partial<Record<MessageKey, PlainMessageKey>>> = {
  "channels.browse.loadNetwork": "channels.browse.loadNetworkFixed",
  "channels.browse.joinNetwork": "channels.browse.joinNetworkFixed",
  "channels.browse.switchNetwork": "channels.browse.switchNetworkFixed",
  "channels.preview.loadNetwork": "channels.preview.loadNetworkFixed",
  "channels.rename.network": "channels.rename.networkFixed",
  "channels.archive.network": "channels.archive.networkFixed",
};

/** 전송층의 한국어 문장을 끼우지 않고, 선택한 화면 언어의 완성 문장으로 실패를 말한다. */
export function channelFailureText(
  locale: LocaleService,
  failure: ChannelFailure
): string {
  const formatMessage = locale.formatMessage;
  const fixedKey = failure.kind === "network" ? FIXED_NETWORK_COPY[failure.key] : undefined;
  return fixedKey === undefined || locale.context.messageLocale === "ko-KR"
    ? formatFailureWithReason(formatMessage, failure)
    : formatMessage(fixedKey);
}
