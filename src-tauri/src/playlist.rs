use crate::{db::now_secs, AppState};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use tauri::State;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: i64,
    pub name: String,
    pub track_count: i64,
}

fn db_err(e: impl std::fmt::Display) -> String {
    format!("Ошибка базы данных: {e}")
}

#[tauri::command]
pub fn get_playlists(state: State<AppState>) -> Result<Vec<Playlist>, String> {
    let conn = state.db.lock().map_err(|_| "База данных недоступна".to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.name, COUNT(pt.track_id)
             FROM playlists p
             LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
             GROUP BY p.id
             ORDER BY p.created_at, p.id",
        )
        .map_err(db_err)?;
    let rows = stmt
        .query_map([], |row| {
            Ok(Playlist {
                id: row.get(0)?,
                name: row.get(1)?,
                track_count: row.get(2)?,
            })
        })
        .map_err(db_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
}

#[tauri::command]
pub fn create_playlist(name: String, state: State<AppState>) -> Result<Playlist, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Введите название плейлиста".into());
    }
    if name.chars().count() > 80 {
        return Err("Слишком длинное название плейлиста".into());
    }
    let conn = state.db.lock().map_err(|_| "База данных недоступна".to_string())?;
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM playlists WHERE name = ?1 COLLATE NOCASE",
            params![&name],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_err)?;
    if exists.is_some() {
        return Err("Плейлист с таким названием уже существует".into());
    }
    conn.execute(
        "INSERT INTO playlists(name, created_at) VALUES (?1, ?2)",
        params![&name, now_secs()],
    )
    .map_err(db_err)?;
    let id = conn.last_insert_rowid();
    Ok(Playlist {
        id,
        name,
        track_count: 0,
    })
}

#[tauri::command]
pub fn delete_playlist(id: i64, state: State<AppState>) -> Result<(), String> {
    let conn = state.db.lock().map_err(|_| "База данных недоступна".to_string())?;
    let changed = conn
        .execute("DELETE FROM playlists WHERE id = ?1", params![id])
        .map_err(db_err)?;
    if changed == 0 {
        return Err("Плейлист не найден".into());
    }
    Ok(())
}

#[tauri::command]
pub fn get_playlist_track_ids(id: i64, state: State<AppState>) -> Result<Vec<i64>, String> {
    let conn = state.db.lock().map_err(|_| "База данных недоступна".to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT track_id FROM playlist_tracks
             WHERE playlist_id = ?1
             ORDER BY position, rowid",
        )
        .map_err(db_err)?;
    let rows = stmt
        .query_map(params![id], |row| row.get::<_, i64>(0))
        .map_err(db_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
}

#[tauri::command]
pub fn playlist_add_track(
    playlist: i64,
    track: i64,
    state: State<AppState>,
) -> Result<bool, String> {
    let conn = state.db.lock().map_err(|_| "База данных недоступна".to_string())?;
    let playlist_exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM playlists WHERE id = ?1",
            params![playlist],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_err)?;
    if playlist_exists.is_none() {
        return Err("Плейлист не найден".into());
    }
    let track_exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM tracks WHERE id = ?1",
            params![track],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_err)?;
    if track_exists.is_none() {
        return Err("Трек не найден в библиотеке".into());
    }
    let position: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_tracks WHERE playlist_id = ?1",
            params![playlist],
            |row| row.get(0),
        )
        .map_err(db_err)?;
    let changed = conn
        .execute(
            "INSERT OR IGNORE INTO playlist_tracks(playlist_id, track_id, position)
             VALUES (?1, ?2, ?3)",
            params![playlist, track, position],
        )
        .map_err(db_err)?;
    Ok(changed > 0)
}

#[tauri::command]
pub fn playlist_remove_track(
    playlist: i64,
    track: i64,
    state: State<AppState>,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|_| "База данных недоступна".to_string())?;
    conn.execute(
        "DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
        params![playlist, track],
    )
    .map_err(db_err)?;
    Ok(())
}

