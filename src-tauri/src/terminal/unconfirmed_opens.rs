//! The journal of isolated opens that the supervisor did not settle yet
//! (ADR 0008, rule 6).
//!
//! The journal is the only record of a continuation whose reply was lost.
//! Two rules keep it safe:
//!
//! - One lock orders every change and its write. A change is kept in memory
//!   only after the file has it, so the file always shows the last change.
//!   An older snapshot can never remove a newer entry or bring back a
//!   settled one.
//! - A journal that Halv cannot read is not empty. Halv moves it aside and
//!   does not overwrite it. Until the supervisor that could have received a
//!   lost open is gone, a resume of any Claude conversation waits. New
//!   conversations, Codex panes and shells do not wait.

use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

/// The journal file in the app data folder.
pub(super) const UNCONFIRMED_OPENS_FILE: &str = "terminal-unconfirmed-opens.json";
/// A journal that Halv could not read, moved aside with its bytes.
const UNREADABLE_PREFIX: &str = "terminal-unconfirmed-opens.unreadable-";
/// Added to an unreadable journal after its supervisor is gone.
const SETTLED_SUFFIX: &str = ".settled";

/// An isolated open that the supervisor did not settle yet.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UnconfirmedOpen {
    /// The terminal id of the open.
    pub id: String,
    /// The supervisor that received the open. Only it can start it.
    pub supervisor_pid: u32,
    /// The Claude conversation that the open resumes.
    pub cli_session_id: String,
}

impl UnconfirmedOpen {
    pub fn holds(&self, cli_session_id: &str) -> bool {
        self.cli_session_id == cli_session_id
    }
}

/// Halv could not read the journal, so an open of any conversation can be
/// missing from it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UnknownOpens {
    /// The supervisor that answered when Halv found the unreadable journal.
    /// `None` when no supervisor answered: then no process is known to be
    /// the one that received a lost open.
    pub supervisor_pid: Option<u32>,
    /// The boot of the computer at that time.
    pub boot_id: Option<String>,
}

impl UnknownOpens {
    /// True only with a proof that no lost open can start: the computer
    /// restarted, or the supervisor that answered then has no process now.
    /// Elapsed time proves nothing.
    fn settled(&self, boot_id: Option<&str>, is_gone: &dyn Fn(u32) -> bool) -> bool {
        if let (Some(then), Some(now)) = (self.boot_id.as_deref(), boot_id) {
            if then != now {
                return true;
            }
        }
        self.supervisor_pid.is_some_and(is_gone)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JournalFile {
    opens: Vec<UnconfirmedOpen>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unknown: Option<UnknownOpens>,
}

/// The first format of the journal was a plain list.
#[derive(Deserialize)]
#[serde(untagged)]
enum JournalFormat {
    Current(JournalFile),
    List(Vec<UnconfirmedOpen>),
}

fn parse(bytes: &[u8]) -> Result<JournalFile, serde_json::Error> {
    Ok(match serde_json::from_slice::<JournalFormat>(bytes)? {
        JournalFormat::Current(file) => file,
        JournalFormat::List(opens) => JournalFile {
            opens,
            unknown: None,
        },
    })
}

/// The file operations of the journal. Tests replace them.
pub(super) trait JournalStore: Send + Sync {
    /// `Ok(None)` only when the file does not exist.
    fn read(&self) -> io::Result<Option<Vec<u8>>>;
    /// Replaces the file in one step.
    fn write(&self, bytes: &[u8]) -> io::Result<()>;
    /// Removes the file. A missing file is not an error.
    fn remove(&self) -> io::Result<()>;
    /// Moves the file aside, with its bytes, under a new name.
    fn set_aside(&self) -> io::Result<()>;
    /// The names of the journals set aside and not settled.
    fn set_aside_names(&self) -> io::Result<Vec<String>>;
    /// Marks a journal set aside as settled. Its bytes stay.
    fn mark_settled(&self, name: &str) -> io::Result<()>;
}

/// The journal in the app data folder.
pub(super) struct FileJournalStore {
    dir: PathBuf,
}

impl FileJournalStore {
    pub fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
        }
    }

    fn path(&self) -> PathBuf {
        self.dir.join(UNCONFIRMED_OPENS_FILE)
    }
}

