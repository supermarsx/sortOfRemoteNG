//! Explicit owner-window typing, separate from all automatic-login grants.
//! Secret-bearing requests deliberately implement neither Debug nor Serialize.
use crate::ipc::OriginBrowserIdentity;
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

pub const REQUEST: &str = "sorng.manual-input.request.v1";
pub const RESPONSE: &str = "sorng.manual-input.response.v1";
pub const CAPTURE_MS: u64 = 60_000;
pub const TYPE_MS: u64 = 30_000;
pub const RECEIPT_MS: u64 = 600;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ManualInputReason {
    UnsupportedFrame,
    FieldNotEmpty,
    FocusLost,
    TimedOut,
    Cancelled,
    Stale,
    /// Plain-HTTP document that is neither the saved source nor a user-allowed
    /// origin. Fixed wire text only; the page origin is never echoed.
    OriginNotAllowed,
}
impl ManualInputReason {
    pub fn wire(self) -> &'static str {
        match self {
            Self::UnsupportedFrame => "unsupported-frame",
            Self::FieldNotEmpty => "field-not-empty",
            Self::FocusLost => "focus-lost",
            Self::TimedOut => "timed-out",
            Self::Cancelled => "cancelled",
            Self::Stale => "stale",
            Self::OriginNotAllowed => "origin-not-allowed",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "unsupported-frame" => Some(Self::UnsupportedFrame),
            "field-not-empty" => Some(Self::FieldNotEmpty),
            "focus-lost" => Some(Self::FocusLost),
            "timed-out" => Some(Self::TimedOut),
            "cancelled" => Some(Self::Cancelled),
            "stale" => Some(Self::Stale),
            "origin-not-allowed" => Some(Self::OriginNotAllowed),
            _ => None,
        }
    }
}

/// HTTPS retains the existing manual-entry policy. HTTP must be the immutable
/// saved source or an exact origin the user explicitly allowed for typing
/// (`typing_origins`, canonical; no wildcard, subdomain or port leakage), never
/// a redirect or a destination admitted by network grants alone.
#[cfg(any(feature = "cef-host", test))]
pub(crate) fn document_allowed(
    source_origin: &str,
    typing_origins: &[String],
    document_url: &str,
) -> bool {
    crate::native_features::browser_origin(document_url).is_some_and(|origin| {
        origin.starts_with("https://")
            || origin == source_origin
            || typing_origins.iter().any(|allowed| *allowed == origin)
    })
}

#[cfg(any(feature = "cef-host", test))]
pub(crate) fn document_allowed_with_override(
    source_origin: &str,
    typing_origins: &[String],
    document_url: &str,
    allow_any_origin: bool,
) -> bool {
    document_allowed(source_origin, typing_origins, document_url)
        || (allow_any_origin && crate::native_features::browser_origin(document_url).is_some())
}

/// The refusal for a document that failed `document_allowed`: the distinct
/// `origin-not-allowed` only for an HTTP document, otherwise `None` so the
/// caller keeps its existing generic reason.
#[cfg(any(feature = "cef-host", test))]
pub(crate) fn refusal_for_document(document_url: &str) -> Option<&'static str> {
    crate::native_features::browser_origin(document_url)
        .filter(|origin| origin.starts_with("http://"))
        .map(|_| ManualInputReason::OriginNotAllowed.wire())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManualInputRequest {
    pub identity: OriginBrowserIdentity,
    pub view_id: Option<String>,
    pub action: ManualInputAction,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ManualInputAction {
    Capture {},
    CapturePassword { origin: String },
    Type {
        capture_id: String,
        text: String,
        credential_kind: CredentialKind,
        restore_focus: bool,
        starts_at_unix_ms: Option<u64>,
        expires_at_unix_ms: Option<u64>,
        #[serde(default)]
        typing_mode: TypingMode,
    },
    Cancel {
        capture_id: String,
    },
}
impl Drop for ManualInputAction {
    fn drop(&mut self) {
        if let Self::Type { text, .. } = self {
            text.zeroize();
        }
    }
}
#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CredentialKind {
    Credential,
    Totp,
}
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TypingMode {
    #[default]
    Simulated,
    Instant,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualInputResponse {
    pub status: &'static str,
    pub capture_id: String,
}
impl ManualInputResponse {
    /// A valid capture request can wait for a user-selected field without
    /// issuing a target token or disclosing any credential.
    #[cfg(any(feature = "cef-host", test))]
    pub(crate) fn waiting() -> Self {
        Self {
            status: "waiting",
            capture_id: String::new(),
        }
    }
}

pub fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 80
        && token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}
