import type { GitLab } from "../gitlabapi";
import type { Response } from "node-fetch";
import fs from "fs/promises";
import path from "path";

/**
 * Azure DevOps long-text fields hold ~1M characters. Base64 inflates binaries by ~33%, so the
 * inline media of one item must stay well below that, leaving room for the text itself.
 */
export const DEFAULT_MAX_INLINE_CHARS = 800_000;

/** Max display width for images without explicit GitLab size attributes. */
const MAX_DISPLAY_WIDTH = 900;

const EXTENSION_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  avi: "video/x-msvideo",
};

export interface MediaEmbedOptions {
  /** Embed videos as base64 `<video>` when they fit the size budget. */
  embedVideos: boolean;
  /** Absolute directory where the original files of this item are saved (skipped when undefined). */
  attachmentsDir?: string;
  /** Path of `attachmentsDir` as shown in the description (relative to the CSV). */
  attachmentsDisplayDir?: string;
  /** Max characters of base64 media inlined in one item. */
  maxInlineChars?: number;
}

export interface MediaEmbedResult {
  markdown: string;
  warnings: string[];
  savedFiles: number;
}

/** Owner of the uploads referenced by an item: its project, or its group for group-level items (epics). */
export interface UploadTarget {
  projectId?: number;
  groupPath?: string;
}

interface UploadRef {
  key: string;
  secret: string;
  fileName: string;
  projectId?: number;
  projectPath?: string;
  groupPath?: string;
  originalUrl: string;
}

interface DownloadedFile {
  payload: Buffer;
  mimeType: string;
  savedDisplayPath?: string;
}

type DownloadOutcome = { ok: true; file: DownloadedFile } | { ok: false; reason: string };

// `/uploads/<secret>/<file>`, optionally prefixed by the instance + project path or `/-/project/<id>`.
const UPLOAD_URL = String.raw`(?:https?:\/\/[^\s)"'<>]+?)?(?:\/-\/project\/\d+)?\/uploads\/[0-9a-f]{16,64}\/[^\s)"'<>?#]+(?:\?[^\s)"'<>]*)?`;
const MARKDOWN_MEDIA_REGEX = new RegExp(
  String.raw`(!?)\[([^\]]*)\]\((${UPLOAD_URL})(?:\s+"[^"]*")?\)(\{[^}\n]*\})?`,
  "gi",
);
const HTML_MEDIA_REGEX = new RegExp(
  String.raw`<(img|video)\b[^>]*?\bsrc=["'](${UPLOAD_URL})["'][^>]*>(?:\s*<\/video>)?`,
  "gi",
);

