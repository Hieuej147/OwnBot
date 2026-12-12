/** Each owned routine has a fence that neither its name nor prompt can terminate. */
export function combinedInboundPrompt(rows: { name: string; prompt: string }[]): string {
  return rows.map((row) => {
    const text = `Name: ${row.name}\nPrompt:\n${row.prompt}`;
    const width = Math.max(2, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length)) + 1;
    const fence = "`".repeat(width);
    return `${fence}\n${text}\n${fence}`;
  }).join("\n\n");
}
