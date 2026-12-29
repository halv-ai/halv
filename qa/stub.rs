// QA fixture of an agent CLI (claude.exe and kimi.exe). No network, no credentials.
// `mode.txt` next to the program holds the behavior of the next terminal start:
//   echo        writes text at once, then reads lines
//   exit N      writes nothing and exits 0 after N ms
//   text N      writes text at once and exits 0 after N ms
//   silent      writes nothing and stays alive
//   late N      writes text after N ms, then reads lines
use std::io::{BufRead, IsTerminal, Write};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let exe = std::env::current_exe().unwrap();
    let name = exe.file_stem().unwrap().to_string_lossy().to_lowercase();
    let dir = exe.parent().unwrap().to_path_buf();
    let note = |s: String| if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("agent.log")) {
        let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
        let _ = f.write_all(format!("{ms}\t{name}\t{}\t{s}\n", std::process::id()).as_bytes());
    };
    let has = |x: &str| args.iter().any(|a| a == x);
    if has("--version") { println!("{}", if name == "kimi" { "kimi, version 1.9.0" } else { "2.1.358 (Claude Code)" }); return; }
    if has("--help") { println!("QA fixture"); return; }
    if args.first().map(String::as_str) == Some("auth") { println!("Logged in (Halv QA fixture)"); return; }
    if has("-p") || has("--print") || !std::io::stdout().is_terminal() { note(format!("other {args:?}")); println!("QA fixture"); return; }
    let mode = std::fs::read_to_string(dir.join("mode.txt")).unwrap_or_default();
    let mut words = mode.split_whitespace();
    let what = words.next().unwrap_or("echo").to_string();
    let wait = Duration::from_millis(words.next().and_then(|n| n.parse().ok()).unwrap_or(0));
    let message = args.iter().rev().find(|a| a.contains("qa498")).cloned().unwrap_or_default();
    note(format!("start {what} {} argument={message:?}", wait.as_millis()));
    let write = |s: &str| { print!("{s}\r\n"); let _ = std::io::stdout().flush(); };
    match what.as_str() {
        "exit" => { std::thread::sleep(wait); note("exit 0 without text".into()); std::process::exit(0) }
        "text" => { write("QA-AGENT-READY"); note("text".into()); std::thread::sleep(wait); note("exit 0 after text".into()); std::process::exit(0) }
        "late" => { std::thread::sleep(wait); write("QA-AGENT-READY"); note("text".into()); }
        "silent" => {}
        _ => { write("QA-AGENT-READY"); note("text".into()); if !message.is_empty() { write(&format!("GOT ARGUMENT {message}")); } }
    }
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        note(format!("line {line:?}"));
        if what != "silent" { write(&format!("GOT LINE {line}")); }
    }
    note("end of input".into());
}
