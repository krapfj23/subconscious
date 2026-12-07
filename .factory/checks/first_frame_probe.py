#!/usr/bin/env python3
"""TES-42 first-frame regression probe (durable factory check artifact).

Lives on the ticket branch at .factory/checks/first_frame_probe.py so any
session that checks out the branch can run the contract's assertions; its
sha256 is pinned in .factory/contract.yaml's preconditions.

Runs a public executable given as literal trailing arguments under a real
pty (or inside a real tmux server with --tmux), optionally holding the
OpenCode DB startup probe pending via a PATH shim:
  --stall-opencode SECONDS          sleep shim: dies if SIGTERM'd (6.2.0's
                                    spawnSync cap can kill it at its 5 s
                                    deadline, bounding the blank at ~5.1 s)
  --stall-opencode-immune SECONDS   shim that ignores SIGTERM (trap '' TERM):
                                    6.2.0's spawnSync timeout can only send
                                    SIGTERM, so the blank becomes indefinite
                                    — the reported shape (review finding R5)

Frame predicate (raw pty stream, review finding R2): alt-screen enter
(ESC[?1049h) AND the painted logo — 'Subconscious CLI' followed only by SGR
escapes (ESC[...m) and spaces, then 'v' + version. Measured raw paint:
ESC[38;5;202;1m Subconscious CLI ESC[m ' ' ESC[38;5;102m v9.0.0 ESC[m.
The literal 'Subconscious CLI v' never occurs on the raw stream, and the
OSC window title (ESC]2;Subconscious CLI BEL) inside the capability preamble
is explicitly NOT a frame marker; the preamble alone is not a frame.
Inside tmux the frame marker is the rendered logo text in the pane capture
(the pane cannot show the OSC title).

'Pending' is evaluated at WINDOW CLOSE, never at frame-detection time
(review finding R3): the shim's start marker exists, its exit marker does
not, and the shim process (pid recorded in the start marker) is still alive.
The prebuilt path can paint before the shim even starts (measured 14 ms
before its start marker); that still proves the frame preceded the probe's
return, so it counts as pending at close.

--guard-no-native (review finding R3): refuse to run (setup exit 2) when
./bin/native exists in the checkout — bin/tui.js resolveTuiExecutable prefers
a packaged binary over `go run`, so a leftover build would silently switch
the code path under test and make results order-dependent. TES42-C4 is the
only prebuilt run: it builds, moves the binary out of the checkout, and
points SUBC_TUI_BIN (honored first by bin/tui.js) at the moved copy.

Network pinning: the child's outbound network is pointed at a local black
hole (HTTP(S)_PROXY=http://127.0.0.1:9, honored by the launcher's
proxy-aware fetch layer, bin/network.js). The first frame is drawn from
local state only, but the update check reaches the npm registry and — when
the registry lists a newer version — the Go TUI quits mid-window
(offerUpdate -> tea.Quit), aborting the probe shim ~70 ms after the frame.
Registry state is external and time-varying (it changed between the
tester's 2026-12-02 runs and this one), so it is pinned out; update
prompts are outside the contract's scope.

Every measured run is preceded by one warmup invocation (stall disabled,
plain pty 25x80, up to 30 s) so a cold Go build cache cannot masquerade as
the symptom.

Protocol (stdout, exactly one marker line):
  FACTORY_REGRESSION <id> PASS <invocation>   exit 0   expected behavior
  FACTORY_REGRESSION <id> FAIL <invocation>   exit 1   reported symptom only
Setup failures exit 2 and unexpected outcomes exit 3, both WITHOUT a
FACTORY_REGRESSION line. Details go to stderr; a run record (record.json)
and the raw pty capture (measured.raw) land in the run's workdir under
/tmp/opencode/tes42-*.
"""

import argparse
import atexit
import fcntl
import json
import os
import pty
import re
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

LOGO_RE = re.compile(rb"Subconscious\s+CLI(?:\x1b\[[0-9;]*m|[ ])*v\d+\.\d+\.\d+")
LOGO_TEXT_RE = re.compile(r"Subconscious\s+CLI\s+v\d+\.\d+\.\d+")
ALT_ENTER = b"\x1b[?1049h"
WORKROOT = "/tmp/opencode"
WARMUP_WINDOW = 30.0
# The first frame is drawn from local state only, but the launcher's update
# check reaches the npm registry and — when the registry lists a newer
# version — the Go TUI quits mid-window (tui/cmd/subc-tui/main.go
# offerUpdate -> tea.Quit), which aborts the controller and SIGKILLs the
# probe shim ~70 ms after the frame. Registry state is external and
# time-varying (it changed between the tester's 2026-12-02 runs and now),
# so the probe pins the child's network to a local black hole; the fork's
# proxy-aware fetch layer (bin/network.js proxyAwareFetch) makes every
# outbound fetch fail fast. Update prompts are already outside this
# contract's scope.
BLACKHOLE_PROXY = "http://127.0.0.1:9"

