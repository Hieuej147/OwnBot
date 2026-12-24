mod commands;
mod computer;
mod config;
#[cfg(target_os = "linux")]
mod desktop_entry;
mod downloads;
mod events;
mod file_tools;
mod files;
mod http;
mod keystore;
mod links;
mod notify;
mod origin;
mod pairing;
mod patch;
mod screen;
mod system_info;
mod tray;
mod ui;
mod updates;
mod window;
mod windows;

use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex,
};

use config::ConfigFile;
use reqwest::Url;
use tauri::{AppHandle, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use tokio::sync::Notify;

struct Desktop {
    config: ConfigFile,
    http: http::Client,
    keys: keystore::SecretService,
    downloads: downloads::DownloadDir,
    check_updates: Notify,
    start_sign_in: Notify,
    server_configured: Notify,
    switch_server: Notify,
    resume_session: Notify,
    sign_out: Notify,
    computer_revoked: Notify,
    computer: computer::Computer,
    commands: commands::Commands,
    screen: screen::Screen,
    quit_pairing: Notify,
    return_route: Mutex<Option<pairing::ReturnRoute>>,
    handoff_navigation: Mutex<Option<Url>>,
    local_navigation: AtomicBool,
    about: AtomicBool,
    load_attempt: AtomicU64,
    pending_web_load: AtomicBool,
    prepared_navigation: Mutex<Option<(Url, tokio::time::Instant)>>,
    session_status: Mutex<(pairing::Phase, &'static str)>,
    update_status: Mutex<&'static str>,
    update: Mutex<Option<updates::Update>>,
    pending_link: Mutex<Option<String>>,
    save_server: Mutex<()>,
}

impl Desktop {
    fn server(&self) -> Option<Url> {
        self.config
            .get()
            .server_origin
            .as_deref()
            .and_then(origin::normalize)
    }

    fn session(&self, app: &AppHandle, phase: pairing::Phase, status: &'static str) {
        *self.session_status.lock().unwrap() = (phase, status);
        window::changed(app);
    }

    fn phase(&self) -> pairing::Phase {
        self.session_status.lock().unwrap().0
    }

    fn renew_session(&self, app: &AppHandle) {
        let mut status = self.session_status.lock().unwrap();
        if status.0 == pairing::Phase::Open {
            *status = (pairing::Phase::Loading, "Restoring your session…");
            drop(status);
            self.load_attempt.fetch_add(1, Ordering::AcqRel);
            self.pending_web_load.store(false, Ordering::Release);
            window::show_local(app);
            window::changed(app);
            self.resume_session.notify_one();
        }
    }
}

fn open_links(app: &AppHandle, urls: Vec<Url>) {
    let state = app.state::<Desktop>();
    for url in &urls {
        if pairing::accept_return(&mut state.return_route.lock().unwrap(), url) {
            window::show(app);
        }
    }
    if let Some(id) = urls.iter().find_map(links::thread) {
        window::show_path(app, &format!("/c/{id}"));
    }
}

pub fn run() {
    // ring is the only provider in the tree; rustls marks it deprecated because it lacks post-quantum key exchange.
    #[allow(deprecated)]
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("could not install the desktop TLS provider");
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !args.iter().skip(1).any(|arg| arg.starts_with("ownbot:")) {
                window::show(app);
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            ui::desktop_details,
            ui::check_server,
            ui::save_server,
            ui::open_server,
            ui::retry_load,
            ui::change_server,
            ui::close_about,
            ui::open_release,
            ui::start_sign_in,
            ui::cancel_sign_in,
            ui::set_update_checks,
            commands::command_details,
            commands::command_decide,
        ])
        .setup(|app| {
            let handle = app.handle();
            let path = app.path().app_config_dir()?.join("config.json");
            app.manage(Desktop {
                config: ConfigFile::load(path),
                http: http::Client::new()?,
                keys: keystore::SecretService::default(),
                downloads: downloads::DownloadDir::new(handle)?,
                check_updates: Notify::new(),
                start_sign_in: Notify::new(),
                server_configured: Notify::new(),
                switch_server: Notify::new(),
                resume_session: Notify::new(),
                sign_out: Notify::new(),
                computer_revoked: Notify::new(),
                computer: computer::Computer::default(),
                commands: commands::Commands::default(),
                screen: screen::Screen::default(),
                quit_pairing: Notify::new(),
                return_route: Mutex::new(None),
                handoff_navigation: Mutex::new(None),
                local_navigation: AtomicBool::new(false),
                about: AtomicBool::new(false),
                load_attempt: AtomicU64::new(0),
                pending_web_load: AtomicBool::new(false),
                prepared_navigation: Mutex::new(None),
                session_status: Mutex::new((
                    pairing::Phase::SignIn,
                    "Sign in to OwnBot in your browser.",
                )),
                update_status: Mutex::new("Waiting to check for updates."),
                update: Mutex::new(None),
                pending_link: Mutex::new(None),
                save_server: Mutex::new(()),
            });
            let shortcut_available = handle
                .plugin(tauri_plugin_global_shortcut::Builder::new().build())
                .is_ok();
            tray::setup(handle, shortcut_available)?;
            notify::setup(handle);
            #[cfg(target_os = "linux")]
            if let (Ok(data), Some(exe)) = (handle.path().data_dir(), desktop_entry::executable()) {
                // The taskbar icon is cosmetic; a read-only home must not stop the app.
                let _ = desktop_entry::ensure(&data, &exe);
            }
            let state = app.state::<Desktop>();
            if state.server().is_some() {
                state.session(
                    handle,
                    pairing::Phase::Loading,
                    "Connecting to your server…",
                );
            }
            window::create(handle)?;
            tauri::async_runtime::spawn(pairing::run(handle.clone()));
            tauri::async_runtime::spawn(updates::run(handle.clone()));

            let listener = handle.clone();
            app.deep_link()
                .on_open_url(move |event| open_links(&listener, event.urls()));
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                open_links(handle, urls);
            }
            #[cfg(target_os = "linux")]
            if cfg!(debug_assertions) || app.env().appimage.is_some() {
                let handle = handle.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = handle.deep_link().register_all();
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run the OwnBot desktop app");
}
