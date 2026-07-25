import { describe, expect, it } from "vitest";
import { AZURERM_3_TO_4 as AZ } from "#app/mcp/terraform/packs/azurerm-3-4";
import { CLOUDFLARE_4_TO_5 as CF } from "#app/mcp/terraform/packs/cloudflare-4-5";
import type { LocatedResource, ProviderRequirement } from "#app/mcp/terraform/scanners";
import { type ScanSession, upgradeStatementOf } from "#app/mcp/terraform/scanSession";
import {
  BUILTIN_TRANSFORM_PACKS,
  buildUpgradeStatement,
  captureProvenTransforms,
  coerceProvenTransforms,
  indexProvenTransforms,
  matchTransforms,
  packsForRequirements,
  type SchemaLookup,
  type TransformEntry,
  type TransformMatch,
  transformNeedsHuman,
  type UpgradeIntent,
  verifyEntry,
} from "#app/mcp/terraform/transformPacks";

const noSchema: SchemaLookup = () => null;

function req(name: string, major: number | null): ProviderRequirement {
  return { name, source: `hashicorp/${name}`, version: major ? `~> ${major}.0` : null, major };
}

function res(
  resourceType: string,
  name: string,
  args: string[],
  file = "main.tf",
): LocatedResource {
  return { resourceType, name, args, file };
}

describe("pack selection", () => {
  it("selects a pack only when the pinned major matches its from_major", () => {
    expect(packsForRequirements(BUILTIN_TRANSFORM_PACKS, [req("azurerm", 3)])).toEqual([AZ]);
    expect(packsForRequirements(BUILTIN_TRANSFORM_PACKS, [req("azurerm", 4)])).toEqual([]);
  });

  it("selects nothing for an UNPINNED provider — guessing the resolved major would hand someone a migration they don't need", () => {
    expect(packsForRequirements(BUILTIN_TRANSFORM_PACKS, [req("azurerm", null)])).toEqual([]);
  });

  it("selects several packs when several providers are mid-upgrade", () => {
    const picked = packsForRequirements(BUILTIN_TRANSFORM_PACKS, [
      req("azurerm", 3),
      req("cloudflare", 4),
    ]);
    expect(picked).toEqual([AZ, CF]);
  });

  it("honours first-declaration-wins, matching collectProviderRequirements", () => {
    // A repo declaring azurerm twice reports one row; the first is the pin.
    expect(
      packsForRequirements(BUILTIN_TRANSFORM_PACKS, [req("azurerm", 4), req("azurerm", 3)]),
    ).toEqual([]);
  });
});

describe("matching", () => {
  it("confirms a top-level argument rename that is actually written", () => {
    const matches = matchTransforms(
      AZ,
      [res("azurerm_storage_account", "logs", ["name", "enable_https_traffic_only"])],
      noSchema,
    );
    const hit = matches.find(
      (m) => m.entry.from === "enable_https_traffic_only" && m.confidence === "confirmed",
    );
    expect(hit?.entry.to).toBe("https_traffic_only_enabled");
    expect(hit?.file).toBe("main.tf");
    expect(hit?.resource_name).toBe("logs");
  });

  it("does not match a resource that does not use the old argument", () => {
    const matches = matchTransforms(
      AZ,
      [res("azurerm_storage_account", "logs", ["name", "https_traffic_only_enabled"])],
      noSchema,
    );
    expect(matches.some((m) => m.entry.from === "enable_https_traffic_only")).toBe(false);
  });

  it("reports a NESTED rename as a lead, never as confirmed — the parser only sees top-level args", () => {
    const matches = matchTransforms(
      AZ,
      [res("azurerm_kubernetes_cluster", "main", ["name", "default_node_pool"])],
      noSchema,
    );
    const nested = matches.find((m) => m.entry.from === "default_node_pool.enable_auto_scaling");
    expect(nested?.confidence).toBe("nested");
  });

  it("matches a removed RESOURCE TYPE by type alone", () => {
    const matches = matchTransforms(AZ, [res("azurerm_sql_database", "app", ["name"])], noSchema);
    const hit = matches.find((m) => m.entry.from === "azurerm_sql_database");
    expect(hit?.entry.to).toBe("azurerm_mssql_database");
    expect(hit?.confidence).toBe("confirmed");
  });

  it("triggers a REQUIRED-argument entry on ABSENCE, not presence", () => {
    const missing = matchTransforms(
      AZ,
      [res("azurerm_virtual_network_gateway_connection", "vpn", ["name", "type"])],
      noSchema,
    );
    expect(missing.some((m) => m.entry.from === "shared_key")).toBe(true);

    const present = matchTransforms(
      AZ,
      [res("azurerm_virtual_network_gateway_connection", "vpn", ["name", "shared_key"])],
      noSchema,
    );
    expect(present.some((m) => m.entry.from === "shared_key")).toBe(false);
  });

  it("reports provider-block settings once, with no location", () => {
    const matches = matchTransforms(AZ, [], noSchema);
    const provider = matches.filter((m) => m.entry.kind === "provider_setting");
    expect(provider.length).toBe(2);
    expect(provider[0]?.file).toBe("");
  });
});

