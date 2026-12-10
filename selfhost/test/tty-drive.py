#!/usr/bin/env python3
"""Runs a command on a real terminal (pty) and answers its prompts, like a
person would: each time the output ends with ': ' the next answer is typed.
Prints everything the terminal showed (hidden input is not shown by design).

  python3 tty-drive.py 'answer1' 'answer2' -- ./dypai credentials add demo
"""
import os, pty, sys, time, select

i = sys.argv.index("--")
answers, cmd = sys.argv[1:i], sys.argv[i + 1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
out = b""
pending = list(answers)
deadline = time.time() + 600
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.5)
    if r:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
        if pending and out.rstrip(b" ").endswith(b":") and out.endswith(b": "):
            time.sleep(0.2)
            os.write(fd, pending.pop(0).encode() + b"\n")
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode("utf8", "replace"))
sys.exit(os.waitstatus_to_exitcode(status))
