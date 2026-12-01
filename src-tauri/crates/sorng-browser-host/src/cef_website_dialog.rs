use super::*;
use std::sync::atomic::AtomicU8;
use std::sync::Weak;

const WAITING: u8 = 0;
const CANCELLED: u8 = 1;
const ACCEPTED: u8 = 2;
const CLOSED: u8 = 3;

pub struct WebsiteDialog {
    pub identity: BrowserIdentity,
    pub origin: Option<String>,
    pub message: String,
    pub confirmation: bool,
}

/// Carries only a decision across the application and CEF UI threads.
pub struct WebsiteDialogReply(Arc<AtomicU8>);

impl WebsiteDialogReply {
    pub fn is_pending(&self) -> bool {
        self.0.load(Ordering::Acquire) == WAITING
    }

    pub fn complete(self, accepted: bool) {
        self.resolve(if accepted { ACCEPTED } else { CANCELLED });
    }

    fn resolve(&self, result: u8) {
        let _ = self
            .0
            .compare_exchange(WAITING, result, Ordering::AcqRel, Ordering::Acquire);
    }
}

impl Drop for WebsiteDialogReply {
    fn drop(&mut self) {
        self.resolve(CANCELLED);
    }
}

pub(super) fn dialog_handler(shared: Arc<Shared>) -> JsdialogHandler {
    NativeJsDialog::new(shared, Arc::default())
}

wrap_jsdialog_handler! {
    struct NativeJsDialog { shared: Arc<Shared>, active: Arc<Mutex<Option<Arc<AtomicU8>>>> }
    impl JsdialogHandler {
        fn on_jsdialog(&self, browser: Option<&mut Browser>, origin_url: Option<&CefString>,
            dialog_type: JsdialogType, message_text: Option<&CefString>, _default_prompt_text: Option<&CefString>,
            callback: Option<&mut JsdialogCallback>, suppress_message: Option<&mut i32>) -> i32 {
            let allowed = self.shared.page_dialogs_allowed(browser.as_deref());
            if let Some(suppress) = suppress_message {
                *suppress = i32::from(!allowed);
            } else if !allowed {
                if let Some(callback) = callback { callback.cont(0, None); }
                return 1;
            }
            if !allowed || !matches!(dialog_type, JsdialogType::ALERT | JsdialogType::CONFIRM) {
                return 0;
            }
            let (Some(browser), Some(callback)) = (browser, callback) else { return 0; };
            let result = Arc::new(AtomicU8::new(WAITING));
            let dialog = WebsiteDialog {
                identity: self.shared.identity.clone(),
                origin: origin_url.and_then(|url| browser_origin(&url.to_string())),
                message: message_text.map(|text| display_message(&text.to_string())).unwrap_or_default(),
                confirmation: dialog_type == JsdialogType::CONFIRM,
            };
            let handled = catch_unwind(AssertUnwindSafe(|| {
                self.shared.sink.on_website_dialog(dialog, WebsiteDialogReply(result.clone()))
            }));
            if matches!(handled, Ok(false)) {
                return 0;
            }
            *self.active.lock().unwrap_or_else(|error| error.into_inner()) = Some(result.clone());
            let mut poll = DialogPoll::new(Arc::downgrade(&self.shared), browser.clone(), callback.clone(), result.clone());
            if post_delayed_task(ThreadId::UI, Some(&mut poll), 100) != 1 {
                result.store(CLOSED, Ordering::Release);
                callback.cont(0, None);
            }
            1
        }

        fn on_reset_dialog_state(&self, _browser: Option<&mut Browser>) {
            if let Some(result) = self.active.lock().unwrap_or_else(|error| error.into_inner()).take() {
                result.store(CLOSED, Ordering::Release);
            }
        }

        fn on_before_unload_dialog(&self, browser: Option<&mut Browser>, _message_text: Option<&CefString>,
            _is_reload: i32, callback: Option<&mut JsdialogCallback>) -> i32 {
            if self.shared.page_dialogs_allowed(browser.as_deref()) { return 0; }
            // Revoked or hidden views cannot keep owner cleanup waiting.
            if let Some(callback) = callback { callback.cont(1, None); }
            1
        }
    }
}

wrap_task! {
    struct DialogPoll { shared: Weak<Shared>, browser: Browser, callback: JsdialogCallback, result: Arc<AtomicU8> }
    impl Task {
        fn execute(&self) {
            let result = self.result.load(Ordering::Acquire);
            if result == CLOSED { return; }
            let Some(shared) = self.shared.upgrade() else { return; };
            let current = shared.page_dialogs_allowed(Some(&self.browser));
            if current && result == WAITING {
                let mut next = DialogPoll::new(self.shared.clone(), self.browser.clone(), self.callback.clone(), self.result.clone());
                if post_delayed_task(ThreadId::UI, Some(&mut next), 100) == 1 { return; }
            }
            self.result.store(CLOSED, Ordering::Release);
            self.callback.cont(i32::from(current && result == ACCEPTED), None);
        }
    }
}

fn display_message(message: &str) -> String {
    let mut chars = message
        .chars()
        .filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\r' | '\t'));
    let mut text: String = chars.by_ref().take(4096).collect();
    if chars.next().is_some() {
        text.push('…');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cef_browser::dialog_tests::{completion, owner, Answers};
    use crate::cef_browser::tests::focus_browser;

    #[test]
    fn approval_cancellation_and_cef_reset_are_distinct() {
        for (answer, expected) in [(true, ACCEPTED), (false, CANCELLED)] {
            let state = Arc::new(AtomicU8::new(WAITING));
            let reply = WebsiteDialogReply(state.clone());
            assert!(reply.is_pending());
            reply.complete(answer);
            assert_eq!(state.load(Ordering::Acquire), expected);
        }
        let state = Arc::new(AtomicU8::new(WAITING));
        drop(WebsiteDialogReply(state.clone()));
        assert_eq!(state.load(Ordering::Acquire), CANCELLED);
        let state = Arc::new(AtomicU8::new(CLOSED));
        WebsiteDialogReply(state.clone()).complete(true);
        assert_eq!(state.load(Ordering::Acquire), CLOSED);
    }

    #[test]
    fn displays_bounded_plain_text() {
        assert_eq!(
            display_message("Line one\u{0}\nLine two"),
            "Line one\nLine two"
        );
        assert_eq!(display_message(&"😀".repeat(5000)).chars().count(), 4097);
    }

    #[tokio::test]
    async fn cef_callback_receives_the_answer_once_and_cancels_if_the_view_is_blocked() {
        let shared = owner().await;
        shared.allow_page_dialogs.store(true, Ordering::Release);
        let answers = Answers::default();
        for (approved, blocked, expected) in [(true, false, 1), (false, false, 0), (true, true, 0)]
        {
            shared.input_blocked.store(blocked, Ordering::Release);
            answers.lock().unwrap().clear();
            let result = Arc::new(AtomicU8::new(WAITING));
            WebsiteDialogReply(result.clone()).complete(approved);
            let poll = DialogPoll::new(
                Arc::downgrade(&shared),
                focus_browser(1, 41),
                completion(answers.clone()),
                result,
            );
            poll.execute();
            poll.execute();
            assert_eq!(*answers.lock().unwrap(), [(expected, true)]);
        }
        shared.revoke();
    }
}
