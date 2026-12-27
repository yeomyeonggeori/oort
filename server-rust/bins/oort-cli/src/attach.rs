//! Attaching a folder, detaching it, and showing what is attached (ADR-0216 증보 D31 · D32 · D36 · D37).
//!
//! `login --here` goes in one order: ① the folder, before anything is read or opened ② the token, or the browser
//! (`crate::login`) ③ what the server says the connection is ④ may it be attached here ⑤ under the lock, ① and ④ once
//! more, then the credential and then the row. Either the folder is attached at the end or nothing has changed. The one
//! login (`current.json` and its credential) is not touched by any of this.
//!
//! **Attaching again** ends the old connection only when the new row is written, and what is about to happen is in the list
//! before the credential is saved. [`tidy`] does the rest for one that was cut off anywhere in between: every command that
//! changes the list starts with it.

use std::collections::BTreeSet;
use std::path::Path;

use serde::Serialize;

use crate::account::stopping_place;
use crate::api::{is_the_doors_401, network_error, parse_json, read_reply, Api, Route, SelfInfo};
use crate::attachments::{
    Attachments, Changing, Coming, Fate, List, Part, Row, RowState, Standing, StartedOver, Tool,
    Use, NO_CREDENTIAL,
};
use crate::choice::{choose, standing, Choice};
use crate::cli::{AttachedArgs, LogoutArgs};
use crate::error::{CliError, Kind};
use crate::folder::{started_in, Here};
use crate::output::{is_plain, note, now_ms, one_line, print_json};
use crate::session::{Active, Ctx, LOGIN_EXPIRED};
use crate::store::{choose_storage, Credential, Form, StoragePref};

/// What an attaching did, for the person and for `--json`.
pub struct Done {
    pub row: Row,
    /// Not the repository's own folder: a tool opened there does not use this connection.
    pub below_root: bool,
    pub in_repository: bool,
    /// This tool had another connection here. The work that one holds does not come along (ADR-0236 D8).
    pub replaced: bool,
}

fn refused(code: &str, message: impl AsRef<str>) -> CliError {
    CliError::usage(code, message)
}

/// Where a row for `here` would stand. The folders nothing is ever attached to end here (D32).
struct Spot {
    folder: String,
    place: String,
    root: String,
    root_id: String,
}

fn spot(here: &Here) -> Result<Spot, CliError> {
    if here.is_home_or_above() {
        return Err(refused(
            "folder_is_home",
            "홈 폴더와 그 위의 폴더에는 붙이지 않아요. 저장소 폴더에서 다시 해 주세요.",
        ));
    }
    let plain = |path: &std::path::Path| {
        path.to_str()
            .filter(|text| is_plain(text))
            .map(str::to_string)
    };
    let (root, mark) = here.root_and_mark();
    let (Some(folder), Some(root), Some(place)) = (plain(here.folder()), plain(root), here.place())
    else {
        return Err(refused(
            "folder_name",
            "폴더 경로에 줄바꿈 같은 제어 글자나 글 방향 글자가 있거나 UTF-8이 아니라서 붙이지 않아요.",
        ));
    };
    let root_id = mark.map(str::to_string).ok_or_else(|| {
        refused(
            "folder_undated",
            "이 디스크는 폴더를 만든 때를 알려 주지 않아서, 나중에 같은 폴더인지 확인할 수 없어요. 붙이지 않아요.",
        )
    })?;
    Ok(Spot {
        folder,
        place,
        root,
        root_id,
    })
}

/// What an attaching changes: the list it leaves, and the rows it puts out.
#[derive(Debug, PartialEq)]
struct Plan {
    list: List,
    out: Vec<Row>,
}

