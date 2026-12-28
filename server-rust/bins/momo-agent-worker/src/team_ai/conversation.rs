//! The conversation of one turn, as each call of its model carries it (ADR-0201 증보 2026-12-28 CV, #8097).
//!
//! What may be known, and of which rooms, is `momo_workspace_actions::team_ai_conversation`'s. This is what a turn keeps
//! between two calls: before every one of them it looks again and writes anew the turns that hold people's lines — the
//! request ([`Talk::request_again`]) with the clean lines under it, and what `read_conversation` gave. A message deleted
//! while the model thought is in none of the three in a later call.
//!
//! A sensitive card and the hand-over to Hermes are decided from the request alone (CV6): the answer that asks for one with
//! lines in front of it is dropped, and the rest of the turn is asked without them ([`Talk::goes_alone`]).

use momo_db::PgPool;
use momo_workspace_actions::team_ai_conversation::{
    self as conversation, ConversationPrompt, Lines, Place, Reading, View,
};

use super::*;

/// How much of the conversation went out with the turn's fullest call: numbers for the audit row, never a line.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Carried {
    lines: usize,
    chars: usize,
    withheld: usize,
    /// An earlier answer that was found on the web was among them ([`Lines::searched`]), at any call of the turn: the server
    /// fetches no link of what it answers. It closes nothing else.
    pub(super) searched: bool,
    /// An answer was dropped and the rest of the turn asked without them (CV6).
    pub(super) asked_again: bool,
}

impl Carried {
    fn record(&mut self, lines: &Lines) {
        self.lines = self.lines.max(lines.count());
        self.chars = self.chars.max(lines.chars());
        self.withheld = self.withheld.max(lines.withheld());
        self.searched |= lines.searched();
    }

    /// More than any turn can carry, for the test that weighs the audit row.
    #[cfg(test)]
    pub(super) fn the_most() -> Carried {
        Carried {
            lines: 99,
            chars: 99_999,
            withheld: 99,
            searched: true,
            asked_again: true,
        }
    }

    /// The row's `context`. `None` for a turn that carried nothing: every turn of a channel.
    pub(super) fn to_json(self) -> Option<Value> {
        (self.lines > 0).then(|| {
            let mut context =
                json!({"lines": self.lines, "chars": self.chars, "withheld": self.withheld});
            if self.asked_again {
                context["asked_again"] = json!(true);
            }
            context
        })
    }
}

/// One result of a tool, as it stands in a user turn.
pub(super) struct Given {
    text: String,
    /// It is what `read_conversation` gave, and is read again before every call.
    reading: Option<Reading>,
}

impl From<String> for Given {
    fn from(text: String) -> Given {
        Given {
            text,
            reading: None,
        }
    }
}

pub(super) struct Talk {
    /// `None`: a channel. Nothing is looked at, and nothing below ever does anything.
    place: Option<Place>,
    /// What the last look found. `None`: outside the range of CV1.
    view: Option<View>,
    /// The user turns that hold a reading: where each stands among the messages, and all it is made of.
    turns: Vec<(usize, Vec<Given>)>,
    /// The rest of the turn goes by the request alone ([`Talk::goes_alone`]). The place stays: the request itself is read
    /// anew as ever.
    alone: bool,
}

impl Talk {
    pub(super) fn at(place: Option<Place>) -> Talk {
        Talk {
            place,
            view: None,
            turns: Vec::new(),
            alone: false,
        }
    }

    /// Look at the conversation as it stands now.
    pub(super) async fn look(
        &mut self,
        pool: &PgPool,
        carried: &mut Carried,
    ) -> Result<(), DbError> {
        let Some(place) = self.place.as_ref().filter(|_| !self.alone) else {
            return Ok(());
        };
        let readings: Vec<Reading> = self
            .turns
            .iter()
            .flat_map(|(_, given)| given)
            .filter_map(|given| given.reading)
            .collect();
        self.view = conversation::look(pool, place, &readings).await?;
        if let Some(view) = &self.view {
            carried.record(&view.lines);
        }
        Ok(())
    }

