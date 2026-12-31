use crate::audio_engine::{EngineCommand, PlaybackState, QueueItem, RepeatMode};
use crate::AppState;
use rusqlite::{params, OptionalExtension};
use tauri::State;

#[tauri::command]
pub fn get_playback_state(state: State<AppState>) -> PlaybackState {
    state.playback.state()
}

#[tauri::command]
pub fn play_queue(ids: Vec<i64>, start: usize, state: State<AppState>) -> Result<(), String> {
    if ids.is_empty() {
        return Err("Нет треков для воспроизведения".into());
    }
    let items: Vec<QueueItem> = {
        let conn = state
            .db
            .lock()
            .map_err(|_| "База данных недоступна".to_string())?;
        let mut stmt = conn
            .prepare("SELECT path, duration FROM tracks WHERE id = ?1")
            .map_err(|e| format!("Очередь не собрана: {e}"))?;
        let mut items = Vec::with_capacity(ids.len());
        for id in &ids {
            let row: Option<(String, f64)> = stmt
                .query_row(params![id], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()
                .map_err(|e| format!("Очередь не собрана: {e}"))?;
            if let Some((path, duration)) = row {
                items.push(QueueItem {
                    id: *id,
                    path,
                    duration,
                });
            }
        }
        items
    };
    if items.is_empty() {
        return Err("Файлы треков не найдены".into());
    }
    let start = start.min(items.len().saturating_sub(1));
    state
        .playback
        .send(EngineCommand::PlayQueue(items, start))
}

#[tauri::command]
pub fn toggle_playback(state: State<AppState>) -> Result<(), String> {
    state.playback.send(EngineCommand::TogglePause)
}

#[tauri::command]
pub fn next_track(state: State<AppState>) -> Result<(), String> {
    state.playback.send(EngineCommand::Next)
}

#[tauri::command]
pub fn prev_track(state: State<AppState>) -> Result<(), String> {
    state.playback.send(EngineCommand::Prev)
}

#[tauri::command]
pub fn seek_playback(seconds: f64, state: State<AppState>) -> Result<(), String> {
    state.playback.send(EngineCommand::Seek(seconds))
}

#[tauri::command]
pub fn set_volume(volume: f32, state: State<AppState>) -> Result<(), String> {
    state.playback.send(EngineCommand::SetVolume(volume))
}

#[tauri::command]
pub fn set_shuffle(enabled: bool, state: State<AppState>) -> Result<(), String> {
    state.playback.send(EngineCommand::SetShuffle(enabled))
}

#[tauri::command]
pub fn set_repeat(mode: String, state: State<AppState>) -> Result<(), String> {
    state
        .playback
        .send(EngineCommand::SetRepeat(RepeatMode::parse(&mode)))
}

