//! What one turn of the team AI answers: the message that called it **and the messages the same person
//! added before anything had started** (ADR-0245 CQ8, #8097).
//!
//! The send that folds a message into a waiting turn writes the message's id on the job
//! (`folded_message_ids`), so nobody guesses later which lines were meant for the helper: a line to a
//! colleague in the same thread is on no list. Both sides read a request through [`request_text_in_tx`]:
//! the server asks whether it is still [`whole`](RequestText::whole) before it folds, and the worker shows
//! the model [`turn`](RequestText::turn) — in the first turn, in every later step of a work and in a
//! delegation alike. One function, so a message that was folded is a message the model is shown.

use momo_db::{DbError, PgConnection};
use momo_messaging::invite_link::mask_links;
use uuid::Uuid;

use crate::team_ai::MAX_TRIGGER_CHARS;
use crate::team_ai_attachments::{
    attachment_list_block, readable_attachments_in_tx, LISTED_ATTACHMENTS_MAX,
};

/// The least of the final turn that stays the person's own words, whatever is listed after them.
const MIN_REQUEST_CHARS: usize = 600;
/// How many picture ids a turn names.
const LISTED_PICTURES_MAX: usize = 20;
/// What stands between two messages of one request.
const MESSAGE_BREAK: &str = "\n\n";

/// A request as the team AI reads it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RequestText {
    /// What the person wrote, as they wrote it, oldest message first — without the lines the server adds.
    /// The only text a name may legitimately come from (ADR-0201 증보 v4 P1).
    pub words: String,
    /// The user turn: the words with every invite masked, then the ids of the pictures and files.
    pub turn: String,
    /// Everything of the request is in [`turn`](Self::turn): no word was cut and every file is named.
    pub whole: bool,
    /// The message that called the helper is still there. Without it what was added to it is no request.
    pub called: bool,
}

/// The request that `trigger_message_id` and the messages folded into its turn make, read from the
/// **live rows** — never from a job's copy of them.
///
/// Of the ids on the list only what the trigger's own author typed in the trigger's own conversation
/// counts: a deleted message, a text the server wrote in their name (`sent_via = 'server_template'`) and
/// anybody else's message are not part of what they asked.
pub async fn request_text_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    trigger_message_id: Uuid,
    folded_message_ids: &[Uuid],
    files_on: bool,
) -> Result<RequestText, DbError> {
    let messages: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT m.id, COALESCE(m.body, '') \
           FROM message t \
           JOIN message m ON m.workspace_id = t.workspace_id \
                         AND m.channel_id = t.channel_id \
                         AND m.author_member_id = t.author_member_id \
          WHERE t.workspace_id = $1 AND t.id = $2 \
            AND (m.id = t.id \
                 OR (m.id = ANY($3) AND m.sent_via IS DISTINCT FROM 'server_template')) \
            AND m.deleted_at IS NULL \
          ORDER BY m.seq",
    )
    .bind(workspace_id)
    .bind(trigger_message_id)
    .bind(folded_message_ids)
    .fetch_all(&mut *conn)
    .await?;
    let (ids, bodies): (Vec<Uuid>, Vec<String>) = messages.into_iter().unzip();
    let pictures: Vec<Uuid> =
        momo_messaging::image_attachments_for_messages_in_tx(conn, workspace_id, &ids)
            .await?
            .into_iter()
            .filter_map(|(_, id, _, _, size)| {
                (size <= momo_messaging::AGENT_AVATAR_IN_MAX_BYTES_ATTACHMENT as i64).then_some(id)
            })
            .collect();
    // #4970: the readable files (ids, types, sizes — never a name) while `files` is on.
    let files = if files_on {
        readable_attachments_in_tx(conn, workspace_id, &ids).await?
    } else {
        Vec::new()
    };
    Ok(RequestText {
        called: ids.contains(&trigger_message_id),
        ..compose(bodies.join(MESSAGE_BREAK), &pictures, &files)
    })
}