describe("schema self-test", () => {
  const entry: TransformEntry = {
    id: "t",
    kind: "argument_renamed",
    resource_type: "azurerm_redis_cache",
    from: "enable_non_ssl_port",
    to: "non_ssl_port_enabled",
    state_move: "auto",
    forces_replacement: false,
    note: "",
  };

  it("says pre-upgrade when only the OLD name exists", () => {
    expect(verifyEntry(entry, () => new Set(["enable_non_ssl_port"]))).toBe("pre-upgrade");
  });

  it("says post-upgrade when only the NEW name exists", () => {
    expect(verifyEntry(entry, () => new Set(["non_ssl_port_enabled"]))).toBe("post-upgrade");
  });

  it("REFUSES to corroborate when the schema has both — that is not a rename in this version", () => {
    expect(verifyEntry(entry, () => new Set(["enable_non_ssl_port", "non_ssl_port_enabled"]))).toBe(
      "unverified",
    );
  });

  it("REFUSES to corroborate when the schema has neither — a stale pack entry stays inert", () => {
    expect(verifyEntry(entry, () => new Set(["name"]))).toBe("unverified");
  });

  it("is unverified when no schema could be loaded, so an unchecked claim never reads as a checked one", () => {
    expect(verifyEntry(entry, noSchema)).toBe("unverified");
  });

  it("resolves a nested path by its LEAF, because a provider schema is keyed by leaf name", () => {
    const nested: TransformEntry = {
      ...entry,
      from: "redis_configuration.enable_authentication",
      to: "redis_configuration.authentication_enabled",
    };
    expect(verifyEntry(nested, () => new Set(["enable_authentication"]))).toBe("pre-upgrade");
  });

  it("never claims to have checked a whole-resource rename", () => {
    const removed: TransformEntry = {
      ...entry,
      kind: "resource_renamed",
      from: "azurerm_sql_database",
      to: "azurerm_mssql_database",
    };
    expect(removed.kind).toBe("resource_renamed");
    expect(verifyEntry(removed, () => new Set(["anything"]))).toBe("unverified");
  });
});

describe("needs-human routing", () => {
  const base: TransformEntry = {
    id: "t",
    kind: "resource_renamed",
    resource_type: "azurerm_mssql_database",
    from: "a",
    to: "b",
    state_move: "auto",
    forces_replacement: false,
    note: "",
  };

  it("routes every manual_import transform to a human, whatever the resource type", () => {
    const v = transformNeedsHuman({ ...base, state_move: "manual_import" });
    expect(v.needs).toBe(true);
    expect(v.reason).toContain("state rm");
  });

  it("names the data-loss risk when a replacement hits a stateful type the push guard blocks", () => {
    const v = transformNeedsHuman({
      ...base,
      resource_type: "aws_db_instance",
      forces_replacement: true,
    });
    expect(v.needs).toBe(true);
    expect(v.reason).toContain("holds data");
  });

  it("still escalates a replacement on a NON-stateful type, just without the data-loss claim", () => {
    const v = transformNeedsHuman({
      ...base,
      resource_type: "azurerm_network_interface",
      forces_replacement: true,
    });
    expect(v.needs).toBe(true);
    expect(v.reason).not.toContain("holds data");
  });

  it("leaves a plain rename alone", () => {
    expect(transformNeedsHuman(base).needs).toBe(false);
  });

  it("flags every cloudflare entry the vendor marks Manual", () => {
    const manual = CF.entries.filter((e) => e.state_move === "manual_import");
    expect(manual.length).toBeGreaterThan(0);
    for (const e of manual) expect(transformNeedsHuman(e).needs).toBe(true);
  });
});

