"""Windows Job Objects for child processes and their descendants."""
from __future__ import annotations

import ctypes as c
import subprocess
import time
from ctypes import wintypes as w

CREATE_SUSPENDED = 0x00000004
KILL_ON_JOB_CLOSE = 0x00002000
THREAD_SUSPEND_RESUME = 0x0002
SNAPTHREAD = 0x00000004
JOB_EXTENDED_LIMITS = 9
JOB_BASIC_ACCOUNTING = 1
INVALID_HANDLE = c.c_void_p(-1).value


class BasicLimits(c.Structure):
    _fields_ = [
        ("process_time", c.c_longlong), ("job_time", c.c_longlong),
        ("flags", w.DWORD), ("min_working_set", c.c_size_t),
        ("max_working_set", c.c_size_t), ("active_process_limit", w.DWORD),
        ("affinity", c.c_size_t), ("priority_class", w.DWORD),
        ("scheduling_class", w.DWORD),
    ]


class ExtendedLimits(c.Structure):
    _fields_ = [
        ("basic", BasicLimits), ("io_counters", c.c_ulonglong * 6),
        ("process_memory", c.c_size_t), ("job_memory", c.c_size_t),
        ("peak_process_memory", c.c_size_t), ("peak_job_memory", c.c_size_t),
    ]


class ThreadEntry(c.Structure):
    _fields_ = [
        ("size", w.DWORD), ("usage", w.DWORD), ("thread_id", w.DWORD),
        ("process_id", w.DWORD), ("base_priority", w.LONG),
        ("delta_priority", w.LONG), ("flags", w.DWORD),
    ]


class Accounting(c.Structure):
    _fields_ = [
        ("user_time", c.c_longlong), ("kernel_time", c.c_longlong),
        ("period_user_time", c.c_longlong), ("period_kernel_time", c.c_longlong),
        ("page_faults", w.DWORD), ("total_processes", w.DWORD),
        ("active_processes", w.DWORD), ("terminated_processes", w.DWORD),
    ]


kernel = c.WinDLL("kernel32", use_last_error=True)
for name, restype, argtypes in (
    ("CreateJobObjectW", w.HANDLE, (w.LPVOID, w.LPCWSTR)),
    ("SetInformationJobObject", w.BOOL, (w.HANDLE, c.c_int, w.LPVOID, w.DWORD)),
    ("AssignProcessToJobObject", w.BOOL, (w.HANDLE, w.HANDLE)),
    ("TerminateJobObject", w.BOOL, (w.HANDLE, w.UINT)),
    ("QueryInformationJobObject", w.BOOL, (w.HANDLE, c.c_int, w.LPVOID, w.DWORD, w.LPVOID)),
    ("CloseHandle", w.BOOL, (w.HANDLE,)),
    ("CreateToolhelp32Snapshot", w.HANDLE, (w.DWORD, w.DWORD)),
    ("Thread32First", w.BOOL, (w.HANDLE, c.POINTER(ThreadEntry))),
    ("Thread32Next", w.BOOL, (w.HANDLE, c.POINTER(ThreadEntry))),
    ("OpenThread", w.HANDLE, (w.DWORD, w.BOOL, w.DWORD)),
    ("ResumeThread", w.DWORD, (w.HANDLE,)),
):
    function = getattr(kernel, name)
    function.argtypes = argtypes
    function.restype = restype


def _resume_primary_thread(pid: int) -> None:
    snapshot = kernel.CreateToolhelp32Snapshot(SNAPTHREAD, 0)
    if snapshot == INVALID_HANDLE:
        raise c.WinError(c.get_last_error())
    try:
        entry = ThreadEntry(size=c.sizeof(ThreadEntry))
        found = kernel.Thread32First(snapshot, c.byref(entry))
        while found:
            if entry.process_id == pid:
                thread = kernel.OpenThread(THREAD_SUSPEND_RESUME, False, entry.thread_id)
                if not thread:
                    raise c.WinError(c.get_last_error())
                try:
                    if kernel.ResumeThread(thread) == 0xFFFFFFFF:
                        raise c.WinError(c.get_last_error())
                    return
                finally:
                    kernel.CloseHandle(thread)
            entry.size = c.sizeof(ThreadEntry)
            found = kernel.Thread32Next(snapshot, c.byref(entry))
        raise OSError(f"No primary thread found for suspended process {pid}")
    finally:
        kernel.CloseHandle(snapshot)


class WindowsJobProcess(subprocess.Popen):
    def __init__(self, *args, **kwargs):
        self.job = kernel.CreateJobObjectW(None, None)
        if self.job:
            limits = ExtendedLimits()
            limits.basic.flags = KILL_ON_JOB_CLOSE
            if not kernel.SetInformationJobObject(self.job, JOB_EXTENDED_LIMITS,
                                                  c.byref(limits), c.sizeof(limits)):
                self.close_job()
        if not self.job:
            super().__init__(*args, **kwargs)
            return

        # A suspended shell cannot launch children before it joins the Job Object.
        kwargs["creationflags"] = kwargs.get("creationflags", 0) | CREATE_SUSPENDED
        try:
            super().__init__(*args, **kwargs)
            if not kernel.AssignProcessToJobObject(self.job, int(self._handle)):
                self.close_job()
            _resume_primary_thread(self.pid)
        except BaseException:
            try:
                if getattr(self, "pid", None) is not None:
                    self.kill()
            finally:
                self.close_job()
            raise

    def terminate_tree(self) -> bool:
        if not self.job:
            return False
        try:
            if not kernel.TerminateJobObject(self.job, 1):
                return False
            deadline = time.monotonic() + 2
            accounting = Accounting()
            while time.monotonic() < deadline:
                if not kernel.QueryInformationJobObject(
                    self.job, JOB_BASIC_ACCOUNTING, c.byref(accounting), c.sizeof(accounting), None
                ):
                    return False
                if accounting.active_processes == 0:
                    return True
                time.sleep(0.025)
            return False
        finally:
            self.close_job()

    def close_job(self) -> bool:
        if not self.job:
            return False
        closed = bool(kernel.CloseHandle(self.job))
        if closed:
            self.job = None
        return closed
