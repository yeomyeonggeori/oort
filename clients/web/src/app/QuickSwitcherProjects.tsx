import { Command } from "cmdk";
import { ListChecks } from "lucide-react";
import type { Project } from "@momo/core/features/projects/model";
import { projectPath } from "@/features/projects/paths";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { itemClass } from "./paletteItemClass";

/** ⌘K에서 이름으로 찾는 프로젝트 (#8202). 무엇을 보일지는 `useKnownProjects`가 정한다. */
export function ProjectNamesGroup({ projects, onOpen }: { projects: readonly Project[]; onOpen: (path: string) => void }) {
  const formatMessage = useFormatMessage();
  if (projects.length === 0) return null;
  return (
    <Command.Group heading={formatMessage("workItems.project.title")}>
      {projects.map((project) => (
        <Command.Item
          role="option"
          key={project.id}
          className={itemClass}
          value={`${project.name} ${project.id}`}
          data-testid="switcher-project"
          data-project-id={project.id}
          onSelect={() => onOpen(projectPath(project.id))}
        >
          <ListChecks className="size-4 shrink-0 opacity-70" aria-hidden="true" />
          <span className="min-w-0 truncate">{project.name}</span>
        </Command.Item>
      ))}
    </Command.Group>
  );
}
