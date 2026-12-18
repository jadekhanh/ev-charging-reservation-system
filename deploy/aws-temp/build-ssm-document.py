#!/usr/bin/env python3
"""Generate (or check) the custom SSM Command document `ev-temp-deploy` from the tracked files.

The document is the ONLY thing the deployment role may run. It (1) verifies the sha256 and ownership of the files
installed on the host BEFORE running anything from them, failing closed, then (2) runs the installed
ev-remote.sh with strictly validated parameters. The expected hashes are those of the tracked repository files, so
the reviewed commit, the document and the host must all agree.

  python3 -I deploy/aws-temp/build-ssm-document.py            write ssm-document-ev-temp-deploy.json
  python3 -I deploy/aws-temp/build-ssm-document.py --check    exit 1 if the committed file is stale
No account identifier, instance id or secret appears in the output.
"""
import hashlib, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(HERE, "ssm-document-ev-temp-deploy.json")
DEST = "/opt/ev-temp"
# (path on the host, tracked source). Caddyfile is the active copy of Caddyfile.prod.
FILES = [
    ("ev-remote.sh", os.path.join(HERE, "ev-remote.sh")),
    ("docker-compose.prod.yml", os.path.join(ROOT, "docker-compose.prod.yml")),
    ("docker-compose.remote.yml", os.path.join(HERE, "docker-compose.remote.yml")),
    ("Caddyfile.prod", os.path.join(HERE, "Caddyfile.prod")),
    ("Caddyfile", os.path.join(HERE, "Caddyfile.prod")),
]
DIGEST = "^sha256:[0-9a-f]{64}$"


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def document():
    hashes = ["%s  %s/%s" % (sha(src), DEST, name) for name, src in FILES]
    paths = " ".join('"%s/%s"' % (DEST, n) for n, _ in FILES) + ' "%s"' % DEST
    refuse = lambda reason: 'echo "EVDEPLOY|result=refused"; echo "EVDEPLOY|reason=%s"; exit 1' % reason
    cmds = [
        "set -Eeuo pipefail",
        "umask 077",
        "cd %s" % DEST,
        "if ! sha256sum -c --strict - >/dev/null 2>&1 <<'EV_EXPECTED_HASHES'",
        *hashes,
        "EV_EXPECTED_HASHES",
        "then " + refuse("host_file_hash_mismatch"),
        "fi",
        "for f in %s; do" % paths,
        '  if [ "$(stat -c %U:%G "$f")" != root:root ] || [ $(( 0$(stat -c %a "$f") & 022 )) -ne 0 ]; then ' + refuse("host_file_owner_or_mode"),
        "  fi",
        "done",
        "exec %s/ev-remote.sh deploy '{{ apiDigest }}' '{{ migrateDigest }}' '{{ instanceId }}' '{{ forceRecreate }}' '{{ schemaAck }}'" % DEST,
    ]
    return {
        "schemaVersion": "2.2",
        "description": "ev-temp deployment: verify installed file hashes, then run ev-remote.sh deploy with validated parameters. Runs nothing else.",
        "parameters": {
            "apiDigest": {"type": "String", "description": "API image manifest digest", "allowedPattern": DIGEST},
            "migrateDigest": {"type": "String", "description": "Migration image manifest digest", "allowedPattern": DIGEST},
            "instanceId": {"type": "String", "description": "Must equal this host's instance id", "allowedPattern": "^i-[0-9a-f]{17}$"},
            "forceRecreate": {"type": "String", "description": "Recreate the app container even if the image is unchanged", "allowedValues": ["true", "false"], "default": "false"},
            "schemaAck": {"type": "String", "description": "Operator assertion (not proof) that the previous app works on the new schema; required to apply pending migrations", "allowedValues": ["true", "false"], "default": "false"},
        },
        "mainSteps": [{
            "action": "aws:runShellScript",
            "name": "verifyAndDeploy",
            "inputs": {"timeoutSeconds": "1200", "runCommand": cmds},
        }],
    }


def main():
    text = json.dumps(document(), indent=2) + "\n"
    if "--check" in sys.argv[1:]:
        try:
            current = open(OUT).read()
        except FileNotFoundError:
            current = None
        if current != text:
            print("ssm-document-ev-temp-deploy.json is stale or missing: regenerate it", file=sys.stderr)
            return 1
        print("ssm document is current")
        return 0
    with open(OUT, "w") as f:
        f.write(text)
    print("wrote", OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
