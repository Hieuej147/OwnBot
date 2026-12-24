const languages: Readonly<Record<string, string>> = {
  json: "json", js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", mts: "typescript", cts: "typescript",
  tsx: "tsx", jsx: "jsx", py: "python", sh: "bash", bash: "bash", zsh: "bash", yaml: "yaml", yml: "yaml", toml: "toml",
  sql: "sql", go: "go", rs: "rust", java: "java", c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
  css: "css", html: "html", htm: "html", xml: "xml", diff: "diff", patch: "diff",
};

export function fileCodeLanguage(name: string): string | undefined {
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(languages, extension) ? languages[extension] : undefined;
}

/** Reindent valid JSON while preserving the source spelling of numbers, strings and keys. */
export function prettyJson(text: string): string | undefined {
  try {
    JSON.parse(text);
  } catch {
    return;
  }
  let previous: string | undefined;
  let result = "";
  let depth = 0;
  for (const [token] of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)) {
    const closes = token === "}" || token === "]";
    const previousOpens = previous === "{" || previous === "[";
    if (closes) depth--;
    if (previous === ":") result += " ";
    else if (!(closes && previousOpens) && (closes || previousOpens || previous === ",")) result += `\n${"  ".repeat(depth)}`;
    result += token;
    if (token === "{" || token === "[") depth++;
    if (depth > 64 || result.length > 1024 * 1024) return;
    previous = token;
  }
  return result;
}
