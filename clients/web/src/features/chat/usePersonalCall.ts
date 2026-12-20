import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  resendPersonalAgentCall,
  type PersonalAgentCall,
  type PersonalAgentCallResult,
} from "@momo/core/features/auth/personalAgentCall";
import type { RosterMember } from "@momo/core/lib/api";
import { callReadiness, type CallReadiness } from "@momo/core/features/auth/callReadiness";
import { listDeviceKeys } from "@momo/core/features/auth/deviceKeys";
import { resolveServerBaseUrl } from "@momo/core/features/settings/api";
import {
  workHostOwnership,
  type WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import { desktopDeviceKey, desktopWorkHost, isDesktop } from "@/lib/tauri";
import { accountClaimOf, currentAccountClaim, getAccountLedger } from "@/lib/session";
import {
  DEVICE_KEY_LOCAL_QUERY_KEY,
  DEVICE_KEYS_QUERY_KEY,
  THIS_MAC_QUERY_KEY,
} from "@/features/settings/deviceKeysShared";
import { desktopSigner, useHumanControlSigning } from "@/features/work/signedWork";
import { useWorkHosts } from "@/features/work/useWorkSessions";
import {
  callTargetFor,
  flagOffSigner,
  myPersonalAgent,
  pickCallHost,
  type PersonalCallSpec,
} from "@/features/work/personalAgentCalling";

/** 컴포저 아래에 남는 호출 결과. 메시지는 이미 보내진 뒤의 일이다. */
export interface CallNotice {
  channelId: string;
  call: PersonalAgentCall;
  /** 같은 서명을 다시 보내는 중. */
  retrying: boolean;
}

export interface PersonalCallController {
  /** 이 글이 내 개인 에이전트를 부르면 호출 계획, 아니면 null(그냥 보낸다). */
  planFor: (text: string) => PersonalCallSpec | null;
  notice: CallNotice | null;
  /** 같은 서명 그대로 다시 보낸다 — 새로 서명하지도, 메시지를 다시 보내지도 않는다. */
  retry: () => void;
  dismiss: () => void;
  /** 새 전송이 시작되면 지난 결과는 치운다. */
  clear: () => void;
}

/**
 * 컴포저의 「내 개인 에이전트 부르기」 (#3653). 내 개인 에이전트가 로스터에 있을 때만 내 맥
 * 목록을 읽는다 — 없으면 네트워크도, 서명 컨텍스트도 건드리지 않는다.
 */
export function usePersonalCall(input: {
  workspaceId: string;
  channelId: string | null;
  channelKind: string | undefined;
  members: RosterMember[];
  selfId: string;
  dmAgent: RosterMember | null;
}): PersonalCallController {
  const { workspaceId, channelId, channelKind, members, selfId, dmAgent } = input;
  const hasPersonal = useMemo(
    () => members.some((member) => myPersonalAgent(member, selfId) !== null),
    [members, selfId]
  );
  const desktop = isDesktop();
  const hosts = useWorkHosts(workspaceId, undefined, hasPersonal);
  const signing = useHumanControlSigning(workspaceId, hasPersonal && desktop);
  const host = useMemo(() => pickCallHost(hosts.data, selfId), [hosts.data, selfId]);
  const readiness = useCallReadiness({
    workspaceId,
    selfId,
    desktop,
    enabled: hasPersonal,
    hosts: hosts.data,
    signatureRequired: signing.signatureRequired,
  });

  const [notice, setNotice] = useState<CallNotice | null>(null);
  // 결과는 낙관적 echo가 확정될 때 오고, 그때 이미 다른 방에 있을 수 있다.
  const channelRef = useRef(channelId);
  useEffect(() => {
    channelRef.current = channelId;
    setNotice((current) => (current !== null && current.channelId !== channelId ? null : current));
  }, [channelId]);

  const onResult = useCallback((result: PersonalAgentCallResult) => {
    setNotice({ channelId: result.message.channelId, call: result.call, retrying: false });
  }, []);

  // 데스크탑이고 서버가 서명 요구를 껐다고 이미 아는 경우만 Touch ID를 건너뛴다. 모르면(null)
  // 서버가 정한다 — 서명 요구를 꺼진 것으로 읽지 않는다.
  const signer = useMemo(() => {
    if (!desktop) return null;
    if (signing.signatureRequired === false) return flagOffSigner();
    return desktopSigner(workspaceId);
  }, [desktop, signing.signatureRequired, workspaceId]);

  const planFor = useCallback(
    (text: string): PersonalCallSpec | null => {
      if (!hasPersonal) return null;
      const agent = callTargetFor({ text, members, selfId, dmAgent });
      if (agent === null) return null;
      return {
        agent,
        host,
        signer,
        audience: channelKind === "dm" ? "dm" : "channel",
        onResult,
        readiness: readiness(agent.harness),
      };
    },
    [hasPersonal, members, selfId, dmAgent, host, signer, channelKind, onResult, readiness]
  );

  const noticeRef = useRef(notice);
  noticeRef.current = notice;
  const retry = useCallback(() => {
    const current = noticeRef.current;
    if (current === null || current.retrying) return;
    const call = current.call;
    if (call.state !== "not_delivered" || call.signed === null) return;
    const signed = call.signed;
    setNotice({ ...current, retrying: true });
    void resendPersonalAgentCall(workspaceId, signed).then((next) => {
      // 다시 보내는 사이 방을 옮겼으면 그 방의 줄로 되살리지 않는다.
      if (channelRef.current !== current.channelId) {
        setNotice((now) => (now !== null && now.channelId === current.channelId ? null : now));
        return;
      }
      setNotice({ channelId: current.channelId, call: next, retrying: false });
    });
  }, [workspaceId]);

  const dismiss = useCallback(() => setNotice(null), []);
  return { planFor, notice, retry, dismiss, clear: dismiss };
}

/**
 * 「부를 준비」의 재료 넷을 모아 코어 판정(`callReadiness`)에 넘긴다(#6739).
 *
 * 새로 나가는 요청이 없다: 서명 요구 값과 내 맥 목록은 위에서 이미 읽는 것이고, 서버의 기기 키
 * 목록은 **캐시에 있으면 읽기만** 한다(설정 「지시 서명」 카드가 읽어 둔 것 — 없으면 「모름」).
 * 이 맥의 두 상태는 맥 앱 셸에 묻는 것이라 네트워크가 아니고, 내 개인 에이전트가 있는 맥 앱에서만 묻는다.
 * 내 개인 에이전트가 없으면 아무것도 묻지 않는다.
 */
function useCallReadiness(input: {
  workspaceId: string;
  selfId: string;
  desktop: boolean;
  enabled: boolean;
  hosts: Parameters<typeof callReadiness>[0]["hosts"];
  signatureRequired: boolean | null;
}): (harness: string) => CallReadiness {
  const { workspaceId, selfId, desktop, enabled, hosts, signatureRequired } = input;
  const shell = enabled && desktop;
  const deviceLocal = useQuery({
    queryKey: DEVICE_KEY_LOCAL_QUERY_KEY(workspaceId),
    queryFn: async () => {
      const status = await desktopDeviceKey.status(workspaceId);
      if (!status) throw "unsupported_platform";
      return status;
    },
    enabled: shell,
    retry: false,
    staleTime: 15_000,
  });
  // 읽기만: `enabled: false`라 이 훅은 서버에 묻지 않는다. 설정 카드가 읽어 둔 값이 있으면 그 값.
  const deviceKeys = useQuery({
    queryKey: DEVICE_KEYS_QUERY_KEY(workspaceId),
    queryFn: () => listDeviceKeys(workspaceId),
    enabled: false,
  });
  const thisMac = useQuery({
    queryKey: THIS_MAC_QUERY_KEY,
    queryFn: async () => {
      const status = await desktopWorkHost.status();
      if (!status) throw "unsupported_platform";
      return status;
    },
    enabled: shell,
    retry: false,
    staleTime: 15_000,
  });

  return useCallback(
    (harness: string): CallReadiness => {
      const signingDevice: Parameters<typeof callReadiness>[0]["signingDevice"] = !desktop
        ? { kind: "none" }
        : deviceLocal.data
          ? { kind: "value", value: { local: deviceLocal.data, keys: deviceKeys.data } }
          : { kind: "unknown" };
      let localHost: Parameters<typeof callReadiness>[0]["localHost"] = { kind: "none" };
      if (desktop) {
        const status = thisMac.data;
        if (status) {
          // 설정 「이 맥」 카드와 같은 규칙으로 누가 등록했는지 읽는다.
          const accounts = (getAccountLedger()?.rows ?? [])
            .map((line) => accountClaimOf(line.slot))
            .filter((account): account is WorkHostAccount => account !== null);
          const ownership = workHostOwnership(status, currentAccountClaim(), accounts);
          localHost = {
            kind: "value",
            value: { status, ownership, allowedTools: status.allowedTools ?? null },
          };
        } else {
          localHost = { kind: "unknown" };
        }
      }
      return callReadiness({
        client: desktop ? "desktop" : "browser",
        signatureRequired,
        signingDevice,
        localHost,
        hosts,
        selfId,
        workspaceId,
        serverOrigin: resolveServerBaseUrl(),
        harness,
      });
    },
    [desktop, deviceLocal.data, deviceKeys.data, thisMac.data, signatureRequired, hosts, selfId, workspaceId]
  );
}
