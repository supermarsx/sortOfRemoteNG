use serde::Serialize;
use std::time::{Duration, Instant};

const REQUEST_LIFETIME: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CefAction {
    OpenSavedHome,
    ReviewSavedScript,
}

#[derive(Clone, Serialize)]
pub struct CefRequest {
    pub id: String,
    pub action: CefAction,
}

#[derive(Default)]
pub(crate) struct CefRequests(Option<(CefRequest, Instant)>);

impl CefRequests {
    pub(crate) fn enqueue(&mut self, action: CefAction) -> Option<String> {
        if self.pending().is_some() {
            return None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.0 = Some((
            CefRequest {
                id: id.clone(),
                action,
            },
            Instant::now(),
        ));
        Some(id)
    }

    pub(crate) fn pending(&self) -> Option<&CefRequest> {
        self.0
            .as_ref()
            .filter(|(_, created)| created.elapsed() < REQUEST_LIFETIME)
            .map(|(request, _)| request)
    }

    pub(crate) fn consume(&mut self, id: &str) -> Option<CefAction> {
        if self.pending()?.id != id {
            return None;
        }
        self.0.take().map(|(request, _)| request.action)
    }
}
