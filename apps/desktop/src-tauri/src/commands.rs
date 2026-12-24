use std::{
    collections::BTreeMap,
    future::Future,
    io,
    os::unix::{ffi::OsStrExt, process::ExitStatusExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, ChildStderr, ChildStdout, Command},
    sync::{mpsc, oneshot, watch, OwnedSemaphorePermit, Semaphore, TryAcquireError},
    time::{sleep, timeout_at, Instant},
};

use crate::{
    computer::Frame,
    files::{self, FileError, Input},
    Desktop,
};

#[path = "background_commands.rs"]
mod background;
pub(crate) use background::{BackgroundOutput, OutputRequest, StopRequest};

const APPROVAL: Duration = Duration::from_secs(60);
const DEFAULT_TIMEOUT: u64 = 300;
const OUTPUT_LIMIT: usize = 1024 * 1024;
const MAX_REQUESTS: u32 = 32;
const LABEL_PREFIX: &str = "command-approval-";
const ENTRY: &str = "desktop.html?screen=command-approval";
const LOCAL: &str = "tauri://localhost/desktop.html?screen=command-approval";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeout_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env: Option<BTreeMap<String, String>>,
    confirm: bool,
    bot_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    background: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<background::Owner>,
}

impl Request {
    fn valid(&self) -> bool {
        let text = |value: &str| value.encode_utf16().count() <= 4096 && !value.contains('\0');
        (!self.background.unwrap_or(false)
            || self.owner.as_ref().is_some_and(background::Owner::valid))
            && !self.command.trim().is_empty()
            && text(&self.command)
            && self
                .cwd
                .as_ref()
                .is_none_or(|cwd| !cwd.is_empty() && text(cwd))
            && self.bot_name.encode_utf16().count() <= 80
            && !self.bot_name.trim().is_empty()
            && self
                .timeout_seconds
                .is_none_or(|seconds| (1..=3600).contains(&seconds))
            && self.env.as_ref().is_none_or(|env| {
                env.len() <= 8
                    && env.iter().all(|(key, value)| {
                        let mut chars = key.bytes();
                        let lower = key.to_ascii_lowercase();
                        key.len() <= 64
                            && chars
                                .next()
                                .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
                            && chars.all(|c| c.is_ascii_alphanumeric() || c == b'_')
                            && ![
                                "token",
                                "secret",
                                "password",
                                "apikey",
                                "api_key",
                                "credential",
                                "authorization",
                            ]
                            .iter()
                            .any(|part| lower.contains(*part))
                            && value.encode_utf16().count() <= 1024
                            && !value.contains('\0')
                    })
            })
    }
}

pub(crate) struct Commands {
    slots: Arc<Semaphore>,
    queue: Semaphore,
    stopped: watch::Sender<()>,
    dialog: Mutex<Option<Dialog>>,
    pub(crate) background: background::Registry,
}

impl Default for Commands {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(MAX_REQUESTS as usize)),
            queue: Semaphore::new(1),
            stopped: watch::channel(()).0,
            dialog: Mutex::new(None),
            background: background::Registry::default(),
        }
    }
}

impl Commands {
    pub(crate) fn reserve(
        &self,
    ) -> Result<(OwnedSemaphorePermit, watch::Receiver<()>), TryAcquireError> {
        Ok((
            self.slots.clone().try_acquire_owned()?,
            self.stopped.subscribe(),
        ))
    }

    pub(crate) fn stop(&self) {
        self.stopped.send_replace(());
        self.background.stop_all();
    }