/// The words, then the picture ids, then the files (#4970), inside the turn's budget. What the server
/// lists is reserved **first**, so a long request is cut before an id is — but the files yield to a floor
/// of [`MIN_REQUEST_CHARS`] for the person's own words (twenty pictures and a few documents must not
/// squeeze a request down to a few characters), whole entries only. An invite in the words is a
/// placeholder, as in every other text the helper reads (#8079), before that cut.
fn compose(words: String, pictures: &[Uuid], files: &[(Uuid, String, i64)]) -> RequestText {
    let masked = mask_links(&words).into_owned();
    let mut listed = String::new();
    if !pictures.is_empty() {
        listed.push_str("\n[데이터: 이 메시지의 이미지 attachmentId]\n");
        for id in pictures.iter().take(LISTED_PICTURES_MAX) {
            listed.push_str(&format!("{id}\n"));
        }
    }
    let room = MAX_TRIGGER_CHARS
        .saturating_sub(MIN_REQUEST_CHARS)
        .saturating_sub(listed.chars().count());
    let block = attachment_list_block(files);
    let named = whole_lines_within(&block, room);
    listed.push_str(&named);
    let budget = MAX_TRIGGER_CHARS.saturating_sub(listed.chars().count());
    let whole = masked.chars().count() <= budget
        && pictures.len() <= LISTED_PICTURES_MAX
        && files.len() <= LISTED_ATTACHMENTS_MAX as usize
        && named == block;
    let mut turn: String = masked.chars().take(budget).collect();
    turn.push_str(&listed);
    RequestText {
        words,
        turn,
        whole,
        called: true,
    }
}

