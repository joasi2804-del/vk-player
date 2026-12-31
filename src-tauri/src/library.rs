use crate::metadata::{self, Metadata};
use crate::{db::now_secs, AppState};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;

const AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "flac", "ogg", "oga", "m4a", "aac"];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: i64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: f64,
    pub favorite: bool,
    pub has_cover: bool,
    pub folder: String,
    pub added_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderInfo {
    pub path: String,
    pub track_count: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub phase: String,
    pub folder: String,
    pub processed: usize,
    pub total: usize,
    pub added: usize,
    pub updated: usize,
    pub skipped: usize,
    pub errors: usize,
    pub message: Option<String>,
}

impl ScanProgress {
    fn new(phase: &str, folder: &str) -> Self {
        Self {
            phase: phase.into(),
            folder: folder.into(),
            processed: 0,
            total: 0,
            added: 0,
            updated: 0,
            skipped: 0,
            errors: 0,
            message: None,
        }
    }

    fn error(folder: &str, message: String) -> Self {
        let mut p = Self::new("error", folder);
        p.message = Some(message);
        p
    }
}

fn lock_db<'a>(db: &'a Arc<Mutex<Connection>>) -> Result<std::sync::MutexGuard<'a, Connection>, String> {
    db.lock().map_err(|_| "База данных недоступна".to_string())
}

fn emit_scan(app: Option<&AppHandle>, progress: &ScanProgress) {
    if let Some(app) = app {
        let _ = app.emit("library-scan", progress);
    }
}

fn emit_updated(app: Option<&AppHandle>) {
    if let Some(app) = app {
        let _ = app.emit("library-updated", ());
    }
}

fn ext_ok(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn folder_string(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    let trimmed = s.trim_end_matches(['\\', '/']).to_string();
    if trimmed.is_empty() {
        s
    } else if trimmed.len() == 2 && trimmed.ends_with(':') {
        format!("{trimmed}\\")
    } else {
        trimmed
    }
}

fn find_audio_files(root: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            if !entry.file_type().is_dir() {
                return true;
            }
            !(name.starts_with('.')
                || name.eq_ignore_ascii_case("$RECYCLE.BIN")
                || name.eq_ignore_ascii_case("System Volume Information"))
        })
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| entry.path().to_path_buf())
        .filter(|path| ext_ok(path))
        .collect();
    files.sort_by(|a, b| a.to_string_lossy().to_lowercase().cmp(&b.to_string_lossy().to_lowercase()));
    files
}

fn fnv1a(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in text.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn cover_ext(mime: &str) -> &'static str {
    match mime.to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "jpg",
    }
}

fn file_snapshot(path: &Path) -> (i64, i64) {
    match fs::metadata(path) {
        Ok(meta) => {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            (meta.len() as i64, mtime)
        }
        Err(_) => (0, 0),
    }
}

