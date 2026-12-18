"""Windows process and checkout isolation for the full upstream Node.js suite."""
import msvcrt
import os
import subprocess
import shutil
import stat
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import win32con
import win32event
import win32job
import win32process


_spawn_lock = threading.Lock()
_worker = threading.local()


class JobTerminationTimeout(TimeoutError):
    """The killed process may still hold files in its checkout."""


def extract(bundle, directory):
    # bsdtar handles the vendored xz archives without requiring symlink rights.
    tar = Path(os.environ["SystemRoot"]) / "System32/tar.exe"
    subprocess.run([tar, "-xJf", bundle, "-C", directory], check=True)


def move_tree(source, dest):
    # Virus scanners and exiting children may briefly hold a directory open.
    for attempt in range(50):
        try:
            return source.rename(dest)
        except PermissionError:
            if attempt == 49:
                raise
            time.sleep(0.04)


def remove_readonly(func, path, error):
    # Some tests deliberately leave mode 0444 files in their scratch tree.
    if func is os.unlink and isinstance(error, PermissionError) and error.winerror == 5:
        info = os.lstat(path)
        if (stat.S_ISREG(info.st_mode) and info.st_file_attributes & stat.FILE_ATTRIBUTE_READONLY
                and not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            os.chmod(path, stat.S_IWRITE)
            return func(path)
    raise error


@contextmanager
def work_directory(root):
    # The suite root owns every checkout. A terminated descendant can keep
    # its cwd locked even after the primary process handle is signaled.
    cwd = tempfile.mkdtemp(dir=root)
    try:
        yield cwd
    finally:
        try:
            shutil.rmtree(cwd, onexc=remove_readonly)
        except PermissionError as error:
            if error.winerror != 32:
                raise
            # The enclosing TemporaryDirectory performs the final cleanup.
            # Keep the lock visible and never reuse this directory.
            print(f"Deferring cleanup of busy checkout {cwd}", file=sys.stderr)


@contextmanager
def checkout(path, bundles):
    root = path.parents[2]
    if getattr(_worker, "root", None) != root:
        cache = Path(tempfile.mkdtemp(dir=root))
        for bundle in bundles:
            extract(bundle, cache)
        _worker.root = root
        _worker.cache = cache
    cache = _worker.cache
    with work_directory(root) as cwd:
        moved = []
        try:
            for child in list(cache.iterdir()):
                moved.append(move_tree(child, Path(cwd) / child.name))
            yield cwd, Path(cwd) / "test" / path.parent.name / path.name
        except JobTerminationTimeout:
            # The old checkout must never be supplied to the next test.
            # work_directory handles disposal, including busy directories.
            _worker.root = None
            raise
        else:
            # An interrupted test may leave Node's scratch directory behind.
            # Keep it with this cwd instead of carrying it to the next test.
            scratch = Path(cwd) / "test/.tmp.0"
            if scratch.exists():
                move_tree(scratch, Path(cwd) / ".tmp.0")
            for child in moved:
                move_tree(child, cache / child.name)


def execute(command, cwd, env, log, memory, timeout=30):
    # Assign before the first JS instruction so every descendant belongs to
    # this test, even when the parent exits before its children.
    job = win32job.CreateJobObject(None, "")
    info_class = win32job.JobObjectExtendedLimitInformation
    limits = win32job.QueryInformationJobObject(job, info_class)
    limits["BasicLimitInformation"]["LimitFlags"] = (
        win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | win32job.JOB_OBJECT_LIMIT_PROCESS_MEMORY
    )
    limits["ProcessMemoryLimit"] = memory
    win32job.SetInformationJobObject(job, info_class, limits)
    env.update(TEMP=cwd, TMP=cwd, USERPROFILE=cwd)
    for key in ("SystemRoot", "WINDIR", "ComSpec", "PATHEXT"):
        if key in os.environ:
            env.setdefault(key, os.environ[key])
    flags = win32con.CREATE_SUSPENDED | win32con.CREATE_NO_WINDOW | win32con.CREATE_UNICODE_ENVIRONMENT
    with _spawn_lock, open(os.devnull, "rb") as stdin:
        startup = win32process.STARTUPINFO()
        startup.dwFlags = win32con.STARTF_USESTDHANDLES
        startup.hStdInput = msvcrt.get_osfhandle(stdin.fileno())
        startup.hStdOutput = startup.hStdError = msvcrt.get_osfhandle(log.fileno())
        os.set_inheritable(stdin.fileno(), True)
        os.set_inheritable(log.fileno(), True)
        try:
            proc, thread, _, _ = win32process.CreateProcess(
                str(command[0]), subprocess.list2cmdline(command), None, None, True,
                flags, env, cwd, startup)
        finally:
            os.set_inheritable(log.fileno(), False)
    try:
        try:
            win32job.AssignProcessToJobObject(job, proc)
        except Exception:
            win32process.TerminateProcess(proc, 1)
            raise
        win32process.ResumeThread(thread)
        if win32event.WaitForSingleObject(proc, timeout * 1000) == win32event.WAIT_TIMEOUT:
            return None
        return win32process.GetExitCodeProcess(proc)
    finally:
        job.Close()
        # Job termination is asynchronous. The main process can still have
        # its cwd open when the timeout branch returns.
        try:
            if win32event.WaitForSingleObject(proc, 5000) == win32event.WAIT_TIMEOUT:
                raise JobTerminationTimeout("Windows job termination did not release the process")
        finally:
            thread.Close()
            proc.Close()
