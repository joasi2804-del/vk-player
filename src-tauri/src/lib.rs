mod audio_engine;
mod db;
mod library;
mod metadata;
mod playback;
mod playlist;
mod settings;
mod window;

use audio_engine::PlaybackService;
use rusqlite::Connection;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use tauri::Manager;

pub struct AppState {
    pub db: Arc<Mutex<Connection>>,
    pub cover_dir: PathBuf,
    pub scanning: Arc<AtomicBool>,
    pub playback: PlaybackService,
    pub mini_prev: Mutex<Option<(f64, f64)>>,
}

impl AppState {
    fn init() -> Result<Self, String> {
        let data = data_dir();
        fs::create_dir_all(&data).map_err(|e| format!("Папка данных недоступна: {e}"))?;
        let cover_dir = data.join("covers");
        fs::create_dir_all(&cover_dir).map_err(|e| format!("Папка обложек недоступна: {e}"))?;
        let conn = db::open(&data.join("library.db"))?;
        let playback = PlaybackService::start()?;
        Ok(Self {
            db: Arc::new(Mutex::new(conn)),
            cover_dir,
            scanning: Arc::new(AtomicBool::new(false)),
            playback,
            mini_prev: Mutex::new(None),
        })
    }
}

/// Single per-user data directory shared by the GUI and the CLI import helper.
/// On Windows this is `%APPDATA%\com.vktiny.player`.
pub fn data_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        PathBuf::from(appdata).join("com.vktiny.player")
    } else {
        PathBuf::from("vk-player-data")
    }
}

/// Headless folder import used for deterministic testing and bulk setup:
/// `vk-player.exe --import "D:\Music"`.
fn cli_import(folder: &str) -> i32 {
    let data = data_dir();
    let log_path = data.join("import.log");
    let result = (|| -> Result<String, String> {
        fs::create_dir_all(&data).map_err(|e| format!("Папка данных недоступна: {e}"))?;
        let covers = data.join("covers");
        fs::create_dir_all(&covers).map_err(|e| format!("Папка обложек недоступна: {e}"))?;
        let conn = Arc::new(Mutex::new(db::open(&data.join("library.db"))?));
        let summary = library::scan_core(None, &conn, &covers, folder)?;
        Ok(format!(
            "ok folder={} total={} added={} updated={} skipped={} errors={}",
            summary.folder, summary.total, summary.added, summary.updated, summary.skipped, summary.errors
        ))
    })();
    let (text, code) = match result {
        Ok(text) => (text, 0),
        Err(error) => (format!("error {error}"), 1),
    };
    let _ = fs::write(&log_path, format!("{text}\n"));
    code
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(index) = args.iter().position(|arg| arg == "--import") {
        let Some(folder) = args.get(index + 1) else {
            let data = data_dir();
            let _ = fs::create_dir_all(&data);
            let _ = fs::write(data.join("import.log"), "error missing folder argument\n");
            std::process::exit(2);
        };
        let code = cli_import(folder);
        std::process::exit(code);
    }

    tauri::Builder::default()
        .setup(|app| {
            let state = AppState::init().map_err(|error| -> Box<dyn std::error::Error> {
                Box::new(std::io::Error::new(std::io::ErrorKind::Other, error))
            })?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            window::window_minimize,
            window::window_toggle_maximize,
            window::window_close,
            window::window_start_drag,
            window::window_toggle_fullscreen,
            window::window_toggle_always_on_top,
            window::window_set_always_on_top,
            window::window_enter_mini,
            window::window_exit_mini,
            library::get_library,
            library::toggle_favorite,
            library::get_cover,
            library::get_folders,
            library::add_folder,
            library::rescan_library,
            library::remove_folder,
            playlist::get_playlists,
            playlist::create_playlist,
            playlist::delete_playlist,
            playlist::get_playlist_track_ids,
            playlist::playlist_add_track,
            playlist::playlist_remove_track,
            settings::get_settings,
            settings::save_settings,
            playback::get_playback_state,
            playback::play_queue,
            playback::toggle_playback,
            playback::next_track,
            playback::prev_track,
            playback::seek_playback,
            playback::set_volume,
            playback::set_shuffle,
            playback::set_repeat,
        ])
        .run(tauri::generate_context!())
        .expect("Не удалось запустить VK Player");
}

