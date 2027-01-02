import { useRef, useSyncExternalStore } from "react";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { ArrowUp, X } from "lucide-react";
import { loadWordEditor, splitWords, wordProblem, wordSeparator, type WordEditor } from "@momo/core/features/moderation/wordFilter";
import { isWorkspaceOperator } from "@momo/core/features/settings/model";
import { memberFor } from "@momo/core/features/workspace/directory";
import { ApiError } from "@momo/core/lib/api";
import { useSession } from "@/app/session";
import { Button } from "@/design/ui/button";
import { Input } from "@/design/ui/input";
import { Skeleton } from "@/features/common/States";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsSection } from "./shell/SettingsSection";

export function WordFilterCard({ workspaceId, offline }: { workspaceId: string; offline: boolean }) {
  const formatMessage = useFormatMessage();
  const { session } = useSession();
  const { directory } = useDirectory(workspaceId);
  const memberId = session.member.id;
  const allowed = isWorkspaceOperator(memberFor(directory, memberId)?.role);
  const query = useGuardedCachedQuery({
    queryKey: ["settings", "word-filter", workspaceId, memberId],
    queryFn: () => loadWordEditor(workspaceId),
    enabled: allowed,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  if (!allowed || query.denied || (query.error instanceof ApiError && [403, 404].includes(query.error.status))) return null;
  return (
    <SettingsSection title={formatMessage("moderation.words.title")}>
      <div className="flex min-w-0 flex-col gap-3 p-4">
        {query.data ? <WordField editor={query.data} offline={offline} /> : query.isError ? (
          <div role="alert" className="text-meta text-danger">
            {formatMessage("connection.request.failed")}
            <Button type="button" variant="ghost" onClick={() => void query.refetch()}>{formatMessage("common.action.retry")}</Button>
          </div>
        ) : <Skeleton ready={false} rows={1} />}
      </div>
    </SettingsSection>
  );
}

function WordField({ editor, offline }: { editor: WordEditor; offline: boolean }) {
  const formatMessage = useFormatMessage();
  const { words, input, problem, busy } = useSyncExternalStore(editor.subscribe, editor.snapshot);
  const field = useRef<HTMLInputElement>(null);
  const disabled = offline || problem === "unsupported";
  const label = formatMessage("moderation.words.input");
  return (
    <>
      <div className="relative flex items-center" aria-busy={busy}>
        <Input ref={field} value={input} autoComplete="off" disabled={disabled} maxLength={200}
          aria-label={label} placeholder={label} className="pe-control-lg"
          onChange={event => editor.change(event.target.value)}
          onPaste={event => {
            // A single-line input would strip the separators before onChange.
            const pasted = event.clipboardData.getData("text");
            if (!wordSeparator.test(pasted)) return;
            event.preventDefault();
            const { selectionStart, selectionEnd } = event.currentTarget;
            editor.change(input.slice(0, selectionStart ?? input.length) + pasted + input.slice(selectionEnd ?? input.length));
          }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            editor.add();
          }}
        />
        {!disabled && splitWords(input).length > 0 && (
          <Button type="button" size="icon" className="absolute inset-y-1 end-1 h-auto w-auto aspect-square" aria-label={formatMessage("moderation.words.add")}
            onClick={() => { editor.add(); field.current?.focus(); }}>
            <ArrowUp size={18} aria-hidden />
          </Button>
        )}
      </div>
      {problem && <p role="alert" className="text-meta font-semibold text-danger break-keep wrap-anywhere">{wordProblem(formatMessage, problem)}</p>}
      {!!words.length && (
        <ul className="flex flex-wrap gap-2">
          {words.map(word => (
            <li key={word} className="inline-flex min-h-8 max-w-full items-center rounded-full bg-surface-muted ps-3 pe-1 text-body font-medium">
              <span className="min-w-0 py-1 wrap-anywhere">{word}</span>
              <Button type="button" variant="ghost" size="icon" disabled={disabled} className="size-control-sm shrink-0 text-ink-muted"
                aria-label={formatMessage("moderation.words.remove", { word })} onClick={() => editor.remove(word)}>
                <X size={14} aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-meta text-ink-muted break-keep text-pretty">{formatMessage("moderation.words.hint")}</p>
    </>
  );
}
