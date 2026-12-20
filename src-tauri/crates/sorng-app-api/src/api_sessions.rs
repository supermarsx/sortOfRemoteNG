use serde::Serialize;
use std::sync::{Arc, Mutex};

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

// One registry per listener. The desktop holds only a weak reference so a
// stopped server cannot leave stale logins behind.
#[derive(Clone, Default)]
pub struct ApiSessionMonitor(Arc<Mutex<std::sync::Weak<ApiSessions>>>);

impl ApiSessionMonitor {
    pub fn begin_run(&self) -> Arc<ApiSessions> {
        let sessions = Arc::new(ApiSessions::default());
        *self.0.lock().unwrap() = Arc::downgrade(&sessions);
        sessions
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiSession {
    id: String,
    principal: String,
    address: Option<String>,
    last_seen: i64,
    expires_at: Option<i64>,
    requests: u64,
    #[serde(skip)]
    revoked: bool,
}

#[derive(Default)]
pub struct ApiSessions(Mutex<std::collections::HashMap<String, ApiSession>>);

impl ApiSessions {
    fn fingerprint(token: &str) -> String {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(token.as_bytes()))
    }

    fn current(
        &self,
        now: i64,
    ) -> std::sync::MutexGuard<'_, std::collections::HashMap<String, ApiSession>> {
        let mut rows = self.0.lock().unwrap();
        // Keep revoked entries beyond JWT clock skew. Never evict a revocation
        // to make room for a different client.
        rows.retain(|_, row| {
            row.expires_at
                .map_or(row.last_seen + 900 > now, |exp| exp + 120 > now)
        });
        rows
    }

    pub fn login(&self, token: &str, user: &str, expires: i64) -> bool {
        let now = now_seconds();
        let mut rows = self.current(now);
        let key = Self::fingerprint(token);
        if let Some(row) = rows.get(&key) {
            return !row.revoked;
        }
        if rows.len() >= 4096 {
            return false;
        }
        rows.insert(
            key,
            ApiSession {
                id: uuid::Uuid::new_v4().to_string(),
                principal: user.to_owned(),
                address: None,
                last_seen: now,
                expires_at: Some(expires),
                requests: 0,
                revoked: false,
            },
        );
        true
    }

    pub fn logout(&self, token: &str) {
        if let Some(row) = self.0.lock().unwrap().get_mut(&Self::fingerprint(token)) {
            row.revoked = true;
        }
    }

    pub fn observe(&self, token: Option<&str>, principal: &str, address: String) -> bool {
        let now = now_seconds();
        let mut rows = self.0.lock().unwrap();
        let row = if let Some(token) = token {
            // Signature, role and expiry have already been checked by the gate.
            let Some(row) = rows.get_mut(&Self::fingerprint(token)) else {
                return true;
            };
            if row.revoked {
                return false;
            }
            row
        } else {
            let key = format!("{principal}:{address}");
            if rows.len() >= 1024 && !rows.contains_key(&key) {
                rows.retain(|_, row| row.expires_at.is_some() || row.last_seen + 900 > now);
                if rows.len() >= 1024 {
                    return true;
                }
            }
            rows.entry(key).or_insert_with(|| ApiSession {
                id: uuid::Uuid::new_v4().to_string(),
                principal: principal.to_owned(),
                address: None,
                last_seen: now,
                expires_at: None,
                requests: 0,
                revoked: false,
            })
        };
        row.address = Some(address);
        row.last_seen = now;
        row.requests = row.requests.saturating_add(1);
        true
    }

    fn list(&self) -> Vec<ApiSession> {
        let now = now_seconds();
        let mut rows: Vec<_> = self
            .current(now)
            .values()
            .filter(|r| !r.revoked && r.expires_at.is_none_or(|exp| exp > now))
            .cloned()
            .collect();
        rows.sort_by_key(|r| (std::cmp::Reverse(r.last_seen), r.id.clone()));
        rows
    }

    fn revoke(&self, id: &str) -> bool {
        let mut rows = self.0.lock().unwrap();
        let Some(row) = rows
            .values_mut()
            .find(|r| r.id == id && r.expires_at.is_some() && !r.revoked)
        else {
            return false;
        };
        row.revoked = true;
        true
    }
}

impl ApiSessionMonitor {
    pub fn list(&self) -> Vec<ApiSession> {
        self.0
            .lock()
            .unwrap()
            .upgrade()
            .map(|s| s.list())
            .unwrap_or_default()
    }

    pub fn revoke(&self, id: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .upgrade()
            .is_some_and(|s| s.revoke(id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revocation_is_scoped_and_credentials_stay_private() {
        let monitor = ApiSessionMonitor::default();
        let server = monitor.begin_run();
        let expires = now_seconds() + 3600;
        assert!(server.login("sensitive-token", "alice", expires));
        assert!(server.observe(Some("sensitive-token"), "user:alice", "127.0.0.1".into()));
        let rows = monitor.list();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].requests, 1);
        assert!(!serde_json::to_string(&rows)
            .unwrap()
            .contains("sensitive-token"));
        assert!(monitor.revoke(&rows[0].id));
        assert!(!server.observe(Some("sensitive-token"), "user:alice", "127.0.0.1".into()));
        assert!(monitor.list().is_empty());
        assert!(server.login("second", "alice", expires));
        server.logout("second");
        assert!(monitor.list().is_empty());
    }

    #[test]
    fn stateless_activity_groups_by_address_and_dies_with_listener() {
        let monitor = ApiSessionMonitor::default();
        let server = monitor.begin_run();
        for _ in 0..2 {
            assert!(server.observe(None, "api-key", "::1".into()));
        }
        let rows = monitor.list();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].requests, 2);
        assert!(!monitor.revoke(&rows[0].id));
        assert!(server.login("expired", "bob", now_seconds() - 1));
        assert_eq!(monitor.list().len(), 1);
        drop(server);
        assert!(monitor.list().is_empty());
    }
}
