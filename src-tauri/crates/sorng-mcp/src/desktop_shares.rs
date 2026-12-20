use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use uuid::Uuid;

const MAX_IMAGE_BYTES: usize = 1024 * 1024;
const MAX_TERMINAL_BYTES: usize = 32 * 1024;
const TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Copy)]
pub(crate) enum ShareKind {
    RdpScreenshot,
    TerminalSelection,
}

#[derive(Default)]
pub(crate) struct DesktopShares {
    screenshot: Option<Share>,
    terminal: Option<Share>,
}

struct Share {
    code: Uuid,
    expires: Instant,
    data: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_snapshot_is_discarded_even_with_the_right_code() {
        let mut shares = DesktopShares::default();
        let code = shares
            .create(ShareKind::RdpScreenshot, "/9j/2Q==".into())
            .unwrap();
        shares.screenshot.as_mut().unwrap().expires = Instant::now();
        assert!(shares.take(ShareKind::RdpScreenshot, &code).is_none());
        assert!(shares.screenshot.is_none());
    }

    #[test]
    fn terminal_share_accepts_bounded_plain_text() {
        let mut shares = DesktopShares::default();
        let kind = ShareKind::TerminalSelection;
        for data in [
            " \n".to_owned(),
            "\x1b[31mred".to_owned(),
            "é".repeat(MAX_TERMINAL_BYTES / 2 + 1),
        ] {
            assert!(shares.create(kind, data).is_err());
        }
        let data = "\t output\r\n";
        let code = shares.create(kind, data.into()).unwrap();
        assert_eq!(shares.take(kind, &code).as_deref(), Some(data));
        assert!(shares.take(kind, &code).is_none());
    }
}

impl ShareKind {
    fn validate(self, data: &str) -> Result<(), String> {
        if matches!(self, Self::TerminalSelection) {
            if data.len() > MAX_TERMINAL_BYTES || data.trim().is_empty() {
                return Err("Select up to 32 KiB of terminal text".into());
            }
            if data
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
            {
                return Err(
                    "The terminal selection contains unsupported control characters".into(),
                );
            }
            return Ok(());
        }
        if data.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
            return Err("The screenshot exceeds 1 MiB".into());
        }
        let bytes = STANDARD
            .decode(data)
            .map_err(|_| "Invalid screenshot encoding")?;
        if bytes.len() > MAX_IMAGE_BYTES
            || !bytes.starts_with(&[0xff, 0xd8, 0xff])
            || !bytes.ends_with(&[0xff, 0xd9])
        {
            return Err("Expected a JPEG screenshot of at most 1 MiB".into());
        }
        Ok(())
    }
}

impl DesktopShares {
    fn slot(&mut self, kind: ShareKind) -> &mut Option<Share> {
        match kind {
            ShareKind::RdpScreenshot => &mut self.screenshot,
            ShareKind::TerminalSelection => &mut self.terminal,
        }
    }

    pub(crate) fn expire(&mut self) {
        let now = Instant::now();
        for slot in [&mut self.screenshot, &mut self.terminal] {
            if slot.as_ref().is_some_and(|share| share.expires <= now) {
                *slot = None;
            }
        }
    }

    pub(crate) fn create(&mut self, kind: ShareKind, data: String) -> Result<String, String> {
        self.expire();
        let slot = self.slot(kind);
        if slot.is_some() {
            return Err("A share of this type is already waiting to be retrieved".into());
        }
        kind.validate(&data)?;
        let code = Uuid::new_v4();
        *slot = Some(Share {
            code,
            expires: Instant::now() + TTL,
            data,
        });
        Ok(code.to_string())
    }

    pub(crate) fn take(&mut self, kind: ShareKind, code: &str) -> Option<String> {
        self.expire();
        let slot = self.slot(kind);
        if Uuid::parse_str(code).ok()? != slot.as_ref()?.code {
            return None;
        }
        slot.take().map(|share| share.data)
    }
}
