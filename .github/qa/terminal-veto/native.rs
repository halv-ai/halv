static QA_DESTINATION_PREPARES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
static QA_NATIVE_ROUTE_CHECKS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

pub(crate) fn qa_run_terminal_veto(app: AppHandle, direction: String) {
    tauri::async_runtime::spawn(async move {
        let result = qa_terminal_veto(&app, &direction).await;
        match result {
            Ok(evidence) => {
                let serialized = serde_json::to_string(&evidence).expect("serialize QA evidence");
                println!("QA370_RESULT {serialized}");
                app.exit(0);
            }
            Err(error) => {
                eprintln!("QA370_FAILED {direction}: {error}");
                app.exit(1);
            }
        }
    });
}

async fn qa_terminal_veto(
    app: &AppHandle,
    direction: &str,
) -> AgentSessionResult<serde_json::Value> {
    let (source, destination, expected) = match direction {
        "claude-to-codex" => (AgentKind::Claude, AgentKind::Codex,
            "Codex cannot guarantee subscription-only usage for this turn. The current pane stays open."),
        "codex-to-claude" => (AgentKind::Codex, AgentKind::Claude,
            "Codex did not confirm the subscription account used for the refused turn. The current pane stays open."),
        _ => return Err("Invalid QA direction".into()),
    };
    let lane = |provider| match provider {
        AgentKind::Claude => SessionLane::ClaudeSubscription,
        AgentKind::Codex => SessionLane::CodexChatGpt { proxied: false },
        _ => unreachable!(),
    };
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    let history_path = cwd.join("history.jsonl");
    let history = std::fs::read(&history_path).map_err(|error| error.to_string())?;
    let cwd = cwd.to_string_lossy().into_owned();
    let before = agent_terminal_create(
        app.clone(),
        app.state(),
        app.state(),
        app.state(),
        app.state(),
        app.state(),
        source,
        lane(source),
        cwd.clone(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .map_err(|error| format!("Starting source PTY: {error}"))?;
    let original = qa_wait_for_scrollback(app, &before.id, "QA370-HISTORY").await?;
    let rejection = agent_terminal_create(
        app.clone(),
        app.state(),
        app.state(),
        app.state(),
        app.state(),
        app.state(),
        destination,
        lane(destination),
        cwd,
        None,
        None,
        None,
        None,
        None,
        Some("QA370-CONTEXT-MUST-NOT-SEND".into()),
        before.cli_session_id.clone(),
        None,
        Some(before.id.clone()),
        None,
        None,
        None,
        Some("qa370-synthetic-destination".into()),
        Some(LimitContinuation::ResumeAndContinue),
        Some("qa370-unproved-refusal".into()),
        Some(true),
    )
    .await
    .err()
    .ok_or("Unexpectedly launched the destination")?;
    if rejection != expected {
        return Err(format!("Unexpected veto: {rejection}"));
    }
    let agent_sessions = agent_session_list(app.state())?;
    let terminal_sessions = terminal::terminal_list(app.state())?;
    let preserved = terminal::terminal_attach(app.state(), before.id.clone())?;
    let current_history = std::fs::read(&history_path).map_err(|error| error.to_string())?;
    if agent_sessions.len() != 1
        || agent_sessions[0].id != before.id
        || agent_sessions[0].pid != before.pid
        || agent_sessions[0].status != "running"
        || terminal_sessions.len() != 1
        || preserved.session.id != before.id
        || preserved.session.pid != original.session.pid
        || preserved.session.status != "running"
        || preserved.scrollback != original.scrollback
        || current_history != history
    {
        return Err("The source session or its history changed".into());
    }
    if QA_NATIVE_ROUTE_CHECKS.load(Ordering::SeqCst) != 1
        || QA_DESTINATION_PREPARES.load(Ordering::SeqCst) != 0
    {
        return Err("The continuation did not stop at the first native route check".into());
    }
    terminal::terminal_write(
        app.clone(),
        app.state(),
        app.state(),
        before.id.clone(),
        "qa370-pty-alive\r".into(),
        None,
        None,
    )
    .await?;
    let after = qa_wait_for_scrollback(app, &before.id, "QA370-ACK:qa370-pty-alive").await?;
    if after.session.pid != original.session.pid {
        return Err("The PTY acknowledgement came from a different process".into());
    }
    Ok(serde_json::json!({
        "direction": direction, "veto": rejection, "sourceSession": before.id,
        "sourcePID": after.session.pid, "sourceStatus": after.session.status,
        "nativeRouteChecks": 1, "destinationPrepares": 0, "sameHistoryAndScrollback": true,
        "sourcePTYResponded": true
    }))
}

async fn qa_wait_for_scrollback(
    app: &AppHandle,
    id: &str,
    marker: &str,
) -> AgentSessionResult<terminal::TerminalAttach> {
    for _ in 0..100 {
        let frame = terminal::terminal_attach(app.state(), id.to_string())?;
        if frame.scrollback.contains(marker) {
            return Ok(frame);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(format!("Source PTY did not produce {marker}"))
}
