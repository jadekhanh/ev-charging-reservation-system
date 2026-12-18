#!/usr/bin/env bash
# Static checks of the deployment files: JSON/YAML validity, workflow safety properties, SSM document properties,
# tracked-file path consistency, and a secret/account-identifier scan. Offline. Run: bash deploy/aws-temp/test-deploy-static.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT" || exit 1
PASS=0; FAILN=0
ok()  { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad() { FAILN=$((FAILN + 1)); echo "  FAIL $1"; }
chk() { if "${@:2}"; then ok "$1"; else bad "$1"; fi; }
WF=.github/workflows/deploy-ec2.yml
DOC=deploy/aws-temp/ssm-document-ev-temp-deploy.json
REL=deploy/aws-temp/release.json
TRACKED="$WF $DOC $REL deploy/aws-temp/ev-remote.sh deploy/aws-temp/docker-compose.remote.yml deploy/aws-temp/Caddyfile.prod deploy/aws-temp/Caddyfile.staging deploy/aws-temp/build-ssm-document.py deploy/aws-temp/RUNBOOK_DEPLOY.md deploy/aws-temp/test-ev-remote.sh deploy/aws-temp/test-ev-deploy.sh deploy/aws-temp/test-deploy-static.sh"

echo "== files exist"
for f in $TRACKED docker-compose.prod.yml; do chk "exists: $f" test -f "$f"; done
for f in deploy/aws-temp/ev-remote.sh deploy/aws-temp/test-ev-remote.sh deploy/aws-temp/test-ev-deploy.sh deploy/aws-temp/test-deploy-static.sh; do chk "bash -n $f" bash -n "$f"; done

echo "== JSON"
chk "release.json valid and strict" python3 -I - <<'PY'
import json, re
m = json.load(open("deploy/aws-temp/release.json"))
assert set(m) == {"comment", "commit", "publish_run_id", "publish_workflow_path", "api_digest", "migrate_digest"}
assert re.fullmatch(r"[0-9a-f]{40}", m["commit"]) and re.fullmatch(r"[0-9]{6,20}", m["publish_run_id"])
assert all(re.fullmatch(r"sha256:[0-9a-f]{64}", m[k]) for k in ("api_digest", "migrate_digest")) and m["api_digest"] != m["migrate_digest"]
PY
chk "SSM document is current (generated from the tracked files)" python3 -I deploy/aws-temp/build-ssm-document.py --check >/dev/null
chk "SSM document properties" python3 -I - <<'PY'
import json, re
d = json.load(open("deploy/aws-temp/ssm-document-ev-temp-deploy.json"))
assert d["schemaVersion"] == "2.2" and len(d["mainSteps"]) == 1 and d["mainSteps"][0]["action"] == "aws:runShellScript"
p = d["parameters"]; assert set(p) == {"apiDigest", "migrateDigest", "instanceId", "forceRecreate", "schemaAck"}
for k in ("apiDigest", "migrateDigest"): assert p[k]["allowedPattern"] == "^sha256:[0-9a-f]{64}$"
assert p["instanceId"]["allowedPattern"] == "^i-[0-9a-f]{17}$"
for k in ("forceRecreate", "schemaAck"): assert p[k]["allowedValues"] == ["true", "false"]
cmds = d["mainSteps"][0]["inputs"]["runCommand"]; text = "\n".join(cmds)
assert "AWS-RunShellScript" not in text
used = set(re.findall(r"\{\{\s*(\w+)\s*\}\}", text)); assert used == set(p), used
for k in p: assert ("'{{ %s }}'" % k) in text, k + " not single-quoted"
i_hash = next(i for i, c in enumerate(cmds) if "sha256sum -c --strict" in c)
i_exec = next(i for i, c in enumerate(cmds) if c.startswith("exec /opt/ev-temp/ev-remote.sh deploy"))
assert i_hash < i_exec == len(cmds) - 1, "hash verification must precede and exec must be last"
assert "set -Eeuo pipefail" in cmds[0] and "host_file_hash_mismatch" in text and "host_file_owner_or_mode" in text
assert text.count("/opt/ev-temp/ev-remote.sh") >= 2 and "Caddyfile" in text and "docker-compose.prod.yml" in text and "docker-compose.remote.yml" in text
PY

echo "== workflow (YAML)"
YAMLCHK='require "yaml"; w = YAML.load_file(ARGV[0]); on = w[true] || w["on"]; j = w["jobs"]
errs = []
errs << "no workflow_dispatch" unless on.key?("workflow_dispatch")
errs << "pull_request trigger present" if on.key?("pull_request") || on.key?("pull_request_target")
errs << "push trigger must be limited to the feature branch and the workflow file" unless on["push"].nil? || (on["push"]["branches"] == ["feature/cloud-deployment"] && on["push"]["paths"] == [".github/workflows/deploy-ec2.yml"])
errs << "top-level permissions must be contents: read only" unless w["permissions"] == {"contents" => "read"}
errs << "concurrency group missing or cancels" unless w["concurrency"] && w["concurrency"]["group"] == "deploy-ev-temp" && w["concurrency"]["cancel-in-progress"] == false
errs << "jobs must be validate and deploy" unless j.keys == ["validate", "deploy"]
errs << "validate job must not have an environment" if j["validate"]["environment"]
errs << "validate job must not have id-token" if (j["validate"]["permissions"] || {}).key?("id-token")
errs << "deploy job must use the protected environment" unless j["deploy"]["environment"] == "ev-temp-deploy-aws"
errs << "deploy job id-token must be write and nothing else extra" unless j["deploy"]["permissions"] == {"contents" => "read", "id-token" => "write"}
errs << "deploy must need validate" unless j["deploy"]["needs"] == "validate"
errs << "deploy must be restricted to the repo and the feature branch" unless j["deploy"]["if"].to_s.include?("jadekhanh/ev-charging-reservation-system") && j["deploy"]["if"].to_s.include?("refs/heads/feature/cloud-deployment")
uses = []; j.each_value { |job| job["steps"].each { |s| uses << s["uses"] if s["uses"] } }
uses.each { |u| errs << "action not pinned to a full commit SHA: #{u}" unless u =~ /@[0-9a-f]{40}( |$)/ }
errs << "disable-retry missing" unless j["deploy"]["steps"].any? { |s| s["with"] && s["with"]["disable-retry"] == "true" }
puts errs; exit(errs.empty? ? 0 : 1)'
if command -v ruby >/dev/null 2>&1; then
  OUT="$(ruby -e "$YAMLCHK" "$WF" 2>&1)"; rc=$?; [ $rc -eq 0 ] && ok "workflow structure, triggers, permissions, environment, concurrency, SHA-pinned actions" || { bad "workflow structure: $OUT"; }
else bad "ruby not available: the workflow YAML cannot be validated (fails closed)"; fi
chk "workflow uses the pinned document version and never AWS-RunShellScript" bash -c "grep -q -- '--document-version \"\$DOC_VERSION\"' $WF && ! grep -q 'AWS-RunShellScript' $WF"
chk "workflow has no secrets context and no set -x" bash -c "! grep -Eq 'secrets\\.|set -x' $WF"
chk "workflow prints host output only through the whitelist" bash -c "grep -q \"grep -E '^EVDEPLOY\" $WF && ! grep -q 'StandardErrorContent' $WF"
chk "no -k / --insecure in the workflow" bash -c "! grep -Eq 'curl[^|]* (-k|--insecure)( |\$)' $WF"
chk "workflow paths exist as tracked files" bash -c "for p in \$(grep -oE 'deploy/aws-temp/[A-Za-z0-9_.-]+' $WF | sort -u); do [ -f \"\$p\" ] || { echo missing \$p; exit 1; }; done"
chk "push-trigger path equals this workflow's own path" bash -c "grep -q '\\[\".github/workflows/deploy-ec2.yml\"\\]' $WF"
chk "referenced publish workflow exists" test -f .github/workflows/publish-images.yml
chk "workflow names the same environment variables the runbook documents" bash -c "for v in AWS_DEPLOY_ROLE_ARN EC2_INSTANCE_ID SSM_DOCUMENT_VERSION SSM_DOCUMENT_HASH SITE_HOST; do grep -q \$v $WF && grep -q \$v deploy/aws-temp/RUNBOOK_DEPLOY.md || exit 1; done"

echo "== release pin"
chk "release.json digests match the digests the host script is tested with (fixtures) and are valid" python3 -I -c "
import json,re;m=json.load(open('deploy/aws-temp/release.json'))
assert m['api_digest'].startswith('sha256:55cd8661') and m['migrate_digest'].startswith('sha256:d70afb6b')"
LEDGER=STEP_7_RESOURCES.md
if [ -f "$LEDGER" ]; then chk "release digests are recorded in the (untracked) ledger" bash -c "grep -q \"\$(python3 -I -c \"import json;print(json.load(open('$REL'))['api_digest'])\")\" $LEDGER && grep -q \"\$(python3 -I -c \"import json;print(json.load(open('$REL'))['migrate_digest'])\")\" $LEDGER"
else echo "  skip ledger comparison (untracked ledger absent, expected in CI)"; fi

echo "== no account-specific identifier or secret in tracked deployment files"
scan() { # name regex
  local hits; hits="$(grep -nEI -- "$2" $TRACKED 2>/dev/null | grep -v 'test-deploy-static.sh' | grep -v 'test-ev-deploy.sh' | grep -v 'test-ev-remote.sh' | grep -Ev -- "${3:-NEVERMATCHES_$$}" || true)"
  if [ -z "$hits" ]; then ok "none: $1"; else bad "found $1: $(printf '%s' "$hits" | cut -c1-160 | head -3)"; fi
}
scan "a 12-digit AWS account number" '(^|[^0-9a-fA-F:])[0-9]{12}([^0-9a-fA-F]|$)'
scan "an ARN with an account" 'arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:[0-9]{12}'
scan "an EC2 instance id" '(^|[^a-z0-9])i-[0-9a-f]{17}([^0-9a-f]|$)'
scan "a public IPv4 address (other than the metadata endpoint)" '(^|[^0-9.])((25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])([^0-9.]|$)' '127\.0\.0\.1|169\.254\.169\.254'
scan "an AWS access key id" '(AKIA|ASIA)[A-Z0-9]{16}'
scan "a private key block" 'BEGIN [A-Z ]*PRIVATE KEY'
scan "a hex secret next to password/secret/token wording" '(password|secret|token)[^\n]{0,20}[0-9a-f]{32,}'
scan "a GitHub or Slack token" '(ghp_|gho_|github_pat_|xox[bap]-)[A-Za-z0-9_]{10,}'
chk "ev-remote.sh contains no hardcoded digest and no registry host" bash -c "! grep -Eq 'sha256:[0-9a-f]{64}|dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com/' deploy/aws-temp/ev-remote.sh || grep -E 'dkr\\.ecr' deploy/aws-temp/ev-remote.sh | grep -q REGISTRY_RE"
chk "none of the deployment files is git-ignored (they can be committed)" bash -c "for f in $TRACKED; do git check-ignore -q \"\$f\" && exit 1; done; exit 0"

echo "== IAM drafts (untracked, only when present)"
D8=STEP_7_DRAFTS/h8
if [ -d "$D8" ]; then
  chk "IAM drafts: structure and least privilege" python3 -I - <<'PY'
import json, fnmatch
role = json.load(open("STEP_7_DRAFTS/h8/role-gha-deploy.json"))
bnd = json.load(open("STEP_7_DRAFTS/h8/boundary-v2.json")); old = json.load(open("STEP_7_DRAFTS/boundary.json"))
trust = json.load(open("STEP_7_DRAFTS/h8/trust-github-oidc-deploy.json"))
acts = lambda s: s["Action"] if isinstance(s["Action"], list) else [s["Action"]]
allow = [s for s in role["Statement"] if s["Effect"] == "Allow"]; deny = [s for s in role["Statement"] if s["Effect"] == "Deny"]
granted = {a for s in allow for a in acts(s)}
assert granted == {"ssm:SendCommand", "ssm:DescribeDocument", "ssm:GetCommandInvocation", "ssm:DescribeInstanceInformation", "ec2:DescribeInstances", "ecr:DescribeImages"}, granted
for s in allow:
    r = s["Resource"] if isinstance(s["Resource"], list) else [s["Resource"]]
    assert "AWS-RunShellScript" not in json.dumps(s)
    if "ssm:SendCommand" in acts(s): assert r[0].endswith(":document/ev-temp-deploy") or ":instance/i-" in r[0], r
assert not any(a.endswith("*") for a in granted), "wildcard action granted"
assert {"ssm:UpdateDocument", "ssm:CreateDocument", "ssm:GetParameter", "ssm:StartSession", "ecr:GetAuthorizationToken"} <= {a for s in deny for a in acts(s)}
# every allowed action is inside the permissions-boundary v2 ceiling; v2 only ADDS statements to v1
ceil = {a for s in bnd["Statement"] if s["Effect"] == "Allow" for a in acts(s)}
assert granted <= ceil, granted - ceil
assert bnd["Statement"][:len(old["Statement"])] == old["Statement"] and len(bnd["Statement"]) == len(old["Statement"]) + 3
assert "AWS-RunShellScript" not in json.dumps(bnd)
t = trust["Statement"][0]["Condition"]["StringEquals"]
assert t["token.actions.githubusercontent.com:sub"].endswith(":environment:ev-temp-deploy-aws") and t["token.actions.githubusercontent.com:aud"] == "sts.amazonaws.com"
assert len("".join(json.dumps(bnd).split())) < 6144
PY
else echo "  skip (STEP_7_DRAFTS/h8 not present, expected in CI)"; fi

echo; echo "passed=$PASS failed=$FAILN"
[ "$FAILN" -eq 0 ]
