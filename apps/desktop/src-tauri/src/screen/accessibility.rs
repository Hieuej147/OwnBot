use std::{
    collections::{HashSet, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};

use atspi::{
    object_ref::ObjectRefOwned,
    proxy::{
        accessible::ObjectRefExt,
        action::ActionProxy,
        bus::StatusProxy,
        proxy_ext::{Proxies, ProxyExt},
    },
    zbus::{fdo::DBusProxy, proxy::CacheProperties, Connection},
    CoordType, MatchType, ObjectMatchRule, SortOrder, State,
};
use atspi_connection::AccessibilityConnection;
use tokio::{
    sync::Mutex as AsyncMutex,
    time::{timeout, timeout_at, Instant},
};

use super::tree::{self, Bounds, Node, Page, Snapshot, TreeSource};
use crate::{files::FileError, windows};

const BUS_TIMEOUT: Duration = Duration::from_secs(3);
const QUERY_TIMEOUT: Duration = Duration::from_millis(350);
const TREE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Default)]
pub(super) struct Accessibility {
    data: Mutex<Access>,
    read_slot: AsyncMutex<()>,
    previous_status: AsyncMutex<Option<bool>>,
    quitting: AtomicBool,
}

#[derive(Default)]
struct Access {
    enabled: bool,
    revision: u64,
    latest: Option<WindowSnapshot>,
}

struct WindowSnapshot {
    tree: Snapshot<ObjectRefOwned>,
    bus: Connection,
    root: ObjectRefOwned,
    window: windows::WindowLocation,
}

impl Accessibility {
    pub fn clear(&self) {
        let mut access = self.data.lock().unwrap();
        access.latest = None;
        access.revision = access.revision.wrapping_add(1);
    }

    pub async fn enable(&self) -> Result<(), FileError> {
        let mut previous = self.previous_status.lock().await;
        if self.quitting.load(Ordering::Acquire) {
            return Err(FileError::Denied);
        }
        timeout(BUS_TIMEOUT, async {
            let status = status_proxy().await?;
            if previous.is_none() {
                *previous = Some(status.is_enabled().await?);
            }
            status.set_is_enabled(true).await
        })
        .await
        .map_err(|_| FileError::Timeout)?
        .map_err(|_| FileError::UiUnavailable)?;
        self.data.lock().unwrap().enabled = true;
        Ok(())
    }

    pub async fn disable(&self) -> Result<(), FileError> {
        let mut previous = self.previous_status.lock().await;
        {
            let mut access = self.data.lock().unwrap();
            access.enabled = false;
            access.latest = None;
            access.revision = access.revision.wrapping_add(1);
        }
        if let Some(enabled) = *previous {
            timeout(BUS_TIMEOUT, async {
                status_proxy().await?.set_is_enabled(enabled).await
            })
            .await
            .map_err(|_| FileError::Timeout)?
            .map_err(|_| FileError::UiUnavailable)?;
            *previous = None;
        }
        Ok(())
    }

    pub async fn shutdown(&self) {
        self.quitting.store(true, Ordering::Release);
        let _ = self.disable().await;
    }

    pub async fn read(&self, request: tree::Request) -> Result<Page, FileError> {
        if !crate::links::uuid(&request.run_id)
            || (request.id.is_some() && request.cursor.is_some())
        {
            return Err(FileError::InvalidData);
        }
        let deadline = Instant::now() + TREE_TIMEOUT;
        let _slot = timeout_at(deadline, self.read_slot.lock())
            .await
            .map_err(|_| FileError::Timeout)?;
        let revision = {
            let access = self.data.lock().unwrap();
            if !access.enabled {
                return Err(FileError::UiTreeOff);
            }
            if let Some(cursor) = request.cursor.as_deref() {
                return access
                    .latest
                    .as_ref()
                    .ok_or(FileError::UiStale)?
                    .tree
                    .page(&request.run_id, Some(cursor));
            }
            access.revision
        };
        let (window, connection) =
            tokio::try_join!(windows::locate(request.id.as_deref()), connect())?;
        let root = timeout(BUS_TIMEOUT, window_root(&connection, &window))
            .await
            .ok()
            .flatten()
            .ok_or(FileError::UiUnavailable)?;
        let bus = connection.connection().clone();
        let tree = Snapshot::read(&AtspiTree(&bus), root.clone(), request.run_id, deadline).await?;
        let page = tree.page(&tree.run_id, None)?;
        let mut access = self.data.lock().unwrap();
        if !access.enabled {
            return Err(FileError::UiTreeOff);
        }
        if access.revision != revision {
            return Err(FileError::UiStale);
        }
        access.latest = Some(WindowSnapshot {
            tree,
            bus,
            root,
            window,
        });
        Ok(page)
    }

