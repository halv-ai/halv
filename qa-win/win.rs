// Changes the real window of a process: size, drag, close, state. Windows only.
use std::ffi::c_void;
type H = *mut c_void;
#[repr(C)] #[derive(Default, Clone, Copy)] struct Rect { l: i32, t: i32, r: i32, b: i32 }
#[link(name = "user32")]
extern "system" {
    fn EnumWindows(f: extern "system" fn(H, isize) -> i32, p: isize) -> i32;
    fn GetWindowThreadProcessId(h: H, pid: *mut u32) -> u32;
    fn GetWindowTextW(h: H, s: *mut u16, n: i32) -> i32;
    fn GetWindowRect(h: H, r: *mut Rect) -> i32;
    fn SetWindowPos(h: H, after: H, x: i32, y: i32, w: i32, hh: i32, flags: u32) -> i32;
    fn PostMessageW(h: H, m: u32, w: usize, l: isize) -> i32;
    fn SendMessageW(h: H, m: u32, w: usize, l: isize) -> isize;
    fn IsWindowVisible(h: H) -> i32;
    fn GetSystemMetrics(i: i32) -> i32;
    fn SetProcessDPIAware() -> i32;
    fn SendMessageTimeoutW(h: H, m: u32, w: usize, l: isize, flags: u32, ms: u32, out: *mut usize) -> isize;
}
struct Find { pid: u32, h: H }
extern "system" fn each(h: H, p: isize) -> i32 {
    let f = unsafe { &mut *(p as *mut Find) };
    let (mut pid, mut s) = (0, [0_u16; 64]);
    unsafe { GetWindowThreadProcessId(h, &mut pid); }
    let n = unsafe { GetWindowTextW(h, s.as_mut_ptr(), 64) } as usize;
    let mut r = Rect::default(); unsafe { GetWindowRect(h, &mut r); }
    if pid == f.pid && String::from_utf16_lossy(&s[..n]) == "Halv" && r.r - r.l > 500 { f.h = h; return 0; }
    1
}
fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let n = |i: usize| a[i].parse::<i32>().unwrap();
    unsafe { SetProcessDPIAware(); }
    let mut f = Find { pid: n(1) as u32, h: std::ptr::null_mut() };
    unsafe { EnumWindows(each, &mut f as *mut _ as isize); }
    if f.h.is_null() { println!("no window"); std::process::exit(2); }
    // SWP_NOZORDER | SWP_NOACTIVATE
    let set = |w, h| unsafe { SetWindowPos(f.h, std::ptr::null_mut(), 0, 0, w, h, 0x14) };
    match a[0].as_str() {
        "size" => { set(n(2), n(3)); }
        // The user holds the border: WM_ENTERSIZEMOVE, many sizes, WM_EXITSIZEMOVE.
        "drag" => { let (w, from, to, ms) = (n(2), n(3), n(4), n(5)); let steps = (ms / 16).max(1);
            unsafe { SendMessageW(f.h, 0x231, 0, 0); }
            for k in 1..=steps { set(w, from + (to - from) * k / steps); std::thread::sleep(std::time::Duration::from_millis(16)); }
            unsafe { SendMessageW(f.h, 0x232, 0, 0); } }
        // Asks the window for an answer all the time (WM_NULL) for N ms, and tells the longest wait.
        "watch" => { let (start, mut worst, mut asks) = (std::time::Instant::now(), 0, 0);
            println!("watching");
            while start.elapsed().as_millis() < n(2) as u128 { let t = std::time::Instant::now(); let mut out = 0; unsafe { SendMessageTimeoutW(f.h, 0, 0, 0, 0, 30000, &mut out); } worst = worst.max(t.elapsed().as_millis()); asks += 1; std::thread::sleep(std::time::Duration::from_millis(5)); }
            println!("worst={worst} asks={asks}"); return; }
        "close" => unsafe { PostMessageW(f.h, 0x10, 0, 0); },
        _ => {}
    }
    let mut r = Rect::default();
    unsafe { GetWindowRect(f.h, &mut r); println!("{}x{} visible={} screen={}x{}", r.r - r.l, r.b - r.t, IsWindowVisible(f.h), GetSystemMetrics(0), GetSystemMetrics(1)); }
}