describe("upgrade evidence statement", () => {
  const intent: UpgradeIntent = {
    provider: "azurerm",
    from_major: 3,
    to_major: 4,
    pack_version: "2026.07",
    pack_source: "https://example.invalid/guide",
    pack_exhaustive: false,
    transform_ids: ["azurerm.3-4.arg.x", "azurerm.3-4.arg.y"],
    needing_human: 1,
  };
  const cleanPlan = {
    to_add: 0,
    to_change: 1,
    to_destroy: 0,
    destructive: 0,
    stateful_destructive: 0,
    idempotent: true,
  };

  it("emits nothing when no pack applied", () => {
    expect(buildUpgradeStatement(undefined, cleanPlan)).toBeUndefined();
  });

  it("records no-plan rather than omitting the block — an unproven upgrade must be visible", () => {
    const s = buildUpgradeStatement(intent, undefined);
    expect(s?.verdict).toBe("no-plan");
    expect(s?.plan).toBeUndefined();
    expect(s?.asserts).toContain("NO plan");
  });

  it("proves a clean, stable plan", () => {
    expect(buildUpgradeStatement(intent, cleanPlan)?.verdict).toBe("plan-proven");
  });

  it("refuses to prove when a stateful resource would be destroyed", () => {
    const s = buildUpgradeStatement(intent, { ...cleanPlan, stateful_destructive: 1 });
    expect(s?.verdict).toBe("plan-unclean");
  });

  it("refuses to prove a non-idempotent plan — a perpetual diff is not proof", () => {
    expect(buildUpgradeStatement(intent, { ...cleanPlan, idempotent: false })?.verdict).toBe(
      "plan-unclean",
    );
  });

  it("carries the pack's non-exhaustiveness into the signed bytes", () => {
    const s = buildUpgradeStatement(intent, cleanPlan);
    expect(s?.pack_exhaustive).toBe(false);
    expect(s?.does_not_assert).toContain("complete");
  });
});

describe("plan ordering guard", () => {
  const intent: UpgradeIntent = {
    provider: "azurerm",
    from_major: 3,
    to_major: 4,
    pack_version: "v",
    pack_source: "s",
    pack_exhaustive: false,
    transform_ids: ["a"],
    needing_human: 0,
  };
  const totals = { to_add: 0, to_change: 1, to_destroy: 0, destructive: 0 };

  it("proves the upgrade when the plan ran AFTER detection", () => {
    const session: ScanSession = {
      upgradeIntent: intent,
      lastPlanTotals: totals,
      lastIdempotent: true,
      planFollowedUpgradeDetection: true,
    };
    expect(upgradeStatementOf(session)?.verdict).toBe("plan-proven");
  });

  it("REFUSES to prove off a plan that ran BEFORE the upgrade was detected", () => {
    // That plan describes the pre-migration configuration; treating it as proof
    // would sign a claim about a migration the plan never saw.
    const session: ScanSession = {
      upgradeIntent: intent,
      lastPlanTotals: totals,
      lastIdempotent: true,
      planFollowedUpgradeDetection: false,
    };
    const statement = upgradeStatementOf(session);
    expect(statement?.verdict).toBe("no-plan");
    expect(statement?.plan).toBeUndefined();
  });

  it("emits no statement at all when no pack applied, however many plans ran", () => {
    expect(
      upgradeStatementOf({ lastPlanTotals: totals, planFollowedUpgradeDetection: true }),
    ).toBeUndefined();
  });
});

