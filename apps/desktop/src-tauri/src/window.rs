use std::{sync::atomic::Ordering, time::Duration};

use reqwest::Url;
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Emitter, EventTarget, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

use crate::{
    config::Bounds,
    downloads,
    http::{HttpClient, Request},
    origin::{self, Navigation},
    pairing::{self, Phase},
    Desktop,
};

const LABEL: &str = "main";
const LOCAL_ENTRY: &str = "desktop.html";
const LOCAL: &str = "tauri://localhost/desktop.html";

pub(crate) fn main(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(LABEL)
}

pub(crate) fn is_local(url: &Url) -> bool {
    url.as_str() == LOCAL
}

pub(crate) fn is_local_window(view: &WebviewWindow) -> bool {
    view.label() == LABEL && view.url().is_ok_and(|url| is_local(&url))
}

fn is_sign_in(url: &Url) -> bool {
    let path = url.path().trim_end_matches('/');
    matches!(path, "/sign-in" | "/api/auth/sign-in") || path.starts_with("/api/auth/sign-in/")
}

fn intercept_sign_in(server: &Url, current: Option<&Url>, target: &Url) -> bool {
    if origin::same_origin(server, target) {
        is_sign_in(target)
    } else {
        current.is_some_and(|url| origin::same_origin(server, url) && is_sign_in(url))
    }
}

fn decide(app: &AppHandle, target: &Url, popup: bool) -> bool {
    let state = app.state::<Desktop>();
    if is_local(target) {
        return state.local_navigation.swap(false, Ordering::AcqRel)
            || main(app).is_some_and(|view| is_local_window(&view));
    }
    if !popup && origin::frame_document(state.server().as_ref(), target) {
        return state.phase() == Phase::Open;
    }
    if let Some(server) = state.server() {
        if origin::same_origin(&server, target) {
            match target.path() {
                pairing::HANDOFF => {
                    let mut allowed = state.handoff_navigation.lock().unwrap();
                    return !popup && allowed.as_ref() == Some(target) && allowed.take().is_some();
                }
                pairing::EXPIRED => {
                    retry_handoff(app);
                    return false;
                }
                _ => {}
            }
        }
        let current = main(app).and_then(|view| view.url().ok());
        if intercept_sign_in(&server, current.as_ref(), target) {
            state.renew_session(app);
            return false;
        }
    }
    match origin::navigation(state.server().as_ref(), target) {
        Navigation::Allow => state.phase() == Phase::Open,
        Navigation::External => {
            let _ = app.opener().open_url(target.as_str(), None::<&str>);
            false
        }
        Navigation::Block => false,
    }
}

pub(crate) fn create(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<Desktop>();
    let url = WebviewUrl::App(LOCAL_ENTRY.into());
    state.local_navigation.store(true, Ordering::Release);
    let nav_app = app.clone();
    let popup_app = app.clone();
    let view = WebviewWindowBuilder::new(app, LABEL, url)
        .title("OwnBot")
        .min_inner_size(320.0, 240.0)
        .visible(false)
        .disable_drag_drop_handler()
        .initialization_script(
            "Object.defineProperty(window, '__OWNBOT_DESKTOP__', { value: true });",
        )
        .on_navigation(move |url| decide(&nav_app, url, false))
        .on_new_window(move |url, _| {
            if !is_local(&url) && decide(&popup_app, &url, true) {
                let app = popup_app.clone();
                let _ = popup_app.run_on_main_thread(move || {
                    navigate(&app, url);
                });
            }
            NewWindowResponse::Deny
        })
        .on_page_load(|view, event| {
            if event.event() != PageLoadEvent::Finished {
                return;
            }
            let app = view.app_handle();
            let state = app.state::<Desktop>();
            let Some(server) = state.server() else { return };
            if !origin::same_origin(&server, event.url()) || state.phase() != Phase::Open {
                return;
            }
            if event.url().path() == "/" && state.pending_web_load.swap(false, Ordering::AcqRel) {
                confirm_load(app, server);
            }
            match event.url().path() {
                pairing::HANDOFF => retry_handoff(app),
                "/" => {
                    let path = state.pending_link.lock().unwrap().take();
                    if let Some(path) = path {
                        show_path(app, &path);
                    }
                }
                _ => {}
            }
        })
        .on_download(downloads::handle)
        .build()?;
    let bounds = state.config.get().bounds;
    view.set_size(PhysicalSize::new(bounds.width, bounds.height))?;
    if let Some((x, y)) = bounds.position {
        let visible = view.available_monitors()?.iter().any(|monitor| {
            let pos = monitor.position();
            let size = monitor.size();
            i64::from(x) >= i64::from(pos.x)
                && i64::from(x) + 80 <= i64::from(pos.x) + i64::from(size.width)
                && i64::from(y) >= i64::from(pos.y)
                && i64::from(y) + 40 <= i64::from(pos.y) + i64::from(size.height)
        });
        if visible {
            let _ = view.set_position(PhysicalPosition::new(x, y));
        }
    }
    let closing = view.clone();
    view.on_window_event(move |event| {
        if matches!(event, WindowEvent::Focused(_) | WindowEvent::Resized(_)) {
            changed(closing.app_handle());
        }
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            remember(closing.app_handle());
            let _ = closing.hide();
            changed(closing.app_handle());
        }
    });
    view.show()
}

