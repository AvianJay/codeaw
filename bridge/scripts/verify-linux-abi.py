"""Check the packaged ELF files, not just the CI host's installed libraries."""
from pathlib import Path
import re
import subprocess
import sys

bundle = Path(sys.argv[1])
limits = {"GLIBC": (2, 35), "GLIBCXX": (3, 4, 30)}
failures = []
files = [bundle / "codeaw", *(bundle / "lib").rglob("*.so*")]
for file in files:
    if not file.is_file() or file.is_symlink():
        continue
    # Older binutils warn about unrelated DWARF forms in Flutter's AOT library.
    versions = subprocess.run(["readelf", "--version-info", file], text=True,
                              capture_output=True, check=True).stdout
    for name, version in re.findall(r"Name: (GLIBCXX|GLIBC)_([0-9.]+)", versions):
        if tuple(map(int, version.split("."))) > limits[name]:
            failures.append(f"{file.name} requires {name}_{version}")
if failures:
    raise SystemExit("\n".join(sorted(set(failures))))
print(f"Linux client: {len(files)} files checked against Ubuntu 22.04 ABI limits.")
