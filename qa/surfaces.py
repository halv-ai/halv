"""QA of PR #461 in the real Linux app. The cases are in surfaces_lib.py."""
from surfaces_lib import *

install(lib.DEFAULT); cases.template()
for fn in (terminal, composer, find, tree): run(fn)
finish(OLD)
