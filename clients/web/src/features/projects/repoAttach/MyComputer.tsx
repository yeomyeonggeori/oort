import { useEffect, useRef, useState } from "react";
import { Ellipsis, FileText, Folder, FolderOpen, Plus, Unplug } from "lucide-react";
import { flushSync } from "react-dom";
import { Link } from "react-router-dom";
import { devProjectScopes } from "@momo/core/features/auth/devAccess";
import type { StepsByNumber } from "@momo/core/features/projects/steps";
import { connectionToolName } from "@momo/core/features/projects/words";
import type { WorkItem } from "@momo/core/features/workItems/model";
import { uuidEq } from "@momo/core/lib/api";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { useAiDefaults } from "@/features/settings/aiDefaultsStore";
import { devAccessPolicyQuery } from "@/features/settings/devAccessQuery";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import { setDockGuest } from "@/features/workbench/local/dockGuest";
import { readStartState } from "@/features/workbench/local/startLocation";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { desktopStart } from "@/lib/tauri";
import { ATTACH_TOOLS, type AttachedList, type AttachTool } from "@/lib/tauriRepoAttach";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { projectToolsPath } from "../paths";
import { useMe } from "./attachedList";
import { AttachDialog } from "./AttachDialog";
import { AttachPaneBody } from "./AttachPaneBody";
import { attachLines, attachSay, entryOf, heldBy, isAttachTool, spotKey, type AttachLine, type AttachSay, type AttachSpot } from "./attachRows";
import { AttachToolMark } from "./AttachToolMark";
import { blockedKey, unstartedWords } from "./attachWords";
import { CodexLinesDialog } from "./CodexLinesDialog";
import { codexLines, folderNames, shortFolder, startOverLine } from "./folderNames";
import { useAttachUse } from "./useAttachUse";
import { isMine, useRepoAttach, type AttachEnd } from "./useRepoAttach";
import "./repoAttach.css";

// Reading this as: the folders of this Mac that are attached to one project, for internal team users on the macOS app, density 7/10,
// motion 1/10.
//
// 프로젝트의 「내 컴퓨터」 (#8080, ADR-0190 D3-l ~ D3-n, 확정 화면). 줄은 (폴더, 도구) 하나다. 명령은 여기의 단추 셋(「붙이기」 · 「다시」 · 「떼기」)을 누른
// 그때만 돈다. 앱에 `oort`가 없거나 서버가 프로젝트의 연결을 모르면 이 묶음은 서지 않는다.

type Attach = ReturnType<typeof useRepoAttach>;

interface MyComputerProps {
  project: { id: string; archived: boolean };
  /** 손님은 프로젝트의 연결을 만들지 못한다. */
  isGuest: boolean;
  work: readonly WorkItem[] | undefined;
  steps: StepsByNumber;
  /** 이 묶음이 서나. 서면 「명령줄·AI 도구」로 가는 줄이 없다. */
  onStands: (stands: boolean) => void;
}

export function MyComputer(props: MyComputerProps) {
  const { project, isGuest, onStands } = props;
  const me = useMe();
  const attach = useRepoAttach(project.id);
  // 거절되면 받아 둔 답으로 서 있지 않는다.
  const policy = useGuardedCachedQuery({ ...devAccessPolicyQuery(me.workspaceId), keepPrevious: true });
  const { list } = attach;
  const canAttach = !project.archived && devProjectScopes(policy.data, isGuest).length > 0;
  const hasRows = list != null && attachLines(list, me, project.id, []).length > 0;
  const stands = list != null && list.blocked !== "no_tool" && (canAttach || hasRows);
  const isKnown = list !== undefined && (stands || list === null || !policy.isPending);
  useEffect(() => { if (isKnown) onStands(stands); }, [isKnown, stands, onStands]);
  return stands ? <Group {...props} attach={attach} list={list} canAttach={canAttach} /> : null;
}

interface Asked {
  folder: string;
  only?: AttachTool;
  /** 이 줄 대신 붙인다. 붙은 뒤 뗀다. */
  instead?: string;
  opener: HTMLElement | null;
}

