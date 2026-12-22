use std::{
    collections::BTreeSet,
    io,
    net::{TcpStream, ToSocketAddrs},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    client_tls_with_config,
    http::{header::AUTHORIZATION, HeaderValue},
    protocol::WebSocketConfig,
    Error, HandshakeError, Message, WebSocket,
};

use crate::{tray, window, Desktop};

const MAX_MESSAGE: usize = 1024 * 1024;
const READ_SLICE: Duration = Duration::from_millis(150);
const HEALTHY: Duration = Duration::from_secs(60);
const RECEIVE_TIMEOUT: Duration = Duration::from_secs(75);

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum ToServer {
    Hello {
        #[serde(rename = "computerId", skip_serializing_if = "Option::is_none")]
        computer_id: Option<String>,
        name: String,
        platform: String,
        #[serde(rename = "appVersion")]
        app_version: String,
        enabled: bool,
    },
    Frame {
        id: String,
        frame: Frame,
    },
    State {
        enabled: bool,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum FromServer {
    HelloAck {
        #[serde(rename = "computerId")]
        computer_id: String,
    },
    Request {
        id: String,
        request: Request,
    },
    Cancel {
        id: String,
    },
    Revoked {
        reason: Revocation,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Revocation {
    Removed,
    DeviceRevoked,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Request {
    Ping,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Frame {
    Ping { ok: bool, at: u64 },
    Error { code: FrameError },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum FrameError {
    Offline,
    Timeout,
    Denied,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(crate) enum Status {
    #[default]
    Off,
    Enabling,
    Offline,
    Connected,
}

#[derive(Default)]
struct Switch {
    status: Status,
    signed_in: bool,
    revision: u64,
    credential_epoch: u64,
}

impl Switch {
    fn enabled(&self) -> bool {
        matches!(self.status, Status::Offline | Status::Connected)
    }

    fn stop(&mut self) {
        self.revision += 1;
        self.status = Status::Off;
    }

    fn begin_consent(&mut self) -> Option<u64> {
        if !self.signed_in || self.status != Status::Off {
            return None;
        }
        self.revision += 1;
        self.status = Status::Enabling;
        Some(self.revision)
    }

    fn consent(&mut self, revision: u64, allow: bool) {
        if self.revision == revision && self.status == Status::Enabling {
            self.status = if allow { Status::Offline } else { Status::Off };
        }
    }

    fn valid(&self, revision: u64) -> bool {
        self.signed_in && self.enabled() && self.revision == revision
    }
}

#[derive(Default)]
pub(crate) struct Computer {
    switch: Mutex<Switch>,
    changed: Notify,
}

impl Computer {
    fn stop(&self, revoke: bool) {
        {
            let mut switch = self.switch.lock().unwrap();
            switch.stop();
            if revoke {
                switch.signed_in = false;
                switch.credential_epoch += 1;
            }
        }
        self.changed.notify_one();
    }

    pub(crate) fn snapshot(&self) -> (Status, bool, bool) {
        let switch = self.switch.lock().unwrap();
        (switch.status, switch.signed_in, switch.enabled())
    }
}

pub(crate) fn stop(app: &AppHandle, revoke: bool) {
    app.state::<Desktop>().computer.stop(revoke);
    tray::computer(app);
}

pub(crate) fn toggle(app: &AppHandle) {
    let state = app.state::<Desktop>();
    if state.computer.snapshot().2 {
        stop(app, false);
        return;
    }
    let revision = state.computer.switch.lock().unwrap().begin_consent();
    let Some(revision) = revision else {
        tray::computer(app);
        return;
    };
    tray::computer(app);
    let mut consent = app
        .dialog()
        .message("OwnBot will keep a connection open to this computer. A bot you allow in settings can only test the connection in this release. Upcoming releases will add file access and the ability to run commands on this computer. You can use Stop bots now in the tray at any time.")
        .title("Let bots use this computer?")
        .buttons(MessageDialogButtons::OkCancelCustom("Allow".into(), "Cancel".into()));
    if let Some(parent) = window::main(app) {
        consent = consent.parent(&parent);
    }
    let app = app.clone();
    consent.show(move |allowed| {
        let state = app.state::<Desktop>();
        state
            .computer
            .switch
            .lock()
            .unwrap()
            .consent(revision, allowed);
        state.computer.changed.notify_one();
        tray::computer(&app);
    });
}

fn jitter(attempt: u32) -> Duration {
    let cap = (1000_u64 << attempt.min(6)).min(60_000);
    Duration::from_millis(rand::random_range(0..=cap))
}

#[derive(Default)]
struct Pending(BTreeSet<String>);

impl Pending {
    fn add(&mut self, id: String) {
        if self.0.len() < 32 {
            self.0.insert(id);
        }
    }

    fn cancel(&mut self, id: &str) {
        self.0.remove(id);
    }

    fn stop(&mut self) {
        self.0.clear();
    }

    fn next(&mut self) -> Option<ToServer> {
        let id = self.0.pop_first()?;
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        Some(ToServer::Frame {
            id,
            frame: Frame::Ping { ok: true, at },
        })
    }
}

fn send(stream: &mut WebSocket<impl io::Read + io::Write>, message: ToServer) -> Result<(), Error> {
    let json = serde_json::to_string(&message).expect("serializable computer frame");
    stream.send(Message::Text(json.into()))
}

#[derive(Default)]
struct Outcome {
    healthy: bool,
    revoked: bool,
}

fn connect(
    app: &AppHandle,
    origin: &Url,
    key: &str,
    revision: u64,
    computer_id: &mut Option<String>,
) -> Outcome {
    let state = app.state::<Desktop>();
    let control = &state.computer;
    let valid = || control.switch.lock().unwrap().valid(revision);
    let mut url = origin.join("/api/me/computers/connect").unwrap();
    let port = url.port_or_known_default().unwrap();
    let host = url.host_str().unwrap().trim_matches(['[', ']']);
    let Ok(addresses) = (host, port).to_socket_addrs() else {
        return Outcome::default();
    };
    let Some(tcp) = addresses
        .take(8)
        .take_while(|_| valid())
        .find_map(|address| TcpStream::connect_timeout(&address, Duration::from_secs(4)).ok())
    else {
        return Outcome::default();
    };
    let Some(read_socket) = tcp.try_clone().ok() else {
        return Outcome::default();
    };
    let timeout = Some(Duration::from_secs(5));
    if tcp.set_read_timeout(timeout).is_err() || tcp.set_write_timeout(timeout).is_err() || !valid()
    {
        return Outcome::default();
    }

    url.set_scheme(if origin.scheme() == "https" {
        "wss"
    } else {
        "ws"
    })
    .unwrap();
    let Ok(mut request) = url.as_str().into_client_request() else {
        return Outcome::default();
    };
    let Ok(mut bearer) = HeaderValue::from_str(&format!("Bearer {key}")) else {
        return Outcome::default();
    };
    bearer.set_sensitive(true);
    request.headers_mut().insert(AUTHORIZATION, bearer);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    // Use tungstenite's bounded blocking handshake on a blocking thread. It performs no redirects.
    let mut stream = match client_tls_with_config(request, tcp, Some(config), None) {
        Ok((stream, _)) => stream,
        Err(HandshakeError::Failure(Error::Http(response)))
            if response.status().as_u16() == 401 =>
        {
            return Outcome {
                revoked: valid(),
                ..Outcome::default()
            };
        }
        Err(_) => return Outcome::default(),
    };
    if !valid()
        || read_socket.set_read_timeout(Some(READ_SLICE)).is_err()
        || read_socket.set_write_timeout(Some(READ_SLICE)).is_err()
    {
        return Outcome::default();
    }
    if send(
        &mut stream,
        ToServer::Hello {
            computer_id: computer_id.clone(),
            name: crate::pairing::device_name(),
            platform: std::env::consts::OS.into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            enabled: true,
        },
    )
    .is_err()
    {
        return Outcome::default();
    }
    let mut acknowledged = None::<Instant>;
    let mut received = Instant::now();
    let mut pending = Pending::default();
    loop {
        if !valid() {
            pending.stop();
            let _ = send(&mut stream, ToServer::State { enabled: false });
            let _ = stream.close(None);
            break;
        }
        if received.elapsed() >= RECEIVE_TIMEOUT {
            break;
        }
        match stream.read() {
            Ok(Message::Text(text)) => {
                received = Instant::now();
                match serde_json::from_str::<FromServer>(&text) {
                    Ok(FromServer::HelloAck { computer_id: id })
                        if acknowledged.is_none() && crate::links::uuid(&id) =>
                    {
                        *computer_id = Some(id);
                        acknowledged = Some(Instant::now());
                        {
                            let mut switch = control.switch.lock().unwrap();
                            if switch.valid(revision) {
                                switch.status = Status::Connected;
                            }
                        }
                        tray::computer(app);
                    }
                    Ok(FromServer::Request {
                        id,
                        request: Request::Ping,
                    }) if acknowledged.is_some() && crate::links::uuid(&id) => {
                        pending.add(id);
                    }
                    Ok(FromServer::Cancel { id }) => pending.cancel(&id),
                    Ok(FromServer::Revoked { .. }) => {
                        pending.stop();
                        return Outcome {
                            healthy: false,
                            revoked: true,
                        };
                    }
                    _ => break,
                }
            }
            Ok(Message::Ping(_) | Message::Pong(_)) => {
                received = Instant::now();
                if stream.flush().is_err() {
                    break;
                }
            }
            Ok(Message::Close(frame)) => {
                let revoked = frame.is_some_and(|frame| u16::from(frame.code) == 4401);
                return Outcome {
                    revoked,
                    healthy: acknowledged.is_some_and(|at| at.elapsed() >= HEALTHY),
                };
            }
            Err(Error::Io(err))
                if matches!(
                    err.kind(),
                    io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                ) =>
            {
                if valid() {
                    if let Some(response) = pending.next() {
                        if send(&mut stream, response).is_err() {
                            break;
                        }
                    }
                }
            }
            _ => break,
        }
    }
    Outcome {
        healthy: acknowledged.is_some_and(|at| at.elapsed() >= HEALTHY),
        revoked: false,
    }
}

async fn run(app: AppHandle, origin: Url, key: String, credential_epoch: u64) {
    let state = app.state::<Desktop>();
    let control = &state.computer;
    tray::computer(&app);
    let mut attempt = 0_u32;
    let mut computer_id = None;
    loop {
        let revision = {
            let switch = control.switch.lock().unwrap();
            if !switch.signed_in || switch.credential_epoch != credential_epoch {
                return;
            }
            switch.enabled().then_some(switch.revision)
        };
        let Some(revision) = revision else {
            control.changed.notified().await;
            attempt = 0;
            continue;
        };
        let background = app.clone();
        let endpoint = origin.clone();
        let credential = key.clone();
        let saved_id = computer_id.take();
        let Ok((outcome, id)) = tokio::task::spawn_blocking(move || {
            let mut id = saved_id;
            let outcome = connect(&background, &endpoint, &credential, revision, &mut id);
            (outcome, id)
        })
        .await
        else {
            return;
        };
        computer_id = id;
        if outcome.revoked {
            {
                let mut switch = control.switch.lock().unwrap();
                if switch.credential_epoch != credential_epoch {
                    return;
                }
                switch.stop();
                switch.signed_in = false;
                switch.credential_epoch += 1;
            }
            tray::computer(&app);
            state.computer_revoked.notify_one();
            return;
        }
        {
            let mut switch = control.switch.lock().unwrap();
            if switch.valid(revision) {
                switch.status = Status::Offline;
            }
        }
        tray::computer(&app);
        if outcome.healthy {
            attempt = 0;
        }
        tokio::select! {
            _ = tokio::time::sleep(jitter(attempt)) => attempt = attempt.saturating_add(1),
            _ = control.changed.notified() => attempt = 0,
        }
    }
}

pub(crate) fn signed_in(app: &AppHandle, origin: Url, key: String) {
    let state = app.state::<Desktop>();
    let mut switch = state.computer.switch.lock().unwrap();
    if !switch.signed_in {
        switch.signed_in = true;
        switch.credential_epoch += 1;
        let credential_epoch = switch.credential_epoch;
        drop(switch);
        tray::computer(app);
        tauri::async_runtime::spawn(run(app.clone(), origin, key, credential_epoch));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_protocol_fixtures_round_trip() {
        let to =
            include_str!("../../../../packages/contracts/fixtures/user-computer/to-server.json");
        let from =
            include_str!("../../../../packages/contracts/fixtures/user-computer/from-server.json");
        let client: Vec<ToServer> = serde_json::from_str(to).unwrap();
        let server: Vec<FromServer> = serde_json::from_str(from).unwrap();
        assert_eq!(
            serde_json::to_value(client).unwrap(),
            serde_json::from_str::<Value>(to).unwrap()
        );
        assert_eq!(
            serde_json::to_value(server).unwrap(),
            serde_json::from_str::<Value>(from).unwrap()
        );
        assert!(serde_json::from_str::<FromServer>(r#"{"type":"execute"}"#).is_err());
    }

    #[test]
    fn reconnect_jitter_stays_within_the_exponential_caps() {
        for (attempt, cap) in [(0, 1000), (1, 2000), (5, 32_000), (6, 60_000), (20, 60_000)] {
            for _ in 0..32 {
                assert!(jitter(attempt) <= Duration::from_millis(cap));
            }
        }
    }

    #[test]
    fn consent_and_revocation_control_the_connection() {
        let control = Computer::default();
        assert_eq!(control.snapshot(), (Status::Off, false, false));
        let revision = {
            let mut switch = control.switch.lock().unwrap();
            switch.signed_in = true;
            let revision = switch.begin_consent().unwrap();
            assert_eq!(switch.status, Status::Enabling);
            switch.consent(revision, true);
            assert!(switch.valid(revision));
            switch.status = Status::Connected;
            revision
        };
        assert_eq!(control.snapshot(), (Status::Connected, true, true));
        control.stop(true);
        assert_eq!(control.snapshot(), (Status::Off, false, false));
        assert!(!control.switch.lock().unwrap().valid(revision));
    }

    #[test]
    fn stop_clears_pending_responses_and_invalidates_consent() {
        let control = Computer::default();
        let revision = {
            let mut switch = control.switch.lock().unwrap();
            switch.signed_in = true;
            switch.begin_consent().unwrap()
        };
        let mut pending = Pending::default();
        pending.add("pending-ping".into());
        control.stop(false);
        pending.stop();
        assert!(pending.next().is_none());
        let mut switch = control.switch.lock().unwrap();
        switch.consent(revision, true);
        assert!(!switch.valid(revision));
        pending.add("cancelled".into());
        pending.cancel("cancelled");
        assert!(pending.next().is_none());
    }
}
