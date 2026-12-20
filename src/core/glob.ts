function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function escapeRegexChar(char: string): string {
  return char.replace(/[.+^$|()[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePath(pattern);
  let regex = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];

    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          // Match zero or more directories
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }

    if (ch === "{") {
      const closeIdx = normalized.indexOf("}", i + 1);
      if (closeIdx !== -1) {
        const inner = normalized.slice(i + 1, closeIdx);
        const options = inner.split(",").map((opt) =>
          opt
            .split("")
            .map((c) => escapeRegexChar(c))
            .join("")
        );
        regex += `(?:${options.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }

    regex += escapeRegexChar(ch);
    i += 1;
  }

  regex += "$";
  return new RegExp(regex);
}

/**
 * Matches a vault-relative file path against a glob pattern supporting
 * `*`, `**`, `?`, and single-level `{a,b}` brace expansion.
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  if (!pattern || !filePath) {
    return false;
  }
  return globToRegExp(pattern).test(normalizePath(filePath));
}
