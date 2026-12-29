use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StutterReport {
    elapsed_ms: f64,
    foreground_ms: f64,
    zoom_wheel_count: u32,
    pinch_change_count: u32,
    frame_count: u32,
    wheel_count: u32,
    wheel_flush_count: u32,
    omitted_renders: u32,
    omitted_gaps: u32,
    omitted_tile_frames: u32,
    tile_frames: Vec<[f64; 7]>,
    gaps: Vec<[f64; 2]>,
    renders: Vec<[f64; 19]>,
}

#[tauri::command]
pub fn save_canvas_stutter_capture(
    window: tauri::WebviewWindow,
    report: StutterReport,
) -> Result<String, String> {
    if option_env!("OPENPENCIL_NAV_DIAGNOSTICS") != Some("1") || window.label() != "main" {
        return Err("Canvas stutter logging is not available in this build".into());
    }
    if report.renders.len() > 7200 || report.tile_frames.len() > 7200 || report.gaps.len() > 1000 {
        return Err("Canvas stutter report is too large".into());
    }
    let folder = window
        .app_handle()
        .path()
        .app_log_dir()
        .map_err(|_| "Could not locate the app log folder")?
        .join("Canvas Stutter");
    fs::create_dir_all(&folder).map_err(|_| "Could not create the app log folder")?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "Invalid system time")?
        .as_nanos();
    let file = folder.join(format!("stutter-{stamp}.json"));
    let record = serde_json::json!({
        "schemaVersion": 3,
        "layerCodes": ["scene", "overlays", "full"],
        "renderPathCodes": ["none", "backing", "retained-pictures", "image-backing", "live",
            "picture", "record", "tiled", "tiled-fallback", "wheel-overview", "wheel-exact"],
        "wheelGateCodes": ["not-wheel", "exact-backing", "overview-reuse", "overview-built", "live-content",
            "tiled", "wide-gamut", "viewport-budget", "allocation", "coverage"],
        "renderColumns": ["elapsedMs", "layer", "totalMs", "sceneMs", "labelMs", "overlayMs",
            "flushSubmissionMs", "seedMs", "nodesVisitedCounter", "culledNodesCounter",
            "hiddenTitleCount", "renderPath", "inputToMatchingSceneMsOrMinusOne", "compactTitles",
            "viewportCssWidth", "viewportCssHeight", "deviceScale", "zoom", "wheelGate"],
        "gapColumns": ["elapsedMs", "foregroundRafGapMs"],
        "tileFrameColumns": ["elapsedMs", "visibleTiles", "exactTiles", "fallbackTiles",
            "uncoveredContentAreas", "cancelledJobs", "maxJobMs"],
        "report": report
    });
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut output = opts.open(&file).map_err(|_| "Could not open the stutter log")?;
    serde_json::to_writer(&mut output, &record).map_err(|_| "Could not write the stutter log")?;
    output.flush().map_err(|_| "Could not finish the stutter log")?;
    Ok(file.to_string_lossy().into_owned())
}
