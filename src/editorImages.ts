const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|heic|heif|tiff?)$/i;
const displayToMarkdown = new Map<string, string>();

type TauriInternals = {
  convertFileSrc?: (path: string, protocol?: string) => string;
};

export function isImagePath(path: string) {
  return IMAGE_FILE.test(path.split(/[/\\]/).pop() ?? "");
}

export function markdownImage(label: string, markdownPath: string) {
  const alt = label.replace(/\.[^.]+$/, "").replace(/[\[\]\r\n]/g, " ").trim() || "image";
  return `![${alt}](${markdownPath})`;
}

export function restoreImageMarkdown(markdown: string) {
  let next = markdown;
  for (const [display, source] of displayToMarkdown) {
    if (next.includes(display)) next = next.split(display).join(source);
  }
  return next;
}

function isSpecialUrl(src: string) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src);
}

export function resolveNoteAsset(projectPath: string, noteRelativePath: string, src: string) {
  if (!src || isSpecialUrl(src)) return null;
  let decoded = src;
  try {
    decoded = decodeURI(src);
  } catch {
    decoded = src;
  }
  const noteDir = noteRelativePath.replace(/\\/g, "/").split("/").slice(0, -1).filter(Boolean);
  const parts = [...noteDir];
  for (const segment of decoded.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return `${projectPath.replace(/[\\/]+$/, "")}/${parts.join("/")}`;
}

function imageReference(raw: string) {
  let value = raw.replace(/[\u200b\u200c\u200d\ufeff]/g, "").trim();
  if (value.startsWith("(") && value.endsWith(")")) value = value.slice(1, -1).trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
  const titled = value.match(/^(\S+)\s+(?:"[^"]*"|'[^']*')$/);
  return titled?.[1] ?? value;
}

function imageSource(img: HTMLImageElement) {
  const fromHtml = htmlImageSource(img);
  if (fromHtml && !isSpecialUrl(fromHtml)) return fromHtml;
  const node = img.closest("[data-type='img']") ?? img.parentElement;
  const marked = imageReference(node?.querySelector(":scope > .vditor-ir__marker--link")?.textContent ?? "");
  if (marked && !isSpecialUrl(marked)) return marked;
  const stored = img.getAttribute("data-hs-path");
  if (stored) return stored;
  const src = imageReference(img.getAttribute("src") ?? "");
  return src && !isSpecialUrl(src) ? src : "";
}

function setImageMissing(img: HTMLImageElement, missing: boolean) {
  img.classList.toggle("hs-image-missing", missing);
}

/** WebKit paints its broken-image icon on the failing frame, so an image stays hidden until it decodes. */
function setImageLoaded(img: HTMLImageElement, loaded: boolean) {
  img.classList.toggle("hs-image-loaded", loaded);
}

function syncImageAvailability(img: HTMLImageElement) {
  if (!img.getAttribute("src")) {
    setImageLoaded(img, false);
    setImageMissing(img, true);
    return;
  }
  if (!img.complete) return;
  setImageLoaded(img, img.naturalWidth > 0);
  setImageMissing(img, img.naturalWidth === 0);
}

function bindEditorImage(img: HTMLImageElement) {
  if (img.dataset.hsWatch === "1") return;
  img.dataset.hsWatch = "1";
  img.addEventListener("load", () => {
    setImageLoaded(img, img.naturalWidth > 0);
    setImageMissing(img, img.naturalWidth === 0);
  });
  img.addEventListener("error", () => {
    queueMicrotask(() => {
      if (!img.getAttribute("src") || (img.complete && img.naturalWidth === 0)) setImageMissing(img, true);
    });
  });
}

export function rewriteEditorImages(root: HTMLElement, projectPath: string | null, noteRelativePath: string) {
  const convertFileSrc = (window as Window & { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__?.convertFileSrc;
  for (const img of root.querySelectorAll<HTMLImageElement>(".vditor-reset img")) {
    bindEditorImage(img);
    const source = imageSource(img);
    const absolute = projectPath && convertFileSrc && source
      ? resolveNoteAsset(projectPath, noteRelativePath, source)
      : null;
    if (!absolute || !convertFileSrc) {
      syncImageAvailability(img);
      continue;
    }
    let display = "";
    try {
      display = convertFileSrc(absolute);
    } catch {
      syncImageAvailability(img);
      continue;
    }
    if (!display || img.getAttribute("src") === display) {
      syncImageAvailability(img);
      continue;
    }
    displayToMarkdown.set(display, source);
    img.setAttribute("data-hs-path", source);
    setImageLoaded(img, false);
    setImageMissing(img, false);
    img.setAttribute("src", display);
  }
  syncEditorImageSizes(root);
  if (imageDebugArmed()) logEditorImages("rewrite", { dom: describeEditorImages(root) });
}

const MARKDOWN_IMAGE = /!\[[^\]\n]*]\([^)\n]*\)/g;

function clip(value: string, max = 180) {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function describeMarkdownImages(markdown: string) {
  return markdown.match(MARKDOWN_IMAGE) ?? [];
}

export function describeEditorImages(root: ParentNode) {
  return [...root.querySelectorAll<HTMLImageElement>("img")].map((img, index) => {
    const node = img.closest<HTMLElement>("[data-type='img']");
    const markers = node
      ? [...node.querySelectorAll<HTMLElement>(":scope > .vditor-ir__marker")].map((item) => item.textContent ?? "")
      : [];
    return {
      index,
      inImageNode: Boolean(node),
      expand: Boolean(node?.classList.contains("vditor-ir__node--expand")),
      missing: img.classList.contains("hs-image-missing"),
      loaded: img.classList.contains("hs-image-loaded"),
      markers: markers.join(""),
      link: clip(node?.querySelector(":scope > .vditor-ir__marker--link")?.textContent ?? "", 160),
      alt: img.alt,
      src: clip(img.getAttribute("src") ?? "", 180),
      path: clip(img.getAttribute("data-hs-path") ?? "", 180),
      html: clip(node?.outerHTML ?? img.outerHTML, 360),
    };
  });
}

export function selectionTouchesImage(root: HTMLElement, range: Range) {
  const from = (node: Node) => (node instanceof Element ? node : node.parentElement);
  const start = from(range.startContainer);
  const end = from(range.endContainer);
  if (start?.closest("[data-type='img'], img") && root.contains(start)) return true;
  if (end?.closest("[data-type='img'], img") && root.contains(end)) return true;
  if (range.collapsed) return false;
  try {
    return Boolean(range.cloneContents().querySelector("[data-type='img'], img"));
  } catch {
    return false;
  }
}

export function describeSelection(range: Range) {
  try {
    const holder = document.createElement("div");
    holder.append(range.cloneContents());
    const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const block = start?.closest("[data-block], p, li, blockquote, h1, h2, h3, h4, h5, h6");
    return {
      collapsed: range.collapsed,
      text: clip(range.toString(), 240),
      html: clip(holder.innerHTML, 400),
      includesImg: Boolean(holder.querySelector("img")),
      block: clip(block?.outerHTML ?? "", 500),
    };
  } catch {
    return { collapsed: range.collapsed, text: "", html: "", includesImg: false, block: "" };
  }
}

let imageDebugUntil = 0;

export function armImageDebug() {
  imageDebugUntil = performance.now() + 2500;
}

export function imageDebugArmed() {
  return performance.now() < imageDebugUntil;
}

export function logEditorImages(phase: string, detail: Record<string, unknown>) {
  const dom = Array.isArray(detail.dom)
    ? detail.dom as { inImageNode?: boolean; link?: string }[]
    : [];
  const leftover = dom.filter((item) => !item.inImageNode || !item.link);
  console.log(`[hs-image] ${phase}`, leftover.length ? { ...detail, leftover } : detail);
}

/** Older notes kept the size in a comment. Lute drops width and height from Markdown images. */
const IMAGE_SIZE_COMMENT = /^<!--hs (\d{1,5})x(\d{1,5})( free)?-->$/;
const IMAGE_SIZE_MIN = 1;
const IMAGE_SIZE_MAX = 8192;

export type EditorImageSize = {
  width: number;
  height: number;
  locked: boolean;
};

export function readImageSizeComment(text: string): EditorImageSize | null {
  const match = text.replace(/[\u200b\u200c\u200d\ufeff]/g, "").trim().match(IMAGE_SIZE_COMMENT);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width < IMAGE_SIZE_MIN || height < IMAGE_SIZE_MIN || width > IMAGE_SIZE_MAX || height > IMAGE_SIZE_MAX) return null;
  return { width, height, locked: match[3] !== " free" };
}

function imageSizeComment(size: EditorImageSize) {
  return `<!--hs ${size.width}x${size.height}${size.locked ? "" : " free"}-->`;
}

function imageNodeOf(img: HTMLImageElement) {
  const node = img.closest<HTMLElement>("[data-type='img']");
  return node instanceof HTMLElement ? node : null;
}

function sizeAnchor(img: HTMLImageElement) {
  return imageNodeOf(img) ?? img;
}

function sizeCommentElement(anchor: HTMLElement) {
  const next = anchor.nextElementSibling;
  if (!(next instanceof HTMLElement) || next.getAttribute("data-type") !== "html-inline") return null;
  return readImageSizeComment(next.textContent ?? "") ? next : null;
}

export function readStoredImageSize(img: HTMLImageElement) {
  const block = htmlImageBlockOf(img);
  const parsed = block ? parseHtmlImage(htmlImageCode(block)?.textContent ?? "") : null;
  if (parsed?.size) return parsed.size;
  const comment = sizeCommentElement(sizeAnchor(img));
  return comment ? readImageSizeComment(comment.textContent ?? "") : null;
}

function paintImageSize(img: HTMLImageElement, size: EditorImageSize) {
  img.dataset.hsSized = "1";
  img.style.width = `${size.width}px`;
  img.style.maxWidth = "100%";
  if (size.locked) {
    img.style.height = "auto";
    img.style.removeProperty("object-fit");
    return;
  }
  img.style.height = `${size.height}px`;
  img.style.objectFit = "fill";
}

function clearPaintedSize(img: HTMLImageElement) {
  delete img.dataset.hsSized;
  img.style.removeProperty("width");
  img.style.removeProperty("height");
  img.style.removeProperty("max-width");
  img.style.removeProperty("object-fit");
}

export function syncEditorImageSizes(root: ParentNode) {
  const sized = new Set<HTMLImageElement>();
  for (const block of root.querySelectorAll<HTMLElement>("[data-type='html-block']")) {
    const parsed = parseHtmlImage(htmlImageCode(block)?.textContent ?? "");
    block.classList.toggle("hs-html-image", Boolean(parsed));
    if (!parsed?.size) continue;
    const img = htmlImagePreview(block);
    if (!img) continue;
    paintImageSize(img, parsed.size);
    sized.add(img);
  }
  for (const node of root.querySelectorAll<HTMLElement>("[data-type='html-inline']")) {
    const size = readImageSizeComment(node.textContent ?? "");
    node.classList.toggle("hs-image-size", Boolean(size));
    if (!size) continue;
    node.setAttribute("contenteditable", "false");
    node.setAttribute("aria-hidden", "true");
    const previous = node.previousElementSibling;
    const img = previous instanceof HTMLImageElement
      ? previous
      : previous instanceof HTMLElement && previous.getAttribute("data-type") === "img"
        ? previous.querySelector<HTMLImageElement>(":scope > img")
        : null;
    if (!img || sized.has(img)) continue;
    paintImageSize(img, size);
    sized.add(img);
  }
  for (const img of root.querySelectorAll<HTMLImageElement>("img[data-hs-sized]")) {
    if (!sized.has(img)) clearPaintedSize(img);
  }
}

function escapeAttr(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unescapeAttr(value: string) {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function attrValue(source: string, name: string) {
  const match = source.match(new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
    "i",
  ));
  if (!match) return null;
  return unescapeAttr(match[1] ?? match[2] ?? match[3] ?? "");
}

type HtmlImageTag = {
  src: string;
  alt: string;
  size: EditorImageSize | null;
};

function parseHtmlImage(raw: string): HtmlImageTag | null {
  const text = raw.replace(/[\u200b\u200c\u200d\ufeff]/g, "").trim();
  const match = text.match(/^<img\b([^>]*)\/?>$/i);
  if (!match) return null;
  const attrs = match[1];
  const src = attrValue(attrs, "src");
  if (src == null || !src) return null;
  const width = readDimension(attrValue(attrs, "width") ?? "");
  const height = readDimension(attrValue(attrs, "height") ?? "");
  const free = /\bdata-hs-free\s*=\s*(?:"1"|'1'|1)(?=\s|\/?>|$)/i.test(text);
  return {
    src,
    alt: (attrValue(attrs, "alt") ?? "").replace(/[\r\n]/g, " "),
    size: width != null && height != null ? { width, height, locked: !free } : null,
  };
}

function htmlImageCode(block: HTMLElement) {
  const code = block.querySelector(":scope > pre.vditor-ir__marker--pre code, :scope > pre code");
  return code instanceof HTMLElement ? code : null;
}

function htmlImagePreview(block: HTMLElement) {
  const img = block.querySelector(":scope > pre.vditor-ir__preview img, :scope > .vditor-ir__preview img");
  return img instanceof HTMLImageElement ? img : null;
}

function htmlImageBlockOf(img: HTMLImageElement) {
  const block = img.closest<HTMLElement>("[data-type='html-block']");
  if (!block || !parseHtmlImage(htmlImageCode(block)?.textContent ?? "")) return null;
  return block;
}

function htmlImageSource(img: HTMLImageElement) {
  const block = img.closest<HTMLElement>("[data-type='html-block']");
  if (!block) return "";
  return parseHtmlImage(htmlImageCode(block)?.textContent ?? "")?.src ?? "";
}

export function isHtmlImageBlock(element: Element) {
  if (element.getAttribute("data-type") !== "html-block") return false;
  if (!(element instanceof HTMLElement)) return element.classList.contains("hs-html-image");
  return Boolean(parseHtmlImage(htmlImageCode(element)?.textContent ?? ""));
}

function htmlImageTag(src: string, alt: string, size: EditorImageSize | null) {
  const sizeAttrs = size
    ? ` width="${size.width}" height="${size.height}"${size.locked ? "" : " data-hs-free=\"1\""}`
    : "";
  return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"${sizeAttrs} />`;
}

function persistedImageSrc(img: HTMLImageElement) {
  const fromHtml = htmlImageSource(img);
  if (fromHtml) return fromHtml;
  const node = imageNodeOf(img);
  const marked = imageReference(node?.querySelector(":scope > .vditor-ir__marker--link")?.textContent ?? "");
  if (marked) return marked;
  const stored = img.getAttribute("data-hs-path");
  if (stored) return stored;
  return imageReference(img.getAttribute("src") ?? "");
}

function persistedImageAlt(img: HTMLImageElement) {
  const block = htmlImageBlockOf(img);
  const parsed = block ? parseHtmlImage(htmlImageCode(block)?.textContent ?? "") : null;
  if (parsed) return parsed.alt;
  return img.alt.replace(/[\r\n]/g, " ").trim() || "image";
}

function applyPreviewSize(img: HTMLImageElement, size: EditorImageSize | null) {
  if (!size) {
    img.removeAttribute("width");
    img.removeAttribute("height");
    img.removeAttribute("data-hs-free");
    clearPaintedSize(img);
    return;
  }
  img.setAttribute("width", String(size.width));
  img.setAttribute("height", String(size.height));
  if (size.locked) img.removeAttribute("data-hs-free");
  else img.setAttribute("data-hs-free", "1");
  paintImageSize(img, size);
}

function writeHtmlImageTag(block: HTMLElement, img: HTMLImageElement, size: EditorImageSize | null) {
  const code = htmlImageCode(block);
  const src = persistedImageSrc(img);
  if (!code || !src) return false;
  code.textContent = htmlImageTag(src, persistedImageAlt(img), size);
  block.classList.add("hs-html-image");
  applyPreviewSize(img, size);
  return true;
}

function imageHost(imageNode: HTMLElement) {
  const parent = imageNode.parentElement;
  if (!parent || parent.tagName !== "P") return imageNode;
  for (const child of parent.childNodes) {
    if (child === imageNode) continue;
    if (child instanceof HTMLElement && readImageSizeComment(child.textContent ?? "")) continue;
    if (child.nodeType === Node.TEXT_NODE && !(child.textContent ?? "").replace(/[\u200b\u200c\u200d\ufeff\s]/g, "")) continue;
    if (child instanceof HTMLBRElement || child instanceof HTMLElement && child.tagName === "WBR") continue;
    return imageNode;
  }
  return parent;
}

function convertMarkdownImage(img: HTMLImageElement, size: EditorImageSize) {
  const src = persistedImageSrc(img);
  if (!src) return false;
  const imageNode = imageNodeOf(img);
  const anchor = imageNode ?? img;
  const block = document.createElement("div");
  block.className = "vditor-ir__node hs-html-image";
  block.setAttribute("data-type", "html-block");
  block.setAttribute("data-block", "0");
  const marker = document.createElement("pre");
  marker.className = "vditor-ir__marker--pre vditor-ir__marker";
  const code = document.createElement("code");
  code.setAttribute("data-type", "html-block");
  code.textContent = htmlImageTag(src, persistedImageAlt(img), size);
  marker.append(code);
  const preview = document.createElement("pre");
  preview.className = "vditor-ir__preview";
  preview.setAttribute("data-render", "2");
  preview.append(img);
  block.append(marker, preview);
  sizeCommentElement(anchor)?.remove();
  imageHost(anchor).replaceWith(block);
  applyPreviewSize(img, size);
  return true;
}

function writeImageSizeComment(img: HTMLImageElement, size: EditorImageSize | null) {
  const anchor = sizeAnchor(img);
  const existing = sizeCommentElement(anchor);
  if (!size) {
    existing?.remove();
    clearPaintedSize(img);
    return;
  }
  const text = imageSizeComment(size);
  let comment = existing;
  if (!comment) {
    if (anchor instanceof HTMLImageElement) {
      comment = document.createElement("code");
      comment.setAttribute("data-type", "html-inline");
      comment.className = "hs-image-size";
    } else {
      comment = document.createElement("span");
      comment.setAttribute("data-type", "html-inline");
      comment.className = "vditor-ir__node hs-image-size";
      const code = document.createElement("code");
      code.className = "vditor-ir__marker";
      comment.append(code);
    }
    anchor.after(comment);
  }
  comment.classList.add("hs-image-size");
  comment.setAttribute("contenteditable", "false");
  comment.setAttribute("aria-hidden", "true");
  const code = comment.querySelector("code") ?? comment;
  code.textContent = text;
  paintImageSize(img, size);
}

export function writeImageSize(img: HTMLImageElement, size: EditorImageSize | null) {
  const block = htmlImageBlockOf(img);
  if (block) {
    if (writeHtmlImageTag(block, img, size)) return;
  } else if (size && convertMarkdownImage(img, size)) {
    return;
  }
  writeImageSizeComment(img, size);
}

function clampImageSize(value: number) {
  return Math.min(IMAGE_SIZE_MAX, Math.max(IMAGE_SIZE_MIN, Math.round(value)));
}

const SIZE_PRESETS = [25, 33, 50, 67, 100, 150, 200];

function intrinsicImageSize(img: HTMLImageElement) {
  if (img.naturalWidth > 0 && img.naturalHeight > 0) return { width: img.naturalWidth, height: img.naturalHeight };
  return null;
}

function presetImageSize(img: HTMLImageElement, percent: number): EditorImageSize | null {
  const base = intrinsicImageSize(img);
  if (!base) return null;
  return {
    width: clampImageSize(base.width * percent / 100),
    height: clampImageSize(base.height * percent / 100),
    locked: true,
  };
}

function imageAspect(img: HTMLImageElement) {
  if (img.naturalWidth > 0 && img.naturalHeight > 0) return img.naturalWidth / img.naturalHeight;
  const rect = img.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) return rect.width / rect.height;
  return 1;
}

function displayedImageSize(img: HTMLImageElement): EditorImageSize {
  const stored = readStoredImageSize(img);
  if (stored) return stored;
  const rect = img.getBoundingClientRect();
  return {
    width: clampImageSize(rect.width || img.naturalWidth || 1),
    height: clampImageSize(rect.height || img.naturalHeight || 1),
    locked: true,
  };
}

export function isMenuImage(img: HTMLImageElement, root: ParentNode) {
  if (!root.contains(img)) return false;
  if (!img.classList.contains("hs-image-loaded") || img.classList.contains("hs-image-missing")) return false;
  const rect = img.getBoundingClientRect();
  return rect.width >= 12 && rect.height >= 12;
}

type ImageMenuControls = {
  readOnly: () => boolean;
  projectPath: () => string | null;
  notePath: () => string;
  tip: (message: string) => void;
  recordHistory: () => void;
  persist: () => void;
};

const DOTS_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.25" cy="8" r="1.15" fill="currentColor"/><circle cx="8" cy="8" r="1.15" fill="currentColor"/><circle cx="12.75" cy="8" r="1.15" fill="currentColor"/></svg>`;
const CHEVRON_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const LOCK_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.2" y="7.1" width="9.6" height="6.6" rx="1.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.3 7.1V5.1a2.7 2.7 0 0 1 5.4 0V7.1" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`;
const UNLOCK_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.2" y="7.1" width="9.6" height="6.6" rx="1.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.3 7.1V5.1a2.7 2.7 0 0 1 5.2-.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

function escapeTip(value: string) {
  return value.replace(/[&<>"']/g, (char) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] ?? char
  ));
}

function exportFileName(img: HTMLImageElement) {
  const source = img.getAttribute("data-hs-path") || img.alt || "image.png";
  const base = source.split(/[/\\]/).pop()?.trim() || "image.png";
  return /\.[A-Za-z0-9]+$/.test(base) ? base : `${base}.png`;
}

function fileExtension(name: string) {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  return extension && extension !== name.toLowerCase() ? extension : "png";
}

async function imagePngBlob(img: HTMLImageElement) {
  const response = await fetch(img.currentSrc || img.src);
  if (!response.ok) throw new Error("无法读取图片");
  const blob = await response.blob();
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法复制图片");
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("无法复制图片");
  return png;
}

async function copyEditorImage(img: HTMLImageElement) {
  const png = await imagePngBlob(img);
  if (!navigator.clipboard?.write) throw new Error("当前环境不能复制图片");
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

async function exportEditorImage(img: HTMLImageElement, projectPath: string | null, notePath: string) {
  const name = exportFileName(img);
  const source = img.getAttribute("data-hs-path") ?? "";
  const absolute = projectPath && source ? resolveNoteAsset(projectPath, notePath, source) : null;
  const tauri = "__TAURI_INTERNALS__" in window;
  if (tauri) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const { invoke } = await import("@tauri-apps/api/core");
    const destination = await save({
      title: "导出图片",
      defaultPath: name,
      filters: [{ name: "图片", extensions: [fileExtension(name)] }],
    });
    if (!destination) return;
    if (absolute) {
      await invoke("export_editor_image", { sourcePath: absolute, destination });
      return;
    }
    const bytes = Array.from(new Uint8Array(await (await imagePngBlob(img)).arrayBuffer()));
    await invoke("export_editor_image", { bytes, destination });
    return;
  }
  const blob = await imagePngBlob(img);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name.endsWith(".png") ? name : `${name.replace(/\.[^.]+$/, "")}.png`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function installEditorImageMenu(root: HTMLElement, controls: ImageMenuControls) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hs-image-more";
  button.hidden = true;
  button.setAttribute("aria-label", "图片操作");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = DOTS_ICON;

  const menu = document.createElement("div");
  menu.className = "hs-image-menu";
  menu.hidden = true;
  menu.setAttribute("role", "menu");

  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.textContent = "复制";
  const exportButton = document.createElement("button");
  exportButton.type = "button";
  exportButton.textContent = "导出图片";

  const sizeButton = document.createElement("button");
  sizeButton.type = "button";
  sizeButton.className = "hs-image-menu__size-item";
  sizeButton.setAttribute("aria-haspopup", "menu");
  sizeButton.setAttribute("aria-expanded", "false");
  sizeButton.append("尺寸");
  sizeButton.insertAdjacentHTML("beforeend", CHEVRON_ICON);

  const sizeMenu = document.createElement("div");
  sizeMenu.className = "hs-image-menu hs-image-submenu";
  sizeMenu.hidden = true;
  sizeMenu.setAttribute("role", "menu");
  sizeMenu.setAttribute("aria-label", "尺寸");

  const menuRule = () => {
    const rule = document.createElement("span");
    rule.className = "hs-image-menu__rule";
    return rule;
  };
  const presetButtons: HTMLButtonElement[] = [];
  const presetNodes: HTMLElement[] = [];
  for (const percent of SIZE_PRESETS) {
    if (percent === 100) presetNodes.push(menuRule());
    const item = document.createElement("button");
    item.type = "button";
    item.className = "hs-image-menu__preset";
    item.textContent = `${percent}%`;
    item.dataset.percent = String(percent);
    item.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      applyPreset(percent);
    });
    presetButtons.push(item);
    presetNodes.push(item);
    if (percent === 100) presetNodes.push(menuRule());
  }
  const presetRule = menuRule();

  const sizeBlock = document.createElement("div");
  sizeBlock.className = "hs-image-menu__size";
  const widthLabel = document.createElement("label");
  widthLabel.textContent = "宽度";
  const widthInput = document.createElement("input");
  widthInput.type = "text";
  widthInput.inputMode = "numeric";
  widthInput.spellcheck = false;
  widthInput.setAttribute("aria-label", "宽度");
  widthLabel.append(widthInput);
  const heightLabel = document.createElement("label");
  heightLabel.textContent = "高度";
  const heightInput = document.createElement("input");
  heightInput.type = "text";
  heightInput.inputMode = "numeric";
  heightInput.spellcheck = false;
  heightInput.setAttribute("aria-label", "高度");
  heightLabel.append(heightInput);
  const lockButton = document.createElement("button");
  lockButton.type = "button";
  lockButton.className = "hs-image-lock";
  lockButton.innerHTML = LOCK_ICON;
  sizeBlock.append(widthLabel, heightLabel, lockButton);
  sizeMenu.append(...presetNodes, presetRule, sizeBlock);
  menu.append(copyButton, exportButton, sizeButton);
  document.body.append(button, menu, sizeMenu);

  let activeImg: HTMLImageElement | null = null;
  let menuOpen = false;
  let locked = true;
  let applyTimer = 0;
  let persistTimer = 0;

  const toolbarBottom = () => root.querySelector(".vditor-toolbar")?.getBoundingClientRect().bottom ?? 0;

  const placeButton = () => {
    const img = activeImg;
    if (!img || !img.isConnected || !isMenuImage(img, root)) {
      button.hidden = true;
      return;
    }
    const rect = img.getBoundingClientRect();
    const topLimit = toolbarBottom();
    if (rect.top + 6 < topLimit || rect.bottom < topLimit + 28 || rect.top > window.innerHeight - 8) {
      button.hidden = true;
      return;
    }
    button.hidden = false;
    const width = 28;
    const height = 22;
    button.style.left = `${Math.round(rect.right - width - 6)}px`;
    button.style.top = `${Math.round(rect.top + 6)}px`;
    button.style.width = `${width}px`;
    button.style.height = `${height}px`;
  };

  const placeMenu = () => {
    if (!menuOpen) return;
    const anchor = button.getBoundingClientRect();
    menu.hidden = false;
    const bounds = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.right - bounds.width, window.innerWidth - bounds.width - 8));
    const below = anchor.bottom + 4;
    const top = below + bounds.height > window.innerHeight - 8
      ? Math.max(8, anchor.top - bounds.height - 4)
      : below;
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    placeSubmenu();
  };

  const placeSubmenu = () => {
    if (sizeMenu.hidden) return;
    const anchor = sizeButton.getBoundingClientRect();
    const host = menu.getBoundingClientRect();
    sizeMenu.hidden = false;
    const bounds = sizeMenu.getBoundingClientRect();
    const gap = 4;
    const right = host.right + gap;
    const left = right + bounds.width > window.innerWidth - 8
      ? Math.max(8, host.left - bounds.width - gap)
      : right;
    const top = anchor.top + bounds.height > window.innerHeight - 8
      ? Math.max(8, window.innerHeight - bounds.height - 8)
      : anchor.top;
    sizeMenu.style.left = `${Math.round(left)}px`;
    sizeMenu.style.top = `${Math.round(top)}px`;
  };

  const hideChrome = () => {
    if (menuOpen) return;
    button.hidden = true;
    button.classList.remove("is-open");
    activeImg = null;
  };

  let sizeCloseTimer = 0;

  const cancelSizeClose = () => {
    window.clearTimeout(sizeCloseTimer);
    sizeCloseTimer = 0;
  };

  const setSizeOpen = (open: boolean) => {
    if (!open) cancelSizeClose();
    if (open === !sizeMenu.hidden) {
      if (open) placeSubmenu();
      return;
    }
    sizeMenu.hidden = !open;
    sizeButton.setAttribute("aria-expanded", open ? "true" : "false");
    if (!open) return;
    if (activeImg) fillSizeFields(activeImg);
    placeSubmenu();
  };

  const closeMenu = () => {
    window.clearTimeout(applyTimer);
    applyFromInputs();
    window.clearTimeout(persistTimer);
    if (persistTimer) flushPersist();
    menuOpen = false;
    menu.hidden = true;
    setSizeOpen(false);
    button.classList.remove("is-open");
    button.setAttribute("aria-expanded", "false");
    if (!activeImg?.isConnected) {
      button.hidden = true;
      activeImg = null;
    }
  };

  const setLock = (next: boolean) => {
    locked = next;
    lockButton.setAttribute("aria-pressed", next ? "true" : "false");
    lockButton.title = next ? "锁定比例" : "未锁定比例";
    lockButton.setAttribute("aria-label", lockButton.title);
    lockButton.innerHTML = next ? LOCK_ICON : UNLOCK_ICON;
  };

  const markActivePreset = (img: HTMLImageElement) => {
    const size = displayedImageSize(img);
    const base = intrinsicImageSize(img);
    let active = 0;
    if (base) {
      const ratio = size.width / base.width;
      let best = Infinity;
      for (const percent of SIZE_PRESETS) {
        const preset = presetImageSize(img, percent);
        if (!preset || preset.width !== size.width || preset.height !== size.height) continue;
        const delta = Math.abs(ratio - percent / 100);
        if (delta < best) {
          best = delta;
          active = percent;
        }
      }
    }
    const disabled = controls.readOnly() || !base;
    for (const item of presetButtons) {
      item.disabled = disabled;
      item.setAttribute("aria-pressed", Number(item.dataset.percent) === active ? "true" : "false");
    }
  };

  const fillSizeFields = (img: HTMLImageElement) => {
    const size = displayedImageSize(img);
    setLock(size.locked);
    widthInput.value = String(size.width);
    heightInput.value = String(size.height);
    const disabled = controls.readOnly();
    widthInput.disabled = disabled;
    heightInput.disabled = disabled;
    lockButton.disabled = disabled;
    markActivePreset(img);
  };

  const applyPreset = (percent: number) => {
    const img = activeImg;
    if (!img?.isConnected || controls.readOnly() || menu.hidden) return;
    const size = presetImageSize(img, percent);
    if (!size) return;
    setLock(true);
    writeImageSize(img, size);
    widthInput.value = String(size.width);
    heightInput.value = String(size.height);
    markActivePreset(img);
    placeButton();
    placeMenu();
    schedulePersist();
  };

  const flushPersist = () => {
    persistTimer = 0;
    try {
      controls.recordHistory();
    } catch {
      /* undo snapshot can fail while the editor is rebuilding */
    }
    controls.persist();
  };

  const schedulePersist = () => {
    window.clearTimeout(persistTimer);
    persistTimer = window.setTimeout(flushPersist, 280);
  };

  const applyFromInputs = () => {
    applyTimer = 0;
    const img = activeImg;
    if (!img?.isConnected || controls.readOnly() || menu.hidden) return;
    const width = readDimension(widthInput.value);
    const height = readDimension(heightInput.value);
    if (width == null || height == null) {
      fillSizeFields(img);
      return;
    }
    let nextWidth = width;
    let nextHeight = height;
    const current = displayedImageSize(img);
    const ratio = imageAspect(img);
    if (locked && width !== current.width) nextHeight = clampImageSize(width / ratio);
    else if (locked && height !== current.height) nextWidth = clampImageSize(height * ratio);
    else if (locked && !current.locked) nextHeight = clampImageSize(width / ratio);
    if (nextWidth === current.width && nextHeight === current.height && locked === current.locked) {
      widthInput.value = String(nextWidth);
      heightInput.value = String(nextHeight);
      markActivePreset(img);
      return;
    }
    writeImageSize(img, { width: nextWidth, height: nextHeight, locked });
    widthInput.value = String(nextWidth);
    heightInput.value = String(nextHeight);
    markActivePreset(img);
    placeButton();
    placeMenu();
    schedulePersist();
  };

  const scheduleApply = () => {
    window.clearTimeout(applyTimer);
    applyTimer = window.setTimeout(applyFromInputs, 320);
  };

  const openMenu = () => {
    if (!activeImg) return;
    fillSizeFields(activeImg);
    menuOpen = true;
    menu.hidden = false;
    button.classList.add("is-open");
    button.setAttribute("aria-expanded", "true");
    placeButton();
    placeMenu();
  };

  const chromeContains = (target: EventTarget | null) =>
    target instanceof Node && (button.contains(target) || menu.contains(target) || sizeMenu.contains(target));

  const imageUnderPointer = (x: number, y: number) => {
    const stack = document.elementsFromPoint(x, y);
    for (const item of stack) {
      // The dots icon is a child of the button. Matching only the button
      // element lets the pointer fall through to the picture, which hides
      // the control and shows it again on the next move.
      if (button.contains(item) || menu.contains(item) || sizeMenu.contains(item)) {
        return activeImg && isMenuImage(activeImg, root) ? activeImg : null;
      }
      if (!(item instanceof Element)) continue;
      const img = item.closest("img");
      if (img instanceof HTMLImageElement && isMenuImage(img, root)) return img;
    }
    return null;
  };

  const onPointerMove = (event: PointerEvent) => {
    if (menuOpen) return;
    const target = event.target;
    if (chromeContains(target)) {
      if (activeImg && isMenuImage(activeImg, root)) placeButton();
      else hideChrome();
      return;
    }
    if (!(target instanceof Node) || !root.contains(target)) {
      hideChrome();
      return;
    }
    const img = imageUnderPointer(event.clientX, event.clientY);
    if (!img) {
      hideChrome();
      return;
    }
    activeImg = img;
    placeButton();
  };

  const onScroll = () => {
    if (!activeImg) return;
    if (!activeImg.isConnected) {
      closeMenu();
      hideChrome();
      return;
    }
    placeButton();
    if (menuOpen && button.hidden) closeMenu();
    else placeMenu();
  };

  const onButtonPointerDown = (event: PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const onButtonClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (menuOpen) closeMenu();
    else openMenu();
  };

  const onCopy = () => {
    const img = activeImg;
    closeMenu();
    if (!img) return;
    void copyEditorImage(img).then(
      () => controls.tip("已复制图片"),
      (cause) => controls.tip(escapeTip(cause instanceof Error ? cause.message : "无法复制图片")),
    );
  };

  const openSizeMenu = () => {
    cancelSizeClose();
    setSizeOpen(true);
  };

  const scheduleSizeClose = () => {
    cancelSizeClose();
    sizeCloseTimer = window.setTimeout(() => setSizeOpen(false), 180);
  };

  const onSizeToggle = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    openSizeMenu();
  };

  const onExport = () => {
    const img = activeImg;
    const projectPath = controls.projectPath();
    const notePath = controls.notePath();
    closeMenu();
    if (!img) return;
    void exportEditorImage(img, projectPath, notePath).then(
      () => undefined,
      (cause) => controls.tip(escapeTip(cause instanceof Error ? cause.message : "无法导出图片")),
    );
  };

  const onLock = () => {
    if (controls.readOnly()) return;
    setLock(!locked);
    applyFromInputs();
  };

  const onFieldKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      applyFromInputs();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
    }
  };

  const onDocumentPointerDown = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (menu.contains(target) || sizeMenu.contains(target) || button.contains(target)) return;
    if (menuOpen) closeMenu();
  };

  const onDocumentKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && menuOpen) closeMenu();
  };

  const onFieldInput = () => {
    if (controls.readOnly()) return;
    scheduleApply();
  };

  const sizes = new MutationObserver(() => {
    syncEditorImageSizes(root);
    if (activeImg && !activeImg.isConnected) closeMenu();
  });
  sizes.observe(root, { childList: true, subtree: true });

  button.addEventListener("pointerdown", onButtonPointerDown);
  button.addEventListener("click", onButtonClick);
  copyButton.addEventListener("click", onCopy);
  exportButton.addEventListener("click", onExport);
  copyButton.addEventListener("pointerenter", () => setSizeOpen(false));
  exportButton.addEventListener("pointerenter", () => setSizeOpen(false));
  sizeButton.addEventListener("pointerenter", openSizeMenu);
  sizeButton.addEventListener("pointerleave", scheduleSizeClose);
  sizeButton.addEventListener("click", onSizeToggle);
  sizeMenu.addEventListener("pointerenter", cancelSizeClose);
  sizeMenu.addEventListener("pointerleave", scheduleSizeClose);
  lockButton.addEventListener("click", onLock);
  widthInput.addEventListener("input", onFieldInput);
  heightInput.addEventListener("input", onFieldInput);
  widthInput.addEventListener("blur", applyFromInputs);
  heightInput.addEventListener("blur", applyFromInputs);
  widthInput.addEventListener("keydown", onFieldKeyDown);
  heightInput.addEventListener("keydown", onFieldKeyDown);
  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown);
  document.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", onScroll);
  setLock(true);

  return () => {
    window.clearTimeout(applyTimer);
    window.clearTimeout(persistTimer);
    cancelSizeClose();
    sizes.disconnect();
    button.remove();
    menu.remove();
    sizeMenu.remove();
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("keydown", onDocumentKeyDown);
    document.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onScroll);
  };
}

function readDimension(value: string) {
  const trimmed = value.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const number = Number(trimmed);
  if (number < IMAGE_SIZE_MIN || number > IMAGE_SIZE_MAX) return null;
  return number;
}
