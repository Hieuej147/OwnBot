use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};

use reqwest::Url;
use serde::{de::DeserializeOwned, Deserialize};
use tauri::{AppHandle, Manager};
use tokio::time::{sleep, Instant};

use crate::{
    http::{Body, Error, HttpClient, Request},
    links,
    notify::{self, Alert, Notifications},
    tray, Desktop,
};

const HEALTHY: Duration = Duration::from_secs(60);

fn jitter(attempt: u32) -> Duration {
    let cap = (1000_u64 << attempt.min(6)).min(60_000);
    Duration::from_millis(rand::random_range(0..=cap))
}

#[derive(Default)]
struct Seen {
    ids: HashSet<String>,
    order: VecDeque<String>,
}

impl Seen {
    fn insert(&mut self, id: &str) -> bool {
        if !self.ids.insert(id.to_owned()) {
            return false;
        }
        self.order.push_back(id.to_owned());
        if self.order.len() > 4096 {
            self.ids.remove(&self.order.pop_front().unwrap());
        }
        true
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Approval {
    interrupt_id: String,
    thread_id: String,
    kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    status: String,
    latest_run_id: Option<String>,
    thread_id: String,
    origin_thread_id: Option<String>,
    seen_at: Option<String>,
    last_activity_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct History {
    read_position: Option<ReadPosition>,
    read_target: Option<ReadTarget>,
    last_run_error: Option<RunError>,
}

#[derive(Deserialize)]
struct ReadPosition {
    unread: bool,
}

#[derive(Deserialize)]
struct ReadTarget {
    id: String,
    kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunError {
    run_id: String,
}

#[derive(Deserialize)]
#[serde(tag = "topic", rename_all = "kebab-case")]
enum Change {
    Thread { id: String },
    Tasks,
}

impl Change {
    fn parse(data: &str) -> Option<Self> {
        serde_json::from_str(data).ok()
    }
}

struct Feed<'a> {
    app: &'a AppHandle,
    http: &'a dyn HttpClient,
    origin: &'a Url,
    key: &'a str,
    seen: Seen,
    initialized: bool,
}

impl Feed<'_> {
    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, Error> {
        let mut request = Request::get(self.origin.join(path).unwrap());
        request.key = Some(self.key);
        self.http.send(request).await?.json().await
    }

    fn alert(&mut self, alert: Option<Alert>, announce: bool) {
        if let Some(alert) = alert {
            if self.seen.insert(&alert.id) && announce {
                notify::show(self.app, self.origin, &alert);
            }
        }
    }

    async fn notifications(&mut self) -> Result<(), Error> {
        let page = self
            .get::<Notifications>("/api/notifications?limit=100")
            .await?;
        tray::unread(self.app, page.unread);
        for alert in page.alerts() {
            self.alert(Some(alert), self.initialized);
        }
        Ok(())
    }

    async fn approvals(&mut self) -> Result<(), Error> {
        #[derive(Deserialize)]
        struct Inbox {
            items: Vec<Approval>,
        }
        for item in self.get::<Inbox>("/api/approvals/inbox").await?.items {
            if item.kind == "approval_required" {
                self.alert(
                    Alert::new(
                        "approval",
                        &item.interrupt_id,
                        &item.thread_id,
                        "Approval requested",
                    ),
                    self.initialized,
                );
            }
        }
        Ok(())
    }

    async fn tasks(&mut self) -> Result<(), Error> {
        #[derive(Deserialize)]
        struct Tasks {
            tasks: Vec<Task>,
        }
        for task in self.get::<Tasks>("/api/tasks?scope=active").await?.tasks {
            let title = match task.status.as_str() {
                "ready_for_review" => "Task ready for review",
                "failed" => "Task run failed",
                _ => continue,
            };
            if task
                .seen_at
                .as_ref()
                .is_some_and(|seen| seen >= &task.last_activity_at)
            {
                continue;
            }
            if let Some(run) = task.latest_run_id {
                // Keep one alert when the task and its chat both report the same failed run.
                let kind = if task.status == "failed" {
                    "failure"
                } else {
                    "task"
                };
                let thread = task.origin_thread_id.as_deref().unwrap_or(&task.thread_id);
                self.alert(Alert::new(kind, &run, thread, title), self.initialized);
            }
        }
        Ok(())
    }

    async fn thread(&mut self, thread: &str, announce: bool) -> Result<(), Error> {
        let history = self
            .get::<History>(&format!("/api/threads/{thread}/messages"))
            .await?;
        if let Some(error) = history.last_run_error {
            self.alert(
                Alert::new("failure", &error.run_id, thread, "Run failed"),
                announce,
            );
        }
        if history
            .read_position
            .is_some_and(|position| position.unread)
        {
            if let Some(target) = history
                .read_target
                .filter(|target| target.kind == "message")
            {
                self.alert(
                    Alert::new("reply", &target.id, thread, "New bot reply"),
                    announce,
                );
            }
        }
        Ok(())
    }

    async fn refresh(&mut self, change: Option<Change>) -> Result<(), Error> {
        self.notifications().await?;
        match change {
            None => {
                self.approvals().await?;
                self.tasks().await?;
                #[derive(Deserialize)]
                struct Chat {
                    id: String,
                    unread: bool,
                }
                #[derive(Deserialize)]
                struct Chats {
                    threads: Vec<Chat>,
                }
                let chats = self.get::<Chats>("/api/threads?limit=100").await?;
                for chat in chats
                    .threads
                    .into_iter()
                    .filter(|chat| chat.unread && links::uuid(&chat.id))
                {
                    if matches!(
                        self.thread(&chat.id, self.initialized).await,
                        Err(Error::Unauthorized)
                    ) {
                        return Err(Error::Unauthorized);
                    }
                }
                self.initialized = true;
            }
            Some(Change::Thread { id }) if links::uuid(&id) => {
                self.approvals().await?;
                self.thread(&id, self.initialized).await?;
            }
            Some(Change::Tasks) => self.tasks().await?,
            Some(_) => {}
        }
        Ok(())
    }
}

// SSE events are delimited by blank lines, independent of HTTP chunk boundaries.
#[derive(Default)]
struct Sse {
    line: Vec<u8>,
    event: String,
    data: String,
}

impl Sse {
    fn push(&mut self, chunk: &[u8]) -> Result<Vec<(String, String)>, Error> {
        let mut frames = Vec::new();
        for byte in chunk {
            if *byte != b'\n' {
                if self.line.len() >= 16 * 1024 {
                    return Err(Error::Failed);
                }
                self.line.push(*byte);
                continue;
            }
            let line = std::str::from_utf8(&self.line).map_err(|_| Error::Failed)?;
            let line = line.strip_suffix('\r').unwrap_or(line);
            if line.is_empty() {
                if !self.event.is_empty() {
                    frames.push((
                        std::mem::take(&mut self.event),
                        std::mem::take(&mut self.data),
                    ));
                }
                self.data.clear();
            } else if let Some((field, value)) = line.split_once(':') {
                let value = value.strip_prefix(' ').unwrap_or(value);
                match field {
                    "event" => self.event = value.into(),
                    "data" => {
                        if self.data.len() + value.len() > 16 * 1024 {
                            return Err(Error::Failed);
                        }
                        if !self.data.is_empty() {
                            self.data.push('\n');
                        }
                        self.data.push_str(value);
                    }
                    _ => {}
                }
            }
            self.line.clear();
        }
        Ok(frames)
    }
}

async fn connected(feed: &mut Feed<'_>, healthy: &mut bool) -> Result<(), Error> {
    let mut request = Request::get(feed.origin.join("/api/events").unwrap());
    request.key = Some(feed.key);
    request.stream = true;
    // Only test builds have a second `Body` variant.
    #[allow(clippy::infallible_destructuring_match)]
    let mut response = match feed.http.send(request).await? {
        Body::Network(response) => response,
        #[cfg(test)]
        Body::Fake(_) => return Err(Error::Failed),
    };
    let started = Instant::now();
    let mut sse = Sse::default();
    let mut last_refresh = started;
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Failed)? {
        for (event, data) in sse.push(&chunk)? {
            let refresh = match event.as_str() {
                "ready" => feed.refresh(None).await,
                "changed" => {
                    let Some(change) = Change::parse(&data) else {
                        continue;
                    };
                    feed.refresh(Some(change)).await
                }
                // A routine notification can be reconciled after the run's change hint.
                "ping" if last_refresh.elapsed() >= Duration::from_secs(30) => {
                    feed.notifications().await
                }
                "ping" => Ok(()),
                _ => continue,
            };
            if !matches!(event.as_str(), "ping")
                || last_refresh.elapsed() >= Duration::from_secs(30)
            {
                last_refresh = Instant::now();
            }
            if matches!(refresh, Err(Error::Unauthorized)) {
                return Err(Error::Unauthorized);
            }
            *healthy = started.elapsed() >= HEALTHY;
        }
    }
    Err(Error::Failed)
}

/// Runs until the server rejects the device key. The caller owns revocation and cancellation.
pub(crate) async fn run(app: &AppHandle, origin: &Url, key: &str) {
    let state = app.state::<Desktop>();
    let mut feed = Feed {
        app,
        http: &state.http,
        origin,
        key,
        seen: Seen::default(),
        initialized: false,
    };
    let mut attempt = 0_u32;
    loop {
        let mut healthy = false;
        if matches!(
            connected(&mut feed, &mut healthy).await,
            Err(Error::Unauthorized)
        ) {
            return;
        }
        if healthy {
            attempt = 0;
        }
        sleep(jitter(attempt)).await;
        attempt = attempt.saturating_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_changes_that_refresh_desktop_notifications() {
        assert!(matches!(
            Change::parse(r#"{"topic":"thread","id":"chat-id"}"#),
            Some(Change::Thread { id }) if id == "chat-id"
        ));
        assert!(matches!(
            Change::parse(r#"{"topic":"tasks"}"#),
            Some(Change::Tasks)
        ));
        for topic in ["invitations", "vault-requests", "user-computers", "unknown"] {
            assert!(Change::parse(&format!(r#"{{"topic":"{topic}"}}"#)).is_none());
        }
        assert!(Change::parse("not JSON").is_none());
    }

    #[test]
    fn full_jitter_stays_within_exponential_caps() {
        for (attempt, cap) in [(0, 1000), (1, 2000), (5, 32000), (6, 60000), (100, 60000)] {
            for _ in 0..32 {
                assert!(jitter(attempt) <= Duration::from_millis(cap));
            }
        }
    }

    #[test]
    fn parses_frames_across_http_chunks() {
        let mut stream = Sse::default();
        assert!(stream.push(b"event: chan").ok().unwrap().is_empty());
        assert!(stream
            .push(b"ged\r\ndata: {}\r\n\r")
            .ok()
            .unwrap()
            .is_empty());
        assert_eq!(
            stream.push(b"\nevent: ping\n\n").ok().unwrap(),
            [
                ("changed".into(), "{}".into()),
                ("ping".into(), String::new())
            ]
        );
    }
}