    fn target(&self, run: &str, snapshot: &str, element: &str) -> Result<Target, FileError> {
        let access = self.data.lock().unwrap();
        if !access.enabled {
            return Err(FileError::UiTreeOff);
        }
        let latest = access.latest.as_ref().ok_or(FileError::UiStale)?;
        let (key, role) = latest.tree.element(run, snapshot, element)?;
        Ok(Target {
            bus: latest.bus.clone(),
            root: latest.root.clone(),
            key,
            role,
            window_id: latest.window.id.clone(),
            pid: latest.window.pid,
        })
    }

    pub fn check_target(&self, run: &str, snapshot: &str, element: &str) -> Result<(), FileError> {
        self.target(run, snapshot, element).map(drop)
    }

    pub async fn act(
        &self,
        run: &str,
        snapshot: &str,
        element: &str,
        text: Option<&str>,
    ) -> Result<Option<Bounds>, FileError> {
        let _slot = self.read_slot.try_lock().map_err(|_| FileError::UiStale)?;
        let target = self.target(run, snapshot, element)?;
        timeout(BUS_TIMEOUT + Duration::from_secs(5), target.act(text))
            .await
            .map_err(|_| FileError::Timeout)?
    }
}

async fn status_proxy() -> atspi::zbus::Result<StatusProxy<'static>> {
    let connection = Connection::session().await?;
    StatusProxy::builder(&connection)
        .cache_properties(CacheProperties::No)
        .build()
        .await
}

async fn connect() -> Result<AccessibilityConnection, FileError> {
    timeout(BUS_TIMEOUT, AccessibilityConnection::new())
        .await
        .map_err(|_| FileError::Timeout)?
        .map_err(|_| FileError::UiUnavailable)
}

async fn apps(connection: &AccessibilityConnection) -> Option<Vec<ObjectRefOwned>> {
    let registry = connection.root_accessible_on_registry().await.ok()?;
    registry.get_children().await.ok()
}

async fn window_root(
    connection: &AccessibilityConnection,
    window: &windows::WindowLocation,
) -> Option<ObjectRefOwned> {
    let bus = connection.connection();
    let dbus = DBusProxy::new(bus).await.ok()?;
    let mut candidates = Vec::new();
    for app in apps(connection).await?.into_iter().take(100) {
        let Some(name) = app.name() else { continue };
        if dbus
            .get_connection_unix_process_id(name.clone().into())
            .await
            .ok()
            != Some(window.pid)
        {
            continue;
        }
        let Ok(proxy) = app.as_accessible_proxy(bus).await else {
            continue;
        };
        let Ok(children) = timeout(QUERY_TIMEOUT, proxy.get_children()).await else {
            continue;
        };
        for child in children.unwrap_or_default().into_iter().take(100) {
            let Ok(proxy) = child.as_accessible_proxy(bus).await else {
                continue;
            };
            let inspect = async {
                let (title, state, proxies) =
                    tokio::join!(proxy.name(), proxy.get_state(), proxy.proxies());
                let root_bounds = match proxies {
                    Ok(proxies) => bounds(&proxies).await,
                    Err(_) => None,
                };
                (
                    title.is_ok_and(|title| windows::clean_text(&title, 200) == window.title),
                    state.is_ok_and(|states| states.contains(State::Active)),
                    root_bounds.is_some_and(|bounds| matches_geometry(bounds, window)),
                )
            };
            let Ok((title, active, geometry)) = timeout(QUERY_TIMEOUT, inspect).await else {
                continue;
            };
            if title || geometry {
                candidates.push((
                    child,
                    (title && geometry, geometry, window.active && active),
                ));
            }
        }
    }
    candidates.sort_unstable_by_key(|(_, rank)| *rank);
    let (best, rank) = candidates.pop()?;
    (!candidates.last().is_some_and(|(_, other)| *other == rank)).then_some(best)
}

fn matches_geometry(bounds: Bounds, window: &windows::WindowLocation) -> bool {
    [&window.client, &window.frame].into_iter().any(|rect| {
        (f64::from(bounds.x) - rect.x).abs() <= 2.0
            && (f64::from(bounds.y) - rect.y).abs() <= 2.0
            && (f64::from(bounds.width) - rect.width).abs() <= 2.0
            && (f64::from(bounds.height) - rect.height).abs() <= 2.0
    })
}

async fn bounds(proxies: &Proxies<'_>) -> Option<Bounds> {
    let (x, y, width, height) = proxies
        .component()
        .await
        .ok()?
        .get_extents(CoordType::Screen)
        .await
        .ok()?;
    (width > 0 && height > 0 && x != i32::MIN && y != i32::MIN).then_some(Bounds {
        x,
        y,
        width,
        height,
    })
}

