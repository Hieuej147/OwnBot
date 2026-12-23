fn main() {
    let commands = tauri_build::AppManifest::new().commands(&[
        "desktop_details",
        "check_server",
        "save_server",
        "open_server",
        "retry_load",
        "change_server",
        "close_about",
        "open_release",
        "start_sign_in",
        "cancel_sign_in",
        "set_update_checks",
        "command_details",
        "command_decide",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("failed to generate desktop permissions");
}