/// ④ May `new` be put into `list` at `here`? Decided without changing anything.
fn plan(list: &List, here: &Here, mut new: Row) -> Result<(Plan, Row), CliError> {
    let own = here.own(&list.attachments)?;
    if own
        .iter()
        .any(|(row, trouble)| trouble.is_none() && !row.same_project(&new))
    {
        return Err(refused(
            "folder_attached_elsewhere",
            "이 폴더는 다른 프로젝트에 붙어 있어요. 먼저 떼 주세요(`oort logout --here`).",
        ));
    }
    // This tool's row is replaced. Another tool's stays, unless it is unusable and of another project.
    let out: Vec<Row> = own
        .iter()
        .filter(|(row, trouble)| {
            row.tool == new.tool || (trouble.is_some() && !row.same_project(&new))
        })
        .map(|(row, _)| (*row).clone())
        .collect();
    if list
        .attachments
        .iter()
        .any(|row| row.connection_id == new.connection_id && !out.contains(row))
    {
        return Err(refused(
            "connection_in_use",
            "이 연결은 이미 다른 폴더에 붙어 있어요. 폴더마다 새로 만들어 주세요.",
        ));
    }
    // One folder, one spelling: two names for it in the list would close it to every tool.
    if let Some((row, _)) = own
        .iter()
        .find(|(row, _)| !out.contains(row) && row.place != new.place)
    {
        if here.is_spelled(&row.place) {
            new.place = row.place.clone();
            new.folder = new
                .root_folder()
                .join(&new.place)
                .to_string_lossy()
                .into_owned();
        }
    }
    let mut after = list.clone();
    after.attachments.retain(|row| !out.contains(row));
    after.attachments.push(new.clone());
    Ok((Plan { list: after, out }, new))
}

/// ① Is this a folder that can be attached, and can this computer's list be read? Nothing is read from standard input
/// and nothing is sent before this.
pub fn look(ctx: &Ctx) -> Result<(), CliError> {
    let store = ctx.attachments()?;
    store.read()?;
    spot(&Here::at(&started_in()?, store.home())?).map(|_| ())
}

/// ④ and ⑤. `info` is the server's own answer about `credential` (③).
pub fn attach(
    ctx: &Ctx,
    preference: StoragePref,
    credential: &Credential,
    info: &SelfInfo,
) -> Result<Done, CliError> {
    let bad = || {
        CliError::new(
            Kind::Server,
            "bad_response",
            "서버가 이 연결을 알아볼 수 없게 답했어요. 붙이지 않았어요.",
        )
    };
    let id = |text: &str| {
        uuid::Uuid::parse_str(text)
            .map(|id| id.hyphenated().to_string())
            .map_err(|_| bad())
    };
    let project_id = info.project_id.as_deref().ok_or_else(|| {
            refused(
                "not_one_project",
                "프로젝트 하나로 좁힌 연결이 아니라서 붙이지 않았어요. 앱의 프로젝트에서 이 저장소의 연결을 만들어 주세요.",
            )
        })?;
    // A login approved without choosing a tool is the command line's.
    let tool = match info.tool.as_deref() {
        None => Tool::Cli,
        Some(label) => Tool::from_label(label).ok_or_else(|| {
            CliError::failure(
                "tool_unknown",
                "이 oort가 모르는 도구의 연결이에요. oort를 업데이트해 주세요. 붙이지 않았어요.",
            )
        })?,
    };
    if id(&info.workspace_id)? != credential.workspace_id {
        return Err(bad());
    }
    let (member_id, project_id, connection_id) =
        (id(&info.member_id)?, id(project_id)?, id(&info.id)?);
    let store = ctx.attachments()?;
    let storage = choose_storage(preference, cfg!(target_os = "macos"), &mut |message| {
        note(message)
    })?;
    let row = |here: &Here| -> Result<Row, CliError> {
        let spot = spot(here)?;
        Ok(Row {
            folder: spot.folder,
            place: spot.place,
            root: spot.root,
            root_id: spot.root_id,
            tool,
            server: credential.server.clone(),
            workspace_id: credential.workspace_id.clone(),
            member_id: member_id.clone(),
            project_id: project_id.clone(),
            connection_id: connection_id.clone(),
            storage,
            state: RowState::On,
            attached_at_ms: now_ms(),
        })
    };

    // One lock from the note to the row: whoever reads the list under it finds an attaching done, or cut off.
    let (done, list, old) = {
        let held = store.lock()?;
        // The folder and the list again: neither has stood still while the browser was open.
        let here = Here::at(&started_in()?, store.home())?;
        let (before, bytes) = store.read_with_bytes()?;
        let (plan, row) = plan(&before, &here, row(&here)?)?;
        // The same connection kept in the same place is the new one already.
        let is_new = |old: &Row| old.connection_id == row.connection_id;
        let old: Vec<Row> = plan
            .out
            .iter()
            .filter(|old| !(is_new(old) && old.storage == row.storage))
            .cloned()
            .collect();
        let mut noted = before.clone();
        noted.changing.push(Changing {
            new: Some(Coming {
                form: credential.form,
                row: row.clone(),
            }),
            old: old.clone(),
        });
        let mut after = plan.list;
        if !old.is_empty() {
            after.changing.push(Changing {
                new: None,
                old: old.clone(),
            });
        }
        store.check(&noted)?;
        store.check(&after)?;

        store.write(&held, &noted)?;
        stopping_place("noted");
        if let Err(error) = store.save(&row, credential) {
            let _ = store.put_back(&held, bytes.as_deref());
            return Err(error);
        }
        stopping_place("saved");
        // The row last. Until it is written the folder answers as it did before.
        if let Err(error) = store.write(&held, &after) {
            if before.use_of(&row) == Use::Row || store.forget(&row).is_ok() {
                let _ = store.put_back(&held, bytes.as_deref());
            }
            return Err(error);
        }
        let done = Done {
            below_root: !row.place.is_empty(),
            in_repository: here.in_repository(),
            replaced: old.iter().any(|old| old.tool == row.tool && !is_new(old)),
            row,
        };
        (done, after, old)
    };
    stopping_place("attached");
    // Only now is anything old ended. The folder is attached, whatever comes of it: nothing below is an error.
    let old = old.into_iter().map(|row| Part { row, coming: None });
    for number in clear(ctx, &store, &list, old) {
        note(&format!(
            "전에 붙어 있던 연결을 다 치우지 못했어요. 설정의 연결 목록에서 끊어 주세요: {number}"
        ));
    }
    Ok(done)
}

