"""Writes one crate per variant of linux_tree.rs with a fork storm measurement."""
import os, sys
s = open('src-tauri/src/exec/linux_tree.rs').read()
i = s.rindex('}')
s = s[:i] + r'''
    #[test]
    #[ignore]
    fn storm_measure() {
        let end = Instant::now() + Duration::from_secs(std::env::var("SECONDS_TO_RUN").unwrap().parse().unwrap());
        let (mut rounds, mut bad, mut left) = (0u32, 0u32, 0usize);
        while Instant::now() < end {
            let marker = format!("halv-storm-{}-{rounds}", std::process::id());
            let script = format!(r#"exec perl -MPOSIX -e '
                $| = 1; my $n = 0;
                while ($n < 300) {{
                    my $pid = fork();
                    if (!defined $pid) {{ select(undef, undef, undef, 0.001); next; }}
                    if ($pid == 0) {{ POSIX::setsid(); $n = 298 if $n < 298; $n++; next; }}
                    $n++;
                    print "$$\n" if $n == 1;
                }}
                sleep 60;
            ' {marker}"#);
            let (mut child, root, _) = start(&script, 1);
            thread::sleep(Duration::from_micros(u64::from(rounds % 10) * 700));
            root.terminate();
            child.wait().unwrap();
            thread::sleep(Duration::from_millis(3));
            let alive: Vec<Process> = processes_with_argument(&marker)
                .into_iter().filter(|p| !matches!(p.state, 'Z' | 'X')).collect();
            // A process that got SIGKILL can still be on its way out.
            thread::sleep(Duration::from_millis(if alive.is_empty() { 0 } else { 300 }));
            let alive = if alive.is_empty() { alive } else { processes_with_argument(&marker) };
            if !alive.is_empty() {
                bad += 1;
                left += alive.len();
                println!("SURVIVOR round {rounds}: {alive:?}");
                for p in &alive { signal_if_current(p.identity, libc::SIGKILL); }
            }
            rounds += 1;
        }
        println!("QA3973 rounds={rounds} rounds_with_survivors={bad} survivors={left}");
    }
}
'''
for name, a, b in [('two', '', ''), ('one', 'QUIET_SCANS: usize = 2', 'QUIET_SCANS: usize = 1')]:
    t = s
    if a:
        assert t.count(a) == 1
        t = t.replace(a, b)
    d = f'{sys.argv[1]}/{name}/src'
    os.makedirs(d, exist_ok=True)
    open(d + '/linux_tree.rs', 'w').write(t)
    open(d + '/lib.rs', 'w').write('#![allow(warnings)]\nmod linux_tree;\n')
    open(f'{sys.argv[1]}/{name}/Cargo.toml', 'w').write('[package]\nname="lt"\nversion="0.0.0"\nedition="2021"\n[dependencies]\nlibc="0.2"\n[workspace]\n')
