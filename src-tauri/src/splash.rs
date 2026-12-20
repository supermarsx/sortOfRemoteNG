use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// Inline the canonical app icon so native startup needs no frontend server.
const SPLASH_HTML: &str = concat!(
    r##"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="dark">
<style>
body { margin: 0; background: #020617; }
"##,
    include_str!("../../app/styles/launch.css"),
    r##"</style>
</head>
<body>
  <div class="sor-launch" data-tauri-drag-region aria-label="sortOfRemoteNG loading">
    <div class="launch-body">
      <div class="launch-mark" aria-hidden="true">"##,
    include_str!("../icons/app-icon-source.svg"),
    r##"</div>
      <div class="launch-title">sortOf<span class="accent">Remote</span>NG</div>
      <div class="launch-tagline">Remote Connection Manager</div>
      <div class="launch-track" role="progressbar" aria-label="Loading application"><div class="launch-fill"></div></div>
      <div class="launch-status" role="status">Starting up…</div>
    </div>
  </div>
</body>
</html>"##
);

/// Percent-encode a string for use in a data URI (inline helper).
fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(char::from(b"0123456789ABCDEF"[(b >> 4) as usize]));
                out.push(char::from(b"0123456789ABCDEF"[(b & 0x0F) as usize]));
            }
        }
    }
    out
}

/// Create and show the splash window.
pub fn show(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let data_uri = format!(
        "data:text/html;charset=utf-8,{}",
        percent_encode(SPLASH_HTML)
    );
    let builder = WebviewWindowBuilder::new(app, "splash", WebviewUrl::External(data_uri.parse()?))
        .general_autofill_enabled(false)
        .title("sortOfRemoteNG")
        .inner_size(340.0, 240.0)
        .resizable(false)
        .decorations(false)
        .center()
        .always_on_top(true);
    // `transparent` on macOS requires Tauri's `macos-private-api` feature,
    // which the app deliberately does not enable. Keep the transparent splash
    // on every other platform; macOS falls back to an opaque window.
    #[cfg(not(target_os = "macos"))]
    let builder = builder.transparent(true);
    builder.build()?;
    Ok(())
}

/// Close the splash window.
/// Called from the frontend once the app is ready. The frontend applies the
/// persisted startup window policy (show, maximize, minimize, or hide to tray)
/// after this returns, so this command must not force the main window visible.
/// (Used by sorng-commands-core via #[path] include, not by this crate directly.)
#[allow(dead_code)]
#[tauri::command]
pub async fn close_splash(app: AppHandle) {
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_splash_embeds_the_exact_app_icon() {
        assert!(SPLASH_HTML.contains(include_str!("../icons/app-icon-source.svg")));
        assert!(SPLASH_HTML.contains("sortOf<span class=\"accent\">Remote</span>NG"));
        assert!(!SPLASH_HTML.contains("class=\"spinner\""));
    }

    #[test]
    fn encoded_splash_is_a_self_contained_accessible_document() {
        assert!(SPLASH_HTML.contains("aria-label=\"sortOfRemoteNG loading\""));
        assert!(SPLASH_HTML.contains("role=\"progressbar\""));
        assert!(SPLASH_HTML.contains("prefers-reduced-motion"));

        let encoded = percent_encode(SPLASH_HTML);
        assert!(encoded.starts_with("%3C%21DOCTYPE%20html%3E"));
        assert!(!encoded
            .chars()
            .any(|character| matches!(character, '<' | '>' | '#' | ' ')));
    }
}
