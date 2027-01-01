use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::OnceLock;

use reqwest::Url;
use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::{NotificationBuilder, NotificationExt};

use crate::{config::Config, links, window, Desktop};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Notice {
    id: String,
    thread_id: String,
    outcome: String,
    read: bool,
    completion: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct Notifications {
    notifications: Vec<Notice>,
    pub unread: u64,
}

pub(crate) struct Alert {
    pub id: String,
    pub thread: String,
    pub title: &'static str,
}

impl Alert {
    pub fn new(kind: &str, id: &str, thread: &str, title: &'static str) -> Option<Self> {
        (links::uuid(id) && links::uuid(thread)).then(|| Self {
            id: format!("{kind}:{id}"),
            thread: thread.to_ascii_lowercase(),
            title,
        })
    }
}

impl Notifications {
    pub fn alerts(self) -> impl Iterator<Item = Alert> {
        self.notifications.into_iter().filter_map(|notice| {
            if notice.read {
                return None;
            }
            let title = match notice.outcome.as_str() {
                "completed" if notice.completion.as_deref() == Some("proposed_done") => {
                    "Task ready for review"
                }
                "completed" => "Routine completed",
                "failed" => "Run failed",
                "waiting_input" | "waiting_takeover" => "A routine needs your attention",
                _ => return None,
            };
            Alert::new("notice", &notice.id, &notice.thread_id, title)
        })
    }
}

static NEXT_ID: AtomicI32 = AtomicI32::new(1);

pub(crate) fn setup(app: &AppHandle) {
    let app = app.clone();
    let _ = app.clone().notification().on_action(move |action| {
        if action.action_id() != "tap" {
            return;
        }
        let Some(notice) = action.notification() else {
            return;
        };
        if notice
            .extra()
            .get("about")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
        {
            window::show_about(&app);
        }
        let origin = notice
            .extra()
            .get("origin")
            .and_then(serde_json::Value::as_str);
        let thread = notice
            .extra()
            .get("thread")
            .and_then(serde_json::Value::as_str);
        if let (Some(origin), Some(thread)) = (origin, thread) {
            if app.state::<Desktop>().config.get().server_origin.as_deref() == Some(origin)
                && links::uuid(thread)
            {
                window::show_path(&app, &format!("/c/{thread}"));
            }
        }
    });
}

/// Whether an informational notice (a reply, a finished routine, an update) shows: the person can turn these
/// off, and the chat already open needs none. Notices about bots acting on this computer do not use this.
fn informational(config: &Config, viewing: impl FnOnce() -> bool) -> bool {
    config.show_notifications && !viewing()
}

pub(crate) fn show(app: &AppHandle, origin: &Url, alert: &Alert) {
    let config = app.state::<Desktop>().config.get();
    if !informational(&config, || window::is_viewing(app, origin, &alert.thread)) {
        return;
    }
    let _ = builder(app)
        .id(NEXT_ID.fetch_add(1, Ordering::Relaxed))
        .title("OwnBot")
        .body(alert.title)
        .extra("thread", &alert.thread)
        .extra("origin", origin.origin().ascii_serialization())
        .show();
}

pub(crate) fn update(app: &AppHandle, tag: &str) {
    if !informational(&app.state::<Desktop>().config.get(), || false) {
        return;
    }
    let _ = builder(app)
        .id(NEXT_ID.fetch_add(1, Ordering::Relaxed))
        .title("OwnBot update available")
        .body(format!("{tag} is ready to view in About."))
        .extra("about", true)
        .show();
}

/// Starts a notification that carries the OwnBot icon. Notification servers load the icon from a file, and
/// development builds and AppImages have no icon installed in the system theme, so the app writes its own copy once.
pub(crate) fn builder(app: &AppHandle) -> NotificationBuilder<tauri::Wry> {
    static ICON: OnceLock<Option<String>> = OnceLock::new();
    let icon = ICON.get_or_init(|| {
        let dir = app.path().app_cache_dir().ok()?;
        std::fs::create_dir_all(&dir).ok()?;
        let path = dir.join("notification-icon.png");
        std::fs::write(&path, include_bytes!("../icons/128x128.png")).ok()?;
        path.to_str().map(str::to_owned)
    });
    let builder = app.notification().builder();
    match icon {
        Some(path) => builder.icon(path.clone()),
        None => builder,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn selects_actionable_unread_notifications() {
        let id = "22222222-2222-4222-8222-222222222222";
        let notice = |outcome, read, completion| {
            json!({
                "id": id, "threadId": id, "outcome": outcome, "read": read, "completion": completion,
                "botId": id, "runId": id, "title": "Sample", "createdAt": "2026-01-01T00:00:00Z", "externalSkipped": 0
            })
        };
        let response: Notifications = serde_json::from_value(json!({
            "notifications": [
                notice("completed", false, Some("proposed_done")),
                notice("failed", false, None), notice("waiting_input", true, None), notice("cancelled", false, None)
            ],
            "nextCursor": null,
            "unread": 3
        })).unwrap();
        assert_eq!(response.unread, 3);
        assert_eq!(
            response
                .alerts()
                .map(|alert| alert.title)
                .collect::<Vec<_>>(),
            ["Task ready for review", "Run failed"]
        );
    }

    #[test]
    fn informational_notices_follow_the_setting_and_skip_the_open_chat() {
        let mut config = Config::default();
        assert!(informational(&config, || false));
        assert!(!informational(&config, || true));
        config.show_notifications = false;
        assert!(!informational(&config, || {
            panic!("a muted notice needs no window check")
        }));
    }
}
