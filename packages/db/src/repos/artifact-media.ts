import type { Attachment } from "@ownbot/contracts";

export class ArtifactError extends Error {
  constructor(readonly code: "not_found" | "too_large" | "too_many_files" | "unsupported_type" | "invalid_name" | "storage_unavailable") {
    super(code);
    this.name = "ArtifactError";
  }
}

type MediaType = Attachment["mediaType"];
const MIME_BY_EXTENSION: Readonly<Record<string, MediaType>> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  html: "text/html", htm: "text/html", json: "application/json", zip: "application/zip",
  py: "text/plain", ts: "text/plain", js: "text/plain", sh: "text/plain", sql: "text/plain",
  svg: "text/plain", tsv: "text/plain",
  yaml: "text/plain", yml: "text/plain", xml: "text/plain", log: "text/plain", toml: "text/plain", ini: "text/plain",
};

export function artifactNameAndType(input: string, head?: Uint8Array): { name: string; mediaType: MediaType } {
  const cleaned = input.normalize("NFC").replace(/[\p{Cc}/\\]/gu, "").trim();
  let name = [...cleaned].slice(0, 255).join("");
  if (!name || name === "." || name === "..") throw new ArtifactError("invalid_name");
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  const declared = extension && Object.hasOwn(MIME_BY_EXTENSION, extension) ? MIME_BY_EXTENSION[extension] : undefined;
  const image = head && sniffArtifactImage(head);
  if (image && image !== declared) {
    const suffix = image === "image/jpeg" ? ".jpg" : `.${image.slice("image/".length)}`;
    name = [...name].slice(0, 255 - suffix.length).join("") + suffix;
  }
  const mediaType = image ?? declared;
  if (!mediaType) throw new ArtifactError("unsupported_type");
  return { name, mediaType };
}

export function isArtifactText(mediaType: MediaType): boolean {
  return mediaType.startsWith("text/") || mediaType === "application/json";
}

export async function* validateArtifactText(bytes: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const decode = (chunk?: Uint8Array) => {
    if (chunk?.includes(0)) throw new ArtifactError("unsupported_type");
    try {
      decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new ArtifactError("unsupported_type");
    }
  };
  for await (const chunk of bytes) {
    decode(chunk);
    yield chunk;
  }
  decode();
}

export function validateArtifactSignature(mediaType: MediaType, head: Uint8Array): void {
  if (!matchesArtifactSignature(mediaType, head)) throw new ArtifactError("unsupported_type");
}

export function matchesArtifactSignature(mediaType: MediaType, head: Uint8Array): boolean {
  if (isArtifactText(mediaType)) return true;
  const bytes = Buffer.from(head);
  const at = signatureMatcher(bytes);
  switch (mediaType) {
    case "image/png":
    case "image/jpeg":
    case "image/gif":
    case "image/webp": return sniffArtifactImage(bytes) === mediaType;
    case "audio/wav": return at("RIFF") && at("WAVE", 8);
    case "audio/ogg": return at("OggS");
    case "audio/mpeg": return at("ID3") || (bytes.length >= 4 && bytes[0] === 255 && (bytes[1]! & 0xe6) === 0xe2);
    case "audio/mp4":
    case "video/mp4": return at("ftyp", 4) && bytes.length >= 12 && bytes.readUInt32BE(0) >= 16;
    case "application/pdf": return at("%PDF-");
    case "application/vnd.ms-excel": return at("d0cf11e0a1b11ae1", 0, "hex");
    default: return at("504b0304", 0, "hex") || (mediaType === "application/zip" && at("504b0506", 0, "hex"));
  }
}

function signatureMatcher(bytes: Buffer) {
  return (value: string, offset = 0, encoding: BufferEncoding = "ascii") => {
    const signature = Buffer.from(value, encoding);
    return bytes.subarray(offset, offset + signature.length).equals(signature);
  };
}

function sniffArtifactImage(head: Uint8Array): MediaType | undefined {
  const at = signatureMatcher(Buffer.from(head));
  if (at("89504e470d0a1a0a", 0, "hex")) return "image/png";
  if (at("ffd8ff", 0, "hex")) return "image/jpeg";
  if (at("GIF87a") || at("GIF89a")) return "image/gif";
  if (at("RIFF") && at("WEBP", 8)) return "image/webp";
  return undefined;
}
