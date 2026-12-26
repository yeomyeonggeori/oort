import { useRef } from "react";
import { Ellipsis, Plus } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { Picker } from "@/design/ui/picker";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { CHANNEL_WORK_PATH, composeState, projectPath } from "./paths";

// Reading this as: the actions of the work overview's head for internal team users on web + Tauri, density 7/10, motion 0/10.

/**
 * 업무 첫 화면의 머리 오른쪽. 판이 좁으면(왼쪽 목록이 열린 작은 창) 「채널 업무」와 「새 프로젝트」는 ⋯ 안으로 가고 새 업무는 ＋만 선다:
 * 다 세우면 제목이 사라지고 새 업무의 끝이 판 밖에서 잘린다(#8126). 어느 쪽이 서는지는 판의 폭이 정한다(`work-projects.css`).
 */
export function HomeHeadActions({ projects, picking, onPicking, onCreate }: {
  /** 새 업무를 둘 수 있는 프로젝트. 하나도 없으면 「채널 업무」만 선다. */
  projects: readonly { id: string; name: string }[];
  picking: boolean;
  onPicking: (open: boolean) => void;
  /** 누른 단추를 넘긴다: 창을 닫으면 초점이 그리로 돌아간다. */
  onCreate: (opener: HTMLElement) => void;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const more = useRef<HTMLButtonElement>(null);
  const any = projects.length > 0;
  const channelWork = formatMessage("workItems.project.channelWork");
  return (
    <>
      <Button asChild size="sm" variant="ghost" className={cn("tap-target", any && "work-head-wide")}><Link to={CHANNEL_WORK_PATH}>{channelWork}</Link></Button>
      {any ? (
        <>
          <Button size="sm" variant="secondary" className="project-new work-head-wide tap-target" onClick={(e) => onCreate(e.currentTarget)}>{formatMessage("workItems.project.create")}</Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton ref={more} size="sm" tooltip={false} label={formatMessage("workItems.project.more")} className="work-head-more tap-target text-ink-muted">
                <Ellipsis aria-hidden="true" />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem asChild><Link to={CHANNEL_WORK_PATH}>{channelWork}</Link></DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onCreate(more.current!)}>{formatMessage("workItems.project.create")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Picker
            label={formatMessage("workItems.project.title")}
            width="sm"
            align="end"
            open={picking}
            onOpenChange={onPicking}
            items={projects.map(({ id, name }) => ({ id, label: name }))}
            value={[]}
            onPick={(id) => navigate(projectPath(id), { state: composeState })}
            trigger={
              <Button size="sm" aria-label={formatMessage("workItems.list.new")} className="project-new-work tap-target" aria-keyshortcuts="C">
                <Plus aria-hidden="true" /><span>{formatMessage("workItems.list.new")}</span>
              </Button>
            }
          />
        </>
      ) : null}
    </>
  );
}
