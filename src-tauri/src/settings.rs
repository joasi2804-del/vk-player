use crate::AppState;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub volume: f32,
    pub shuffle: bool,
    pub repeat: String,
    pub sort_by: String,
    pub sort_dir: String,
    pub view: String,
    pub always_on_top: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            volume: 0.8,
            shuffle: false,
            repeat: "off".into(),
            sort_by: "title".into(),
            sort_dir: "asc".into(),
            view: "all".into(),
            always_on_top: false,
        }
    }
}

impl Settings {
    fn sanitize(mut self) -> Self {
        self.volume = self.volume.clamp(0.0, 1.0);
        if !matches!(self.repeat.as_str(), "off" | "one" | "all") {
            self.repeat = "off".into();
        }
        if !matches!(
            self.sort_by.as_str(),
            "title" | "artist" | "album" | "duration" | "added"
        ) {
            self.sort_by = "title".into();
        }
        if !matches!(self.sort_dir.as_str(), "asc" | "desc") {
            self.sort_dir = "asc".into();
        }
        self
    }
}

pub fn load(conn: &Connection) -> Settings {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = 'app'", [], |row| {
            row.get(0)
        })
        .ok();
    raw.and_then(|json| serde_json::from_str::<Settings>(&json).ok())
        .unwrap_or_default()
        .sanitize()
}

pub fn save(conn: &Connection, settings: &Settings) -> Result<(), String> {
    let json = serde_json::to_string(settings).map_err(|e| format!("Настройки не сохранены: {e}"))?;
    conn.execute(
        "INSERT INTO settings(key, value) VALUES ('app', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![json],
    )
    .map_err(|e| format!("Настройки не сохранены: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn get_settings(state: State<AppState>) -> Result<Settings, String> {
    let db = state
        .db
        .lock()
        .map_err(|_| "База данных недоступна".to_string())?;
    Ok(load(&db))
}

#[tauri::command]
pub fn save_settings(settings: Settings, state: State<AppState>) -> Result<Settings, String> {
    let settings = settings.sanitize();
    let db = state
        .db
        .lock()
        .map_err(|_| "База данных недоступна".to_string())?;
    save(&db, &settings)?;
    Ok(settings)
}

