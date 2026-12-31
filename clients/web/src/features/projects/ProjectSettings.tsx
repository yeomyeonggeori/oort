import { setNewsChannel } from "@momo/core/features/projects/newsApi";
import { NewsChannelField, NewsChannelSummary } from "./NewsChannelField";
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowDown, ArrowUp, CalendarDays, Plus, X } from "lucide-react";
import { createMilestone, updateMilestone, updateProject } from "@momo/core/features/projects/api";
import { localDay, PROJECT_ACTIVE_MAX, PROJECT_GOAL_MAX, PROJECT_NAME_MAX, type ProjectDetail } from "@momo/core/features/projects/model";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { Calendar } from "@/design/ui/calendar";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { useImeEnter } from "./useImeEnter";
import { useProjectWrite } from "./useProjectWrite";

// Reading this as: the 프로젝트 설정 dialog (name, goal, milestones, how many at a time) for internal team users on web + Tauri, density 7/10, motion 1/10.
//
// 이름 · 목표 · 덩어리 (#8202). 덩어리의 자리는 확정 화면에서 목록의 묶음 머리지만, 업무의 덩어리를 서버가 아직 주지 않아 목록에 묶음이 없다.
// 그때까지 여기서 만들고 고친다. 덩어리를 지우는 길은 서버에 없어서 단추도 없다(새로 더한 줄만 뺄 수 있다).
// 「저장」은 바뀐 것만 차례로 보낸다. 가운데에서 실패하면 창이 남고, 다시 누르면 남은 것만 간다.

interface Row { key: string; id: string | null; name: string; dueDate: string | null }
const DAY = { month: "long", day: "numeric" } as const;
const ACTIVE = Array.from({ length: PROJECT_ACTIVE_MAX }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));