_CHILDREN = set()  # pty child pids to reap/kill on any exit path
_TMUX = {"sock": None}  # tmux socket to kill on any exit path


def log(msg):
    print("probe: " + msg, file=sys.stderr, flush=True)


def _cleanup():
    for pid in list(_CHILDREN):
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            os.waitpid(pid, os.WNOHANG)
        except OSError:
            pass
    _CHILDREN.clear()
    sock = _TMUX["sock"]
    if sock:
        _TMUX["sock"] = None
        tmux = shutil.which("tmux")
        if tmux:
            subprocess.run(
                [tmux, "-L", sock, "kill-server"],
                capture_output=True,
            )


atexit.register(_cleanup)


def _watchdog(signum, frame):
    _cleanup()
    log("global watchdog fired; cleaned up tracked children")
    sys.exit(2)


def build_env(term, extra_path_dir=None):
    env = dict(os.environ)
    env["TERM"] = term
    # Pin outbound network to a local black hole (see BLACKHOLE_PROXY):
    # the launcher's own proxy-aware fetch layer then fails every outbound
    # fetch fast, so the time-varying npm registry state can never flip
    # updateAvailable and quit the TUI mid-window (offerUpdate -> tea.Quit).
    for var in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"):
        env[var] = BLACKHOLE_PROXY
    for var in ("NO_PROXY", "no_proxy"):
        env.pop(var, None)
    if extra_path_dir:
        env["PATH"] = extra_path_dir + os.pathsep + env.get("PATH", "")
    return env


def make_shim(workdir, stall_seconds, immune=False):
    """PATH shim standing in for a slow or stuck `opencode db` probe."""
    shimdir = os.path.join(workdir, "shim")
    markers = os.path.join(workdir, "markers")
    os.makedirs(shimdir)
    os.makedirs(markers)
    shim = os.path.join(shimdir, "opencode")
    lines = [
        "#!/bin/sh",
        # Record the shim's pid so 'pending at window close' can be proven
        # from process liveness, not just marker files (a SIGKILLed shim
        # never writes its exit marker but is provably no longer pending).
        "printf '%s\\n' \"$$\" > '" + markers + "/started'",
    ]
    if immune:
        # 6.2.0's spawnSync timeout can only SIGTERM; ignoring it makes the
        # pre-spawn block indefinite — the reported shape (finding R5).
        lines.append("trap '' TERM")
    lines.append("sleep %d" % stall_seconds)
    lines.append("printf '[]\\n'")
    lines.append("printf '%s\\n' \"$$\" > '" + markers + "/finished'")
    with open(shim, "w") as handle:
        handle.write("\n".join(lines) + "\n")
    os.chmod(shim, 0o755)
    return shimdir, markers


def marker_state(markers, workdir):
    started_path = os.path.join(markers, "started")
    finished_path = os.path.join(markers, "finished")
    started = os.path.exists(started_path)
    finished = os.path.exists(finished_path)
    started_at = None
    shim_alive = False
    if started:
        try:
            started_at = os.stat(started_path).st_mtime
        except OSError:
            started_at = None
    if started and not finished:
        # The marker holds the shim's pid; confirm that pid is still a live
        # process whose cmdline references this run's workdir (PID-reuse
        # guard).
        try:
            with open(started_path) as handle:
                shim_pid = int(handle.read().strip().split()[0])
        except (OSError, ValueError, IndexError):
            shim_pid = None
        if shim_pid is not None:
            try:
                os.kill(shim_pid, 0)
                with open("/proc/%d/cmdline" % shim_pid, "rb") as handle:
                    cmdline = handle.read()
                shim_alive = workdir.encode() in cmdline
            except OSError:
                shim_alive = False
    return started, finished, started_at, shim_alive


def sweep_shims(workdir):
    """Kill any leftover shim `sh` processes referencing this run's workdir."""
    needle = workdir.encode()
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open("/proc/%s/cmdline" % entry, "rb") as handle:
                cmdline = handle.read()
        except OSError:
            continue
        if needle in cmdline:
            try:
                os.kill(int(entry), signal.SIGKILL)
            except OSError:
                pass


