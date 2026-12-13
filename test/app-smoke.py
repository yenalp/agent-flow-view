#!/usr/bin/env python3
"""Smoke test for agent-flow-app: it starts and stays up, and a second `--toggle` launch closes it.

Needs a display (on Linux, e.g. GDK_BACKEND=broadway with gtk4-broadwayd running). Run it with
the python that has the GTK bindings:  python3 test/app-smoke.py
"""
import os
import subprocess
import sys
import time

APP = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'bin', 'agent-flow-app')


def fail(msg, proc=None):
    out = ''
    if proc is not None:
        if proc.poll() is None:
            proc.kill()
        out = proc.communicate()[0]
    sys.exit(f'FAIL: {msg}\n{out}')


first = subprocess.Popen([sys.executable, APP], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
time.sleep(8)
if first.poll() is not None:
    fail(f'app exited during startup (code {first.returncode})', first)
print('app is running')

try:
    second = subprocess.run([sys.executable, APP, '--toggle'], capture_output=True, text=True, timeout=20)
except subprocess.TimeoutExpired:
    fail('second launch hung instead of handing --toggle to the running app', first)
if second.returncode != 0:
    fail(f'--toggle launch failed (code {second.returncode}): {second.stdout}{second.stderr}', first)

try:
    first.wait(timeout=15)
except subprocess.TimeoutExpired:
    fail('--toggle did not close the running app', first)
print('--toggle closed it')
