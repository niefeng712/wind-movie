use std::sync::Mutex;

const WIDTH: f64 = 320.0;

#[derive(Default)]
pub struct Dock(Mutex<Option<(f64, f64, f64, bool)>>);

#[tauri::command]
pub fn set_player_dock(window: tauri::WebviewWindow, state: tauri::State<'_, Dock>, enabled: bool)
    -> Result<serde_json::Value, String>
{
    let mut saved = state.0.lock().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    if enabled && saved.is_none() {
        let size = window.inner_size().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
        let position = window.outer_position().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
        let maximized = window.is_maximized().map_err(|e| e.to_string())?;
        if maximized { window.unmaximize().map_err(|e| e.to_string())?; }
        // Add space to the left without taking pixels away from the catalog.
        let left = window.current_monitor().ok().flatten()
            .map(|monitor| monitor.position().to_logical::<f64>(scale).x)
            .unwrap_or(position.x - WIDTH);
        let x = (position.x - WIDTH).max(left);
        window.set_size(tauri::LogicalSize::new(size.width + WIDTH, size.height)).map_err(|e| e.to_string())?;
        window.set_position(tauri::LogicalPosition::new(x, position.y)).map_err(|e| e.to_string())?;
        *saved = Some((position.x, position.y, size.width, maximized));
    } else if !enabled {
        if let Some((x, y, _, maximized)) = *saved {
            let current = window.inner_size().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
            window.set_size(tauri::LogicalSize::new((current.width - WIDTH).max(960.0), current.height))
                .map_err(|e| e.to_string())?;
            window.set_position(tauri::LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
            if maximized { window.maximize().map_err(|e| e.to_string())?; }
            *saved = None;
        }
    }
    Ok(serde_json::json!({"width": if enabled { WIDTH } else { 0.0 }}))
}
