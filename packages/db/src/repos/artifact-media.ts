import { artifactMediaTypeForName, type Attachment } from "@ownbot/contracts";

export class ArtifactError extends Error {
  constructor(readonly code: "not_found" | "too_large" | "too_many_files" | "unsupported_type" | "invalid_name" | "storage_unavailable" | "insufficient_space") {
    super(code);
    this.name = "ArtifactError";
  }
}

type MediaType = Attachment["mediaType"];
export function artifactName(input: string): string {
  const cleaned = input.normalize("NFC").replace(/[\p{Cc}/\\]/gu, "").trim();
  const name = [...cleaned].slice(0, 255).join("");
  if (!name || name === "." || name === "..") throw new ArtifactError("invalid_name");
  return name;
}

export function artifactNameAndType(input: string, head?: Uint8Array): { name: string; mediaType: MediaType } {
  let name = artifactName(input);
  const declared = artifactMediaTypeForName(name);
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
    case "image/avif":
    case "image/webp": return sniffArtifactImage(bytes) === mediaType;
    case "audio/wav": return at("RIFF") && at("WAVE", 8);
    case "audio/ogg": return at("OggS");
    case "audio/mpeg": return at("ID3") || (bytes.length >= 4 && bytes[0] === 255 && (bytes[1]! & 0xe6) === 0xe2);
    case "audio/aac": return bytes.length >= 7 && bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0
      && ((bytes[2]! >> 2) & 0xf) < 13;
    case "audio/webm":
    case "video/webm": return hasWebmHeader(bytes);
    case "audio/mp4":
    case "video/mp4": return at("ftyp", 4) && bytes.length >= 12 && bytes.readUInt32BE(0) >= 16 && sniffArtifactImage(bytes) !== "image/avif";
    // Binary glTF 2.0: the "glTF" magic, then a little-endian version 2.
    case "model/gltf-binary": return at("glTF") && bytes.length >= 8 && bytes.readUInt32LE(4) === 2;
    case "application/octet-stream": return true;
    case "application/pdf": return at("%PDF-");
    case "application/vnd.ms-excel": return at("d0cf11e0a1b11ae1", 0, "hex");
    default: return at("504b0304", 0, "hex") || (mediaType === "application/zip" && at("504b0506", 0, "hex"));
  }
}

function hasWebmHeader(bytes: Buffer): boolean {
  if (!signatureMatcher(bytes)("1a45dfa3", 0, "hex")) return false;
  let offset = 4;
  // EBML element sizes use a leading marker bit followed by a variable-width integer.
  function readSize() {
    const first = bytes[offset++];
    if (!first) return;
    const width = Math.clz32(first) - 23;
    if (width > 4 || offset + width - 1 > bytes.length) return;
    let size = first & (0xff >>> width);
    for (let index = 1; index < width; index++) size = size * 256 + bytes[offset++]!;
    return size;
  }
  const headerSize = readSize();
  if (headerSize === undefined) return false;
  const end = Math.min(offset + headerSize, bytes.length);
  while (offset < end) {
    const idOffset = offset;
    if (readSize() === undefined) return false;
    const isDocType = offset === idOffset + 2 && bytes.readUInt16BE(idOffset) === 0x4282;
    const length = readSize();
    if (length === undefined || offset + length > end) return false;
    if (isDocType) return length === 4 && bytes.toString("ascii", offset, offset + length) === "webm";
    offset += length;
  }
  return false;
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
  const bytes = Buffer.from(head);
  if (bytes.length >= 16 && at("ftyp", 4)) {
    const end = Math.min(bytes.length, bytes.readUInt32BE(0));
    if (end >= 16 && (at("avif", 8) || at("avis", 8))) return "image/avif";
    for (let offset = 16; offset + 4 <= end; offset += 4) {
      if (at("avif", offset) || at("avis", offset)) return "image/avif";
    }
  }
  return undefined;
}
