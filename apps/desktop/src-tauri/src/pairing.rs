use std::time::Duration;

use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::{sync::oneshot, task::JoinHandle, time::Instant};

use crate::{
    http::{Error, HttpClient, Request},
    keystore::KeyStore,
    links, window, Desktop,
};

const TIMEOUT: Duration = Duration::from_secs(5 * 60);
const APPROVAL_PAGE: &str = "/mobile-sign-in";
const DEVICE_ENDPOINT: &str = "/api/me/devices/current";
pub(crate) const HANDOFF: &str = "/api/desktop-session";
pub(crate) const EXPIRED: &str = "/api/desktop-session/expired";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Flow {
    flow_id: String,
    verifier: String,
}

impl Flow {
    fn page(&self, endpoint: &Url) -> Url {
        let mut url = endpoint.join(APPROVAL_PAGE).unwrap();
        url.set_fragment(Some(&format!("flow={}", self.flow_id)));
        url
    }
}

pub(crate) struct ReturnRoute {
    flow_id: String,
    deadline: Instant,
    send: oneshot::Sender<String>,
}

pub(crate) fn accept_return(pending: &mut Option<ReturnRoute>, url: &Url) -> bool {
    let Some(code) = links::sign_in_code(url) else {
        return false;
    };
    if pending.as_ref().is_some_and(|route| {
        Instant::now() < route.deadline
            && code
                .split_once('.')
                .is_some_and(|(id, _)| id == route.flow_id)
    }) {
        return pending.take().unwrap().send.send(code).is_ok();
    }
    false
}

async fn post(
    http: &dyn HttpClient,
    endpoint: &Url,
    action: &str,
    body: serde_json::Value,
) -> Result<crate::http::Body, Error> {
    let mut request = Request::get(
        endpoint
            .join(&format!("/api/device-sign-in/{action}"))
            .unwrap(),
    );
    request.method = Method::POST;
    request.json = Some(body);
    http.send(request).await
}

async fn begin(http: &dyn HttpClient, endpoint: &Url, name: &str) -> Result<Flow, Error> {
    let flow: Flow = post(http, endpoint, "begin", json!({ "name": name }))
        .await?
        .json()
        .await?;
    if !links::uuid(&flow.flow_id) || !links::token(&flow.verifier) {
        return Err(Error::Failed);
    }
    Ok(flow)
}

fn valid_key(key: &str) -> bool {
    key.strip_prefix("obd_").is_some_and(links::token)
}

async fn revoke(http: &dyn HttpClient, endpoint: &Url, key: &str) -> Result<(), Error> {
    let mut request = Request::get(endpoint.join(DEVICE_ENDPOINT).unwrap());
    request.method = Method::DELETE;
    request.key = Some(key);
    match http.send(request).await {
        Ok(_) | Err(Error::Unauthorized) => Ok(()),
        Err(err) => Err(err),
    }
}

async fn exchange(
    http: &dyn HttpClient,
    keys: &impl KeyStore,
    endpoint: &Url,
    flow: &Flow,
    code: &str,
) -> Result<String, Error> {
    #[derive(Deserialize)]
    struct Device {
        key: String,
    }
    let device: Device = post(
        http,
        endpoint,
        "exchange",
        json!({ "code": code, "verifier": flow.verifier }),
    )
    .await?
    .json()
    .await?;
    if !valid_key(&device.key) {
        return Err(Error::Failed);
    }
    if keys.put(endpoint, &device.key).await.is_err() {
        let _ = revoke(http, endpoint, &device.key).await;
        return Err(Error::Failed);
    }
    Ok(device.key)
}

pub(crate) fn device_name() -> String {
    let host = std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default();
    let host: String = host
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .scan(0, |size, c| {
            *size += c.len_utf16();
            (*size <= 62).then_some(c)
        })
        .collect();
    format!(
        "OwnBot desktop ({})",
        if host.is_empty() { "Linux" } else { &host }
    )
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    SignIn,
    Waiting,
    Working,
    Paired,
    Loading,
    Ready,
    Open,
    SignedOut,
    Failed,
    Offline,
    UpdateRequired,
    Switching,
}

impl Phase {
    pub fn can_start(self) -> bool {
        matches!(self, Self::SignIn | Self::SignedOut | Self::Failed)
    }
}

