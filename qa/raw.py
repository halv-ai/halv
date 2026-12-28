"""Raw reader of a terminal: writes each byte that the program gets. The key q ends it."""
import os, sys, termios, tty
old = termios.tcgetattr(0); tty.setraw(0); print("reader ready\r")
try:
    with open(sys.argv[1], "ab", 0) as f:
        while True:
            b = os.read(0, 64); f.write(b)
            if b"q" in b: break
finally: termios.tcsetattr(0, termios.TCSADRAIN, old)
