use super::*;
use crate::agent_sessions::with_claude_pane_resume_sources;
#[cfg(unix)]
use crate::storage::{StorageResult, TerminalRestoreRead};
use std::collections::HashSet;
#[cfg(unix)]
use unconfirmed_opens::RestoreJournalSnapshot;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalRestoreRequest {
    pub(super) scope: String,
    pub(super) sources: Vec<TerminalRestoreSource>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalRestoreSource {
    pub(crate) session_id: String,
    pub(crate) cwd: String,
    pub(crate) project_id: Option<i64>,
    pub(crate) conversation_id: Option<String>,
    pub(crate) cli_session_id: Option<String>,
}

impl From<&crate::terminal_state::TerminalPaneState> for TerminalRestoreSource {
    fn from(pane: &crate::terminal_state::TerminalPaneState) -> Self {
        Self {
            session_id: pane.session_id.clone(),
            cwd: pane.cwd.clone(),
            project_id: pane.project_id,
            conversation_id: pane.conversation_id.clone(),
            cli_session_id: pane.cli_session_id.clone(),
        }
    }
}

impl TerminalRestoreSource {
    fn matches_row(&self, row: &TerminalSession) -> bool {
        row.agent_kind.as_deref() == Some("claude")
            && row.cwd == self.cwd
            && row.project_id == self.project_id
            && row.conversation_id == self.conversation_id
    }
}

pub(super) fn restore_scope_matches(scope: &str, source: &TerminalRestoreSource) -> bool {
    let Some(owner) = scope.strip_prefix(TERMINAL_PANEL_SCOPE_PREFIX) else {
        return false;
    };
    if let Some(conversation) = owner.strip_prefix("conversation:") {
        source.conversation_id.as_deref() == Some(conversation)
    } else if let Some(project) = owner.strip_prefix("project:") {
        source.conversation_id.is_none()
            && source.project_id.is_some()
            && project.parse::<i64>().ok() == source.project_id
    } else {
        owner.starts_with("agent:")
            || (source.conversation_id.is_none()
                && (owner.starts_with("workspace:") || owner == "panel:global"))
    }
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum TerminalList {
    Rows(Vec<TerminalSession>),
    Restore(TerminalRestoreSnapshot),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalRestoreSnapshot {
    pub(super) rows: Vec<TerminalSession>,
    pub(super) bindings: Vec<TerminalRestoreBinding>,
    pub(super) held_source_ids: Vec<String>,
    pub(super) pending_source_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalRestoreBinding {
    pub(super) source_session_id: String,
    pub(super) session_id: String,
    pub(super) cli_session_id: String,
}

struct Observation<'a> {
    source: &'a TerminalRestoreSource,
    successor: Option<(String, String)>,
    pending: bool,
    held: bool,
}

impl TerminalManager {
    fn capture_restore_rows(&self) -> Vec<(TerminalSession, bool)> {
        self.sessions
            .lock()
            .expect("terminal sessions lock poisoned")
            .values()
            .map(|terminal| (terminal.snapshot(), terminal.requires_claude_pin))
            .collect()
    }

    #[cfg(not(unix))]
    pub(super) fn list_published_in_process(&self, storage: &Storage) -> Vec<TerminalSession> {
        let mut rows: Vec<_> = self
            .capture_restore_rows()
            .into_iter()
            .filter(|(row, requires_pin)| {
                !requires_pin
                    || storage
                        .terminal_claude_pin(&row.id)
                        .is_ok_and(|pin| pin.is_some())
            })
            // The check can wait for the database. Report the state after it.
            .filter_map(|(row, _)| self.session(&row.id).ok())
            .collect();
        rows.sort_by(|left, right| right.started_at.cmp(&left.started_at));
        rows
    }

    pub(super) fn restore_list(
        &self,
        storage: &Storage,
        restore: &TerminalRestoreRequest,
    ) -> TerminalResult<TerminalRestoreSnapshot> {
        let mut snapshot =
            self.restore_list_with(storage, restore, || self.capture_restore_rows())?;
        // The read can wait for the database. Report the state after it.
        snapshot.rows = snapshot
            .rows
            .iter()
            .filter_map(|row| self.session(&row.id).ok())
            .collect();
        Ok(snapshot)
    }

    pub(super) fn restore_list_with(
        &self,
        storage: &Storage,
        restore: &TerminalRestoreRequest,
        capture: impl FnOnce() -> Vec<(TerminalSession, bool)>,
    ) -> TerminalResult<TerminalRestoreSnapshot> {
        with_claude_pane_resume_sources(|is_pending| {
            // Only the claim lock spans these reads. Never nest terminal,
            // journal or SQLite locks. Open inserts its terminal before the
            // SQLite commit; the read below decides both publication and proof.
            let captured = capture();
            #[cfg(unix)]
            let journal = self.unconfirmed_opens.restore_snapshot();
            let (mut rows, observations, mut suppressed) = storage
                .with_terminal_restore_read(|db| {
                    let mut rows = Vec::new();
                    for (row, requires_pin) in &captured {
                        if *requires_pin && !db.has_claude_pin(&row.id)? {
                            continue;
                        }
                        #[cfg(unix)]
                        if !journal_allows(&journal, &db, row)? {
                            continue;
                        }
                        rows.push(row.clone());
                    }
                    let mut suppressed = HashSet::new();
                    let mut observations = Vec::new();
                    for source in &restore.sources {
                        let chain = db.claude_chain(source)?;
                        suppressed.extend(
                            chain
                                .iter()
                                .filter(|link| link.id != source.session_id)
                                .map(|link| link.id.clone()),
                        );
                        if !restore_scope_matches(&restore.scope, source)
                            || !chain
                                .iter()
                                .any(|link| link.id == source.session_id && link.valid)
                        {
                            continue;
                        }
                        let leaf = chain.iter().find(|link| link.valid && link.leaf);
                        let pending = is_pending(&source.session_id)
                            || leaf.is_some_and(|link| is_pending(&link.id));
                        let held = pending
                            || leaf.is_none()
                            || chain.iter().any(|link| link.valid && link.has_intent);
                        #[cfg(unix)]
                        let held = held
                            || journal_holds(
                                &journal,
                                &db,
                                chain
                                    .iter()
                                    .find(|link| link.valid)
                                    .and_then(|link| link.cli_id.as_deref()),
                            )?;
                        let successor = leaf
                            .filter(|link| link.id != source.session_id)
                            .and_then(|link| Some((link.id.clone(), link.cli_id.clone()?)));
                        observations.push(Observation {
                            source,
                            successor,
                            held,
                            pending,
                        });
                    }
                    Ok((rows, observations, suppressed))
                })
                .map_err(|error| format!("failed to read terminal restore snapshot: {error}"))?;

            let mut bindings = Vec::new();
            let mut held_source_ids = Vec::new();
            let mut pending_source_ids = Vec::new();
            let mut claimed: HashSet<_> = restore
                .sources
                .iter()
                .map(|source| source.session_id.as_str())
                .collect();
            let mut used = HashSet::new();
            for observation in &observations {
                let source = observation.source;
                let mut held = observation.held;
                if !used.insert(&source.session_id) {
                    continue;
                }
                // Keep an independently validated anchor, even if another
                // requested source leads to it. Do not bind two panes to it.
                suppressed.remove(&source.session_id);
                if let Some((id, cli)) = &observation.successor {
                    if !claimed.insert(id) {
                        held = true;
                    } else {
                        // The commit can follow capture of the session map.
                        // Recheck only the exact committed ID, not the set of
                        // rows eligible for unrelated pane discovery.
                        let observed = captured
                            .iter()
                            .find(|(row, _)| row.id == *id)
                            .map(|(row, _)| row);
                        let late = if observed.is_none() {
                            self.session(id).ok()
                        } else {
                            None
                        };
                        if observed
                            .or(late.as_ref())
                            .is_some_and(|row| !source.matches_row(row))
                        {
                            held = true;
                        } else {
                            // A committed ID with no PTY still rebinds the pane.
                            // The renderer can then cold-resume that launch.
                            if let Some(row) = late {
                                rows.push(row);
                            }
                            suppressed.remove(id);
                            suppressed.insert(source.session_id.clone());
                            bindings.push(TerminalRestoreBinding {
                                source_session_id: source.session_id.clone(),
                                session_id: id.clone(),
                                cli_session_id: cli.clone(),
                            });
                        }
                    }
                }
                if held {
                    held_source_ids.push(source.session_id.clone());
                }
                if observation.pending {
                    pending_source_ids.push(source.session_id.clone());
                }
            }
            rows.retain(|row| !suppressed.contains(&row.id));
            rows.sort_by(|left, right| right.started_at.cmp(&left.started_at));
            Ok(TerminalRestoreSnapshot {
                rows,
                bindings,
                held_source_ids,
                pending_source_ids,
            })
        })
    }
}

#[cfg(unix)]
fn journal_holds(
    journal: &RestoreJournalSnapshot,
    db: &TerminalRestoreRead<'_>,
    cli: Option<&str>,
) -> StorageResult<bool> {
    if journal.unknown {
        return Ok(true);
    }
    for open in &journal.opens {
        if Some(open.cli_session_id.as_str()) == cli && !db.has_claude_pin(&open.id)? {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(unix)]
fn journal_allows(
    journal: &RestoreJournalSnapshot,
    db: &TerminalRestoreRead<'_>,
    row: &TerminalSession,
) -> StorageResult<bool> {
    match journal.open_state(&row.id) {
        OpenState::Clear => Ok(true),
        OpenState::Pending => db.has_claude_pin(&row.id),
        OpenState::Unknown if row.agent_kind.as_deref() != Some("claude") => Ok(true),
        OpenState::Unknown => db.has_exact_embedded_claude(row),
    }
}