impl JournalStore for FileJournalStore {
    fn read(&self) -> io::Result<Option<Vec<u8>>> {
        match std::fs::read(self.path()) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn write(&self, bytes: &[u8]) -> io::Result<()> {
        crate::exec::apply_patch::atomic_write_file(&self.path(), bytes).map_err(io::Error::other)
    }

    fn remove(&self) -> io::Result<()> {
        match std::fs::remove_file(self.path()) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    fn set_aside(&self) -> io::Result<()> {
        let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.9fZ");
        for attempt in 0..100u32 {
            let target = self
                .dir
                .join(format!("{UNREADABLE_PREFIX}{stamp}-{attempt}.json"));
            // Never replace an earlier unreadable journal.
            if std::fs::symlink_metadata(&target).is_ok() {
                continue;
            }
            return std::fs::rename(self.path(), target);
        }
        Err(io::Error::other(
            "no free name for the unreadable continuation journal",
        ))
    }

    fn set_aside_names(&self) -> io::Result<Vec<String>> {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut names = Vec::new();
        for entry in entries {
            let name = entry?.file_name().to_string_lossy().into_owned();
            if name.starts_with(UNREADABLE_PREFIX) && !name.ends_with(SETTLED_SUFFIX) {
                names.push(name);
            }
        }
        names.sort();
        Ok(names)
    }

    fn mark_settled(&self, name: &str) -> io::Result<()> {
        std::fs::rename(
            self.dir.join(name),
            self.dir.join(format!("{name}{SETTLED_SUFFIX}")),
        )
    }
}

#[derive(Default)]
struct JournalState {
    store: Option<Arc<dyn JournalStore>>,
    opens: Vec<UnconfirmedOpen>,
    unknown: Option<UnknownOpens>,
    /// The unreadable journal could not be moved aside. No write may
    /// replace it.
    sealed: bool,
}

impl JournalState {
    /// Writes a new state while the caller holds the lock. The caller keeps
    /// the new state in memory only when this succeeds.
    fn persist(
        &self,
        opens: &[UnconfirmedOpen],
        unknown: Option<&UnknownOpens>,
    ) -> Result<(), String> {
        if self.sealed {
            return Err("the unreadable continuation journal stays in place".to_string());
        }
        let store = self
            .store
            .as_ref()
            .ok_or_else(|| "the continuation journal is not loaded".to_string())?;
        if opens.is_empty() && unknown.is_none() {
            return store
                .remove()
                .map_err(|error| format!("failed to clear the continuation journal: {error}"));
        }
        let bytes = serde_json::to_vec(&JournalFile {
            opens: opens.to_vec(),
            unknown: unknown.cloned(),
        })
        .map_err(|error| format!("failed to encode the continuation journal: {error}"))?;
        store
            .write(&bytes)
            .map_err(|error| format!("failed to save the continuation journal: {error}"))
    }
}

pub(super) enum OpenState {
    Clear,
    Pending,
    Unknown,
}

pub(super) struct RestoreJournalSnapshot {
    pub opens: Vec<UnconfirmedOpen>,
    pub unknown: bool,
}

impl RestoreJournalSnapshot {
    pub fn open_state(&self, id: &str) -> OpenState {
        if self.opens.iter().any(|open| open.id == id) {
            OpenState::Pending
        } else if self.unknown {
            OpenState::Unknown
        } else {
            OpenState::Clear
        }
    }
}

/// The unconfirmed opens, in memory and in the app data folder.
#[derive(Default)]
pub(super) struct UnconfirmedOpenJournal {
    state: Mutex<JournalState>,
}

impl UnconfirmedOpenJournal {
    fn lock(&self) -> MutexGuard<'_, JournalState> {
        self.state
            .lock()
            .expect("terminal unconfirmed opens lock poisoned")
    }

    /// Reads the journal of an earlier run. A journal that cannot be read
    /// is moved aside, and resumes wait until `settle_unknown` succeeds.
    /// `answering_supervisor` gives the pid of the supervisor that answers
    /// now; Halv calls it only for an unreadable journal.
    pub fn load(
        &self,
        store: Arc<dyn JournalStore>,
        answering_supervisor: impl FnOnce() -> Option<u32>,
        boot_id: Option<String>,
    ) {
        let mut state = self.lock();
        // A journal set aside by an earlier run keeps the guard, even when
        // that run could not save the new journal.
        // A list that fails counts as a journal set aside.
        let set_aside = match store.set_aside_names() {
            Ok(names) => !names.is_empty(),
            Err(error) => {
                eprintln!("failed to list the unreadable continuation journals: {error}");
                true
            }
        };
        let (file, unreadable) = match store.read() {
            Ok(None) => (JournalFile::default(), false),
            Ok(Some(bytes)) => match parse(&bytes) {
                Ok(file) => (file, false),
                Err(error) => {
                    eprintln!("failed to read the continuation journal: {error}");
                    (JournalFile::default(), true)
                }
            },
            Err(error) => {
                eprintln!("failed to read the continuation journal: {error}");
                (JournalFile::default(), true)
            }
        };
        let mut sealed = false;
        if unreadable {
            if let Err(error) = store.set_aside() {
                eprintln!("failed to move the unreadable continuation journal aside: {error}");
                sealed = true;
            }
        }
        let mut unknown = file.unknown;
        let found_unknown = unknown.is_none() && (unreadable || set_aside);
        if found_unknown {
            unknown = Some(UnknownOpens {
                supervisor_pid: answering_supervisor(),
                boot_id,
            });
        }
        let mut opens = std::mem::take(&mut state.opens);
        for open in file.opens {
            if !opens.iter().any(|known| known.id == open.id) {
                opens.push(open);
            }
        }
        state.store = Some(store);
        state.sealed = sealed;
        if found_unknown && !sealed {
            // A failed write keeps the guard: the journal set aside stays.
            if let Err(error) = state.persist(&opens, unknown.as_ref()) {
                eprintln!("{error}");
            }
        }
        state.opens = opens;
        state.unknown = unknown;
    }

    /// The unconfirmed opens of one conversation.
    pub fn opens_of(&self, cli_session_id: &str) -> Vec<UnconfirmedOpen> {
        self.lock()
            .opens
            .iter()
            .filter(|open| open.holds(cli_session_id))
            .cloned()
            .collect()
    }

    /// Saves an open before the request goes out. On an error nothing
    /// changes, and the open must not go out.
    pub fn record(&self, open: UnconfirmedOpen) -> Result<(), String> {
        let mut state = self.lock();
        let mut opens = state.opens.clone();
        opens.push(open);
        state.persist(&opens, state.unknown.as_ref())?;
        state.opens = opens;
        Ok(())
    }

    /// Drops a settled open. On an error the entry stays, in memory and on
    /// disk, and the next launch of its conversation settles it again.
    pub fn settle(&self, id: &str) -> Result<(), String> {
        let mut state = self.lock();
        if !state.opens.iter().any(|open| open.id == id) {
            return Ok(());
        }
        let opens = state
            .opens
            .iter()
            .filter(|open| open.id != id)
            .cloned()
            .collect::<Vec<_>>();
        state.persist(&opens, state.unknown.as_ref())?;
        state.opens = opens;
        Ok(())
    }

    /// Succeeds when no lost open can be missing from the journal. Clears
    /// the guard of an unreadable journal only with a proof that its
    /// supervisor is gone. The journals set aside keep their bytes.
    pub fn settle_unknown(
        &self,
        boot_id: Option<&str>,
        is_gone: &dyn Fn(u32) -> bool,
    ) -> Result<(), String> {
        let mut state = self.lock();
        let Some(unknown) = state.unknown.clone() else {
            return Ok(());
        };
        if !unknown.settled(boot_id, is_gone) {
            return Err(match unknown.supervisor_pid {
                Some(pid) => format!("supervisor {pid} that could hold a lost open still runs"),
                None => "no supervisor is known for the unreadable journal".to_string(),
            });
        }
        if state.sealed {
            return Err("the unreadable continuation journal stays in place".to_string());
        }
        let store = state
            .store
            .clone()
            .ok_or_else(|| "the continuation journal is not loaded".to_string())?;
        // Mark the journals set aside first. A stop between the two steps
        // keeps the guard in the saved journal, and it settles again.
        let names = store
            .set_aside_names()
            .map_err(|error| format!("failed to list the unreadable journals: {error}"))?;
        for name in names {
            store
                .mark_settled(&name)
                .map_err(|error| format!("failed to mark `{name}` as settled: {error}"))?;
        }
        state.persist(&state.opens, None)?;
        state.unknown = None;
        Ok(())
    }

    pub fn open_state(&self, id: &str) -> OpenState {
        let state = self.lock();
        if state.opens.iter().any(|open| open.id == id) {
            OpenState::Pending
        } else if state.unknown.is_some() {
            OpenState::Unknown
        } else {
            OpenState::Clear
        }
    }

    pub fn restore_snapshot(&self) -> RestoreJournalSnapshot {
        let state = self.lock();
        RestoreJournalSnapshot {
            opens: state.opens.clone(),
            unknown: state.unknown.is_some(),
        }
    }

    /// None means the journal cannot rule out other account dependencies.
    pub fn unsettled_cli_ids(&self) -> Option<Vec<String>> {
        let state = self.lock();
        state.unknown.is_none().then(|| {
            state
                .opens
                .iter()
                .map(|open| open.cli_session_id.clone())
                .collect()
        })
    }

    #[cfg(test)]
    pub fn opens(&self) -> Vec<UnconfirmedOpen> {
        self.lock().opens.clone()
    }

    #[cfg(test)]
    pub fn unknown(&self) -> Option<UnknownOpens> {
        self.lock().unknown.clone()
    }

    #[cfg(test)]
    fn is_locked(&self) -> bool {
        matches!(
            self.state.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        )
    }
}

/// A journal store in memory, with barriers and failures for tests.
#[cfg(test)]
pub(super) mod test_store {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    pub struct Gate {
        pub entered: mpsc::Receiver<()>,
        pub release: mpsc::Sender<()>,
    }