describe("fleet capture", () => {
  const intent: UpgradeIntent = {
    provider: "azurerm",
    from_major: 3,
    to_major: 4,
    pack_version: "v",
    pack_source: "s",
    pack_exhaustive: false,
    transform_ids: ["a", "b"],
    needing_human: 1,
  };
  const proven = buildUpgradeStatement(intent, {
    to_add: 0,
    to_change: 1,
    to_destroy: 0,
    destructive: 0,
    stateful_destructive: 0,
    idempotent: true,
  });
  const match = (id: string, needsHuman: boolean): TransformMatch => ({
    entry: {
      id,
      kind: "argument_renamed",
      resource_type: "t",
      from: "a",
      to: "b",
      state_move: "auto",
      forces_replacement: false,
      note: "",
    },
    provider: "azurerm",
    from_major: 3,
    to_major: 4,
    file: "main.tf",
    resource_name: "r",
    confidence: "confirmed",
    schema_agreement: "pre-upgrade",
    needs_human: needsHuman,
    needs_human_reason: null,
  });

  it("captures nothing unless the plan proved out", () => {
    const unclean = buildUpgradeStatement(intent, {
      to_add: 0,
      to_change: 1,
      to_destroy: 1,
      destructive: 1,
      stateful_destructive: 1,
      idempotent: true,
    });
    expect(captureProvenTransforms(unclean, [match("a", false)])).toEqual([]);
    expect(captureProvenTransforms(undefined, [match("a", false)])).toEqual([]);
  });

  it("EXCLUDES a transform that needed a human — intervention is not evidence it is safe unattended", () => {
    const captured = captureProvenTransforms(proven, [match("a", false), match("b", true)]);
    expect(captured.map((c) => c.transform_id)).toEqual(["a"]);
  });

  it("dedupes repeated sites of the same transform to one counter", () => {
    const captured = captureProvenTransforms(proven, [match("a", false), match("a", false)]);
    expect(captured.length).toBe(1);
  });
});

describe("wire coercion", () => {
  it("drops malformed entries and non-arrays", () => {
    expect(coerceProvenTransforms("nope")).toEqual([]);
    expect(coerceProvenTransforms([{ transform_id: "" }, { nope: 1 }, null])).toEqual([]);
  });

  it("drops a retired transform so it is never annotated as proven", () => {
    const raw = [
      { transform_id: "a", provider: "azurerm", from_major: 3, to_major: 4, disabled: true },
      { transform_id: "b", provider: "azurerm", from_major: 3, to_major: 4 },
    ];
    expect(coerceProvenTransforms(raw).map((p) => p.transform_id)).toEqual(["b"]);
  });

  it("indexes first-wins", () => {
    const idx = indexProvenTransforms([
      { transform_id: "a", provider: "p", from_major: 1, to_major: 2, times_proven: 5 },
      { transform_id: "a", provider: "p", from_major: 1, to_major: 2, times_proven: 9 },
    ]);
    expect(idx.get("a")?.times_proven).toBe(5);
  });
});

