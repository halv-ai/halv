use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::{io, path::Path};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Thread {
    id: String,
    title: String,
    agent: Option<String>,
    updated_at: String,
}
#[derive(Serialize)]
struct Threads {
    schema: u8,
    threads: Vec<Thread>,
}

pub(super) fn open(path: &Path) -> io::Result<Connection> {
    // A read-only SQLite handle can still create WAL sidecars on a closed database.
    // Immutable mode skips those, but must never hide uncheckpointed live rows.
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY;
    let db = if Path::new(&wal).try_exists()? {
        let mut shm = path.as_os_str().to_owned();
        shm.push("-shm");
        if !Path::new(&shm).try_exists()? {
            return Err(io::Error::other(
                "Incomplete Halv database sidecars. Open the Halv app once, then try again.",
            ));
        }
        Connection::open_with_flags(path, flags)
    } else {
        let mut uri = url::Url::from_file_path(path.canonicalize()?)
            .map_err(|_| io::Error::other("Invalid database path"))?;
        uri.set_query(Some("immutable=1"));
        Connection::open_with_flags(uri.as_str(), flags | OpenFlags::SQLITE_OPEN_URI)
    }
    .map_err(io::Error::other)?;
    db.execute_batch("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;")
        .map_err(io::Error::other)?;
    Ok(db)
}

fn list(db: &Connection) -> rusqlite::Result<Vec<Thread>> {
    let columns = db.prepare("SELECT * FROM conversations LIMIT 0")?;
    let column = |name: &str| {
        if columns.column_index(name).is_ok() {
            name.to_owned()
        } else {
            "NULL".into()
        }
    };
    let sql = format!(
        "SELECT id, title, {}, updated_at FROM conversations
         WHERE {} IS NULL AND COALESCE({}, 0) = 0
         ORDER BY updated_at DESC, id",
        column("agent_backend"),
        column("archived_at"),
        column("draft_only")
    );
    let mut statement = db.prepare(&sql)?;
    let rows = statement.query_map([], |row| {
        let backend: Option<String> = row.get(2)?;
        let agent = backend
            .as_deref()
            .and_then(|s| s.strip_suffix("_session"))
            .map(String::from);
        Ok(Thread {
            id: row.get(0)?,
            title: row.get(1)?,
            agent,
            updated_at: row.get(3)?,
        })
    })?;
    rows.collect()
}

pub(super) fn read(path: &Path, json: bool) -> io::Result<String> {
    let threads = list(&open(path)?).map_err(io::Error::other)?;
    if json {
        return Ok(serde_json::to_string(&Threads { schema: 1, threads })?);
    }
    if threads.is_empty() {
        return Ok("No threads.".into());
    }
    Ok(super::table(
        ["ID", "TITLE", "AGENT", "UPDATED"],
        threads.into_iter().map(|t| {
            [
                t.id,
                t.title,
                t.agent.unwrap_or_else(|| "-".into()),
                t.updated_at,
            ]
        }),
    ))
}
