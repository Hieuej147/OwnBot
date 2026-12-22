//! OwnBot desktop client. Round R1 fills in the app shell.

pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("failed to run the OwnBot desktop app");
}