/// The whole lines of `block` that fit in `room` characters (an empty string when not even one entry
/// does: a header with nothing under it names no id).
fn whole_lines_within(block: &str, room: usize) -> String {
    if block.chars().count() <= room {
        return block.to_string();
    }
    let mut kept = String::new();
    for line in block.split_inclusive('\n') {
        if kept.chars().count() + line.chars().count() > room {
            break;
        }
        kept.push_str(line);
    }
    if kept.matches(" · ").count() == 0 {
        return String::new();
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::team_ai::user_turn;

    fn turn(words: &str, pictures: &[Uuid], files: &[(Uuid, String, i64)]) -> String {
        compose(words.to_string(), pictures, files).turn
    }

    fn documents(ids: std::ops::RangeInclusive<u128>) -> Vec<(Uuid, String, i64)> {
        ids.map(|i| (Uuid::from_u128(i), "application/pdf".to_string(), 123_456))
            .collect()
    }

    #[test]
    fn a_long_profile_request_keeps_its_image_ids_inside_the_final_turn_budget() {
        let ids = (1..=20).map(Uuid::from_u128).collect::<Vec<_>>();
        let turn_text = turn(&"가".repeat(2000), &ids, &[]);
        let final_turn = user_turn(&turn_text);
        assert_eq!(final_turn.chars().count(), MAX_TRIGGER_CHARS);
        for id in ids {
            assert!(final_turn.contains(&id.to_string()));
        }
        assert_eq!(turn("짧은 부탁", &[], &[]), "짧은 부탁");
    }

    /// #8079: an invite a person pasted beside the call goes to no provider, wherever the cut falls.
    #[test]
    fn an_invite_in_the_request_is_a_placeholder_wherever_the_cut_falls() {
        let code = format!("momo_ainv_v1.{}.{}", Uuid::nil(), "Zq7-".repeat(10));
        for link in [code, "https://oort.example/join?code=Zq7Ab3xK9".to_string()] {
            for lead in 0..=MAX_TRIGGER_CHARS {
                let turn = turn(&format!("{} {link}", "가".repeat(lead)), &[], &[]);
                assert!(!turn.contains("Zq7"), "{lead}: {turn}");
            }
        }
        // Every shape the app takes for a person's invite (ADR-0243 D12).
        let shown = momo_test_support::shapes_shown_by(|text| turn(text, &[], &[]));
        assert_eq!(shown, Vec::<String>::new());
    }

    /// #4970: the readable-files block is reserved **before** the request's own text is cut, like the
    /// image ids, so a long request loses its tail and never an id; and a message with no files adds
    /// nothing.
    #[test]
    fn a_long_request_keeps_its_file_list_inside_the_final_turn_budget() {
        let files = documents(1..=8);
        let final_turn = user_turn(&turn(&"가".repeat(3000), &[], &files));
        assert_eq!(final_turn.chars().count(), MAX_TRIGGER_CHARS);
        for (id, _, _) in &files {
            assert!(final_turn.contains(&id.to_string()), "{id} was cut");
        }
        assert!(final_turn.contains("read_attachment"));
        // the person's own words still get most of the turn
        assert!(
            final_turn.chars().filter(|c| *c == '가').count() > 700,
            "the request was squeezed out"
        );
    }

    /// #4970: twenty pictures (the image-id block) and eight documents (the files block) in one message
    /// still leave the person's request its floor; the pictures' ids are never cut, and the files block
    /// keeps whole entries only.
    #[test]
    fn many_attachments_never_squeeze_the_request_below_its_floor() {
        let ids: Vec<Uuid> = (1..=20).map(Uuid::from_u128).collect();
        let files = documents(101..=108);
        let final_turn = user_turn(&turn(&"가".repeat(3000), &ids, &files));
        assert_eq!(final_turn.chars().count(), MAX_TRIGGER_CHARS);
        assert!(
            final_turn.chars().filter(|c| *c == '가').count() >= MIN_REQUEST_CHARS,
            "the request kept less than its floor"
        );
        for id in &ids {
            assert!(
                final_turn.contains(&id.to_string()),
                "picture id {id} was cut"
            );
        }
        // some entries fit, and each one that is there is whole
        let listed = final_turn.matches("application/pdf · 123456바이트").count();
        assert!(listed >= 1 && listed < files.len(), "{listed} entries");
        for line in final_turn.lines().filter(|l| l.contains(" · ")) {
            assert!(line.ends_with("바이트"), "a half-listed entry: {line}");
        }
        // room for nothing is no block, not a header over nothing
        let block = attachment_list_block(&files);
        assert_eq!(whole_lines_within(&block, 10), "");
        assert_eq!(whole_lines_within(&block, 10_000), block);
    }

    /// CQ8: `whole` is what the server folds on, so it must be `true` only when the model is shown every
    /// word and every id — and it must not be `false` for a request that fits.
    #[test]
    fn whole_means_every_word_and_every_file_is_in_the_turn() {
        let picture = |n: u128| (1..=n).map(Uuid::from_u128).collect::<Vec<_>>();
        for (words, pictures, files) in [
            (1, picture(0), vec![]),
            (MAX_TRIGGER_CHARS, picture(0), vec![]),
            (MAX_TRIGGER_CHARS + 1, picture(0), vec![]),
            (MIN_REQUEST_CHARS, picture(20), vec![]),
            (MIN_REQUEST_CHARS, picture(21), vec![]),
            (MIN_REQUEST_CHARS, picture(0), documents(101..=108)),
            (MIN_REQUEST_CHARS, picture(0), documents(101..=109)),
            (MIN_REQUEST_CHARS, picture(20), documents(101..=108)),
            (1_400, picture(3), documents(101..=101)),
        ] {
            let request = compose("가".repeat(words), &pictures, &files);
            let shown = user_turn(&request.turn);
            let everything = shown.matches('가').count() == words
                && pictures.iter().all(|id| shown.contains(&id.to_string()))
                && files
                    .iter()
                    .all(|(id, _, _)| shown.contains(&id.to_string()));
            assert_eq!(
                request.whole,
                everything,
                "{words} words, {} pictures, {} files",
                pictures.len(),
                files.len()
            );
        }
        assert!(compose("가".repeat(MAX_TRIGGER_CHARS), &[], &[]).whole);
        assert!(!compose("가".repeat(MAX_TRIGGER_CHARS + 1), &[], &[]).whole);
    }
}
