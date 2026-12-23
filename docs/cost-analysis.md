# Cost analysis — the idle floor

ArkWarden publishes one cost number, and refuses to publish the one you might expect.

The **idle floor** is what a configuration bills at *zero traffic*: the charges that accrue because
a resource exists, before a single request, byte or query. It is not a monthly estimate, and
`cost.md` never presents it as one.

Source of truth: [`src/mcp/terraform/idleFloor.ts`](../src/mcp/terraform/idleFloor.ts).

## With and without infracost

`mode: costoptimization` always works from the idle floor and needs no key. When `INFRACOST_API_KEY` is
set and the infracost CLI is installed, `infracost_diff` adds the monthly delta to the pull request.
Without either, or with `tools_enabled: -infracost`, the run says the delta is unavailable and continues
with the floor.

## Why not a monthly total

The hard part of plan-based cost estimation is not the pricing API — it is that the usage half of a
bill (GB stored, requests served, data egressed) is simply **not derivable from Terraform**. A tool
that publishes a precise monthly total from a plan has guessed at that half, and the guess is the
part a customer will check first.

So the floor is the portion that is deterministic. It is both the most defensible number available
and the most actionable one: an idle Application Load Balancer, an EKS control plane with no pods, a
Premium App Service plan and an Azure Firewall all bill the same whether or not anyone uses them.
That is exactly the spend a right-sizing PR removes.

## Credential-free and offline

Prices come from **bundled snapshots** captured in this repo, not from a call at scan time:

| Cloud | Source | Region | Currency |
|---|---|---|---|
| AWS | [Price List **Bulk** API](https://pricing.us-east-1.amazonaws.com) — public, unauthenticated; NAT Gateway from the pricing-page feed (below) | `eu-west-2` | USD |
| Azure | [Retail Prices API](https://prices.azure.com) — public, unauthenticated | `westeurope` | EUR |

A scan therefore makes **no network call**, needs no cloud credentials and no pricing API key, and
leaks nothing about which SKUs you deploy. The trade is staleness, which is why every figure carries
its capture date into `cost.md` and into the signed evidence bundle — you can always see how old the
number is. `.github/workflows/refresh-price-snapshots.yml` re-captures monthly and opens a PR when a
rate actually moves.

**NAT Gateway's rates come from a second AWS source.** The bulk API prices it only in the
`AmazonEC2` offer, whose per-region file is **313 MB**. The rate tables on aws.amazon.com render the
same rates from small public feeds (`b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/…`; NAT
Gateway's is about 5 KB for every region). Each feed entry carries the bulk API's own rate code, so
the generator pins the bulk **SKU** it was checked against, not a label: if AWS re-SKUs the meter
the refresh fails, and nothing publishes until someone re-checks the new SKU against the bulk file.

## We under-claim on purpose

A resource is priced only when its tier is **identifiable from the source** and is one the catalog
carries. There is deliberately no cheapest-tier fallback: most of these resource types have a cheap
or free tier, so a fallback would invent a charge for a resource that may cost nothing — the single
failure mode that discredits the whole number.

Three consequences, all visible in the output:

- **An unidentifiable tier is listed as unpriced**, with the floor stated as a lower bound by exactly
  those resources. An `aws_lb` with no `load_balancer_type` is left unpriced even though the
  Terraform default is `application`.
- **A genuinely free tier is excluded entirely** — not reported as a gap. An Azure Bastion
  `Developer` or a Gateway VPC endpoint costs nothing, and calling it "unpriced" would imply a charge
  that does not exist.
- **Where the catalog knowingly under-claims, it says so on the line.** An interface VPC endpoint is
  priced for one availability zone (the real charge multiplies by the subnets it spans); an EKS
  cluster is priced at the standard-support rate (extended support costs roughly 5×, and which
  applies is a calendar fact, not a configuration one). A NAT gateway's line states its per-GB
  data-processing rate beside the hourly figure, and that rate is never added into the floor.

## Currencies are never summed

AWS quotes USD; the Azure snapshot is EUR. `EUR 120 + USD 90` is not a number, and an exchange rate
would be a guess layered on top of a floor. So a multi-cloud report carries **one subtotal per
cloud** and no cross-provider total exists anywhere in the shape — in `cost.md`, in the tool result,
or in the signed bundle. The schema makes the mistake unrepresentable rather than warning against it.

## What is in the catalog

| Cloud | Resource type | Priced on |
|---|---|---|
| AWS | `aws_lb` | the hourly charge for an application / network / gateway load balancer (never the LCU line) |
| AWS | `aws_elb` | the Classic load-balancer hourly charge |
| AWS | `aws_eks_cluster` | the control-plane hour, standard support |
| AWS | `aws_vpc_endpoint` | an **interface** (PrivateLink) endpoint's hourly ENI charge |
| AWS | `aws_vpn_connection` | the site-to-site VPN hourly charge |
| AWS | `aws_nat_gateway` | the NAT gateway hour, public or private (never the per-GB processing line) |
| Azure | `azurerm_service_plan` | App Service Premium v3 reserved compute |
| Azure | `azurerm_firewall` | the fixed deployment charge |
| Azure | `azurerm_bastion_host` | the deployed gateway hour |
| Azure | `azurerm_virtual_network_gateway` | the provisioned VPN gateway SKU |
| Azure | `azurerm_redis_cache` | reserved cache capacity (smallest cache in the tier) |

## What is NOT in it, and why

- **A regional NAT gateway** (`availability_mode = "regional"`). It bills the hourly rate once per
  availability zone it is active in, and that count follows the workload, not the configuration.
  It is listed as unpriced with that reason rather than priced at a guessed number of zones.
- **GCP** — there is no credential-free price source. The Cloud Billing Catalog API rejects
  unregistered callers (HTTP 403) and the old public `pricelist.json` is retired (HTTP 404).
  Snapshotting GCP means accepting an API key as a repository secret, which is an owner decision
  rather than a code one.
- **Every usage-metered line** — data processed, requests, egress, storage. They have no floor to
  state, which is the entire premise of this analysis.
- **Discounts, reservations, savings plans, enterprise agreements.** List prices only. Your actual
  spend is higher than this floor for usage, and lower for commitments — the floor is not a bill.