fn save_cover(cover_dir: &Path, path: &str, bytes: &[u8], mime: &str) -> Result<String, String> {
    fs::create_dir_all(cover_dir).map_err(|e| format!("Папка обложек: {e}"))?;
    let name = format!("{:016x}.{}", fnv1a(path), cover_ext(mime));
    let target = cover_dir.join(&name);
    fs::write(&target, bytes).map_err(|e| format!("Обложка не сохранена: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

/// Scans one folder and upserts its tracks. The database is locked only for
/// short reads/writes, so the UI stays responsive and another folder can be
/// queried while a large library is being processed.
pub fn scan_core(
    app: Option<&AppHandle>,
    db: &Arc<Mutex<Connection>>,
    cover_dir: &Path,
    folder: &str,
) -> Result<ScanProgress, String> {
    let root = PathBuf::from(folder);
    if !root.is_dir() {
        return Err("Папка не найдена или недоступна".into());
    }
    let folder_str = folder_string(&root);
    let files = find_audio_files(&root);
    let total = files.len();
    let mut progress = ScanProgress::new("start", &folder_str);
    progress.total = total;
    emit_scan(app, &progress);

    {
        let conn = lock_db(db)?;
        conn.execute(
            "INSERT OR IGNORE INTO folders(path, added_at) VALUES (?1, ?2)",
            params![&folder_str, now_secs()],
        )
        .map_err(|e| format!("Не удалось сохранить папку: {e}"))?;
    }

    let mut scanned: HashSet<String> = HashSet::with_capacity(total);
    let step = (total / 80).max(1);

    for (index, path) in files.iter().enumerate() {
        let path_str = path.to_string_lossy().to_string();
        scanned.insert(path_str.clone());
        let (size, mtime) = file_snapshot(path);

        let existing: Option<(i64, i64, i64, String, Option<String>)> = {
            let conn = lock_db(db)?;
            conn.query_row(
                "SELECT id, file_size, mtime, title, cover_path FROM tracks WHERE path = ?1",
                params![&path_str],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("Чтение трека: {e}"))?
        };

        let unchanged = existing
            .as_ref()
            .is_some_and(|(_, old_size, old_mtime, title, _)| {
                *old_size == size && *old_mtime == mtime && !title.is_empty()
            });

        if unchanged {
            progress.skipped += 1;
        } else {
            let metadata = match metadata::extract(path) {
                Ok(meta) => meta,
                Err(_) => {
                    progress.errors += 1;
                    metadata::fallback(path)
                }
            };
            let mut cover_path: Option<String> = None;
            let mut cover_mime: Option<String> = None;
            if let Some((bytes, mime)) = &metadata.cover {
                match save_cover(cover_dir, &path_str, bytes, mime) {
                    Ok(saved) => {
                        cover_path = Some(saved);
                        cover_mime = Some(mime.clone());
                    }
                    Err(_) => progress.errors += 1,
                }
            }
            insert_or_update_track(
                db,
                &path_str,
                &folder_str,
                &metadata,
                cover_path.as_deref(),
                cover_mime.as_deref(),
                size,
                mtime,
                existing.as_ref().map(|(id, ..)| *id),
            )?;
            if existing.is_some() {
                progress.updated += 1;
            } else {
                progress.added += 1;
            }
        }

        progress.processed = index + 1;
        if progress.processed == 1 || progress.processed == total || progress.processed % step == 0 {
            progress.phase = "progress".into();
            emit_scan(app, &progress);
        }
    }

    // Files deleted from disk disappear from the library on the next scan.
    {
        let conn = lock_db(db)?;
        let mut stmt = conn
            .prepare("SELECT path FROM tracks WHERE folder = ?1")
            .map_err(|e| format!("Чтение папки: {e}"))?;
        let paths = stmt
            .query_map(params![&folder_str], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Чтение папки: {e}"))?
            .filter_map(Result::ok)
            .collect::<Vec<_>>();
        for old_path in paths {
            if !scanned.contains(&old_path) {
                let _ = conn.execute("DELETE FROM tracks WHERE path = ?1", params![old_path]);
            }
        }
    }

    progress.phase = "done".into();
    progress.processed = total;
    emit_scan(app, &progress);
    emit_updated(app);
    Ok(progress)
}

#[allow(clippy::too_many_arguments)]
fn insert_or_update_track(
    db: &Arc<Mutex<Connection>>,
    path: &str,
    folder: &str,
    meta: &Metadata,
    cover_path: Option<&str>,
    cover_mime: Option<&str>,
    size: i64,
    mtime: i64,
    _existing_id: Option<i64>,
) -> Result<(), String> {
    let conn = lock_db(db)?;
    conn.execute(
        "INSERT INTO tracks
            (path, title, artist, album, duration, cover_path, cover_mime, folder, added_at, favorite, file_size, mtime)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11)
         ON CONFLICT(path) DO UPDATE SET
            title = excluded.title,
            artist = excluded.artist,
            album = excluded.album,
            duration = excluded.duration,
            cover_path = excluded.cover_path,
            cover_mime = excluded.cover_mime,
            folder = excluded.folder,
            file_size = excluded.file_size,
            mtime = excluded.mtime",
        params![
            path,
            &meta.title,
            &meta.artist,
            &meta.album,
            meta.duration,
            cover_path,
            cover_mime,
            folder,
            now_secs(),
            size,
            mtime
        ],
    )
    .map_err(|e| format!("Трек не сохранён: {e}"))?;
    Ok(())
}

fn spawn_scan(
    app: AppHandle,
    db: Arc<Mutex<Connection>>,
    cover_dir: PathBuf,
    scanning: Arc<AtomicBool>,
    folders: Vec<String>,
) {
    let scan_flag = scanning.clone();
    let spawn = thread::Builder::new()
        .name("vk-player-scan".into())
        .spawn(move || {
            for folder in folders {
                if let Err(error) = scan_core(Some(&app), &db, &cover_dir, &folder) {
                    let _ = app.emit(
                        "library-scan",
                        ScanProgress::error(&folder, error),
                    );
                }
            }
            scan_flag.store(false, Ordering::SeqCst);
        });
    if spawn.is_err() {
        scanning.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
pub fn get_library(state: State<AppState>) -> Result<Vec<Track>, String> {
    let conn = state
        .db
        .lock()
        .map_err(|_| "База данных недоступна".to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, title, artist, album, duration, favorite, cover_path IS NOT NULL, folder, added_at
             FROM tracks",
        )
        .map_err(|e| format!("Библиотека не прочитана: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(Track {
                id: row.get(0)?,
                title: row.get(1)?,
                artist: row.get(2)?,
                album: row.get(3)?,
                duration: row.get(4)?,
                favorite: row.get::<_, i64>(5)? != 0,
                has_cover: row.get::<_, i64>(6)? != 0,
                folder: row.get(7)?,
                added_at: row.get(8)?,
            })
        })
        .map_err(|e| format!("Библиотека не прочитана: {e}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Библиотека не прочитана: {e}"))
}

#[tauri::command]
pub fn toggle_favorite(id: i64, favorite: bool, state: State<AppState>) -> Result<(), String> {
    let conn = state
        .db
        .lock()
        .map_err(|_| "База данных недоступна".to_string())?;
    let changed = conn
        .execute(
            "UPDATE tracks SET favorite = ?1 WHERE id = ?2",
            params![if favorite { 1 } else { 0 }, id],
        )
        .map_err(|e| format!("Избранное не сохранено: {e}"))?;
    if changed == 0 {
        return Err("Трек не найден".into());
    }
    Ok(())
}

#[tauri::command]
pub fn get_cover(id: i64, state: State<AppState>) -> Result<Option<String>, String> {
    let image: Option<(String, String)> = {
        let conn = state
            .db
            .lock()
            .map_err(|_| "База данных недоступна".to_string())?;
        conn.query_row(
            "SELECT cover_path, COALESCE(cover_mime, 'image/jpeg') FROM tracks WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("Обложка не найдена: {e}"))?
    };
    let Some((path, mime)) = image else {
        return Ok(None);
    };
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    Ok(Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes))))
}

#[tauri::command]
pub fn get_folders(state: State<AppState>) -> Result<Vec<FolderInfo>, String> {
    let conn = state
        .db
        .lock()
        .map_err(|_| "База данных недоступна".to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT f.path, COUNT(t.id)
             FROM folders f
             LEFT JOIN tracks t ON t.folder = f.path
             GROUP BY f.path
             ORDER BY f.added_at, f.path",
        )
        .map_err(|e| format!("Папки не прочитаны: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FolderInfo {
                path: row.get(0)?,
                track_count: row.get(1)?,
            })
        })
        .map_err(|e| format!("Папки не прочитаны: {e}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Папки не прочитаны: {e}"))
}

