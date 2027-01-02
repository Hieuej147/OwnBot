use std::{
    collections::BTreeMap,
    io,
    net::{TcpStream, ToSocketAddrs},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use reqwest::Url;
use rustls_platform_verifier::Verifier;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::{
    sync::{mpsc, oneshot, Notify},
    task::JoinHandle,
};
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    client_tls_with_config,
    http::{header::AUTHORIZATION, HeaderValue},
    protocol::WebSocketConfig,
    Connector, Error, HandshakeError, Message, WebSocket,
};

use crate::{
    commands, file_tools,
    files::{self, Encoding, Entry, FileError, Input, Mode},
    patch, screen, tray, window, windows, Desktop,
};

const MAX_MESSAGE: usize = 4 * files::CHUNK.div_ceil(3) + 4096;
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
        #[serde(skip_serializing_if = "Option::is_none")]
        files: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        commands: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parity: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        screen: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        windows: Option<bool>,
        #[serde(rename = "uiTree", skip_serializing_if = "Option::is_none")]
        ui_tree: Option<bool>,
        #[serde(rename = "systemInfo", skip_serializing_if = "Option::is_none")]
        system_info: Option<Box<crate::system_info::SystemInfo>>,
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
    Data {
        id: String,
        seq: u64,
        chunk: String,
    },
    End {
        id: String,
    },
    Ack {
        id: String,
        seq: u64,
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
pub(crate) enum Request {
    Ping,
    #[serde(rename = "screen.capture", rename_all = "camelCase")]
    ScreenCapture {
        bot_name: Option<String>,
        confirm: Option<bool>,
        run_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_size: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        region: Option<screen::Region>,
    },
    #[serde(rename = "screen.input")]
    ScreenInput(screen::InputRequest),
    #[serde(rename = "screen.ui_tree")]
    UiTree(screen::UiTreeRequest),
    #[serde(rename = "windows.list")]
    WindowsList(screen::Consent),
    #[serde(rename = "windows.activate")]
    WindowsActivate(windows::ActivateRequest),
    #[serde(rename = "screen.watch", rename_all = "camelCase")]
    ScreenWatch {
        run_id: String,
    },
    #[serde(rename = "screen.end", rename_all = "camelCase")]
    ScreenEnd {
        run_id: String,
    },
    #[serde(rename = "command.run")]
    Command(commands::Request),
    #[serde(rename = "command.output")]
    CommandOutput(commands::OutputRequest),
    #[serde(rename = "command.stop")]
    CommandStop(commands::StopRequest),
    #[serde(rename = "files.edit")]
    Edit(file_tools::EditRequest),
    #[serde(rename = "files.apply_patch")]
    Patch(patch::PatchRequest),
    #[serde(rename = "files.find")]
    Find(file_tools::FindRequest),
    #[serde(rename = "files.search")]
    Search(file_tools::SearchRequest),
    #[serde(rename = "files.delete")]
    Delete(file_tools::DeleteRequest),
    #[serde(rename = "files.move")]
    Move(file_tools::MoveRequest),
    #[serde(rename = "files.list", rename_all = "camelCase")]
    List {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        depth: Option<u8>,
        #[serde(skip_serializing_if = "Option::is_none")]
        include_hidden: Option<bool>,
    },
    #[serde(rename = "files.stat")]
    Stat {
        path: String,
    },
    #[serde(rename = "files.read", rename_all = "camelCase")]
    Read {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        offset: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        length: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        encoding: Option<Encoding>,
        #[serde(skip_serializing_if = "Option::is_none")]
        start_line: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        line_count: Option<u64>,
    },
    #[serde(rename = "files.write", rename_all = "camelCase")]
    Write {
        path: String,
        mode: Mode,
        encoding: Encoding,
        data: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        create_parents: Option<bool>,
    },
    #[serde(rename = "files.upload")]
    Upload {
        path: String,
    },
    #[serde(rename = "files.download", rename_all = "camelCase")]
    Download {
        path: String,
        mode: Mode,
        bytes: u64,
        sha256: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        create_parents: Option<bool>,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub(crate) enum Frame {
    #[serde(rename = "screen.image.chunk")]
    ScreenChunk {
        seq: u64,
        chunk: String,
    },
    #[serde(rename = "screen.image", rename_all = "camelCase")]
    ScreenImage {
        width: u32,
        height: u32,
        screen_width: u32,
        screen_height: u32,
        bytes: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        region: Option<screen::RegionMapping>,
    },
    #[serde(rename = "screen.session")]
    ScreenSession {
        state: screen::SessionState,
        #[serde(skip_serializing_if = "Option::is_none")]
        opened: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<screen::Reason>,
    },
    #[serde(rename = "screen.input")]
    ScreenInput,
    #[serde(rename = "screen.ui_tree")]
    UiTree(screen::UiTreePage),
    #[serde(rename = "windows.list")]
    WindowsList {
        windows: Vec<windows::Window>,
    },
    #[serde(rename = "windows.activate")]
    WindowsActivate {
        id: String,
    },
    Ping {
        ok: bool,
        at: u64,
    },
    Error {
        code: FileError,
        #[serde(skip_serializing_if = "Option::is_none")]
        matches: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        lines: Option<Vec<u64>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<file_tools::ErrorReason>,
    },
    #[serde(rename = "files.list")]
    List {
        entries: Vec<Entry>,
        count: u64,
        truncated: bool,
    },
    #[serde(rename = "files.stat")]
    Stat(Entry),
    #[serde(rename = "files.read", rename_all = "camelCase")]
    Read {
        bytes: usize,
        data: String,
        eof: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        total_lines: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        next_line: Option<u64>,
    },
    #[serde(rename = "files.edit")]
    Edit {
        bytes: usize,
        sha256: String,
        diff: String,
    },
    #[serde(rename = "files.apply_patch")]
    Patch {
        bytes: usize,
        diff: String,
        files: Vec<patch::FileResult>,
    },
    #[serde(rename = "files.find", rename_all = "camelCase")]
    Find {
        count: usize,
        next_cursor: Option<usize>,
        entries: Vec<file_tools::Found>,
    },
    #[serde(rename = "files.search", rename_all = "camelCase")]
    Search {
        count: usize,
        next_cursor: Option<usize>,
        entries: Vec<file_tools::Hit>,
    },
    #[serde(rename = "files.delete")]
    Delete {
        bytes: u64,
    },
    #[serde(rename = "files.move")]
    Move {
        bytes: u64,
    },
    #[serde(rename = "command.background", rename_all = "camelCase")]
    Background {
        process_id: String,
    },
    #[serde(rename = "command.output")]
    CommandOutput(commands::BackgroundOutput),
    #[serde(rename = "command.stop", rename_all = "camelCase")]
    CommandStop {
        process_id: String,
        stopped: bool,
    },
    #[serde(rename = "files.write")]
    Write {
        bytes: u64,
    },
    Data {
        seq: u64,
        chunk: String,
    },
    Ack {
        seq: u64,
    },
    Ready,
    Working,
    #[serde(rename = "command.waiting")]
    CommandWaiting {
        seq: u64,
    },
    #[serde(rename = "command.started")]
    CommandStarted {
        seq: u64,
        confirmed: bool,
    },
    Stdout {
        seq: u64,
        chunk: String,
    },
    Stderr {
        seq: u64,
        chunk: String,
    },
    #[serde(rename_all = "camelCase")]
    Exit {
        code: Option<i32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        signal: Option<i32>,
        duration_ms: u64,
        truncated: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        timed_out: Option<bool>,
    },
    Denied,
    Cancelled,
    Done {
        bytes: u64,
        sha256: String,
    },
}

impl Frame {
    pub(crate) fn error(code: FileError) -> Self {
        Self::Error {
            code,
            matches: None,
            lines: None,
            reason: None,
        }
    }

    fn terminal(&self) -> bool {
        !matches!(
            self,
            Self::ScreenChunk { .. }
                | Self::ScreenSession {
                    state: screen::SessionState::Waiting | screen::SessionState::Active,
                    ..
                }
                | Self::Data { .. }
                | Self::Ack { .. }
                | Self::Ready
                | Self::Working
                | Self::CommandWaiting { .. }
                | Self::CommandStarted { .. }
                | Self::Stdout { .. }
                | Self::Stderr { .. }
        )
    }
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

    /// Turns sharing back on after sign-in when the person left it on last time.
    fn restore(&mut self) -> bool {
        if !self.signed_in || self.status != Status::Off {
            return false;
        }
        self.revision += 1;
        self.status = Status::Offline;
        true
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
    fn stop(&self, revoke: bool, commands: &commands::Commands) {
        {
            let mut switch = self.switch.lock().unwrap();
            switch.stop();
            commands.stop();
            if revoke {
                commands.background.clear();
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
    let state = app.state::<Desktop>();
    state.computer.stop(revoke, &state.commands);
    screen::stop(app);
    if revoke {
        remember(app, false);
    }
    tray::computer(app);
}

/// Stops sharing because the person turned it off, so the next launch starts with it off.
pub(crate) fn turn_off(app: &AppHandle) {
    stop(app, false);
    remember(app, false);
}

fn remember(app: &AppHandle, share: bool) {
    let _ = app
        .state::<Desktop>()
        .config
        .change(|config| config.share_computer = share);
}

pub(crate) fn toggle(app: &AppHandle) {
    let state = app.state::<Desktop>();
    if state.computer.snapshot().2 {
        turn_off(app);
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
        .message("Bots you allow in settings can access your files, take screenshots, and request to run commands or control your screen as your desktop account. Choose Stop bots now in the tray to turn sharing off and cancel active requests.")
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
        if allowed {
            remember(&app, true);
        }
        state.computer.changed.notify_one();
        tray::computer(&app);
    });
}

fn jitter(attempt: u32) -> Duration {
    let cap = (1000_u64 << attempt.min(6)).min(60_000);
    Duration::from_millis(rand::random_range(0..=cap))
}

enum Job {
    File(JoinHandle<()>),
    Command(Option<oneshot::Sender<()>>),
    Screen(Option<oneshot::Sender<()>>),
}

struct Operation {
    input: mpsc::Sender<Input>,
    output: mpsc::Receiver<Frame>,
    job: Job,
    active: Arc<Mutex<bool>>,
}

impl Drop for Operation {
    fn drop(&mut self) {
        *self.active.lock().unwrap() = false;
        if let Job::File(task) = &self.job {
            task.abort();
        }
        // Dropping the command's sender wakes its cleanup task, which reaps the shell.
    }
}

/// Screen jobs wait on their cancel channel, so the operation must keep its sender alive.
fn cancellable_screen(request: &Request) -> bool {
    matches!(
        request,
        Request::ScreenInput(_)
            | Request::UiTree(_)
            | Request::ScreenCapture { .. }
            | Request::WindowsList(_)
            | Request::WindowsActivate(_)
    )
}

#[derive(Default)]
struct Pending(BTreeMap<String, Operation>);

impl Pending {
    fn add(&mut self, id: String, request: Request, app: &AppHandle, revision: u64) -> bool {
        if self.0.len() >= 32 || self.0.contains_key(&id) {
            return false;
        }
        let (input, mut rx) = mpsc::channel(1);
        let (tx, output) = mpsc::channel(1);
        let active = Arc::new(Mutex::new(true));
        let current = active.clone();
        let app = app.clone();
        let (cancel, cancelled) = oneshot::channel();
        let is_command = matches!(&request, Request::Command(_));
        let is_screen = cancellable_screen(&request);
        let command_slot = if is_command {
            let state = app.state::<Desktop>();
            let sharing = state.computer.switch.lock().unwrap();
            if !sharing.valid(revision) {
                return false;
            }
            let Ok(permit) = state.commands.reserve() else {
                return false;
            };
            Some(permit)
        } else {
            None
        };
        let request_id = id.clone();
        let task = tokio::runtime::Handle::current().spawn(async move {
            let notice = match &request {
                Request::Delete(request) => Some(("A bot deleted", request.path.clone())),
                Request::Move(request) => Some((
                    "A bot moved",
                    format!("{} → {}", request.path, request.target),
                )),
                Request::Edit(request) => Some(("A bot edited", request.path.clone())),
                Request::Patch(_) => Some(("A bot applied a patch", String::new())),
                Request::Write { path, .. } => Some(("A bot wrote", path.clone())),
                Request::Upload { path } => Some(("A bot sent to OwnBot", path.clone())),
                Request::Download { path, .. } => Some(("A bot saved from OwnBot", path.clone())),
                _ => None,
            };
            let state = app.state::<Desktop>();
            let with_sharing = |commit: &dyn Fn() -> io::Result<()>| {
                let active = current.lock().unwrap();
                let sharing = state.computer.switch.lock().unwrap();
                if !*active || !sharing.valid(revision) {
                    return Err(FileError::SharingOff);
                }
                commit().map_err(FileError::from)
            };
            let frame = if with_sharing(&|| Ok(())).is_ok() {
                let job = async {
                    match request {
                        Request::ScreenCapture {
                            bot_name,
                            confirm,
                            run_id,
                            max_size,
                            region,
                        } => {
                            screen::capture(
                                &app,
                                screen::CaptureRequest {
                                    id: request_id,
                                    bot_name,
                                    confirm,
                                    run_id,
                                    max_size,
                                    region,
                                },
                                &mut rx,
                                &tx,
                                cancelled,
                            )
                            .await
                        }
                        Request::ScreenInput(request) => {
                            screen::input(&app, request_id, request, &mut rx, &tx, cancelled).await
                        }
                        Request::UiTree(request) => screen::ui_tree(&app, request, cancelled).await,
                        Request::WindowsList(request) => {
                            screen::window_operation(
                                &app,
                                request_id,
                                request,
                                windows::Operation::List,
                                &mut rx,
                                &tx,
                                cancelled,
                            )
                            .await
                        }
                        Request::WindowsActivate(request) => {
                            let consent = screen::Consent {
                                run_id: request.run_id,
                                bot_name: request.bot_name,
                                confirm: request.confirm,
                            };
                            screen::window_operation(
                                &app,
                                request_id,
                                consent,
                                windows::Operation::Activate(request.id),
                                &mut rx,
                                &tx,
                                cancelled,
                            )
                            .await
                        }
                        Request::ScreenEnd { run_id } => screen::end(&app, &run_id).await,
                        Request::ScreenWatch { run_id } => screen::watch(&app, &run_id).await,
                        Request::Command(request) => {
                            let (slot, stopped) =
                                command_slot.expect("command slot reserved before spawn");
                            commands::handle(
                                &app,
                                request_id,
                                request,
                                &mut rx,
                                &tx,
                                cancelled,
                                stopped,
                                slot,
                                with_sharing,
                            )
                            .await
                        }
                        Request::CommandOutput(request) => {
                            state.commands.background.output(request)
                        }
                        Request::CommandStop(request) => {
                            state
                                .commands
                                .background
                                .stop_process(request, with_sharing)
                                .await
                        }
                        request if file_tools::handles(&request) => {
                            let app = app.clone();
                            let current = current.clone();
                            tokio::task::spawn_blocking(move || {
                                let state = app.state::<Desktop>();
                                let commit = |action: &dyn Fn() -> io::Result<()>| {
                                    let active = current.lock().unwrap();
                                    let sharing = state.computer.switch.lock().unwrap();
                                    if !*active || !sharing.valid(revision) {
                                        return Err(FileError::SharingOff);
                                    }
                                    action().map_err(FileError::from)
                                };
                                file_tools::run(request, commit)
                            })
                            .await
                            .map_err(|_| FileError::IoError)?
                        }
                        request => files::run(request, &mut rx, &tx, with_sharing).await,
                    }
                };
                tokio::pin!(job);
                let mut heartbeat = tokio::time::interval_at(
                    tokio::time::Instant::now() + Duration::from_secs(5),
                    Duration::from_secs(5),
                );
                loop {
                    tokio::select! {
                        biased;
                        result = &mut job => break result,
                        _ = heartbeat.tick() => {
                            let _ = tx.try_send(Frame::Working);
                        }
                    }
                }
            } else {
                Err(FileError::SharingOff)
            };
            if frame
                .as_ref()
                .is_ok_and(|frame| !matches!(frame, Frame::Error { .. }))
            {
                if let Some((action, path)) = notice {
                    let path: String = path
                        .chars()
                        .map(|c| if c.is_control() { ' ' } else { c })
                        .take(300)
                        .collect();
                    let _ = crate::notify::builder(&app)
                        .title("OwnBot file activity")
                        .body(format!("{action} {path}"))
                        .show();
                }
            }
            let _ = tx.send(frame.unwrap_or_else(Frame::error)).await;
        });
        self.0.insert(
            id,
            Operation {
                input,
                output,
                job: if is_command {
                    Job::Command(Some(cancel))
                } else if is_screen {
                    Job::Screen(Some(cancel))
                } else {
                    Job::File(task)
                },
                active,
            },
        );
        true
    }

    fn input(&mut self, id: &str, input: Input) -> bool {
        self.0
            .get(id)
            .is_none_or(|request| match request.input.try_send(input) {
                Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => true,
                Err(mpsc::error::TrySendError::Full(_)) => false,
            })
    }

    fn cancel(&mut self, id: &str) {
        if let Some(operation) = self.0.get_mut(id) {
            if let Job::Command(cancel) | Job::Screen(cancel) = &mut operation.job {
                *operation.active.lock().unwrap() = false;
                if let Some(cancel) = cancel.take() {
                    let _ = cancel.send(());
                }
                return;
            }
        }
        self.0.remove(id);
    }

    fn stop(&mut self) {
        self.0.clear();
    }

    fn next(&mut self) -> Option<ToServer> {
        let (id, frame) =
            self.0
                .iter_mut()
                .find_map(|(id, operation)| match operation.output.try_recv() {
                    Ok(frame) => Some((id.clone(), frame)),
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        Some((id.clone(), Frame::error(FileError::IoError)))
                    }
                    Err(mpsc::error::TryRecvError::Empty) => None,
                })?;
        if frame.terminal() {
            self.0.remove(&id);
        }
        Some(ToServer::Frame { id, frame })
    }
}

/// The socket's write timeout is short so reads stay responsive. A write it cuts off (a large frame on
/// a slow uplink) leaves the frame queued in the WebSocket, and a later flush carries on.
fn blocked(error: &Error) -> bool {
    matches!(error, Error::Io(err) if matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock))
}

fn flush(stream: &mut WebSocket<impl io::Read + io::Write>) -> Result<(), Error> {
    match stream.flush() {
        Err(error) if blocked(&error) => Ok(()),
        result => result,
    }
}

fn send(stream: &mut WebSocket<impl io::Read + io::Write>, message: ToServer) -> Result<(), Error> {
    let json = serde_json::to_string(&message).expect("serializable computer frame");
    match stream.write(Message::Text(json.into())) {
        Err(error) if !blocked(&error) => Err(error),
        _ => flush(stream),
    }
}

#[derive(Default)]
struct Outcome {
    healthy: bool,
    revoked: bool,
}

// Match the HTTP client's browser-like trust in the OS certificate store.
fn tls_connector(
    make_verifier: impl FnOnce(Arc<rustls::crypto::CryptoProvider>) -> Result<Verifier, rustls::Error>,
) -> Result<Connector, rustls::Error> {
    let builder = rustls::ClientConfig::builder();
    let verifier = make_verifier(builder.crypto_provider().clone())?;
    let config = builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    Ok(Connector::Rustls(Arc::new(config)))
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
    let connector = if url.scheme() == "wss" {
        let Ok(connector) = tls_connector(Verifier::new) else {
            return Outcome::default();
        };
        Some(connector)
    } else {
        None
    };
    // Use tungstenite's bounded blocking handshake on a blocking thread. It performs no redirects.
    let mut stream = match client_tls_with_config(request, tcp, Some(config), connector) {
        Ok((stream, _)) => stream,
        Err(HandshakeError::Failure(Error::Http(response))) => {
            #[cfg(debug_assertions)]
            eprintln!("OwnBot desktop HTTP status {}", response.status().as_u16());
            return Outcome {
                revoked: response.status().as_u16() == 401 && valid(),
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
            files: Some(true),
            commands: Some(true),
            parity: Some(true),
            screen: Some(true),
            windows: Some(true),
            ui_tree: Some(true),
            system_info: crate::system_info::collect().map(Box::new),
        },
    )
    .is_err()
    {
        return Outcome::default();
    }
    let mut acknowledged = None::<Instant>;
    let mut received = Instant::now();
    let _screen = screen::StopOnDisconnect(app);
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
                    Ok(FromServer::Request { id, request })
                        if acknowledged.is_some() && crate::links::uuid(&id) =>
                    {
                        if !valid() || !pending.add(id, request, app, revision) {
                            break;
                        }
                    }
                    Ok(FromServer::Data { id, seq, chunk }) if acknowledged.is_some() => {
                        if !pending.input(&id, Input::Data(seq, chunk)) {
                            break;
                        }
                    }
                    Ok(FromServer::Ack { id, seq }) if acknowledged.is_some() => {
                        if !pending.input(&id, Input::Ack(seq)) {
                            break;
                        }
                    }
                    Ok(FromServer::End { id }) if acknowledged.is_some() => {
                        if !pending.input(&id, Input::End) {
                            break;
                        }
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
            Ok(Message::Ping(_) | Message::Pong(_)) => received = Instant::now(),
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
                ) => {}
            _ => break,
        }
        if valid() {
            while let Some(response) = pending.next() {
                if !valid() || send(&mut stream, response).is_err() {
                    return Outcome::default();
                }
            }
        }
        // Carries on writes a timeout cut off, and the pong the last read queued.
        if flush(&mut stream).is_err() {
            break;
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
        if state.config.get().share_computer && switch.restore() {
            state.computer.changed.notify_one();
        }
        drop(switch);
        tray::computer(app);
        tauri::async_runtime::spawn(run(app.clone(), origin, key, credential_epoch));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
    use serde_json::Value;
    use tokio_tungstenite::tungstenite::protocol::Role;

    /// A socket whose writes hit the short write timeout until the uplink drains.
    struct SlowUplink {
        written: Vec<u8>,
        blocked: bool,
    }

    impl io::Read for SlowUplink {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::ErrorKind::WouldBlock.into())
        }
    }

    impl io::Write for SlowUplink {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.blocked {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            self.written.extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_frame_the_slow_uplink_cannot_take_yet_is_sent_later_not_dropped() {
        let uplink = SlowUplink {
            written: Vec::new(),
            blocked: true,
        };
        let mut stream = WebSocket::from_raw_socket(uplink, Role::Client, None);
        // The write timeout is short so reads stay responsive: it keeps the connection.
        assert!(send(&mut stream, ToServer::State { enabled: false }).is_ok());
        assert!(stream.get_ref().written.is_empty());
        assert!(flush(&mut stream).is_ok());
        stream.get_mut().blocked = false;
        assert!(flush(&mut stream).is_ok());
        assert!(!stream.get_ref().written.is_empty());
    }

    fn local_wss_handshake(connector: Connector) -> (Result<(), Error>, bool) {
        let leaf =
            CertificateDer::from_pem_slice(include_bytes!("../tests/fixtures/tls/localhost.pem"))
                .unwrap();
        let key = PrivateKeyDer::from_pem_slice(include_bytes!(
            "../tests/fixtures/tls/localhost-key.pem"
        ))
        .unwrap();
        let config = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![leaf], key)
            .unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let tcp = TcpStream::connect(address).unwrap();
        let timeout = Some(Duration::from_secs(5));
        tcp.set_read_timeout(timeout).unwrap();
        tcp.set_write_timeout(timeout).unwrap();
        let server = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(timeout).unwrap();
            socket.set_write_timeout(timeout).unwrap();
            let connection = rustls::ServerConnection::new(Arc::new(config)).unwrap();
            let stream = rustls::StreamOwned::new(connection, socket);
            tokio_tungstenite::tungstenite::accept(stream).is_ok()
        });
        let url = format!("wss://localhost:{}/computer", address.port());
        let result = client_tls_with_config(url, tcp, None, Some(connector));
        let accepted = server.join().unwrap();
        match result {
            Ok(_) => (Ok(()), accepted),
            Err(HandshakeError::Failure(error)) => (Err(error), accepted),
            Err(HandshakeError::Interrupted(_)) => panic!("Blocking handshake interrupted"),
        }
    }

    #[test]
    fn wss_handshake_trusts_the_configured_roots() {
        let ca =
            CertificateDer::from_pem_slice(include_bytes!("../tests/fixtures/tls/ca.pem")).unwrap();
        let connector =
            tls_connector(|provider| Verifier::new_with_extra_roots([ca], provider)).unwrap();
        let (result, accepted) = local_wss_handshake(connector);
        result.unwrap();
        assert!(accepted);
    }

    #[test]
    fn wss_handshake_rejects_an_untrusted_certificate() {
        let connector = tls_connector(Verifier::new).unwrap();
        let (result, accepted) = local_wss_handshake(connector);
        assert!(
            matches!(result, Err(Error::Io(error)) if error.kind() == io::ErrorKind::InvalidData)
        );
        assert!(!accepted);
    }

    #[test]
    fn screen_capture_keeps_its_cancel_sender() {
        // A dropped sender resolves the capture's cancel branch at once and denies the screenshot.
        let capture: Request = serde_json::from_value(serde_json::json!({
            "type": "screen.capture",
            "runId": "00000000-0000-4000-8000-000000000000",
        }))
        .unwrap();
        assert!(cancellable_screen(&capture));
        assert!(!cancellable_screen(&Request::Ping));
    }

    #[test]
    fn window_requests_require_consent_and_reject_extra_fields() {
        let consent = serde_json::json!({
            "runId": "44444444-4444-4444-8444-444444444444",
            "botName": "Sample bot",
            "confirm": true,
        });
        let mut request = consent;
        request["type"] = "windows.list".into();
        let list = serde_json::from_value::<Request>(request.clone()).unwrap();
        assert!(matches!(list, Request::WindowsList(_)));
        assert!(cancellable_screen(&list));
        request["id"] = "11111111-1111-4111-8111-111111111111".into();
        assert!(serde_json::from_value::<Request>(request.clone()).is_err());
        request["type"] = "windows.activate".into();
        let activate = serde_json::from_value::<Request>(request.clone()).unwrap();
        assert!(matches!(activate, Request::WindowsActivate(_)));
        assert!(cancellable_screen(&activate));
        request["id"] = "wrong".into();
        assert!(serde_json::from_value::<Request>(request).is_err());
        assert!(serde_json::from_str::<Request>(r#"{"type":"windows.list"}"#).is_err());
    }

    #[test]
    fn restores_sharing_only_after_sign_in_while_off() {
        let mut switch = Switch::default();
        assert!(!switch.restore());
        switch.signed_in = true;
        assert!(switch.restore());
        assert_eq!(switch.status, Status::Offline);
        assert!(!switch.restore());
        switch.stop();
        assert!(switch.restore());
    }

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
        control.stop(true, &commands::Commands::default());
        assert_eq!(control.snapshot(), (Status::Off, false, false));
        assert!(!control.switch.lock().unwrap().valid(revision));
    }

    #[tokio::test]
    async fn stop_aborts_pending_work_and_invalidates_consent() {
        let control = Computer::default();
        let revision = {
            let mut switch = control.switch.lock().unwrap();
            switch.signed_in = true;
            switch.begin_consent().unwrap()
        };
        let mut pending = Pending::default();
        let (input, _receive) = mpsc::channel(1);
        let (_send, output) = mpsc::channel(1);
        let active = Arc::new(Mutex::new(true));
        let (guard, cancelled) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let _guard = guard;
            std::future::pending::<()>().await;
        });
        pending.0.insert(
            "test".into(),
            Operation {
                input,
                output,
                job: Job::File(task),
                active: active.clone(),
            },
        );
        control.stop(false, &commands::Commands::default());
        pending.stop();
        assert!(cancelled.await.is_err());
        assert!(!*active.lock().unwrap());
        assert!(pending.next().is_none());
        let mut switch = control.switch.lock().unwrap();
        switch.consent(revision, true);
        assert!(!switch.valid(revision));
    }
}