    #[derive(Default)]
    pub struct MemoryStore {
        pub file: Mutex<Option<Vec<u8>>>,
        /// Journals set aside: name, bytes, settled.
        pub aside: Mutex<Vec<(String, Vec<u8>, bool)>>,
        pub read_error: Mutex<Option<io::ErrorKind>>,
        pub fail_writes: AtomicBool,
        pub fail_set_aside: AtomicBool,
        pub writes: AtomicUsize,
        gate: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
    }

    impl MemoryStore {
        /// Stops the next write until the test releases it.
        pub fn gate_next_write(&self) -> Gate {
            let (entered_tx, entered) = mpsc::channel();
            let (release, release_rx) = mpsc::channel();
            *self.gate.lock().unwrap() = Some((entered_tx, release_rx));
            Gate { entered, release }
        }

        /// Waits for `count` finished writes, at most `limit`.
        pub fn wait_for_writes(&self, count: usize, limit: Duration) -> bool {
            let deadline = Instant::now() + limit;
            while Instant::now() < deadline {
                if self.writes.load(Ordering::SeqCst) >= count {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            self.writes.load(Ordering::SeqCst) >= count
        }

        pub fn saved(&self) -> Option<JournalFileView> {
            self.file
                .lock()
                .unwrap()
                .as_ref()
                .map(|bytes| JournalFileView::from(parse(bytes).expect("a valid journal")))
        }
    }

    /// The saved journal, for assertions.
    #[derive(Debug, PartialEq)]
    pub struct JournalFileView {
        pub opens: Vec<UnconfirmedOpen>,
        pub unknown: Option<UnknownOpens>,
    }

    impl From<JournalFile> for JournalFileView {
        fn from(file: JournalFile) -> Self {
            Self {
                opens: file.opens,
                unknown: file.unknown,
            }
        }
    }

    impl JournalStore for MemoryStore {
        fn read(&self) -> io::Result<Option<Vec<u8>>> {
            if let Some(kind) = *self.read_error.lock().unwrap() {
                return Err(io::Error::from(kind));
            }
            Ok(self.file.lock().unwrap().clone())
        }

        fn write(&self, bytes: &[u8]) -> io::Result<()> {
            let gate = self.gate.lock().unwrap().take();
            if let Some((entered, release)) = gate {
                entered.send(()).unwrap();
                release.recv().unwrap();
            }
            if self.fail_writes.load(Ordering::SeqCst) {
                return Err(io::Error::other("disk full"));
            }
            *self.file.lock().unwrap() = Some(bytes.to_vec());
            self.writes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn remove(&self) -> io::Result<()> {
            if self.fail_writes.load(Ordering::SeqCst) {
                return Err(io::Error::other("read-only folder"));
            }
            *self.file.lock().unwrap() = None;
            self.writes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn set_aside(&self) -> io::Result<()> {
            if self.fail_set_aside.load(Ordering::SeqCst) {
                return Err(io::Error::from(io::ErrorKind::PermissionDenied));
            }
            let bytes = self.file.lock().unwrap().take().unwrap_or_default();
            let mut aside = self.aside.lock().unwrap();
            let name = format!("{UNREADABLE_PREFIX}{}.json", aside.len());
            aside.push((name, bytes, false));
            *self.read_error.lock().unwrap() = None;
            Ok(())
        }

        fn set_aside_names(&self) -> io::Result<Vec<String>> {
            Ok(self
                .aside
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, _, settled)| !settled)
                .map(|(name, _, _)| name.clone())
                .collect())
        }

        fn mark_settled(&self, name: &str) -> io::Result<()> {
            for entry in self.aside.lock().unwrap().iter_mut() {
                if entry.0 == name {
                    entry.2 = true;
                }
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_store::{JournalFileView, MemoryStore};
    use super::*;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    const BOOT: Option<&str> = Some("boot-1");
    const SUPERVISOR: u32 = 4242;

    fn open(id: &str, cli_session_id: &str) -> UnconfirmedOpen {
        UnconfirmedOpen {
            id: id.to_string(),
            supervisor_pid: SUPERVISOR,
            cli_session_id: cli_session_id.to_string(),
        }
    }

    fn loaded(store: &Arc<MemoryStore>) -> UnconfirmedOpenJournal {
        let journal = UnconfirmedOpenJournal::default();
        journal.load(store.clone(), || Some(SUPERVISOR), BOOT.map(str::to_string));
        journal
    }

    fn no_answer() -> Option<u32> {
        None
    }

    fn alive(_pid: u32) -> bool {
        false
    }

    fn gone(_pid: u32) -> bool {
        true
    }

    fn view(journal: &UnconfirmedOpenJournal) -> Option<JournalFileView> {
        let opens = journal.opens();
        let unknown = journal.unknown();
        (!opens.is_empty() || unknown.is_some()).then_some(JournalFileView { opens, unknown })
    }

    /// The order of the reported race: A is settled while B is recorded,
    /// with C already pending. The write of A's settle holds the lock, so
    /// B waits; the old code wrote an older snapshot last and lost B.
    #[test]
    fn a_settle_and_a_record_write_in_one_order() {
        let store = Arc::new(MemoryStore::default());
        let journal = Arc::new(loaded(&store));
        journal.record(open("c", "cli-c")).unwrap();
        journal.record(open("a", "cli-a")).unwrap();
        let writes = store.writes.load(Ordering::SeqCst);

        let gate = store.gate_next_write();
        let settling = {
            let journal = journal.clone();
            std::thread::spawn(move || journal.settle("a"))
        };
        gate.entered.recv().unwrap();
        assert!(journal.is_locked(), "the write runs under the journal lock");
        let recording = {
            let journal = journal.clone();
            std::thread::spawn(move || journal.record(open("b", "cli-b")))
        };
        // The record must not write while the settle writes.
        assert!(
            !store.wait_for_writes(writes + 1, Duration::from_millis(300)),
            "the record wrote before the settle finished"
        );
        gate.release.send(()).unwrap();
        assert_eq!(settling.join().unwrap(), Ok(()));
        assert_eq!(recording.join().unwrap(), Ok(()));

        assert_eq!(journal.opens(), [open("c", "cli-c"), open("b", "cli-b")]);
        assert_eq!(store.saved(), view(&journal), "the file matches the memory");
        let restarted = loaded(&store);
        assert_eq!(restarted.opens_of("cli-b"), [open("b", "cli-b")]);
        assert_eq!(restarted.opens_of("cli-c"), [open("c", "cli-c")]);
        assert!(restarted.opens_of("cli-a").is_empty(), "A stays settled");
    }

    /// The other order: B is recorded first, then A is settled while B's
    /// write holds the lock. A must not come back.
    #[test]
    fn a_record_and_a_settle_write_in_one_order() {
        let store = Arc::new(MemoryStore::default());
        let journal = Arc::new(loaded(&store));
        journal.record(open("c", "cli-c")).unwrap();
        journal.record(open("a", "cli-a")).unwrap();
        let writes = store.writes.load(Ordering::SeqCst);

        let gate = store.gate_next_write();
        let recording = {
            let journal = journal.clone();
            std::thread::spawn(move || journal.record(open("b", "cli-b")))
        };
        gate.entered.recv().unwrap();
        let settling = {
            let journal = journal.clone();
            std::thread::spawn(move || journal.settle("a"))
        };
        assert!(!store.wait_for_writes(writes + 1, Duration::from_millis(300)));
        gate.release.send(()).unwrap();
        assert_eq!(recording.join().unwrap(), Ok(()));
        assert_eq!(settling.join().unwrap(), Ok(()));

        assert_eq!(store.saved(), view(&journal));
        let restarted = loaded(&store);
        assert_eq!(restarted.opens(), [open("c", "cli-c"), open("b", "cli-b")]);
    }

    #[test]
    fn a_failed_write_changes_nothing() {
        let store = Arc::new(MemoryStore::default());
        let journal = loaded(&store);
        journal.record(open("a", "cli-a")).unwrap();

        store.fail_writes.store(true, Ordering::SeqCst);
        // The intent is not saved, so the caller must not send the open.
        assert!(journal.record(open("b", "cli-b")).is_err());
        assert_eq!(journal.opens(), [open("a", "cli-a")]);
        // A settle that cannot be saved keeps the entry, as the file does.
        assert!(journal.settle("a").is_err());
        assert_eq!(journal.opens(), [open("a", "cli-a")]);
        assert_eq!(store.saved(), view(&journal));

        store.fail_writes.store(false, Ordering::SeqCst);
        assert_eq!(journal.settle("a"), Ok(()));
        assert_eq!(store.saved(), None, "an empty journal removes the file");
    }

    #[test]
    fn a_missing_journal_is_empty() {
        let store = Arc::new(MemoryStore::default());
        let journal = UnconfirmedOpenJournal::default();
        journal.load(
            store.clone(),
            || panic!("no probe for a missing journal"),
            None,
        );
        assert!(journal.opens().is_empty());
        assert_eq!(journal.unknown(), None);
        assert_eq!(journal.settle_unknown(BOOT, &alive), Ok(()));
    }

    #[test]
    fn the_first_list_format_still_loads() {
        let store = Arc::new(MemoryStore::default());
        *store.file.lock().unwrap() = Some(serde_json::to_vec(&vec![open("a", "cli-a")]).unwrap());
        let journal = UnconfirmedOpenJournal::default();
        journal.load(
            store.clone(),
            || panic!("a valid journal needs no probe"),
            None,
        );
        assert_eq!(journal.opens(), [open("a", "cli-a")]);
        assert_eq!(journal.unknown(), None);
    }

    #[test]
    fn an_unreadable_journal_is_kept_and_holds_resumes_across_restarts() {
        for (bytes, read_error) in [
            (b"{not json".to_vec(), None),
            (b"{}".to_vec(), None),
            (br#"{"opens":[],"extra":1}"#.to_vec(), None),
            (Vec::new(), Some(io::ErrorKind::PermissionDenied)),
        ] {
            let store = Arc::new(MemoryStore::default());
            *store.file.lock().unwrap() = Some(bytes.clone());
            *store.read_error.lock().unwrap() = read_error;
            let journal = loaded(&store);

            // The unreadable bytes are kept aside, not overwritten.
            let aside = store.aside.lock().unwrap().clone();
            assert_eq!(aside.len(), 1);
            assert_eq!(aside[0].1, bytes);
            let unknown = UnknownOpens {
                supervisor_pid: Some(SUPERVISOR),
                boot_id: BOOT.map(str::to_string),
            };
            assert_eq!(journal.unknown(), Some(unknown.clone()));
            assert_eq!(store.saved(), view(&journal), "the guard is saved");
            assert!(journal.settle_unknown(BOOT, &alive).is_err());

            // A new entry keeps the guard in the file.
            journal.record(open("a", "cli-a")).unwrap();
            assert_eq!(journal.settle("a"), Ok(()));
            assert_eq!(store.saved(), view(&journal));
            assert!(store.saved().is_some(), "the guard keeps the file");

            // Two restarts keep the guard, also when the new journal is
            // lost: the journal set aside is enough.
            let second = loaded(&store);
            assert_eq!(second.unknown(), Some(unknown.clone()));
            *store.file.lock().unwrap() = None;
            let third = UnconfirmedOpenJournal::default();
            third.load(
                store.clone(),
                || Some(SUPERVISOR + 1),
                BOOT.map(str::to_string),
            );
            assert!(third.unknown().is_some());
            assert!(third.settle_unknown(BOOT, &alive).is_err());
            assert_eq!(store.aside.lock().unwrap().len(), 1, "set aside once");
        }
    }

    #[test]
    fn only_a_gone_supervisor_or_a_new_boot_settles_an_unreadable_journal() {
        let store = Arc::new(MemoryStore::default());
        *store.file.lock().unwrap() = Some(b"\0garbage".to_vec());
        let journal = loaded(&store);

        assert!(journal.settle_unknown(BOOT, &alive).is_err());
        assert!(journal.settle_unknown(None, &alive).is_err(), "no boot id");
        assert!(journal.unknown().is_some());

        assert_eq!(journal.settle_unknown(BOOT, &gone), Ok(()));
        assert_eq!(journal.unknown(), None);
        assert_eq!(store.saved(), None);
        let aside = store.aside.lock().unwrap().clone();
        assert_eq!(aside.len(), 1);
        assert_eq!(aside[0].1, b"\0garbage", "its bytes stay");
        assert!(aside[0].2, "it is marked as settled");
        assert_eq!(loaded(&store).unknown(), None, "it stays settled");

        // No supervisor answered: only a new boot settles it.
        let store = Arc::new(MemoryStore::default());
        *store.file.lock().unwrap() = Some(b"[".to_vec());
        let journal = UnconfirmedOpenJournal::default();
        journal.load(store.clone(), no_answer, BOOT.map(str::to_string));
        assert!(journal.settle_unknown(BOOT, &gone).is_err());
        assert_eq!(journal.settle_unknown(Some("boot-2"), &alive), Ok(()));
    }

    #[test]
    fn an_unreadable_journal_that_cannot_move_is_never_replaced() {
        let store = Arc::new(MemoryStore::default());
        *store.file.lock().unwrap() = Some(b"{broken".to_vec());
        store.fail_set_aside.store(true, Ordering::SeqCst);
        let journal = loaded(&store);

        assert!(journal.unknown().is_some());
        assert!(
            journal.record(open("a", "cli-a")).is_err(),
            "no open goes out"
        );
        assert!(journal.settle_unknown(BOOT, &gone).is_err());
        assert_eq!(store.file.lock().unwrap().as_deref(), Some(&b"{broken"[..]));
        assert_eq!(store.writes.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_settle_of_the_unknown_guard_that_cannot_save_keeps_it() {
        let store = Arc::new(MemoryStore::default());
        *store.file.lock().unwrap() = Some(b"{broken".to_vec());
        let journal = loaded(&store);
        store.fail_writes.store(true, Ordering::SeqCst);
        assert!(journal.settle_unknown(BOOT, &gone).is_err());
        assert!(journal.unknown().is_some());
        // The saved journal still has the guard, so a restart settles it
        // again from the saved supervisor pid.
        assert!(store.saved().unwrap().unknown.is_some());
        store.fail_writes.store(false, Ordering::SeqCst);
        let restarted = loaded(&store);
        assert_eq!(restarted.settle_unknown(BOOT, &gone), Ok(()));
    }

    #[test]
    fn the_file_store_moves_an_unreadable_journal_aside() {
        let dir = std::env::temp_dir().join(format!("halv-journal-{:08x}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(FileJournalStore::new(&dir));
        std::fs::write(dir.join(UNCONFIRMED_OPENS_FILE), b"{oops").unwrap();

        let journal = UnconfirmedOpenJournal::default();
        journal.load(store.clone(), || Some(SUPERVISOR), BOOT.map(str::to_string));
        assert!(journal.unknown().is_some());
        let names = store.set_aside_names().unwrap();
        assert_eq!(names.len(), 1);
        assert_eq!(std::fs::read(dir.join(&names[0])).unwrap(), b"{oops");
        let saved = parse(&std::fs::read(dir.join(UNCONFIRMED_OPENS_FILE)).unwrap()).unwrap();
        assert_eq!(saved.unknown, journal.unknown());

        // A restart with the new journal removed still holds resumes.
        std::fs::remove_file(dir.join(UNCONFIRMED_OPENS_FILE)).unwrap();
        let restarted = UnconfirmedOpenJournal::default();
        restarted.load(store.clone(), || None, BOOT.map(str::to_string));
        assert!(restarted.settle_unknown(BOOT, &alive).is_err());

        assert_eq!(restarted.settle_unknown(Some("boot-2"), &alive), Ok(()));
        assert!(store.set_aside_names().unwrap().is_empty());
        assert_eq!(
            std::fs::read(dir.join(format!("{}{SETTLED_SUFFIX}", names[0]))).unwrap(),
            b"{oops"
        );
        assert!(!dir.join(UNCONFIRMED_OPENS_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
