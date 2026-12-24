use std::{
    fs::{self, DirBuilder},
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};

use ashpd::zbus::{self, fdo, message::Header, names::OwnedUniqueName, Connection, Proxy};
use serde::{Deserialize, Deserializer, Serialize};
use tokio::{sync::oneshot, time::timeout};

use crate::{computer::Frame, files::FileError};

const KWIN: &str = "org.kde.KWin";
const SCRIPT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Window {
    #[serde(deserialize_with = "deserialize_id")]
    id: String,
    title: String,
    app: String,
    monitor: String,
    active: bool,
    minimized: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ActivateRequest {
    pub run_id: String,
    pub bot_name: String,
    pub confirm: bool,
    #[serde(deserialize_with = "deserialize_id")]
    pub id: String,
}

pub(crate) enum Operation {
    List,
    Activate(String),
}

pub(crate) fn deserialize_id<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let id = String::deserialize(deserializer)?;
    if id.len() == 36
        && id.bytes().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
    {
        Ok(id)
    } else {
        Err(serde::de::Error::custom("invalid KWin window id"))
    }
}

fn check_desktop(desktop: &str, session: &str) -> Result<(), FileError> {
    if desktop
        .split(':')
        .any(|name| name.eq_ignore_ascii_case("KDE"))
        && session.eq_ignore_ascii_case("wayland")
    {
        Ok(())
    } else {
        Err(FileError::WindowsUnsupported)
    }
}

pub(crate) fn supported() -> Result<(), FileError> {
    check_desktop(
        &std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default(),
        &std::env::var("XDG_SESSION_TYPE").unwrap_or_default(),
    )
}

pub(crate) fn clean_text(text: &str, max: usize) -> String {
    text.chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(max)
        .collect()
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
enum Reply {
    Listed { windows: Vec<Window> },
    Activated,
    Located { window: WindowLocation },
    Missing,
    Failed,
}

fn parse_reply(operation: Operation, json: &str) -> Result<Frame, FileError> {
    match (operation, serde_json::from_str(json)) {
        (Operation::List, Ok(Reply::Listed { mut windows })) => {
            windows.truncate(100);
            for window in &mut windows {
                window.title = clean_text(&window.title, 200);
                window.app = clean_text(&window.app, 200);
                window.monitor = clean_text(&window.monitor, 64);
            }
            Ok(Frame::WindowsList { windows })
        }
        (Operation::Activate(id), Ok(Reply::Activated)) => Ok(Frame::WindowsActivate { id }),
        (Operation::Activate(_), Ok(Reply::Missing)) => Err(FileError::WindowNotFound),
        _ => Err(FileError::WindowsFailed),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WindowLocation {
    #[serde(deserialize_with = "deserialize_id")]
    pub id: String,
    pub title: String,
    pub pid: u32,
    pub active: bool,
    pub frame: WindowRect,
    pub client: WindowRect,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WindowRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl WindowRect {
    pub fn contains(&self, (x, y): (f64, f64)) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.width && y < self.y + self.height
    }
}

pub(super) async fn locate(id: Option<&str>) -> Result<WindowLocation, FileError> {
    supported()?;
    let result = timeout(SCRIPT_TIMEOUT, kwin_script(id, true))
        .await
        .map_err(|_| FileError::Timeout)??;
    match serde_json::from_str(&result) {
        Ok(Reply::Located { window }) if window.pid != 0 => Ok(window),
        Ok(Reply::Missing) => Err(FileError::WindowNotFound),
        _ => Err(FileError::WindowsFailed),
    }
}

const SCRIPT: &str = r#"
    function windowId(w) {
        const id = String(w.internalId || w.uuid || "").replace(/^\{|\}$/g, "").toLowerCase();
        return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? id : "";
    }
    function topLevel(w) {
        return !w.specialWindow && !w.popupWindow && !w.outline && !w.deleted;
    }
    function text(value, max) {
        const clean = String(value || "").replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu, "");
        return Array.from(clean).slice(0, max).join("");
    }
    function rect(value) {
        return { x: value.x, y: value.y, width: value.width, height: value.height };
    }
    function send(reply) {
        callDBus(destination, "/OwnBot/Windows", "org.ownbot.Windows", "Result", JSON.stringify(reply));
    }
    try {
        const all = workspace.windowList();
        if (lookup) {
            const w = target === null ? workspace.activeWindow : all.find(w => windowId(w) === target);
            if (!w || !topLevel(w) || !windowId(w)) {
                send({ status: "missing" });
                return;
            }
            send({ status: "located", window: { id: windowId(w), title: text(w.caption, 200),
                pid: w.pid, active: w === workspace.activeWindow,
                frame: rect(w.frameGeometry), client: rect(w.clientGeometry || w.frameGeometry) } });
        } else if (target === null) {
            const windows = [];
            for (let i = 0; i < all.length && windows.length < 100; i++) {
                const w = all[i];
                const id = windowId(w);
                if (!id || !topLevel(w)) continue;
                windows.push({
                    id, title: text(w.caption, 200), app: text(w.desktopFileName || w.desktopFile || w.resourceClass, 200),
                    monitor: text(w.output && w.output.name, 64), active: w === workspace.activeWindow,
                    minimized: Boolean(w.minimized),
                });
            }
            send({ status: "listed", windows });
        } else {
            callDBus(destination, "/OwnBot/Windows", "org.ownbot.Windows", "CanActivate", function (allowed) {
                if (!allowed) return;
                try {
                    const w = workspace.windowList().find(w => topLevel(w) && windowId(w) === target);
                    if (!w) {
                        send({ status: "missing" });
                        return;
                    }
                    w.minimized = false;
                    workspace.activeWindow = w;
                    send({ status: "activated" });
                } catch (_) {
                    send({ status: "failed" });
                }
            });
        }
    } catch (_) {
        send({ status: "failed" });
    }
"#;

struct Callback {
    kwin: OwnedUniqueName,
    reply: Mutex<Option<oneshot::Sender<String>>>,
    activation: bool,
}

impl Callback {
    fn is_kwin_sender(&self, header: &Header<'_>) -> bool {
        header
            .sender()
            .is_some_and(|name| name.as_str() == self.kwin.as_str())
    }
}

#[zbus::interface(name = "org.ownbot.Windows", crate = "ashpd::zbus")]
impl Callback {
    fn can_activate(&self, #[zbus(header)] header: Header<'_>) -> bool {
        self.activation
            && self.is_kwin_sender(&header)
            && self
                .reply
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|reply| !reply.is_closed())
    }

    fn result(&self, #[zbus(header)] header: Header<'_>, json: String) {
        if self.is_kwin_sender(&header) && json.len() <= 256 * 1024 {
            if let Some(reply) = self.reply.lock().unwrap().take() {
                let _ = reply.send(json);
            }
        }
    }
}

struct ScriptFile(PathBuf);

impl Drop for ScriptFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("windows.js"));
        let _ = fs::remove_dir(&self.0);
    }
}

