//! Offline replay of the Claude and Responses SSE readers.
//!
//! The same byte stream must give the same outcome however the network splits
//! it: every valid text delta reaches the UI once and in order, the error (or
//! completion) comes after it, and reopening the conversation shows exactly
//! one assistant answer with the full text. No proxy, Headroom or credentials
//! are involved: the production readers consume an in-memory body whose chunk
//! boundaries the test controls.

use super::*;

const FIRST: &str = "Olá, ";
const SECOND: &str = "mundo 🧪!";
const EXPECTED: &str = "Olá, mundo 🧪!";
const PROVIDER_FAILURE: &str = "synthetic provider failure";
const MALFORMED_FRAME: &str = "data: {\r\n\r\n";
const INVALID_JSON: &str = "invalid SSE JSON payload:";

#[derive(Clone, Copy, Debug)]
enum Provider {
    Responses,
    Claude,
}

impl Provider {
    fn model(self) -> &'static str {
        match self {
            Self::Responses => DEFAULT_MODEL,
            Self::Claude => "claude-sonnet-4-6",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ending {
    /// Two valid deltas, then a frame whose JSON does not parse.
    Malformed,
    /// Two valid deltas, then an explicit provider error event (control).
    ProviderError,
    /// Two valid deltas, then the provider's normal completion (control).
    Complete,
    /// Normal completion followed by a broken frame: the stream is already
    /// over, so the trailing bytes are ignored under every chunking.
    CompleteThenMalformed,
}

fn sse(value: Value) -> String {
    format!("data: {value}\r\n\r\n")
}

/// Returns the wire bytes plus the offsets right after the first delta frame
/// and right after the second one.
fn fixture(provider: Provider, ending: Ending) -> (String, usize, usize) {
    let delta = |text: &str| match provider {
        Provider::Responses => sse(json!({"type": "response.output_text.delta", "delta": text})),
        Provider::Claude => sse(json!({
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": text}
        })),
    };
    let mut wire = match provider {
        Provider::Responses => sse(json!({"type": "response.created"})),
        Provider::Claude => [
            sse(json!({"type": "message_start", "message": {"content": []}})),
            sse(json!({
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""}
            })),
        ]
        .concat(),
    };
    wire.push_str(&delta(FIRST));
    let first_end = wire.len();
    wire.push_str(&delta(SECOND));
    let text_end = wire.len();
    let completion = match provider {
        Provider::Responses => sse(json!({"type": "response.completed", "response": {}})),
        Provider::Claude => [
            sse(json!({"type": "content_block_stop", "index": 0})),
            sse(json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}})),
            sse(json!({"type": "message_stop"})),
        ]
        .concat(),
    };
    let tail = match (provider, ending) {
        (_, Ending::Malformed) => MALFORMED_FRAME.to_string(),
        (Provider::Responses, Ending::ProviderError) => {
            sse(json!({"type": "error", "message": PROVIDER_FAILURE}))
        }
        (Provider::Claude, Ending::ProviderError) => {
            sse(json!({"type": "error", "error": {"message": PROVIDER_FAILURE}}))
        }
        (_, Ending::Complete) => completion,
        (_, Ending::CompleteThenMalformed) => format!("{completion}{MALFORMED_FRAME}"),
    };
    wire.push_str(&tail);
    (wire, first_end, text_end)
}

fn layouts(wire: &str, first_end: usize, text_end: usize) -> Vec<(&'static str, Vec<Vec<u8>>)> {
    let bytes = wire.as_bytes();
    let cut = |points: &[usize]| {
        let mut start = 0;
        points
            .iter()
            .copied()
            .chain([bytes.len()])
            .map(|end| {
                let chunk = bytes[start..end].to_vec();
                start = end;
                chunk
            })
            .collect::<Vec<_>>()
    };
    let inside_emoji = wire.find('🧪').expect("fixture has an emoji") + 1;
    assert!(!wire.is_char_boundary(inside_emoji));
    // Between "\r\n\r" and the final "\n" of the second delta's delimiter.
    let inside_delimiter = text_end - 1;
    assert_eq!(&wire[text_end - 4..text_end], "\r\n\r\n");
    vec![
        ("coalesced", vec![bytes.to_vec()]),
        ("after-first-delta", cut(&[first_end])),
        ("after-both-deltas", cut(&[text_end])),
        ("split-utf8", cut(&[inside_emoji])),
        ("split-delimiter", cut(&[inside_delimiter])),
        ("split-tail-body", cut(&[text_end + 7])),
        ("fixed-7", bytes.chunks(7).map(<[u8]>::to_vec).collect()),
        ("bytewise", bytes.chunks(1).map(<[u8]>::to_vec).collect()),
    ]
}

