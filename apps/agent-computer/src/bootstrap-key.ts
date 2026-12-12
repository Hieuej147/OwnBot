/** Read a one-time key supplied by the supervisor on stdin. */
export async function readBootstrapKey(): Promise<string> {
  return (await readBootstrapKeys(1))[0] ?? "";
}

export function readBootstrapKeys(count: number): Promise<string[]> {
  return new Promise((resolve) => {
    let text = "";
    const done = (keys: string[]) => {
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.pause();
      process.stdin.destroy();
      resolve(keys.every((key) => /^[0-9a-f]{64}$/.test(key)) ? keys : []);
    };
    const timer = setTimeout(() => done([]), 30_000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      text += chunk;
      const lines = text.split("\n");
      if (lines.length > count) done(lines.slice(0, count));
      else if (text.length > count * 65) done([]);
    });
    process.stdin.on("end", () => done([]));
  });
}