pub fn code_current(starts: u64, expires: u64, now: u64) -> bool {
    starts <= now && now < expires && expires.saturating_sub(starts) <= 120_000
}
impl ManualInputRequest {
    pub fn validate(&self, now: u64) -> Result<(), &'static str> {
        self.identity
            .validate()
            .map_err(|_| "The manual typing browser identity is invalid.")?;
        if self
            .view_id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 128 || id.chars().any(char::is_control))
        {
            return Err("The selected website view is invalid.");
        }
        match &self.action {
            ManualInputAction::Capture {} => Ok(()),
            ManualInputAction::CapturePassword { origin }
                if self.view_id.is_none() && origin.len() <= 512 &&
                url::Url::parse(origin).is_ok_and(|url|url.scheme()=="https" && url.origin().ascii_serialization()==*origin) => Ok(()),
            ManualInputAction::Cancel { capture_id } if valid_token(capture_id) => Ok(()),
            ManualInputAction::Type {
                capture_id,
                text,
                credential_kind,
                restore_focus,
                starts_at_unix_ms,
                expires_at_unix_ms,
                ..
            } => {
                if !valid_token(capture_id)
                    || !restore_focus
                    || text.is_empty()
                    || text.len() > 16_384
                    || text.encode_utf16().count() > 4096
                    || text.chars().any(char::is_control)
                {
                    return Err("Manual typing requires a current capture, explicit focus restoration and bounded single-line text.");
                }
                if *credential_kind == CredentialKind::Totp {
                    if !(6..=8).contains(&text.len())
                        || !text.bytes().all(|b| b.is_ascii_digit())
                        || !starts_at_unix_ms
                            .zip(*expires_at_unix_ms)
                            .is_some_and(|(s, e)| code_current(s, e, now))
                    {
                        return Err("The authenticator code is expired or not yet valid. Generate a fresh code and try again.");
                    }
                } else if starts_at_unix_ms.is_some() || expires_at_unix_ms.is_some() {
                    return Err("Credential typing cannot carry an authenticator validity window.");
                }
                Ok(())
            }
            _ => Err("The manual typing capture is invalid."),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn any_page_typing_is_explicit_http_only_and_does_not_accept_special_urls() {
        let source = "https://saved.test";
        assert!(!super::document_allowed_with_override(source, &[], "http://other.test:8080/login", false));
        assert!(super::document_allowed_with_override(source, &[], "http://other.test:8080/login", true));
        for url in ["file:///tmp/login", "data:text/html,test", "javascript:void(0)", "about:blank", "not a URL"] {
            assert!(!super::document_allowed_with_override(source, &[], url, true));
        }
    }
    #[test]
    fn all_fixed_manual_typing_reasons_round_trip_without_page_strings() {
        use super::ManualInputReason::*;
        for reason in [
            UnsupportedFrame,
            FieldNotEmpty,
            FocusLost,
            TimedOut,
            Cancelled,
            Stale,
            OriginNotAllowed,
        ] {
            let value = serde_json::to_value(reason).unwrap();
            assert_eq!(value.as_str(), Some(reason.wire()));
            assert_eq!(
                serde_json::from_value::<super::ManualInputReason>(value).unwrap(),
                reason
            );
            assert_eq!(super::ManualInputReason::parse(reason.wire()), Some(reason));
        }
        assert!(super::ManualInputReason::parse("page supplied secret").is_none());
        assert!(serde_json::from_str::<super::ManualInputReason>("\"pending\"").is_err());
    }
    use super::*;
    #[test]
    fn manual_http_input_requires_exact_saved_source_scheme_host_and_port() {
        let source = "http://device.test:8080";
        assert!(document_allowed(
            source,
            &[],
            "http://device.test:8080/login?q=x#f"
        ));
        assert!(document_allowed(
            "http://device.test",
            &[],
            "http://device.test:80/login"
        ));
        for (source, url) in [
            (source, "http://device.test/login"),
            (source, "http://device.test:8081/login"),
            (source, "http://sub.device.test:8080/login"),
            (source, "http://device.test.evil.test:8080/login"),
            ("https://device.test:8080", "http://device.test:8080/login"),
            ("https://device.test", "http://device.test/login"),
            (source, "http://user:pass@device.test:8080/login"),
            (source, "file:///login.html"),
            (source, "about:blank"),
        ] {
            assert!(!document_allowed(source, &[], url), "{source} -> {url}");
        }
        // HTTPS destinations retain their existing manual-entry semantics.
        assert!(document_allowed(source, &[], "https://other.test:8443/login"));
        assert!(document_allowed(
            "https://device.test",
            &[],
            "https://other.test/login"
        ));
    }

    #[test]
    fn user_allowed_http_origin_is_exact_scheme_host_and_port() {
        let source = "http://device.test:8080";
        let allowed = vec!["http://other.test:9000".to_string()];
        assert!(document_allowed(
            source,
            &allowed,
            "http://other.test:9000/login?q=1#f"
        ));
        // The saved source keeps working next to the allow-list.
        assert!(document_allowed(source, &allowed, "http://device.test:8080/"));
        for url in [
            "http://other.test/login",
            "http://other.test:9001/login",
            "http://other.test:80/login",
            "http://sub.other.test:9000/login",
            "http://other.test.evil.test:9000/login",
            "http://evil.other.test:9000/login",
            "https://other.test:9000/login",
            "http://user:pass@other.test:9000/login",
            "http://other.test:9000@evil.test/login",
            "file:///login.html",
            "about:blank",
        ] {
            // HTTPS is allowed regardless; everything else must stay refused.
            assert_eq!(
                document_allowed(source, &allowed, url),
                url.starts_with("https://"),
                "{url}"
            );
        }
        // A wildcard or non-canonical entry is a literal that never matches.
        for entry in [
            "http://*.other.test:9000",
            "http://other.test:9000/",
            "other.test",
        ] {
            assert!(
                !document_allowed(source, &[entry.to_string()], "http://other.test:9000/x"),
                "{entry}"
            );
        }
        // HTTPS destinations are unaffected by the list.
        assert!(document_allowed(source, &allowed, "https://anything.test/login"));
        assert!(document_allowed(source, &[], "https://anything.test/login"));
    }

    #[test]
    fn origin_not_allowed_is_only_for_http_documents() {
        assert_eq!(
            refusal_for_document("http://other.test:9000/login"),
            Some("origin-not-allowed")
        );
        assert_eq!(refusal_for_document("https://other.test/login"), None);
        assert_eq!(refusal_for_document("about:blank"), None);
        assert_eq!(refusal_for_document("file:///login.html"), None);
    }

    #[test]
    fn waiting_for_focus_never_issues_a_capture_token() {
        let response = serde_json::to_value(ManualInputResponse::waiting()).unwrap();
        assert_eq!(
            response,
            serde_json::json!({"status":"waiting","captureId":""})
        );
    }
    fn request(action: &str) -> Result<ManualInputRequest, serde_json::Error> {
        serde_json::from_str(&format!(
            r#"{{"identity":{{"ownerDatabaseId":"db","connectionId":"connection","sessionId":"session","attemptId":"11111111-1111-4111-8111-111111111111"}},"action":{action}}}"#
        ))
    }
    #[test]
    fn password_capture_is_origin_bound() {
        for origin in ["http://example.test","https://example.test/path","file:///tmp","https://user@example.test"]{
            let action=serde_json::json!({"kind":"capturePassword","origin":origin});
            assert!(request(&action.to_string()).unwrap().validate(0).is_err());
        }
        let action=serde_json::json!({"kind":"capturePassword","origin":"https://example.test"});
        assert!(request(&action.to_string()).unwrap().validate(0).is_ok());
    }
    #[test]
    fn request_schema_is_closed_and_values_are_bounded() {
        for action in [
            r#"{"kind":"capture","script":"unsafe"}"#,
            r#"{"kind":"paste"}"#,
            r#"{"kind":"type","captureId":"a","text":"x","credentialKind":"credential","restoreFocus":true,"submit":true}"#,
        ] {
            assert!(request(action).is_err());
        }
        for (text, valid) in [("", false), ("text", true), ("x\n", false)] {
            let action = serde_json::json!({"kind":"type","captureId":"a","text":text,"credentialKind":"credential","restoreFocus":true});
            assert_eq!(
                request(&action.to_string()).unwrap().validate(10).is_ok(),
                valid
            );
        }
        let large = serde_json::json!({"kind":"type","captureId":"a","text":"x".repeat(4097),"credentialKind":"credential","restoreFocus":true});
        assert!(request(&large.to_string()).unwrap().validate(10).is_err());
    }
    #[test]
    fn totp_requires_explicit_current_bounded_window_and_digits() {
        for (s, e, now, valid) in [
            (100, 200, 99, false),
            (100, 200, 100, true),
            (100, 200, 199, true),
            (100, 200, 200, false),
            (200, 100, 150, false),
            (0, 120001, 1, false),
        ] {
            assert_eq!(code_current(s, e, now), valid);
            let action = serde_json::json!({"kind":"type","captureId":"a","text":"123456","credentialKind":"totp","restoreFocus":true,"startsAtUnixMs":s,"expiresAtUnixMs":e});
            assert_eq!(
                request(&action.to_string()).unwrap().validate(now).is_ok(),
                valid
            );
        }
        assert!(request(r#"{"kind":"type","captureId":"a","text":"123456","credentialKind":"totp","restoreFocus":true}"#).unwrap().validate(10).is_err());
    }
    #[test]
    fn restoration_and_tokens_are_explicit() {
        for token in ["", "../escape", "token with spaces"] {
            assert!(!valid_token(token));
        }
        assert!(request(r#"{"kind":"type","captureId":"a","text":"secret","credentialKind":"credential","restoreFocus":false}"#).unwrap().validate(10).is_err());
        assert!(request(r#"{"kind":"cancel","captureId":"a"}"#)
            .unwrap()
            .validate(10)
            .is_ok());
    }
}
