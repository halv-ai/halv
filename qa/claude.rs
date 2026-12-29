// QA fixture of an agent CLI. No network, no credentials.
use std::io::{BufRead, Write};
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let has = |x: &str| args.iter().any(|a| a == x);
    if has("--version") { println!("2.1.358 (Claude Code)"); return; }
    if args.first().map(String::as_str) == Some("auth") { println!("Logged in (Halv QA fixture)"); return; }
    if has("-p") || has("--print") { println!("Halv QA fixture"); return; }
    let log = std::env::var("QA_AGENT_LOG").unwrap_or_default();
    let note = |s: &str| if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
        let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
        let _ = writeln!(f, "{ms} pid={} {s}", std::process::id());
    };
    note("main started");
    println!("QA-AGENT-READY");
    note("first line written");
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        note(&format!("line {line:?}"));
        println!("GOT {line:?}");
        if line.trim() == "quit" { note("quit"); return; }
    }
}