function Group({ project, work, steps, attach, list, canAttach }: MyComputerProps & { attach: Attach; list: AttachedList; canAttach: boolean }) {
  const formatMessage = useFormatMessage();
  const me = useMe();
  const defaults = useAiDefaults().localTerminal;
  const { pane, busy } = attach;
  /** 지금 도는 줄. */
  const [now, setNow] = useState<AttachSpot | null>(null);
  /** 이 화면에서 안 붙은 줄. 셸에 값이 남지 않은 것은 목록에 없다. */
  const [tried, setTried] = useState<readonly AttachSpot[]>([]);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [taking, setTaking] = useState<AttachLine | null>(null);
  // 닫히는 동안에도 글이 남는다.
  const lastTaken = useRef(taking);
  if (taking !== null) lastTaken.current = taking;
  const [detachSaid, setDetachSaid] = useState<string | null>(null);
  const [linesFor, setLinesFor] = useState<string | null>(null);
  const [said, setSaid] = useState<{ at: string; words: string } | null>(null);
  const [byHand, setByHand] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const buttons = useRef(new Map<string, HTMLElement | null>());
  const hold = (name: string) => (node: HTMLElement | null) => { buttons.current.set(name, node); };
  /** 줄의 단추는 상태를 따라 사라지고 다시 선다. 지금 서 있는 것을 준다. */
  const standing = (...names: string[]) => names.map((name) => buttons.current.get(name)).find((node) => node?.isConnected) ?? heading.current;
  /** 「다시」가 끝난 줄. 도는 동안 단추가 사라져 초점도 사라졌다. 그 단추가 다시 누를 수 있게 그려진 뒤에 돌려준다: 못 누르는 단추는 초점을 받지 않는다. */
  const [ended, setEnded] = useState<string | null>(null);
  useEffect(() => {
    if (ended === null) return;
    setEnded(null);
    if (document.activeElement === document.body) standing(`act:${ended}`, `more:${ended}`)?.focus();
  }, [ended]);

  const lines = attachLines(list, me, project.id, now === null ? tried : [...tried, now]);
  const live = lines.filter((line) => line.shell === "on").flatMap((line) => line.connectionIds);
  const heldOf = (line: AttachLine) => heldBy(line.connectionIds, work, steps, me.memberId);
  const holding = lines.filter((line) => line.shell === "on" && heldOf(line).items.length > 0).flatMap((line) => line.connectionIds);
  const use = useAttachUse(me.workspaceId, list, live, holding);
  const names = folderNames([...lines.map((line) => line.folder), ...(asked ? [asked.folder] : []), ...(pane ? [pane.folder] : [])]);
  const nameOf = (folder: string) => names.get(folder) ?? folder;
  const codex = list.codex === "here" || list.oort === null ? null : codexLines(list.oort);

  // ---- 붙이는 칸: 터미널 자리에 선다 ----
  const close = useRef(attach.closePane);
  close.current = attach.closePane;
  const isPaneBusy = busy && now !== null;
  const paneTitle = pane === null ? "" : formatMessage("workItems.attach.title", { folder: nameOf(pane.folder) });
  useEffect(() => {
    setDockGuest(pane === null ? null : {
      title: paneTitle,
      folder: shortFolder(pane.folder),
      busy: isPaneBusy,
      body: <AttachPaneBody label={paneTitle} pane={pane} busy={isPaneBusy} byHand={byHand} codex={pane.tool === "codex" ? codex : null} />,
      onClose: () => close.current(),
    });
  }, [pane, paneTitle, isPaneBusy, byHand, codex]);
  useEffect(() => () => setDockGuest(null), []);

  // ---- 단추 셋 ----
  const settle = (spot: AttachSpot, old: readonly string[], end: AttachEnd) => {
    setByHand(end.outcome === "tool_failed" ? end.byHand ?? null : null);
    const rest = (all: readonly AttachSpot[]) => all.filter((one) => spotKey(one) !== spotKey(spot));
    if (end.outcome === "not_attached") return setTried((all) => [...rest(all), spot]);
    if (end.outcome !== "attached" && end.outcome !== "tool_failed") return;
    setTried(rest);
    const made = end.list?.rows.find((row) => isMine(me, row) && !list.rows.some((one) => uuidEq(one.connectionId, row.connectionId)));
    if (made) use.replaced(made.connectionId, old);
  };
  const oldOf = (spot: AttachSpot, instead?: string) => [...(lines.find((line) => line.key === spotKey(spot))?.connectionIds ?? []), ...(instead === undefined ? [] : [instead])];

  // 첫 명령이 돌면 칸이 생긴다. 그때 창을 닫고 줄이 「붙이는 중」이 된다.
  const starting = useRef<{ spot: AttachSpot; before: typeof pane } | null>(null);
  useEffect(() => {
    if (pane === null || starting.current === null || starting.current.before === pane) return;
    setNow(starting.current.spot);
    starting.current = null;
    setAsked(null);
  }, [pane]);
  const start = async (one: Asked, tool: AttachTool, password: { value: string }): Promise<AttachEnd> => {
    if (busy) return { outcome: "busy" };
    const spot = { folder: one.folder, tool };
    const old = oldOf(spot, one.instead);
    setSaid(null);
    setByHand(null);
    starting.current = { spot, before: pane };
    const end = await attach.attach(tool, one.folder, password, one.instead);
    starting.current = null;
    setNow(null);
    settle(spot, old, end);
    return end;
  };

  const again = async (line: AttachLine, tool: AttachTool) => {
    const at = `act:${line.key}`;
    setSaid(null);
    // 옮겼거나 지운 폴더다. 어디로 갔는지는 사람만 안다.
    if (line.shell === "missing") return pick({ only: tool, instead: line.connectionIds[0], opener: standing(at) }, line.key);
    const spot = { folder: line.folder, tool };
    setByHand(null);
    setNow(spot);
    const end = await attach.again(tool, line.folder, line.prepared);
    // 줄의 단추가 다시 서야 창이 닫힐 때 돌아갈 곳이 있다.
    flushSync(() => setNow(null));
    if (end.outcome === "needs_password") return setAsked({ ...spot, only: tool, opener: standing(at) });
    settle(spot, line.connectionIds, end);
    const words = unstartedWords(end, formatMessage);
    if (words !== null) setSaid({ at: line.key, words });
    setEnded(line.key);
  };

  const pick = async (one: Omit<Asked, "folder">, at: string) => {
    setSaid(null);
    try {
      const folder = await desktopStart.pick();
      if (folder !== null) setAsked({ ...one, folder: folder.path });
    } catch {
      // 셸은 홈 밖과 못 여는 폴더를 같은 자리에서 거절한다.
      setSaid({ at, words: formatMessage("workItems.attach.blockOutside") });
    }
  };

  const drop = async (line: AttachLine) => {
    setDetachSaid(null);
    for (const id of line.connectionIds) {
      const end = await attach.detach(id);
      if (end.outcome === "detached" || end.outcome === "unknown") continue;
      return setDetachSaid(end.outcome === "not_detached" ? formatMessage("workItems.attach.detachFailed") : unstartedWords(end, formatMessage) ?? formatMessage("workItems.attach.noAnswer"));
    }
    setTried((all) => all.filter((one) => spotKey(one) !== line.key));
    // 확인 창은 닫히는 그림에 새 자리를 읽지 않는다. 사라진 줄 대신 이 묶음의 이름을 먼저 준다.
    flushSync(() => setTaking({ ...line }));
    setTaking(null);
  };

  const detachTitle = (line: AttachLine | null) => {
    if (line === null) return "";
    const tool = connectionToolName(line.tool);
    return formatMessage("workItems.attach.detachTitle", { folder: nameOf(line.folder), tool, josa: takesFinalForm(tool) ? "final" : "other" });
  };
  const takenIn = (folder: string) => new Set(lines.filter((line) => line.folder === folder && line.shell === "on").map((line) => line.tool).filter(isAttachTool));
  const failureAt = (at: string) => (said?.at === at ? <p role="alert" className="project-failed">{said.words}</p> : null);
  return (
    <section data-testid="my-computer">
      <h2 ref={heading} tabIndex={-1} className="work-section-name focus-visible:focus-ring">{formatMessage("workItems.attach.here")}</h2>
      <ul className="work-card project-seats">
        {lines.map((line) => {
          const own = isAttachTool(line.tool) ? line.tool : null;
          const tool = connectionToolName(line.tool);
          const name = nameOf(line.folder);
          const isRunning = now !== null && spotKey(now) === line.key;
          const facts = line.connectionIds[0];
          const say = attachSay({
            running: isRunning, shell: line.shell, tool: line.tool, entry: entryOf(list, line.tool),
            onServer: facts === undefined ? undefined : use.onServer(facts, line.attachedAtMs),
            used: facts !== undefined && use.used(facts), held: heldOf(line),
            left: facts === undefined ? [] : heldBy(use.before(facts), work, steps, me.memberId).items,
          });
          return (
            <li key={line.key} data-attach-row={line.key} data-say={say.is}>
              <span className="attach-tile"><AttachToolMark tool={line.tool} /></span>
              <span className="attach-body">
                <span className="attach-text">
                  <b className="attach-name"><span className="truncate" title={name}>{name}</span><em>{tool}</em></b>
                  <Said say={say} />
                  {failureAt(line.key)}
                </span>
                {say.is === "failed" && own !== null && list.blocked === null && canAttach ? (
                  <Button ref={hold(`act:${line.key}`)} size="sm" variant="secondary" disabled={busy} aria-label={formatMessage("workItems.attach.againOf", { folder: name })} onClick={() => void again(line, own)}>
                    {formatMessage("workItems.attach.again")}
                  </Button>
                ) : say.is === "codexOnce" && list.oort !== null ? (
                  <Button ref={hold(`act:${line.key}`)} size="sm" variant="secondary" onClick={() => setLinesFor(line.key)}>
                    {formatMessage("workItems.attach.codexShow")}
                  </Button>
                ) : null}
              </span>
              {isRunning ? null : (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton ref={hold(`more:${line.key}`)} size="sm" tooltip={false} label={formatMessage("workItems.project.moreOf", { name: `${name}, ${tool}` })} className="tap-target text-ink-muted">
                      <Ellipsis aria-hidden="true" />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {line.tool === "codex" && line.shell === "on" && list.oort !== null && say.is !== "codexOnce" ? (
                      <DropdownMenuItem onSelect={() => setLinesFor(line.key)}><FileText aria-hidden="true" className="size-4 text-icon" />{formatMessage("workItems.attach.codexShow")}</DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem tone="danger" disabled={busy} onSelect={() => { setDetachSaid(null); setTaking(line); }}><Unplug aria-hidden="true" className="size-4" />{formatMessage("workItems.attach.detach")}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </li>
          );
        })}
        {!list.readable ? (
          <li className="attach-note">
            <p>{formatMessage("workItems.attach.unreadable")}</p>
            <code>{startOverLine(list.oort)}</code>
          </li>
        ) : list.blocked !== null ? <li className="attach-note"><p>{formatMessage(blockedKey(list.blocked))}</p></li> : canAttach ? (
          <li>
            <FolderMenu
              triggerRef={hold("add")}
              list={list}
              projectId={project.id}
              takenIn={takenIn}
              onFolder={(folder) => setAsked({ folder, opener: standing("add") })}
              onPick={() => void pick({ opener: standing("add") }, "add")}
            />
            {failureAt("add")}
          </li>
        ) : null}
      </ul>
      {asked === null ? null : (
        <AttachDialog
          folder={asked.folder}
          // 고르던 목록에서 갈린 이름이 제목에서도 갈린다.
          name={folderNames([...names.keys(), ...recentFolders()]).get(asked.folder) ?? asked.folder}
          only={asked.only}
          taken={asked.only === undefined ? takenIn(asked.folder) : new Set()}
          usesProfile={(tool) => defaults?.kind === "profile" && defaults.label !== null && defaults.harness === (tool === "codex" ? "codex" : "claude")}
          opener={asked.opener}
          look={attach.look}
          onAttach={(tool, password) => start(asked, tool, password)}
          onClose={() => {
            // 확인하는 사이에 닫았으면 아직 안 돌린 명령은 돌리지 않는다.
            if (starting.current !== null) attach.closePane();
            setAsked(null);
          }}
          limitLink={<Link to={projectToolsPath(project.id)} className="press block w-fit rounded-sm font-medium underline underline-offset-4 focus-visible:focus-ring" onClick={() => rememberSettingsOpener(standing("add"))}>{formatMessage("workItems.attach.seeConnections")}</Link>}
        />
      )}
      {linesFor === null || list.oort === null ? null : (
        <CodexLinesDialog
          oort={list.oort}
          opener={standing(`act:${linesFor}`, `more:${linesFor}`)}
          onClose={(copied) => {
            const line = linesFor;
            setLinesFor(null);
            // 넣었다고 적으면 「넣을 글 보기」가 줄에서 메뉴로 간다. 그 단추에 있던 초점도 함께 간다.
            if (copied) void attach.codexPlaced().then(() => setTimeout(() => { if (document.activeElement === document.body) standing(`more:${line}`)?.focus(); }));
          }}
        />
      )}
      <ConfirmDialog
        open={taking !== null}
        onOpenChange={(open) => { if (!open) setTaking(null); }}
        opener={taking === null ? null : standing(`more:${taking.key}`)}
        tone="destructive"
        title={detachTitle(lastTaken.current)}
        description={formatMessage("workItems.attach.detachBody")}
        confirmLabel={formatMessage("workItems.attach.detach")}
        busyLabel={formatMessage("workItems.attach.detaching")}
        cancelLabel={formatMessage("workItems.create.cancel")}
        busy={busy && taking !== null}
        error={detachSaid}
        onConfirm={() => { if (taking !== null) void drop(taking); }}
        testId="attach-detach"
      />
    </section>
  );
}

function Said({ say }: { say: AttachSay }) {
  const formatMessage = useFormatMessage();
  const words = (() => {
    switch (say.is) {
      case "running": return formatMessage("workItems.attach.running");
      case "failed": return formatMessage("workItems.attach.failed");
      case "codexOnce": return formatMessage("workItems.attach.codexOnce");
      case "nextOpen": return formatMessage("workItems.attach.nextOpen");
      case "idle": return formatMessage("workItems.project.idle");
      case "work": return say.more === 0 ? say.first.title : formatMessage("workItems.project.busyWith", { title: say.first.title, count: say.more });
      case "takeOver": return formatMessage("workItems.attach.takeOver", { numbers: say.items.map((item) => item.number).join(", "), count: say.items.length });
      case "unread": return "";
    }
  })();
  return (
    <span role="status" className="attach-said">
      {say.is === "running" ? <span aria-hidden="true" className="attach-dot" /> : null}
      {/* 업무의 이름은 길 수 있어 한 줄로 줄인다. 앱이 하는 말은 끝까지 읽혀야 한다. */}
      <span className={say.is === "work" ? "truncate" : undefined}>{words}</span>
    </span>
  );
}

const recentFolders = () => readStartState().recent.map((one) => one.path);

/** 최근 폴더와 「폴더 고르기」. 다른 프로젝트나 다른 계정에 붙은 폴더는 까닭과 함께 잠근다. */
function FolderMenu({ triggerRef, list, projectId, takenIn, onFolder, onPick }: {
  triggerRef: (node: HTMLElement | null) => void;
  list: AttachedList;
  projectId: string;
  takenIn: (folder: string) => ReadonlySet<AttachTool>;
  onFolder: (folder: string) => void;
  onPick: () => void;
}) {
  const formatMessage = useFormatMessage();
  const me = useMe();
  // 처음부터 읽어 둔다: 비어 있다가 채워지면 글쇠로 처음 연 목록이 맨 아래 줄에서 시작한다.
  const [recent, setRecent] = useState<readonly string[]>(recentFolders);
  const names = folderNames(recent);
  return (
    <DropdownMenu onOpenChange={(open) => { if (open) setRecent(recentFolders()); }}>
      <DropdownMenuTrigger asChild>
        <Button ref={triggerRef} size="sm" variant="ghost" className="tap-target font-normal text-ink-muted" data-testid="attach-add">
          <Plus aria-hidden="true" />
          {formatMessage("workItems.attach.add")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="attach-menu">
        {recent.length === 0 ? null : <DropdownMenuLabel>{formatMessage("workItems.attach.recent")}</DropdownMenuLabel>}
        {recent.map((folder) => {
          const taken = takenIn(folder);
          const on = list.rows.filter((row) => row.folder === folder && row.state === "on");
          const locked = on.some((row) => !uuidEq(row.projectId, projectId)) ? "workItems.attach.blockOther" : on.some((row) => !isMine(me, row)) ? "workItems.attach.otherAccount" : null;
          const icon = <Folder aria-hidden="true" className="size-4 shrink-0 text-icon" />;
          const marks = [...taken].map((tool) => <span key={tool} role="img" aria-label={formatMessage("workItems.attach.toolOn", { tool: connectionToolName(tool) })} className="flex"><AttachToolMark tool={tool} /></span>);
          // 잠긴 줄은 읽으라고 서 있다: 까닭은 이름 아래에 두고, 흐리게 하지 않고 글자색만 낮춘다.
          return locked !== null ? (
            <DropdownMenuItem key={folder} disabled layout="stack" className="text-ink-muted data-[disabled]:opacity-100">
              <span className="flex w-full items-center gap-2">
                {icon}
                <span className="grid min-w-0 flex-1">
                  <span className="truncate">{names.get(folder)}</span>
                  <span className="text-meta">{formatMessage(locked)}</span>
                </span>
                {marks}
              </span>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem key={folder} disabled={ATTACH_TOOLS.every((tool) => taken.has(tool))} onSelect={() => onFolder(folder)}>
              {icon}
              <span className="min-w-0 flex-1 truncate">{names.get(folder)}</span>
              {marks}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuItem onSelect={onPick}><FolderOpen aria-hidden="true" className="size-4 shrink-0 text-icon" />{formatMessage("workItems.attach.pick")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
