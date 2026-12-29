//! Holds the end of a process, so that a test sees what waits for it. The end
//! of a process that a debugger watches is complete only when the debugger
//! lets it continue.

use super::{job_processes, ProcessFamily};
use std::{
    io,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::PathBuf,
    process::Child,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{DBG_CONTINUE, WAIT_TIMEOUT},
    System::{
        Diagnostics::Debug::{
            ContinueDebugEvent, DebugActiveProcess, WaitForDebugEvent, DEBUG_EVENT,
            EXIT_PROCESS_DEBUG_EVENT,
        },
        Threading::{
            GetProcessId, QueryFullProcessImageNameW, WaitForSingleObject, INFINITE,
            PROCESS_NAME_WIN32,
        },
    },
};

const PATIENCE: Duration = Duration::from_secs(20);

/// A process that cannot end before `release` or the drop of this value.
pub(crate) struct HeldProcess {
    process: OwnedHandle,
    ending: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

impl HeldProcess {
    /// Holds the end of `child`, but not of the processes that it starts.
    pub(crate) fn of(child: &Child) -> Self {
        Self::hold(child.as_handle().try_clone_to_owned().unwrap())
    }

    fn hold(process: OwnedHandle) -> Self {
        // SAFETY: the handle is open for the call.
        let id = unsafe { GetProcessId(process.as_raw_handle()) };
        let (attached, attach) = mpsc::channel();
        let (ends, ending) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        // Only the thread that attached gets the events of the process.
        thread::spawn(move || {
            // SAFETY: the call takes no pointers.
            let debugs = unsafe { DebugActiveProcess(id) } != 0;
            let error = io::Error::last_os_error();
            let _ = attached.send(if debugs { Ok(()) } else { Err(error) });
            let mut last = !debugs;
            while !last {
                let mut event = DEBUG_EVENT::default();
                // SAFETY: `event` lives for the call.
                if unsafe { WaitForDebugEvent(&mut event, INFINITE) } == 0 {
                    return;
                }
                last = event.dwDebugEventCode == EXIT_PROCESS_DEBUG_EVENT;
                if last {
                    let _ = ends.send(());
                    let _ = released.recv();
                }
                // SAFETY: the call takes no pointers.
                unsafe { ContinueDebugEvent(event.dwProcessId, event.dwThreadId, DBG_CONTINUE) };
            }
        });
        attach
            .recv_timeout(PATIENCE)
            .expect("the debugger did not answer")
            .expect("the debugger did not attach");
        Self {
            process,
            ending,
            release,
        }
    }

    /// Waits until something stops the process. From then on it is held.
    pub(crate) fn wait_until_ending(&self) {
        self.ending
            .recv_timeout(PATIENCE)
            .expect("nothing stopped the process");
        // SAFETY: the handle is open for the call.
        let state = unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) };
        assert_eq!(state, WAIT_TIMEOUT, "the process ended while held");
    }

    pub(crate) fn release(self) {
        self.release.send(()).expect("the debugger is gone");
    }
}

impl ProcessFamily {
    /// Holds the end of the process of the job that runs `image`.
    pub(crate) fn hold_end_of(&self, image: &str) -> HeldProcess {
        HeldProcess::hold(self.wait_for_process(image))
    }

    /// Waits until a process of the job runs `image`.
    pub(crate) fn wait_for_process(&self, image: &str) -> OwnedHandle {
        let deadline = Instant::now() + PATIENCE;
        loop {
            let found = job_processes(&self.job)
                .into_iter()
                .find(|process| runs(process, image));
            if let Some(process) = found {
                return process;
            }
            assert!(Instant::now() < deadline, "the job has no {image}");
            thread::sleep(Duration::from_millis(5));
        }
    }
}

fn runs(process: &OwnedHandle, image: &str) -> bool {
    let mut path = [0u16; 1024];
    let mut length = path.len() as u32;
    // SAFETY: the handle is open, `length` is the size of `path`, and both
    // live for the call.
    let named = unsafe {
        QueryFullProcessImageNameW(
            process.as_raw_handle(),
            PROCESS_NAME_WIN32,
            path.as_mut_ptr(),
            &mut length,
        )
    };
    named != 0
        && PathBuf::from(String::from_utf16_lossy(&path[..length as usize]))
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(image))
}