#[tauri::command]
pub fn add_folder(app: AppHandle, state: State<AppState>) -> Result<Option<String>, String> {
    if state.scanning.swap(true, Ordering::SeqCst) {
        return Err("Сканирование уже выполняется".into());
    }
    let picked = rfd::FileDialog::new()
        .set_title("Выберите папку с музыкой")
        .pick_folder();
    let Some(folder) = picked else {
        state.scanning.store(false, Ordering::SeqCst);
        return Ok(None);
    };
    let folder = folder_string(&folder);
    spawn_scan(
        app,
        state.db.clone(),
        state.cover_dir.clone(),
        state.scanning.clone(),
        vec![folder.clone()],
    );
    Ok(Some(folder))
}

#[tauri::command]
pub fn rescan_library(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    if state.scanning.swap(true, Ordering::SeqCst) {
        return Err("Сканирование уже выполняется".into());
    }
    let folders: Vec<String> = {
        let conn = state
            .db
            .lock()
            .map_err(|_| "База данных недоступна".to_string())?;
        let mut stmt = conn
            .prepare("SELECT path FROM folders ORDER BY added_at")
            .map_err(|e| format!("Папки не прочитаны: {e}"))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Папки не прочитаны: {e}"))?;
        rows.filter_map(Result::ok).collect()
    };
    if folders.is_empty() {
        state.scanning.store(false, Ordering::SeqCst);
        return Err("В библиотеке пока нет папок".into());
    }
    spawn_scan(
        app,
        state.db.clone(),
        state.cover_dir.clone(),
        state.scanning.clone(),
        folders,
    );
    Ok(())
}

#[tauri::command]
pub fn remove_folder(path: String, app: AppHandle, state: State<AppState>) -> Result<(), String> {
    if state.scanning.load(Ordering::SeqCst) {
        return Err("Дождитесь окончания сканирования".into());
    }
    let folder = folder_string(Path::new(&path));
    let conn = state
        .db
        .lock()
        .map_err(|_| "База данных недоступна".to_string())?;
    conn.execute("DELETE FROM tracks WHERE folder = ?1", params![&folder])
        .map_err(|e| format!("Папка не удалена: {e}"))?;
    conn.execute("DELETE FROM folders WHERE path = ?1", params![&folder])
        .map_err(|e| format!("Папка не удалена: {e}"))?;
    drop(conn);
    let _ = app.emit("library-updated", ());
    Ok(())
}
