import { ARTIFACT_INLINE_MAX_BYTES, type Attachment, isArtifactImage } from "@ownbot/contracts";
import { IconFile } from "@tabler/icons-react";
import { useContext } from "react";
import { artifactContentUrl, artifactPreviewPath } from "../../lib/chat/artifacts";
import { fileSize } from "../../lib/files/preview";
import { useLeaveGuard } from "../account/draft-guard";
import { FilePreview } from "../files/file-preview";
import { OpenFileTabContext } from "./file-tabs-context";

export default function FileChips({ attachments, inlineImages = false }: { attachments?: Attachment[]; inlineImages?: boolean }) {
  const openFile = useContext(OpenFileTabContext);
  const leave = useLeaveGuard();
  if (!attachments?.length) return null;
  return (
    <ul aria-label="Files" className="my-1 flex min-w-0 flex-wrap gap-2">
      {attachments.map(({ artifactId, name, mediaType, sizeBytes }) => {
        const preview = sizeBytes <= ARTIFACT_INLINE_MAX_BYTES;
        const image = preview && isArtifactImage(mediaType);
        const enlarged = image && inlineImages;
        const previewPath = preview ? artifactPreviewPath(artifactId) : undefined;
        const downloadHref = artifactContentUrl(artifactId);
        const className = enlarged
          ? "block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border"
          : "flex max-w-full items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-left text-sm hover:bg-muted";
        const content = enlarged
          ? <img src={artifactContentUrl(artifactId, true)} alt={name} loading="lazy" className="max-h-72 max-w-full object-contain" />
          : <>
              {image ? <img src={artifactContentUrl(artifactId, true)} alt="" loading="lazy" className="size-10 shrink-0 rounded object-cover" />
                : <IconFile size={16} aria-hidden />}
              <span className="truncate">{name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{fileSize(sizeBytes)}</span>
            </>;
        return (
          <li key={artifactId} className="min-w-0 max-w-full">
            {openFile && previewPath && !image ? (
              <button type="button" aria-label={`Preview ${name}`} className={className}
                onClick={() => leave(() => openFile({ artifactId, name, mediaType, sizeBytes, previewPath, downloadHref }))}>
                {content}
              </button>
            ) : (
              <FilePreview file={{ name, sizeBytes, previewPath, downloadHref }}
                {...(enlarged ? { label: `Enlarge ${name}` } : {})} className={className}>
                {content}
              </FilePreview>
            )}
          </li>
        );
      })}
    </ul>
  );
}