enum Decision {
    Return(String),
    Cancel,
    Timeout,
    SignOut,
    Quit,
}

async fn wait_for_return(
    returned: oneshot::Receiver<String>,
    deadline: Instant,
    quit: &tokio::sync::Notify,
    sign_out: &tokio::sync::Notify,
) -> Decision {
    tokio::select! {
        biased;
        _ = quit.notified() => Decision::Quit,
        _ = sign_out.notified() => Decision::SignOut,
        _ = tokio::time::sleep_until(deadline) => Decision::Timeout,
        code = returned => code.map_or(Decision::Cancel, Decision::Return),
    }
}

async fn pair(app: &AppHandle, endpoint: &Url, state: &Desktop) -> Result<String, Decision> {
    let flow = match begin(&state.http, endpoint, &device_name()).await {
        Ok(flow) => flow,
        Err(error) => {
            show_http_failure(app, error);
            return Err(Decision::Cancel);
        }
    };
    let deadline = Instant::now() + TIMEOUT;
    let (send, receive) = oneshot::channel();
    *state.return_route.lock().unwrap() = Some(ReturnRoute {
        flow_id: flow.flow_id.clone(),
        deadline,
        send,
    });
    let opened = app
        .opener()
        .open_url(flow.page(endpoint).as_str(), None::<&str>)
        .is_ok();
    let decision = if opened {
        state.session(app, Phase::Waiting, "Finish signing in in your browser");
        wait_for_return(receive, deadline, &state.quit_pairing, &state.sign_out).await
    } else {
        Decision::Cancel
    };
    state.return_route.lock().unwrap().take();
    if let Decision::Return(code) = &decision {
        state.session(app, Phase::Working, "Finishing sign-in…");
        match exchange(&state.http, &state.keys, endpoint, &flow, code).await {
            Ok(key) => return Ok(key),
            Err(error) => show_http_failure(app, error),
        }
        let _ = post(&state.http, endpoint, "cancel", json!(flow)).await;
        return Err(decision);
    }
    let (phase, status) = pairing_outcome(&decision, opened);
    state.session(app, phase, status);
    let _ = post(&state.http, endpoint, "cancel", json!(flow)).await;
    Err(decision)
}

fn pairing_outcome(decision: &Decision, opened: bool) -> (Phase, &'static str) {
    if !opened {
        return (Phase::Failed, "Could not open your system browser.");
    }
    match decision {
        Decision::Timeout => (Phase::Failed, "Sign-in timed out. Try again."),
        Decision::Return(_) => (Phase::Failed, "Could not finish sign-in. Try again."),
        _ => (Phase::SignIn, "Sign-in canceled."),
    }
}

enum Handoff {
    Navigate(Url),
    SignIn { removed: bool },
    Failed(Error),
}

async fn handoff(
    http: &dyn HttpClient,
    keys: &impl KeyStore,
    endpoint: &Url,
    key: &str,
) -> Handoff {
    #[derive(Deserialize)]
    struct Code {
        code: String,
    }
    let mut request = Request::get(endpoint.join("/api/me/devices/web-session").unwrap());
    request.method = Method::POST;
    request.key = Some(key);
    match http.send(request).await {
        Ok(body) => match body.json::<Code>().await {
            Ok(code) if links::token(&code.code) => {
                let mut url = endpoint.join(HANDOFF).unwrap();
                url.query_pairs_mut().append_pair("code", &code.code);
                Handoff::Navigate(url)
            }
            Ok(_) | Err(Error::InvalidResponse) => Handoff::Failed(Error::Missing),
            Err(error) => Handoff::Failed(error),
        },
        Err(Error::Unauthorized) => Handoff::SignIn {
            removed: keys.delete(endpoint).await.is_ok(),
        },
        Err(error) => Handoff::Failed(error),
    }
}

pub(crate) fn show_http_failure(app: &AppHandle, error: Error) {
    match error {
        Error::Missing | Error::MethodNotAllowed => window::update_required(app),
        Error::Unauthorized => {
            show_sign_in(app, Phase::SignIn, "Sign in to OwnBot in your browser.")
        }
        Error::Failed | Error::InvalidResponse => window::offline(app),
    }
}

