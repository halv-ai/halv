"""Another process holds the write lock of the database. Usage: lock.py <database> <seconds>"""
import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1], timeout=10, isolation_level=None)
c.execute("begin immediate"); t = time.time(); print("held", flush=True)
time.sleep(float(sys.argv[2])); c.execute("rollback"); c.close(); print("released %.2f" % (time.time() - t), flush=True)
