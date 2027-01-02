//! 서버가 남기는 기록을 시험이 읽어요. 실행한 SQL도 들어 있어서, 무엇을 몇 번 어떤 순서로 묻는지 볼 수 있어요.

use std::sync::{Arc, Mutex};

/// 서버가 남긴 모든 기록이에요. 실행한 SQL도 들어 있어요. 시험의 서버는 이 시험과 같은 실에서 돌아요.
#[derive(Clone, Default)]
pub struct Log(Arc<Mutex<Vec<String>>>);

impl Log {
    pub fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Log {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, S>,
    ) {
        struct Text(String);
        impl tracing::field::Visit for Text {
            fn record_debug(&mut self, _: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0 += &format!("{value:?} ");
            }
        }
        let mut text = Text(format!("{} ", event.metadata().target()));
        event.record(&mut text);
        self.0.lock().unwrap().push(text.0);
    }
}

impl Log {
    /// 글을 넣기 앞서 방의 순번부터 잡는 길이에요. 순번을 잡은 뒤에는 금칙어를 읽지 않았어요. 긴 글을 견주는 동안 같은 방의 다음 글이 기다리지 않아요.
    pub fn assert_words_come_before_the_counter(&self, what: &str) {
        let told = self.take();
        let last = |part: &str| told.iter().rposition(|line| line.contains(part));
        let words = last("SELECT settings -> $2::text FROM workspace").expect("금칙어를 읽어요");
        let counter = last("SELECT 1 FROM channel_seq WHERE channel_id = $1 FOR NO KEY UPDATE");
        let counter = counter.expect("방의 순번을 잡아요");
        assert!(words < counter, "{what}: {words} / {counter}");
    }
}