struct LoadedScript {
    connection: Connection,
    kwin: OwnedUniqueName,
    name: String,
}

impl Drop for LoadedScript {
    fn drop(&mut self) {
        let connection = self.connection.clone();
        let kwin = self.kwin.clone();
        let name = self.name.clone();
        tokio::spawn(async move {
            let _ = timeout(Duration::from_secs(1), async {
                let proxy = Proxy::new(
                    &connection,
                    kwin.as_str(),
                    "/Scripting",
                    "org.kde.kwin.Scripting",
                )
                .await?;
                proxy
                    .call::<_, _, bool>("unloadScript", &(name.as_str(),))
                    .await
            })
            .await;
        });
    }
}

async fn kwin_script(target: Option<&str>, lookup: bool) -> Result<String, FileError> {
    let connection = Connection::session()
        .await
        .map_err(|_| FileError::WindowsFailed)?;
    let bus = fdo::DBusProxy::new(&connection)
        .await
        .map_err(|_| FileError::WindowsFailed)?;
    let kwin = bus
        .get_name_owner(KWIN.try_into().expect("valid KWin bus name"))
        .await
        .map_err(|error| match error {
            fdo::Error::NameHasNoOwner(_) => FileError::WindowsUnsupported,
            _ => FileError::WindowsFailed,
        })?;
    let destination = connection.unique_name().ok_or(FileError::WindowsFailed)?;
    let (sender, receiver) = oneshot::channel();
    connection
        .object_server()
        .at(
            "/OwnBot/Windows",
            Callback {
                kwin: kwin.clone(),
                reply: Mutex::new(Some(sender)),
                activation: target.is_some() && !lookup,
            },
        )
        .await
        .map_err(|_| FileError::WindowsFailed)?;

    let name = format!("ownbot-windows-{:032x}", rand::random::<u128>());
    let directory = std::env::temp_dir().join(&name);
    DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .map_err(|_| FileError::WindowsFailed)?;
    let file = ScriptFile(directory);
    let path = file.0.join("windows.js");
    let source = format!(
        "(function () {{ const destination = {}; const target = {}; const lookup = {lookup}; {SCRIPT} }})();",
        serde_json::to_string(destination.as_str()).map_err(|_| FileError::WindowsFailed)?,
        serde_json::to_string(&target).map_err(|_| FileError::WindowsFailed)?,
    );
    fs::write(&path, source).map_err(|_| FileError::WindowsFailed)?;

    let proxy = Proxy::new(
        &connection,
        kwin.as_str(),
        "/Scripting",
        "org.kde.kwin.Scripting",
    )
    .await
    .map_err(|_| FileError::WindowsFailed)?;
    // Register cleanup before loadScript, including cancellation while waiting for its reply.
    let _script = LoadedScript {
        connection: connection.clone(),
        kwin: kwin.clone(),
        name: name.clone(),
    };
    let loaded: i32 = proxy
        .call(
            "loadScript",
            &(
                path.to_str().ok_or(FileError::WindowsFailed)?,
                name.as_str(),
            ),
        )
        .await
        .map_err(|_| FileError::WindowsFailed)?;
    if loaded < 0 {
        return Err(FileError::WindowsFailed);
    }
    // KWin can return zero from loadScript. Completion is confirmed by the script callback.
    proxy
        .call::<_, _, ()>("start", &())
        .await
        .map_err(|_| FileError::WindowsFailed)?;
    receiver.await.map_err(|_| FileError::WindowsFailed)
}