pub(crate) async fn check_handoff_route(
    http: &dyn HttpClient,
    endpoint: &Url,
) -> Result<(), Error> {
    let mut request = Request::get(endpoint.join(HANDOFF).unwrap());
    request.method = Method::HEAD;
    match http.send(request).await {
        Err(Error::MethodNotAllowed) => Ok(()),
        Ok(_) => Err(Error::Missing),
        Err(error) => Err(error),
    }
}

fn show_sign_in(app: &AppHandle, phase: Phase, message: &'static str) {
    app.state::<Desktop>().session(app, phase, message);
    window::show_local(app);
}

fn clear_browser(app: &AppHandle) -> bool {
    window::main(app).is_some_and(|view| view.clear_all_browsing_data().is_ok())
}

fn rejected_key(app: &AppHandle, removed: bool) {
    crate::computer::stop(app, true);
    clear_browser(app);
    crate::tray::unread(app, 0);
    if removed {
        show_sign_in(app, Phase::SignIn, "Sign in to OwnBot in your browser.");
    } else {
        show_sign_in(
            app,
            Phase::Failed,
            "Could not remove the device key from Secret Service. Try again.",
        );
    }
}

async fn sign_out(
    http: &dyn HttpClient,
    keys: &impl KeyStore,
    endpoint: &Url,
    key: Option<&str>,
) -> bool {
    let revoked = match key {
        Some(key) => revoke(http, endpoint, key).await.is_ok(),
        None => true,
    };
    let removed = keys.delete(endpoint).await.is_ok();
    revoked && removed
}

async fn end_session(app: &AppHandle, state: &Desktop, endpoint: &Url, key: Option<&str>) {
    crate::computer::stop(app, true);
    state.session(app, Phase::Working, "Signing out…");
    state.prepared_navigation.lock().unwrap().take();
    state
        .about
        .store(false, std::sync::atomic::Ordering::Release);
    state.handoff_navigation.lock().unwrap().take();
    state.pending_link.lock().unwrap().take();
    let signed_out = sign_out(&state.http, &state.keys, endpoint, key).await;
    let cleared = clear_browser(app);
    crate::tray::unread(app, 0);
    show_sign_in(
        app,
        Phase::SignedOut,
        if signed_out && cleared {
            "Signed out."
        } else {
            "Sign-out cleanup could not be completed. Check your connection and Secret Service."
        },
    );
    window::show(app);
}

pub(crate) async fn single_user(http: &dyn HttpClient, endpoint: &Url) -> Result<bool, Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Capability {
        #[serde(default)]
        web_session: bool,
        #[serde(default)]
        computers: bool,
    }
    #[derive(Deserialize)]
    struct Config {
        mode: String,
        desktop: Option<Capability>,
    }
    let config: Config = http
        .send(Request::get(endpoint.join("/api/auth-config").unwrap()))
        .await?
        .json()
        .await
        .map_err(|error| {
            if error == Error::InvalidResponse {
                Error::Missing
            } else {
                error
            }
        })?;
    if !config
        .desktop
        .is_some_and(|desktop| desktop.web_session && desktop.computers)
    {
        return Err(Error::Missing);
    }
    Ok(config.mode == "single_user")
}

pub(crate) async fn check_connection(http: &dyn HttpClient, endpoint: &Url) -> Result<bool, Error> {
    let single = single_user(http, endpoint).await?;
    #[derive(Deserialize)]
    struct Health {
        status: String,
        db: String,
    }
    let health: Health = http
        .send(Request::get(endpoint.join("/health").unwrap()))
        .await
        .map_err(|error| {
            if error == Error::Missing {
                Error::Failed
            } else {
                error
            }
        })?
        .json()
        .await?;
    if health.status != "ok" || health.db != "ok" {
        return Err(Error::Failed);
    }
    Ok(single)
}

async fn watch_feed(run: impl std::future::Future<Output = ()>, revoked: &tokio::sync::Notify) {
    run.await;
    revoked.notify_one();
}

fn stop_feed(feed: &mut Option<JoinHandle<()>>) {
    if let Some(feed) = feed.take() {
        feed.abort();
    }
}

