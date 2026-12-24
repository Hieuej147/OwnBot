mod accessibility;
mod driver;
mod idle;
mod input;
mod portal;
mod tree;

pub(crate) use tree::{Page as UiTreePage, Request as UiTreeRequest};

use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use driver::{ComputerDriver, LinuxDriver};
use input::{Control, IdleSource, InputPortal};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot, watch, Mutex as AsyncMutex};

use crate::{
    commands,
    computer::Frame,
    files::{self, FileError, Input},
    notify, tray, windows, Desktop,
};

const MIN_SIDE: u32 = 640;
const DEFAULT_SIDE: u32 = 1280;
const MAX_SIDE: u32 = 1568;
const MAX_PNG_BYTES: usize = 12 * 1024 * 1024;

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
pub(crate) struct Consent {
    pub run_id: String,
    pub bot_name: String,
    pub confirm: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputRequest {
    run_id: String,
    bot_name: String,
    confirm: bool,
    action: Action,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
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
    ClickElement {
        element: String,
        snapshot: String,
    },
    SetValue {
        element: String,
        snapshot: String,
        text: String,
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Region {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegionMapping {
    bounds: Region,
    full_width: u32,
    full_height: u32,
}

impl Geometry {
    fn region(self, bounds: Region) -> Result<RegionMapping, FileError> {
        if bounds.width == 0
            || bounds.height == 0
            || bounds
                .x
                .checked_add(bounds.width)
                .is_none_or(|end| end > self.width)
            || bounds
                .y
                .checked_add(bounds.height)
                .is_none_or(|end| end > self.height)
        {
            return Err(FileError::InvalidData);
        }
        Ok(RegionMapping {
            bounds,
            full_width: self.width,
            full_height: self.height,
        })
    }

    fn contains(self, point: Point) -> bool {
        point.x < self.width && point.y < self.height
    }

    fn point(self, point: Point, area: Area) -> Result<(f64, f64), FileError> {
        if !self.contains(point) || !area.is_valid() {
            return Err(FileError::InvalidData);
        }
        // Portal sizes are logical coordinates and can differ from screenshot device pixels.
        let x = area.x + f64::from(point.x) * area.width / f64::from(self.width);
        let y = area.y + f64::from(point.y) * area.height / f64::from(self.height);
        Ok((x, y))
    }

    fn agrees_with(self, area: Area) -> bool {
        if !area.is_valid() {
            return false;
        }
        let cross_x = area.width * f64::from(self.screen_height);
        let cross_y = area.height * f64::from(self.screen_width);
        // Allow a logical pixel of rounding at fractional compositor scale.
        (cross_x - cross_y).abs() <= f64::from(self.screen_width.max(self.screen_height))
    }
}

/// The selected monitor inside the portal stream, in the stream's logical coordinates. A stream of one monitor
/// covers all of it; a stream of the whole desktop covers every monitor, and the area is the chosen one's part.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Area {
    pub(super) fn whole((width, height): (i32, i32)) -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            width: f64::from(width),
            height: f64::from(height),
        }
    }

    fn is_valid(self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite())
            && self.width > 0.0
            && self.height > 0.0
    }

    /// Keeps a point on this monitor, so pointer paths never cross onto another one.
    fn clamp(self, (x, y): (f64, f64)) -> (f64, f64) {
        (
            x.clamp(self.x, self.x + (self.width - 1.0).max(0.0)),
            y.clamp(self.y, self.y + (self.height - 1.0).max(0.0)),
        )
    }
}

