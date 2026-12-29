mod linux_tree;
use std::{io::Read, os::unix::process::CommandExt, process::{Command, Stdio}, thread, time::Duration};

fn alive(marker: &str) -> Vec<i32> {
    std::fs::read_dir("/proc").unwrap().flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<i32>().ok())
        .filter(|p| {
            let state = std::fs::read_to_string(format!("/proc/{p}/stat")).ok()
                .and_then(|s| s.rsplit_once(") ").map(|x| x.1.chars().next().unwrap()));
            !matches!(state, None | Some('Z') | Some('X'))
                && std::fs::read_to_string(format!("/proc/{p}/cmdline")).is_ok_and(|c| c.split('\0').any(|a| a == marker))
        }).collect()
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (label, program, arg, rounds) = (&a[1], &a[2], &a[3], a[4].parse::<usize>().unwrap());
    let (delay_us, gap_ms) = (a[5].parse().unwrap(), a[6].parse().unwrap());
    let (mut times, mut scans, mut survivors) = (vec![], vec![], 0);
    for round in 0..rounds {
        let marker = format!("qa4100-{}-{round}", std::process::id());
        let mut child = Command::new(program).args([arg, &marker]).stdin(Stdio::null())
            .stdout(Stdio::piped()).process_group(0).spawn().unwrap();
        let root = linux_tree::Root::of_child(child.id());
        child.stdout.as_mut().unwrap().read_exact(&mut [0; 2]).unwrap();
        thread::sleep(Duration::from_micros(delay_us));
        let (time, count) = root.measure(Duration::from_millis(gap_ms));
        child.wait().unwrap();
        thread::sleep(Duration::from_millis(10));
        let left = alive(&marker);
        survivors += usize::from(!left.is_empty());
        for pid in left { unsafe { libc::kill(pid, libc::SIGKILL); } }
        times.push(time.as_secs_f64() * 1e3);
        scans.push(count);
    }
    times.sort_by(f64::total_cmp);
    println!("QA4100 {label} rounds={rounds} median={:.1}ms p95={:.1}ms max={:.1}ms over30={} over64={} all_64_rounds={} survivors={survivors}",
        times[rounds / 2], times[rounds * 95 / 100], times[rounds - 1],
        times.iter().filter(|t| **t > 30.0).count(), times.iter().filter(|t| **t > 64.0).count(),
        scans.iter().filter(|s| **s >= 64).count());
}
