"""Gives the X focus to the window of the app."""
import subprocess


def window():
    w = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "Halv"], capture_output=True, text=True).stdout.split()
    subprocess.run(["xdotool", "windowfocus", w[-1]])
