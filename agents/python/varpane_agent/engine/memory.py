"""The available memory, read only with the standard library.

memory_status() -> dict with
  total       the physical RAM, or the container or job limit when it is lower
  available   the bytes that a new allocation can take now: the value of the operating system, limited by a
              cgroup or Job Object limit minus the memory that is already used below that limit
  source      the source of the numbers
  details     the raw values

Windows: GlobalMemoryStatusEx (ullAvailPhys, and ullAvailPageFile = the commit that is left), and the limits
          of the Job Object of the process (QueryInformationJobObject with a NULL handle), minus the commit of the
          process (and of the job, through JobObjectMemoryUsageInformation when it is available). The python.exe of a
          venv is a launcher that puts the interpreter in its own job, which hides the limit of an outer job. The
          MemoryError safety net covers that case.
Linux:   MemAvailable of /proc/meminfo. The cgroup v2 memory.max / memory.current of the cgroup of this process
          and its parents (or v1 memory.limit_in_bytes / memory.usage_in_bytes), with inactive_file counted
          as reclaimable. (Version 1 is tested on fake trees only.)
macOS:   host_statistics64(HOST_VM_INFO64): free + inactive + purgeable pages. hw.memsize. (Not tested.)
"""
from __future__ import annotations

import os
import sys

from .. import config

RESERVE_MIN = 1 << 30
RESERVE_FRAC = 0.10


def _windows():
    import ctypes
    import ctypes.wintypes as w

    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [("dwLength", w.DWORD), ("dwMemoryLoad", w.DWORD), ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong), ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong), ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong), ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

    class BASIC(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", w.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", w.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", w.DWORD), ("SchedulingClass", w.DWORD)]

    class EXTENDED(ctypes.Structure):
        _fields_ = [("Basic", BASIC), ("Io", ctypes.c_ulonglong * 6), ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t)]

    class JOBMEM(ctypes.Structure):  # JOBOBJECT_MEMORY_USAGE_INFORMATION (class 28)
        _fields_ = [("JobMemory", ctypes.c_ulonglong), ("PeakJobMemoryUsed", ctypes.c_ulonglong)]

    class PMC(ctypes.Structure):
        _fields_ = [("cb", w.DWORD), ("PageFaultCount", w.DWORD)] + [(n, ctypes.c_size_t) for n in (
            "PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage",
            "QuotaPeakNonPagedPoolUsage", "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage",
            "PrivateUsage")]

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.QueryInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD)]
    k32.GetCurrentProcess.restype = w.HANDLE
    k32.K32GetProcessMemoryInfo.argtypes = [w.HANDLE, ctypes.c_void_p, w.DWORD]
    k32.IsProcessInJob.argtypes = [w.HANDLE, w.HANDLE, ctypes.POINTER(w.BOOL)]
    ms = MEMORYSTATUSEX()
    ms.dwLength = ctypes.sizeof(ms)
    if not k32.GlobalMemoryStatusEx(ctypes.byref(ms)):
        raise OSError("GlobalMemoryStatusEx failed")
    d = {"total_phys": ms.ullTotalPhys, "avail_phys": ms.ullAvailPhys,
         "commit_limit": ms.ullTotalPageFile, "commit_avail": ms.ullAvailPageFile}
    total = ms.ullTotalPhys
    avail = min(ms.ullAvailPhys, ms.ullAvailPageFile)
    source = "GlobalMemoryStatusEx"
    pmc = PMC()
    pmc.cb = ctypes.sizeof(pmc)
    k32.K32GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb)
    d["process_commit"] = pmc.PrivateUsage
    injob = w.BOOL(False)
    k32.IsProcessInJob(k32.GetCurrentProcess(), None, ctypes.byref(injob))
    d["in_job"] = bool(injob.value)
    if injob.value:
        ext = EXTENDED()
        if k32.QueryInformationJobObject(None, 9, ctypes.byref(ext), ctypes.sizeof(ext), None):
            flags = ext.Basic.LimitFlags
            if flags & 0x100:  # JOB_OBJECT_LIMIT_PROCESS_MEMORY
                d["job_process_limit"] = ext.ProcessMemoryLimit
                total = min(total, ext.ProcessMemoryLimit)
                avail = min(avail, max(0, ext.ProcessMemoryLimit - pmc.PrivateUsage))
                source += " + job process limit"
            if flags & 0x200:  # JOB_OBJECT_LIMIT_JOB_MEMORY
                d["job_limit"] = ext.JobMemoryLimit
                used = pmc.PrivateUsage
                jm = JOBMEM()
                if k32.QueryInformationJobObject(None, 28, ctypes.byref(jm), ctypes.sizeof(jm), None):
                    used = jm.JobMemory
                    d["job_commit"] = jm.JobMemory
                total = min(total, ext.JobMemoryLimit)
                avail = min(avail, max(0, ext.JobMemoryLimit - used))
                source += " + job limit"
    return {"total": total, "available": avail, "source": source, "details": d}


