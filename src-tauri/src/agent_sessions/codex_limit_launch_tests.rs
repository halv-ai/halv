use super::{
    codex_limit, codex_limit_resume_binding, codex_terminal_notice_binding, launch_spec, AgentKind,
    LaunchSurfaceMode, PonytailMode, ResumeMissing, SessionLane,
};
use crate::wallet::{self, SYSTEM_ACCOUNT_ID};
use serde_json::json;
use std::{fs, path::Path, process::Command};

const THREAD: &str = "00000000-0000-4000-8000-000000000001";
const PRIVATE: &str = "aaaaaaaaaaa1";
const SHARED: &str = "bbbbbbbbbbb2";
const FIXTURE: &str = "HALV_TEST_CODEX_LIMIT_LAUNCH_DIR";

#[test]
fn codex_limit_resume_uses_the_prepared_process_home() {
    if let Some(root) = std::env::var_os(FIXTURE) {
        check_resume_binding(Path::new(&root));
        return;
    }
    // Keep the fixture wallet and launch environment out of other tests.
    let root = std::env::temp_dir().join(format!("halv-codex-home-{:016x}", rand::random::<u64>()));
    let bin = root.join("bin");
    let home = root.join("home");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir(&home).unwrap();
    let program = bin.join(if cfg!(windows) { "codex.exe" } else { "codex" });
    // The test resolves the launch spec but never starts the CLI.
    fs::write(&program, "fixture, not a real CLI").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let mut child = Command::new(std::env::current_exe().unwrap());
    child
        .args([
            "--exact",
            "agent_sessions::codex_limit_launch_tests::codex_limit_resume_uses_the_prepared_process_home",
            "--nocapture",
        ])
        .env_clear()
        .env(FIXTURE, &root)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("CODEX_HOME", home.join(".codex"))
        .env("PATH", &bin);
    #[cfg(windows)]
    if let Some(system_root) = std::env::var_os("SystemRoot") {
        child.env("SystemRoot", system_root);
    }
    let status = child.status().unwrap();
    fs::remove_dir_all(&root).unwrap();
    assert!(status.success());
}

