#!/usr/bin/env python3
"""Cluster health probe for sharkshere. Deterministic decision logic — no LLM judgment.

This file is the canonical copy. It runs on the agent host as the Hermes cron
job, with its working copy at ~/.hermes/scripts/cluster-health.py. Change it
here first, then copy the change to the host. The checks are cluster-internal
only: they do not cover the public domains. G18 in docs/tech/monitoring.md
records that gap.

Output contract (must stay deterministic, no timestamps):
  HEALTHY                       — nothing wrong
  UNREACHABLE: <first err line> — kubectl/cluster unreachable (hard, immediate)
  ISSUES (persistent >= GATE):  <lines> — gated issues, two classes:
      firing alert: <name> [sev] (ns=<ns>)     — Prometheus/Alertmanager alerts firing
      pod/argocd/pvc/cnpg <...>                — soft infra issues
  monitoring stack query failed: <err>          — Prometheus itself unreachable (immediate)

ALL issue classes except UNREACHABLE share the persistence gate: a state file records
first-seen per issue key; only issues older than HEALTH_GATE_SECONDS (default 3600) are
reported. Transient blips (HPA autoscales, rolling restarts, alert flaps like
PrometheusErrorSendingAlerts*) never reach the output, so the cron monitor sees no
change and stays silent. Only a problem that survives an hour pages the user.
"""
import json
import os
import subprocess
import sys
import time

CTX = "sharkshere-persistent"
KUBECTL = ["kubectl", "--context", CTX]
STATE = os.path.expanduser("~/.hermes/cron/scripts/health-state.json")
GATE = int(os.environ.get("HEALTH_GATE_SECONDS", "3600"))
PROM_ALERTS_PATH = ("/api/v1/namespaces/monitoring/services/"
                    "http:kube-prometheus-stack-prometheus:9090/proxy/api/v1/alerts")


def run(cmd, timeout=90):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return r.returncode, r.stdout.strip(), r.stderr.strip()


def first_err_line(err, out, rc):
    text = err or out
    for line in text.splitlines():
        if line.strip():
            return line.strip()
    return f"kubectl exit {rc}"


def collect_firing_alerts():
    """Firing Prometheus alerts except Watchdog, normalized for stable hashing."""
    rc, out, err = run(KUBECTL + ["get", "--raw", PROM_ALERTS_PATH])
    if rc != 0:
        return [], f"monitoring stack query failed: {first_err_line(err, out, rc)}"
    try:
        data = json.loads(out)
    except json.JSONDecodeError:
        return [], "monitoring stack query failed: unparseable response"
    lines, seen = [], set()
    for a in data.get("data", {}).get("alerts", []):
        lb = a.get("labels", {})
        name = lb.get("alertname", "")
        if not name or name == "Watchdog":
            continue
        ns = lb.get("namespace") or ""
        sev = lb.get("severity") or "none"
        # One alert name can fire per instance of a sub-scope, for example
        # an alert that fires once per device or unit label. The key must
        # carry that label, or a second instance hides behind the first
        # one: the output line stays identical and the change-driven
        # delivery stays silent. See docs/incidents/2026-12-07-slaapkamer-
        # woonkamer-tuya-wedge-recurrence.md.
        unit = lb.get("unit", "")
        key = (name, ns, sev, unit)
        if key not in seen:
            seen.add(key)
            suffix = f" unit={unit}" if unit else ""
            lines.append(f"firing alert: {name} [{sev}]" + (f" (ns={ns})" if ns else "") + suffix)
    return sorted(lines), None


def collect_soft_issues():
    """Soft issues: pods not Running/Completed, ArgoCD apps not Synced/Healthy,
    PVCs not Bound, CNPG clusters not healthy. Returns dict key -> deterministic line."""
    soft = {}
    rc, out, err = run(KUBECTL + ["get", "pods", "-A",
                                  "--field-selector=status.phase!=Running,status.phase!=Succeeded",
                                  "--no-headers"])
    if rc == 0:
        for line in out.splitlines():
            f = line.split()
            if len(f) < 4 or f[0] in ("kube-system",) or f[0].startswith("omni"):
                continue
            soft[f"p {f[0]}/{f[1]}"] = f"pod {f[0]}/{f[1]} is {f[3]}"
    rc, out, err = run(KUBECTL + ["get", "applications.argoproj.io", "-A", "--no-headers"])
    if rc == 0:
        for line in out.splitlines():
            f = line.split()
            if len(f) >= 4 and (f[2].lower() != "synced" or f[3].lower() != "healthy"):
                soft[f"a {f[0]}/{f[1]}"] = f"argocd {f[0]}/{f[1]} sync={f[2]} health={f[3]}"
    rc, out, err = run(KUBECTL + ["get", "pvc", "-A", "--no-headers"])
    if rc == 0:
        for line in out.splitlines():
            f = line.split()
            if len(f) >= 3 and f[2] != "Bound":
                soft[f"v {f[0]}/{f[1]}"] = f"pvc {f[0]}/{f[1]} is {f[2]}"
    rc, out, err = run(KUBECTL + ["get", "clusters.postgresql.cnpg.io", "-A", "-o",
                                  "jsonpath={range .items[*]}{.metadata.namespace}/"
                                  "{.metadata.name}={.status.phase}{\"\\n\"}{end}"])
    if rc == 0:
        for line in out.splitlines():
            if "=" in line and "healthy" not in line.lower():
                ns_name, phase = line.split("=", 1)
                soft[f"c {ns_name}"] = f"cnpg {ns_name} phase={phase}"
    return soft


def main():
    # 1. Hard check: cluster reachable at all
    rc, out, err = run(KUBECTL + ["get", "nodes", "-o", "name"])
    if rc != 0:
        print(f"UNREACHABLE: {first_err_line(err, out, rc)}")
        return
    state = {"first_seen": {}}
    if os.path.exists(STATE):
        try:
            state = json.load(open(STATE))
        except Exception:
            state = {"first_seen": {}}
    fs = state.setdefault("first_seen", {})
    now = time.time()

    # 2. Firing alerts (gated like everything else)
    alert_lines, prom_fail = collect_firing_alerts()

    # 3. Soft issues, gated by persistence — firing alerts share the same gate
    soft = collect_soft_issues()
    for line in alert_lines:
        soft[f"r {line}"] = line
    new_fs, persistent = {}, []
    for key in soft:
        t0 = fs.get(key) or now
        new_fs[key] = t0
        if now - t0 >= GATE:
            persistent.append(soft[key])
    state["first_seen"] = new_fs
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    with open(STATE, "w") as fh:
        json.dump(state, fh)

    # 4. Emit
    out_lines = []
    if prom_fail:
        out_lines.append(prom_fail)
    if persistent:
        out_lines.append("ISSUES (persistent >= %ds):" % GATE)
        out_lines.extend(sorted(persistent))
    if out_lines:
        print("\n".join(out_lines))
    else:
        print("HEALTHY")


if __name__ == "__main__":
    main()