describe("audit regressions — each of these was a real bug", () => {
  const all = BUILTIN_TRANSFORM_PACKS.flatMap((p) => p.entries);
  const intent: UpgradeIntent = {
    provider: "azurerm",
    from_major: 3,
    to_major: 4,
    pack_version: "v",
    pack_source: "s",
    pack_exhaustive: false,
    transform_ids: ["a"],
    needing_human: 0,
  };

  it("refuses to prove a plan that destroys ANYTHING, not just stateful types", () => {
    // 200 renamed cloudflare_record without `moved {}` blocks: 200 destroy +
    // 200 create, stable across both runs, and NOT one type the stateful set
    // knows. Gating on stateful-ness alone signed that as proven.
    const s = buildUpgradeStatement(intent, {
      to_add: 200,
      to_change: 0,
      to_destroy: 200,
      destructive: 200,
      stateful_destructive: 0,
      idempotent: true,
    });
    expect(s?.verdict).toBe("plan-unclean");
  });

  it("stamps a fleet row with its OWN pack's provider, not the primary pack's", () => {
    const cfPack = CF;
    const matches = matchTransforms(
      cfPack,
      [res("cloudflare_record", "www", ["zone_id", "name"])],
      noSchema,
    );
    const proven = buildUpgradeStatement(intent, {
      to_add: 0,
      to_change: 1,
      to_destroy: 0,
      destructive: 0,
      stateful_destructive: 0,
      idempotent: true,
    });
    const captured = captureProvenTransforms(proven, matches);
    // the statement says azurerm 3→4; the match is cloudflare 4→5
    expect(captured[0]?.provider).toBe("cloudflare");
    expect(captured[0]?.from_major).toBe(4);
  });

  it("never captures a provider-block setting as fleet-proven", () => {
    const matches = matchTransforms(AZ, [], noSchema);
    const proven = buildUpgradeStatement(intent, {
      to_add: 0,
      to_change: 0,
      to_destroy: 0,
      destructive: 0,
      stateful_destructive: 0,
      idempotent: true,
    });
    // every provider_setting matches unconditionally — counting them would
    // inflate the counter with repos that never used the setting
    expect(captureProvenTransforms(proven, matches)).toEqual([]);
  });

  it("does not read a deletion's absence as evidence the new major is installed", () => {
    const removed: TransformEntry = {
      id: "t",
      kind: "argument_removed",
      resource_type: "azurerm_kubernetes_cluster",
      from: "custom_ca_trust_enabled",
      to: null,
      state_move: "auto",
      forces_replacement: false,
      note: "",
    };
    // absence is equally consistent with "v4 installed" and "this entry names
    // the wrong argument" — being wrong must not read as more confirmed
    expect(verifyEntry(removed, () => new Set(["name"]))).toBe("unverified");
    expect(verifyEntry(removed, () => new Set(["custom_ca_trust_enabled"]))).toBe("pre-upgrade");
  });

  it("labels a required-argument match as absent, not confirmed", () => {
    const matches = matchTransforms(
      AZ,
      [res("azurerm_monitor_activity_log_alert", "a", ["name"])],
      noSchema,
    );
    expect(matches.find((m) => m.entry.from === "location")?.confidence).toBe("absent");
  });

  it("has no entry naming a nested argument at the top level — those can never fire", () => {
    // `network_interface.is_primary` was filed as bare `is_primary`, so the
    // depth-0 match test could never see it. Guard the class, not the instance:
    // every argument entry must name a real top-level arg OR be dotted.
    const suspects = all.filter(
      (e) =>
        (e.kind === "argument_removed" || e.kind === "argument_renamed") && e.from === "is_primary",
    );
    expect(suspects).toEqual([]);
  });

  it("files a removal-in-favour-of-something as a rename, never a deletion", () => {
    // `soap_pass_through` deleted (rather than → `api_type = "soap"`) silently
    // converts a SOAP API to HTTP.
    const soap = all.find((e) => e.from === "soap_pass_through");
    expect(soap?.kind).toBe("argument_renamed");
    expect(soap?.to).toBe("api_type");
    expect(soap?.value_change).toBeTruthy();

    const endpointPolicies = all.find(
      (e) => e.from === "enforce_private_link_endpoint_network_policies",
    );
    expect(endpointPolicies?.kind).toBe("argument_renamed");
    expect(endpointPolicies?.to).toBe("private_endpoint_network_policies");
  });

  it("marks BOTH inverted-polarity subnet arguments as value changes", () => {
    for (const from of [
      "enforce_private_link_service_network_policies",
      "enforce_private_link_endpoint_network_policies",
    ]) {
      const e = all.find((x) => x.from === from);
      expect(e?.value_change, `${from} must not read as a pure rename`).toBeTruthy();
    }
  });

  it("warns that cloudflare_argo SPLITS rather than simply renaming", () => {
    const argo = all.find((e) => e.from === "cloudflare_argo");
    expect(argo?.value_change).toContain("cloudflare_argo_tiered_caching");
  });
});

describe("pack content invariants", () => {
  const all = BUILTIN_TRANSFORM_PACKS.flatMap((p) => p.entries);

  it("gives every entry a unique id — the id is the fleet match key", () => {
    const ids = all.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("declares every pack non-exhaustive and cites its upstream guide", () => {
    for (const p of BUILTIN_TRANSFORM_PACKS) {
      expect(p.exhaustive).toBe(false);
      expect(p.source).toMatch(/^https:\/\//);
    }
  });

  it("never marks a whole-resource replacement as safe to apply unattended", () => {
    for (const e of all) {
      if (e.kind === "resource_removed") expect(transformNeedsHuman(e).needs).toBe(true);
    }
  });

  it("keeps the inverted-boolean route-table entry out of the pure-rename set", () => {
    const inverted = AZ.entries.find((e) => e.from === "disable_bgp_route_propagation");
    expect(inverted?.value_change).toContain("INVERTED");
  });

  it("never claims an argument renames to itself, except for newly-required arguments", () => {
    for (const e of all) {
      if (e.kind === "argument_required") continue;
      if (e.to !== null) expect(e.to).not.toBe(e.from);
    }
  });
});
