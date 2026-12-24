import { describe, expect, it } from "vitest";
import {
  findDownstreamRulesets,
  resolveRulesetDependencies,
} from "../dependencies";
import type { DecisionsConfig } from "../types";

function makePipelineConfig(): DecisionsConfig {
  return {
    rulesets: {
      "notes-sensitivity-audit": {
        glob: "Notes/**/*.md",
        version: 1,
        fields: {
          work_sensitive: { type: "noul", instructions: "Work sensitive?" },
          people_sensitive: { type: "noul", instructions: "People sensitive?" },
          not_public_safe: { type: "noul", instructions: "Not public safe?" },
          public_exposure_risk: {
            type: "score",
            instructions: "Exposure risk?",
            criteria: ["0", "1", "2"],
          },
        },
      },
      "notes-publish-gate": {
        glob: "Notes/**/*.md",
        version: 1,
        where: {
          work_sensitive: { eq: false },
          people_sensitive: { eq: false },
          not_public_safe: { eq: false },
          public_exposure_risk: { lte: 0 },
        },
        fields: {
          publish_ready: { type: "noul", instructions: "Publish ready?" },
        },
      },
      "notes-featured-pick": {
        glob: "Notes/**/*.md",
        version: 1,
        where: {
          publish_ready: { eq: true },
        },
        fields: {
          featured: { type: "noul", instructions: "Featured?" },
        },
      },
    },
  };
}

describe("resolveRulesetDependencies", () => {
  it("infers upstream producer ruleset and stage order for chained rulesets", () => {
    const config = makePipelineConfig();
    const deps = resolveRulesetDependencies(config, "notes-publish-gate");

    expect(deps.requiredFields).toEqual([
      "work_sensitive",
      "people_sensitive",
      "not_public_safe",
      "public_exposure_risk",
    ]);
    expect(deps.upstreamRulesets).toEqual(["notes-sensitivity-audit"]);
    expect(deps.stageOrder).toEqual([
      "notes-sensitivity-audit",
      "notes-publish-gate",
    ]);
    expect(deps.fieldProducers.work_sensitive).toEqual([
      "notes-sensitivity-audit",
    ]);
  });

  it("computes multi-hop topological stage order", () => {
    const config = makePipelineConfig();
    const deps = resolveRulesetDependencies(config, "notes-featured-pick");

    expect(deps.upstreamRulesets).toEqual(["notes-publish-gate"]);
    expect(deps.stageOrder).toEqual([
      "notes-sensitivity-audit",
      "notes-publish-gate",
      "notes-featured-pick",
    ]);
  });

  it("ignores non-blocking operators like exists:false and not_contains", () => {
    const config: DecisionsConfig = {
      rulesets: {
        upstream: {
          glob: "Notes/**/*.md",
          version: 1,
          fields: {
            reviewed: { type: "noul", instructions: "Reviewed?" },
            tags: { type: "noul", instructions: "Tags?" },
          },
        },
        downstream: {
          glob: "Notes/**/*.md",
          version: 1,
          where: {
            reviewed: { exists: false },
            tags: { not_contains: "private" },
            "file.date": { after: "2026-01-01" },
          },
          fields: {
            out: { type: "noul", instructions: "Out?" },
          },
        },
      },
    };

    const deps = resolveRulesetDependencies(config, "downstream");
    expect(deps.requiredFields).toEqual([]);
    expect(deps.upstreamRulesets).toEqual([]);
    expect(deps.stageOrder).toEqual(["downstream"]);
  });

  it("breaks dependency cycles safely without infinite recursion", () => {
    const config: DecisionsConfig = {
      rulesets: {
        a: {
          glob: "**/*.md",
          version: 1,
          where: { b_field: { eq: true } },
          fields: { a_field: { type: "noul", instructions: "A?" } },
        },
        b: {
          glob: "**/*.md",
          version: 1,
          where: { a_field: { eq: true } },
          fields: { b_field: { type: "noul", instructions: "B?" } },
        },
      },
    };

    const deps = resolveRulesetDependencies(config, "a");
    expect(deps.upstreamRulesets).toEqual(["b"]);
    expect(deps.stageOrder).toEqual(["b", "a"]);
  });
});

describe("findDownstreamRulesets", () => {
  it("finds rulesets that directly depend on an upstream ruleset", () => {
    const config = makePipelineConfig();
    expect(findDownstreamRulesets(config, "notes-sensitivity-audit")).toEqual([
      "notes-publish-gate",
    ]);
    expect(findDownstreamRulesets(config, "notes-publish-gate")).toEqual([
      "notes-featured-pick",
    ]);
    expect(findDownstreamRulesets(config, "notes-featured-pick")).toEqual([]);
  });
});
