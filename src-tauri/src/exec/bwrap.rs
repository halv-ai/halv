#[cfg(any(target_os = "linux", test))]
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    process::Command,
};

#[cfg(any(target_os = "linux", all(test, unix)))]
use crate::app_sockets;
#[cfg(any(target_os = "linux", all(test, unix)))]
use std::ffi::OsString;

#[cfg(target_os = "linux")]
use super::mount_paths::{all as paths_of, parts as parts_of};

#[cfg(any(target_os = "linux", test))]
use super::{app_folders, normalize_path_lexically, path_is_within, SandboxMode, WorkspaceRoots};

pub(super) const BWRAP_PATH: &str = "bwrap";

/// The start of each command line that runs in the sandbox. Add the program
/// and its arguments. `directory` is bound read-only, because it can be below
/// a scratch folder that the policy hides.
///
/// The covers of the app sockets are the last mounts: a later mount of a
/// folder that contains the app data folder shows the sockets again. Without
/// the covers there is no launcher, so the command does not run.
#[cfg(any(target_os = "linux", all(test, unix)))]
pub(super) fn launcher(
    policy: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    protected_paths: &[PathBuf],
    shared_rtk_state_dir: Option<&std::path::Path>,
    directory: Option<&std::path::Path>,
) -> Result<Command, String> {
    let app_data_dir = app_folders::app_data_directory()
        .ok_or("the app data folder is not known; command not run")?;
    let covers = socket_covers(&app_data_dir).map_err(|error| {
        let socket = app_sockets::supervisor(&app_data_dir, false);
        let error = app_folders::with_closed_folder(&socket, error);
        format!("failed to hide the app sockets; command not run: {error}")
    })?;
    let mut launcher = Command::new(BWRAP_PATH);
    launcher.args(bubblewrap_args(
        policy,
        workspace_roots,
        protected_paths,
        shared_rtk_state_dir,
    )?);
    if let Some(directory) = directory.filter(|directory| directory.is_absolute()) {
        launcher.arg("--ro-bind").arg(directory).arg(directory);
    }
    launcher.args(covers);
    harden_command_environment(&mut launcher);
    Ok(launcher)
}

/// The mounts that hide the sockets of the app. A process that can open a
/// socket file can connect to it, also through a read-only mount and from
/// another network namespace.
///
/// A symbolic link cannot be a mount point, so the mounts use the real paths.
/// The host can also show the app data folder on a second mount, and the
/// sandbox gets that mount too.
#[cfg(any(target_os = "linux", all(test, unix)))]
fn socket_covers(app_data_dir: &std::path::Path) -> std::io::Result<Vec<OsString>> {
    let folder = app_sockets::create_folder(app_data_dir)?.canonicalize()?;
    let mut covers = Vec::<OsString>::new();
    for path in paths_of(&folder)? {
        covers.extend(["--tmpfs".into(), path.into_os_string()]);
    }
    for socket in app_sockets::old_sockets(&app_data_dir.canonicalize()?)? {
        for path in paths_of(&socket)? {
            covers.extend([
                "--ro-bind".into(),
                "/dev/null".into(),
                path.into_os_string(),
            ]);
        }
    }
    Ok(covers)
}

#[cfg(all(test, not(target_os = "linux")))]
fn paths_of(path: &std::path::Path) -> std::io::Result<Vec<PathBuf>> {
    Ok(vec![path.to_path_buf()])
}

