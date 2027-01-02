import { expect, test } from "vitest";
import { artifactNameAndType, validateArtifactSignature, validateArtifactText } from "./artifact-media.ts";

test("normalizes artifact names and infers only allowed extensions", () => {
  expect(artifactNameAndType("  re\u0301port\u0001.MD ")).toEqual({ name: "réport.MD", mediaType: "text/markdown" });
  expect(artifactNameAndType("main.ts").mediaType).toBe("text/plain");
  expect(artifactNameAndType("drawing.svg").mediaType).toBe("text/plain");
  expect(artifactNameAndType("data.tsv").mediaType).toBe("text/plain");
  expect(() => artifactNameAndType("file.exe")).toThrow("unsupported_type");
  expect(() => artifactNameAndType("..")).toThrow("invalid_name");
});

test("requires the matching binary signature", () => {
  expect(() => validateArtifactSignature("image/png", Buffer.from("89504e470d0a1a0a", "hex"))).not.toThrow();
  expect(() => validateArtifactSignature("image/png", Buffer.from("GIF89a"))).toThrow("unsupported_type");
  expect(() => validateArtifactSignature("image/webp", Buffer.from("RIFF0000WEBP"))).not.toThrow();
  expect(() => validateArtifactSignature("application/pdf", Buffer.from("%PDF-1.7"))).not.toThrow();
  expect(() => validateArtifactSignature("application/vnd.openxmlformats-officedocument.wordprocessingml.document", Buffer.from("504b0304", "hex"))).not.toThrow();
  expect(() => validateArtifactSignature("model/gltf-binary", Buffer.from("676c544602000000", "hex"))).not.toThrow();
  expect(() => validateArtifactSignature("model/gltf-binary", Buffer.from("676c544601000000", "hex"))).toThrow("unsupported_type");
});

test("sniffs a reply image independently of its filename and gives it a safe suffix", () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  expect(artifactNameAndType("capture", png)).toEqual({ name: "capture.png", mediaType: "image/png" });
  expect(artifactNameAndType("capture.html", png)).toEqual({ name: "capture.html.png", mediaType: "image/png" });
  expect(artifactNameAndType("capture.PNG", png)).toEqual({ name: "capture.PNG", mediaType: "image/png" });
  expect(artifactNameAndType("notes.txt", Buffer.from("plain notes"))).toEqual({ name: "notes.txt", mediaType: "text/plain" });
  expect(() => validateArtifactSignature("image/png", Buffer.from("<svg></svg>"))).toThrow("unsupported_type");
});

test("validates text across chunks and rejects NUL, malformed UTF-8 and a split final code point", async () => {
  async function read(...chunks: Uint8Array[]) {
    const result = [];
    for await (const chunk of validateArtifactText((async function* () { yield* chunks; })())) result.push(chunk);
    return Buffer.concat(result);
  }
  await expect(read(Uint8Array.of(0xe2), Uint8Array.of(0x82, 0xac))).resolves.toEqual(Buffer.from("€"));
  for (const bytes of [Uint8Array.of(0), Uint8Array.of(0xff), Uint8Array.of(0xe2)]) {
    await expect(read(bytes)).rejects.toMatchObject({ code: "unsupported_type" });
  }
});
