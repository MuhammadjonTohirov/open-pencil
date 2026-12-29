//! Update the changed parts of an existing native document in one SQLite transaction.
use std::path::{Path, PathBuf};

use percent_encoding::percent_decode_str;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::utils::config::FsScope;
use tauri_plugin_fs::FsExt;

const APPLICATION_ID: i64 = 0x4f504e43;

#[derive(Debug, Deserialize)]
struct FileGrant {
    path: PathBuf,
}

/// Share the file permission of the corresponding plugin-fs command.
fn scoped_document(
    webview: &tauri::Webview,
    requested: &Path,
    operation: &str,
) -> Result<PathBuf, String> {
    let path = requested.canonicalize().map_err(|e| e.to_string())?;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("openpencil"))
    {
        return Err("Expected an .openpencil file".into());
    }
    let resolved = webview
        .resolve_command_scope::<FileGrant>("fs", operation)
        .map_err(|e| e.to_string())?
        .ok_or("File access is unavailable")?;
    let global = resolved.global_scope();
    let command = resolved.command_scope();
    let scope = tauri::fs::Scope::new(
        webview,
        &FsScope::Scope {
            allow: global
                .allows()
                .iter()
                .chain(command.allows())
                .map(|p| p.path.clone())
                .collect(),
            deny: global
                .denies()
                .iter()
                .chain(command.denies())
                .map(|p| p.path.clone())
                .collect(),
            require_literal_leading_dot: None,
        },
    )
    .map_err(|e| e.to_string())?;
    let granted = webview.fs_scope();
    for name in [requested, path.as_path()] {
        if scope.is_forbidden(name)
            || granted.is_forbidden(name)
            || !(scope.is_allowed(name) || granted.is_allowed(name))
        {
            return Err("Document is outside the permitted file scope".into());
        }
    }
    Ok(path)
}

fn take<'a>(bytes: &mut &'a [u8], len: usize) -> Result<&'a [u8], &'static str> {
    let (field, rest) = bytes
        .split_at_checked(len)
        .ok_or("Incomplete document update")?;
    *bytes = rest;
    Ok(field)
}

fn validate_document(db: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    let id: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if id != APPLICATION_ID || version != 1 {
        return Err("Unsupported OpenPencil document".into());
    }
    let unexpected: i64 = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')) OR (SELECT count(*) FROM pragma_table_list WHERE schema='main' AND type='table' AND name IN ('parts','document')) != 2", [], |r| r.get(0))?;
    if unexpected != 0 {
        return Err("Invalid OpenPencil document schema".into());
    }
    Ok(())
}

/// Read just the cover row, allowing an original archive thumbnail in older files.
fn read_thumbnail(db: &Connection) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    const MAX_THUMBNAIL_BYTES: i64 = 16 * 1024 * 1024;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON")?;
    validate_document(db)?;
    for name in ["thumbnail.png", "asset/thumbnail.png"] {
        let bytes: Option<Vec<u8>> = db.query_row(
            "SELECT CASE WHEN typeof(data)='blob' AND length(data) <= ?2 THEN data ELSE X'' END FROM parts WHERE name=?1",
            params![name, MAX_THUMBNAIL_BYTES],
            |row| row.get(0),
        ).optional()?;
        if let Some(cover) = bytes {
            return Ok(cover);
        }
    }
    Ok(Vec::new())
}

