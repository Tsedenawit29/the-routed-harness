import fs from "node:fs";
import path from "node:path";
import { validatePolicy } from "./policy.js";
import type { PolicyConfig } from "./types.js";

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1] ?? "")) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line.trimEnd();
}

interface ParsedLine {
  indent: number;
  content: string;
  lineNo: number;
}

/**
 * Minimal, strict, zero-dependency YAML parser supporting nested mappings, scalars,
 * and block sequences of mappings/scalars (matching policy.yaml structure).
 */
export function parseSimpleYaml(yamlText: string): Record<string, unknown> {
  const rawLines = yamlText.split(/\r?\n/);
  const lines: ParsedLine[] = [];

  rawLines.forEach((rawLine, idx) => {
    const cleaned = stripInlineComment(rawLine);
    if (!cleaned.trim()) {
      return;
    }
    const leadingSpaces = cleaned.match(/^ */)?.[0].length ?? 0;
    lines.push({
      indent: leadingSpaces,
      content: cleaned.trim(),
      lineNo: idx + 1
    });
  });

  let cursor = 0;

  function parseBlock(minIndent: number): unknown {
    const first = lines[cursor];
    if (!first || first.indent < minIndent) {
      return {};
    }
    if (first.content.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent: number): unknown[] {
    const items: unknown[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (!line || line.indent < seqIndent || !line.content.startsWith("- ")) {
        break;
      }
      if (line.indent > seqIndent) {
        throw new Error(`YAML indentation error on line ${line.lineNo}`);
      }
      const rest = line.content.slice(2).trim();
      cursor += 1;

      if (!rest) {
        items.push(parseBlock(seqIndent + 1));
        continue;
      }

      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0) {
        const itemObj: Record<string, unknown> = {};
        const key = rest.slice(0, colonIdx).trim();
        const valText = rest.slice(colonIdx + 1).trim();
        itemObj[key] = valText ? parseScalar(valText) : parseBlock(seqIndent + 2);

        while (cursor < lines.length) {
          const propLine = lines[cursor];
          if (!propLine || propLine.indent <= seqIndent) {
            break;
          }
          const propColon = propLine.content.indexOf(":");
          if (propColon <= 0) {
            throw new Error(`Expected key: value on line ${propLine.lineNo}`);
          }
          const pKey = propLine.content.slice(0, propColon).trim();
          const pVal = propLine.content.slice(propColon + 1).trim();
          cursor += 1;
          itemObj[pKey] = pVal ? parseScalar(pVal) : parseBlock(propLine.indent + 1);
        }
        items.push(itemObj);
      } else {
        items.push(parseScalar(rest));
      }
    }
    return items;
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (!line || line.indent < mapIndent) {
        break;
      }
      if (line.indent > mapIndent) {
        throw new Error(`Unexpected YAML indentation on line ${line.lineNo}`);
      }
      if (line.content.startsWith("- ")) {
        break;
      }
      const colonIdx = line.content.indexOf(":");
      if (colonIdx <= 0) {
        throw new Error(`Invalid YAML mapping entry on line ${line.lineNo}: "${line.content}"`);
      }
      const key = line.content.slice(0, colonIdx).trim();
      const valText = line.content.slice(colonIdx + 1).trim();
      cursor += 1;

      if (valText) {
        obj[key] = parseScalar(valText);
      } else {
        obj[key] = parseBlock(mapIndent + 1);
      }
    }
    return obj;
  }

  const result = parseBlock(0);
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("Policy YAML root must be a key-value mapping");
  }
  return result as Record<string, unknown>;
}

/**
 * Loads policy.yaml from disk and validates all required keys and nested model structures.
 * Throws immediately at startup on missing files, malformed YAML, or drifted keys.
 */
export function loadAndValidatePolicyFile(
  policyPath: string = path.resolve(process.cwd(), "policy.yaml")
): PolicyConfig {
  if (!fs.existsSync(policyPath)) {
    throw new Error(`Policy validation failed: policy file not found at "${policyPath}"`);
  }
  const text = fs.readFileSync(policyPath, "utf8");
  const raw = parseSimpleYaml(text);
  const validated = validatePolicy(raw);

  // Deep check nested required structures so renamed nested keys also fail closed at startup
  if (!validated.models?.tier_1?.model_id || !validated.models?.tier_2?.model_id) {
    throw new Error("Policy validation failed: models.tier_1 and models.tier_2 must define model_id");
  }
  if (!Array.isArray(validated.sensitive_paths)) {
    throw new Error("Policy validation failed: sensitive_paths must be a list");
  }
  for (const sp of validated.sensitive_paths) {
    if (!sp || typeof sp.pattern !== "string" || (sp.min_tier !== 1 && sp.min_tier !== 2)) {
      throw new Error(
        "Policy validation failed: each sensitive_paths entry requires pattern and min_tier (1 | 2)"
      );
    }
  }
  if (
    !validated.rules?.step_up ||
    !validated.rules?.step_down ||
    !validated.rules?.no_switch ||
    !validated.rules?.error_handling
  ) {
    throw new Error(
      "Policy validation failed: rules must contain step_up, step_down, no_switch, and error_handling"
    );
  }

  return validated;
}

