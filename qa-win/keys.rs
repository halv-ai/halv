// QA fixture of an agent CLI (claude.exe). No network, no credentials.
// It reads the console in raw mode, as a real agent does, and logs every byte
// it gets, so that a stray terminal answer shows in `agent.log`.
// Typed lines: `quit` exits 0, `fail` exits 1, `burst N` writes N lines and a wide one.
// A number in `silent.txt` next to the program: write nothing, exit 0 after that many ms.
use std::io::{IsTerminal, Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(windows)]
fn raw() -> i32 {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(which: u32) -> *mut std::ffi::c_void;
        fn SetConsoleMode(handle: *mut std::ffi::c_void, mode: u32) -> i32;
    }
    unsafe { SetConsoleMode(GetStdHandle(-10_i32 as u32), 0x0200) }
}
#[cfg(not(windows))]
fn raw() -> i32 { 0 }
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let dir = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
    let note = |s: String| if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("agent.log")) {
        let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
        let _ = f.write_all(format!("{ms}\t{}\t{s}\n", std::process::id()).as_bytes());
    };
    let has = |x: &str| args.iter().any(|a| a == x);
    if has("--version") { println!("2.1.358 (Claude Code)"); return; }
    if has("--help") { println!("QA fixture"); return; }
    if args.first().map(String::as_str) == Some("auth") { println!("Logged in (Halv QA fixture)"); return; }
    if has("-p") || has("--print") || !std::io::stdout().is_terminal() { println!("QA fixture"); return; }
    note(format!("start raw={} resume={}", raw(), has("--resume")));
    if let Some(ms) = std::fs::read_to_string(dir.join("silent.txt")).ok().and_then(|t| t.trim().parse().ok()) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
        note("exit 0 without text".into());
        return;
    }
    let write = |s: &str| { print!("{s}"); let _ = std::io::stdout().flush(); };
    write("QA-AGENT-READY\r\n");
    let (mut line, mut buffer) = (String::new(), [0_u8; 1024]);
    loop {
        let n = match std::io::stdin().lock().read(&mut buffer) { Ok(n) if n > 0 => n, other => { note(format!("end of input {other:?}")); return; } };
        let text = String::from_utf8_lossy(&buffer[..n]).into_owned();
        note(format!("keys {text:?}"));
        for c in text.chars() {
            if c != '\r' { line.push(c); if !c.is_control() { write(&c.to_string()); } continue; }
            write(&format!("\r\nGOT LINE {line:?}\r\n"));
            match line.as_str() { "quit" => { note("exit 0".into()); return; } "fail" => { note("exit 1".into()); std::process::exit(1) } _ => {} }
            if let Some(count) = line.strip_prefix("burst ").and_then(|t| t.parse::<u32>().ok()) {
                for k in 1..=count { write(&format!("answer {k} of {count}.\r\n")); std::thread::sleep(std::time::Duration::from_millis(8)); }
                write(&format!("W{}E\r\n", "0123456789".repeat(14)));
            }
            if let Some(count) = line.strip_prefix("lines ").and_then(|t| t.parse::<u32>().ok()) {
                for k in 1..=count { write(&format!("answer {k} of {count}.\r\n")); std::thread::sleep(std::time::Duration::from_millis(8)); }
            }
            line.clear();
        }
    }
}
