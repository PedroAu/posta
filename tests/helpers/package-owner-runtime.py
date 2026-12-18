"""Bundle the four explicit owner profiles in the disposable Linux lab."""
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from tests.package_intake_coordinator_release_test import PACKAGER


def main():
    workspace = Path(sys.argv[1]).resolve(strict=True)
    if os.getuid() != 1001 or workspace.parent != Path('/fixture'):
        raise RuntimeError('expected disposable service workspace')
    entry = workspace / 'entry.mjs'
    module = ROOT / 'server/intake/owner-revision-runtime.mjs'
    names = 'runOwnerLoginRuntime,runOwnerReviewRuntime,runOwnerInspectionRuntime,runOwnerLogoutRuntime'
    with entry.open('x') as stream:
        stream.write('export {' + names + '} from ' + json.dumps(str(module)) + ';\n')
    entry.chmod(0o444)
    PACKAGER._bundle_entry(entry, os.geteuid(), workspace)
    (workspace / 'bundle.mjs').chmod(0o444)


if __name__ == '__main__':
    main()