    pub(crate) async fn drain(&self) {
        let _slots = self.slots.acquire_many(MAX_REQUESTS).await;
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DialogDetails {
    bot_name: String,
    screen: bool,
    command: String,
    cwd: String,
    env: BTreeMap<String, String>,
    remaining_ms: u64,
    /// The monitors a screen request can use, offered only when there are several.
    monitors: Vec<MonitorChoice>,
    /// The monitor selected when the dialog opens.
    monitor: Option<u32>,
}

/// A monitor the person can let a bot use.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MonitorChoice {
    pub id: u32,
    pub name: String,
    pub width: i32,
    pub height: i32,
}

/// The person's answer: `None` denies; `Some` allows, with the chosen monitor when one was offered.
type Decision = Option<Option<u32>>;

struct Dialog {
    label: String,
    details: DialogDetails,
    deadline: Instant,
    answer: Option<oneshot::Sender<Decision>>,
}

fn local(view: &WebviewWindow) -> bool {
    view.label().starts_with(LABEL_PREFIX) && view.url().is_ok_and(|url| url.as_str() == LOCAL)
}

#[tauri::command]
pub(crate) fn command_details(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Option<DialogDetails> {
    if !local(&view) {
        return None;
    }
    let dialog = state.commands.dialog.lock().unwrap();
    let dialog = dialog
        .as_ref()
        .filter(|dialog| dialog.label == view.label())?;
    let mut details = dialog.details.clone();
    details.remaining_ms = dialog
        .deadline
        .saturating_duration_since(Instant::now())
        .as_millis() as u64;
    Some(details)
}

fn answer(app: &AppHandle, label: &str, decision: Decision) {
    let state = app.state::<Desktop>();
    let mut dialog = state.commands.dialog.lock().unwrap();
    if let Some(dialog) = dialog.as_mut().filter(|dialog| dialog.label == label) {
        if let Some(answer) = dialog.answer.take() {
            let decision = decision
                .filter(|monitor| offered(&dialog.details.monitors, *monitor))
                .filter(|_| Instant::now() < dialog.deadline);
            let _ = answer.send(decision);
        }
    }
}

/// An allowed screen request must name one of the offered monitors, and only when some were offered.
fn offered(monitors: &[MonitorChoice], monitor: Option<u32>) -> bool {
    match monitor {
        Some(id) => monitors.iter().any(|choice| choice.id == id),
        None => monitors.is_empty(),
    }
}

#[tauri::command]
pub(crate) fn command_decide(view: WebviewWindow, allow: bool, monitor: Option<u32>) {
    if local(&view) {
        answer(view.app_handle(), view.label(), allow.then_some(monitor));
    }
}

struct CloseDialog<'a> {
    app: &'a AppHandle,
    label: String,
}

impl Drop for CloseDialog<'_> {
    fn drop(&mut self) {
        let state = self.app.state::<Desktop>();
        state.commands.dialog.lock().unwrap().take();
        let label = self.label.clone();
        let app = self.app.clone();
        let _ = self.app.run_on_main_thread(move || {
            if let Some(view) = app.get_webview_window(&label) {
                let _ = view.destroy();
            }
        });
    }
}

async fn approval(app: &AppHandle, id: String, details: DialogDetails) -> bool {
    decision(app, id, details).await.is_some()
}

async fn decision(app: &AppHandle, id: String, details: DialogDetails) -> Decision {
    let state = app.state::<Desktop>();
    let Ok(_turn) = state.commands.queue.acquire().await else {
        return None;
    };
    let label = format!("{LABEL_PREFIX}{id}");
    let _close = CloseDialog {
        app,
        label: label.clone(),
    };
    let (send_answer, receive_answer) = oneshot::channel();
    let (shown, visible) = oneshot::channel();

    let title = if details.screen {
        "Control your screen?"
    } else {
        "Run command on your computer?"
    };

    // The placeholder deadline is replaced on the UI thread before its webview loads.
    *state.commands.dialog.lock().unwrap() = Some(Dialog {
        label: label.clone(),
        details,
        deadline: Instant::now(),
        answer: Some(send_answer),
    });
    let ui = app.clone();
    if app
        .run_on_main_thread(move || {
            let state = ui.state::<Desktop>();
            let deadline = Instant::now() + APPROVAL;
            {
                let mut dialog = state.commands.dialog.lock().unwrap();
                let Some(dialog) = dialog.as_mut().filter(|dialog| dialog.label == label) else {
                    return;
                };
                dialog.deadline = deadline;
            }
            let view = WebviewWindowBuilder::new(&ui, &label, WebviewUrl::App(ENTRY.into()))
                .title(title)
                .inner_size(460.0, 520.0)
                .center()
                .always_on_top(true)
                .resizable(false)
                .disable_drag_drop_handler()
                .on_navigation(|url| url.as_str() == LOCAL)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build();
            if let Ok(view) = view {
                let window = view.clone();
                view.on_window_event(move |event| {
                    if matches!(
                        event,
                        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                    ) {
                        answer(window.app_handle(), window.label(), None);
                    }
                });
                let _ = view.set_focus();
                let _ = shown.send(deadline);
            }
        })
        .is_err()
    {
        return None;
    }
    let Ok(deadline) = visible.await else {
        return None;
    };
    timeout_at(deadline, receive_answer)
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
}