#[cfg(all(test, not(target_os = "linux")))]
fn parts_of(_folder: &std::path::Path) -> std::io::Result<Vec<PathBuf>> {
    Ok(Vec::new())
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn bubblewrap_args(
    policy: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    protected_paths: &[PathBuf],
    shared_rtk_state_dir: Option<&std::path::Path>,
) -> Result<Vec<String>, String> {
    if matches!(policy, SandboxMode::DangerFullAccess) {
        return Ok(Vec::new());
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
        let mounts = mounts(&roots).map_err(|error| {
            format!("failed to find the mounts of the app data folder; command not run: {error}")
        })?;
        for (path, option) in mounts {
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

    Ok(args)
}

/// The parts of the routes to the app folders that a write root contains, on
/// each mount of the host. The sandbox gets all these mounts, so a write root
/// on a second mount can contain the app data folder by another path.
#[cfg(any(target_os = "linux", test))]
fn exposed_on_each_mount(roots: &[&PathBuf]) -> std::io::Result<app_folders::Exposed> {
    let on_routes = app_folders::on_routes()?;
    let mut on_mounts = app_folders::Exposed::default();
    for folder in &on_routes.folders {
        on_mounts.parts.extend(parts_of(folder)?);
    }
    for (paths, found, can_be_folder) in [
        (on_routes.folders, &mut on_mounts.folders, true),
        (on_routes.directories, &mut on_mounts.directories, true),
        (on_routes.links, &mut on_mounts.links, false),
    ] {
        for path in paths {
            match path.symlink_metadata() {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                // The entry did not exist when Halv read the route.
                Ok(metadata) if metadata.is_dir() && !can_be_folder => {
                    return Err(std::io::Error::other(format!(
                        "`{}` changed during the search",
                        path.display()
                    )));
                }
                _ => found.extend(paths_of(&path)?),
            }
        }
    }
    // The host can use a folder above the route as the source of a mount. A
    // command must also not move a mounted part while Halv looks for it.
    let above = on_mounts
        .directories
        .iter()
        .chain(&on_mounts.parts)
        .flat_map(|directory| directory.ancestors().skip(1))
        .map(std::path::Path::to_path_buf)
        .collect::<Vec<_>>();
    on_mounts.directories.extend(above);
    Ok(on_mounts.inside(roots))
}

/// True when `path` is of the given type, or when a closed folder hides its
/// type. Bubblewrap then fails, or it mounts the path if a command opened the
/// folder again.
#[cfg(any(target_os = "linux", test))]
fn can_be(path: &std::path::Path, is_type: fn(&std::fs::Metadata) -> bool) -> bool {
    match path.symlink_metadata() {
        Ok(metadata) => is_type(&metadata),
        Err(error) => error.kind() == std::io::ErrorKind::PermissionDenied,
    }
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
fn mounts(roots: &[&PathBuf]) -> std::io::Result<BTreeMap<PathBuf, &'static str>> {
    let exposed = exposed_on_each_mount(roots)?;
    // Halv keeps its worktrees in the app data folder. A mount can show one of
    // them, and it stays writable when it is open as the project.
    let parts = exposed
        .parts
        .into_iter()
        .filter(|part| !roots.contains(&part));
    let read_only = exposed
        .folders
        .into_iter()
        .filter(|folder| can_be(folder, std::fs::Metadata::is_dir))
        .chain(parts)
        .collect::<BTreeSet<_>>();
    // The host can also show a route again inside an app folder. The nearest
    // folder around the path decides.
    let is_writable = |path: &std::path::Path| {
        path.ancestors()
            .find_map(|folder| {
                if read_only.contains(folder) {
                    return Some(false);
                }
                roots.iter().any(|root| *root == folder).then_some(true)
            })
            .unwrap_or(false)
    };
    let link_folders = exposed
        .links
        .iter()
        .filter(|link| can_be(link, std::fs::Metadata::is_symlink))
        .filter_map(|link| link.parent())
        .filter(|folder| is_writable(folder))
        .map(std::path::Path::to_path_buf)
        .collect::<BTreeSet<_>>();

    let mut mounts = roots
        .iter()
        .map(|root| root.to_path_buf())
        .chain(
            exposed
                .directories
                .into_iter()
                .filter(|directory| is_writable(directory)),
        )
        .map(|path| (path, "--bind"))
        .collect::<BTreeMap<_, _>>();
    for path in link_folders.iter().chain(&read_only).cloned() {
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
    Ok(mounts)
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
