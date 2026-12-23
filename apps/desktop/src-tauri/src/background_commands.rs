use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tokio::{
    process::Child,
    sync::{watch, OwnedSemaphorePermit},
    time::{sleep_until, Instant},
};

use super::{spawn, Pipes, ProcessGroup, Request};
use crate::{computer::Frame, file_tools::PAGE_BYTES, files::FileError, tray};

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Owner {
    user_id: String,
    bot_id: String,
}

impl Owner {
    pub(super) fn valid(&self) -> bool {
        valid_id(&self.user_id) && valid_id(&self.bot_id)
    }
}

fn valid_id(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OutputRequest {
    process_id: String,
    owner: Owner,
    #[serde(skip_serializing_if = "Option::is_none")]
    since: Option<usize>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StopRequest {
    process_id: String,
    owner: Owner,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Stream {
    Stdout,
    Stderr,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    seq: usize,
    stream: Stream,
    chunk: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BackgroundOutput {
    process_id: String,
    running: bool,
    exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signal: Option<i32>,
    entries: Vec<Entry>,
    next_since: usize,
    truncated: bool,
}

struct Capture {
    file: File,
    offsets: Vec<u64>,
    end: u64,
    exit: Option<std::process::ExitStatus>,
    error: bool,
}

impl Capture {
    fn new() -> io::Result<Self> {
        let path =
            std::env::temp_dir().join(format!(".ownbot-command-{:032x}", rand::random::<u128>()));
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        fs::remove_file(path)?;
        Ok(Self {
            file,
            offsets: Vec::new(),
            end: 0,
            exit: None,
            error: false,
        })
    }

    fn push(&mut self, stream: Stream, chunk: String) {
        if chunk.is_empty() || self.error {
            return;
        }
        let entry = Entry {
            seq: self.offsets.len(),
            stream,
            chunk,
        };
        let result = (|| {
            let encoded = serde_json::to_vec(&entry)?;
            self.file.seek(SeekFrom::Start(self.end))?;
            self.file.write_all(&encoded)?;
            let offset = self.end;
            self.end += encoded.len() as u64;
            self.offsets.push(offset);
            Ok::<_, io::Error>(())
        })();
        if result.is_err() {
            self.error = true;
        }
    }

    fn page(&mut self, since: usize) -> Result<(Vec<Entry>, usize), FileError> {
        let mut entries = Vec::new();
        let mut used = 0;
        let mut index = since.min(self.offsets.len());
        while index < self.offsets.len() && entries.len() < 128 {
            let start = self.offsets[index];
            let end = self.offsets.get(index + 1).copied().unwrap_or(self.end);
            let size = (end - start) as usize;
            if used + size > PAGE_BYTES {
                break;
            }
            let mut encoded = vec![0; size];
            self.file.seek(SeekFrom::Start(start))?;
            self.file.read_exact(&mut encoded)?;
            entries.push(serde_json::from_slice(&encoded).map_err(|_| FileError::IoError)?);
            used += size + 1;
            index += 1;
        }
        Ok((entries, index))
    }
}

struct Process {
    owner: Owner,
    started: Instant,
    stop: watch::Sender<bool>,
    finished: watch::Sender<bool>,
    capture: Mutex<Capture>,
}

#[derive(Clone, Default)]
pub(crate) struct Registry(Arc<Mutex<BTreeMap<String, Arc<Process>>>>);

impl Registry {
    fn get(&self, id: &str, owner: &Owner) -> Result<Arc<Process>, FileError> {
        if !valid_id(id) || !owner.valid() {
            return Err(FileError::InvalidData);
        }
        self.0
            .lock()
            .unwrap()
            .get(id)
            .filter(|process| &process.owner == owner)
            .cloned()
            .ok_or(FileError::NotFound)
    }

    pub(crate) fn running(&self) -> usize {
        self.0
            .lock()
            .unwrap()
            .values()
            .filter(|process| !*process.finished.borrow())
            .count()
    }

    pub(crate) fn stop_all(&self) {
        for process in self.0.lock().unwrap().values() {
            process.stop.send_replace(true);
        }
    }

    pub(crate) fn clear(&self) {
        self.stop_all();
        self.0.lock().unwrap().clear();
    }

    pub(crate) fn output(&self, request: OutputRequest) -> Result<Frame, FileError> {
        use std::os::unix::process::ExitStatusExt;
        let since = request.since.unwrap_or(0);
        if since as u64 > (1 << 53) - 1 {
            return Err(FileError::InvalidData);
        }
        let process = self.get(&request.process_id, &request.owner)?;
        let mut capture = process.capture.lock().unwrap();
        let running = !*process.finished.borrow();
        let (entries, next_since) = capture.page(since)?;
        Ok(Frame::CommandOutput(BackgroundOutput {
            process_id: request.process_id,
            running,
            exit_code: capture.exit.and_then(|exit| exit.code()),
            signal: capture.exit.and_then(|exit| exit.signal()),
            entries,
            next_since,
            truncated: capture.error,
        }))
    }

    pub(crate) async fn stop_process(
        &self,
        request: StopRequest,
        commit: impl Fn(&dyn Fn() -> io::Result<()>) -> Result<(), FileError>,
    ) -> Result<Frame, FileError> {
        let process = self.get(&request.process_id, &request.owner)?;
        let mut finished = process.finished.subscribe();
        let stopped = !*finished.borrow();
        commit(&|| {
            process.stop.send_replace(true);
            Ok(())
        })?;
        let _ = finished.wait_for(|finished| *finished).await;
        Ok(Frame::CommandStop {
            process_id: request.process_id,
            stopped,
        })
    }
}

pub(super) struct Launch {
    pub(super) id: String,
    pub(super) app: Option<AppHandle>,
    pub(super) registry: Registry,
    pub(super) slot: OwnedSemaphorePermit,
    pub(super) lifetime: Duration,
}

impl Launch {
    pub(super) fn start(
        self,
        request: &Request,
        cwd: &Path,
        shell: Option<&Path>,
    ) -> io::Result<()> {
        let owner = request.owner.clone().ok_or(io::ErrorKind::InvalidInput)?;
        let capture = Capture::new()?;
        let mut processes = self.registry.0.lock().unwrap();
        if processes.contains_key(&self.id) {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        // Retain recent exits for polling and release older completed captures.
        while processes.len() >= 64 {
            let oldest = processes
                .iter()
                .filter(|(_, process)| *process.finished.borrow())
                .min_by_key(|(_, process)| process.started)
                .map(|(id, _)| id.clone())
                .ok_or(io::ErrorKind::WouldBlock)?;
            processes.remove(&oldest);
        }
        let child = spawn(request, cwd, shell)?;
        let (stop, stop_signal) = watch::channel(false);
        let process = Arc::new(Process {
            owner,
            started: Instant::now(),
            stop,
            finished: watch::channel(false).0,
            capture: Mutex::new(capture),
        });
        processes.insert(self.id, process.clone());
        drop(processes);
        if let Some(app) = &self.app {
            tray::background_commands(app);
        }
        let lifetime = self.lifetime.min(
            request
                .timeout_seconds
                .map(Duration::from_secs)
                .unwrap_or(self.lifetime),
        );
        tokio::spawn(async move {
            let _slot = self.slot;
            monitor(child, process, stop_signal, lifetime).await;
            if let Some(app) = &self.app {
                tray::background_commands(app);
            }
        });
        Ok(())
    }
}

async fn monitor(
    mut child: Child,
    process: Arc<Process>,
    mut stop: watch::Receiver<bool>,
    lifetime: Duration,
) {
    let mut group = ProcessGroup(child.id().map(|id| id as i32));
    let result = tokio::select! {
        biased;
        _ = stop.wait_for(|value| *value) => None,
        _ = sleep_until(process.started + lifetime) => None,
        result = collect(&mut child, &process) => Some(result),
    };
    group.terminate().await;
    let (exit, error) = match result {
        Some(Ok(exit)) => (Some(exit), false),
        Some(Err(_)) => (child.wait().await.ok(), true),
        None => (child.wait().await.ok(), false),
    };
    let mut capture = process.capture.lock().unwrap();
    capture.exit = exit;
    capture.error |= error;
    process.finished.send_replace(true);
}

async fn collect(child: &mut Child, process: &Process) -> io::Result<std::process::ExitStatus> {
    let mut pipes = Pipes::take(child)?;
    while let Some((stdout, chunk)) = pipes.next().await? {
        let stream = if stdout {
            Stream::Stdout
        } else {
            Stream::Stderr
        };
        process.capture.lock().unwrap().push(stream, chunk);
    }
    child.wait().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{kill, Commands};

    const PROCESS_ID: &str = "11111111-1111-4111-8111-111111111111";
    const PERSON: &str = "22222222-2222-4222-8222-222222222222";
    const BOT: &str = "33333333-3333-4333-8333-333333333333";
    // Ensure the shell can reap the child after the process group is signalled.
    const COMMAND: &str = "sleep 60 & child=$!; trap 'wait \"$child\"; exit 143' TERM; printf '%s\\n' \"$child\"; printf sample >&2; wait";

    fn owner() -> Owner {
        Owner {
            user_id: PERSON.into(),
            bot_id: BOT.into(),
        }
    }

    fn start(commands: &Commands, lifetime: Duration) -> Arc<Process> {
        let (slot, _) = commands.reserve().unwrap();
        let request: Request = serde_json::from_value(serde_json::json!({
            "command": COMMAND, "background": true, "botName": "Sample bot",
            "confirm": false, "owner": { "userId": PERSON, "botId": BOT },
        }))
        .unwrap();
        Launch {
            id: PROCESS_ID.into(),
            app: None,
            slot,
            registry: commands.background.clone(),
            lifetime,
        }
        .start(&request, Path::new("/tmp"), None)
        .unwrap();
        commands.background.get(PROCESS_ID, &owner()).unwrap()
    }

    async fn output(commands: &Commands) -> (i32, usize) {
        use tokio::{task::yield_now, time::timeout};
        timeout(Duration::from_secs(5), async {
            loop {
                let Frame::CommandOutput(page) = commands
                    .background
                    .output(OutputRequest {
                        process_id: PROCESS_ID.into(),
                        owner: owner(),
                        since: None,
                    })
                    .unwrap()
                else {
                    panic!("expected command output");
                };
                let stdout = page
                    .entries
                    .iter()
                    .filter(|entry| matches!(entry.stream, Stream::Stdout))
                    .map(|entry| entry.chunk.as_str())
                    .collect::<String>();
                let stderr = page
                    .entries
                    .iter()
                    .filter(|entry| matches!(entry.stream, Stream::Stderr))
                    .map(|entry| entry.chunk.as_str())
                    .collect::<String>();
                if let (Ok(pid), true) = (stdout.trim().parse(), stderr.contains("sample")) {
                    return (pid, page.next_since);
                }
                yield_now().await;
            }
        })
        .await
        .unwrap()
    }

    async fn finished(process: &Process, pid: i32) {
        let mut status = process.finished.subscribe();
        let _ = tokio::time::timeout(Duration::from_secs(5), status.wait_for(|value| *value))
            .await
            .unwrap()
            .unwrap();
        assert_ne!(unsafe { kill(pid, 0) }, 0, "child still exists");
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(3));
    }

    #[tokio::test]
    async fn background_output_pages_and_only_the_owner_bot_can_stop_it() {
        let commands = Commands::default();
        let process = start(&commands, Duration::from_secs(60));
        let (pid, cursor) = output(&commands).await;
        assert_eq!(commands.background.running(), 1);
        let outsider = Owner {
            bot_id: PERSON.into(),
            ..owner()
        };
        assert!(matches!(
            commands.background.get(PROCESS_ID, &outsider),
            Err(FileError::NotFound)
        ));
        let request = StopRequest {
            process_id: PROCESS_ID.into(),
            owner: owner(),
        };
        let result = commands
            .background
            .stop_process(request, |effect| effect().map_err(FileError::from))
            .await;
        assert!(matches!(
            result,
            Ok(Frame::CommandStop { stopped: true, .. })
        ));
        finished(&process, pid).await;
        let Frame::CommandOutput(page) = commands
            .background
            .output(OutputRequest {
                process_id: PROCESS_ID.into(),
                owner: owner(),
                since: Some(cursor),
            })
            .unwrap()
        else {
            panic!("expected command status");
        };
        assert!(!page.running);
        assert!(page.exit_code.is_some() || page.signal.is_some());
        assert!(page.entries.is_empty());
        assert_eq!(commands.background.running(), 0);
    }

    #[tokio::test]
    async fn stop_bots_now_terminates_background_process_groups() {
        let commands = Commands::default();
        let process = start(&commands, Duration::from_secs(60));
        let (pid, _) = output(&commands).await;
        commands.stop();
        finished(&process, pid).await;
    }

    #[tokio::test]
    async fn background_lifetime_expires_without_a_stop_request() {
        let commands = Commands::default();
        let process = start(&commands, Duration::from_secs(1));
        let (pid, _) = output(&commands).await;
        finished(&process, pid).await;
    }
}