/// Asks before a bot controls the screen. With several monitors the person also picks the one the bot may use,
/// starting from `monitor`; the answer carries that pick.
pub(crate) async fn screen_approval(
    app: &AppHandle,
    id: String,
    bot_name: String,
    monitors: Vec<MonitorChoice>,
    monitor: Option<u32>,
) -> Decision {
    let monitor = monitor.filter(|id| monitors.iter().any(|choice| choice.id == *id));
    decision(
        app,
        id,
        DialogDetails {
            bot_name,
            screen: true,
            command: String::new(),
            cwd: String::new(),
            env: BTreeMap::new(),
            remaining_ms: 0,
            monitors,
            monitor,
        },
    )
    .await
}

struct Relay<'a> {
    rx: &'a mut mpsc::Receiver<Input>,
    tx: &'a mpsc::Sender<Frame>,
    seq: u64,
    in_flight: bool,
}

impl Relay<'_> {
    async fn progress(&mut self, frame: impl FnOnce(u64) -> Frame) -> Result<(), FileError> {
        let seq = self.seq;
        self.tx
            .send(frame(seq))
            .await
            .map_err(|_| FileError::Offline)?;
        self.in_flight = true;
        self.ack().await
    }

    async fn ack(&mut self) -> Result<(), FileError> {
        if self.in_flight {
            let frame = self.rx.recv().await;
            self.in_flight = false;
            if !matches!(frame, Some(Input::Ack(value)) if value == self.seq) {
                return Err(FileError::InvalidData);
            }
            self.seq += 1;
        }
        Ok(())
    }
}

fn cwd(input: Option<&str>, home: PathBuf) -> Result<PathBuf, FileError> {
    let path = files::expand(input.unwrap_or("~"), Some(home.clone()))?;
    Ok(if path.is_absolute() {
        path
    } else {
        home.join(path)
    })
}

fn spawn(request: &Request, cwd: &Path, shell: Option<&Path>) -> io::Result<Child> {
    let run = |program: &Path, option: &str| {
        let mut command = Command::new(program);
        command
            .arg(option)
            .arg(&request.command)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        if let Some(env) = &request.env {
            command.envs(env);
        }
        command.spawn()
    };
    if let Some(shell) =
        shell.filter(|shell| shell.is_absolute() && !shell.as_os_str().as_bytes().contains(&0))
    {
        match run(shell, "-lc") {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            result => return result,
        }
    }
    run(Path::new("/bin/sh"), "-c")
}

unsafe extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
}

struct ProcessGroup(Option<i32>);

impl ProcessGroup {
    fn signal(&self, signal: i32) -> bool {
        // The child created this group before exec. Never signal the desktop's own group.
        self.0.is_some_and(|id| unsafe { kill(-id, signal) } == 0)
    }

    async fn terminate(&mut self) {
        if self.signal(15) {
            sleep(Duration::from_millis(300)).await;
            self.signal(9);
        }
        self.0 = None;
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.signal(9);
    }
}

#[derive(Default)]
struct Pipe {
    buf: Vec<u8>,
}

