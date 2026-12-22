# Temporary: prints the CPU time of a step's script, orphaned grandchildren (esbuild) included.
import ctypes, os, resource, subprocess, sys, time
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)
began = time.time()
code = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", sys.argv[1]]).returncode
wall = time.time() - began
while True:
    try:
        os.wait()
    except ChildProcessError:
        break
used = resource.getrusage(resource.RUSAGE_CHILDREN)
print(f"CPU-METER {os.environ['GITHUB_ACTION']} wall {wall:.1f} cpu {used.ru_utime + used.ru_stime:.1f}", flush=True)
sys.exit(code)