def run_in_pty(argv, cwd, env, rows, cols, window, markers=None, workdir=None,
               stop_on_frame=False):
    """Run argv under a fresh pty, observe for `window` seconds, always clean up.

    The shim pending-state snapshot is taken AFTER the window closes and
    BEFORE the cleanup killpg — the cleanup kills the whole process group
    (launcher, TUI, shim), so liveness must be read first. With
    stop_on_frame (warmup only) the observation ends as soon as a drawn
    frame is seen.
    """
    record = {
        "cmd": list(argv),
        "window": window,
        "rows": rows,
        "cols": cols,
        "first_byte": None,
        "alt_enter": None,
        "logo": None,
        "nbytes": 0,
        "end_state": "unknown",
        "exit_detail": None,
        "alive_at_window_end": False,
    }
    pid, master = pty.fork()
    if pid == 0:  # child: slave is its controlling terminal
        try:
            fcntl.ioctl(
                0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0)
            )
            os.chdir(cwd)
            os.execvpe(argv[0], argv, env)
        except Exception:
            os._exit(127)
    _CHILDREN.add(pid)
    t0 = time.monotonic()
    deadline = t0 + window
    buf = bytearray()
    while True:
        now = time.monotonic()
        if now >= deadline:
            break
        try:
            readable, _, _ = select.select([master], [], [], min(0.02, deadline - now))
        except InterruptedError:
            continue
        if not readable:
            continue
        try:
            chunk = os.read(master, 65536)
        except OSError:
            chunk = b""  # EIO once the child side closes
        if not chunk:
            break
        if record["first_byte"] is None:
            record["first_byte"] = round(time.monotonic() - t0, 3)
        buf += chunk
        if record["alt_enter"] is None and ALT_ENTER in buf:
            record["alt_enter"] = round(time.monotonic() - t0, 3)
        if record["logo"] is None and LOGO_RE.search(buf):
            record["logo"] = round(time.monotonic() - t0, 3)
        if stop_on_frame and (
            record["alt_enter"] is not None and record["logo"] is not None
        ):
            break
    record["nbytes"] = len(buf)
    record["raw"] = bytes(buf)

    # Window closed: snapshot liveness before any cleanup.
    try:
        waited, status = os.waitpid(pid, os.WNOHANG)
        if waited == 0:
            record["alive_at_window_end"] = True
            record["end_state"] = "alive"
        elif os.WIFEXITED(status):
            record["end_state"] = "exited"
            record["exit_detail"] = os.WEXITSTATUS(status)
        elif os.WIFSIGNALED(status):
            record["end_state"] = "signaled"
            record["exit_detail"] = os.WTERMSIG(status)
    except ChildProcessError:
        record["end_state"] = "reaped-elsewhere"

    # Snapshot the shim's pending state BEFORE cleanup kills its process.
    record["shim_snapshot"] = (
        marker_state(markers, workdir) if markers else None
    )

    # Cleanup: kill the whole process group (launcher, Go TUI, spawned shim).
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    for _ in range(100):
        try:
            waited, _ = os.waitpid(pid, os.WNOHANG)
            if waited == pid:
                break
        except ChildProcessError:
            break
        time.sleep(0.02)
    try:
        os.close(master)
    except OSError:
        pass
    _CHILDREN.discard(pid)
    return record