pub(crate) async fn run(app: AppHandle) {
    let state = app.state::<Desktop>();
    loop {
        if let Some(endpoint) = state.server() {
            if !run_server(&app, &state, endpoint).await {
                break;
            }
        } else {
            tokio::select! {
                biased;
                _ = state.quit_pairing.notified() => break,
                _ = state.server_configured.notified() => {}
            }
        }
    }
    crate::computer::stop(&app, false);
    state.commands.drain().await;
    crate::screen::drain(&app).await;
    crate::screen::restore_app_controls_at_exit(&app).await;
    state.downloads.cleanup();
    app.exit(0);
}

// True when the configuration was cleared and the app should wait for a new server.
async fn run_server(app: &AppHandle, state: &Desktop, endpoint: Url) -> bool {
    let mut feed: Option<JoinHandle<()>> = None;
    let mut key = None;
    let mut keyring_unavailable = false;
    let mut load = !matches!(state.phase(), Phase::UpdateRequired | Phase::Offline);
    loop {
        if load {
            state.session(app, Phase::Loading, "Connecting to your server…");
            let config = check_connection(&state.http, &endpoint).await;
            if let Err(error) = config {
                if error == Error::Unauthorized {
                    stop_feed(&mut feed);
                    key = None;
                    rejected_key(app, state.keys.delete(&endpoint).await.is_ok());
                } else {
                    show_http_failure(app, error);
                }
            } else {
                if key.is_none() {
                    match state.keys.get(&endpoint).await {
                        Ok(saved) => {
                            key = saved.filter(|key| valid_key(key));
                            keyring_unavailable = false;
                        }
                        Err(_) => keyring_unavailable = true,
                    }
                }
                if let Some(saved) = key.as_deref() {
                    let outcome = match check_handoff_route(&state.http, &endpoint).await {
                        Ok(()) => handoff(&state.http, &state.keys, &endpoint, saved).await,
                        Err(Error::Unauthorized) => Handoff::SignIn {
                            removed: state.keys.delete(&endpoint).await.is_ok(),
                        },
                        Err(error) => Handoff::Failed(error),
                    };
                    match outcome {
                        Handoff::Navigate(url) => {
                            crate::computer::signed_in(app, endpoint.clone(), saved.to_owned());
                            window::ready(app, url);
                            if feed.is_none() {
                                let app = app.clone();
                                let endpoint = endpoint.clone();
                                let key = saved.to_owned();
                                feed = Some(tokio::spawn(async move {
                                    let state = app.state::<Desktop>();
                                    watch_feed(
                                        crate::events::run(&app, &endpoint, &key),
                                        &state.computer_revoked,
                                    )
                                    .await
                                }));
                            }
                        }
                        Handoff::SignIn { removed } => {
                            stop_feed(&mut feed);
                            key = None;
                            rejected_key(app, removed);
                        }
                        Handoff::Failed(error) => show_http_failure(app, error),
                    }
                } else {
                    match config {
                        Ok(true) => window::ready(app, endpoint.clone()),
                        Ok(false) if keyring_unavailable => {
                            show_sign_in(app, Phase::Failed, "Unlock Secret Service to continue.");
                        }
                        Ok(false) => {
                            show_sign_in(app, Phase::SignIn, "Sign in to OwnBot in your browser.");
                        }
                        Err(_) => window::offline(app),
                    }
                }
            }
        }
        load = tokio::select! {
            biased;
            _ = state.quit_pairing.notified() => break,
            _ = state.switch_server.notified() => {
                stop_feed(&mut feed);
                crate::computer::stop(app, true);
                state.prepared_navigation.lock().unwrap().take();
                state.handoff_navigation.lock().unwrap().take();
                state.pending_link.lock().unwrap().take();
                crate::tray::unread(app, 0);
                let cleared = clear_browser(app);
                let removed = state.keys.delete(&endpoint).await.is_ok();
                if !cleared || (!removed && key.is_some()) {
                    window::offline_with(app, "Could not clear the previous server’s session. Try again.");
                    false
                } else if state.config.change(|config| config.server_origin = None).is_err() {
                    key = None;
                    window::offline_with(app, "Could not save the desktop configuration.");
                    false
                } else {
                    state.session(app, Phase::SignIn, "Choose an OwnBot server.");
                    return true;
                }
            }
            _ = state.computer_revoked.notified() => {
                stop_feed(&mut feed);
                key = None;
                rejected_key(app, state.keys.delete(&endpoint).await.is_ok());
                false
            }
            _ = state.sign_out.notified() => {
                stop_feed(&mut feed);
                let saved = state.keys.get(&endpoint).await;
                let saved_key = saved.as_ref().ok().and_then(|key| key.as_deref()).filter(|key| valid_key(key));
                end_session(app, state, &endpoint, key.take().as_deref().or(saved_key)).await;
                false
            }
            _ = async {
                match &mut feed {
                    Some(task) => { let _ = task.await; }
                    None => std::future::pending().await,
                }
            } => {
                feed = None;
                key = None;
                rejected_key(app, state.keys.delete(&endpoint).await.is_ok());
                false
            }
            _ = state.resume_session.notified() => state.phase() == Phase::Loading,
            _ = state.start_sign_in.notified() => {
                if !state.phase().can_start() {
                    false
                } else if key.is_some() || keyring_unavailable {
                    true
                } else {
                    state.session(app, Phase::Working, "Starting sign-in…");
                    match single_user(&state.http, &endpoint).await {
                        Ok(true) => {
                            state.session(app, Phase::Loading, "Connecting to your server…");
                            load = true;
                            continue;
                        }
                        Err(error) => {
                            show_http_failure(app, error);
                            load = false;
                            continue;
                        }
                        Ok(false) => {}
                    }
                    match pair(app, &endpoint, state).await {
                        Ok(saved) => {
                            key = Some(saved);
                            state.session(app, Phase::Paired, "Your device is signed in.");
                            // Leave the paired card on screen for the avatar's one-shot motion.
                            tokio::time::sleep(Duration::from_millis(1600)).await;
                            true
                        }
                        Err(Decision::Quit) => break,
                        Err(Decision::SignOut) => {
                            end_session(app, state, &endpoint, None).await;
                            false
                        }
                        Err(_) => false,
                    }
                }
            }
        };
    }
    stop_feed(&mut feed);
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::Body;
    use std::{collections::VecDeque, future::Future, pin::Pin, sync::Mutex};

    #[tokio::test]
    async fn rejected_feed_notifies_pairing() {
        let revoked = tokio::sync::Notify::new();
        watch_feed(std::future::ready(()), &revoked).await;
        tokio::select! {
            biased;
            _ = revoked.notified() => {}
            _ = std::future::ready(()) => panic!("missing revocation"),
        }
    }

    #[tokio::test]
    async fn aborting_feed_does_not_notify_pairing() {
        let revoked = std::sync::Arc::new(tokio::sync::Notify::new());
        let signal = revoked.clone();
        let (started, running) = oneshot::channel();
        let task = tokio::spawn(async move {
            let feed = async {
                started.send(()).unwrap();
                std::future::pending().await
            };
            watch_feed(feed, &signal).await;
        });
        running.await.unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        tokio::select! {
            biased;
            _ = revoked.notified() => panic!("unexpected revocation"),
            _ = std::future::ready(()) => {}
        }
    }

    const FLOW: &str = "22222222-2222-4222-8222-222222222222";
    const OTHER_FLOW: &str = "33333333-3333-4333-8333-333333333333";

    struct Expected {
        path: &'static str,
        method: Method,
        bearer: Option<String>,
        json: Option<serde_json::Value>,
        result: Result<Body, Error>,
    }

    struct Fake(Mutex<VecDeque<Expected>>);

    impl HttpClient for Fake {
        fn send<'a>(
            &'a self,
            request: Request<'a>,
        ) -> Pin<Box<dyn Future<Output = Result<Body, Error>> + Send + 'a>> {
            Box::pin(async move {
                let expected = self.0.lock().unwrap().pop_front().unwrap();
                assert_eq!(request.url.path(), expected.path);
                assert_eq!(request.method, expected.method);
                assert_eq!(request.key, expected.bearer.as_deref());
                assert_eq!(request.json, expected.json);
                expected.result
            })
        }
    }

    #[derive(Default)]
    struct Memory(Mutex<Option<String>>);

    impl KeyStore for Memory {
        async fn get(&self, _: &Url) -> Result<Option<String>, ()> {
            Ok(self.0.lock().unwrap().clone())
        }
        async fn put(&self, _: &Url, key: &str) -> Result<(), ()> {
            *self.0.lock().unwrap() = Some(key.into());
            Ok(())
        }
        async fn delete(&self, _: &Url) -> Result<(), ()> {
            self.0.lock().unwrap().take();
            Ok(())
        }
    }

    fn return_link(id: &str) -> Url {
        Url::parse(&format!(
            "ownbot://mobile-sign-in?code={id}.{}",
            "c".repeat(43)
        ))
        .unwrap()
    }

    #[tokio::test]
    async fn deep_link_requires_a_matching_pending_flow_and_is_accepted_once() {
        let url = return_link(FLOW);
        let mut pending = None;
        assert!(!accept_return(&mut pending, &url));
        let (send, receive) = oneshot::channel();
        pending = Some(ReturnRoute {
            flow_id: FLOW.into(),
            deadline: Instant::now() + TIMEOUT,
            send,
        });
        assert!(!accept_return(&mut pending, &return_link(OTHER_FLOW)));
        assert!(accept_return(&mut pending, &url));
        assert!(!accept_return(&mut pending, &url));
        assert_eq!(receive.await.unwrap(), links::sign_in_code(&url).unwrap());

        let (send, _receive) = oneshot::channel();
        pending = Some(ReturnRoute {
            flow_id: FLOW.into(),
            deadline: Instant::now(),
            send,
        });
        assert!(!accept_return(&mut pending, &url));
    }

    #[test]
    fn shows_cancellation_and_pairing_failures_in_separate_phases() {
        assert!(pairing_outcome(&Decision::Cancel, true).0 == Phase::SignIn);
        assert!(pairing_outcome(&Decision::Cancel, false).0 == Phase::Failed);
        assert!(pairing_outcome(&Decision::Timeout, true).0 == Phase::Failed);
        assert!(pairing_outcome(&Decision::Return(String::new()), true).0 == Phase::Failed);
    }

    #[tokio::test]
    async fn waiting_distinguishes_local_cancel_from_timeout() {
        let quit = tokio::sync::Notify::new();
        let sign_out = tokio::sync::Notify::new();
        let (_send, receive) = oneshot::channel();
        let expired = wait_for_return(receive, Instant::now(), &quit, &sign_out).await;
        assert!(matches!(expired, Decision::Timeout));

        let (send, receive) = oneshot::channel();
        drop(send);
        let cancelled = wait_for_return(receive, Instant::now() + TIMEOUT, &quit, &sign_out).await;
        assert!(matches!(cancelled, Decision::Cancel));
    }

    #[tokio::test]
    async fn browser_approval_exchanges_the_verifier_and_hands_off_to_the_server() {
        let endpoint = Url::parse("https://example.test").unwrap();
        let key = format!("obd_{}", "k".repeat(43));
        let code = links::sign_in_code(&return_link(FLOW)).unwrap();
        let web_code = "w".repeat(43);
        let fake = Fake(Mutex::new(VecDeque::from([
            Expected {
                path: "/api/device-sign-in/begin",
                method: Method::POST,
                bearer: None,
                json: Some(json!({"name": "Test desktop"})),
                result: Ok(Body::Fake(
                    json!({"flowId": FLOW, "verifier": "v".repeat(43)}),
                )),
            },
            Expected {
                path: "/api/device-sign-in/exchange",
                method: Method::POST,
                bearer: None,
                json: Some(json!({"code": code, "verifier": "v".repeat(43)})),
                result: Ok(Body::Fake(json!({"key": key}))),
            },
            Expected {
                path: "/api/me/devices/web-session",
                method: Method::POST,
                bearer: Some(key.clone()),
                json: None,
                result: Ok(Body::Fake(json!({"code": web_code}))),
            },
        ])));
        let keys = Memory::default();
        let flow = begin(&fake, &endpoint, "Test desktop").await.ok().unwrap();
        assert_eq!(flow.page(&endpoint).path(), "/mobile-sign-in");
        assert_eq!(
            flow.page(&endpoint).fragment(),
            Some("flow=22222222-2222-4222-8222-222222222222")
        );
        let saved = exchange(&fake, &keys, &endpoint, &flow, &code)
            .await
            .ok()
            .unwrap();
        assert_eq!(
            keys.get(&endpoint).await.unwrap().as_deref(),
            Some(key.as_str())
        );
        let Handoff::Navigate(url) = handoff(&fake, &keys, &endpoint, &saved).await else {
            panic!("expected web session navigation");
        };
        assert_eq!(
            url.as_str(),
            format!("https://example.test/api/desktop-session?code={web_code}")
        );
        assert!(fake.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn handoff_401_drops_the_key_and_requests_the_local_sign_in_page() {
        let endpoint = Url::parse("https://example.test").unwrap();
        let key = format!("obd_{}", "k".repeat(43));
        let keys = Memory::default();
        keys.put(&endpoint, &key).await.unwrap();
        let fake = Fake(Mutex::new(VecDeque::from([Expected {
            path: "/api/me/devices/web-session",
            method: Method::POST,
            bearer: Some(key.clone()),
            json: None,
            result: Err(Error::Unauthorized),
        }])));
        assert!(matches!(
            handoff(&fake, &keys, &endpoint, &key).await,
            Handoff::SignIn { removed: true }
        ));
        assert!(keys.get(&endpoint).await.unwrap().is_none());
        assert!(fake.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn missing_desktop_capability_and_missing_route_are_distinct_from_offline() {
        let endpoint = Url::parse("https://example.test").unwrap();
        for (result, expected) in [
            (
                Ok(Body::Fake(json!({"mode": "providers"}))),
                Err(Error::Missing),
            ),
            (
                Ok(Body::Fake(
                    json!({"mode": "single_user", "desktop": {"webSession": true, "computers": true}}),
                )),
                Ok(true),
            ),
            (Err(Error::Missing), Err(Error::Missing)),
            (Err(Error::Unauthorized), Err(Error::Unauthorized)),
            (Err(Error::Failed), Err(Error::Failed)),
        ] {
            let fake = Fake(Mutex::new(VecDeque::from([Expected {
                path: "/api/auth-config",
                method: Method::GET,
                bearer: None,
                json: None,
                result,
            }])));
            assert_eq!(single_user(&fake, &endpoint).await, expected);
        }
        for (result, expected) in [
            (Err(Error::MethodNotAllowed), Ok(())),
            (Err(Error::Missing), Err(Error::Missing)),
            (Ok(Body::Fake(json!(null))), Err(Error::Missing)),
            (Err(Error::Unauthorized), Err(Error::Unauthorized)),
            (Err(Error::Failed), Err(Error::Failed)),
        ] {
            let fake = Fake(Mutex::new(VecDeque::from([Expected {
                path: HANDOFF,
                method: Method::HEAD,
                bearer: None,
                json: None,
                result,
            }])));
            assert_eq!(check_handoff_route(&fake, &endpoint).await, expected);
        }
        for error in [Error::Missing, Error::Failed] {
            let key = format!("obd_{}", "k".repeat(43));
            let keys = Memory::default();
            keys.put(&endpoint, &key).await.unwrap();
            let fake = Fake(Mutex::new(VecDeque::from([Expected {
                path: "/api/me/devices/web-session",
                method: Method::POST,
                bearer: Some(key.clone()),
                json: None,
                result: Err(error),
            }])));
            assert!(
                matches!(handoff(&fake, &keys, &endpoint, &key).await, Handoff::Failed(received) if received == error)
            );
            assert_eq!(keys.get(&endpoint).await.unwrap(), Some(key));
        }
    }

    #[tokio::test]
    async fn sign_out_revokes_the_device_and_clears_the_key() {
        let endpoint = Url::parse("https://example.test").unwrap();
        let key = format!("obd_{}", "k".repeat(43));
        let keys = Memory::default();
        keys.put(&endpoint, &key).await.unwrap();
        let fake = Fake(Mutex::new(VecDeque::from([Expected {
            path: DEVICE_ENDPOINT,
            method: Method::DELETE,
            bearer: Some(key.clone()),
            json: None,
            result: Ok(Body::Fake(json!(null))),
        }])));
        assert!(sign_out(&fake, &keys, &endpoint, Some(&key)).await);
        assert!(keys.get(&endpoint).await.unwrap().is_none());
        assert!(fake.0.lock().unwrap().is_empty());
    }
}