/// Finish what a cut-off attaching left, before the list is changed again (D36), but leave `but` alone. Nothing that goes
/// wrong here stops the command it comes before: the note stays, and the next one tries again.
pub fn tidy(ctx: &Ctx, but: Option<&str>) {
    let Ok(store) = ctx.attachments() else { return };
    // Looked at first: where there is nothing to tidy nothing is made either, not even a lock.
    let is_noted = store.read().is_ok_and(|list| !list.changing.is_empty());
    if !is_noted && !store.has_half_written() {
        return;
    }
    // And then under the lock, where an attaching that is still running cannot be taken for one that was cut off.
    let Ok(list) = store.lock().and_then(|held| {
        store.sweep(&held);
        store.read()
    }) else {
        return;
    };
    let parts = list.parts();
    let parts = parts
        .into_iter()
        .filter(|part| but != Some(part.row.connection_id.as_str()));
    clear(ctx, &store, &list, parts);
}

/// End and forget each connection of `parts` that no row of `list` speaks with, and take its note out. Gives back the
/// numbers that could not be done. No lock is held while the server is asked: a session's refresh takes the same one.
fn clear(
    ctx: &Ctx,
    store: &Attachments,
    list: &List,
    parts: impl Iterator<Item = Part>,
) -> Vec<String> {
    let mut left = Vec::new();
    // A server that did not answer a moment ago is not waited for again.
    let mut away = BTreeSet::new();
    for part in parts {
        let fate = if part.coming == Some(Form::Card) {
            // It got no row, and it is still the person's to use again: not ended.
            Fate::Over
        } else if list.use_of(&part.row) != Use::Nobodys || away.contains(&part.row.server) {
            // What a row speaks with is never ended.
            Fate::Later
        } else {
            let ended = end_on_server(ctx, &part.row);
            stopping_place("ended");
            match ended {
                Ended::Revoked | Ended::Already => Fate::Over,
                Ended::Unasked => Fate::Unknown,
                Ended::Refused => Fate::Later,
                Ended::Unreached => {
                    away.insert(part.row.server.clone());
                    Fate::Later
                }
            }
        };
        if !store.settle(&part, fate).unwrap_or(false) {
            left.push(part.row.connection_id);
        }
    }
    left
}

/// What the server said about ending a connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ended {
    Revoked,
    Already,
    /// It cannot be asked with what is kept here: there is no credential, or the login's refresh is refused — which it also
    /// is while the person is out of the project, so that says nothing about its end.
    Unasked,
    /// An answer that does not say it is over.
    Refused,
    Unreached,
}

impl Ended {
    fn as_str(self) -> &'static str {
        match self {
            Ended::Revoked => "revoked",
            Ended::Already => "already_ended",
            Ended::Unasked | Ended::Refused | Ended::Unreached => "unreachable",
        }
    }

    fn is_over(self) -> bool {
        matches!(self, Ended::Revoked | Ended::Already)
    }
}