def run_in_tmux(argv, cwd, term, shimdir, rows, cols, window, workdir,
                markers=None):
    """Run argv inside a real tmux server; observe the pane for the window."""
    tmux = shutil.which("tmux")
    if not tmux:
        log("setup failure: tmux not found on PATH")
        sys.exit(2)
    sock = "tes42-%d" % os.getpid()
    _TMUX["sock"] = sock
    runner = os.path.join(workdir, "runner.sh")
    with open(runner, "w") as handle:
        handle.write("#!/bin/sh\n")
        if shimdir:
            handle.write("export PATH='%s':\"$PATH\"\n" % shimdir)
        handle.write("export TERM=%s\n" % shlex.quote(term))
        handle.write("export HTTP_PROXY=%s\n" % shlex.quote(BLACKHOLE_PROXY))
        handle.write("export HTTPS_PROXY=%s\n" % shlex.quote(BLACKHOLE_PROXY))
        handle.write("unset NO_PROXY no_proxy\n")
        handle.write("cd %s\n" % shlex.quote(cwd))
        handle.write("exec %s\n" % shlex.join(argv))
    os.chmod(runner, 0o755)
    subprocess.run([tmux, "-L", sock, "kill-server"], capture_output=True)
    started = subprocess.run(
        [
            tmux, "-L", sock, "-f", "/dev/null", "new-session",
            "-d", "-s", "main", "-x", str(cols), "-y", str(rows), runner,
        ],
        capture_output=True, text=True,
    )
    if started.returncode != 0:
        log("setup failure: tmux new-session failed: %s" % started.stderr.strip())
        sys.exit(2)
    record = {
        "cmd": list(argv),
        "window": window,
        "rows": rows,
        "cols": cols,
        "logo": None,
        "pane_dead": None,
        "alive_at_window_end": False,
    }
    t0 = time.monotonic()
    pane_text = ""
    while time.monotonic() - t0 < window:
        cap = subprocess.run(
            [tmux, "-L", sock, "capture-pane", "-p", "-t", "main"],
            capture_output=True, text=True,
        )
        pane_text = cap.stdout or ""
        if LOGO_TEXT_RE.search(pane_text):
            record["logo"] = round(time.monotonic() - t0, 3)
            break
        time.sleep(0.05)
    panes = subprocess.run(
        [tmux, "-L", sock, "list-panes", "-t", "main", "-F", "#{pane_dead}"],
        capture_output=True, text=True,
    )
    dead = (panes.stdout or "").strip().splitlines()
    record["pane_dead"] = bool(dead and dead[0] == "1")
    record["alive_at_window_end"] = not record["pane_dead"]
    record["pane_text"] = pane_text
    # Snapshot the shim's pending state BEFORE kill-server reaps the pane.
    record["shim_snapshot"] = (
        marker_state(markers, workdir) if markers else None
    )
    subprocess.run([tmux, "-L", sock, "kill-server"], capture_output=True)
    _TMUX["sock"] = None
    return record


def warmup(argv, cwd):
    """One stall-disabled pty run until a drawn frame, warming the Go build."""
    log("warmup: %s (stall disabled, plain pty 25x80, up to %.0f s)" % (
        " ".join(argv), WARMUP_WINDOW))
    env = build_env("xterm-256color")
    rec = run_in_pty(argv, cwd, env, 25, 80, WARMUP_WINDOW,
                     stop_on_frame=True)
    if rec["logo"] is None or rec["alt_enter"] is None:
        log(
            "setup failure: warmup never reached a drawn frame "
            "(first_byte=%s alt=%s logo=%s bytes=%d end=%s detail=%s)" % (
                rec["first_byte"], rec["alt_enter"], rec["logo"],
                rec["nbytes"], rec["end_state"], rec["exit_detail"]))
        sys.exit(2)
    log("warmup: frame complete at %.3f s (%d bytes)" % (rec["logo"], rec["nbytes"]))


