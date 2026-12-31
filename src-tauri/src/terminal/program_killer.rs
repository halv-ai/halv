//! Ends a terminal program on Windows.
//!
//! The killer of portable-pty 0.9.0 reads the result of `TerminateProcess`
//! the wrong way round: it returns an error for each process that it ends, and
//! `Ok` for each one that it cannot end. Use its killer again when a release
//! contains the fix from the wezterm repository.

use portable_pty::{Child, ChildKiller};
use std::{
    io,
    os::windows::io::{AsRawHandle, BorrowedHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::WAIT_OBJECT_0,
    System::Threading::{TerminateProcess, WaitForSingleObject},
};

#[derive(Debug)]
pub(super) struct ProgramKiller {
    process: OwnedHandle,
}

impl ProgramKiller {
    pub(super) fn of(child: &dyn Child) -> io::Result<Self> {
        let process = child
            .as_raw_handle()
            .ok_or_else(|| io::Error::other("the program has no process handle"))?;
        // SAFETY: `child` keeps the handle open for this call.
        let process = unsafe { BorrowedHandle::borrow_raw(process) }.try_clone_to_owned()?;
        Ok(Self { process })
    }

    #[cfg(test)]
    pub(super) fn with_handle(process: OwnedHandle) -> Self {
        Self { process }
    }

    fn has_ended(&self) -> bool {
        // SAFETY: the handle is open for the call.
        unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) == WAIT_OBJECT_0 }
    }
}

impl ChildKiller for ProgramKiller {
    fn kill(&mut self) -> io::Result<()> {
        // SAFETY: the handle is open for the call.
        if unsafe { TerminateProcess(self.process.as_raw_handle(), 1) } != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        // Windows refuses to end a process that already ended.
        if self.has_ended() {
            return Ok(());
        }
        Err(error)
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        let process = self
            .process
            .try_clone()
            .expect("the process handle should duplicate");
        Box::new(Self { process })
    }
}