function getExtension(urlPath: string): string {
  const clean = urlPath.split("?")[0].split("#")[0];
  const ext = clean.split(".").pop();
  return (ext ?? "").toLowerCase();
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeMarkdownText(value: string): string {
  return value.replace(/([\\`*_[\]])/g, "\\$1");
}

function parseUploadRef(rawUrl: string, gitlab: GitLab, defaultTarget: UploadTarget): UploadRef | undefined {
  const match = rawUrl.match(
    /^(?:(https?:\/\/[^/]+)(\/.*?))?(?:\/-\/project\/(\d+))?\/uploads\/([0-9a-f]+)\/([^?#]+)/i,
  );
  if (!match) {
    return undefined;
  }
  const [, origin, pathPrefix, projectIdRaw, secret, fileName] = match;

  if (origin) {
    let instanceOrigin = "";
    try {
      instanceOrigin = new URL(gitlab.instanceUrl).origin.toLowerCase();
    } catch {
      // ignore
    }
    if (instanceOrigin && origin.toLowerCase() !== instanceOrigin) {
      return undefined; // upload hosted elsewhere: leave the link untouched
    }
  }

  let projectId: number | undefined = projectIdRaw ? Number.parseInt(projectIdRaw, 10) : undefined;
  let projectPath: string | undefined;
  let groupPath: string | undefined;
  if (!projectId && origin && pathPrefix) {
    const cleanedPath = pathPrefix.replace(/\/-$/, "").replace(/^\/+|\/+$/g, "");
    let instancePath = "";
    try {
      instancePath = new URL(gitlab.instanceUrl).pathname.replace(/^\/+|\/+$/g, "");
    } catch {
      // ignore
    }
    const ownerPath =
      instancePath && cleanedPath.startsWith(`${instancePath}/`)
        ? cleanedPath.slice(instancePath.length + 1)
        : cleanedPath;
    if (ownerPath.startsWith("groups/")) {
      groupPath = ownerPath.slice("groups/".length) || undefined;
    } else {
      projectPath = ownerPath || undefined;
    }
  }
  if (!projectId && !projectPath && !groupPath) {
    projectId = defaultTarget.projectId;
    groupPath = defaultTarget.groupPath;
  }
  if (!projectId && !projectPath && !groupPath) {
    return undefined; // no owner to download from: leave the link untouched
  }

  return {
    key: `${projectId ?? projectPath ?? `group:${groupPath}`}/${secret}/${fileName}`,
    secret,
    fileName,
    projectId,
    projectPath,
    groupPath,
    originalUrl: rawUrl,
  };
}

function sniffMimeType(payload: Buffer): string | undefined {
  if (payload.length >= 8 && payload.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
    return "image/png";
  }
  if (payload.length >= 3 && payload[0] === 0xff && payload[1] === 0xd8 && payload[2] === 0xff) {
    return "image/jpeg";
  }
  const head6 = payload.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return "image/gif";
  }
  if (payload.length >= 12 && payload.subarray(0, 4).toString("ascii") === "RIFF") {
    const kind = payload.subarray(8, 12).toString("ascii");
    if (kind === "WEBP") {
      return "image/webp";
    }
    if (kind === "AVI ") {
      return "video/x-msvideo";
    }
  }
  if (payload.length >= 2 && payload.subarray(0, 2).toString("ascii") === "BM") {
    return "image/bmp";
  }
  if (payload.length >= 12 && payload.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = payload.subarray(8, 12).toString("ascii");
    return brand.startsWith("qt") ? "video/quicktime" : "video/mp4";
  }
  if (payload.length >= 4 && payload.subarray(0, 4).toString("hex") === "1a45dfa3") {
    return "video/webm";
  }
  const textHead = payload.subarray(0, 300).toString("utf8").trimStart().toLowerCase();
  if (textHead.startsWith("<svg") || (textHead.startsWith("<?xml") && textHead.includes("<svg"))) {
    return "image/svg+xml";
  }
  return undefined;
}

function resolveMimeType(payload: Buffer, headerMime: string, fileName: string): string {
  const sniffed = sniffMimeType(payload);
  if (sniffed) {
    return sniffed;
  }
  const header = headerMime.toLowerCase();
  if (header && header !== "application/octet-stream" && header !== "binary/octet-stream") {
    return header;
  }
  return EXTENSION_MIME[getExtension(fileName)] ?? "application/octet-stream";
}

function isHtmlPayload(mimeType: string, payload: Buffer): boolean {
  if (mimeType.toLowerCase().startsWith("text/html")) {
    return true;
  }
  const head = payload.subarray(0, 600).toString("utf8").toLowerCase();
  return head.includes("<!doctype html") || head.includes("<html");
}

function getImageDimensions(payload: Buffer, mimeType: string): { width: number; height: number } | undefined {
  const mime = mimeType.toLowerCase();

  if (mime === "image/png" && payload.length >= 24) {
    const pngSignature = "89504e470d0a1a0a";
    if (payload.subarray(0, 8).toString("hex") === pngSignature) {
      const width = payload.readUInt32BE(16);
      const height = payload.readUInt32BE(20);
      if (width > 0 && height > 0) {
        return { width, height };
      }
    }
  }

  if (
    (mime === "image/jpeg" || mime === "image/jpg") &&
    payload.length > 4 &&
    payload[0] === 0xff &&
    payload[1] === 0xd8
  ) {
    let offset = 2;
    while (offset + 9 < payload.length) {
      if (payload[offset] !== 0xff) {
        break;
      }

      const marker = payload[offset + 1];
      const size = payload.readUInt16BE(offset + 2);
      const isSOFMarker =
        marker === 0xc0 ||
        marker === 0xc1 ||
        marker === 0xc2 ||
        marker === 0xc3 ||
        marker === 0xc5 ||
        marker === 0xc6 ||
        marker === 0xc7 ||
        marker === 0xc9 ||
        marker === 0xca ||
        marker === 0xcb ||
        marker === 0xcd ||
        marker === 0xce ||
        marker === 0xcf;

      if (isSOFMarker && offset + 8 < payload.length) {
        const height = payload.readUInt16BE(offset + 5);
        const width = payload.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }

      if (size < 2) {
        break;
      }
      offset += 2 + size;
    }
  }

  if (mime === "image/gif" && payload.length >= 10) {
    const header = payload.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") {
      const width = payload.readUInt16LE(6);
      const height = payload.readUInt16LE(8);
      if (width > 0 && height > 0) {
        return { width, height };
      }
    }
  }

  if (mime === "image/bmp" && payload.length >= 26 && payload.subarray(0, 2).toString("ascii") === "BM") {
    const width = Math.abs(payload.readInt32LE(18));
    const height = Math.abs(payload.readInt32LE(22));
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }

  if (mime === "image/webp" && payload.length >= 30 && payload.subarray(0, 4).toString("ascii") === "RIFF") {
    const webp = payload.subarray(8, 12).toString("ascii");
    if (webp === "WEBP") {
      const chunk = payload.subarray(12, 16).toString("ascii");

      if (chunk === "VP8X" && payload.length >= 30) {
        const widthMinusOne = payload.readUIntLE(24, 3);
        const heightMinusOne = payload.readUIntLE(27, 3);
        return { width: widthMinusOne + 1, height: heightMinusOne + 1 };
      }

      if (chunk === "VP8 " && payload.length >= 30) {
        const width = payload.readUInt16LE(26) & 0x3fff;
        const height = payload.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }

      if (chunk === "VP8L" && payload.length >= 25) {
        const b0 = payload[21];
        const b1 = payload[22];
        const b2 = payload[23];
        const b3 = payload[24];
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
    }
  }

  return undefined;
}

async function readResponse(response: Response, fileName: string): Promise<DownloadOutcome> {
  if (!response.ok) {
    return { ok: false, reason: `HTTP ${response.status}` };
  }
  const payload = Buffer.from(await response.arrayBuffer());
  if (payload.length <= 0) {
    return { ok: false, reason: "empty response" };
  }
  const headerMime = response.headers.get("content-type")?.split(";")[0].trim() || "";
  if (isHtmlPayload(headerMime, payload)) {
    return { ok: false, reason: "got an HTML page (login/redirect) instead of the file" };
  }
  return { ok: true, file: { payload, mimeType: resolveMimeType(payload, headerMime, fileName) } };
}

class UploadDownloader {
  private projectIds = new Map<string, number>();
  private files = new Map<string, Promise<DownloadOutcome>>();

  constructor(
    private gitlab: GitLab,
    private options: MediaEmbedOptions,
  ) {}

  public download(ref: UploadRef): Promise<DownloadOutcome> {
    let pending = this.files.get(ref.key);
    if (!pending) {
      pending = this.downloadUncached(ref);
      this.files.set(ref.key, pending);
    }
    return pending;
  }

  private async resolveProjectId(ref: UploadRef): Promise<number | undefined> {
    if (ref.projectId) {
      return ref.projectId;
    }
    if (!ref.projectPath) {
      return undefined;
    }
    const cached = this.projectIds.get(ref.projectPath);
    if (cached) {
      return cached;
    }
    const project = await this.gitlab.getProjectByPath(ref.projectPath);
    this.projectIds.set(ref.projectPath, project.id);
    return project.id;
  }

  private async downloadUncached(ref: UploadRef): Promise<DownloadOutcome> {
    const attempts: string[] = [];
    const tryFetch = async (label: string, fetcher: () => Promise<Response>): Promise<DownloadOutcome> => {
      try {
        const outcome = await readResponse(await fetcher(), ref.fileName);
        if (!outcome.ok) {
          attempts.push(`${label}: ${outcome.reason}`);
        }
        return outcome;
      } catch (error) {
        const outcome: DownloadOutcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
        attempts.push(`${label}: ${outcome.reason}`);
        return outcome;
      }
    };

    let projectId: number | undefined;
    try {
      projectId = await this.resolveProjectId(ref);
    } catch (error) {
      attempts.push(`project lookup: ${error instanceof Error ? error.message : String(error)}`);
    }

    let outcome: DownloadOutcome = { ok: false, reason: "no download strategy available" };
    if (!projectId && ref.groupPath) {
      const groupPath = ref.groupPath;
      // 1) REST API for group uploads; 2) web route of the group.
      outcome = await tryFetch("API", () => this.gitlab.fetchGroupUpload(groupPath, `${ref.secret}/${ref.fileName}`));
      if (!outcome.ok) {
        outcome = await tryFetch("web", () =>
          this.gitlab.fetchRaw(
            `${this.gitlab.instanceUrl}/groups/${groupPath}/-/uploads/${ref.secret}/${ref.fileName}`,
          ),
        );
      }
    }
    if (projectId) {
      // 1) REST API (GitLab >= 17.4, Guest role): works with the PRIVATE-TOKEN header on private projects.
      outcome = await tryFetch("API", () =>
        this.gitlab.fetchProjectUpload(projectId as number, `${ref.secret}/${ref.fileName}`),
      );
      // 2) Web route by project id (public projects / older instances).
      if (!outcome.ok) {
        outcome = await tryFetch("web", () =>
          this.gitlab.fetchRaw(
            `${this.gitlab.instanceUrl}/-/project/${projectId}/uploads/${ref.secret}/${ref.fileName}`,
          ),
        );
      }
    }
    // 3) The original absolute URL, if there was one.
    if (!outcome.ok && /^https?:\/\//i.test(ref.originalUrl)) {
      outcome = await tryFetch("url", () => this.gitlab.fetchRaw(ref.originalUrl));
    }

    if (!outcome.ok) {
      return { ok: false, reason: attempts.join("; ") || outcome.reason };
    }

    if (this.options.attachmentsDir) {
      const safeName = Array.from(safeDecode(ref.fileName))
        .map((char) => (char.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(char) ? "_" : char))
        .join("");
      const storedName = `${ref.secret.slice(0, 8)}_${safeName}`;
      try {
        await fs.mkdir(this.options.attachmentsDir, { recursive: true });
        await fs.writeFile(path.join(this.options.attachmentsDir, storedName), outcome.file.payload);
        const displayDir = this.options.attachmentsDisplayDir ?? this.options.attachmentsDir;
        outcome.file.savedDisplayPath = `${displayDir}/${storedName}`;
      } catch {
        // Saving the copy is best effort; embedding can still succeed.
      }
    }
    return outcome;
  }
}

function parseSizeAttributes(attrs: string | undefined): { width?: number; height?: number } {
  if (!attrs) {
    return {};
  }
  const width = attrs.match(/width\s*=\s*["']?(\d+)/i)?.[1];
  const height = attrs.match(/height\s*=\s*["']?(\d+)/i)?.[1];
  return {
    width: width ? Number.parseInt(width, 10) : undefined,
    height: height ? Number.parseInt(height, 10) : undefined,
  };
}

function displaySize(
  explicit: { width?: number; height?: number },
  natural: { width: number; height: number } | undefined,
): string {
  if (explicit.width || explicit.height) {
    return `${explicit.width ? ` width="${explicit.width}"` : ""}${explicit.height ? ` height="${explicit.height}"` : ""}`;
  }
  if (!natural) {
    return "";
  }
  if (natural.width <= MAX_DISPLAY_WIDTH) {
    return ` width="${natural.width}" height="${natural.height}"`;
  }
  const height = Math.round((natural.height * MAX_DISPLAY_WIDTH) / natural.width);
  return ` width="${MAX_DISPLAY_WIDTH}" height="${height}"`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

interface MediaOccurrence {
  match: string;
  label: string;
  url: string;
  sizeAttrs?: string;
  isImageSyntax: boolean;
}

function collectOccurrences(markdown: string): MediaOccurrence[] {
  const occurrences: MediaOccurrence[] = [];
  for (const m of markdown.matchAll(MARKDOWN_MEDIA_REGEX)) {
    occurrences.push({ match: m[0], label: m[2] || "", url: m[3], sizeAttrs: m[4], isImageSyntax: m[1] === "!" });
  }
  for (const m of markdown.matchAll(HTML_MEDIA_REGEX)) {
    const alt = m[0].match(/\balt=["']([^"']*)["']/i)?.[1] ?? "";
    occurrences.push({ match: m[0], label: alt, url: m[2], sizeAttrs: m[0], isImageSyntax: true });
  }
  return occurrences;
}

/**
 * Replaces every GitLab upload referenced by the description with the actual file content:
 * images (incl. GIFs) become base64 `<img>` tags, videos base64 `<video>` tags (optional).
 * Files that cannot be inlined because of the Azure field size limit, and non-media files,
 * are saved next to the CSV and referenced by name instead of a GitLab link that would not
 * work outside the instance.
 */
export async function embedIssueMediaInMarkdown(
  markdownContent: string,
  gitlab: GitLab,
  target: UploadTarget,
  options: MediaEmbedOptions,
): Promise<MediaEmbedResult> {
  const markdown = markdownContent || "";
  const warnings: string[] = [];
  const maxInlineChars = options.maxInlineChars ?? DEFAULT_MAX_INLINE_CHARS;
  const downloader = new UploadDownloader(gitlab, options);

  // Download everything first (sequentially, deduplicated), then replace synchronously in document order.
  const occurrences = collectOccurrences(markdown);
  const outcomes = new Map<string, { ref: UploadRef; outcome: DownloadOutcome }>();
  for (const occurrence of occurrences) {
    if (outcomes.has(occurrence.url)) {
      continue;
    }
    const ref = parseUploadRef(occurrence.url, gitlab, target);
    if (!ref) {
      continue;
    }
    outcomes.set(occurrence.url, { ref, outcome: await downloader.download(ref) });
  }

  let inlineChars = 0;
  let savedFiles = 0;
  const countedSaves = new Set<string>();

  const render = (occurrence: MediaOccurrence): string => {
    const entry = outcomes.get(occurrence.url);
    if (!entry) {
      return occurrence.match;
    }
    const { ref, outcome } = entry;
    const fileName = safeDecode(ref.fileName);
    const label = occurrence.label.trim() || fileName;

    if (!outcome.ok) {
      warnings.push(`Attachment "${fileName}" could not be downloaded (${outcome.reason})`);
      return `📎 **${escapeMarkdownText(label)}** _(attachment unavailable: ${escapeMarkdownText(fileName)})_`;
    }

    const file = outcome.file;
    if (file.savedDisplayPath && !countedSaves.has(ref.key)) {
      countedSaves.add(ref.key);
      savedFiles++;
    }
    const exportedNote = (reason: string) =>
      `📎 **${escapeMarkdownText(label)}** _(${reason}${
        file.savedDisplayPath ? `, file exported as \`${file.savedDisplayPath}\`` : ""
      })_`;

    const isImage = file.mimeType.startsWith("image/");
    const isVideo = file.mimeType.startsWith("video/");
    const dataUrlLength = `data:${file.mimeType};base64,`.length + Math.ceil(file.payload.length / 3) * 4;
    const fitsBudget = inlineChars + dataUrlLength <= maxInlineChars;

    if (isImage || isVideo) {
      if (isVideo && !options.embedVideos) {
        return exportedNote(`video ${formatBytes(file.payload.length)}, not embedded`);
      }
      if (!fitsBudget) {
        warnings.push(
          `${isVideo ? "Video" : "Image"} "${fileName}" (${formatBytes(file.payload.length)}) exceeds the Azure field size budget: not embedded${
            file.savedDisplayPath ? `, saved as ${file.savedDisplayPath}` : ""
          }`,
        );
        return exportedNote(`${formatBytes(file.payload.length)}, too large to embed in Azure`);
      }
      inlineChars += dataUrlLength;
      const dataUrl = `data:${file.mimeType};base64,${file.payload.toString("base64")}`;
      const size = displaySize(
        parseSizeAttributes(occurrence.sizeAttrs),
        isImage ? getImageDimensions(file.payload, file.mimeType) : undefined,
      );
      if (isVideo) {
        return `<video controls${size} src="${dataUrl}">${escapeHtmlAttr(label)}</video>`;
      }
      return `<img alt="${escapeHtmlAttr(label)}" src="${dataUrl}"${size} />`;
    }

    // Non-media attachment (pptx, zip, logs...): a GitLab link would not work in Azure.
    return exportedNote(`attachment ${formatBytes(file.payload.length)}`);
  };

  const byMatch = (regexMatch: string, build: () => MediaOccurrence | undefined) => {
    const occurrence = build();
    return occurrence ? render(occurrence) : regexMatch;
  };

  let updated = markdown.replace(
    MARKDOWN_MEDIA_REGEX,
    (full, bang: string, label: string, url: string, attrs?: string) =>
      byMatch(full, () => ({ match: full, label: label || "", url, sizeAttrs: attrs, isImageSyntax: bang === "!" })),
  );
  updated = updated.replace(HTML_MEDIA_REGEX, (full, _tag: string, url: string) =>
    byMatch(full, () => ({
      match: full,
      label: full.match(/\balt=["']([^"']*)["']/i)?.[1] ?? "",
      url,
      sizeAttrs: full,
      isImageSyntax: true,
    })),
  );

  return { markdown: updated, warnings, savedFiles };
}