impl RegionMapping {
    fn device_bounds(self, screen_width: u32, screen_height: u32) -> Region {
        let Region {
            x,
            y,
            width,
            height,
        } = self.bounds;
        // Map both edges independently so adjacent regions share a device-pixel boundary.
        let left = x * screen_width / self.full_width;
        let top = y * screen_height / self.full_height;
        let right = (x + width) * screen_width / self.full_width;
        let bottom = (y + height) * screen_height / self.full_height;
        Region {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        }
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

struct Run {
    geometry: Mutex<Option<Geometry>>,
    image_output: Mutex<Option<u32>>,
    screen_slot: AsyncMutex<()>,
    stopped: watch::Sender<Option<Reason>>,
    approved: AtomicBool,
}

impl Default for Run {
    fn default() -> Self {
        Self {
            geometry: Mutex::new(None),
            image_output: Mutex::new(None),
            screen_slot: AsyncMutex::new(()),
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
    driver: LinuxDriver,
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
    state.screen.driver.accessibility.clear();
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

/// Whether opening control can go ahead with a known monitor, or must ask the person first.
enum Choice {
    Known(Option<u32>),
    /// Ask, starting from the monitor saved last time.
    Ask(Option<u32>),
}

/// With several monitors the bot may use only the one the person picked. The pick is remembered by connector name,
/// so a run that needs no approval reuses it, and the person is asked when there is none yet.
fn choice(app: &AppHandle, run: &Run, confirm: bool, layout: &idle::Layout) -> Choice {
    let saved = (layout.len() > 1)
        .then(|| saved_monitor(app, layout))
        .flatten();
    if run.needs_approval(confirm) || (layout.len() > 1 && saved.is_none()) {
        Choice::Ask(saved)
    } else {
        Choice::Known(saved)
    }
}

fn saved_monitor(app: &AppHandle, layout: &idle::Layout) -> Option<u32> {
    let name = app.state::<Desktop>().config.get().screen_monitor?;
    layout
        .iter()
        .find(|(_, monitor)| monitor.name.as_deref() == Some(name.as_str()))
        .map(|(&id, _)| id)
}

fn monitor_choices(layout: &idle::Layout) -> Vec<commands::MonitorChoice> {
    if layout.len() < 2 {
        return Vec::new();
    }
    layout
        .iter()
        .enumerate()
        .map(|(index, (&id, monitor))| commands::MonitorChoice {
            id,
            name: monitor
                .name
                .clone()
                .unwrap_or_else(|| format!("Screen {}", index + 1)),
            width: monitor.size.0,
            height: monitor.size.1,
        })
        .collect()
}

/// Asks the person to allow screen control and, with several monitors, which one. `None` means denied, and the run
/// stops.
async fn ask(
    app: &AppHandle,
    run: &Run,
    id: String,
    bot_name: String,
    layout: &idle::Layout,
    saved: Option<u32>,
) -> Option<Option<u32>> {
    let Some(monitor) =
        commands::screen_approval(app, id, bot_name, monitor_choices(layout), saved).await
    else {
        run.stop(Reason::Denied);
        return None;
    };
    run.approved.store(true, Ordering::Release);
    if let Some(name) = monitor
        .and_then(|id| layout.get(&id))
        .and_then(|picked| picked.name.clone())
    {
        let _ = app
            .state::<Desktop>()
            .config
            .change(|config| config.screen_monitor = Some(name));
    }
    Some(monitor)
}

async fn open_control(
    app: &AppHandle,
    run: &Arc<Run>,
    current: &mut Option<Active>,
    opening: &mut Option<portal::Portal>,
    chosen: Option<u32>,
) -> Result<(), FileError> {
    if current.is_none() {
        let desktop = app.state::<Desktop>();
        let screen = &desktop.screen;
        *opening = Some(portal::Portal::create().await?);
        let portal = opening.as_mut().unwrap();
        let saved = desktop.config.get().screen_restore_token;
        let token = match portal.start(saved.as_deref(), chosen).await {
            Ok(token) => token,
            Err(portal::StartError::File(error)) => return Err(error),
            Err(portal::StartError::Share(error)) => {
                // Forget the remembered share so the system asks again, and say what to pick.
                let _ = desktop
                    .config
                    .change(|config| config.screen_restore_token = None);
                notice(app, error.notice());
                return Err(FileError::PortalUnavailable);
            }
        };
        if let Some(token) = token {
            let _ = desktop
                .config
                .change(|config| config.screen_restore_token = Some(token));
        }
        let watcher = idle::Watcher::start(app.clone(), run.clone(), portal.output).await?;

        *current = Some(Active {
            run: run.clone(),
            control: Control::new(opening.take().unwrap(), Some(watcher)),
        });
        screen.active.store(true, Ordering::Release);
        tray::screen(app);
        notice(app, "A bot started controlling the screen");
    }
    Ok(())
}

pub(crate) struct CaptureRequest {
    pub id: String,
    pub bot_name: Option<String>,
    pub confirm: Option<bool>,
    pub run_id: String,
    pub max_size: Option<u32>,
    pub region: Option<Region>,
}

pub(crate) async fn capture(
    app: &AppHandle,
    CaptureRequest {
        id,
        bot_name,
        confirm,
        run_id,
        max_size,
        region,
    }: CaptureRequest,
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
    cancelled: oneshot::Receiver<()>,
) -> Result<Frame, FileError> {
    let max_size = max_size.unwrap_or(DEFAULT_SIDE);
    if !(MIN_SIDE..=MAX_SIDE).contains(&max_size) {
        return Err(FileError::InvalidData);
    }
    let state = app.state::<Desktop>();
    let run = state.screen.run(&run_id)?;
    let mut stopped = run.stopped.subscribe();
    let mut opening = None;
    let mut current = None;
    let capture = async {
        current = Some(state.screen.current.lock().await);
        let active = current.as_mut().unwrap();
        let _screen_slot = run.screen_slot.lock().await;
        let crop = {
            let full = *run.geometry.lock().unwrap();
            region
                .map(|bounds| {
                    let full = full.ok_or(FileError::InvalidData)?;
                    full.region(bounds).map(|mapping| (full, mapping))
                })
                .transpose()?
        };
        let mut layout = idle::layout().await?;
        if layout.len() > 1 && active.is_none() {
            let name = bot_name
                .filter(|n| !n.trim().is_empty() && n.encode_utf16().count() <= 80)
                .ok_or(FileError::Denied)?;
            let chosen = match choice(app, &run, confirm.unwrap_or(true), &layout) {
                Choice::Known(monitor) => monitor,
                Choice::Ask(saved) => ask(app, &run, id, name, &layout, saved)
                    .await
                    .ok_or(FileError::Denied)?,
            };
            open_control(app, &run, active, &mut opening, chosen).await?;
            layout = idle::layout().await?;
        }
        let selected = match active.as_ref() {
            Some(session) if Arc::ptr_eq(&session.run, &run) => session.control.portal.output,
            _ if layout.len() == 1 => *layout.keys().next().unwrap(),
            _ => return Err(FileError::Denied),
        };
        if !layout.contains_key(&selected) {
            return Err(FileError::PortalUnavailable);
        }
        if crop.is_some() && *run.image_output.lock().unwrap() != Some(selected) {
            return Err(FileError::InvalidData);
        }
        let (png, geometry) = state
            .screen
            .driver
            .capture(layout, selected, max_size, crop)
            .await?;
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
        if crop.is_none() {
            *run.image_output.lock().unwrap() = Some(selected);
            *run.geometry.lock().unwrap() = Some(geometry);
        }
        notice(app, "A bot took a screenshot");
        Ok(Frame::ScreenImage {
            width: geometry.width,
            height: geometry.height,
            screen_width: geometry.screen_width,
            screen_height: geometry.screen_height,
            bytes: png.len(),
            region: crop.map(|(_, mapping)| mapping),
        })
    };
    let result = tokio::select! {
        biased;
        _ = cancelled => Err(FileError::Denied),
        reason = wait_for_stop(&mut stopped) => Err(stop_error(reason)),
        result = capture => result,
    };
    if let Some(mut portal) = opening {
        portal.close().await;
    }
    if matches!(
        result,
        Err(FileError::PortalUnavailable | FileError::Denied | FileError::PortalDenied)
    ) {
        if let Some(mut current) = current {
            if current.as_ref().is_some_and(|a| Arc::ptr_eq(&a.run, &run)) {
                run.stop(match &result {
                    Err(FileError::PortalUnavailable) => Reason::PortalUnavailable,
                    Err(FileError::PortalDenied) => Reason::PortalDenied,
                    _ => Reason::Stopped,
                });
                state.screen.close(app, &mut current, &run).await;
            }
        }
    }
    result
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
    cancelled: oneshot::Receiver<()>,
) -> Result<Frame, FileError> {
    with_control(
        app,
        id,
        Consent {
            run_id: request.run_id,
            bot_name: request.bot_name,
            confirm: request.confirm,
        },
        ControlOperation::Input(request.action),
        rx,
        tx,
        cancelled,
    )
    .await
}

pub(crate) async fn window_operation(
    app: &AppHandle,
    id: String,
    consent: Consent,
    operation: windows::Operation,
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
    cancelled: oneshot::Receiver<()>,
) -> Result<Frame, FileError> {
    windows::supported()?;
    with_control(
        app,
        id,
        consent,
        ControlOperation::Window(operation),
        rx,
        tx,
        cancelled,
    )
    .await
}

enum ControlOperation {
    Input(Action),
    Window(windows::Operation),
}

enum PreparedControl {
    Input(driver::Input),
    Window(windows::Operation),
}

fn prepare_input(action: Action, run: &Run) -> Result<driver::Input, FileError> {
    let (element, snapshot, text) = match action {
        Action::ClickElement { element, snapshot } => (element, snapshot, None),
        Action::SetValue {
            element,
            snapshot,
            text,
        } => {
            if !input::valid_text(&text) {
                return Err(FileError::InvalidData);
            }
            (element, snapshot, Some(text))
        }
        action => {
            let geometry = run.geometry.lock().unwrap().ok_or(FileError::InvalidData)?;
            let typing = matches!(action, Action::Type { .. });
            return Ok(driver::Input::Portal {
                geometry,
                steps: action.steps(geometry)?,
                typing,
            });
        }
    };
    let valid = |token: &str| {
        token.len() == 32
            && token
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    };
    if !valid(&element) || !valid(&snapshot) {
        return Err(FileError::InvalidData);
    }
    Ok(driver::Input::Element {
        element,
        snapshot,
        text,
    })
}

pub(crate) async fn ui_tree(
    app: &AppHandle,
    request: UiTreeRequest,
    cancelled: oneshot::Receiver<()>,
) -> Result<Frame, FileError> {
    let state = app.state::<Desktop>();
    tokio::select! {
        biased;
        _ = cancelled => Err(FileError::Denied),
        page = state.screen.driver.ui_tree(request) => page.map(Frame::UiTree),
    }
}

pub(crate) async fn set_read_app_controls(app: &AppHandle, enabled: bool) -> Result<(), FileError> {
    let state = app.state::<Desktop>();
    let accessibility = &state.screen.driver.accessibility;
    if enabled {
        accessibility.enable().await
    } else {
        if state.screen.active() {
            stop(app);
        }
        accessibility.disable().await
    }
}

pub(crate) async fn restore_app_controls_at_exit(app: &AppHandle) {
    app.state::<Desktop>()
        .screen
        .driver
        .accessibility
        .shutdown()
        .await;
}

async fn with_control(
    app: &AppHandle,
    id: String,
    consent: Consent,
    operation: ControlOperation,
    rx: &mut mpsc::Receiver<Input>,
    tx: &mpsc::Sender<Frame>,
    mut cancelled: oneshot::Receiver<()>,
) -> Result<Frame, FileError> {
    if consent.bot_name.trim().is_empty() || consent.bot_name.encode_utf16().count() > 80 {
        return Err(FileError::InvalidData);
    }
    let desktop = app.state::<Desktop>();
    let screen = &desktop.screen;
    let run = screen.run(&consent.run_id)?;
    let mut stopped = run.stopped.subscribe();
    let mut current = tokio::select! {
        biased;
        _ = &mut cancelled => { run.stop(Reason::Stopped); return Err(FileError::Denied); }
        reason = wait_for_stop(&mut stopped) => return Err(stop_error(reason)),
        current = screen.current.lock() => current,
    };
    let mut opening = None;
    let action = async {
        if current
            .as_ref()
            .is_some_and(|active| !Arc::ptr_eq(&active.run, &run))
        {
            return Err(FileError::Denied);
        }
        // A full capture can change the coordinate space by choosing a different maxSize.
        let _screen_slot = run.screen_slot.lock().await;
        // Validate all action arguments before asking or emitting any input.
        let prepared = match operation {
            ControlOperation::Input(action) => PreparedControl::Input(prepare_input(action, &run)?),
            ControlOperation::Window(operation) => PreparedControl::Window(operation),
        };
        if let PreparedControl::Input(driver::Input::Element {
            element, snapshot, ..
        }) = &prepared
        {
            screen
                .driver
                .accessibility
                .check_target(&consent.run_id, snapshot, element)?;
        }
        let mut seq = 0;
        let opened = current.is_none();
        let mut chosen = None;
        if opened {
            let layout = idle::layout().await?;
            chosen = match choice(app, &run, consent.confirm, &layout) {
                Choice::Known(monitor) => monitor,
                Choice::Ask(saved) => {
                    progress(rx, tx, session(SessionState::Waiting, None), seq).await?;
                    seq += 1;
                    let Some(monitor) = ask(app, &run, id, consent.bot_name, &layout, saved).await
                    else {
                        return Ok(session(SessionState::Ended, Some(Reason::Denied)));
                    };
                    monitor
                }
            };
        }
        open_control(app, &run, &mut current, &mut opening, chosen).await?;
        let control = &mut current.as_mut().unwrap().control;
        if let PreparedControl::Input(driver::Input::Portal { geometry, .. }) = &prepared {
            if *run.image_output.lock().unwrap() != Some(control.portal.output)
                || !geometry.agrees_with(control.portal.area)
            {
                return Err(FileError::PortalUnavailable);
            }
        }
        let reason = (!control
            .idle
            .as_ref()
            .is_some_and(|watcher| watcher.available))
        .then_some(Reason::UserTakeoverUnavailable);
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
        match prepared {
            PreparedControl::Input(input) => {
                screen.driver.input(control, &consent.run_id, input).await
            }
            PreparedControl::Window(operation) => screen.driver.windows(operation).await,
        }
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
        if !matches!(
            error,
            FileError::InvalidData | FileError::WindowNotFound | FileError::UiStale
        ) {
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
    use input::{keysym, RealTime, Step};

    fn geometry() -> Geometry {
        Geometry {
            width: 1568,
            height: 882,
            screen_width: 2560,
            screen_height: 1440,
        }
    }

    #[test]
    fn element_input_requires_snapshot_tokens_and_no_screenshot() {
        let run = Run::default();
        assert!(matches!(
            prepare_input(
                Action::SetValue { element: "a".repeat(32), snapshot: "b".repeat(32), text: String::new() },
                &run
            ),
            Ok(driver::Input::Element { text: Some(text), .. }) if text.is_empty()
        ));
        assert!(matches!(
            prepare_input(
                Action::ClickElement {
                    element: "a".into(),
                    snapshot: "b".repeat(32)
                },
                &run
            ),
            Err(FileError::InvalidData)
        ));
    }

    #[test]
    fn maps_scaled_pixels_to_logical_stream_coordinates() {
        let geometry = geometry();
        let stream = Area::whole((1280, 720));
        assert!(geometry.agrees_with(stream));
        assert!(!geometry.agrees_with(Area::whole((1280, 800))));
        assert_eq!(
            geometry.point(Point { x: 784, y: 441 }, stream),
            Ok((640.0, 360.0))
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
            geometry.point(Point { x: 0, y: 0 }, Area::whole((0, 720))),
            Err(FileError::InvalidData)
        );
    }

    #[test]
    fn maps_points_into_the_chosen_monitor_of_a_whole_desktop_stream() {
        // A 1920x1080 monitor at the right of a 3840x1080 stream, captured and scaled to 1280x720.
        let geometry = Geometry {
            width: 1280,
            height: 720,
            screen_width: 1920,
            screen_height: 1080,
        };
        let right = Area {
            x: 1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        assert!(geometry.agrees_with(right));
        assert_eq!(
            geometry.point(Point { x: 0, y: 0 }, right),
            Ok((1920.0, 0.0))
        );
        assert_eq!(
            geometry.point(Point { x: 640, y: 360 }, right),
            Ok((2880.0, 540.0))
        );
        assert_eq!(right.clamp((100.0, 2000.0)), (1920.0, 1079.0));
        assert_eq!(right.clamp((5000.0, -4.0)), (3839.0, 0.0));
    }

    #[test]
    fn key_combinations_press_in_order_and_release_in_reverse() {
        let event = |keys: &str| {
            Action::Key {
                keys: vec![keys.into()],
            }
            .steps(geometry())
            .map(|steps| {
                steps
                    .into_iter()
                    .filter_map(|step| match step {
                        Step::Emit(event) => Some(event),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
            })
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
        for ((w, h), max_size, expected) in [
            ((2560, 1440), DEFAULT_SIDE, (1280, 720)),
            ((1440, 2560), MAX_SIDE, (882, 1568)),
            ((2560, 1440), MIN_SIDE, (640, 360)),
            ((400, 200), DEFAULT_SIDE, (400, 200)),
        ] {
            let (image, _) =
                portal::prepare_image(image::DynamicImage::new_rgba8(w, h), max_size, None)
                    .unwrap();
            assert_eq!((image.width(), image.height()), expected);
        }
    }

    #[test]
    fn crops_in_device_pixels_before_scaling_and_keeps_full_geometry() {
        let full = Geometry {
            width: 1000,
            height: 500,
            screen_width: 3000,
            screen_height: 1500,
        };
        let region = Region {
            x: 500,
            y: 250,
            width: 500,
            height: 250,
        };
        let mapping = full.region(region).unwrap();
        let device = mapping.device_bounds(3000, 1500);
        assert_eq!(
            device,
            Region {
                x: 1500,
                y: 750,
                width: 1500,
                height: 750
            }
        );
        let inside = image::Rgba([30u8, 40, 50, 255]);
        let outside = image::Rgba([0u8, 0, 0, 255]);
        let image = image::RgbaImage::from_fn(3000, 1500, |x, y| {
            if x >= device.x && y >= device.y {
                inside
            } else {
                outside
            }
        });
        let (crop, geometry) = portal::prepare_image(
            image::DynamicImage::ImageRgba8(image),
            640,
            Some((full, mapping)),
        )
        .unwrap();
        assert_eq!((geometry.width, geometry.height), (640, 320));
        assert_eq!(
            (geometry.screen_width, geometry.screen_height),
            (3000, 1500)
        );
        assert!(crop.into_rgba8().pixels().all(|pixel| *pixel == inside));
        assert_eq!(
            full.point(
                Point {
                    x: region.x,
                    y: region.y
                },
                Area::whole((1500, 750))
            ),
            Ok((750.0, 375.0))
        );
        for invalid in [
            Region { width: 0, ..region },
            Region {
                x: u32::MAX,
                ..region
            },
            Region { y: 251, ..region },
        ] {
            assert!(matches!(full.region(invalid), Err(FileError::InvalidData)));
        }
        assert!(matches!(
            portal::prepare_image(
                image::DynamicImage::new_rgba8(1, 1),
                640,
                Some((full, mapping))
            ),
            Err(FileError::InvalidData),
        ));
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
        injected: AtomicBool,
    }
    impl IdleSource for FakeIdle {
        type Animation = ();

        fn animation(&self) {}

        fn injected(&self) {
            self.injected.store(true, Ordering::Release);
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
                injected: AtomicBool::new(false),
            };
            let mut control = Control::new(fake, Some(idle));
            let mut clock = RealTime;
            let mut stopped = run.stopped.subscribe();
            let signal_end = async {
                pressed.notified().await;
                if reason == Reason::UserTookOver {
                    FakeIdle {
                        run: run.clone(),
                        injected: AtomicBool::new(false),
                    }
                    .take_over();
                } else {
                    run.stop(reason);
                }
                std::future::pending::<()>().await;
            };
            tokio::select! {
                _ = signal_end => unreachable!(),
                result = control.perform(vec![Step::Emit(Event::Set(held, true))], geometry(), Area::whole((1280, 720)), &mut clock) => panic!("unexpected action result {result:?}"),
                observed = wait_for_stop(&mut stopped) => assert_eq!(observed, reason),
            }
            assert!(control
                .idle
                .as_ref()
                .unwrap()
                .injected
                .load(Ordering::Acquire));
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
