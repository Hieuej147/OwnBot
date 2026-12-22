use std::{
    io::ErrorKind,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;
use wayland_client::{
    backend::WaylandError,
    delegate_noop,
    globals::{registry_queue_init, GlobalList, GlobalListContents},
    protocol::{wl_registry::WlRegistry, wl_seat::WlSeat},
    Connection, Dispatch, EventQueue, Proxy, QueueHandle,
};
use wayland_protocols::ext::idle_notify::v1::client::{
    ext_idle_notification_v1 as notification, ext_idle_notifier_v1::ExtIdleNotifierV1,
};

use super::{IdleSource, Reason, Run};
use crate::{files::FileError, Desktop};

const IDLE_MS: u32 = 1500;
const INJECTION_GRACE: Duration = Duration::from_millis(120);
const POLL: Duration = Duration::from_millis(25);

#[derive(Default)]
struct Events {
    resumed: bool,
}

delegate_noop!(Events: ignore WlSeat);
delegate_noop!(Events: ignore ExtIdleNotifierV1);

impl Dispatch<WlRegistry, GlobalListContents> for Events {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: <WlRegistry as Proxy>::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<notification::ExtIdleNotificationV1, ()> for Events {
    fn event(
        state: &mut Self,
        _: &notification::ExtIdleNotificationV1,
        event: notification::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if matches!(event, notification::Event::Resumed) {
            state.resumed = true;
        }
    }
}

fn globals() -> Result<(GlobalList, EventQueue<Events>), FileError> {
    let connection = Connection::connect_to_env().map_err(|_| FileError::PortalUnavailable)?;
    registry_queue_init::<Events>(&connection).map_err(|_| FileError::PortalUnavailable)
}

fn one_monitor(globals: &GlobalList) -> bool {
    globals.contents().with_list(|list| {
        list.iter()
            .filter(|global| global.interface == "wl_output")
            .count()
            == 1
    })
}

pub(super) async fn single_output() -> Result<(), FileError> {
    tokio::time::timeout(
        Duration::from_secs(2),
        tokio::task::spawn_blocking(|| {
            if !one_monitor(&globals()?.0) {
                return Err(FileError::PortalUnavailable);
            }
            Ok(())
        }),
    )
    .await
    .map_err(|_| FileError::PortalUnavailable)?
    .map_err(|_| FileError::PortalUnavailable)?
}

type Stamp = Arc<Mutex<Option<Instant>>>;

pub(super) struct Watcher {
    stop: Arc<AtomicBool>,
    last_injection: Stamp,
}

impl IdleSource for Watcher {
    fn injected(&mut self) {
        *self.last_injection.lock().unwrap() = Some(Instant::now());
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

impl Watcher {
    pub(super) async fn start(app: AppHandle, run: Arc<Run>) -> Result<Option<Self>, FileError> {
        let watcher = Self {
            stop: Arc::default(),
            last_injection: Arc::default(),
        };
        let stop = watcher.stop.clone();
        let stamp = watcher.last_injection.clone();
        let (ready, initialized) = oneshot::channel();
        thread::Builder::new()
            .name("ownbot-wayland-idle".into())
            .spawn(move || {
                let result = watch(&stop, &stamp, ready);
                if let Some(reason) = result {
                    run.stop(reason);
                    tauri::async_runtime::spawn(async move {
                        let state = app.state::<Desktop>();
                        let mut current = state.screen.current.lock().await;
                        state.screen.close(&app, &mut current, &run).await;
                    });
                }
            })
            .map_err(|_| FileError::PortalUnavailable)?;
        let available = tokio::time::timeout(Duration::from_secs(2), initialized)
            .await
            .map_err(|_| FileError::PortalUnavailable)?
            .map_err(|_| FileError::PortalUnavailable)??;
        Ok(available.then_some(watcher))
    }
}

fn watch(
    stop: &AtomicBool,
    stamp: &Stamp,
    ready: oneshot::Sender<Result<bool, FileError>>,
) -> Option<Reason> {
    let setup = (|| {
        let (globals, queue) = globals()?;
        if !one_monitor(&globals) {
            return Err(FileError::PortalUnavailable);
        }
        let qh = queue.handle();
        let Ok(notifier) = globals.bind::<ExtIdleNotifierV1, _, _>(&qh, 1..=2, ()) else {
            return Ok(None);
        };
        let seat = globals
            .bind::<WlSeat, _, _>(&qh, 1..=1, ())
            .map_err(|_| FileError::PortalUnavailable)?;
        let notification = if notifier.version() >= 2 {
            notifier.get_input_idle_notification(IDLE_MS, &seat, &qh, ())
        } else {
            notifier.get_idle_notification(IDLE_MS, &seat, &qh, ())
        };
        queue.flush().map_err(|_| FileError::PortalUnavailable)?;
        Ok(Some((globals, queue, notification)))
    })();
    let (globals, mut queue, _notification) = match setup {
        Ok(Some(watcher)) => {
            ready.send(Ok(true)).ok()?;
            watcher
        }
        other => {
            let _ = ready.send(other.map(|_| false));
            return None;
        }
    };
    let mut events = Events::default();
    while !stop.load(Ordering::Acquire) {
        if let Some(read) = queue.prepare_read() {
            match read.read() {
                Ok(_) => {}
                Err(WaylandError::Io(error)) if error.kind() == ErrorKind::WouldBlock => {}
                Err(_) => return Some(Reason::PortalUnavailable),
            }
        }
        if queue.dispatch_pending(&mut events).is_err() || !one_monitor(&globals) {
            return Some(Reason::PortalUnavailable);
        }
        if std::mem::take(&mut events.resumed)
            && stamp
                .lock()
                .unwrap()
                .is_none_or(|last| last.elapsed() > INJECTION_GRACE)
        {
            return Some(Reason::UserTookOver);
        }
        thread::sleep(POLL);
    }
    None
}
