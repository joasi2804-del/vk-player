use crate::AppState;
use tauri::{LogicalSize, State, WebviewWindow};

fn error(e: tauri::Error) -> String {
    format!("Окно: {e}")
}

#[tauri::command]
pub fn window_minimize(window: WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(error)
}

#[tauri::command]
pub fn window_toggle_maximize(window: WebviewWindow) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(error)?;
    if maximized {
        window.unmaximize().map_err(error)?;
        Ok(false)
    } else {
        window.maximize().map_err(error)?;
        Ok(true)
    }
}

#[tauri::command]
pub fn window_close(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(error)
}

#[tauri::command]
pub fn window_start_drag(window: WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(error)
}

#[tauri::command]
pub fn window_toggle_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    let fullscreen = window.is_fullscreen().map_err(error)?;
    window.set_fullscreen(!fullscreen).map_err(error)?;
    Ok(!fullscreen)
}

#[tauri::command]
pub fn window_toggle_always_on_top(window: WebviewWindow) -> Result<bool, String> {
    let enabled = window.is_always_on_top().map_err(error)?;
    window.set_always_on_top(!enabled).map_err(error)?;
    Ok(!enabled)
}

#[tauri::command]
pub fn window_set_always_on_top(enabled: bool, window: WebviewWindow) -> Result<(), String> {
    window.set_always_on_top(enabled).map_err(error)
}

#[tauri::command]
pub fn window_enter_mini(window: WebviewWindow, state: State<AppState>) -> Result<(), String> {
    let scale = window.scale_factor().map_err(error)?;
    let size = window.inner_size().map_err(error)?;
    if let Ok(mut previous) = state.mini_prev.lock() {
        *previous = Some((size.width as f64 / scale, size.height as f64 / scale));
    }
    window
        .set_min_size(Some(LogicalSize::new(430.0, 150.0)))
        .map_err(error)?;
    window
        .set_size(LogicalSize::new(440.0, 160.0))
        .map_err(error)?;
    Ok(())
}

#[tauri::command]
pub fn window_exit_mini(window: WebviewWindow, state: State<AppState>) -> Result<(), String> {
    let previous = state
        .mini_prev
        .lock()
        .ok()
        .and_then(|mut previous| previous.take());
    let (width, height) = previous.unwrap_or((1500.0, 850.0));
    window
        .set_min_size(Some(LogicalSize::new(1080.0, 660.0)))
        .map_err(error)?;
    window
        .set_size(LogicalSize::new(width.max(1080.0), height.max(660.0)))
        .map_err(error)?;
    Ok(())
}

