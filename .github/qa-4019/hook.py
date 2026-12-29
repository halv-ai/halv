"""Adds two switches to the tests. Both do nothing without their variable."""
import sys

path = sys.argv[1]
text = open(path).read()


def swap(old, new):
    global text
    assert text.count(old) == 1, old
    text = text.replace(old, new)


swap(
    "    fn identity_of(child: &Child) -> ProcessIdentity {\n",
    "    fn identity_of(child: &Child) -> ProcessIdentity {\n"
    '        if let Ok(ms) = std::env::var("QA_READ_DELAY_MS") {\n'
    "            thread::sleep(Duration::from_millis(ms.parse().unwrap()));\n"
    "        }\n",
)
swap(
    'let mut root = spawn_daemon(&mut seatbelt_launcher(&policy), &directory, ["0", "0", "0"]);',
    'let hold = std::env::var("QA_PARENT_HOLD").unwrap_or_else(|_| "0".into());\n'
    '        let mut root = spawn_daemon(&mut seatbelt_launcher(&policy), &directory, ["0", "0", &hold]);',
)
open(path, "w").write(text)