fn check_resume_binding(root: &Path) {
    let registry = root.join("accounts");
    let account_home = |id| registry.join("codex").join(id).join("home");
    let system = root.join("home/.codex");
    let cwd = root.join("work");
    fs::create_dir(&cwd).unwrap();
    fs::create_dir_all(account_home(SHARED)).unwrap();
    let private_rollout = write_refusal(&account_home(PRIVATE), &cwd, "private-turn");
    write_refusal(&system, &cwd, "system-turn");

    let activate = |active: Option<&str>| {
        let records = [PRIVATE, SHARED].map(|id| {
            json!({
                "id": id, "email": format!("{id}@example.invalid"),
                "createdAt": "2026-01-02T00:00:00Z", "updatedAt": "2026-01-02T00:00:00Z",
            })
        });
        fs::write(
            registry.join("wallet.json"),
            json!({
                "version": 1, "codex": {"activeId": active, "accounts": records},
                "claude": {"activeId": null, "accounts": []},
            })
            .to_string(),
        )
        .unwrap();
        wallet::init(root);
    };
    let prepare = |id: Option<&str>, resume: Option<&str>| {
        let lane = SessionLane::CodexChatGpt { proxied: false };
        let account = wallet::session_account(AgentKind::Codex, lane.kind(), id, None)
            .unwrap()
            .unwrap();
        let spec = launch_spec(
            AgentKind::Codex,
            &lane,
            &cwd,
            &Default::default(),
            resume,
            None,
            Some("default"),
            None,
            None,
            "fixture-pane",
            &root.join("halv.sqlite3"),
            None,
            PonytailMode::Off,
            false,
            None,
            None,
            false,
            Default::default(),
            Default::default(),
            false,
            false,
            true,
            ResumeMissing::Fail,
            Some(&account.environment),
        )
        .unwrap();
        if let Some(thread) = resume {
            assert!(spec.args.ends_with(&["resume".into(), thread.into()]));
        } else {
            assert!(!spec.args.iter().any(|arg| arg == THREAD));
        }
        (account, spec)
    };
    let refusal = |spec: &super::LaunchSpec| {
        let (id, sessions) = codex_limit_resume_binding(THREAD, spec)?;
        codex_limit::BoundRollout::resolve(&sessions, &id, &cwd)?
            .current_refusal()
            .map(|row| row.turn_id)
    };

    activate(Some(PRIVATE));
    let private = prepare(None, Some(THREAD));
    let fresh = prepare(None, None);
    let lane = SessionLane::CodexChatGpt { proxied: false }.kind();
    let embedded = LaunchSurfaceMode::Embedded {
        cols: 100,
        rows: 24,
    };
    assert!(
        codex_terminal_notice_binding(AgentKind::Codex, lane, embedded, None, &fresh.1).is_none()
    );
    assert_eq!(
        codex_terminal_notice_binding(AgentKind::Codex, lane, embedded, Some(THREAD), &private.1),
        codex_limit_resume_binding(THREAD, &private.1)
    );
    assert_eq!(private.0.id.as_deref(), Some(PRIVATE));
    assert!(!private.0.pinned);
    // The wallet changes after this spec is prepared. The pane still uses A.
    activate(Some(SHARED));
    let shared = prepare(None, Some(THREAD));
    assert_eq!(shared.0.id.as_deref(), Some(SHARED));
    assert_eq!(
        codex_limit_resume_binding(THREAD, &shared.1).unwrap().1,
        account_home(SHARED).join("sessions")
    );
    assert_eq!(
        account_home(SHARED)
            .join("sessions")
            .canonicalize()
            .unwrap(),
        system.join("sessions").canonicalize().unwrap()
    );
    let pinned = prepare(Some(PRIVATE), Some(THREAD));
    assert!(pinned.0.pinned);
    let system_pinned = prepare(Some(SYSTEM_ACCOUNT_ID), Some(THREAD));
    assert!(system_pinned.0.pinned);
    activate(None);
    let inherited = prepare(None, Some(THREAD));
    assert!(!inherited.1.env.iter().any(|(name, _)| name == "CODEX_HOME"));
    let actual = [
        refusal(&private.1),
        refusal(&shared.1),
        refusal(&pinned.1),
        refusal(&system_pinned.1),
        refusal(&inherited.1),
    ];
    let mut removed = private.1.clone();
    removed.env_remove.push("CODEX_HOME".into());
    let mut relative = private.1.clone();
    relative
        .env
        .iter_mut()
        .find(|(name, _)| name == "CODEX_HOME")
        .unwrap()
        .1 = "relative".into();
    assert!(codex_limit_resume_binding(THREAD, &removed).is_none());
    assert!(codex_limit_resume_binding(THREAD, &relative).is_none());
    fs::remove_file(private_rollout).unwrap();
    assert_eq!(
        (actual.each_ref().map(Option::as_deref), refusal(&private.1).as_deref()),
        ([Some("private-turn"), Some("system-turn"), Some("private-turn"), Some("system-turn"), None], None),
        "Use the selected launch spec, not the same ID in a different root or the desktop's inherited home",
    );
}

fn write_refusal(home: &Path, cwd: &Path, turn: &str) -> std::path::PathBuf {
    use codex_limit::tests::{refused, started, user};
    let day = home.join("sessions/2026/01/02");
    fs::create_dir_all(&day).unwrap();
    let file = day.join(format!("rollout-2026-01-02T00-00-00-{THREAD}.jsonl"));
    let head = json!({"type":"session_meta", "payload":{"id":THREAD, "cwd":cwd}});
    let start = 1_767_312_001;
    fs::write(
        &file,
        format!(
            "{head}\n{}\n{}\n{}\n",
            started(start, turn),
            user(start + 1),
            refused(start + 2, turn)
        ),
    )
    .unwrap();
    file
}
