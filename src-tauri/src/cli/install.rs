use serde::Serialize;
use std::{
    env, fs,
    io::{self, Read},
    path::Path,
};
use tauri::{Manager, Webview};

const HEADER: &str = "#!/bin/sh\n# Halv CLI shim (managed by the Halv app)\n";

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallStatus {
    supported: bool,
    installed: bool,
    path: String,
    on_path: bool,
}

fn managed(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {
            let mut header = [0; HEADER.len()];
            match fs::File::open(path)?.read_exact(&mut header) {
                Ok(()) => Ok(header == HEADER.as_bytes()),
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Ok(false),
                Err(e) => Err(e),
            }
        }
        Ok(_) => Ok(false),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

#[cfg(unix)]
fn install(path: &Path, exe: &Path, dir: &Path) -> io::Result<()> {
    use std::{
        io::Write,
        os::unix::fs::{OpenOptionsExt, PermissionsExt},
    };
    fn quote(path: &Path) -> io::Result<String> {
        let s = path
            .to_str()
            .ok_or_else(|| io::Error::other("Halv requires UTF-8 paths for the command line."))?;
        Ok(format!("'{}'", s.replace('\'', "'\"'\"'")))
    }
    fn check(path: &Path) -> io::Result<()> {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
            Ok(_) if managed(path)? => Ok(()),
            _ => Err(io::Error::other(format!(
                "Refusing to overwrite {}. Move it first.",
                path.display()
            ))),
        }
    }
    check(path)?;
    let script = format!(
        "{HEADER}exec {} --cli --data-dir {} \"$@\"\n",
        quote(exe)?,
        quote(dir)?
    );
    fs::create_dir_all(path.parent().unwrap())?;
    let temp = path.with_file_name(format!(".halv-{}", crate::storage::new_uuid_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    let result = (|| {
        file.write_all(script.as_bytes())?;
        file.set_permissions(fs::Permissions::from_mode(0o755))?;
        check(path)?;
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn dispatch(webview: Webview, write: bool) -> Result<InstallStatus, String> {
    super::require_main(&webview)?;
    if !cfg!(any(target_os = "macos", target_os = "linux")) {
        return Ok(InstallStatus::default());
    }
    let app = webview.app_handle();
    let bin = app
        .path()
        .home_dir()
        .map_err(|e| e.to_string())?
        .join(".local/bin");
    let path = bin.join("halv");
    if write {
        #[cfg(unix)]
        install(
            &path,
            &env::current_exe().map_err(|e| e.to_string())?,
            &crate::app_data::resolved_app_data_dir(app)?,
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(InstallStatus {
        supported: true,
        installed: managed(&path).map_err(|e| e.to_string())?,
        path: path.to_string_lossy().into_owned(),
        on_path: env::var_os("PATH")
            .is_some_and(|paths| env::split_paths(&paths).any(|p| p == bin)),
    })
}

#[tauri::command]
pub(crate) fn cli_install_status(webview: Webview) -> Result<InstallStatus, String> {
    dispatch(webview, false)
}
#[tauri::command]
pub(crate) fn cli_install(webview: Webview) -> Result<InstallStatus, String> {
    dispatch(webview, true)
}

#[cfg(all(test, unix))]
#[test]
fn shim_installation() {
    use std::os::unix::fs::PermissionsExt;
    let dir = super::tests::Temp::new();
    let path = dir.0.join(".local/bin/halv");
    let data = Path::new("/Data/O'Brien");
    install(&path, Path::new("/My App/It's Halv"), data).unwrap();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        r#"#!/bin/sh
# Halv CLI shim (managed by the Halv app)
exec '/My App/It'"'"'s Halv' --cli --data-dir '/Data/O'"'"'Brien' "$@"
"#
    );
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o755
    );
    install(&path, Path::new("/new"), data).unwrap();
    assert!(fs::read_to_string(&path).unwrap().contains("exec '/new'"));
    fs::write(&path, "foreign").unwrap();
    assert!(install(&path, data, data).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "foreign");
    fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink("missing", &path).unwrap();
    assert!(install(&path, data, data).is_err());
    assert!(path.is_symlink());
}
