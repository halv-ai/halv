#[cfg(any(target_os = "linux", test))]
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    process::Command,
};

#[cfg(any(target_os = "linux", test))]
use super::{app_folders, normalize_path_lexically, path_is_within, SandboxMode, WorkspaceRoots};

pub(super) const BWRAP_PATH: &str = "bwrap";

#[cfg(any(target_os = "linux", test))]
pub(super) fn bubblewrap_args(
    policy: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    protected_paths: &[PathBuf],
    shared_rtk_state_dir: Option<&std::path::Path>,
) -> Vec<String> {
    if matches!(policy, SandboxMode::DangerFullAccess) {
        return Vec::new();
    }

    let mut args = vec![
        "--ro-bind".to_string(),
        "/".to_string(),
        "/".to_string(),
        "--tmpfs".to_string(),
        "/tmp".to_string(),
        "--tmpfs".to_string(),
        "/var/tmp".to_string(),
        "--tmpfs".to_string(),
        "/run".to_string(),
        "--dev".to_string(),
        "/dev".to_string(),
        "--proc".to_string(),
        "/proc".to_string(),
        "--unshare-net".to_string(),
        "--unshare-ipc".to_string(),
        "--die-with-parent".to_string(),
        "--new-session".to_string(),
        "--unshare-pid".to_string(),
    ];

    if matches!(policy, SandboxMode::WorkspaceWrite) {
        let roots = workspace_roots
            .roots()
            .iter()
            .filter(|root| !is_private_scratch_root(root))
            .collect::<Vec<_>>();
        for (path, option) in mounts(&roots) {
            push_mount(&mut args, option, &path);
        }

        for protected_path in protected_paths {
            let protected_path = normalize_path_lexically(protected_path);
            if workspace_roots
                .roots()
                .iter()
                .any(|root| path_is_within(&protected_path, &normalize_path_lexically(root)))
            {
                push_mount(&mut args, "--ro-bind", &protected_path);
            }
        }
    }

    // RTK records the amount it removed in a tiny SQLite database. Bind only
    // that app-owned directory back out of bwrap's private /tmp so the managed
    // Headroom process can observe the same counters. The rest of the scratch
    // filesystem stays private.
    if let Some(state_dir) = shared_rtk_state_dir.filter(|path| path.is_dir()) {
        push_mount(&mut args, "--bind", state_dir);
    }

    args
}

/// The mounts of the write roots. The order of the map puts a folder before
/// the folders in it.
///
/// A command can rename a folder that contains a mount point, but not the
/// mount point itself. So each directory on the route to the app data folder is
/// also a mount point, and stays writable.
///
/// A symbolic link cannot be a mount point. The folder that holds such a link
/// is read-only, and the files and folders in it stay writable.
#[cfg(any(target_os = "linux", test))]
fn mounts(roots: &[&PathBuf]) -> BTreeMap<PathBuf, &'static str> {
    let exposed = app_folders::exposed(roots);
    let link_folders = exposed
        .links
        .iter()
        .filter(|link| link.is_symlink())
        .filter_map(|link| link.parent())
        .map(std::path::Path::to_path_buf)
        .collect::<BTreeSet<_>>();

    let mut mounts = roots
        .iter()
        .map(|root| root.to_path_buf())
        .chain(exposed.directories)
        .map(|path| (path, "--bind"))
        .collect::<BTreeMap<_, _>>();
    let app_folders = exposed.folders.into_iter().filter(|folder| folder.is_dir());
    for path in link_folders.iter().cloned().chain(app_folders) {
        mounts.insert(path, "--ro-bind");
    }
    for entry in link_folders
        .iter()
        .filter_map(|folder| std::fs::read_dir(folder).ok())
        .flatten()
        .flatten()
    {
        if entry
            .metadata()
            .is_ok_and(|metadata| metadata.is_dir() || metadata.is_file())
        {
            // The entry can go away before bubblewrap starts.
            mounts.entry(entry.path()).or_insert("--bind-try");
        }
    }
    mounts
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn harden_command_environment(command: &mut Command) {
    for key in [
        "DBUS_SESSION_BUS_ADDRESS",
        "DISPLAY",
        "DOCKER_HOST",
        "GPG_AGENT_INFO",
        "KUBECONFIG",
        "PULSE_SERVER",
        "SSH_AGENT_PID",
        "SSH_AUTH_SOCK",
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
    ] {
        command.env_remove(key);
    }
    command.env("TMPDIR", "/tmp");
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn is_private_scratch_root(root: &std::path::Path) -> bool {
    let mut candidates = vec![
        PathBuf::from("/tmp"),
        PathBuf::from("/var/tmp"),
        PathBuf::from("/run"),
    ];
    if let Some(tmpdir) = std::env::var_os("TMPDIR") {
        candidates.push(PathBuf::from(tmpdir));
    }
    candidates.into_iter().any(|candidate| {
        let candidate = candidate.canonicalize().unwrap_or(candidate);
        normalize_path_lexically(root) == normalize_path_lexically(&candidate)
    })
}

#[cfg(any(target_os = "linux", test))]
fn push_mount(args: &mut Vec<String>, option: &str, path: &std::path::Path) {
    let path = path.to_string_lossy();
    args.extend([option, &path, &path].map(str::to_string));
}
