use std::{sync::atomic::Ordering, time::Duration};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::{
    http::{HttpClient, Request},
    origin,
    pairing::Phase,
    updates::Update,
    window, Desktop,
};

fn local(view: &WebviewWindow) -> Result<(), &'static str> {
    if window::is_local_window(view) {
        Ok(())
    } else {
        Err("Open OwnBot settings to continue.")
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Details {
    server_origin: Option<String>,
    session_status: &'static str,
    phase: Phase,
    about: bool,
    visible: bool,
    version: &'static str,
    update_checks: bool,
    update_status: &'static str,
    update: Option<Update>,
}

#[tauri::command]
pub(crate) fn desktop_details(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<Details, &'static str> {
    local(&view)?;
    let config = state.config.get();
    let update = if config.update_checks {
        state.update.lock().unwrap().clone()
    } else {
        None
    };
    let (phase, session_status) = *state.session_status.lock().unwrap();
    Ok(Details {
        server_origin: config.server_origin,
        session_status,
        phase,
        about: state.about.load(Ordering::Acquire),
        visible: window::visible(&view),
        version: env!("CARGO_PKG_VERSION"),
        update_checks: config.update_checks,
        update_status: if config.update_checks {
            *state.update_status.lock().unwrap()
        } else {
            "Update checks are off."
        },
        update,
    })
}

async fn health(state: &Desktop, address: &str) -> Result<Url, &'static str> {
    let endpoint = origin::normalize(address)
        .ok_or("Enter an HTTPS address or a local HTTP development address.")?;
    #[derive(Deserialize)]
    struct Health {
        status: String,
        db: String,
    }
    let error = "OwnBot did not return a healthy response. Check the server address.";
    let result = state
        .http
        .send(Request::get(endpoint.join("/health").unwrap()))
        .await
        .map_err(|_| error)?
        .json::<Health>()
        .await
        .map_err(|_| error)?;
    if result.status == "ok" && result.db == "ok" {
        Ok(endpoint)
    } else {
        Err(error)
    }
}

#[tauri::command]
pub(crate) async fn check_server(
    view: WebviewWindow,
    state: State<'_, Desktop>,
    address: String,
) -> Result<String, &'static str> {
    local(&view)?;
    health(&state, &address)
        .await
        .map(|url| url.origin().ascii_serialization())
}

#[tauri::command]
pub(crate) async fn save_server(
    view: WebviewWindow,
    state: State<'_, Desktop>,
    address: String,
) -> Result<(), &'static str> {
    local(&view)?;
    let endpoint = health(&state, &address).await?;
    local(&view)?;
    {
        let _save = state.save_server.lock().unwrap();
        if state.server().is_some() || state.phase() == Phase::Switching {
            return Err("A server is already configured.");
        }
        state
            .config
            .change(|config| config.server_origin = Some(endpoint.origin().ascii_serialization()))
            .map_err(|_| "Could not save the desktop configuration.")?;
    }
    let app = view.app_handle();
    state.session(app, Phase::Loading, "Connecting to your server…");
    state.server_configured.notify_one();
    Ok(())
}

#[tauri::command]
pub(crate) fn open_server(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<(), &'static str> {
    local(&view)?;
    if state.about.load(Ordering::Acquire) || state.phase() != Phase::Ready {
        return Ok(());
    }
    let navigation = state.prepared_navigation.lock().unwrap().take();
    if let Some((url, prepared)) = navigation {
        let app = view.app_handle();
        if prepared.elapsed() >= Duration::from_secs(45) {
            state.session(app, Phase::Loading, "Reconnecting to your server…");
            state.resume_session.notify_one();
        } else {
            window::open_ready(app, url);
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn retry_load(
    view: WebviewWindow,
    state: State<'_, Desktop>,
    automatic: bool,
) -> Result<(), &'static str> {
    local(&view)?;
    if state.phase() == Phase::Offline
        && (!automatic || window::visible(&view))
        && !state.about.load(Ordering::Acquire)
    {
        state.session(
            view.app_handle(),
            Phase::Loading,
            "Reconnecting to your server…",
        );
        state.resume_session.notify_one();
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn change_server(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<(), &'static str> {
    local(&view)?;
    if state.phase() == Phase::Offline {
        state.session(
            view.app_handle(),
            Phase::Switching,
            "Clearing the previous server…",
        );
        state.switch_server.notify_one();
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn close_about(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<(), &'static str> {
    local(&view)?;
    state.about.store(false, Ordering::Release);
    let app = view.app_handle();
    state.renew_session(app);
    window::changed(app);
    Ok(())
}

#[tauri::command]
pub(crate) fn open_release(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<(), &'static str> {
    local(&view)?;
    let release = state.update.lock().unwrap().clone();
    let url = match release.filter(|_| state.config.get().update_checks) {
        Some(update) => update.url,
        None => format!("https://github.com/{}/releases", crate::config::REPOSITORY),
    };
    view.app_handle()
        .opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Could not open the release page.")
}

#[tauri::command]
pub(crate) fn start_sign_in(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<(), &'static str> {
    local(&view)?;
    if state.server().is_some() && state.phase().can_start() {
        state.start_sign_in.notify_one();
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn cancel_sign_in(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<(), &'static str> {
    local(&view)?;
    if state.return_route.lock().unwrap().take().is_none() {
        return Err("Sign-in has already ended.");
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn set_update_checks(
    view: WebviewWindow,
    state: State<'_, Desktop>,
    enabled: bool,
) -> Result<(), &'static str> {
    local(&view)?;
    state
        .config
        .change(|config| config.update_checks = enabled)
        .map_err(|_| "Could not save the desktop configuration.")?;
    if enabled {
        state.check_updates.notify_one();
    }
    window::changed(view.app_handle());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_phases_match_the_local_ui_contract() {
        for (phase, name) in [
            (Phase::SignIn, "signIn"),
            (Phase::Waiting, "waiting"),
            (Phase::Working, "working"),
            (Phase::Paired, "paired"),
            (Phase::Loading, "loading"),
            (Phase::Ready, "ready"),
            (Phase::Open, "open"),
            (Phase::SignedOut, "signedOut"),
            (Phase::Failed, "failed"),
            (Phase::Offline, "offline"),
            (Phase::Switching, "switching"),
        ] {
            assert_eq!(serde_json::to_value(phase).unwrap(), name);
        }
        assert!(Phase::Failed.can_start());
        assert!(!Phase::Offline.can_start());
        assert!(!Phase::Waiting.can_start());
    }
}