/// End `row`'s connection with its own credential (L2).
fn end_on_server(ctx: &Ctx, row: &Row) -> Ended {
    if row.state == RowState::Ended {
        return Ended::Already;
    }
    // `--server` and `--workspace` are about the command, not about the row it ends.
    let ctx = Ctx {
        env: ctx.env.clone(),
        json: ctx.json,
        server: None,
        workspace: None,
    };
    match Active::attached(&ctx, row).and_then(|mut active| active.end(&ctx)) {
        Ok(reply) if (200..300).contains(&reply.status) => Ended::Revoked,
        Ok(reply) if is_the_doors_401(&reply) => Ended::Already,
        Ok(_) => Ended::Refused,
        Err(error) if [NO_CREDENTIAL, LOGIN_EXPIRED].contains(&error.code.as_str()) => {
            Ended::Unasked
        }
        Err(_) => Ended::Unreached,
    }
}

/// ③ Ask the server what a credential nobody has kept yet is.
pub fn who(api: &Api, credential: &Credential) -> Result<SelfInfo, CliError> {
    let path = Route::SelfInfo.fill(&credential.workspace_id, None, None);
    let response = api
        .client()
        .get(api.url(&path))
        .bearer_auth(credential.access.expose())
        .send()
        .map_err(|error| network_error(&error))?;
    parse_json(&read_reply(response)?)
}

// ---------------------------------------------------------------------------
// logout --here · logout --connection
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DetachDoc<'a> {
    schema: &'static str,
    server: &'a str,
    workspace_id: &'a str,
    connection_id: &'a str,
    local_removed: bool,
    server_revocation: &'static str,
}

/// The one row `logout --here` or `--connection` means. A number also finds what a cut-off attaching left behind.
fn chosen_row(store: &Attachments, list: &List, args: &LogoutArgs) -> Result<Row, CliError> {
    let none = |message: &str| CliError::new(Kind::NotFound, "not_attached", message);
    if let Some(given) = args.connection.as_deref() {
        let wanted = uuid::Uuid::parse_str(given.trim())
            .map(|id| id.hyphenated().to_string())
            .map_err(|_| refused("invalid_id", "연결 번호가 올바르지 않아요."))?;
        return list
            .attachments
            .iter()
            .chain(list.left_behind())
            .find(|row| row.connection_id == wanted)
            .cloned()
            .ok_or_else(|| none("이 컴퓨터에 그 번호로 붙인 폴더가 없어요."));
    }
    if list.attachments.is_empty() {
        return Err(none("이 폴더에 붙인 연결이 없어요."));
    }
    let here = Here::at(&started_in()?, store.home())?;
    let own = here.own(&list.attachments)?;
    match own.as_slice() {
        [] => Err(none("이 폴더에 붙인 연결이 없어요.")),
        [(row, _)] => Ok((*row).clone()),
        several => {
            let ways: Vec<String> = several
                .iter()
                .map(|(row, _)| {
                    format!(
                        "{} `oort logout --connection {}`",
                        row.tool.as_str(),
                        row.connection_id
                    )
                })
                .collect();
            Err(refused(
                "attachment_tool_needed",
                format!(
                    "이 폴더에는 줄이 둘 이상이에요. 뗄 것을 골라 주세요: {}",
                    ways.join(" · ")
                ),
            ))
        }
    }
}

/// What a tool opened in `row`'s folder speaks with now that the row is gone: the same tool's connection further out, or
/// the main working folder's.
fn falls_to(store: &Attachments, list: &List, row: &Row) -> Option<Box<Row>> {
    let here = Here::at(Path::new(&row.folder), store.home()).ok()?;
    match choose(&here, list, Some(row.tool)) {
        Choice::Attached(other) => Some(other),
        _ => None,
    }
}

