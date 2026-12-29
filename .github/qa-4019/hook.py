"""Adds a delay before the read. It does nothing without its variable."""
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
open(path, "w").write(text)
