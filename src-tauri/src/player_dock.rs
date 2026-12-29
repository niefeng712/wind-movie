use std::sync::Mutex;


struct Saved { browser_width: f64, window_width: f64, shifted: f64, expanded: f64 }
#[derive(Default)]
pub struct Dock(Mutex<Option<Saved>>);

#[tauri::command]
pub fn set_player_dock(window: tauri::WebviewWindow, state: tauri::State<'_, Dock>, enabled: bool)
    -> Result<serde_json::Value, String>
{
    let mut saved = state.0.lock().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
    let position = window.outer_position().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
    if enabled && saved.is_none() {
        let mut width = size.width;
        let mut x = position.x;
        // Add room for a full player pane where the monitor permits it. Keep
        // maximization and let the web splitter share the available width.
        if !window.is_maximized().map_err(|e| e.to_string())? {
            if let Some(monitor) = window.current_monitor().map_err(|e| e.to_string())? {
                let left = monitor.position().to_logical::<f64>(scale).x;
                let available = monitor.size().to_logical::<f64>(scale).width;
                let outer = window.outer_size().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
                let frame = outer.width - size.width;
                width = (size.width * 2.0).min(available - frame).max(size.width);
                x = (position.x - (width - size.width)).max(left).min((left + available - width - frame).max(left));
                window.set_size(tauri::LogicalSize::new(width, size.height)).map_err(|e| e.to_string())?;
                if let Err(error) = window.set_position(tauri::LogicalPosition::new(x, position.y)) {
                    let _ = window.set_size(tauri::LogicalSize::new(size.width, size.height));
                    return Err(error.to_string());
                }
            }
        }
        *saved = Some(Saved { browser_width: size.width, window_width: width,
            shifted: position.x - x, expanded: width - size.width });
    } else if !enabled {
        if let Some(old) = saved.as_ref() {
            if old.expanded > 0.0 && !window.is_maximized().map_err(|e| e.to_string())? {
                window.set_size(tauri::LogicalSize::new((size.width - old.expanded).max(960.0), size.height))
                    .map_err(|e| e.to_string())?;
                window.set_position(tauri::LogicalPosition::new(position.x + old.shifted, position.y))
                    .map_err(|e| e.to_string())?;
            }
            *saved = None;
        }
    }
    Ok(match saved.as_ref() {
        Some(old) => serde_json::json!({"width": old.window_width / 2.0, "browserWidth": old.browser_width, "windowWidth": old.window_width}),
        None => serde_json::json!({"width": 0, "browserWidth": 0, "windowWidth": size.width}),
    })
}