async fn value(proxies: &Proxies<'_>) -> Option<String> {
    if let Ok(text) = proxies.text().await {
        let count = text.character_count().await.ok()?.clamp(0, 200);
        if count > 0 {
            return text.get_text(0, count).await.ok();
        }
    }
    let value = proxies.value().await.ok()?.current_value().await.ok()?;
    value.is_finite().then(|| value.to_string())
}

async fn action_names(action: &ActionProxy<'_>) -> atspi::zbus::Result<Vec<String>> {
    // The wire property is NActions. Indexed names also work with toolkits
    // that cannot serve GetActions and give us names independent of locale.
    let count: i32 = action.inner().get_property("NActions").await?;
    let mut names = Vec::new();
    for index in 0..count.clamp(0, 8) {
        names.push(action.get_name(index).await.unwrap_or_default());
    }
    Ok(names)
}

struct AtspiTree<'a>(&'a Connection);

impl TreeSource for AtspiTree<'_> {
    type Key = ObjectRefOwned;

    async fn node(&self, key: &Self::Key) -> Option<(Node, Vec<Self::Key>)> {
        let proxy = key.as_accessible_proxy(self.0).await.ok()?;
        let read = async {
            let (role, name, description, states, children, proxies) = tokio::join!(
                proxy.get_role(),
                proxy.name(),
                proxy.description(),
                proxy.get_state(),
                proxy.get_children(),
                proxy.proxies(),
            );
            let role = role.ok()?;
            let states = states.unwrap_or_default();
            if states.contains(State::Defunct) {
                return None;
            }
            let mut state_names: Vec<_> = states
                .iter()
                .map(|state| state.to_static_str().to_owned())
                .collect();
            if !states.contains(State::Enabled) && !states.contains(State::Sensitive) {
                state_names.push("disabled".into());
            }
            let mut node = Node {
                role: role.name().into(),
                name: name.unwrap_or_default(),
                description: description.ok().filter(|text| !text.is_empty()),
                states: state_names,
                ..Node::default()
            };
            if let Ok(proxies) = proxies {
                let actions = async { action_names(&proxies.action().await.ok()?).await.ok() };
                let (bounds, value, actions) =
                    tokio::join!(bounds(&proxies), value(&proxies), actions);
                node.bounds = bounds;
                node.value = value;
                node.actions = actions
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|name| !name.is_empty())
                    .collect();
            }
            let mut children = children.unwrap_or_default();
            children.retain(|key| !key.is_null());
            Some((node, children))
        };
        timeout(QUERY_TIMEOUT, read).await.ok().flatten()
    }
}

struct Target {
    bus: Connection,
    root: ObjectRefOwned,
    key: ObjectRefOwned,
    role: String,
    window_id: String,
    pid: u32,
}

impl Target {
    async fn act(self, text: Option<&str>) -> Result<Option<Bounds>, FileError> {
        let window = windows::locate(Some(&self.window_id))
            .await
            .map_err(|error| match error {
                FileError::WindowNotFound => FileError::UiStale,
                error => error,
            })?;
        if window.pid != self.pid || !self.in_window().await {
            return Err(FileError::UiStale);
        }
        let proxy = self
            .key
            .as_accessible_proxy(&self.bus)
            .await
            .map_err(|_| FileError::UiStale)?;
        let (role, states, proxies) =
            tokio::join!(proxy.get_role(), proxy.get_state(), proxy.proxies());
        let role = role.map_err(|_| FileError::UiStale)?;
        let states = states.map_err(|_| FileError::UiStale)?;
        if role.name() != self.role || states.contains(State::Defunct) {
            return Err(FileError::UiStale);
        }
        let proxies = proxies.map_err(|_| FileError::UiStale)?;
        if let Some(text) = text {
            let name = proxy.name().await.unwrap_or_default();
            let current = value(&proxies).await.unwrap_or_default();
            tree::check_password(role, states.contains(State::Editable), &name, &current)?;
            let editable = proxies
                .editable_text()
                .await
                .map_err(|_| FileError::UiActionFailed)?;
            completed(editable.set_text_contents(text).await)?;
            // An empty, unlabeled password entry only shows itself once it holds masked text.
            let written = value(&proxies).await.unwrap_or_default();
            if written != text && tree::is_masked(&written) {
                let _ = editable.set_text_contents("").await;
                return Err(FileError::PasswordEntry);
            }
            return Ok(None);
        }
        if let Ok(action) = proxies.action().await {
            let names = timeout(QUERY_TIMEOUT, action_names(&action))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            if let Some(index) = tree::default_action(names.iter().map(String::as_str)) {
                // A missing reply cannot tell us if the operation already happened.
                return completed(action.do_action(index).await);
            }
        }
        if !states.contains(State::Showing) {
            return Err(FileError::UiActionFailed);
        }
        let element_bounds = bounds(&proxies).await.ok_or(FileError::UiActionFailed)?;
        let root = self
            .root
            .as_accessible_proxy(&self.bus)
            .await
            .map_err(|_| FileError::UiStale)?;
        let root = root.proxies().await.map_err(|_| FileError::UiStale)?;
        let root_bounds = bounds(&root).await.ok_or(FileError::UiActionFailed)?;
        let window = windows::locate(Some(&self.window_id))
            .await
            .map_err(|_| FileError::UiStale)?;
        if !window.active
            || !window.frame.contains(element_bounds.center())
            || !matches_geometry(root_bounds, &window)
        {
            return Err(FileError::UiActionFailed);
        }
        Ok(Some(element_bounds))
    }