pub(crate) fn remember(app: &AppHandle) {
    let Some(view) = main(app) else { return };
    if view.is_minimized().unwrap_or(true) || view.is_maximized().unwrap_or(true) {
        return;
    }
    let Ok(size) = view.inner_size() else { return };
    let position = view.outer_position().ok().map(|pos| (pos.x, pos.y));
    let _ = app.state::<Desktop>().config.change(|config| {
        config.bounds = Bounds {
            width: size.width,
            height: size.height,
            position,
        }
    });
}

pub(crate) fn navigate(app: &AppHandle, url: Url) -> bool {
    main(app).is_some_and(|view| view.navigate(url).is_ok())
}

pub(crate) fn navigate_handoff(app: &AppHandle, url: Url) -> bool {
    let state = app.state::<Desktop>();
    *state.handoff_navigation.lock().unwrap() = Some(url.clone());
    if !navigate(app, url) {
        state.handoff_navigation.lock().unwrap().take();
        return false;
    }
    true
}

fn retry_handoff(app: &AppHandle) {
    let state = app.state::<Desktop>();
    if state.phase() != Phase::Open {
        return;
    }
    let Some(server) = state.server() else {
        return;
    };
    let attempt = state.load_attempt.load(Ordering::Acquire);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Desktop>();
        let result = pairing::check_handoff_route(&state.http, &server).await;
        if state.phase() == Phase::Open && state.load_attempt.load(Ordering::Acquire) == attempt {
            match result {
                Err(crate::http::Error::Unauthorized) => state.computer_revoked.notify_one(),
                Err(error) => pairing::show_http_failure(&app, error),
                Ok(()) => offline_with(&app, "Could not open your OwnBot session. Try again."),
            }
        }
    });
}

pub(crate) fn changed(app: &AppHandle) {
    if main(app).is_some_and(|view| is_local_window(&view)) {
        let _ = app.emit_to(EventTarget::webview_window(LABEL), "desktop-state", ());
    }
}

pub(crate) fn visible(view: &WebviewWindow) -> bool {
    view.is_visible().unwrap_or(false) && !view.is_minimized().unwrap_or(true)
}

pub(crate) fn ready(app: &AppHandle, url: Url) {
    let state = app.state::<Desktop>();
    *state.prepared_navigation.lock().unwrap() = Some((url, tokio::time::Instant::now()));
    state.session(app, Phase::Ready, "Opening OwnBot…");
}

pub(crate) fn open_ready(app: &AppHandle, url: Url) {
    let state = app.state::<Desktop>();
    let attempt = state.load_attempt.fetch_add(1, Ordering::AcqRel) + 1;
    state.pending_web_load.store(true, Ordering::Release);
    state.session(app, Phase::Open, "OwnBot is ready.");
    let navigated = if url.path() == pairing::HANDOFF {
        navigate_handoff(app, url)
    } else {
        navigate(app, url)
    };
    if !navigated {
        offline(app);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        let state = app.state::<Desktop>();
        if state.phase() == Phase::Open
            && state.load_attempt.load(Ordering::Acquire) == attempt
            && !state.about.load(Ordering::Acquire)
        {
            offline(&app);
        }
    });
}

fn confirm_load(app: &AppHandle, server: Url) {
    let attempt = app.state::<Desktop>().load_attempt.load(Ordering::Acquire);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Desktop>();
        // Tauri's page-load event does not carry an HTTP status. Verify the document
        // endpoint again in case reachability changed after the first native probe.
        let result = state.http.send(Request::get(server)).await;
        if state
            .load_attempt
            .compare_exchange(attempt, attempt + 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
            && state.phase() == Phase::Open
            && !state.about.load(Ordering::Acquire)
        {
            match result {
                Err(crate::http::Error::Unauthorized) => state.computer_revoked.notify_one(),
                Err(error) => pairing::show_http_failure(&app, error),
                Ok(_) => {}
            }
        }
    });
}