#[tauri::command]
pub async fn read_openpencil_thumbnail(
    webview: tauri::Webview,
    path: PathBuf,
) -> Result<Response, String> {
    let path = scoped_document(&webview, &path, "read_file")?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| e.to_string())?;
        read_thumbnail(&db)
            .map(Response::new)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn apply(
    db: &mut Connection,
    expected: &str,
    revision: &str,
    mut bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    validate_document(&tx)?;
    if tx.execute(
        "UPDATE document SET revision=?1 WHERE id=1 AND revision=?2",
        params![revision, expected],
    )? != 1
    {
        return Err("This document changed on disk. Reopen it or use Save As.".into());
    }
    {
        let mut put = tx.prepare("INSERT INTO parts(name,data) VALUES(?1,?2) ON CONFLICT(name) DO UPDATE SET data=excluded.data")?;
        let mut remove = tx.prepare("DELETE FROM parts WHERE name=?")?;
        while !bytes.is_empty() {
            let key_len = u32::from_le_bytes(take(&mut bytes, 4)?.try_into()?) as usize;
            let len = u32::from_le_bytes(take(&mut bytes, 4)?.try_into()?);
            let name = std::str::from_utf8(take(&mut bytes, key_len)?)?;
            if len == u32::MAX {
                remove.execute([name])?;
            } else {
                put.execute(params![name, take(&mut bytes, len as usize)?])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

#[tauri::command]
pub async fn update_openpencil_document(
    webview: tauri::Webview,
    request: Request<'_>,
) -> Result<(), String> {
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .ok_or("Missing document header")
    };
    let path = percent_decode_str(header("x-document-path")?)
        .decode_utf8()
        .map_err(|e| e.to_string())?;
    let path = scoped_document(&webview, Path::new(path.as_ref()), "write_file")?;
    let expected = header("x-document-base")?.to_string();
    let revision = header("x-document-revision")?.to_string();
    if [&expected, &revision]
        .iter()
        .any(|v| v.len() != 32 || !v.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err("Invalid document revision".into());
    }
    let InvokeBody::Raw(body) = request.body() else {
        return Err("Expected document bytes".into());
    };
    let bytes = body.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| e.to_string())?;
        apply(&mut db, &expected, &revision, &bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(name: &str, data: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&(name.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&(data.len() as u32).to_le_bytes());
        bytes.extend_from_slice(name.as_bytes());
        bytes.extend_from_slice(data);
        bytes
    }

    #[test]
    fn thumbnails_prefer_the_native_cover_including_an_empty_cover() {
        let db = Connection::open_in_memory().unwrap();
        db.pragma_update(None, "application_id", APPLICATION_ID)
            .unwrap();
        db.execute_batch(
            "PRAGMA user_version=1;
             CREATE TABLE document(id INTEGER PRIMARY KEY, revision TEXT);
             CREATE TABLE parts(name TEXT PRIMARY KEY, data BLOB) WITHOUT ROWID;
             INSERT INTO parts VALUES('asset/thumbnail.png', X'01');",
        )
        .unwrap();
        assert_eq!(read_thumbnail(&db).unwrap(), vec![1]);
        for (value, expected) in [
            ("X'02'", vec![2]),
            ("X''", vec![]),
            ("zeroblob(16777217)", vec![]),
        ] {
            db.pragma_update(None, "query_only", false).unwrap();
            db.execute_batch(&format!(
                "INSERT OR REPLACE INTO parts VALUES('thumbnail.png', {value})"
            ))
            .unwrap();
            assert_eq!(read_thumbnail(&db).unwrap(), expected);
        }
    }

    #[test]
    fn small_edits_commit_together_and_stale_or_incomplete_edits_roll_back() {
        let mut db = Connection::open_in_memory().unwrap();
        db.pragma_update(None, "application_id", APPLICATION_ID)
            .unwrap();
        db.execute_batch(
            "PRAGMA user_version=1;
          CREATE TABLE document(id INTEGER PRIMARY KEY, revision TEXT);
          CREATE TABLE parts(name TEXT PRIMARY KEY, data BLOB) WITHOUT ROWID;
          INSERT INTO document VALUES(1, 'first');
          INSERT INTO parts VALUES('asset/image', X'0102');",
        )
        .unwrap();
        apply(&mut db, "first", "second", &edit("canvas/3", &[9])).unwrap();
        let mut bad = edit("canvas/3", &[8]);
        bad.extend_from_slice(&[1, 2]);
        assert!(apply(&mut db, "second", "third", &bad).is_err());
        assert!(apply(&mut db, "first", "third", &edit("canvas/3", &[7])).is_err());
        let revision: String = db
            .query_row("SELECT revision FROM document", [], |r| r.get(0))
            .unwrap();
        let data = |name| {
            db.query_row("SELECT data FROM parts WHERE name=?", [name], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .unwrap()
        };
        assert_eq!(revision, "second");
        assert_eq!(data("canvas/3"), vec![9]);
        assert_eq!(data("asset/image"), vec![1, 2]);
    }
}
