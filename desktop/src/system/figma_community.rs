use serde::Serialize;
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder,
};

use super::opener::open_new_window_externally;

pub const WINDOW_LABEL: &str = "figma-community";
static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn is_figma(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url
            .host_str()
            .is_some_and(|host| host == "figma.com" || host.ends_with(".figma.com"))
}

#[derive(Clone, Serialize)]
struct RecentPlugin<'a> {
    id: &'a str,
    name: &'a str,
}

/// Only an opened public plugin listing enters Recents. Other pages and URL queries stay private.
fn recent_plugin<'a>(url: &'a Url, title: &'a str) -> Option<RecentPlugin<'a>> {
    if !is_figma(url) {
        return None;
    }
    let mut parts = url.path_segments()?;
    if parts.next()? != "community" || parts.next()? != "plugin" {
        return None;
    }
    let id = parts.next()?;
    if id.is_empty() || id.len() > 24 || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let name = title
        .trim()
        .trim_end_matches(" | Figma Community")
        .trim_end_matches(" | Figma")
        .trim();
    if name.is_empty() || name == "Figma" {
        return None;
    }
    Some(RecentPlugin { id, name })
}

/// The live directory needs a top-level webview. It has no Tauri capability and never navigates
/// to a local origin. Reuse it when the editor opens another search or resource.
#[tauri::command]
pub async fn open_figma_community(app: AppHandle, url: String) -> Result<(), String> {
    let url = Url::parse(&url).map_err(|error| error.to_string())?;
    if !is_figma(&url)
        || url.path_segments().and_then(|mut parts| parts.next()) != Some("community")
    {
        return Err("Expected a Figma Community address".into());
    }
    let _opening = OPENING.lock().await;
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window
            .navigate(url)
            .and_then(|()| window.unminimize())
            .and_then(|()| window.set_focus())
            .map_err(|error| error.to_string())?;
        return Ok(());
    }
    let browsing = app.clone();
    let external = open_new_window_externally(app.clone());
    WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::External(url))
        .title("Figma Community")
        .incognito(cfg!(feature = "native-test"))
        .inner_size(1080.0, 760.0)
        .min_inner_size(400.0, 360.0)
        .center()
        .on_navigation(is_figma)
        .on_new_window(move |url, features| {
            if !is_figma(&url) {
                return external(url, features);
            }
            if let Some(window) = browsing.get_webview_window(WINDOW_LABEL) {
                let _ = window.navigate(url);
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(|window, title| {
            if let Ok(url) = window.url() {
                if let Some(plugin) = recent_plugin(&url, &title) {
                    let _ = window.emit_to("main", "figma-community:plugin", plugin);
                }
            }
        })
        .build()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_only_public_plugin_pages() {
        let url =
            Url::parse("https://www.figma.com/community/plugin/735098390272716381/iconify?q=icons")
                .unwrap();
        let plugin = recent_plugin(&url, "Iconify | Figma").unwrap();
        assert_eq!((plugin.id, plugin.name), ("735098390272716381", "Iconify"));
        assert!(recent_plugin(&url, "Figma").is_none());
        for address in [
            "https://www.figma.com/community/file/123",
            "https://www.figma.com/community/search?query=design",
            "https://www.figma.com/community/plugin/example",
        ] {
            assert!(recent_plugin(&Url::parse(address).unwrap(), "A title").is_none());
        }
    }

    #[test]
    fn permits_only_https_navigation_on_figma() {
        assert!(is_figma(
            &Url::parse("https://www.figma.com/community").unwrap()
        ));
        for address in [
            "http://www.figma.com/",
            "https://figma.com.example.org/",
            "tauri://localhost",
            "https://tauri.localhost/",
            "https://user@figma.com/",
            "https://figma.com:3100/",
        ] {
            assert!(!is_figma(&Url::parse(address).unwrap()));
        }
    }
}