def main():
    parser = argparse.ArgumentParser(
        description="TES-42 first-frame regression probe (see module docstring)")
    parser.add_argument("--rows", type=int, default=25)
    parser.add_argument("--cols", type=int, default=80)
    parser.add_argument("--term", default="xterm-256color")
    parser.add_argument("--window", type=float, default=4.0)
    parser.add_argument("--stall-opencode", type=int, default=None,
                        metavar="SECONDS",
                        help="sleep-shim seconds; the shim dies if SIGTERM'd")
    parser.add_argument("--stall-opencode-immune", type=int, default=None,
                        metavar="SECONDS",
                        help="SIGTERM-immune shim seconds (indefinite shape)")
    parser.add_argument("--tmux", action="store_true")
    parser.add_argument("--guard-no-native", action="store_true",
                        help="exit 2 if ./bin/native exists in the checkout")
    parser.add_argument("--id", dest="assertion_id", required=True,
                        help="assertion id for the FACTORY_REGRESSION line")
    parser.add_argument("command", nargs="+",
                        help="public executable and its arguments")
    args = parser.parse_args()

    if args.stall_opencode is not None and args.stall_opencode_immune is not None:
        log("setup failure: pass only one of --stall-opencode / "
            "--stall-opencode-immune")
        sys.exit(2)
    stall_seconds = (
        args.stall_opencode
        if args.stall_opencode is not None
        else args.stall_opencode_immune
    )
    immune = args.stall_opencode_immune is not None

    invocation = " ".join(args.command)
    aid = args.assertion_id
    cwd = os.getcwd()
    if args.guard_no_native and os.path.isdir(
        os.path.join(cwd, "bin", "native")
    ):
        log(
            "setup failure: ./bin/native exists in the checkout; "
            "bin/tui.js resolveTuiExecutable prefers a packaged binary over "
            "the go-run source path, so this run would not exercise the "
            "intended path (order-dependence, review finding R3). Remove "
            "bin/native first; TES42-C4's command moves its build out and "
            "sets SUBC_TUI_BIN instead."
        )
        sys.exit(2)
    os.makedirs(WORKROOT, exist_ok=True)
    workdir = tempfile.mkdtemp(prefix="tes42-%s-" % aid, dir=WORKROOT)
    log("workdir %s" % workdir)
    log("assertion %s, invocation %r, window %.1f s, stall=%s%s" % (
        aid, invocation, args.window, stall_seconds,
        " (SIGTERM-immune)" if immune else ""))

    signal.signal(signal.SIGALRM, _watchdog)
    signal.alarm(int(WARMUP_WINDOW + args.window + 60))
    try:
        warmup(args.command, cwd)

        markers = None
        shimdir = None
        if stall_seconds is not None:
            if stall_seconds <= args.window:
                log("setup failure: the stall must outlive the window")
                sys.exit(2)
            shimdir, markers = make_shim(workdir, stall_seconds, immune=immune)

        if args.tmux:
            rec = run_in_tmux(args.command, cwd, args.term, shimdir,
                             args.rows, args.cols, args.window, workdir,
                             markers=markers)
            frame = rec["logo"] is not None
            frame_note = "logo-in-pane at %s s" % rec["logo"]
        else:
            env = build_env(args.term, shimdir)
            rec = run_in_pty(args.command, cwd, env, args.rows, args.cols,
                             args.window, markers=markers, workdir=workdir)
            with open(os.path.join(workdir, "measured.raw"), "wb") as handle:
                handle.write(rec.pop("raw"))
            frame = rec["alt_enter"] is not None and rec["logo"] is not None
            frame_note = "alt=%s logo=%s first_byte=%s bytes=%d end=%s(%s)" % (
                rec["alt_enter"], rec["logo"], rec["first_byte"], rec["nbytes"],
                rec["end_state"], rec["exit_detail"])

        started = finished = None
        started_at = None
        shim_alive = False
        pending = False
        if markers:
            # Snapshot taken inside the runner at window close, before its
            # cleanup killed the process group (finding R3: pending is a
            # window-close state).
            started, finished, started_at, shim_alive = rec["shim_snapshot"]
            pending = bool(started and not finished and shim_alive)
            log("shim at window close: started=%s finished=%s alive=%s "
                "(pending=%s)" % (started, finished, shim_alive, pending))

        if stall_seconds is not None:
            if not started:
                verdict = ("unexpected: stall shim never started within "
                           "the window")
            elif finished:
                verdict = ("unexpected: stall shim returned before the "
                           "window closed")
            elif not shim_alive:
                verdict = ("unexpected: stall shim process was not alive at "
                           "window close (killed early — window/parameter "
                           "problem, not the reported symptom)")
            elif pending and frame:
                verdict = "PASS"
            elif pending and rec["alive_at_window_end"]:
                verdict = "FAIL"
            else:
                verdict = ("unexpected: no frame and the process was not "
                           "running at window end (%s)" % rec["end_state"])
        else:
            # No stall injected (C1/C3): the pass condition is the painted
            # frame itself (review finding R6 tightened this from 'any
            # application output' — the frame was measured at 0x0 too).
            if frame:
                verdict = "PASS"
            elif rec["alive_at_window_end"]:
                verdict = "FAIL"
            else:
                verdict = ("unexpected: no frame and the process was not "
                           "running at window end (%s)" % rec["end_state"])

        rec_out = {
            "assertion": aid,
            "invocation": invocation,
            "cwd": cwd,
            "verdict": verdict,
            "frame": frame,
            "stall_seconds": stall_seconds,
            "stall_immune": immune,
            "shim_started": started,
            "shim_finished": finished,
            "shim_alive_at_window_close": shim_alive,
            "probe_pending_at_window_close": pending,
            "shim_started_at_epoch": started_at,
            "tmux": args.tmux,
            "record": rec,
        }
        with open(os.path.join(workdir, "record.json"), "w") as handle:
            json.dump(rec_out, handle, indent=2, default=str)

        sweep_shims(workdir)
        log("measured: %s" % frame_note)
        if verdict == "PASS":
            print("FACTORY_REGRESSION %s PASS %s" % (aid, invocation))
            sys.exit(0)
        if verdict == "FAIL":
            print("FACTORY_REGRESSION %s FAIL %s" % (aid, invocation))
            sys.exit(1)
        log(verdict)
        sys.exit(3)
    finally:
        signal.alarm(0)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        # A probe crash is an infrastructure failure, never the reported
        # symptom: exit 2 without a FACTORY_REGRESSION line.
        import traceback

        traceback.print_exc()
        sys.exit(2)