def _read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def _num(s):
    if s is None or s == "max":
        return None
    try:
        v = int(s)
    except ValueError:
        return None
    return None if v >= 1 << 60 else v  # v1 reports "no limit" as a very large number


def _linux(root="/"):
    """root lets tests use a fake /proc and /sys tree."""
    j = lambda *p: os.path.join(root, *[x.lstrip("/") for x in p])  # noqa: E731
    mi = {}
    for line in (_read(j("/proc/meminfo")) or "").splitlines():
        k, _, v = line.partition(":")
        parts = v.split()
        if parts:
            mi[k] = int(parts[0]) * (1024 if len(parts) > 1 else 1)
    total = mi.get("MemTotal", 0)
    avail = mi.get("MemAvailable", mi.get("MemFree", 0))
    source = "/proc/meminfo"
    d = {"MemTotal": total, "MemAvailable": avail}
    cg = _read(j("/proc/self/cgroup")) or ""
    v2 = [ln.split(":", 2)[2] for ln in cg.splitlines() if ln.startswith("0::")]
    if v2:
        path = v2[0]
        # This cgroup and its parents: the lowest limit applies.
        while True:
            base = j("/sys/fs/cgroup", path)
            lim = _num(_read(os.path.join(base, "memory.max")))
            if lim is not None:
                cur = _num(_read(os.path.join(base, "memory.current"))) or 0
                stat = dict((ln.split() + ["0"])[:2] for ln in (_read(os.path.join(base, "memory.stat")) or "").splitlines())
                reclaim = int(stat.get("inactive_file", 0))
                free = max(0, lim - cur + reclaim)
                if free < avail or lim < total:
                    d.setdefault("cgroup_v2", []).append({"path": path, "max": lim, "current": cur, "inactive_file": reclaim})
                    total, avail = min(total, lim), min(avail, free)
                    source = "/proc/meminfo + cgroup v2"
            if path in ("/", ""):
                break
            path = os.path.dirname(path.rstrip("/")) or "/"
    else:
        for ln in cg.splitlines():
            _, ctrls, path = ln.split(":", 2)
            if "memory" in ctrls.split(","):
                for base in (j("/sys/fs/cgroup/memory", path), j("/sys/fs/cgroup/memory")):
                    lim = _num(_read(os.path.join(base, "memory.limit_in_bytes")))
                    if lim is not None:
                        cur = _num(_read(os.path.join(base, "memory.usage_in_bytes"))) or 0
                        stat = dict((ln2.split() + ["0"])[:2] for ln2 in (_read(os.path.join(base, "memory.stat")) or "").splitlines())
                        reclaim = int(stat.get("total_inactive_file", stat.get("inactive_file", 0)))
                        d["cgroup_v1"] = {"path": base, "limit": lim, "usage": cur, "inactive_file": reclaim}
                        total, avail = min(total, lim), min(avail, max(0, lim - cur + reclaim))
                        source = "/proc/meminfo + cgroup v1"
                        break
    return {"total": total, "available": avail, "source": source, "details": d}


