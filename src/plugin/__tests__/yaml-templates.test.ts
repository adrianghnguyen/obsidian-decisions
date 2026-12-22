import { describe, expect, it } from "vitest";
import { parseRulesetDocument } from "../../core/ruleset-schema";
import { YAML_SNIPPET_TEMPLATES } from "../settings";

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
});