/// An accepted HTTP response whose body yields exactly `chunks`.
fn chunked_response(chunks: Vec<Vec<u8>>) -> reqwest::Response {
    let stream = futures_util::stream::iter(chunks.into_iter().map(Ok::<_, std::io::Error>));
    reqwest::Response::from(tauri::http::Response::new(reqwest::Body::wrap_stream(
        stream,
    )))
}

#[derive(Default)]
struct Probe(std::sync::Mutex<Vec<ChatDeltaPayload>>);

impl ChatDeltaEmitter for Probe {
    fn emit_chat_delta(&self, payload: ChatDeltaPayload) -> Result<(), String> {
        self.0.lock().expect("probe lock").push(payload);
        Ok(())
    }
}

impl Probe {
    fn kinds_and_text(&self) -> Vec<(ChatDeltaKind, Option<String>)> {
        self.0
            .lock()
            .expect("probe lock")
            .iter()
            .map(|payload| (payload.kind.clone(), payload.text.clone()))
            .collect()
    }
}

/// Runs the production reader for `provider` over `chunks`, emitting deltas
/// into `probe` exactly as it would emit them to the webview.
async fn replay(provider: Provider, chunks: Vec<Vec<u8>>, probe: &Probe) -> ChatResult<String> {
    let response = chunked_response(chunks);
    let mut budget = request_stream_budget();
    let mut tool_budget = ToolBudget::Unlimited;
    let cancel = Arc::new(AtomicBool::new(false));
    match provider {
        Provider::Responses => {
            let mut history = Vec::new();
            let mut progress = StreamAttemptProgress::default();
            read_responses_sse_response(
                probe,
                response,
                "conversation-1",
                &mut history,
                &mut budget,
                &mut tool_budget,
                &mut progress,
                true,
                cancel,
            )
            .await
            .map(|single| single.assistant_text)
        }
        Provider::Claude => read_claude_sse_response(
            probe,
            response,
            "conversation-1",
            &mut budget,
            &mut tool_budget,
            true,
            cancel,
        )
        .await
        .map(|single| single.assistant_text),
    }
}

struct ScratchDir(PathBuf);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Persists the turn outcome the way `run_registered_chat_turn` does, closes
/// the database, reopens it and returns the assistant rows found there.
fn persist_and_reopen(
    probe: &Probe,
    provider: Provider,
    outcome: &ChatResult<String>,
) -> Vec<StoredMessage> {
    let dir = std::env::temp_dir().join(format!("halv-stream-partial-{}", storage::new_uuid_v4()));
    std::fs::create_dir_all(&dir).expect("scratch dir");
    let scratch = ScratchDir(dir);
    let path = scratch.0.join("chat.sqlite");
    let conversation_id = {
        let storage = Storage::open(&path).expect("open storage");
        let id = storage
            .ensure_conversation(None, "synthetic question", provider.model(), None)
            .expect("conversation");
        match outcome {
            Ok(text) => persist_success_before_terminal_delta(
                probe,
                &storage,
                &id,
                None,
                provider.model(),
                &StreamSuccess {
                    assistant_text: text.clone(),
                    usage: None,
                    service_tier: None,
                    fast_mode_fallback: false,
                },
                None,
                None,
                TurnSavings::default(),
            ),
            Err(error) => persist_error_before_terminal_delta(
                probe,
                &storage,
                &id,
                None,
                provider.model(),
                error,
                None,
                TurnSavings::default(),
            ),
        }
        .expect("persist turn outcome");
        id
    };
    let reopened = Storage::open(&path).expect("reopen storage");
    let messages = reopened
        .get_messages(&conversation_id)
        .expect("reopened messages");
    // A second read (the UI reloads after the terminal delta) sees the same row.
    let again = reopened
        .get_messages(&conversation_id)
        .expect("reread messages");
    assert_eq!(
        messages.iter().map(|m| &m.id).collect::<Vec<_>>(),
        again.iter().map(|m| &m.id).collect::<Vec<_>>()
    );
    messages
        .into_iter()
        .filter(|message| message.role == "assistant")
        .collect()
}