/// End one attached connection on the server, forget its credential, and take its row out — in that order.
pub fn detach(ctx: &Ctx, args: &LogoutArgs) -> Result<(), CliError> {
    let store = ctx.attachments()?;
    let before = store.read()?;
    let row = chosen_row(&store, &before, args);
    if let Ok(row) = &row {
        // The row is all that leads back to it: nothing is changed.
        if store.is_in_another_keychain(row, ctx.env.home.as_deref()) {
            return Err(CliError::failure(
                "keychain_elsewhere",
                "이 연결의 자격을 넣어 둔 키체인을 찾지 못했어요. 지금 HOME이 이 계정의 홈 폴더가 아니에요. 아무것도 바꾸지 않았어요. 붙일 때의 HOME으로 다시 떼 주세요.",
            ));
        }
    }
    tidy(ctx, row.as_ref().ok().map(|row| row.connection_id.as_str()));
    let row = row?;
    let ended = end_on_server(ctx, &row);
    // Forgotten whatever the server said: from here on this computer does not use it.
    let (removed, list) = store.remove(&row)?;
    let was_attached = before.attachments.contains(&row);
    if let (true, Some(other)) = (was_attached, falls_to(&store, &list, &row)) {
        let whose = if Path::new(&row.folder).starts_with(&other.folder) {
            "바깥 폴더"
        } else {
            "본 작업 폴더"
        };
        let folder = one_line(&other.folder, 400);
        note(&format!("이제 이 폴더는 {whose}의 연결을 써요: {folder}"));
    }
    if ctx.json {
        print_json(&DetachDoc {
            schema: "oort.cli.logout.v1",
            server: &row.server,
            workspace_id: &row.workspace_id,
            connection_id: &row.connection_id,
            local_removed: removed,
            server_revocation: ended.as_str(),
        })
        .map_err(|_| CliError::failure("stdout", "결과를 쓰지 못했어요."))?;
    } else {
        crate::outln!("뗐어요: {}", one_line(&row.folder, 400));
        crate::outln!("열어 둔 도구는 새로 열어 주세요.");
    }
    if !ended.is_over() {
        let here = if removed {
            "이 컴퓨터에서는 지웠지만"
        } else {
            "이 컴퓨터에서 이 연결의 자격을 찾지 못했고"
        };
        return Err(CliError::new(
            Kind::Server,
            "server_revocation_failed",
            format!(
                "{here} 서버에서 끊었는지는 확인하지 못했어요. 설정의 연결 목록에서 끊어 주세요: {}",
                row.connection_id
            ),
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// attached
// ---------------------------------------------------------------------------

/// What is attached on this computer. Asks no server and reads no credential.
pub fn attached(ctx: &Ctx, args: &AttachedArgs) -> Result<(), CliError> {
    let store = ctx.attachments()?;
    if args.start_over {
        match store.start_over()? {
            StartedOver::NotNeeded => {
                note("목록은 읽을 수 있어요. 바꾼 것이 없어요. 폴더를 떼려면 `oort logout --connection`을 써 주세요.");
            }
            StartedOver::KeptAs(path) => note(&format!(
                "읽을 수 없던 목록을 이 이름으로 남기고 빈 목록으로 다시 시작했어요: {}. 전에 붙인 연결은 설정의 연결 목록에서 끊어 주세요.",
                path.display()
            )),
        }
    }
    let list = store.read()?;
    let standing = |row: &Row| standing(row, &list, Some(store.home()));
    if ctx.json {
        crate::outln!("{}", list.document(standing)?);
        return Ok(());
    }
    if list.attachments.is_empty() {
        crate::outln!("이 컴퓨터에 붙인 폴더가 없어요.");
    }
    for row in &list.attachments {
        let state = match standing(row) {
            Standing::On => "붙어 있음",
            Standing::Ended => "연결이 끝남",
            Standing::Changed => "저장소가 바뀜",
            Standing::Missing => "폴더가 없음",
        };
        crate::outln!(
            "{}\t{}\t{state}\t프로젝트 {}\t연결 {}",
            row.folder,
            row.tool.as_str(),
            row.project_id,
            row.connection_id
        );
    }
    for row in list.left_behind() {
        crate::outln!(
            "다 치우지 못한 연결 {0}\t`oort logout --connection {0}`로 치울 수 있어요",
            row.connection_id
        );
    }
    Ok(())
}

impl Done {
    /// What the person should know about where this connection is used (D37), after "it is attached".
    pub fn remarks(&self) -> Vec<&'static str> {
        let mut said = Vec::new();
        if !self.in_repository {
            said.push("저장소가 아닌 폴더라서 바로 이 폴더에서 연 도구만 이 연결을 써요. 아래 폴더로 이어지지 않아요.");
        } else if self.below_root {
            said.push("저장소의 뿌리에서 연 도구는 이 연결을 쓰지 않아요. 이 폴더와 그 아래에서 연 도구만 써요.");
        }
        if self.row.tool == Tool::Cli {
            said.push("도구를 고르지 않은 연결이라, `--tool claude_code`나 `--tool codex`를 적은 항목은 이 연결을 쓰지 않아요.");
        }
        if self.replaced {
            said.push("하던 업무가 있으면 새 세션에서 `oort work take <번호> --takeover`로 이어받아 주세요.");
        }
        said.push("열어 둔 도구는 새로 열어 주세요.");
        said
    }
}
