import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRulesetDependencies } from "../../core/dependencies";
import { parseRulesetDocument } from "../../core/ruleset-schema";
import {
  STARTER_RULESET_MARKDOWN,
  STARTER_RULESET_YAML,
  YAML_OPERATOR_REFERENCE_GROUPS,
  YAML_SNIPPET_TEMPLATES,
} from "../settings";

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split(/\r?\n/)
    .map((line) => (line.trim().length > 0 ? `${pad}${line}` : line))
    .join("\n");
}

describe("YAML_SNIPPET_TEMPLATES", () => {
  it("contains valid schema-parsable YAML for every rule type and section", () => {
    expect(YAML_SNIPPET_TEMPLATES.length).toBeGreaterThanOrEqual(7);

    for (const tpl of YAML_SNIPPET_TEMPLATES) {
      let doc: string;
      if (tpl.kind === "document") {
        doc = tpl.yaml;
      } else if (tpl.kind === "field") {
        doc = [
          "```yaml",
          "test-ruleset:",
          '  glob: "Notes/*.md"',
          "  version: 1",
          "  fields:",
          indent(tpl.yaml, 4),
          "```",
        ].join("\n");
      } else {
        doc = [
          "```yaml",
          "test-ruleset:",
          '  glob: "Notes/*.md"',
          "  version: 1",
          indent(tpl.yaml, 2),
          "  fields:",
          "    sample_flag:",
          "      type: noul",
          '      instructions: "Sample question."',
          "```",
        ].join("\n");
      }

      const result = parseRulesetDocument(doc, "decision-plugin.md");
      expect(result.errors, `Template "${tpl.id}" failed validation`).toEqual([]);
      expect(result.config, `Template "${tpl.id}" returned null config`).not.toBeNull();
    }
  });

  it("keeps starter rulesets and example files valid against the schema", () => {
    const starterMd = parseRulesetDocument(STARTER_RULESET_MARKDOWN, "decision-plugin.md");
    expect(starterMd.errors).toEqual([]);
    expect(starterMd.config).not.toBeNull();

    const starterYaml = parseRulesetDocument(STARTER_RULESET_YAML, "decisions.yaml");
    expect(starterYaml.errors).toEqual([]);
    expect(starterYaml.config).not.toBeNull();

    const repoRoot = path.resolve(__dirname, "../../..");
    for (const filename of ["decisions.example.yaml", "Decisions Rules.example.md"]) {
      const content = fs.readFileSync(path.join(repoRoot, filename), "utf8");
      const res = parseRulesetDocument(content, filename);
      expect(res.errors, `${filename} failed validation`).toEqual([]);
      expect(res.config, `${filename} returned null config`).not.toBeNull();
      const deps = resolveRulesetDependencies(res.config!, "publish-ready");
      expect(deps.upstreamRulesets, `${filename} missing upstream dep`).toEqual([
        "publish-guard",
      ]);
      expect(deps.stageOrder, `${filename} unexpected stageOrder`).toEqual([
        "publish-guard",
        "publish-ready",
      ]);
    }
  });

  it("includes a chained-rules template whose dependency is inferred automatically", () => {
    const chained = YAML_SNIPPET_TEMPLATES.find((t) => t.id === "chained-rules");
    expect(chained, 'Missing "chained-rules" template').toBeDefined();
    expect(chained!.kind).toBe("document");

    const result = parseRulesetDocument(chained!.yaml, "decision-plugin.md");
    expect(result.errors).toEqual([]);
    expect(result.config).not.toBeNull();

    const deps = resolveRulesetDependencies(result.config!, "publish-ready");
    expect(deps.upstreamRulesets).toEqual(["publish-guard"]);
    expect(deps.stageOrder).toEqual(["publish-guard", "publish-ready"]);
  });

  it("includes eq in the filters template", () => {
    const filters = YAML_SNIPPET_TEMPLATES.find((t) => t.id === "filters");
    expect(filters, 'Missing "filters" template').toBeDefined();
    expect(filters!.yaml).toContain("eq:");
  });

  it("keeps every operator & dependency chip example schema-valid", () => {
    const allItems = YAML_OPERATOR_REFERENCE_GROUPS.flatMap((g) => g.items);
    const ids = new Set(allItems.map((i) => i.id));

    for (const requiredId of [
      "eq",
      "not_eq",
      "in",
      "not_in",
      "contains",
      "contains_any",
      "not_contains",
      "not_contains_any",
      "exists",
      "lt",
      "lte",
      "gt",
      "gte",
      "before",
      "on_or_before",
      "after",
      "on_or_after",
      "file.date",
      "file.filename_date",
      "file.mtime",
      "exclude_where",
      "chain-rules",
    ]) {
      expect(ids.has(requiredId), `Missing operator example "${requiredId}"`).toBe(true);
    }

    for (const item of allItems) {
      const doc = [
        "```yaml",
        "test-ruleset:",
        '  glob: "Notes/*.md"',
        "  version: 1",
        indent(item.yaml, 2),
        "  fields:",
        "    sample_flag:",
        "      type: noul",
        '      instructions: "Sample question."',
        "```",
      ].join("\n");

      const res = parseRulesetDocument(doc, "decision-plugin.md");
      expect(res.errors, `Operator example "${item.id}" failed validation`).toEqual([]);
      expect(res.config, `Operator example "${item.id}" returned null config`).not.toBeNull();
    }
  });
});