impl Pipe {
    fn decode(&mut self, bytes: &[u8], eof: bool) -> String {
        self.buf.extend_from_slice(bytes);
        let mut end = self.buf.len();
        if !eof {
            // Hold an incomplete trailing code point (at most three bytes) across reads.
            let tail = self.buf.len().saturating_sub(4);
            for index in tail..self.buf.len() {
                if std::str::from_utf8(&self.buf[index..])
                    .is_err_and(|error| error.valid_up_to() == 0 && error.error_len().is_none())
                {
                    end = index;
                    break;
                }
            }
        }
        let text = String::from_utf8_lossy(&self.buf[..end]).into_owned();
        self.buf.drain(..end);
        text
    }
}

#[derive(Default)]
struct Output {
    bytes: usize,
    truncated: bool,
}

impl Output {
    async fn stream(
        &mut self,
        relay: &mut Relay<'_>,
        stdout: bool,
        mut chunk: String,
    ) -> Result<(), FileError> {
        if self.truncated {
            return Ok(());
        }
        let room = OUTPUT_LIMIT - self.bytes;
        if chunk.len() > room {
            chunk.truncate(chunk.floor_char_boundary(room));
            self.truncated = true;
        }
        self.bytes += chunk.len();
        if !chunk.is_empty() {
            relay
                .progress(|seq| {
                    if stdout {
                        Frame::Stdout { seq, chunk }
                    } else {
                        Frame::Stderr { seq, chunk }
                    }
                })
                .await?;
        }
        Ok(())
    }
}

struct Pipes {
    stdout: ChildStdout,
    stderr: ChildStderr,
    out: Pipe,
    err: Pipe,
    out_buf: [u8; 4096],
    err_buf: [u8; 4096],
    out_open: bool,
    err_open: bool,
}

impl Pipes {
    fn take(child: &mut Child) -> io::Result<Self> {
        Ok(Self {
            stdout: child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?,
            stderr: child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?,
            out: Pipe::default(),
            err: Pipe::default(),
            out_buf: [0; 4096],
            err_buf: [0; 4096],
            out_open: true,
            err_open: true,
        })
    }

    async fn next(&mut self) -> io::Result<Option<(bool, String)>> {
        if !self.out_open && !self.err_open {
            return Ok(None);
        }
        let (is_stdout, count) = tokio::select! {
            count = self.stdout.read(&mut self.out_buf), if self.out_open => (true, count?),
            count = self.stderr.read(&mut self.err_buf), if self.err_open => (false, count?),
        };
        let text = if is_stdout {
            self.out_open = count != 0;
            self.out.decode(&self.out_buf[..count], !self.out_open)
        } else {
            self.err_open = count != 0;
            self.err.decode(&self.err_buf[..count], !self.err_open)
        };
        Ok(Some((is_stdout, text)))
    }
}

async fn collect(
    child: &mut Child,
    relay: &mut Relay<'_>,
    output: &mut Output,
) -> Result<std::process::ExitStatus, FileError> {
    let mut pipes = Pipes::take(child)?;
    while let Some((is_stdout, text)) = pipes.next().await? {
        output.stream(relay, is_stdout, text).await?;
    }
    Ok(child.wait().await?)
}

