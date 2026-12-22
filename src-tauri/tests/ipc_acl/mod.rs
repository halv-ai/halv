//! Pin the command-level ACL of the two local Halv interfaces.
//! This does not check argument scopes or run IPC commands.

use std::collections::{BTreeMap, BTreeSet};

use tauri::ipc::Origin;
use tauri::utils::{
    acl::{
        capability::Capability, get_capabilities, manifest::Manifest, resolved::Resolved,
        ExecutionContext,
    },
    platform::Target,
};

// Use the copies for this Cargo build, not the shared files in gen/schemas.
const MANIFESTS: &str = include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json"));
const CAPABILITIES: &str = include_str!(concat!(env!("OUT_DIR"), "/capabilities.json"));
const SNAPSHOT: &str = include_str!("../snapshots/ipc-acl.txt");
const LABELS: [&str; 2] = ["main", "tray"];

fn selected_capabilities() -> BTreeMap<String, Capability> {
    // `test = true` skips only the macOS Info.plist embed. Without it, this
    // second expansion in the lib test build defines `_EMBED_INFO_PLIST` again
    // (lib.rs has the first) and the crate does not compile on macOS.
    let context: tauri::Context<tauri::Wry> = tauri::generate_context!(test = true);
    let files = serde_json::from_str(CAPABILITIES).expect("parse generated capabilities.json");
    get_capabilities(context.config(), files, None).expect("select Tauri capabilities")
}

fn effective_lines(capabilities: BTreeMap<String, Capability>) -> BTreeSet<String> {
    let manifests: BTreeMap<String, Manifest> =
        serde_json::from_str(MANIFESTS).expect("parse generated acl-manifests.json");
    let resolved =
        Resolved::resolve(&manifests, capabilities, Target::current()).expect("resolve Tauri ACL");
    assert!(
        resolved.has_app_acl,
        "Tauri no longer checks the app command ACL"
    );
    let commands = resolved
        .allowed_commands
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    for (command, entries) in &resolved.allowed_commands {
        for label in LABELS {
            assert!(
                !entries.iter().any(|entry| matches!(
                    entry.context,
                    ExecutionContext::Remote { .. }
                ) && entry
                    .windows
                    .iter()
                    .chain(&entry.webviews)
                    .any(|pattern| pattern.matches(label))),
                "{label} has a remote grant for {command}; review remote IPC separately"
            );
        }
    }
    // Let Tauri apply window/webview patterns, origins, and deny precedence.
    let authority = tauri::runtime_authority!(manifests, resolved);
    let mut lines = BTreeSet::new();
    for label in LABELS {
        for command in &commands {
            if authority
                .resolve_access(command, label, label, &Origin::Local)
                .is_some()
            {
                lines.insert(format!("{label} {command}"));
            }
        }
    }
    lines
}

fn snapshot_diff(actual: &BTreeSet<String>) -> String {
    let expected: BTreeSet<_> = SNAPSHOT
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        // The macOS app does not contain the notification plugin.
        .filter(|line| {
            !(cfg!(target_os = "macos") && line.starts_with("main plugin:notification|"))
        })
        .map(str::to_owned)
        .collect();
    actual
        .difference(&expected)
        .map(|line| format!("+ {line}\n"))
        .chain(
            expected
                .difference(actual)
                .map(|line| format!("- {line}\n")),
        )
        .collect()
}

fn assert_snapshot(capabilities: BTreeMap<String, Capability>) {
    let diff = snapshot_diff(&effective_lines(capabilities));
    assert!(
        diff.is_empty(),
        "Effective IPC ACL changed on {} (+ added, - removed):\n{diff}\
         Review each addition for security or add a deny-* permission.\n\
         To print the new list, run from src-tauri:\n\
         cargo test --locked --lib print_ipc_acl_snapshot -- --ignored --nocapture\n\
         After review, replace the command lines in tests/snapshots/ipc-acl.txt.",
        std::env::consts::OS,
    );
}

#[test]
fn effective_ipc_acl_matches_snapshot() {
    assert_snapshot(selected_capabilities());
}

#[test]
#[should_panic(expected = "+ main plugin:tray|show_menu")]
fn removing_a_tauri_2_13_deny_reports_the_new_grant() {
    let mut capabilities = selected_capabilities();
    let permissions = &mut capabilities
        .get_mut("default")
        .expect("main capability")
        .permissions;
    let before = permissions.len();
    permissions.retain(|entry| entry.identifier().get() != "core:tray:deny-show-menu");
    assert_eq!(permissions.len() + 1, before);

    // Change only the in-memory input and run the same check as CI.
    assert_snapshot(capabilities);
}

#[test]
#[ignore = "Print the candidate command list for review; do not update the snapshot automatically."]
fn print_ipc_acl_snapshot() {
    for line in effective_lines(selected_capabilities()) {
        println!("{line}");
    }
}
