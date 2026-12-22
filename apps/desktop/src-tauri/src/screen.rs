mod idle;
mod portal;

use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot, watch, Mutex as AsyncMutex};

use crate::{
    commands,
    computer::Frame,
    files::{self, FileError, Input},
    notify, tray, Desktop,
};

const MAX_SIDE: u32 = 1568;
const MAX_PNG_BYTES: usize = 12 * 1024 * 1024;
const EVENT_DELAY: Duration = Duration::from_millis(12);

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SessionState {
    Waiting,
    Active,
    Ended,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    UserTakeoverUnavailable,
    UserTookOver,
    RunEnded,
    Stopped,
    Denied,
    PortalDenied,
    PortalUnavailable,
}

fn session(state: SessionState, reason: Option<Reason>) -> Frame {
    Frame::ScreenSession {
        state,
        reason,
        opened: None,
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputRequest {
    run_id: String,
    bot_name: String,
    confirm: bool,
    action: Action,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Point {
    x: u32,
    y: u32,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Button {
    Left,
    Middle,
    Right,
}

impl Button {
    fn code(self) -> i32 {
        match self {
            Self::Left => 0x110,
            Self::Right => 0x111,
            Self::Middle => 0x112,
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Click {
        x: u32,
        y: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        button: Option<Button>,
        #[serde(skip_serializing_if = "Option::is_none")]
        double: Option<bool>,
    },
    Type {
        text: String,
    },
    Key {
        keys: Vec<String>,
    },
    Scroll {
        x: u32,
        y: u32,
        dx: i32,
        dy: i32,
    },
    Drag {
        from: Point,
        to: Point,
    },
    MovePointer {
        x: u32,
        y: u32,
    },
}

#[derive(Clone, Copy)]
struct Geometry {
    width: u32,
    height: u32,
    screen_width: u32,
    screen_height: u32,
}

impl Geometry {
    fn point(self, point: Point, stream: (i32, i32)) -> Result<Event, FileError> {
        if point.x >= self.width || point.y >= self.height || stream.0 <= 0 || stream.1 <= 0 {
            return Err(FileError::InvalidData);
        }
        // Portal sizes are logical coordinates and can differ from screenshot device pixels.
        let x = f64::from(point.x) * f64::from(stream.0) / f64::from(self.width);
        let y = f64::from(point.y) * f64::from(stream.1) / f64::from(self.height);
        Ok(Event::Move(x, y))
    }

    fn agrees_with(self, (width, height): (i32, i32)) -> bool {
        if width <= 0 || height <= 0 {
            return false;
        }
        let cross_x = i64::from(width) * i64::from(self.screen_height);
        let cross_y = i64::from(height) * i64::from(self.screen_width);
        // Allow a logical pixel of rounding at fractional compositor scale.
        (cross_x - cross_y).abs() <= i64::from(self.screen_width.max(self.screen_height))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Held {
    Key(i32),
    Button(i32),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Event {
    Move(f64, f64),
    Set(Held, bool),
    Scroll(i32, i32),
    FinishScroll,
}

fn keysym(c: char) -> i32 {
    match c {
        '\n' | '\r' => 0xff0d,
        '\t' => 0xff09,
        ' '..='~' | '\u{a0}'..='\u{ff}' => c as i32,
        _ => 0x0100_0000 | c as i32,
    }
}

fn named_key(key: &str) -> Option<(i32, bool)> {
    Some(match key {
        "ctrl" => (0xffe3, true),
        "shift" => (0xffe1, true),
        "alt" => (0xffe9, true),
        "super" => (0xffeb, true),
        "enter" => (0xff0d, false),
        "tab" => (0xff09, false),
        "escape" => (0xff1b, false),
        "left" => (0xff51, false),
        "up" => (0xff52, false),
        "right" => (0xff53, false),
        "down" => (0xff54, false),
        "space" => (0x20, false),
        "backspace" => (0xff08, false),
        "delete" => (0xffff, false),
        "home" => (0xff50, false),
        "end" => (0xff57, false),
        "pageup" => (0xff55, false),
        "pagedown" => (0xff56, false),
        "f1" | "f2" | "f3" | "f4" | "f5" | "f6" | "f7" | "f8" | "f9" | "f10" | "f11" | "f12" => {
            (0xffbd + key[1..].parse::<i32>().ok()?, false)
        }
        _ if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => {
            (i32::from(key.as_bytes()[0]), false)
        }
        _ => return None,
    })
}

fn combo(keys: &str) -> Result<Vec<Held>, FileError> {
    if keys.len() > 40 {
        return Err(FileError::InvalidData);
    }
    let lower = keys.to_ascii_lowercase();
    let mut parts = lower.split('+').peekable();
    let mut held = Vec::new();
    while let Some(part) = parts.next() {
        let (key, modifier) = named_key(part).ok_or(FileError::InvalidData)?;
        let key = Held::Key(key);
        if held.len() == 5 || held.contains(&key) || (parts.peek().is_some() && !modifier) {
            return Err(FileError::InvalidData);
        }
        held.push(key);
    }
    Ok(held)
}

impl Action {
    fn events(self, geometry: Geometry, stream: (i32, i32)) -> Result<Vec<Event>, FileError> {
        fn tap(events: &mut Vec<Event>, held: Held) {
            events.extend([Event::Set(held, true), Event::Set(held, false)]);
        }
        let point = |point| geometry.point(point, stream);
        let mut events = Vec::new();
        match self {
            Self::Click {
                x,
                y,
                button,
                double,
            } => {
                events.push(point(Point { x, y })?);
                let held = Held::Button(button.unwrap_or(Button::Left).code());
                tap(&mut events, held);
                if double.unwrap_or_default() {
                    tap(&mut events, held);
                }
            }
            Self::MovePointer { x, y } => events.push(point(Point { x, y })?),
            Self::Scroll { x, y, dx, dy } => {
                if !(-2000..=2000).contains(&dx) || !(-2000..=2000).contains(&dy) {
                    return Err(FileError::InvalidData);
                }
                events.extend([
                    point(Point { x, y })?,
                    Event::Scroll(dx, dy),
                    Event::FinishScroll,
                ]);
            }
            Self::Drag { from, to } => {
                let (Event::Move(x, y), Event::Move(end_x, end_y)) = (point(from)?, point(to)?)
                else {
                    return Err(FileError::InvalidData);
                };
                let left = Held::Button(Button::Left.code());
                events.extend([Event::Move(x, y), Event::Set(left, true)]);
                for step in 1..=12 {
                    let t = f64::from(step) / 12.0;
                    events.push(Event::Move(x + (end_x - x) * t, y + (end_y - y) * t));
                }
                events.push(Event::Set(left, false));
            }
            Self::Type { text } => {
                if text.is_empty()
                    || text.encode_utf16().count() > 4096
                    || text
                        .chars()
                        .any(|c| c.is_ascii_control() && !matches!(c, '\n' | '\r' | '\t'))
                {
                    return Err(FileError::InvalidData);
                }
                for c in text.chars() {
                    tap(&mut events, Held::Key(keysym(c)));
                }
            }
            Self::Key { keys } => {
                if keys.is_empty() || keys.len() > 16 {
                    return Err(FileError::InvalidData);
                }
                for keys in keys {
                    let held = combo(&keys)?;
                    events.extend(held.iter().map(|key| Event::Set(*key, true)));
                    events.extend(held.into_iter().rev().map(|key| Event::Set(key, false)));
                }
            }
        }
        Ok(events)
    }
}

trait InputPortal {
    async fn inject(&mut self, event: Event) -> Result<(), FileError>;
    async fn close(&mut self);
}

trait IdleSource {
    fn injected(&mut self);
}

struct Control<P, I> {
    portal: P,
    idle: Option<I>,
    held: Vec<Held>,
    scrolling: bool,
}

impl<P: InputPortal, I: IdleSource> Control<P, I> {
    async fn perform(&mut self, events: Vec<Event>) -> Result<(), FileError> {
        for event in events {
            // Record presses before awaiting D-Bus. A cancelled reply can still have taken effect.
            if let Event::Set(held, true) = event {
                self.held.push(held);
            }
            if matches!(event, Event::Scroll(..)) {
                self.scrolling = true;
            }
            if let Some(idle) = self.idle.as_mut() {
                idle.injected();
            }
            self.portal.inject(event).await?;
            if let Event::Set(held, false) = event {
                self.held.retain(|key| *key != held);
            }
            if matches!(event, Event::FinishScroll) {
                self.scrolling = false;
            }
            tokio::time::sleep(EVENT_DELAY).await;
        }
        Ok(())
    }

    async fn close(mut self) {
        self.idle.take();
        let release = async {
            while let Some(held) = self.held.pop() {
                let _ = self.portal.inject(Event::Set(held, false)).await;
            }
            if self.scrolling {
                let _ = self.portal.inject(Event::FinishScroll).await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), release).await;
        self.portal.close().await;
    }
}

struct Run {
    geometry: Mutex<Option<Geometry>>,
    capture_slot: AsyncMutex<()>,
    stopped: watch::Sender<Option<Reason>>,
    approved: AtomicBool,
}

impl Default for Run {
    fn default() -> Self {
        Self {
            geometry: Mutex::new(None),
            capture_slot: AsyncMutex::new(()),
            stopped: watch::channel(None).0,
            approved: AtomicBool::new(false),
        }
    }
}

impl Run {
    fn stop(&self, reason: Reason) {
        self.stopped.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(reason);
            true
        });
    }

    fn needs_approval(&self, confirm: bool) -> bool {
        confirm && !self.approved.load(Ordering::Acquire)
    }
}

struct Active {
    run: Arc<Run>,
    control: Control<portal::Portal, idle::Watcher>,
}

/// Runs by id, with their ids in arrival order so the oldest can be dropped.
type Runs = (BTreeMap<String, Arc<Run>>, VecDeque<String>);

#[derive(Default)]
pub(crate) struct Screen {
    runs: Mutex<Runs>,
    current: AsyncMutex<Option<Active>>,
    active: AtomicBool,
}

impl Screen {
    fn run(&self, id: &str) -> Result<Arc<Run>, FileError> {
        if !crate::links::uuid(id) {
            return Err(FileError::InvalidData);
        }
        let mut runs = self.runs.lock().unwrap();
        if let Some(run) = runs.0.get(id) {
            return Ok(run.clone());
        }
        while runs.0.len() >= 128 {
            let Some(index) = runs
                .1
                .iter()
                .position(|old| runs.0[old].stopped.borrow().is_some())
            else {
                return Err(FileError::Denied);
            };
            let old = runs.1.remove(index).unwrap();
            runs.0.remove(&old);
        }
        let run = Arc::new(Run::default());
        runs.0.insert(id.to_owned(), run.clone());
        runs.1.push_back(id.to_owned());
        Ok(run)
    }

    pub(crate) fn active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    async fn close(&self, app: &AppHandle, current: &mut Option<Active>, run: &Arc<Run>) {
        if !current
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(&active.run, run))
        {
            return;
        }
        if let Some(active) = current.take() {
            active.control.close().await;
        }
        self.active.store(false, Ordering::Release);
        tray::screen(app);
        notice(app, "Screen control ended");
    }
}

fn notice(app: &AppHandle, message: &str) {
    let _ = notify::builder(app)
        .title("OwnBot screen activity")
        .body(message)
        .show();
}

pub(crate) fn stop(app: &AppHandle) {
    let state = app.state::<Desktop>();
    for run in state.screen.runs.lock().unwrap().0.values() {
        run.stop(Reason::Stopped);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        drain(&app).await;
    });
}

pub(crate) async fn drain(app: &AppHandle) {
    let state = app.state::<Desktop>();
    let mut current = state.screen.current.lock().await;
    if let Some(run) = current
        .as_ref()
        .map(|active| active.run.clone())
        .filter(|run| run.stopped.borrow().is_some())
    {
        state.screen.close(app, &mut current, &run).await;
    }
}

pub(crate) struct StopOnDisconnect<'a>(pub &'a AppHandle);
impl Drop for StopOnDisconnect<'_> {
    fn drop(&mut self) {
        stop(self.0);
    }
}

pub(crate) async fn watch(app: &AppHandle, run_id: &str) -> Result<Frame, FileError> {
    let desktop = app.state::<Desktop>();
    let run = desktop.screen.run(run_id)?;
    let reason = wait_for_stop(&mut run.stopped.subscribe()).await;
    Ok(session(SessionState::Ended, Some(reason)))
}

pub(crate) async fn end(app: &AppHandle, run_id: &str) -> Result<Frame, FileError> {
    let state = app.state::<Desktop>();
    let run = state.screen.run(run_id)?;
    run.stop(Reason::RunEnded);
    let reason = *run.stopped.borrow();
    let app = app.clone();
    // Cleanup must finish even if the relay cancels its request for the end frame.
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Desktop>();
        let mut current = state.screen.current.lock().await;
        state.screen.close(&app, &mut current, &run).await;
    })
    .await
    .map_err(|_| FileError::IoError)?;
    Ok(session(SessionState::Ended, reason))
}

async fn progress(
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
    frame: Frame,
    seq: u64,
) -> Result<(), FileError> {
    tx.send(frame).await.map_err(|_| FileError::Offline)?;
    match rx.recv().await {
        Some(Input::Ack(value)) if value == seq => Ok(()),
        _ => Err(FileError::InvalidData),
    }
}

async fn wait_for_stop(receiver: &mut watch::Receiver<Option<Reason>>) -> Reason {
    loop {
        if let Some(reason) = *receiver.borrow_and_update() {
            return reason;
        }
        if receiver.changed().await.is_err() {
            return Reason::Stopped;
        }
    }
}

pub(crate) async fn capture(
    app: &AppHandle,
    run_id: String,
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
) -> Result<Frame, FileError> {
    let state = app.state::<Desktop>();
    let run = state.screen.run(&run_id)?;
    let mut stopped = run.stopped.subscribe();
    let capture = async {
        let _capture_slot = run.capture_slot.lock().await;
        let (png, geometry) = portal::capture().await?;
        for (seq, bytes) in png.chunks(files::CHUNK).enumerate() {
            progress(
                rx,
                tx,
                Frame::ScreenChunk {
                    seq: seq as u64,
                    chunk: files::encode(bytes),
                },
                seq as u64,
            )
            .await?;
        }
        *run.geometry.lock().unwrap() = Some(geometry);
        notice(app, "A bot took a screenshot");
        Ok(Frame::ScreenImage {
            width: geometry.width,
            height: geometry.height,
            screen_width: geometry.screen_width,
            screen_height: geometry.screen_height,
            bytes: png.len(),
        })
    };
    tokio::select! {
        biased;
        reason = wait_for_stop(&mut stopped) => Err(stop_error(reason)),
        result = capture => result,
    }
}

fn stop_error(reason: Reason) -> FileError {
    match reason {
        Reason::UserTookOver => FileError::UserTookOver,
        Reason::PortalUnavailable => FileError::PortalUnavailable,
        Reason::PortalDenied => FileError::PortalDenied,
        _ => FileError::Denied,
    }
}

pub(crate) async fn input(
    app: &AppHandle,
    id: String,
    request: InputRequest,
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
    mut cancelled: oneshot::Receiver<()>,
) -> Result<Frame, FileError> {
    if request.bot_name.trim().is_empty() || request.bot_name.encode_utf16().count() > 80 {
        return Err(FileError::InvalidData);
    }
    let desktop = app.state::<Desktop>();
    let screen = &desktop.screen;
    let run = screen.run(&request.run_id)?;
    let mut stopped = run.stopped.subscribe();
    let mut current = tokio::select! {
        biased;
        _ = &mut cancelled => { run.stop(Reason::Stopped); return Err(FileError::Denied); }
        reason = wait_for_stop(&mut stopped) => return Err(stop_error(reason)),
        current = screen.current.lock() => current,
    };
    let mut opening = None;
    let action = async {
        let geometry = run.geometry.lock().unwrap().ok_or(FileError::InvalidData)?;
        // Validate all action arguments before asking or emitting any input.
        let events = request.action.events(
            geometry,
            (
                i32::try_from(geometry.width).unwrap(),
                i32::try_from(geometry.height).unwrap(),
            ),
        )?;
        if current
            .as_ref()
            .is_some_and(|active| !Arc::ptr_eq(&active.run, &run))
        {
            return Err(FileError::Denied);
        }
        let mut seq = 0;
        let opened = current.is_none();
        if opened && run.needs_approval(request.confirm) {
            progress(rx, tx, session(SessionState::Waiting, None), seq).await?;
            seq += 1;
            if !commands::screen_approval(app, id, request.bot_name).await {
                run.stop(Reason::Denied);
                return Ok(session(SessionState::Ended, Some(Reason::Denied)));
            }
            run.approved.store(true, Ordering::Release);
        }
        if opened {
            opening = Some(portal::Portal::create().await?);
            let portal = opening.as_mut().unwrap();
            let saved = desktop.config.get().screen_restore_token;
            let token = portal.start(saved.as_deref()).await?;
            if let Some(token) = token {
                let _ = desktop
                    .config
                    .change(|config| config.screen_restore_token = Some(token));
            }
            let watcher = idle::Watcher::start(app.clone(), run.clone()).await?;
            if !geometry.agrees_with(portal.size) {
                return Err(FileError::PortalUnavailable);
            }
            *current = Some(Active {
                run: run.clone(),
                control: Control {
                    portal: opening.take().unwrap(),
                    idle: watcher,
                    held: Vec::new(),
                    scrolling: false,
                },
            });
            screen.active.store(true, Ordering::Release);
            tray::screen(app);
            notice(app, "A bot started controlling the screen");
        }
        let control = &mut current.as_mut().unwrap().control;
        if !geometry.agrees_with(control.portal.size) {
            return Err(FileError::PortalUnavailable);
        }
        let reason = if control.idle.is_none() {
            if !opened {
                idle::single_output().await?;
            }
            Some(Reason::UserTakeoverUnavailable)
        } else {
            None
        };
        progress(
            rx,
            tx,
            Frame::ScreenSession {
                state: SessionState::Active,
                reason,
                opened: opened.then_some(true),
            },
            seq,
        )
        .await?;
        let (width, height) = control.portal.size;
        let events = events
            .into_iter()
            .map(|event| match event {
                Event::Move(x, y) => Event::Move(
                    x * f64::from(width) / f64::from(geometry.width),
                    y * f64::from(height) / f64::from(geometry.height),
                ),
                event => event,
            })
            .collect();
        control.perform(events).await?;
        Ok(Frame::ScreenInput)
    };
    let result = tokio::select! {
        biased;
        _ = &mut cancelled => { run.stop(Reason::Stopped); Err(FileError::Denied) }
        reason = wait_for_stop(&mut stopped) => Err(stop_error(reason)),
        result = action => result,
    };
    if let Some(mut portal) = opening {
        portal.close().await;
    }
    if let Err(error) = result.as_ref() {
        if !matches!(error, FileError::InvalidData) {
            run.stop(match error {
                FileError::PortalDenied => Reason::PortalDenied,
                FileError::PortalUnavailable => Reason::PortalUnavailable,
                _ => Reason::Stopped,
            });
            screen.close(app, &mut current, &run).await;
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geometry() -> Geometry {
        Geometry {
            width: 1568,
            height: 882,
            screen_width: 2560,
            screen_height: 1440,
        }
    }

    #[test]
    fn maps_scaled_pixels_to_logical_stream_coordinates() {
        let geometry = geometry();
        let stream = (1280, 720);
        assert!(geometry.agrees_with(stream));
        assert!(!geometry.agrees_with((1280, 800)));
        assert_eq!(
            geometry.point(Point { x: 784, y: 441 }, stream),
            Ok(Event::Move(640.0, 360.0))
        );
        assert!(geometry.point(Point { x: 1567, y: 881 }, stream).is_ok());
        assert_eq!(
            geometry.point(Point { x: 1568, y: 0 }, stream),
            Err(FileError::InvalidData)
        );
        assert_eq!(
            geometry.point(Point { x: 0, y: 882 }, stream),
            Err(FileError::InvalidData)
        );
        assert_eq!(
            geometry.point(Point { x: 0, y: 0 }, (0, 720)),
            Err(FileError::InvalidData)
        );
    }

    #[test]
    fn key_combinations_press_in_order_and_release_in_reverse() {
        let event = |keys: &str| {
            Action::Key {
                keys: vec![keys.into()],
            }
            .events(geometry(), (1280, 720))
        };
        assert_eq!(
            event("Ctrl+shift+s"),
            Ok(vec![
                Event::Set(Held::Key(0xffe3), true),
                Event::Set(Held::Key(0xffe1), true),
                Event::Set(Held::Key(0x73), true),
                Event::Set(Held::Key(0x73), false),
                Event::Set(Held::Key(0xffe1), false),
                Event::Set(Held::Key(0xffe3), false),
            ])
        );
        for key in ["", "F13", "s+ctrl", "shift+shift", "ctrl+", "a\n"] {
            assert_eq!(event(key), Err(FileError::InvalidData));
        }
        for key in [
            "ctrl",
            "alt+super+F12",
            "enter",
            "tab",
            "escape",
            "left",
            "right",
            "up",
            "down",
            "1",
        ] {
            assert!(event(key).is_ok());
        }
    }

    #[test]
    fn typing_maps_latin1_unicode_and_whitespace() {
        assert_eq!(keysym('a'), 0x61);
        assert_eq!(keysym('é'), 0xe9);
        assert_eq!(keysym('米'), 0x0100_7c73);
        assert_eq!(keysym('🙂'), 0x0101_f642);
        assert_eq!(keysym('\n'), 0xff0d);
        assert_eq!(keysym('\t'), 0xff09);
    }

    #[test]
    fn scales_landscape_portrait_and_small_images() {
        for ((w, h), expected) in [
            ((2560, 1440), (1568, 882)),
            ((1440, 2560), (882, 1568)),
            ((400, 200), (400, 200)),
        ] {
            let image = portal::scale(image::DynamicImage::new_rgba8(w, h));
            assert_eq!((image.width(), image.height()), expected);
        }
    }

    #[derive(Default)]
    struct FakePortal {
        events: Arc<Mutex<Vec<Event>>>,
        pressed: Arc<tokio::sync::Notify>,
        closed: Arc<AtomicBool>,
    }

    impl InputPortal for FakePortal {
        async fn inject(&mut self, event: Event) -> Result<(), FileError> {
            self.events.lock().unwrap().push(event);
            if let Event::Set(_, true) = event {
                self.pressed.notify_one();
                // The press was sent but the portal has yet to finish the call.
                std::future::pending::<()>().await;
            }
            Ok(())
        }

        async fn close(&mut self) {
            self.closed.store(true, Ordering::Release);
        }
    }

    struct FakeIdle {
        run: Arc<Run>,
        injected: bool,
    }
    impl IdleSource for FakeIdle {
        fn injected(&mut self) {
            self.injected = true;
        }
    }
    impl FakeIdle {
        fn take_over(&self) {
            self.run.stop(Reason::UserTookOver);
        }
    }

    #[tokio::test]
    async fn one_approval_and_all_stop_reasons_release_held_input() {
        for reason in [Reason::RunEnded, Reason::Stopped, Reason::UserTookOver] {
            let run = Arc::new(Run::default());
            assert!(run.needs_approval(true));
            assert!(!run.needs_approval(false));
            run.approved.store(true, Ordering::Release);
            assert!(!run.needs_approval(true));
            let just_started = Run::default();
            assert!(just_started.needs_approval(true));

            let fake = FakePortal::default();
            let pressed = fake.pressed.clone();
            let closed = fake.closed.clone();
            let events = fake.events.clone();
            let held = if reason == Reason::UserTookOver {
                Held::Key(0xffe3)
            } else {
                Held::Button(0x110)
            };
            let idle = FakeIdle {
                run: run.clone(),
                injected: false,
            };
            let mut control = Control {
                portal: fake,
                idle: Some(idle),
                held: Vec::new(),
                scrolling: false,
            };
            let mut stopped = run.stopped.subscribe();
            let signal_end = async {
                pressed.notified().await;
                if reason == Reason::UserTookOver {
                    FakeIdle {
                        run: run.clone(),
                        injected: false,
                    }
                    .take_over();
                } else {
                    run.stop(reason);
                }
                std::future::pending::<()>().await;
            };
            tokio::select! {
                _ = signal_end => unreachable!(),
                result = control.perform(vec![Event::Set(held, true)]) => panic!("unexpected action result {result:?}"),
                observed = wait_for_stop(&mut stopped) => assert_eq!(observed, reason),
            }
            assert!(control.idle.as_ref().unwrap().injected);
            run.stop(Reason::RunEnded);
            assert_eq!(*run.stopped.borrow(), Some(reason));
            control.close().await;
            assert!(closed.load(Ordering::Acquire));
            assert_eq!(
                *events.lock().unwrap(),
                vec![Event::Set(held, true), Event::Set(held, false)]
            );
        }
    }
}
