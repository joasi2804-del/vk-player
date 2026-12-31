use lofty::{read_from_path, Accessor, AudioFile, PictureType, TaggedFileExt};
use rodio::Source;
use std::fs::File;
use std::io::BufReader;
use std::path::Path;

pub struct Metadata {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: f64,
    pub cover: Option<(Vec<u8>, String)>,
}

fn clean(value: Option<std::borrow::Cow<'_, str>>) -> Option<String> {
    value
        .map(|v| v.trim_matches(|c: char| c == '\0' || c.is_whitespace()).to_string())
        .filter(|v| !v.is_empty())
}

fn title_from_path(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Без названия".to_string())
}

/// Last-resort duration probe when the tag reader cannot provide it.
pub fn decode_duration(path: &Path) -> Option<f64> {
    let file = File::open(path).ok()?;
    let decoder = rodio::Decoder::new(BufReader::new(file)).ok()?;
    decoder
        .total_duration()
        .map(|d| d.as_secs_f64())
        .filter(|d| *d > 0.0)
}

pub fn fallback(path: &Path) -> Metadata {
    Metadata {
        title: title_from_path(path),
        artist: String::new(),
        album: String::new(),
        duration: decode_duration(path).unwrap_or(0.0),
        cover: None,
    }
}

/// Reads title, artist, album, duration and the preferred front cover.
/// Tag errors are returned to the caller, which keeps indexing the file with
/// `fallback()` instead of dropping it from the library.
pub fn extract(path: &Path) -> Result<Metadata, String> {
    let tagged = read_from_path(path).map_err(|e| format!("Теги не прочитаны: {e}"))?;
    let mut duration = tagged.properties().duration().as_secs_f64();
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());

    let title = clean(tag.and_then(|t| t.title())).unwrap_or_else(|| title_from_path(path));
    let artist = clean(tag.and_then(|t| t.artist())).unwrap_or_default();
    let album = clean(tag.and_then(|t| t.album())).unwrap_or_default();

    let cover = tag.and_then(|t| {
        let pictures = t.pictures();
        let picture = pictures
            .iter()
            .find(|p| matches!(p.pic_type(), PictureType::CoverFront))
            .or_else(|| pictures.first())?;
        let mime = picture
            .mime_type()
            .map(|m| m.as_str().to_string())
            .unwrap_or_else(|| "image/jpeg".to_string());
        let data = picture.data();
        if data.is_empty() {
            None
        } else {
            Some((data.to_vec(), mime))
        }
    });

    if duration <= 0.0 {
        if let Some(fallback_duration) = decode_duration(path) {
            duration = fallback_duration;
        }
    }

    Ok(Metadata {
        title,
        artist,
        album,
        duration,
        cover,
    })
}