    /// The request as it stands now, for a call after the first one (CV4-1). `None`: a channel, where it is asked as it was.
    pub(super) async fn request_again(
        &self,
        pool: &PgPool,
        files_on: bool,
    ) -> Result<Option<RequestText>, DbError> {
        let Some(place) = self.place.clone() else {
            return Ok(None);
        };
        with_tenant_tx(pool, place.workspace_id, move |conn| {
            let place = place.clone();
            Box::pin(async move {
                let (ws, message) = (place.workspace_id, place.message);
                let folded = &place.folded;
                team_ai_request::request_text_in_tx(conn, ws, message, folded, files_on).await
            })
        })
        .await
        .map(Some)
    }

    pub(super) fn prompt(&self) -> ConversationPrompt {
        match self.view {
            _ if self.alone => ConversationPrompt::Alone,
            Some(_) => ConversationPrompt::On,
            None => ConversationPrompt::Off,
        }
    }

    /// Did the call that was just answered have a line of the conversation in front of it?
    pub(super) fn has_lines(&self) -> bool {
        let lines = self.view.as_ref().map(|view| view.lines.count());
        lines.is_some_and(|lines| lines > 0)
    }

    /// From here on the turn is asked as one outside the range is (CV6): no line, no tool, and nothing of the calls before,
    /// whatever anybody waits for or takes back meanwhile. So there is nothing to ask again a second time.
    pub(super) fn goes_alone(&mut self, messages: &mut Vec<ChatMessage>) {
        self.alone = true;
        self.view = None;
        self.turns.clear();
        messages.truncate(2);
    }

    /// The tool, where there is a conversation to read.
    pub(super) fn tool(&self) -> Option<momo_agent::tools::ToolDefinition> {
        self.view
            .is_some()
            .then(conversation::read_conversation_definition)
    }

    /// Is this a call of a tool the last look put on offer? Anywhere else it is a tool that does not exist.
    pub(super) fn offers(&self, tool: &str) -> bool {
        self.view.is_some() && conversation::is_read_conversation(tool)
    }

    /// The call of the tool.
    pub(super) async fn read(
        &self,
        pool: &PgPool,
        args: &Value,
    ) -> Result<(ToolOutcome, Option<Reading>), DbError> {
        match &self.place {
            Some(place) => conversation::read_conversation(pool, place, args).await,
            None => Ok((ToolOutcome::NotFound, None)),
        }
    }

    pub(super) fn given(outcome: &ToolOutcome, reading: Option<Reading>) -> Given {
        Given {
            text: outcome.render(conversation::TOOL_READ_CONVERSATION),
            reading,
        }
    }

    /// The results of one answer's tools become the next user turn.
    pub(super) fn answer(&mut self, messages: &mut Vec<ChatMessage>, given: Vec<Given>) {
        messages.push(ChatMessage::user(joined(&given)));
        if given.iter().any(|given| given.reading.is_some()) {
            self.turns.push((messages.len() - 1, given));
        }
    }

    /// Write what the last look found where the next call reads it: under the request, and in place of what the readings
    /// gave before. A reading of a conversation that is out of the range by now gives nothing any more.
    pub(super) fn write(&mut self, messages: &mut [ChatMessage], request: &str) {
        let (turn, again) = match &self.view {
            Some(view) => (view.lines.under(request), view.readings.clone()),
            None => (team_ai::user_turn(request), Vec::new()),
        };
        messages[1] = ChatMessage::user(turn);
        let mut again = again.into_iter();
        for (index, given) in &mut self.turns {
            for given in given.iter_mut().filter(|given| given.reading.is_some()) {
                let outcome = again.next().unwrap_or(ToolOutcome::NotFound);
                given.text = outcome.render(conversation::TOOL_READ_CONVERSATION);
            }
            messages[*index] = ChatMessage::user(joined(given));
        }
    }
}

fn joined(given: &[Given]) -> String {
    let texts: Vec<&str> = given.iter().map(|given| given.text.as_str()).collect();
    texts.join("\n\n")
}
