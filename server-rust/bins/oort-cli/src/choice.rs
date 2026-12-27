//! Which connection a folder uses (ADR-0216 증보 D34 · D35).
//!
//! Decided from four things and nothing else: the real folder, the `.git`s on the way up (`crate::folder`), this
//! computer's list (`crate::attachments`), and the `--tool` that was typed. No environment variable, no file of the
//! repository, no `clientInfo`. A folder can only be attached to one project, so no value of `--tool` widens what is seen.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use crate::attachments::{Attachments, List, Row, RowState, Standing, Tool};
use crate::error::{CliError, Kind};
use crate::folder::{Here, Met, Trouble};
use crate::session::Ctx;

/// What a folder answers for a tool.
#[derive(Debug, Clone, PartialEq)]
pub enum Choice {
    Attached(Box<Row>),
    /// Something is attached here and cannot be used. Nothing else is used in its place.
    Closed(CliError),
    /// Only other tools are attached here. `oort mcp` stays as quiet as in an unattached folder; the rest is closed.
    OtherTool(CliError),
    Unattached,
}

/// The folder and what it answers.
pub struct Chosen {
    /// `None` when the folder was not, or could not be, looked at: then nothing is attached to it either.
    pub here: Option<Here>,
    pub choice: Choice,
}

impl Chosen {
    fn closed(error: CliError) -> Chosen {
        Chosen {
            here: None,
            choice: Choice::Closed(error),
        }
    }
}

/// Choose for a command started in `folder` ([`crate::folder::started_in`]).
pub fn choose_at(
    ctx: &Ctx,
    folder: impl FnOnce() -> Result<PathBuf, CliError>,
    tool: Option<Tool>,
) -> Chosen {
    let read = Attachments::of(ctx.env.account_home.as_deref())
        .and_then(|store| store.read().map(|list| (store, list)));
    let (store, list) = match read {
        Ok(read) => read,
        Err(error) => return Chosen::closed(error),
    };
    // With nothing attached anywhere there is nothing about this folder to be unsure of.
    if list.attachments.is_empty() {
        return Chosen {
            here: None,
            choice: Choice::Unattached,
        };
    }
    match folder().and_then(|folder| Here::at(&folder, store.home())) {
        Ok(here) => {
            let choice = choose(&here, &list, tool);
            Chosen {
                here: Some(here),
                choice,
            }
        }
        Err(error) => Chosen::closed(error),
    }
}

/// A folder whose connection is over.
pub fn ended() -> CliError {
    CliError::new(
        Kind::LoginRequired,
        "attachment_ended",
        "이 폴더에 붙인 연결이 끝났어요. `oort login --here`로 다시 붙여 주세요.",
    )
}

fn unusable(trouble: Trouble) -> CliError {
    match trouble {
        Trouble::Ended => ended(),
        Trouble::Moved => CliError::new(
            Kind::LoginRequired,
            "attachment_moved",
            "붙인 저장소가 다른 자리에서 옮겨 온 것 같아서 연결을 쓰지 않아요. 여기서 쓰려면 `oort login --here`로 다시 붙여 주세요.",
        ),
        Trouble::Changed => CliError::new(
            Kind::LoginRequired,
            "attachment_changed",
            "이 자리의 저장소가 붙일 때의 것이 아니라서 연결을 쓰지 않아요. 여기서 쓰려면 `oort login --here`로 다시 붙여 주세요.",
        ),
    }
}

/// `--tool claude_code`, `--tool codex`: the very text to add.
fn flags(rows: &[(&Row, Option<Trouble>)]) -> String {
    let flags: BTreeSet<String> = rows
        .iter()
        .map(|(row, _)| format!("`--tool {}`", row.tool.as_str()))
        .collect();
    flags.into_iter().collect::<Vec<_>>().join(" · ")
}

/// The table of D34 over the rows met here, nearest folder first.
pub fn choose(here: &Here, list: &List, tool: Option<Tool>) -> Choice {
    let Met { levels, unseen } = match here.meet(&list.attachments) {
        Ok(met) => met,
        Err(error) => return Choice::Closed(error),
    };
    let Some(nearest) = levels.first() else {
        return unseen.map_or(Choice::Unattached, Choice::Closed);
    };
    let take = |row: &Row, trouble: Option<Trouble>| match trouble {
        None => Choice::Attached(Box::new(row.clone())),
        Some(trouble) => Choice::Closed(unusable(trouble)),
    };
    let Some(tool) = tool else {
        return match nearest.rows.as_slice() {
            [(row, trouble)] => take(row, *trouble),
            several => Choice::Closed(CliError::usage(
                "attachment_tool_needed",
                format!(
                    "이 폴더에는 도구가 둘 이상 붙어 있어요. 자기 도구의 것을 더해 다시 불러 주세요: {}",
                    flags(several)
                ),
            )),
        };
    };
    let (project, _) = nearest.rows[0];
    for (index, level) in levels.iter().enumerate() {
        let mut ours = level.rows.iter().filter(|(row, _)| row.tool == tool);
        let Some(first) = ours.next() else { continue };
        // Of two rows of one tool in one folder, the one that is still what it was.
        let (row, trouble) = ours.fold(*first, |best, next| {
            if best.1.is_some() && next.1.is_none() {
                *next
            } else {
                best
            }
        });
        // A row further out stands in for this folder only if it is the same project's.
        let same = nearest
            .rows
            .iter()
            .all(|(other, _)| other.same_project(project))
            && row.same_project(project);
        if index > 0 && trouble.is_none() && !same {
            return Choice::Closed(CliError::failure(
                "attachment_other_project",
                "이 폴더는 다른 도구로 붙어 있고, 바깥 폴더의 연결은 다른 프로젝트의 것이라 쓰지 않아요. 이 폴더에 이 도구를 붙여 주세요(`oort login --here`).",
            ));
        }
        return take(row, trouble);
    }
    if let Some(error) = unseen {
        return Choice::Closed(error);
    }
    Choice::OtherTool(CliError::new(
        Kind::LoginRequired,
        "attachment_other_tool",
        format!(
            "이 폴더에는 이 도구의 연결이 없어요(붙은 것: {}). `oort login --here`로 이 도구를 붙여 주세요.",
            flags(&nearest.rows)
        ),
    ))
}

/// How `row` stands, seen from its own folder. Nobody is asked and no credential is read.
pub fn standing(row: &Row, list: &List, account_home: Option<&Path>) -> Standing {
    if matches!(
        std::fs::symlink_metadata(&row.folder),
        Err(error) if matches!(
            error.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
        )
    ) {
        return Standing::Missing;
    }
    if row.state == RowState::Ended {
        return Standing::Ended;
    }
    let here = account_home.and_then(|home| Here::at(Path::new(&row.folder), home).ok());
    let stands = here.is_some_and(|here| {
        here.own(&list.attachments).is_ok_and(|rows| {
            rows.iter()
                .any(|(own, trouble)| *own == row && trouble.is_none())
        })
    });
    if stands {
        Standing::On
    } else {
        Standing::Changed
    }
}