pub(crate) fn offline(app: &AppHandle) {
    offline_with(
        app,
        "OwnBot could not reach your server. Check your connection and try again.",
    );
}

pub(crate) fn offline_with(app: &AppHandle, message: &'static str) {
    local_failure(app, Phase::Offline, message);
}

pub(crate) fn update_required(app: &AppHandle) {
    local_failure(
        app,
        Phase::UpdateRequired,
        "Update the OwnBot server to use the desktop app.",
    );
}

fn local_failure(app: &AppHandle, phase: Phase, message: &'static str) {
    let state = app.state::<Desktop>();
    state.load_attempt.fetch_add(1, Ordering::AcqRel);
    state.pending_web_load.store(false, Ordering::Release);
    state.handoff_navigation.lock().unwrap().take();
    state.session(app, phase, message);
    show_local(app);
}

pub(crate) fn show(app: &AppHandle) {
    if let Some(view) = main(app) {
        let _ = view.show();
        let _ = view.unminimize();
        let _ = view.set_focus();
        changed(app);
    }
}

pub(crate) fn show_path(app: &AppHandle, path: &str) {
    let state = app.state::<Desktop>();
    if let Some(url) = state
        .server()
        .filter(|_| state.phase() == Phase::Open)
        .and_then(|server| server.join(path).ok())
    {
        state.about.store(false, Ordering::Release);
        navigate(app, url);
    } else {
        *state.pending_link.lock().unwrap() = Some(path.to_owned());
    }
    show(app);
}

pub(crate) fn show_local(app: &AppHandle) {
    let work = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = work.state::<Desktop>();
        if main(&work).is_some_and(|view| !is_local_window(&view)) {
            state.local_navigation.store(true, Ordering::Release);
            if !navigate(&work, Url::parse(LOCAL).unwrap()) {
                state.local_navigation.store(false, Ordering::Release);
            }
        }
    });
}

pub(crate) fn show_about(app: &AppHandle) {
    let state = app.state::<Desktop>();
    state.about.store(true, Ordering::Release);
    state.load_attempt.fetch_add(1, Ordering::AcqRel);
    state.pending_web_load.store(false, Ordering::Release);
    show_local(app);
    show(app);
}

pub(crate) fn is_viewing(app: &AppHandle, endpoint: &Url, thread: &str) -> bool {
    main(app).is_some_and(|view| {
        view.is_focused().unwrap_or(false)
            && view.is_visible().unwrap_or(false)
            && view.url().is_ok_and(|url| {
                origin::same_origin(endpoint, &url)
                    && url
                        .path()
                        .trim_end_matches('/')
                        .strip_prefix("/c/")
                        .is_some_and(|id| id.eq_ignore_ascii_case(thread))
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_bundled_desktop_document_counts_as_local() {
        assert!(is_local(&Url::parse(LOCAL).unwrap()));
        for url in [
            "https://ownbot.example.test/desktop.html",
            "tauri://localhost/",
            "tauri://localhost/desktop.html?remote=1",
            "tauri://localhost/index.html",
        ] {
            assert!(!is_local(&Url::parse(url).unwrap()));
        }
    }

    #[test]
    fn only_sign_in_and_its_off_origin_targets_request_a_handoff() {
        let host = Url::parse("https://ownbot.example.test").unwrap();
        let current = host.join("/c/new").unwrap();
        for path in [
            "/sign-in",
            "/api/auth/sign-in",
            "/api/auth/sign-in/social",
            "/api/auth/sign-in/oauth2",
        ] {
            let target = host.join(path).unwrap();
            assert!(intercept_sign_in(&host, Some(&current), &target));
            let provider = Url::parse("https://provider.example.test/authorize").unwrap();
            assert!(intercept_sign_in(&host, Some(&target), &provider));
            assert!(!intercept_sign_in(&host, Some(&current), &provider));
        }
        for path in [
            "/",
            "/c/new",
            "/sign-in-help",
            "/api/auth/sign-in-other",
            pairing::HANDOFF,
        ] {
            assert!(!intercept_sign_in(
                &host,
                Some(&current),
                &host.join(path).unwrap()
            ));
        }
    }
}