pub(crate) async fn perform(operation: Operation) -> Result<Frame, FileError> {
    let target = match &operation {
        Operation::List => None,
        Operation::Activate(id) => Some(id.as_str()),
    };
    let json = timeout(SCRIPT_TIMEOUT, kwin_script(target, false))
        .await
        .map_err(|_| FileError::Timeout)??;
    parse_reply(operation, &json)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "11111111-1111-4111-8111-111111111111";

    #[test]
    fn accepts_only_plasma_wayland() {
        assert_eq!(check_desktop("KDE", "wayland"), Ok(()));
        assert_eq!(
            check_desktop("KDE", "x11"),
            Err(FileError::WindowsUnsupported)
        );
        assert_eq!(
            check_desktop("GNOME", "wayland"),
            Err(FileError::WindowsUnsupported)
        );
        assert_eq!(check_desktop("", ""), Err(FileError::WindowsUnsupported));
    }

    #[test]
    fn parses_and_caps_the_window_result() {
        let sample = serde_json::json!({
            "id": ID, "title": "Sample\u{202e} Notes", "app": "org.kde.kate",
            "monitor": "eDP-1", "active": false, "minimized": true,
        });
        let reply = serde_json::json!({"status": "listed", "windows": vec![sample; 101]});
        let Frame::WindowsList { windows } =
            parse_reply(Operation::List, &reply.to_string()).unwrap()
        else {
            panic!("Expected a window list");
        };
        assert_eq!(windows.len(), 100);
        assert_eq!(windows[0].id, ID);
        assert_eq!(windows[0].title, "Sample Notes");
        assert_eq!(windows[0].monitor, "eDP-1");
        assert!(windows[0].minimized);
        assert!(matches!(
            parse_reply(Operation::List, r#"{"status":"listed","windows":[{}]}"#),
            Err(FileError::WindowsFailed)
        ));
    }

    #[test]
    fn distinguishes_a_closed_window_from_a_script_failure() {
        let activate = || Operation::Activate(ID.into());
        assert!(
            matches!(parse_reply(activate(), r#"{"status":"activated"}"#), Ok(Frame::WindowsActivate { id }) if id == ID)
        );
        assert!(matches!(
            parse_reply(activate(), r#"{"status":"missing"}"#),
            Err(FileError::WindowNotFound)
        ));
        assert!(matches!(
            parse_reply(activate(), r#"{"status":"failed"}"#),
            Err(FileError::WindowsFailed)
        ));
    }

    #[test]
    fn strips_control_and_bidi_characters_before_limiting_unicode_titles() {
        let title = format!("\u{202e}\u{009f}📖\n\u{2067}{}", "界".repeat(200));
        assert_eq!(clean_text(&title, 200), format!("📖{}", "界".repeat(199)));
    }
}
