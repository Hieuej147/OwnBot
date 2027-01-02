use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::{computer, window, Desktop};

const TRAY: &str = "ownbot";

struct TrayItems {
    unread: MenuItem<tauri::Wry>,
    computer_status: MenuItem<tauri::Wry>,
    screen_status: MenuItem<tauri::Wry>,
    computer_enabled: CheckMenuItem<tauri::Wry>,
    read_app_controls: CheckMenuItem<tauri::Wry>,
    computer_stop: MenuItem<tauri::Wry>,
    background_count: MenuItem<tauri::Wry>,
    background_stop: MenuItem<tauri::Wry>,
    autostart: CheckMenuItem<tauri::Wry>,
    notifications: CheckMenuItem<tauri::Wry>,
}

pub(crate) fn setup(app: &AppHandle, shortcut_available: bool) -> tauri::Result<()> {
    let state = app.state::<Desktop>();
    let config = state.config.get();
    let shortcut_registered = shortcut_available
        && app
            .global_shortcut()
            .on_shortcut(config.shortcut.as_str(), |app, _, event| {
                if event.state == ShortcutState::Pressed {
                    crate::screen::stop(app);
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
    let notifications = CheckMenuItem::with_id(
        app,
        "notifications",
        "Show notifications",
        true,
        config.show_notifications,
        None::<&str>,
    )?;
    let computer_status = item(app, "computer-status", "Computer: off", false)?;
    let computer_enabled = CheckMenuItem::with_id(
        app,
        "computer-enabled",
        "Let bots use this computer",
        false,
        false,
        None::<&str>,
    )?;
    let screen_status = item(app, "screen-status", "Screen control: inactive", false)?;
    let read_app_controls = CheckMenuItem::with_id(
        app,
        "read-app-controls",
        "Let bots read app controls",
        !config.read_app_controls,
        config.read_app_controls,
        None::<&str>,
    )?;
    let computer_stop = item(app, "computer-stop", "Stop bots now", false)?;
    let background_count = item(app, "background-count", "Running bot commands: 0", false)?;
    let background_stop = item(app, "background-stop", "Stop all", false)?;
    let updates = item(app, "updates", "Check for updates", true)?;
    let about = item(app, "about", "About OwnBot", true)?;
    let quit = item(app, "quit", "Quit", true)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &quick,
            &unread,
            &separator,
            &computer_status,
            &screen_status,
            &computer_enabled,
            &read_app_controls,
            &computer_stop,
            &background_count,
            &background_stop,
            &sign_out,
            &autostart,
            &notifications,
            &updates,
            &about,
            &quit,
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
            "computer-enabled" => computer::toggle(app),
            "read-app-controls" => toggle_app_controls(app),
            "computer-stop" => computer::turn_off(app),
            "background-stop" => app.state::<Desktop>().commands.background.stop_all(),
            "autostart" => toggle_autostart(app),
            "notifications" => toggle_notifications(app),
            "updates" => {
                app.state::<Desktop>().check_updates.notify_one();
                window::show_about(app);
            }
            "about" => window::show_about(app),
            "quit" => {
                window::remember(app);
                computer::stop(app, false);
                app.state::<Desktop>().quit_pairing.notify_one();
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    app.manage(TrayItems {
        unread,
        autostart,
        notifications,
        computer_status,
        screen_status,
        computer_enabled,
        read_app_controls,
        computer_stop,
        background_count,
        background_stop,
    });
    if config.read_app_controls {
        apply_app_controls(app.clone(), true, false);
    }
    Ok(())
}

fn toggle_app_controls(app: &AppHandle) {
    let enabled = app.state::<Desktop>().config.get().read_app_controls;
    let items = app.state::<TrayItems>();
    let _ = items.read_app_controls.set_checked(enabled);
    let _ = items.read_app_controls.set_enabled(false);
    if enabled {
        apply_app_controls(app.clone(), false, true);
        return;
    }
    let mut confirmation = app.dialog()
        .message("While this is on, bots with access to this computer can read the text and controls of every open app and window, including messages and accounts. Apps you already have open may need to be restarted to expose their controls.")
        .title("Let bots read app controls?")
        .buttons(MessageDialogButtons::OkCancelCustom("Allow".into(), "Cancel".into()));
    if let Some(parent) = window::main(app) {
        confirmation = confirmation.parent(&parent);
    }
    let app = app.clone();
    confirmation.show(move |allowed| {
        if allowed {
            apply_app_controls(app, true, true);
        } else {
            let _ = app.state::<TrayItems>().read_app_controls.set_enabled(true);
        }
    });
}

fn apply_app_controls(app: AppHandle, enabled: bool, save: bool) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Desktop>();
        let result = crate::screen::set_read_app_controls(&app, enabled).await;
        let mut checked = state.config.get().read_app_controls;
        let saved = !save
            || ((result.is_ok() || !enabled)
                && state
                    .config
                    .change(|config| config.read_app_controls = enabled)
                    .is_ok());
        if result.is_ok() && saved {
            checked = enabled;
        } else {
            if enabled {
                let _ = crate::screen::set_read_app_controls(&app, false).await;
            }
            if !enabled && saved {
                checked = false;
            }
            app.dialog()
                .message("OwnBot could not change the app controls setting.")
                .show(|_| {});
        }
        let _ = app
            .state::<TrayItems>()
            .read_app_controls
            .set_checked(checked);
        let _ = app.state::<TrayItems>().read_app_controls.set_enabled(true);
    });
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

/// Informational notices only: notices about bots acting on this computer always show.
fn toggle_notifications(app: &AppHandle) {
    let state = app.state::<Desktop>();
    let enabled = !state.config.get().show_notifications;
    let _ = state
        .config
        .change(|config| config.show_notifications = enabled);
    let _ = app
        .state::<TrayItems>()
        .notifications
        .set_checked(state.config.get().show_notifications);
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

pub(crate) fn computer(app: &AppHandle) {
    let (status, signed_in, enabled) = app.state::<Desktop>().computer.snapshot();
    let items = app.state::<TrayItems>();
    let label = match status {
        computer::Status::Off | computer::Status::Enabling => "Computer: off",
        computer::Status::Offline => "Computer: offline",
        computer::Status::Connected => "Computer: connected",
    };
    let _ = items.computer_status.set_text(label);
    let _ = items.computer_enabled.set_checked(enabled);
    let _ = items
        .computer_enabled
        .set_enabled(signed_in && status != computer::Status::Enabling);
    let _ = items
        .computer_stop
        .set_enabled(status != computer::Status::Off);
}

pub(crate) fn background_commands(app: &AppHandle) {
    let app = app.clone();
    let _ = app.clone().run_on_main_thread(move || {
        let count = app.state::<Desktop>().commands.background.running();
        let items = app.state::<TrayItems>();
        let _ = items
            .background_count
            .set_text(format!("Running bot commands: {count}"));
        let _ = items.background_stop.set_enabled(count != 0);
    });
}

pub(crate) fn screen(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let label = if handle.state::<Desktop>().screen.active() {
            "Bot is controlling the screen"
        } else {
            "Screen control: inactive"
        };
        let _ = handle.state::<TrayItems>().screen_status.set_text(label);
    });
}