async fn verify(provider: Provider, ending: Ending) {
    let (wire, first_end, text_end) = fixture(provider, ending);
    let mut failures = Vec::new();
    for (layout, chunks) in layouts(&wire, first_end, text_end) {
        assert_eq!(
            chunks.concat(),
            wire.as_bytes(),
            "{layout}: same byte stream"
        );
        let probe = Probe::default();
        let outcome = replay(provider, chunks, &probe).await;

        match (&outcome, ending) {
            (Err(error), Ending::Malformed) => {
                assert!(
                    error.message.starts_with(INVALID_JSON),
                    "{provider:?}/{layout}: {}",
                    error.message
                );
                assert!(!error.retryable, "{provider:?}/{layout}: not retried");
            }
            (Err(error), Ending::ProviderError) => {
                assert_eq!(error.message, PROVIDER_FAILURE, "{provider:?}/{layout}");
                assert!(!error.retryable, "{provider:?}/{layout}: not retried");
            }
            (Ok(_), Ending::Complete | Ending::CompleteThenMalformed) => {}
            (other, _) => panic!("{provider:?}/{ending:?}/{layout}: unexpected outcome {other:?}"),
        }
        let streamed_text = match &outcome {
            Ok(text) => text.clone(),
            Err(error) => error.partial_text.clone(),
        };

        let rows = persist_and_reopen(&probe, provider, &outcome);
        let emitted = probe.kinds_and_text();
        let deltas = emitted
            .iter()
            .filter(|(kind, _)| *kind == ChatDeltaKind::Delta)
            .map(|(_, text)| text.clone().unwrap_or_default())
            .collect::<Vec<_>>();
        let terminal = emitted
            .iter()
            .position(|(kind, _)| matches!(kind, ChatDeltaKind::Done | ChatDeltaKind::Error));
        let terminal_count = emitted
            .iter()
            .filter(|(kind, _)| matches!(kind, ChatDeltaKind::Done | ChatDeltaKind::Error))
            .count();
        let expected_terminal = if outcome.is_ok() {
            ChatDeltaKind::Done
        } else {
            ChatDeltaKind::Error
        };

        let ok = streamed_text == EXPECTED
            // Each valid delta reaches the UI once, in order...
            && deltas == [FIRST, SECOND]
            // ...followed by exactly one terminal event of the right kind.
            && terminal_count == 1
            && terminal == Some(emitted.len() - 1)
            && emitted.last().map(|(kind, _)| kind) == Some(&expected_terminal)
            // Reopening shows exactly one, complete answer marked as it ended.
            && rows.len() == 1
            && rows[0].content == EXPECTED
            && rows[0].error == outcome.is_err();
        if !ok {
            failures.push(format!(
                "{layout}: text={streamed_text:?} deltas={deltas:?} emitted={emitted:?} rows={:?}",
                rows.iter()
                    .map(|row| (row.content.clone(), row.error))
                    .collect::<Vec<_>>()
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{provider:?}/{ending:?} lost or duplicated text:\n{}",
        failures.join("\n")
    );
}

#[tokio::test(flavor = "current_thread")]
async fn responses_malformed_frame_keeps_every_valid_delta_under_any_chunking() {
    verify(Provider::Responses, Ending::Malformed).await;
}

#[tokio::test(flavor = "current_thread")]
async fn claude_malformed_frame_keeps_every_valid_delta_under_any_chunking() {
    verify(Provider::Claude, Ending::Malformed).await;
}

#[tokio::test(flavor = "current_thread")]
async fn responses_provider_error_control_keeps_text() {
    verify(Provider::Responses, Ending::ProviderError).await;
}

#[tokio::test(flavor = "current_thread")]
async fn claude_provider_error_control_keeps_text() {
    verify(Provider::Claude, Ending::ProviderError).await;
}

#[tokio::test(flavor = "current_thread")]
async fn responses_completion_control() {
    verify(Provider::Responses, Ending::Complete).await;
}

#[tokio::test(flavor = "current_thread")]
async fn claude_completion_control() {
    verify(Provider::Claude, Ending::Complete).await;
}

#[tokio::test(flavor = "current_thread")]
async fn responses_ignores_bytes_after_completion_under_any_chunking() {
    verify(Provider::Responses, Ending::CompleteThenMalformed).await;
}

#[tokio::test(flavor = "current_thread")]
async fn claude_ignores_bytes_after_completion_under_any_chunking() {
    verify(Provider::Claude, Ending::CompleteThenMalformed).await;
}

/// When nothing valid arrived before the broken frame, the persisted answer
/// is the diagnostic itself, still a single row marked as an error.
#[tokio::test(flavor = "current_thread")]
async fn malformed_first_frame_persists_one_error_row_with_the_diagnostic() {
    for provider in [Provider::Responses, Provider::Claude] {
        let probe = Probe::default();
        let outcome = replay(provider, vec![MALFORMED_FRAME.as_bytes().to_vec()], &probe).await;
        let error = outcome.as_ref().expect_err("broken first frame fails");
        assert!(error.message.starts_with(INVALID_JSON));
        assert!(error.partial_text.is_empty());

        let rows = persist_and_reopen(&probe, provider, &outcome);
        assert_eq!(rows.len(), 1, "{provider:?}");
        assert!(rows[0].error);
        assert_eq!(rows[0].content, error.message);
        assert_eq!(
            probe.kinds_and_text(),
            vec![(ChatDeltaKind::Error, Some(error.message.clone()))]
        );
    }
}

/// The in-memory body must hand the reader the exact chunks given, otherwise
/// the layouts above would not test what they claim.
#[tokio::test(flavor = "current_thread")]
async fn chunked_response_preserves_chunk_boundaries() {
    let chunks = vec![b"da".to_vec(), b"t".to_vec(), "🧪".as_bytes()[..1].to_vec()];
    let mut response = chunked_response(chunks.clone());
    let mut seen = Vec::new();
    while let Some(chunk) = response.chunk().await.expect("chunk") {
        seen.push(chunk.to_vec());
    }
    assert_eq!(seen, chunks);
}

#[test]
fn parsers_return_valid_events_before_a_broken_frame_and_never_repeat_them() {
    let (wire, _, _) = fixture(Provider::Responses, Ending::Malformed);
    let mut parser = SseParser::default();
    let batch = parser.push(wire.as_bytes(), MAX_STREAM_EVENTS);
    let deltas = batch
        .events
        .iter()
        .filter_map(|event| match event {
            ParsedSseEvent::Delta(text) => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(deltas, [FIRST, SECOND]);
    assert!(batch
        .error
        .expect("broken frame is reported")
        .message
        .starts_with(INVALID_JSON));
    // The rejected frame and the delivered ones are gone from the buffer.
    assert!(parser.is_empty());
    let again = parser.push(b"", MAX_STREAM_EVENTS);
    assert!(again.events.is_empty() && again.error.is_none());

    let (wire, _, _) = fixture(Provider::Claude, Ending::Malformed);
    let mut parser = ClaudeSseParser::default();
    let batch = parser.push(wire.as_bytes(), MAX_STREAM_EVENTS);
    let deltas = batch
        .events
        .iter()
        .filter_map(|event| event["delta"]["text"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(deltas, [FIRST, SECOND]);
    assert!(batch
        .error
        .expect("broken frame is reported")
        .message
        .starts_with(INVALID_JSON));
    assert!(parser.is_empty());
    let again = parser.push(b"", MAX_STREAM_EVENTS);
    assert!(again.events.is_empty() && again.error.is_none());
}

#[test]
fn event_budget_overflow_keeps_the_events_that_fit() {
    let frame = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"x\"}\n\n";
    let batch = SseParser::default().push(frame.repeat(3).as_bytes(), 2);
    assert_eq!(
        batch.events,
        vec![
            ParsedSseEvent::Delta("x".to_string()),
            ParsedSseEvent::Delta("x".to_string())
        ]
    );
    assert!(batch
        .error
        .expect("third event")
        .message
        .contains("event count"));
}
