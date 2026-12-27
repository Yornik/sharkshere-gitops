# sharkwedding.men served DANE TLSA records for 8 hours without DNSSEC

**Date:** 2026-12-27

**Component:** external-dns / Cloudflare DNS (`sharkwedding.men`)

**Severity:** Medium (unsigned DNS and unauthenticated DANE TLSA records for about 8 hours; HTTPS kept working)

## Effect

PR #923 deployed `sharkwedding.men` and `plan.sharkwedding.men` at 10:11Z on 2026-12-27. Both hosts served valid HTTPS certificates, CAA records and DANE TLSA records (`_443._tcp.sharkwedding.men` and `_443._tcp.plan.sharkwedding.men`). However, DNSSEC stayed off on `sharkwedding.men` for about 8 hours. Resolvers received no `DS` record at `.men` and no `ad` flag on lookups. Because DANE relies on a validated DNSSEC chain, verifying clients could not authenticate the published TLSA records. All 5 other cluster domains (`yornik.nl`, `yornik.eu`, `fedishark.eu`, `finfra.party`, `cavecafe.party`) remained signed with active `DS` records and the `ad` flag.

## Cause

Two gaps combined:

1. **Human error during rollout.** Step 6 of [`docs/runbooks/sharkwedding.md`](../runbooks/sharkwedding.md) listed Cloudflare DNSSEC activation as a pre-merge prerequisite. The operator missed this step before merging PR #923 and did not request a post-merge DNSSEC check.
2. **No post-merge DNSSEC gate in the add-application or first-boot procedures.** Neither `README.md` (`How to add an application`) nor the `First-boot verification` section of [`docs/runbooks/sharkwedding.md`](../runbooks/sharkwedding.md) required a live `dig +dnssec` check after a new public domain went live. The DANE CronJobs (`dane-updater-sharkwedding`, `dane-updater-plan-sharkwedding`) publish TLSA records without checking zone signing, so ArgoCD stayed `Synced / Healthy`.

## Correction

At about 18:12Z on 2026-12-27, the operator enabled DNSSEC in the Cloudflare dashboard for `sharkwedding.men`. Cloudflare began signing the zone immediately with KSK `257 3 13` (key tag `2371`) and ZSK `256 3 13`. Because Cloudflare Registrar manages `sharkwedding.men`, Cloudflare submitted the matching `DS` record automatically to the `.men` registry. At 18:21Z, the `.men` TLD zone rolled to SOA serial `1798395440` and began serving `DS 2371 13 2 048888DB3AA588FC81C968AD028EDD6DEF75FC507009A46BCEE48418E3AB5286`. Both `1.1.1.1` and `8.8.8.8` then returned the `DS` record and the `ad` flag on `SOA` and `TLSA` lookups.

## Prevention

1. Added explicit public-domain DNSSEC activation and post-merge `dig +dnssec` verification steps to `How to add an application` in [`README.md`](../../README.md).
2. Added a live `DS` and `ad` flag verification step to `First-boot verification` in [`docs/runbooks/sharkwedding.md`](../runbooks/sharkwedding.md) before running the DANE TLSA CronJobs.
3. Replaced the stale DNSSEC comments in `manifests/external-dns/cronjob-dane-updater-sharkwedding.yaml` and `manifests/external-dns/cronjob-dane-updater-plan-sharkwedding.yaml` with links to this report.

## Evidence

PR #923 merge timestamp (UTC):

```text
PR #923 mergedAt: 2026-12-27T10:11:10Z (commit efb3f9f, 2026-12-27 11:11:09 +0100)
```

Live Cloudflare zone signing check on `sharkwedding.men` at 18:18Z (RRSIG inception `20261226181217` reflects the 24-hour Cloudflare backdating from activation at `2026-12-27T18:12:17Z`):

```text
$ dig +dnssec +short DNSKEY sharkwedding.men @michelle.ns.cloudflare.com
257 3 13 mdsswUyr3DPW132mOi8V9xESWE8jTo0dxCjjnopKl+GqJxpVXckHAeF+ KkxLbxILfDLUT0rAK9iUzy1L53eKGQ==
256 3 13 oJMRESz5E4gYzS/q6XDrvU1qMPYIjCWzJaOau8XNEZeqCYKD5ar0IRd8 KqXXFJkqmVfRvMGPmM1x8fGAa2XhSA==
DNSKEY 13 2 3600 20270126191217 20261226181217 2371 sharkwedding.men. ...
```

Live `.men` registry RDAP check confirming Cloudflare Registrar published the matching `DS` record (`keyTag: 2371`, verified against the live KSK):

```json
{
  "ldhName": "sharkwedding.men",
  "secureDNS": {
    "delegationSigned": true,
    "dsData": [
      {
        "keyTag": 2371,
        "algorithm": 13,
        "digestType": 2,
        "digest": "048888DB3AA588FC81C968AD028EDD6DEF75FC507009A46BCEE48418E3AB5286"
      }
    ]
  },
  "registrar": "Cloudflare, Inc."
}
```

Live verification at 18:21Z after `.men` published SOA serial `1798395440`:

```text
$ dig +short DS sharkwedding.men @a.nic.men
2371 13 2 048888DB3AA588FC81C968AD028EDD6DEF75FC507009A46BCEE48418 E3AB5286

$ dig +dnssec +noall +comments sharkwedding.men SOA @1.1.1.1
;; flags: qr rd ra ad; QUERY: 1, ANSWER: 2, AUTHORITY: 0, ADDITIONAL: 1

$ dig +dnssec +noall +comments +answer TLSA _443._tcp.sharkwedding.men @1.1.1.1
;; flags: qr rd ra ad; QUERY: 1, ANSWER: 2, AUTHORITY: 0, ADDITIONAL: 1
_443._tcp.sharkwedding.men. 3600 IN TLSA 3 1 1 B90BDC099E15F9A1C8A732B07543E689BAA1EBDBF35CBAF833EA72AF 92557032
```

Live comparison across all 6 cluster domains (`dig +dnssec @1.1.1.1` at 18:17Z before TLD publish, then `sharkwedding.men` at 18:21Z):

```text
sharkwedding.men   | flags: qr rd ra ad | DNSKEY=2 | DS=2371 13 2 048888DB...E3AB5286 (live at 18:21Z)
yornik.eu          | flags: qr rd ra ad | DNSKEY=3 | DS=2371 13 2 ...
fedishark.eu       | flags: qr rd ra ad | DNSKEY=3 | DS=2371 13 2 ...
finfra.party       | flags: qr rd ra ad | DNSKEY=3 | DS=2371 13 2 ...
cavecafe.party     | flags: qr rd ra ad | DNSKEY=3 | DS=2371 13 2 ...
yornik.nl          | flags: qr rd ra ad | DNSKEY=3 | DS=2371 13 2 ...
```
