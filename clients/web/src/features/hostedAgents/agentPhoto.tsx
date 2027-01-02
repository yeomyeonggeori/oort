import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Camera } from "lucide-react";
import { MEMBER_AVATAR_MIMES } from "@momo/core/lib/api";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { memberAvatarPickError } from "@/features/settings/memberAvatarCopy";
import { uploadAgentAvatar } from "@/features/settings/uploadMyAvatar";
import { readAsDataUrl } from "@/features/sidebar/avatarImageStore";
import { primeMemberAvatar } from "@/features/sidebar/useMemberAvatar";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { hostedWorkspaceQuery } from "./hostedCredentialScope";

// =============================================================================
// 데려오는 에이전트의 사진 (#8092). 고를 때는 아직 그 에이전트가 없다: 고른 파일은 창이 들고 있다가, 만든 뒤 받은 멤버 id로 올린다.
//
// 사진은 데려오는 일을 막지 않는다. 올리기를 기다리지 않고, 실패하면 「사진만 못 올렸어요 · 다시」 한 줄이 선다. 올리는 길과 검사는 내 프로필 사진과
// 같다. 서버가 받지 않으면(옛 서버) 자리도 없다.
// =============================================================================

export interface AgentPhoto {
  /** 이 서버가 에이전트의 사진을 받는다. */
  offered: boolean;
  preview: string | null;
  pickError: PlainMessageKey | null;
  pick: (file: File) => void;
  /** 만든 직후 한 번. 고른 사진이 없으면 아무 일도 없다. */
  send: (agentId: string) => void;
  failed: boolean;
  sending: boolean;
  again: () => void;
}

export function useAgentPhoto(workspaceId: string, enabled = true): AgentPhoto {
  const client = useQueryClient();
  const offered = useGuardedCachedQuery({ ...hostedWorkspaceQuery(workspaceId), enabled }).data?.agentAvatarEditable === true;
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [pickError, setPickError] = useState<PlainMessageKey | null>(null);
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const target = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const upload = (agentId: string, chosen: File) => {
    target.current = agentId;
    setState("sending");
    // 창을 닫아도 올리던 사진은 끝까지 간다. 명부만 다시 읽으면 얼굴이 바뀐다.
    void uploadAgentAvatar(workspaceId, agentId, chosen)
      .then(async (media) => {
        await primeMemberAvatar(media.avatarUrl, chosen).catch(() => undefined);
        void client.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
        if (alive.current) setState("idle");
      })
      .catch(() => {
        if (alive.current) setState("failed");
      });
  };

  return {
    offered,
    preview,
    pickError,
    pick: (chosen) => {
      const problem = memberAvatarPickError(chosen);
      setPickError(problem);
      if (problem !== null) return;
      setFile(chosen);
      void readAsDataUrl(chosen).then(
        (url) => alive.current && setPreview(url),
        () => alive.current && setPickError("settings.avatar.unusable")
      );
    },
    send: (agentId) => {
      if (offered && file !== null) upload(agentId, file);
    },
    failed: state === "failed",
    sending: state === "sending",
    again: () => {
      if (file !== null && target.current !== null && state !== "sending") upload(target.current, file);
    },
  };
}

/** 이름 칸 옆의 사진 자리. 고르기 전에는 그 에이전트의 얼굴이 서고, 귀퉁이의 사진기가 누르는 곳임을 말한다. */
export function AgentPhotoSlot({ photo, name, face, disabled = false }: {
  photo: AgentPhoto;
  name: string;
  /** 사진을 고르기 전의 얼굴. */
  face: ReactNode;
  disabled?: boolean;
}) {
  const formatMessage = useFormatMessage();
  const input = useRef<HTMLInputElement>(null);
  return (
    <span className="relative flex shrink-0">
      {/* 사진 한 장이 곧 단추다. 공용 단추의 알약 모양으로는 얼굴을 덮을 수 없어 안쪽 여백만 없앤다. */}
      <Button
        type="button"
        variant="secondary"
        data-narrow-face=""
        className={cn("size-objet-medium rounded-full p-0", disabled && "opacity-50")}
        aria-label={formatMessage("hostedAgents.photo.pickAria", { name })}
        aria-disabled={disabled || undefined}
        aria-describedby={photo.pickError === null ? undefined : "agent-photo-error"}
        onClick={() => {
          if (!disabled) input.current?.click();
        }}
        data-testid="agent-photo"
      >
        <span className="grid size-full place-items-center overflow-hidden rounded-full">
          {photo.preview !== null ? (
            <img src={photo.preview} alt="" className="size-full object-cover" data-testid="agent-photo-preview" />
          ) : (
            face
          )}
        </span>
      </Button>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-1 -right-1 grid size-6 place-items-center rounded-full border border-line bg-surface text-ink"
      >
        <Camera className="size-3" />
      </span>
      <input
        ref={input}
        type="file"
        accept={MEMBER_AVATAR_MIMES.join(",")}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          event.target.value = "";
          if (chosen && !disabled) photo.pick(chosen);
        }}
        data-testid="agent-photo-input"
      />
    </span>
  );
}

/** 고른 파일을 쓸 수 없는 까닭. 이름 칸 아래에 선다. */
export function AgentPhotoPickError({ photo }: { photo: AgentPhoto }) {
  const formatMessage = useFormatMessage();
  return photo.pickError === null ? null : (
    <p id="agent-photo-error" role="alert" className="break-keep text-meta text-danger" data-testid="agent-photo-error">
      {formatMessage(photo.pickError)}
    </p>
  );
}

/** 「사진만 못 올렸어요 · 다시」. 데려오는 일은 그대로 이어진다. */
export function AgentPhotoFailed({ photo }: { photo: AgentPhoto }) {
  const formatMessage = useFormatMessage();
  if (!photo.failed) return null;
  return (
    <p role="status" className="flex flex-wrap items-center gap-1 text-meta text-ink-muted" data-testid="agent-photo-failed">
      {formatMessage("hostedAgents.photo.failed")}
      <span aria-hidden="true">·</span>
      <Button type="button" variant="ghost" size="sm" data-narrow-face="" className="tap-target px-1 text-ink" onClick={photo.again} data-testid="agent-photo-again">
        {formatMessage("hostedAgents.photo.again")}
      </Button>
    </p>
  );
}
