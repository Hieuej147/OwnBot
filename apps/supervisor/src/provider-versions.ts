// The lock uses numeric release components and optional prerelease/build suffixes.
const releaseParts = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function compareProviderVersions(a: string, b: string): number {
  const left = releaseParts.exec(a);
  const right = releaseParts.exec(b);
  if (!left || !right) throw new Error("Invalid version in provider lock");
  const x = left[1]!.split(".").map(Number);
  const y = right[1]!.split(".").map(Number);
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    const delta = (x[index] ?? 0) - (y[index] ?? 0);
    if (delta !== 0) return Math.sign(delta);
  }
  if (!left[2] || !right[2]) return Number(!left[2]) - Number(!right[2]);
  const preA = left[2].split(".");
  const preB = right[2].split(".");
  for (let index = 0; index < Math.min(preA.length, preB.length); index += 1) {
    const l = preA[index]!;
    const r = preB[index]!;
    if (l === r) continue;
    const lNumeric = /^\d+$/.test(l);
    const rNumeric = /^\d+$/.test(r);
    if (lNumeric && rNumeric) {
      const delta = Number(l) - Number(r);
      if (delta !== 0) return Math.sign(delta);
    } else if (lNumeric !== rNumeric) {
      return lNumeric ? -1 : 1;
    } else {
      return l < r ? -1 : 1;
    }
  }
  return Math.sign(preA.length - preB.length);
}
