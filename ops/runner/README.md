# Self-hosted runner setup

A self-hosted runner runs jobs on your own machine, using no GitHub-hosted minutes. The runner
connects **out** to GitHub (long polling); the machine needs no inbound port open.

---

## 1. Create a free VM on GCP

One `e2-micro` VM is always free in `us-west1`, `us-central1`, or `us-east1`. Use a standard
persistent disk (balanced is **not** free). The monthly cost estimate in the console ignores the
free tier; check **Billing → Reports** for the "Free tier" credit after a day. Set a budget alert
so you notice if something changes.

```sh
gcloud compute instances create <name> \
  --project=<project> \
  --zone=<zone> \
  --machine-type=e2-micro \
  --network-interface=network-tier=PREMIUM,stack-type=IPV4_ONLY,subnet=default \
  --maintenance-policy=MIGRATE \
  --provisioning-model=STANDARD \
  --no-service-account \
  --no-scopes \
  --create-disk=auto-delete=yes,boot=yes,device-name=<name>,image-family=ubuntu-2404-lts-amd64,image-project=ubuntu-os-cloud,size=30,type=pd-standard \
  --shielded-vtpm \
  --shielded-integrity-monitoring
```

The "disk larger than image" warning is harmless: Ubuntu grows the root partition automatically.

---

## 2. Lock down the firewall

```sh
# Remove the unused RDP rule (port 3389)
gcloud compute firewall-rules delete default-allow-rdp

# Restrict SSH to Google IAP only (no direct internet access)
gcloud compute firewall-rules update default-allow-ssh \
  --source-ranges=35.235.240.0/20
```

Connect via IAP tunnel (no public SSH port needed):

```sh
gcloud compute ssh <name> --zone=<zone> --tunnel-through-iap
```

---

## 3. Register the runner

Get a one-hour registration token **on your own machine** — never authenticate `gh` on the VM:

```sh
gh api -X POST repos/<owner>/<repo>/actions/runners/registration-token -q .token
```

Copy `setup-runner.sh` to the VM and run it:

```sh
gcloud compute scp ops/runner/setup-runner.sh <name>:~ --zone=<zone> --tunnel-through-iap
gcloud compute ssh <name> --zone=<zone> --tunnel-through-iap -- \
  sudo bash setup-runner.sh <owner>/<repo> <label> <token>
```

After registration the runner keeps its own credentials and updates itself; the token is not
needed again.

---

## 4. Use the runner

Add a **variable** in your repo's **Settings → Secrets and variables → Actions → Variables**:

| Variable | Value |
|----------|-------|
| `RUNNER` | `["self-hosted","<label>"]` |

For career-cards user repos the template workflows pick this up automatically
([template/README.md](../../template/README.md)). Delete the variable to go back to
GitHub-hosted runners. Register the runner **before** setting `RUNNER`, or jobs will queue.

---

## 5. Security

- Use **private repos only**. A fork PR on a public repo can run arbitrary code on the machine.
- Workflows receive only the secrets they explicitly reference, masked in logs, plus a
  `GITHUB_TOKEN` scoped to the job that expires when the job ends.
- Variables in the runner's `.env` reach every job on that runner and are **not** masked in logs; keep real secrets in GitHub Secrets, not in `.env`.
- The machine holds only the runner's own credential. If the machine is compromised, remove the
  runner in **Settings → Actions → Runners** to revoke it.

---

## Multiple repos on one machine

Personal GitHub accounts have no account-level runners; register one runner per repo. Each
instance lives in `/home/runner/actions-runner-<label>` and runs as a separate service.

The free `e2-micro` has 1 GB RAM. Avoid scheduling two full job runs at the same time.
`setup-runner.sh` adds 2 GB swap as a safety net and installs a systemd drop-in so each runner
restarts automatically if killed (e.g. by the OOM killer) — keep the swap so OOM is a last resort.

---

## Relay fallback

With the GitHub App installed, `/bot` falls back to a GitHub-hosted runner when this runner is
busy or offline. See [relay/README.md](../../relay/README.md).

---

## Removing a runner

```sh
cd /home/runner/actions-runner-<label>
sudo ./svc.sh stop && sudo ./svc.sh uninstall

# Get a removal token on your own machine:
gh api -X POST repos/<owner>/<repo>/actions/runners/remove-token -q .token

sudo -u runner ./config.sh remove --token <removal-token>
```

---

## prepare.sh

`prepare.sh` is used by the workflows to cache `node_modules`, the Claude CLI, and `career-ops`
under `~/.cache/career-cards`. Prune old entries by deleting stale subdirectories there.