    async fn in_window(&self) -> bool {
        let mut key = self.key.clone();
        for _ in 0..=tree::MAX_DEPTH {
            if key == self.root {
                return true;
            }
            let Ok(proxy) = key.as_accessible_proxy(&self.bus).await else {
                break;
            };
            let Ok(parent) = proxy.parent().await else {
                break;
            };
            key = parent;
        }
        false
    }
}

fn completed(result: atspi::zbus::Result<bool>) -> Result<Option<Bounds>, FileError> {
    match result {
        Ok(true) => Ok(None),
        Ok(false) | Err(_) => Err(FileError::UiActionFailed),
    }
}

/// Probe only focus and roles, regardless of the opt-in. Never turn on the accessibility bridge here.
pub(super) async fn check_focused_password() -> Result<(), FileError> {
    let password = timeout(Duration::from_secs(2), async {
        let Ok(connection) = connect().await else {
            return false;
        };
        let bus = connection.connection();
        let scoped = async {
            let window = windows::locate(None).await.ok()?;
            window_root(&connection, &window).await
        };
        let roots = match timeout(Duration::from_millis(650), scoped).await {
            Ok(Some(root)) => vec![root],
            _ => apps(&connection).await.unwrap_or_default(),
        };
        focused_password(bus, roots).await
    })
    .await
    .unwrap_or(false);
    if password {
        return Err(FileError::PasswordEntry);
    }
    Ok(())
}

/// Whether the focused control holds a secret, by role, label or masked content.
async fn secret_focus(bus: &Connection, key: &ObjectRefOwned) -> bool {
    let inspect = async {
        let proxy = key.as_accessible_proxy(bus).await.ok()?;
        let (role, states, name, proxies) = tokio::join!(
            proxy.get_role(),
            proxy.get_state(),
            proxy.name(),
            proxy.proxies()
        );
        let text = match &proxies {
            Ok(proxies) => value(proxies).await.unwrap_or_default(),
            Err(_) => String::new(),
        };
        let editable = states.is_ok_and(|states| states.contains(State::Editable));
        Some(tree::is_secret_field(
            role.ok()?,
            editable,
            &name.unwrap_or_default(),
            &text,
        ))
    };
    timeout(Duration::from_millis(200), inspect).await == Ok(Some(true))
}

async fn focused_password(bus: &Connection, roots: Vec<ObjectRefOwned>) -> bool {
    let mut queue = VecDeque::new();
    for root in roots.into_iter().take(100) {
        let matches = async {
            let proxy = root.as_accessible_proxy(bus).await.ok()?;
            let collection = proxy.proxies().await.ok()?.collection().await.ok()?;
            let rule = ObjectMatchRule::builder()
                .states([State::Focused], MatchType::All)
                .build();
            let items = collection
                .get_matches(rule, SortOrder::Canonical, 1, true)
                .await
                .ok()?;
            items.into_iter().next()
        };
        match timeout(Duration::from_millis(80), matches).await {
            Ok(Some(focused)) => {
                if secret_focus(bus, &focused).await {
                    return true;
                }
            }
            _ => queue.push_back((root, 0)),
        }
    }
    let mut seen = HashSet::new();
    while let Some((key, depth)) = queue.pop_front() {
        if seen.len() >= tree::MAX_NODES {
            break;
        }
        if key.is_null() || !seen.insert(key.clone()) {
            continue;
        }
        let inspect = async {
            let proxy = key.as_accessible_proxy(bus).await.ok()?;
            let focused = proxy
                .get_state()
                .await
                .is_ok_and(|states| states.contains(State::Focused));
            let children = if !focused && depth < tree::MAX_DEPTH {
                proxy.get_children().await.unwrap_or_default()
            } else {
                Vec::new()
            };
            Some((focused, children))
        };
        if let Ok(Some((focused, children))) = timeout(Duration::from_millis(80), inspect).await {
            if focused {
                // Only one control holds keyboard focus.
                return secret_focus(bus, &key).await;
            }
            let room = tree::MAX_NODES.saturating_sub(queue.len() + seen.len());
            queue.extend(
                children
                    .into_iter()
                    .take(room)
                    .map(|child| (child, depth + 1)),
            );
        }
    }
    false
}