def _macos():
    import ctypes
    import ctypes.util
    libc = ctypes.CDLL(ctypes.util.find_library("c"))
    size = ctypes.c_uint64(0)
    ln = ctypes.c_size_t(8)
    libc.sysctlbyname(b"hw.memsize", ctypes.byref(size), ctypes.byref(ln), None, 0)
    page = ctypes.c_uint64(0)
    ln = ctypes.c_size_t(8)
    if libc.sysctlbyname(b"hw.pagesize", ctypes.byref(page), ctypes.byref(ln), None, 0) != 0:
        page.value = 16384 if os.uname().machine == "arm64" else 4096

    class VM64(ctypes.Structure):  # vm_statistics64 (mach/vm_statistics.h)
        _fields_ = [("free_count", ctypes.c_uint32), ("active_count", ctypes.c_uint32),
                    ("inactive_count", ctypes.c_uint32), ("wire_count", ctypes.c_uint32),
                    ("zero_fill_count", ctypes.c_uint64), ("reactivations", ctypes.c_uint64),
                    ("pageins", ctypes.c_uint64), ("pageouts", ctypes.c_uint64), ("faults", ctypes.c_uint64),
                    ("cow_faults", ctypes.c_uint64), ("lookups", ctypes.c_uint64), ("hits", ctypes.c_uint64),
                    ("purges", ctypes.c_uint64), ("purgeable_count", ctypes.c_uint32),
                    ("speculative_count", ctypes.c_uint32), ("decompressions", ctypes.c_uint64),
                    ("compressions", ctypes.c_uint64), ("swapins", ctypes.c_uint64), ("swapouts", ctypes.c_uint64),
                    ("compressor_page_count", ctypes.c_uint32), ("throttled_count", ctypes.c_uint32),
                    ("external_page_count", ctypes.c_uint32), ("internal_page_count", ctypes.c_uint32),
                    ("total_uncompressed_pages_in_compressor", ctypes.c_uint64)]

    libc.mach_host_self.restype = ctypes.c_uint32
    vm = VM64()
    count = ctypes.c_uint32(ctypes.sizeof(vm) // 4)
    HOST_VM_INFO64 = 4
    if libc.host_statistics64(libc.mach_host_self(), HOST_VM_INFO64, ctypes.byref(vm), ctypes.byref(count)) != 0:
        raise OSError("host_statistics64 failed")
    # free_count already includes speculative pages (vm_stat shows free - speculative).
    free = (vm.free_count + vm.inactive_count + vm.purgeable_count) * page.value
    return {"total": size.value, "available": min(free, size.value), "source": "host_statistics64",
            "details": {"page": page.value, "free": vm.free_count, "inactive": vm.inactive_count,
                        "purgeable": vm.purgeable_count, "speculative": vm.speculative_count}}


def memory_status():
    if sys.platform == "win32":
        return _windows()
    if sys.platform == "darwin":
        return _macos()
    return _linux()


def budget(status=None, reserve_min=None, reserve_frac=None):
    """The memory that an operation can allocate: the available memory minus the reserve. The reserve is the
    envViewer.memoryReserveMB setting when it is set (config.py). Otherwise it is the larger of 1 GB and 10% of the RAM
    or of the limit. Returns (budget, reserve, status)."""
    s = status or memory_status()
    fixed = config.MEMORY_RESERVE_BYTES
    if fixed > 0 and reserve_min is None and reserve_frac is None:
        reserve = fixed
    else:
        reserve = max(RESERVE_MIN if reserve_min is None else reserve_min,
                      int((RESERVE_FRAC if reserve_frac is None else reserve_frac) * s["total"]))
    return max(0, s["available"] - reserve), reserve, s


def available():
    """memory_status() that never raises: unknown platforms report a large value (no refusal)."""
    try:
        return memory_status()
    except BaseException:
        return {"total": 1 << 50, "available": 1 << 50, "source": "unknown", "details": {}}


