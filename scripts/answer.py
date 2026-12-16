#!/usr/bin/env python3
"""疑似端末で命令を流し、質問に順に答える。setup と teardown の確認の質問を、人と同じ道で試すために使う。
使い方: scripts/answer.py '<質問の一部>=<答え>' ... -- <命令...>"""
import os, pty, sys, time

split = sys.argv.index("--")
answers = [a.split("=", 1) for a in sys.argv[1:split]]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[split + 1], sys.argv[split + 1:])
seen = b""
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    seen += data
    sys.stdout.buffer.write(data)
    sys.stdout.flush()
    if answers and answers[0][0].encode() in seen:
        time.sleep(0.3)
        os.write(fd, answers.pop(0)[1].encode() + b"\n")
        seen = b""
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
if answers:
    print(f"\n出なかった質問: {[a[0] for a in answers]}", file=sys.stderr)
sys.exit(code or (3 if answers else 0))
