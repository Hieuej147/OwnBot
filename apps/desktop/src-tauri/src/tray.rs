use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::{window, Desktop};

const TRAY: &str = "ownbot";

struct TrayItems {
    unread: MenuItem<tauri::Wry>,
    autostart: CheckMenuItem<tauri::Wry>,
}

pub(crate) fn setup(app: &AppHandle, shortcut_available: bool) -> tauri::Result<()> {
    let state = app.state::<Desktop>();
    let config = state.config.get();
    let shortcut_registered = shortcut_available
        && app
            .global_shortcut()
            .on_shortcut(config.shortcut.as_str(), |app, _, event| {
                if event.state == ShortcutState::Pressed {
                    window::show_path(app, "/c/new");
                }
            })
            .is_ok();

    let start_at_login = app.autolaunch().is_enabled();
    if let Ok(enabled) = start_at_login.as_ref() {
        if *enabled != config.autostart {
            let _ = state.config.change(|config| config.autostart = *enabled);
        }
    }

    let unread = item(app, "unread", "Unread notifications (0)", false)?;
    let open = item(app, "open", "Open OwnBot", true)?;
    let quick_label = if shortcut_registered {
        format!("Quick ask ({})", config.shortcut)
    } else {
        "Quick ask (shortcut unavailable)".into()
    };
    let quick = item(app, "quick", &quick_label, true)?;
    let sign_out = item(app, "sign-out", "Sign out", true)?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start at login",
        start_at_login.is_ok(),
        start_at_login.unwrap_or(config.autostart),
        None::<&str>,
    )?;
    let updates = item(app, "updates", "Check for updates", true)?;
    let about = item(app, "about", "About OwnBot", true)?;
    let quit = item(app, "quit", "Quit", true)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &open, &quick, &unread, &separator, &sign_out, &autostart, &updates, &about, &quit,
        ],
    )?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .menu(&menu)
        .tooltip("OwnBot · 0 unread")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => window::show(app),
            "quick" => window::show_path(app, "/c/new"),
            "sign-out" if app.state::<Desktop>().server().is_some() => {
                app.state::<Desktop>().sign_out.notify_one()
            }
            "autostart" => toggle_autostart(app),
            "updates" => {
                app.state::<Desktop>().check_updates.notify_one();
                window::show_about(app);
            }
            "about" => window::show_about(app),
            "quit" => {
                window::remember(app);
                let state = app.state::<Desktop>();
                if state.server().is_some() {
                    state.quit_pairing.notify_one();
                } else {
                    state.downloads.cleanup();
                    app.exit(0);
                }
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    app.manage(TrayItems { unread, autostart });
    Ok(())
}

fn item(
    app: &AppHandle,
    id: &str,
    label: &str,
    enabled: bool,
) -> tauri::Result<MenuItem<tauri::Wry>> {
    MenuItem::with_id(app, id, label, enabled, None::<&str>)
}

fn toggle_autostart(app: &AppHandle) {
    let plugin = app.autolaunch();
    let items = app.state::<TrayItems>();
    let state = app.state::<Desktop>();
    let previous = state.config.get().autostart;
    let enabled = plugin.is_enabled().unwrap_or(previous);
    let result = if enabled {
        plugin.disable()
    } else {
        plugin.enable()
    };
    if result.is_ok()
        && state
            .config
            .change(|config| config.autostart = !enabled)
            .is_err()
    {
        let _ = if enabled {
            plugin.enable()
        } else {
            plugin.disable()
        };
    }
    let _ = items
        .autostart
        .set_checked(plugin.is_enabled().unwrap_or(previous));
}

pub(crate) fn unread(app: &AppHandle, count: u64) {
    let _ = app
        .state::<TrayItems>()
        .unread
        .set_text(format!("Unread notifications ({count})"));
    if let Some(tray) = app.tray_by_id(TRAY) {
        let _ = tray.set_tooltip(Some(format!("OwnBot · {count} unread")));
    }
}
