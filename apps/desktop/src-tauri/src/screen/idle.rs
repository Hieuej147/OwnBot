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
/// Extra time after the idle timeout before steady activity counts as the person's.
const ACTIVITY_SLACK: Duration = Duration::from_millis(500);

#[derive(Default)]
struct Events {
    resumed: bool,
    /// The latest idle state the compositor reported in this batch, true when idle.
    idle: Option<bool>,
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
        match event {
            notification::Event::Resumed => {
                state.resumed = true;
                state.idle = Some(false);
            }
            notification::Event::Idled => state.idle = Some(true),
            _ => {}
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

#[derive(Default)]
struct Injection {
    animating: bool,
    last: Option<Instant>,
    /// The seat's idle state as last reported; only trusted for input-only notifications.
    idle: bool,
    input_only: bool,
}

impl Injection {
    fn resumed(&self, now: Instant) -> Option<Reason> {
        (!self.animating
            && self
                .last
                .is_none_or(|last| now.duration_since(last) > INJECTION_GRACE))
        .then_some(Reason::UserTookOver)
    }

    /// A resume during an animation is indistinguishable from the bot's own input, so it is ignored.
    /// If the person kept using the computer, the seat never goes idle after the bot's last event;
    /// once the idle timeout has clearly passed, that activity can only be theirs.
    fn kept_active(&self, now: Instant) -> Option<Reason> {
        let timeout = Duration::from_millis(IDLE_MS.into()) + ACTIVITY_SLACK;
        (self.input_only
            && !self.animating
            && !self.idle
            && self
                .last
                .is_some_and(|last| now.duration_since(last) > timeout))
        .then_some(Reason::UserTookOver)
    }
}

type Stamp = Arc<Mutex<Injection>>;

pub(super) struct Animation(Stamp);

impl Drop for Animation {
    fn drop(&mut self) {
        let mut injection = self.0.lock().unwrap();
        injection.animating = false;
        injection.last = Some(Instant::now());
    }
}

pub(super) struct Watcher {
    stop: Arc<AtomicBool>,
    last_injection: Stamp,
}

impl IdleSource for Watcher {
    type Animation = Animation;

    fn animation(&self) -> Animation {
        self.last_injection.lock().unwrap().animating = true;
        Animation(self.last_injection.clone())
    }

    fn injected(&self) {
        self.last_injection.lock().unwrap().last = Some(Instant::now());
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
        // Version 2 ignores idle inhibitors such as a playing video, so its idle state reflects input only.
        stamp.lock().unwrap().input_only = notifier.version() >= 2;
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
        let mut injection = stamp.lock().unwrap();
        if let Some(idle) = events.idle.take() {
            injection.idle = idle;
        }
        let now = Instant::now();
        let resumed = std::mem::take(&mut events.resumed)
            .then(|| injection.resumed(now))
            .flatten();
        if let Some(reason) = resumed.or_else(|| injection.kept_active(now)) {
            return Some(reason);
        }
        drop(injection);
        thread::sleep(POLL);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_injected_resume_during_animation_and_until_grace_ends() {
        let watcher = Watcher {
            stop: Arc::default(),
            last_injection: Arc::default(),
        };
        let now = Instant::now();
        assert_eq!(
            watcher.last_injection.lock().unwrap().resumed(now),
            Some(Reason::UserTookOver)
        );
        let animation = watcher.animation();
        watcher.injected();
        assert_eq!(
            watcher
                .last_injection
                .lock()
                .unwrap()
                .resumed(now + Duration::from_secs(1)),
            None
        );
        drop(animation);
        let injection = watcher.last_injection.lock().unwrap();
        let last = injection.last.unwrap();
        assert_eq!(injection.resumed(last + INJECTION_GRACE), None);
        assert_eq!(
            injection.resumed(last + INJECTION_GRACE + POLL),
            Some(Reason::UserTookOver)
        );
    }

    #[test]
    fn steady_activity_after_the_bot_stops_counts_as_the_person() {
        let start = Instant::now();
        let mut injection = Injection {
            last: Some(start),
            input_only: true,
            ..Injection::default()
        };
        let timeout = Duration::from_millis(IDLE_MS.into()) + ACTIVITY_SLACK;
        assert_eq!(injection.kept_active(start + timeout), None);
        assert_eq!(
            injection.kept_active(start + timeout + POLL),
            Some(Reason::UserTookOver)
        );
        injection.animating = true;
        assert_eq!(injection.kept_active(start + timeout + POLL), None);
        injection.animating = false;
        injection.idle = true;
        assert_eq!(injection.kept_active(start + timeout + POLL), None);
        injection.idle = false;
        injection.input_only = false;
        assert_eq!(injection.kept_active(start + timeout + POLL), None);
        injection.input_only = true;
        injection.last = None;
        assert_eq!(injection.kept_active(start + timeout + POLL), None);
    }
}
