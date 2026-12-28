#[cfg(any(target_os = "linux", test))]
use std::{path::PathBuf, process::Command};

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
        for root in &roots {
            push_mount(&mut args, "--bind", root);
        }

        // A command can rename a folder that contains a mount point, but not
        // the mount point itself. So each folder above the app data folder is
        // also a mount point, and stays writable.
        for exposed in app_folders::exposed_folders(&roots) {
            if !exposed.folder.is_dir() {
                continue;
            }
            for parent in &exposed.parents {
                push_mount(&mut args, "--bind", parent);
            }
            push_mount(&mut args, "--ro-bind", &exposed.folder);
            for root in &roots {
                if app_folders::is_inside(root, &exposed.folder) {
                    push_mount(&mut args, "--bind", root);
                }
            }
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