// The command loop owns these handles; a struct would only regroup the same arguments.
#[allow(clippy::too_many_arguments)]
async fn run(
    request: &Request,
    cwd: &Path,
    shell: Option<&Path>,
    relay: &mut Relay<'_>,
    cancel: impl Future<Output = ()>,
    approve: impl Future<Output = bool>,
    commit: impl Fn(&dyn Fn() -> io::Result<()>) -> Result<(), FileError>,
    background: Option<background::Launch>,
) -> Result<Frame, FileError> {
    tokio::pin!(cancel);
    let prepare = async {
        if request.confirm {
            relay.progress(|seq| Frame::CommandWaiting { seq }).await?;
            if !approve.await {
                return Ok::<bool, FileError>(false);
            }
        }
        relay
            .progress(|seq| Frame::CommandStarted {
                seq,
                confirmed: request.confirm,
            })
            .await?;
        Ok::<bool, FileError>(true)
    };
    tokio::select! {
        biased;
        _ = &mut cancel => return Ok(Frame::Cancelled),
        result = prepare => if !result? { return Ok(Frame::Denied); },
    };

    if let Some(launch) = background {
        let process_id = launch.id.clone();
        let launch = Mutex::new(Some(launch));
        commit(&|| {
            launch
                .lock()
                .unwrap()
                .take()
                .ok_or(io::ErrorKind::InvalidInput)?
                .start(request, cwd, shell)
        })?;
        return Ok(Frame::Background { process_id });
    }

    let started = Instant::now();
    // The sharing lock covers spawn, so Stop cannot race a new process into existence.
    let slot = Mutex::new(None);
    commit(&|| {
        *slot.lock().unwrap() = Some(spawn(request, cwd, shell)?);
        Ok(())
    })?;
    let mut child = slot.into_inner().unwrap().ok_or(FileError::IoError)?;
    let mut group = ProcessGroup(child.id().map(|id| id as i32));
    let mut output = Output::default();
    let result = tokio::select! {
        biased;
        _ = &mut cancel => None,
        result = timeout_at(started + Duration::from_secs(request.timeout_seconds.unwrap_or(DEFAULT_TIMEOUT)),
                            collect(&mut child, relay, &mut output)) => Some(result),
    };
    group.terminate().await;
    let duration_ms = started.elapsed().as_millis() as u64;
    let (status, timed_out) = match result {
        None => {
            let _ = child.wait().await;
            return Ok(Frame::Cancelled);
        }
        Some(Ok(Ok(status))) => (status, None),
        Some(Ok(Err(error))) => {
            let _ = child.wait().await;
            return Err(error);
        }
        Some(Err(_)) => {
            let status = child.wait().await?;
            // The process deadline can expire while an output frame awaits its acknowledgement.
            // Finish the one-frame window before the terminal frame, even though the group is dead.
            tokio::select! {
                biased;
                _ = &mut cancel => return Ok(Frame::Cancelled),
                result = relay.ack() => result?,
            }
            (status, Some(true))
        }
    };
    Ok(Frame::Exit {
        code: status.code(),
        signal: status.signal(),
        duration_ms,
        truncated: output.truncated,
        timed_out,
    })
}

