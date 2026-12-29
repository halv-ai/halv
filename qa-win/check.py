"""Usage: check.py <database>. Prints the integrity of the database and its saved tabs."""
import json, pathlib, sqlite3, sys
c = sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True, timeout=10)
print(json.dumps({"integrity": c.execute("pragma integrity_check").fetchall()[0][0], "tabs": [r[0] for r in c.execute("select tab_key from workspace_tabs")]}))
