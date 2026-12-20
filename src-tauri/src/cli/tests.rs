use super::*;
use crate::storage::{Storage, DB_FILENAME};
use rusqlite::Connection;
use std::{collections::BTreeSet, fs};

pub(super) struct Temp(pub PathBuf);
impl Temp {
    pub(super) fn new() -> Self {
        let dir = env::temp_dir().join(format!("hc-{}", &crate::storage::new_uuid_v4()[..10]));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn files(&self) -> BTreeSet<OsString> {
        fs::read_dir(&self.0)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

pub(super) fn invoke(dir: &Path, args: &[&str]) -> (i32, String, String) {
    invoke_with_timeout(dir, args, TIMEOUT)
}

pub(super) fn invoke_with_timeout(
    dir: &Path,
    args: &[&str],
    timeout: Duration,
) -> (i32, String, String) {
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let args = [OsString::from("--data-dir"), dir.as_os_str().to_owned()]
        .into_iter()
        .chain(args.iter().map(OsString::from));
    let code = run(args, &mut out, &mut err, timeout);
    (
        code,
        String::from_utf8(out).unwrap(),
        String::from_utf8(err).unwrap(),
    )
}

#[test]
fn arguments() {
    for (name, command) in [
        ("panes", Command::Panes),
        ("threads", Command::Threads),
        ("status", Command::Status),
    ] {
        let parsed = parse(
            ["--data-dir", "my data", name, "--json"]
                .into_iter()
                .map(Into::into),
        )
        .unwrap();
        assert_eq!(parsed.dir, Some("my data".into()));
        assert_eq!(parsed.command, command);
        assert!(parsed.json);
        assert!(!parse([name].into_iter().map(Into::into)).unwrap().json);
    }
    for name in ["--help", "-h", "--version"] {
        let mut out = Vec::new();
        assert_eq!(
            run([name.into()].into_iter(), &mut out, io::sink(), TIMEOUT),
            0
        );
        assert!(String::from_utf8(out)
            .unwrap()
            .contains(if name == "--version" { VERSION } else { USAGE }));
    }
    for args in [
        "",
        "foo",
        "--bad",
        "panes --bad",
        "status --json --json",
        "--data-dir",
        "--data-dir a --data-dir b panes",
        "threads status",
    ] {
        let mut err = Vec::new();
        assert_eq!(
            run(
                args.split_whitespace().map(Into::into),
                io::sink(),
                &mut err,
                TIMEOUT,
            ),
            2
        );
        assert!(String::from_utf8(err).unwrap().contains(USAGE));
    }
}

#[test]
fn threads_are_read_only() {
    let dir = Temp::new();
    let path = dir.0.join(DB_FILENAME);
    drop(Storage::open(&path).unwrap());
    let db = Connection::open(&path).unwrap();
    db.execute_batch("INSERT INTO conversations(id,title,model,created_at,updated_at,agent_backend,archived_at,draft_only) VALUES
        ('a','Old','m','t','2026-01-01T00:00:00Z',NULL,NULL,0),
        ('b','New','m','t','2026-02-01T00:00:00Z','codex_session',NULL,0),
        ('c','Archived','m','t','2026-03-01T00:00:00Z',NULL,123,0),
        ('d','Draft','m','t','2026-04-01T00:00:00Z',NULL,NULL,1)").unwrap();
    let golden = concat!(
        r#"{"schema":1,"threads":[{"id":"b","title":"New","agent":"codex","updatedAt":"2026-02-01T00:00:00Z"},{"id":"a","title":"Old","agent":null,"updatedAt":"2026-01-01T00:00:00Z"}]}"#,
        "\n"
    );
    let check = || {
        let bytes = fs::read(&path).unwrap();
        let files = dir.files();
        assert_eq!(
            invoke(&dir.0, &["threads", "--json"]),
            (0, golden.into(), String::new())
        );
        assert_eq!(invoke(&dir.0,&["threads"]).1,"ID  TITLE  AGENT  UPDATED\nb   New    codex  2026-02-01T00:00:00Z\na   Old    -      2026-01-01T00:00:00Z\n");
        let reader = threads::open(&path).unwrap();
        let error=reader.execute("INSERT INTO conversations(id,title,model,created_at,updated_at) VALUES ('x','x','m','t','t')",[]).unwrap_err();
        assert_eq!(
            error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ReadOnly)
        );
        drop(reader);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(dir.files(), files);
    };
    check();
    drop(db);
    check();
}

#[test]
fn missing_and_old_storage() {
    let dir = Temp::new();
    let (code, out, err) = invoke(&dir.0, &["threads", "--json"]);
    assert_eq!(code, 4);
    assert!(err.contains("No Halv data") && out.is_empty() && dir.files().is_empty());
    let db = Connection::open(dir.0.join(DB_FILENAME)).unwrap();
    db.execute_batch("CREATE TABLE conversations(id TEXT,title TEXT,updated_at TEXT)")
        .unwrap();
    assert_eq!(invoke(&dir.0, &["threads"]).1, "No threads.\n");
    db.execute_batch("INSERT INTO conversations VALUES('1','Old','t')")
        .unwrap();
    assert!(invoke(&dir.0, &["threads", "--json"])
        .1
        .contains("\"agent\":null"));
}

#[cfg(unix)]
#[test]
fn offline() {
    let dir = Temp::new();
    for cmd in ["panes", "status"] {
        let (code, out, err) = invoke(&dir.0, &[cmd, "--json"]);
        assert_eq!(code, 3);
        assert_eq!(err, format!("{OFFLINE}\n"));
        if cmd == "status" {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&out).unwrap(),
                serde_json::json!({"schema":1,"cliVersion":VERSION,"appVersion":null,"running":false,"panes":{"idle":0,"running":0,"waiting":0}})
            );
        } else {
            assert!(out.is_empty())
        }
    }
    assert!(dir.files().is_empty());
}

#[test]
fn table_strips_control_characters() {
    let title = "a\x1b]52;c;aGk=\x07b\u{9b}2Jc\r\nd";
    let out = table(
        ["ID", "TITLE"],
        [["1".to_string(), title.to_string()]].into_iter(),
    );
    assert!(
        !out.contains(|c: char| c.is_control() && c != '\n'),
        "{out:?}"
    );
    assert_eq!(out.lines().nth(1), Some("1   a ]52;c;aGk= b 2Jc  d"));
}
