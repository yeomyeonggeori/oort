import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createProject, listProjects, projectQueryKeys } from "@momo/core/features/projects/api";
import { PROJECT_GOAL_MAX, PROJECT_NAME_MAX, type Project, type ProjectTemplate } from "@momo/core/features/projects/model";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { ApiError } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { Switch } from "@/design/ui/switch";
import { useProjectPanes } from "./useProjectPanes";
import { RadioTile } from "@/design/ui/radio-tile";
import { useOffline } from "@/features/common/useOffline";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useImeEnter } from "./useImeEnter";

// Reading this as: the 새 프로젝트 dialog for internal team users on web + Tauri, density 7/10, motion 1/10.
//
// 이름 · 목표 · 종류까지만 묻고(확정 화면 「새 프로젝트」), 만든 뒤 「사람과 에이전트」로 간다: 멤버 · 쓸 에이전트 · 단계마다 맡는 쪽은
// 자리가 있어야 정할 수 있다(서버가 만들기에 받지 않는다). 확정 화면의 「결정하는 곳」 · 「채널」은 서버에 길이 없어 두지 않는다.

/** 만들 때의 단계. 서버의 본 둘과 같은 차례다. `person`이 사람이 확인하는 단계다. */
const TEMPLATES = [
  { id: "development", label: "workItems.project.development", stages: ["workItems.project.stageDecide", "workItems.project.stageBuild", "workItems.project.stageReview", "workItems.project.stageConfirm", "workItems.project.stageRelease"] },
  { id: "writing", label: "workItems.project.writing", stages: ["workItems.project.stageChoose", "workItems.project.stageWrite", "workItems.project.stagePolish", "workItems.project.stageConfirm", "workItems.project.stageSend"] },
] as const satisfies readonly { id: ProjectTemplate; label: PlainMessageKey; stages: readonly PlainMessageKey[] }[];
const PERSON_STAGE = 3;

export function NewProject({ open, opener, onOpenChange, onMade }: { open: boolean; opener: HTMLElement | null; onOpenChange: (open: boolean) => void; onMade: (id: string) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <Form opener={opener} onClose={() => onOpenChange(false)} onMade={onMade} /> : null}
    </Dialog>
  );
}

function Form({ opener, onClose, onMade }: { opener: HTMLElement | null; onClose: () => void; onMade: (id: string) => void }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const client = useQueryClient();
  const offline = useOffline();
  const formId = useId();
  const ime = useImeEnter();
  const available = useProjectPanes()?.available === true;
  const [personal, setPersonal] = useState(false);
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [template, setTemplate] = useState<ProjectTemplate>("development");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const sending = useRef(false);
  // 보내는 동안 창을 닫았으면 만든 것은 목록에만 서고, 보던 화면을 옮기지 않는다.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);
  /** 답을 못 받은 만들기 앞의 목록. 있으면 다시 누를 때 그 사이 생긴 것이 있는지 먼저 본다. */
  const before = useRef<ReadonlySet<string> | null>(null);
  const listKey = projectQueryKeys.list(workspaceId);

  const make = async (): Promise<Project> => {
    const title = name.trim();
    if (before.current !== null) {
      const now = await listProjects(workspaceId);
      const born = now.find((p) => !before.current!.has(p.id) && p.name === title && p.myRole === "lead" && Boolean(p.personalOwnerId) === personal);
      if (born) return born;
    } else {
      before.current = new Set((client.getQueryData<Project[]>(listKey) ?? []).map((p) => p.id));
    }
    const detail = await createProject(workspaceId, { name: title, goal: goal.trim() || null, template, personal });
    client.setQueryData(projectQueryKeys.one(workspaceId, detail.project.id), detail);
    return detail.project;
  };
  const submit = async () => {
    if (sending.current || offline || (personal && !available) || name.trim() === "") return;
    sending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const made = await make();
      // 목록이 정본이라, 만든 것이 목록에 선 뒤에 연다. 먼저 열면 「찾을 수 없어요」가 잠깐 선다.
      client.setQueryData<Project[]>(listKey, (old) => [made, ...(old ?? []).filter((p) => p.id !== made.id)]);
      await client.refetchQueries({ queryKey: listKey });
      if (shown.current) {
        onClose();
        onMade(made.id);
      }
    } catch (error) {
      // 서버가 거절한 것은 생기지 않았다. 답을 못 받았거나 서버가 넘어진 것만 생겼을 수 있다.
      if (error instanceof ApiError && error.status < 500) before.current = null;
      else void client.invalidateQueries({ queryKey: listKey });
      setFailed(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };
  const field = {
    ...ime.handlers,
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (ime.owns(event) && event.key === "Enter") event.preventDefault();
    },
  };
  return (
    <DialogContent opener={opener} aria-describedby={undefined} data-testid="new-project">
      <DialogHeader title={formatMessage("workItems.project.create")} />
      <DialogBody>
        <form id={formId} onSubmit={onSubmit} className="project-form">
          <label>
            <span>{formatMessage("workItems.project.name")}</span>
            <Input autoFocus maxLength={PROJECT_NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} {...field} data-testid="new-project-name" />
          </label>
          <label>
            <span>{formatMessage("workItems.project.goal")}</span>
            <Input maxLength={PROJECT_GOAL_MAX} placeholder={formatMessage("workItems.project.goalHint")} value={goal} onChange={(e) => setGoal(e.target.value)} {...field} />
          </label>
          {available || personal ? (
            <div className="flex items-center justify-between gap-2">
              <span>{formatMessage("workItems.panes.personal")}</span>
              <Switch aria-label={formatMessage("workItems.panes.personal")} checked={personal} onCheckedChange={setPersonal} />
            </div>
          ) : null}
          <fieldset className="project-tiles">
            <legend>{formatMessage("workItems.project.kind")}</legend>
            {TEMPLATES.map(({ id, label, stages }) => (
              <RadioTile key={id} name={`${formId}-kind`} value={id} checked={template === id} onSelect={() => setTemplate(id)} className="project-tile">
                <b>{formatMessage(label)}</b>
                <ol>
                  {stages.map((stage, i) => <li key={stage} data-person={i === PERSON_STAGE ? "" : undefined}>{formatMessage(stage)}</li>)}
                </ol>
              </RadioTile>
            ))}
          </fieldset>
        </form>
      </DialogBody>
      <DialogFooter
        leading={failed ? <p role="alert" className="text-meta text-danger">{formatMessage("workItems.project.createFailed")}</p>
          : offline ? <p className="text-meta text-ink-muted">{formatMessage("workItems.offline.writeLater")}</p> : undefined}
        cancelLabel={formatMessage("workItems.create.cancel")}
        onCancel={onClose}
        primaryLabel={formatMessage("workItems.create.submit")}
        primaryType="submit"
        primaryForm={formId}
        primaryBusy={busy}
        primaryDisabled={offline || (personal && !available) || name.trim() === ""}
        primaryTestId="new-project-submit"
      />
    </DialogContent>
  );
}