export function ProjectSettings({ detail, opener, open, onOpenChange }: { detail: ProjectDetail; opener: HTMLElement | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  const format = useFormatMessage();
  if (detail.project.myRole !== "lead") return null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && detail.project.archived ? (
        <DialogContent opener={opener} aria-describedby={undefined}>
          <DialogHeader title={format("workItems.project.settings")} />
          <DialogBody>{detail.newsChannel && <NewsChannelSummary current={detail.newsChannel} />}</DialogBody>
          <DialogFooter cancelLabel={format("workItems.icon.close")} />
        </DialogContent>
      ) : open ? <Form detail={detail} opener={opener} onClose={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}

function Form({ detail, opener, onClose }: { detail: ProjectDetail; opener: HTMLElement | null; onClose: () => void }) {
  const formatMessage = useFormatMessage();
  const { workspaceId } = useSession();
  const projectId = detail.project.id;
  const write = useProjectWrite(workspaceId, projectId);
  const [picked, setPicked] = useState<string>();
  const [disconnecting, setDisconnecting] = useState(false);
  const failed = write.failure("settings");
  const busy = write.busy("settings");
  const changeConnection = async (channelId: string | null) => {
    if (await write.run("settings", async () => {
      const newsChannel = await setNewsChannel(workspaceId, projectId, channelId);
      return { ...detail, newsChannel };
    }, "workItems.news.failed")) {
      setDisconnecting(false);
      setPicked(undefined);
    }
  };
  const formId = useId();
  const ime = useImeEnter();
  const [name, setName] = useState(detail.project.name);
  const [goal, setGoal] = useState(detail.project.goal ?? "");
  const [maxActive, setMaxActive] = useState(detail.project.maxActive);
  const limitId = useId();
  const [rows, setRows] = useState<Row[]>(() => detail.milestones.map((m) => ({ key: m.id, id: m.id, name: m.name, dueDate: m.dueDate })));
  // 연 때의 모습. 창이 열린 동안에도 프로젝트는 다시 읽힌다: 지금 것과 견주면 그 사이 남이 바꾼 것을 옛 값으로 되돌려 보낸다.
  const base = useRef({ name: detail.project.name, goal: detail.project.goal, maxActive: detail.project.maxActive, milestones: detail.milestones.map(({ id, name: label, dueDate }) => ({ id, name: label, dueDate })) });
  const added = useRef(0);
  const change = (key: string, next: Partial<Row>) => setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...next } : r)));
  const move = (at: number, by: -1 | 1) => setRows((prev) => {
    const next = [...prev];
    const [row] = next.splice(at, 1);
    next.splice(at + by, 0, row!);
    return next;
  });

  const save = async (): Promise<ProjectDetail | void> => {
    const from = base.current;
    let now: ProjectDetail | undefined;
    const title = name.trim();
    const aim = goal.trim() || null;
    if (title !== from.name || aim !== from.goal || maxActive !== from.maxActive) {
      now = await updateProject(workspaceId, projectId, { ...(title !== from.name ? { name: title } : {}), ...(aim !== from.goal ? { goal: aim } : {}), ...(maxActive !== from.maxActive ? { maxActive } : {}) });
      from.name = title;
      from.goal = aim;
      from.maxActive = maxActive;
    }
    // 이름이 빈 새 줄은 만들려다 만 것이다.
    const wanted = rows.filter((r) => r.id !== null || r.name.trim() !== "");
    const ids: string[] = [];
    for (const row of wanted) {
      const label = row.name.trim();
      if (row.id === null) {
        const known = new Set([...detail.milestones, ...from.milestones].map((m) => m.id));
        now = await createMilestone(workspaceId, projectId, { name: label, dueDate: row.dueDate });
        const fresh = now.milestones.filter((m) => !known.has(m.id)).reverse();
        const born = (fresh.find((m) => m.name === label) ?? fresh[0])!.id;
        from.milestones.push({ id: born, name: label, dueDate: row.dueDate });
        // 뒤에서 실패해도 다시 누를 때 또 만들지 않게, 생긴 것을 바로 적어 둔다.
        change(row.key, { id: born });
        ids.push(born);
        continue;
      }
      ids.push(row.id);
      const old = from.milestones.find((m) => m.id === row.id)!;
      const renamed = label !== "" && label !== old.name;
      if (renamed || row.dueDate !== old.dueDate) {
        now = await updateMilestone(workspaceId, projectId, row.id, { ...(renamed ? { name: label } : {}), ...(row.dueDate !== old.dueDate ? { dueDate: row.dueDate } : {}) });
        if (renamed) old.name = label;
        old.dueDate = row.dueDate;
      }
    }
    for (const [i, id] of ids.entries()) {
      if (from.milestones[i]?.id === id) continue;
      now = await updateMilestone(workspaceId, projectId, id, { position: i + 1 });
      const [moved] = from.milestones.splice(from.milestones.findIndex((m) => m.id === id), 1);
      from.milestones.splice(i, 0, moved!);
    }
    if (picked && detail.newsChannel && picked !== detail.newsChannel.channel?.channelId) {
      const newsChannel = await setNewsChannel(workspaceId, projectId, picked);
      return { ...(now ?? detail), newsChannel };
    }
    return now;
  };
  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (disconnecting || name.trim() === "") return;
    if (await write.run("settings", save, picked ? "workItems.news.failed" : undefined)) onClose();
  };
  const field = {
    ...ime.handlers,
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (ime.owns(event) && event.key === "Enter") event.preventDefault();
    },
  };
  if (disconnecting && detail.newsChannel?.linked) {
    return (
      <DialogContent opener={opener} aria-describedby={undefined}>
        <DialogHeader title={formatMessage("workItems.news.channel")} />
        <DialogBody>
          {detail.newsChannel.channel && <p className="truncate">#{detail.newsChannel.channel.name}</p>}
          {failed && <p role="alert" className="text-meta text-danger">{formatMessage(failed)}</p>}
        </DialogBody>
        <DialogFooter
          cancelLabel={formatMessage("workItems.create.cancel")}
          onCancel={() => { write.clear(); setDisconnecting(false); }}
          cancelDisabled={busy}
          primaryLabel={formatMessage("workItems.news.disconnect")}
          primaryTone="destructive"
          primaryBusy={busy}
          onPrimary={() => void changeConnection(null)}
        />
      </DialogContent>
    );
  }
  const milestoneName = formatMessage("workItems.project.milestoneName");
  const upWord = formatMessage("workItems.project.moveUp");
  const downWord = formatMessage("workItems.project.moveDown");
  const removeWord = formatMessage("workItems.project.remove");
  return (
    <DialogContent opener={opener} aria-describedby={undefined} data-testid="project-settings">
      <DialogHeader title={formatMessage("workItems.project.settings")} />
      <DialogBody>
        <form id={formId} onSubmit={(event) => void onSubmit(event)} className="project-form">
          <label>
            <span>{formatMessage("workItems.project.name")}</span>
            <Input autoFocus maxLength={PROJECT_NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} {...field} />
          </label>
          <label>
            <span>{formatMessage("workItems.project.goal")}</span>
            <Input maxLength={PROJECT_GOAL_MAX} placeholder={formatMessage("workItems.project.goalHint")} value={goal} onChange={(e) => setGoal(e.target.value)} {...field} />
          </label>
          {detail.newsChannel && (
            <NewsChannelField
              workspaceId={workspaceId}
              current={detail.newsChannel}
              picked={picked}
              onPick={setPicked}
              busy={busy}
              onResume={(id) => void changeConnection(id)}
              onDisconnect={() => { write.clear(); setDisconnecting(true); }}
            />
          )}
          <fieldset className="project-milestone-rows">
            <legend>{formatMessage("workItems.property.milestone")}</legend>
            {rows.map((row, at) => (
              <div key={row.key} className="project-milestone-row">
                <Input
                  autoFocus={row.id === null && row.name === ""}
                  maxLength={PROJECT_NAME_MAX}
                  aria-label={milestoneName}
                  placeholder={milestoneName}
                  value={row.name}
                  onChange={(e) => change(row.key, { name: e.target.value })}
                  {...field}
                />
                <DatePick value={row.dueDate} name={row.name} onPick={(dueDate) => change(row.key, { dueDate })} />
                <span className="project-milestone-moves">
                  <IconButton size="sm" tooltip={false} label={[row.name, upWord].join(", ")} disabled={at === 0} className="tap-target text-icon" onClick={() => move(at, -1)}><ArrowUp aria-hidden="true" /></IconButton>
                  <IconButton size="sm" tooltip={false} label={[row.name, downWord].join(", ")} disabled={at === rows.length - 1} className="tap-target text-icon" onClick={() => move(at, 1)}><ArrowDown aria-hidden="true" /></IconButton>
                  {row.id === null ? (
                    <IconButton size="sm" tooltip={false} label={[row.name, removeWord].join(", ")} className="tap-target text-icon" onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}><X aria-hidden="true" /></IconButton>
                  ) : null}
                </span>
              </div>
            ))}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="tap-target justify-self-start font-normal text-ink-muted"
              onClick={() => { added.current += 1; setRows((prev) => [...prev, { key: `new-${added.current}`, id: null, name: "", dueDate: null }]); }}
            >
              <Plus aria-hidden="true" />
              {formatMessage("workItems.project.milestoneAdd")}
            </Button>
          </fieldset>
          <label>
            <span id={limitId}>{formatMessage("workItems.project.activeLimit")}</span>
            <ListboxSelect
              value={String(maxActive)}
              options={ACTIVE}
              onValueChange={(n) => setMaxActive(Number(n))}
              placeholder={formatMessage("workItems.project.activeLimit")}
              side="top"
              aria-labelledby={limitId}
              className="project-active-limit"
              data-testid="project-active-limit"
            />
          </label>
        </form>
      </DialogBody>
      <DialogFooter
        leading={failed === null ? undefined : <p role="alert" className="text-meta text-danger">{formatMessage(failed)}</p>}
        cancelLabel={formatMessage("workItems.create.cancel")}
        onCancel={onClose}
        primaryLabel={formatMessage("common.action.save")}
        primaryType="submit"
        primaryForm={formId}
        primaryBusy={write.busy("settings")}
        primaryDisabled={name.trim() === ""}
        primaryTestId="project-settings-save"
      />
    </DialogContent>
  );
}

function DatePick({ value, name, onPick }: { value: string | null; name: string; onPick: (date: string | null) => void }) {
  const formatMessage = useFormatMessage();
  const { formatDate } = useLocaleService();
  const [open, setOpen] = useState(false);
  const day = value === null ? null : localDay(value);
  const words = day === null ? formatMessage("workItems.property.date") : formatDate(day, DAY);
  const pick = (next: string | null) => {
    onPick(next);
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant="ghost" aria-label={[name, words].filter(Boolean).join(", ")} className="project-milestone-date tap-target font-normal text-ink-muted">
          {day === null ? <CalendarDays aria-hidden="true" /> : null}
          {words}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="grid w-auto gap-2">
        <Calendar
          value={value ?? ""}
          onValueChange={pick}
          gridLabel={formatMessage("workItems.property.date")}
          prevMonthLabel={formatMessage("common.calendar.prevMonth")}
          nextMonthLabel={formatMessage("common.calendar.nextMonth")}
        />
        {value === null ? null : <Button type="button" size="sm" variant="ghost" onClick={() => pick(null)}>{formatMessage("workItems.project.clearDate")}</Button>}
      </PopoverContent>
    </Popover>
  );
}
