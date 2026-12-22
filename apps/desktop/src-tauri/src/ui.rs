use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State, WebviewWindow};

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
        if state.server().is_some() {
            return Err("A server is already configured.");
        }
        state
            .config
            .change(|config| config.server_origin = Some(endpoint.origin().ascii_serialization()))
            .map_err(|_| "Could not save the desktop configuration.")?;
    }
    let app = view.app_handle();
    tauri::async_runtime::spawn(crate::pairing::run(app.clone(), endpoint));
    Ok(())
}

#[tauri::command]
pub(crate) fn open_server(
    view: WebviewWindow,
    state: State<'_, Desktop>,
) -> Result<(), &'static str> {
    local(&view)?;
    let endpoint = state.server().ok_or("Choose an OwnBot server first.")?;
    if state.phase() == Phase::Open && window::navigate(view.app_handle(), endpoint) {
        Ok(())
    } else {
        Err("Could not open the OwnBot window.")
    }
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
    state.return_route.lock().unwrap().take();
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
    Ok(())
}
