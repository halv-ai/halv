# Fixtures de teste

## `halv-1.0.3-agent-sessions.sqlite3.gz`

Banco SQLite real criado pelo Halv no tag `v1.0.3` (`4c48b04`), com
`Storage::open`. A última migração é `0060_agent_session_headroom_route`.
Contém três sessões fictícias (assinatura Claude, ChatGPT e chave Claude)
e dois turnos por sessão. Não contém dados reais de usuário.

Para regerar, adicione o teste abaixo ao módulo `tests` de
`src-tauri/src/storage/mod.rs` no tag `v1.0.3`. Em `src-tauri`, rode
`HALV_FIXTURE_PATH=/tmp/fixture.sqlite3 cargo test --lib generate_agent_sessions_fixture -- --ignored`.
Comprima o resultado com `gzip -9 -n -c /tmp/fixture.sqlite3`.

```rust
/// Gera a fixture com o esquema do Halv 1.0.3.
#[test]
#[ignore]
fn generate_agent_sessions_fixture() {
    let path = PathBuf::from(std::env::var("HALV_FIXTURE_PATH").expect("HALV_FIXTURE_PATH"));
    let _ = fs::remove_file(&path);
    let storage = Storage::open(&path).expect("storage should open");
    let sessions = [
        (
            "11111111-1111-4111-8111-111111111111",
            "claude",
            "claude_subscription",
            "terminal_embedded",
            Some("aaaaaaaa-0000-4000-8000-000000000001"),
            "exited",
            Some("engine"),
        ),
        (
            "22222222-2222-4222-8222-222222222222",
            "codex",
            "codex_chatgpt",
            "terminal_embedded",
            Some("bbbbbbbb-0000-4000-8000-000000000002"),
            "running",
            Some("direct"),
        ),
        (
            "33333333-3333-4333-8333-333333333333",
            "claude",
            "claude_api_key",
            "gui",
            None,
            "failed",
            None,
        ),
    ];
    for (index, (id, agent_kind, lane, mode, cli_session_id, status, route)) in
        sessions.iter().enumerate()
    {
        storage
            .upsert_agent_session(&AgentSessionRecord {
                id,
                agent_kind,
                lane,
                mode,
                ponytail_mode: None,
                project_id: None,
                conversation_id: None,
                cwd: "/tmp/halv-fixture-project",
                cli_session_id: *cli_session_id,
                custom_title: (index == 0).then_some("Release checks"),
                default_title: &format!("Agent {}", index + 1),
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: index as u64,
                status,
                created_at: &format!("2026-11-2{index}T12:00:00Z"),
                last_active_at: &format!("2026-11-2{index}T12:30:00Z"),
                exit_code: (*status == "exited").then_some(0),
            })
            .expect("session should insert");
        if let Some(route) = route {
            storage
                .set_agent_session_headroom_route(id, route)
                .expect("route should save");
        }
        for turn_index in 0..2 {
            storage
                .insert_agent_session_turn(&AgentSessionTurnRecord {
                    session_id: id,
                    turn_index,
                    input_tokens: 1_000 + turn_index * 10,
                    output_tokens: 200 + turn_index,
                    ponytail_mode: None,
                    cache_read_tokens: 500,
                    cache_creation_tokens: 50,
                    cost_usd: Some(0.01),
                    savings_tokens: Some(300),
                    savings_usd: Some(0.002),
                    pricing_source: Some("model_table"),
                    crux_tokens_saved: 0,
                    savings_source: None,
                    has_message_snapshot: false,
                    created_at: "2026-11-20T12:10:00Z",
                })
                .expect("turn should insert");
        }
    }
    storage
        .connection
        .lock()
        .unwrap()
        .execute_batch("VACUUM")
        .expect("vacuum");
}
```