// The socket loop owns these channels; a struct would only regroup the same arguments.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle(
    app: &AppHandle,
    id: String,
    request: Request,
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
    cancel: oneshot::Receiver<()>,
    mut stopped: watch::Receiver<()>,
    slot: OwnedSemaphorePermit,
    commit: impl Fn(&dyn Fn() -> io::Result<()>) -> Result<(), FileError>,
) -> Result<Frame, FileError> {
    if !request.valid() {
        return Err(FileError::InvalidData);
    }
    let home = PathBuf::from(std::env::var_os("HOME").ok_or(FileError::NotFound)?);
    let cwd = cwd(request.cwd.as_deref(), home)?;
    let shell = std::env::var_os("SHELL").map(PathBuf::from);
    let details = DialogDetails {
        bot_name: request.bot_name.clone(),
        screen: false,
        command: request.command.clone(),
        cwd: cwd.display().to_string(),
        env: request.env.clone().unwrap_or_default(),
        remaining_ms: 0,
        monitors: Vec::new(),
        monitor: None,
    };
    let mut slot = Some(slot);
    let background = request
        .background
        .unwrap_or(false)
        .then(|| background::Launch {
            id: id.clone(),
            slot: slot.take().unwrap(),
            app: Some(app.clone()),
            registry: app.state::<Desktop>().commands.background.clone(),
            lifetime: Duration::from_secs(12 * 60 * 60),
        });
    let cancelled = async {
        tokio::select! {
            _ = cancel => {},
            _ = stopped.changed() => {},
        }
    };
    let result = run(
        &request,
        &cwd,
        shell.as_deref(),
        &mut Relay {
            rx,
            tx,
            seq: 0,
            in_flight: false,
        },
        cancelled,
        approval(app, id, details),
        commit,
        background,
    )
    .await;
    let message: String = match &result {
        Ok(Frame::Background { .. }) => "Command running in background".into(),
        Ok(Frame::Exit {
            timed_out: Some(true),
            ..
        }) => "Command timed out".into(),
        Ok(Frame::Exit {
            code: Some(code), ..
        }) => format!("Command finished with exit code {code}"),
        Ok(Frame::Exit {
            signal: Some(signal),
            ..
        }) => format!("Command stopped by signal {signal}"),
        Ok(Frame::Denied) => "Command denied".into(),
        Ok(Frame::Cancelled) => "Command stopped".into(),
        _ => "Command failed".into(),
    };
    let bot: String = request
        .bot_name
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let command: String = request
        .command
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(160)
        .collect();
    let body = if request.confirm {
        bot
    } else {
        format!("{bot} · {command}")
    };
    let _ = crate::notify::builder(app).title(message).body(body).show();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::{pending, ready};

    fn request(command: &str) -> Request {
        Request {
            command: command.into(),
            cwd: None,
            timeout_seconds: Some(5),
            env: None,
            confirm: false,
            bot_name: "Test bot".into(),
            background: None,
            owner: None,
        }
    }

    fn launch(
        request: Request,
        approve: bool,
        cancel: impl Future<Output = ()> + Send + 'static,
    ) -> (
        mpsc::Sender<Input>,
        mpsc::Receiver<Frame>,
        tokio::task::JoinHandle<Result<Frame, FileError>>,
    ) {
        let (input, mut rx) = mpsc::channel(1);
        let (tx, output) = mpsc::channel(1);
        let task = tokio::spawn(async move {
            run(
                &request,
                Path::new("/tmp"),
                None,
                &mut Relay {
                    rx: &mut rx,
                    tx: &tx,
                    seq: 0,
                    in_flight: false,
                },
                cancel,
                ready(approve),
                |spawn| spawn().map_err(FileError::from),
                None,
            )
            .await
        });
        (input, output, task)
    }

    async fn ack(input: &mpsc::Sender<Input>, output: &mut mpsc::Receiver<Frame>) -> Frame {
        let frame = tokio::time::timeout(Duration::from_secs(5), output.recv())
            .await
            .expect("command frame deadline")
            .expect("command frame");
        let seq = match &frame {
            Frame::CommandWaiting { seq }
            | Frame::CommandStarted { seq, .. }
            | Frame::Stdout { seq, .. }
            | Frame::Stderr { seq, .. } => *seq,
            _ => panic!("expected command progress"),
        };
        input.send(Input::Ack(seq)).await.unwrap();
        frame
    }

    #[tokio::test]
    async fn approval_streams_both_pipes_and_returns_exit_code() {
        let mut req = request("printf stdout; printf stderr >&2; exit 7");
        req.confirm = true;
        let (input, mut output, task) = launch(req, true, pending());
        assert!(matches!(
            ack(&input, &mut output).await,
            Frame::CommandWaiting { seq: 0 }
        ));
        assert!(matches!(
            ack(&input, &mut output).await,
            Frame::CommandStarted {
                seq: 1,
                confirmed: true
            }
        ));
        let mut streams = BTreeMap::new();
        for seq in [2, 3] {
            match ack(&input, &mut output).await {
                Frame::Stdout { seq: actual, chunk } => {
                    assert_eq!(actual, seq);
                    streams.insert("stdout", chunk);
                }
                Frame::Stderr { seq: actual, chunk } => {
                    assert_eq!(actual, seq);
                    streams.insert("stderr", chunk);
                }
                _ => panic!("expected command output"),
            }
        }
        assert_eq!(streams.get("stdout").unwrap(), "stdout");
        assert_eq!(streams.get("stderr").unwrap(), "stderr");
        assert!(matches!(
            task.await.unwrap(),
            Ok(Frame::Exit {
                code: Some(7),
                signal: None,
                truncated: false,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn reports_the_signal_when_the_shell_is_signalled() {
        let (input, mut output, task) = launch(request("kill -TERM $$"), true, pending());
        assert!(matches!(
            ack(&input, &mut output).await,
            Frame::CommandStarted {
                confirmed: false,
                ..
            }
        ));
        assert!(matches!(
            task.await.unwrap(),
            Ok(Frame::Exit {
                code: None,
                signal: Some(15),
                timed_out: None,
                ..
            })
        ));
    }

    // The shell reaps its child after the group receives TERM, so kill(pid, 0) also works in CI
    // environments where PID 1 may leave orphaned zombies behind.
    const CHILD: &str = "sleep 60 & child=$!; trap 'wait \"$child\"; exit 143' TERM; printf '%s\\n' \"$child\"; wait";

    async fn child_pid(input: &mpsc::Sender<Input>, output: &mut mpsc::Receiver<Frame>) -> i32 {
        ack(input, output).await;
        let Frame::Stdout { chunk, .. } = ack(input, output).await else {
            panic!("missing child PID")
        };
        chunk.trim().parse().unwrap()
    }

    fn gone(child: i32) {
        assert_ne!(unsafe { kill(child, 0) }, 0, "child still exists");
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(3));
    }

    #[tokio::test]
    async fn timeout_terminates_the_whole_process_group() {
        let mut req = request(CHILD);
        req.timeout_seconds = Some(1);
        let (input, mut output, task) = launch(req, true, pending());
        let child = child_pid(&input, &mut output).await;
        assert!(matches!(
            task.await.unwrap(),
            Ok(Frame::Exit {
                timed_out: Some(true),
                ..
            })
        ));
        gone(child);
    }

    #[tokio::test]
    async fn server_cancel_kills_the_process_group() {
        let (cancel, cancelled) = oneshot::channel();
        let (input, mut output, task) = launch(request(CHILD), true, async {
            let _ = cancelled.await;
        });
        let child = child_pid(&input, &mut output).await;
        cancel.send(()).unwrap();
        assert!(matches!(task.await.unwrap(), Ok(Frame::Cancelled)));
        gone(child);
    }

    #[tokio::test]
    async fn stop_bots_now_kills_active_commands() {
        let commands = Commands::default();
        let (_slot, mut stopped) = commands.reserve().unwrap();
        let (input, mut output, task) = launch(request(CHILD), true, async move {
            let _ = stopped.changed().await;
        });
        let child = child_pid(&input, &mut output).await;
        commands.stop();
        assert!(matches!(task.await.unwrap(), Ok(Frame::Cancelled)));
        gone(child);
    }

    #[tokio::test]
    async fn output_cap_does_not_stop_the_command() {
        let (input, mut output, task) =
            launch(request("head -c 1100000 /dev/zero"), true, pending());
        ack(&input, &mut output).await;
        let mut size = 0;
        while let Some(frame) = output.recv().await {
            let Frame::Stdout { seq, chunk } = frame else {
                panic!("expected stdout")
            };
            size += chunk.len();
            input.send(Input::Ack(seq)).await.unwrap();
        }
        assert_eq!(size, OUTPUT_LIMIT);
        assert!(matches!(
            task.await.unwrap(),
            Ok(Frame::Exit {
                code: Some(0),
                truncated: true,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn defaults_to_home_and_expands_tilde_for_spawn() {
        let home = PathBuf::from("/tmp");
        assert_eq!(cwd(None, home.clone()).unwrap(), home);
        let directory = cwd(Some("~/."), home).unwrap();
        let output = spawn(&request("pwd -P"), &directory, None)
            .unwrap()
            .wait_with_output()
            .await
            .unwrap();
        assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), "/tmp");
    }

    #[tokio::test]
    async fn denial_returns_before_spawn() {
        let mut req = request("exit 0");
        req.confirm = true;
        let (input, mut output, task) = launch(req, false, pending());
        assert!(matches!(
            ack(&input, &mut output).await,
            Frame::CommandWaiting { seq: 0 }
        ));
        assert!(matches!(task.await.unwrap(), Ok(Frame::Denied)));
        assert!(output.recv().await.is_none());
    }

    #[test]
    fn lossy_utf8_keeps_a_valid_character_split_between_reads() {
        let mut pipe = Pipe::default();
        assert_eq!(pipe.decode(b"ok \xe2\x82", false), "ok ");
        assert_eq!(pipe.decode(b"\xac\xff", false), "€�");
        assert_eq!(pipe.decode(&[], true), "");
    }
}
