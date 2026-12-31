import { useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { ProjectGroup } from "@momo/core/features/projects/panes";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { Switch } from "@/design/ui/switch";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useImeEnter } from "./useImeEnter";
import type { PaneModel } from "./useProjectPanes";

export function ProjectGroupDialog({ model, group, opener, close }: {
  model: PaneModel; group: ProjectGroup | null; opener: HTMLElement | null; close: () => void;
}) {
  const format = useFormatMessage();
  const ime = useImeEnter();
  const form = useId();
  const initial = group ? model.groups.findIndex((g) => g.id === group.id) : model.groups.length;
  const [position, setPosition] = useState(initial);
  const [ids, setIds] = useState(group?.projectIds ?? []);
  const [name, setName] = useState(group?.name ?? "");
  const sent = useRef<{ body: string; id: string } | null>(null);
  const invalid = !name.trim() || initial < 0 || model.offline;
  const submit = async () => {
    if (invalid || model.saving) return;
    const change = {
      ...(group?.name === name.trim() ? {} : { name: name.trim() }),
      ...(!group || position !== initial ? { position } : {}),
      ...(group?.projectIds === ids ? {} : { projectIds: ids }),
    };
    const body = JSON.stringify(change);
    if (sent.current?.body !== body) sent.current = { body, id: crypto.randomUUID() };
    if (await model.save(group?.id ?? null, { ...change, clientRequestId: sent.current.id })) close();
  };
  const total = model.groups.length + (group ? 0 : 1);
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !model.saving) close(); }}>
      <DialogContent opener={opener} aria-describedby={undefined} data-testid="pane-group-dialog">
        <DialogHeader title={format(group ? "workItems.panes.editGroup" : "workItems.panes.newGroup")} />
        <DialogBody>
          <form id={form} className="project-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <label>
              <span>{format("workItems.panes.groupName")}</span>
              <Input autoFocus value={name} onChange={(event) => setName(event.target.value)} {...ime.handlers}
                onKeyDown={(event) => { if (ime.owns(event) && event.key === "Enter") event.preventDefault(); }} />
            </label>
            {total > 1 ? (
              <div className="flex items-center gap-1">
                <span className="mr-2 text-meta text-ink-muted" aria-live="polite" data-numeric="">{position + 1} / {total}</span>
                <IconButton size="sm" className="tap-target" label={format("workItems.project.moveUp")} disabled={position === 0} onClick={() => setPosition(position - 1)}><ArrowUp aria-hidden="true" /></IconButton>
                <IconButton size="sm" className="tap-target" label={format("workItems.project.moveDown")} disabled={position >= total - 1} onClick={() => setPosition(position + 1)}><ArrowDown aria-hidden="true" /></IconButton>
              </div>
            ) : null}
            {model.projects.length ? <fieldset>
              <legend className="mb-2 text-label font-semibold">{format("workItems.project.title")}</legend>
              {model.projects.map((p) => (
                <div key={p.id} className="flex min-h-control items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-label">{p.name}</span>
                  <Switch aria-label={p.name} checked={ids.includes(p.id)}
                    onCheckedChange={(on) => setIds(on ? [...ids, p.id] : ids.filter((id) => id !== p.id))} />
                </div>
              ))}
            </fieldset> : null}
          </form>
        </DialogBody>
        <DialogFooter cancelLabel={format("workItems.create.cancel")} onCancel={close} cancelDisabled={model.saving}
          leading={model.offline || model.writeError ? <span role="alert" className="text-meta text-danger">{format(model.offline ? "workItems.offline.writeBlocked" : "workItems.write.failed")}</span> : null}
          primaryType="submit" primaryForm={form} primaryDisabled={invalid} primaryBusy={model.saving}
          primaryLabel={format(group ? "common.action.save" : "workItems.create.submit")} />
      </DialogContent>
    </Dialog>
  );
}
