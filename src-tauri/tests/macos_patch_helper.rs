fn main() {
    #[cfg(target_os = "macos")]
    macos::run();
}

#[cfg(target_os = "macos")]
mod macos {
    use halv_lib::exec::{self, ApprovalPolicy, PatchSafety, WorkspaceRoots};
    use std::{fs, io::ErrorKind, os::unix::fs::PermissionsExt, path::PathBuf};

    const NEIGHBOR_PATH: &str = "HALV_TEST_PATCH_NEIGHBOR";

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    pub fn run() {
        // The launcher re-executes this binary, as it does with the app binary.
        if std::env::var_os("HALV_APPLY_PATCH_HELPER").is_some() {
            // Test the kernel boundary before the patch code checks its roots.
            let neighbor = std::env::var_os(NEIGHBOR_PATH).unwrap();
            let error = fs::OpenOptions::new()
                .write(true)
                .open(neighbor)
                .expect_err("Seatbelt must deny a write to the sibling file");
            assert_eq!(error.kind(), ErrorKind::PermissionDenied);
            std::process::exit(exec::run_apply_patch_helper_from_stdin());
        }
        assert!(std::path::Path::new("/usr/bin/sandbox-exec").is_file());
        // The fixture must be outside "/tmp" and the temp directory, which
        // are scratch roots. It is in the ignored `target` folder, so an
        // aborted run leaves nothing in the source tree.
        let fixture_parent = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("halv-test-fixtures");
        fs::create_dir_all(&fixture_parent).unwrap();
        let fixture_path = fixture_parent
            .canonicalize()
            .unwrap()
            .join(format!("halv-patch-helper-{:032x}", rand::random::<u128>()));
        fs::create_dir(&fixture_path).unwrap();
        let fixture = Fixture(fixture_path);
        let cwd = fixture.0.join("project");
        let outside = fixture.0.join("outside");
        fs::create_dir(&cwd).unwrap();
        fs::create_dir(&outside).unwrap();
        let neighbor = outside.join("neighbor.txt");
        fs::write(&neighbor, "unchanged\n").unwrap();
        #[expect(
            clippy::disallowed_methods,
            reason = "this program has no other test and no other thread yet"
        )]
        std::env::set_var(NEIGHBOR_PATH, &neighbor);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime.block_on(approved_out_of_root_patch_writes_only_the_approved_file(
            cwd, outside, neighbor,
        ));
    }

    async fn approved_out_of_root_patch_writes_only_the_approved_file(
        cwd: PathBuf,
        outside: PathBuf,
        neighbor: PathBuf,
    ) {
        let approved = outside.join("approved.txt");
        let roots = WorkspaceRoots::for_cwd(&cwd);
        assert!(!roots.contains_writable_path(&approved));
        assert!(!roots.contains_writable_path(&neighbor));

        let patch = format!(
            "*** Begin Patch\n*** Add File: {}\n+approved\n*** End Patch",
            approved.display()
        );
        let parsed = exec::parse_apply_patch(&patch).unwrap();
        let PatchSafety::RequiresApproval(paths) =
            exec::assess_patch_safety(&parsed, &cwd, &roots, ApprovalPolicy::OnRequest)
        else {
            panic!("an out-of-root patch must require approval");
        };
        assert_eq!(paths, [approved.to_str().unwrap()]);
        let roots = roots.approved_patch_roots(&cwd, &paths).unwrap();
        exec::apply_patch_sandboxed(cwd.clone(), patch, roots.clone())
            .await
            .expect("the Seatbelt helper must create the approved file");
        assert_eq!(fs::read_to_string(&approved).unwrap(), "approved\n");

        fs::set_permissions(&approved, fs::Permissions::from_mode(0o750)).unwrap();
        let patch = format!(
            "*** Begin Patch\n*** Update File: {}\n@@\n-approved\n+updated\n*** End Patch",
            approved.display()
        );
        exec::apply_patch_sandboxed(cwd.clone(), patch, roots.clone())
            .await
            .expect("the Seatbelt helper must update the approved file");
        assert_eq!(fs::read_to_string(&approved).unwrap(), "updated\n");
        assert_eq!(
            fs::metadata(&approved).unwrap().permissions().mode() & 0o777,
            0o750
        );

        let patch = format!(
            "*** Begin Patch\n*** Update File: {}\n@@\n-unchanged\n+unexpected\n*** End Patch",
            neighbor.display()
        );
        let error = exec::apply_patch_sandboxed(cwd, patch, roots)
            .await
            .expect_err("the sibling file is not approved");
        assert!(
            error.contains("outside the workspace-write roots"),
            "{error}"
        );
        assert_eq!(fs::read_to_string(neighbor).unwrap(), "unchanged\n");
        assert_eq!(fs::read_dir(outside).unwrap().count(), 2);
        println!("macOS Seatbelt helper: approved file created and updated; sibling write denied");
    }
}
