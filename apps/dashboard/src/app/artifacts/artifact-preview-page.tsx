import {
  ArrowUpRight,
  Check,
  Copy,
  Download,
  FileCode2,
  FileText,
  FileX2,
  ImageIcon,
  Layers,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { HeaderActions } from "@/components/header-actions";
import { LunaBrandIcon } from "@/components/luna-brand-icon";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ApiFetchError } from "@/lib/api/client";
import {
  type ArtifactPreviewData,
  type ArtifactRenderMode,
  useArtifactPreview,
} from "@/lib/api/hooks";
import { UiText, useTranslation } from "@/lib/i18n";

export function ArtifactPreviewPage() {
  const { t } = useTranslation();
  const artifactId = artifactIdFromPath(window.location.pathname);
  const preview = useArtifactPreview(artifactId, window.location.search);

  if (artifactId === undefined) {
    return (
      <EditorialShell>
        <CenteredStatusState
          title={t("Artifact not found")}
          message="The artifact preview URL is invalid."
        />
      </EditorialShell>
    );
  }

  if (preview.isLoading) {
    return (
      <EditorialShell>
        <PaperSheet>
          <PreviewLoadingSkeleton />
        </PaperSheet>
      </EditorialShell>
    );
  }

  if (preview.isError || preview.data === undefined) {
    const errorState = previewErrorState(preview.error);
    return (
      <EditorialShell>
        <CenteredStatusState
          title={t(errorState.title)}
          message={errorState.message}
        />
      </EditorialShell>
    );
  }

  const artifact = preview.data.artifact;
  const isWideSurface =
    artifact.renderMode === "html" ||
    artifact.renderMode === "pdf" ||
    artifact.renderMode === "image";

  return (
    <EditorialShell artifact={artifact} wide={isWideSurface}>
      <PaperSheet>
        <PaperDocumentHeader artifact={artifact} />
        <ArtifactPreviewBody artifact={artifact} />
      </PaperSheet>
    </EditorialShell>
  );
}

function EditorialShell({
  artifact,
  children,
  wide = false,
}: {
  readonly artifact?: ArtifactPreviewData;
  readonly children: ReactNode;
  readonly wide?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const copyableContent =
    artifact &&
    (artifact.renderMode === "markdown" ||
      artifact.renderMode === "json" ||
      artifact.renderMode === "text")
      ? artifact.renderMode === "json"
        ? prettyJson(artifact.content ?? "")
        : (artifact.content ?? "")
      : undefined;

  async function handleCopy() {
    if (copyableContent === undefined) return;
    try {
      await navigator.clipboard.writeText(copyableContent);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
  }

  const widthClass = wide ? "max-w-6xl" : "max-w-4xl";

  return (
    <div className="flex min-h-svh flex-col bg-[#f6f6f2] text-foreground antialiased dark:bg-[#141512]">
      {/* Top bar aligned strictly to the exact width of the paper sheet */}
      <header className="sticky top-0 z-20 bg-[#f6f6f2]/88 backdrop-blur-md dark:bg-[#141512]/88">
        <div className={`mx-auto flex h-16 w-full items-center justify-between gap-3 px-4 sm:px-6 ${widthClass}`}>
          <div className="flex min-w-0 items-center gap-2">
            <a
              href="/"
              className="flex shrink-0 items-center gap-2 rounded-lg py-0.5 pr-1 transition-opacity hover:opacity-80"
              title={t("Agent management console")}
            >
              <LunaBrandIcon className="size-7 rounded-[8px]" testId="luna-brand-icon" />
              <span className="text-sm font-semibold tracking-tight">Luna</span>
            </a>
            <span className="text-border select-none" aria-hidden="true">/</span>
            <span className="truncate text-xs font-medium text-muted-foreground">
              {t("Luna Artifact")}
            </span>
          </div>

          <TooltipProvider>
            <HeaderActions className="shrink-0">
              {copyableContent !== undefined && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleCopy}
                  className="h-8 gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  {copied ? (
                    <Check aria-hidden="true" className="size-3.5 text-[#5b7a54] dark:text-[#9fc096]" />
                  ) : (
                    <Copy aria-hidden="true" className="size-3.5" />
                  )}
                  <span className="hidden sm:inline">
                    {copied ? t("Copied") : t("Copy")}
                  </span>
                </Button>
              )}
            </HeaderActions>
          </TooltipProvider>
        </div>
      </header>

      {/* Main aligned editorial stage */}
      <main className={`mx-auto flex w-full flex-1 flex-col px-4 pt-1 pb-12 sm:px-6 sm:pb-16 ${widthClass}`}>
        {children}
      </main>
    </div>
  );
}

function PaperSheet({ children }: { readonly children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-border/80 bg-card text-card-foreground shadow-[0_1px_2px_rgba(0,0,0,0.03),0_12px_32px_-16px_rgba(0,0,0,0.08)] dark:shadow-[0_1px_2px_rgba(0,0,0,0.25),0_18px_40px_-18px_rgba(0,0,0,0.5)]">
      {children}
    </section>
  );
}

function PaperDocumentHeader({ artifact }: { readonly artifact: ArtifactPreviewData }) {
  const { t } = useTranslation();
  const isProse = artifact.renderMode === "markdown";

  return (
    <div
      className={`border-b border-border/70 ${
        isProse ? "px-6 pt-7 pb-6 sm:px-12 sm:pt-9 sm:pb-7" : "px-6 py-5 sm:px-8 sm:py-6"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#a3b69e]/18 px-2.5 py-0.5 font-medium text-[#475f42] dark:bg-[#a3b69e]/15 dark:text-[#b4c9ae]">
              <span className="size-1.5 rounded-full bg-[#7f987a]" aria-hidden="true" />
              <UiText>{artifact.kind}</UiText>
            </span>
            <span className="text-border" aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
              <RenderModeIcon mode={artifact.renderMode} />
              {artifact.mimeType}
            </span>
          </div>
          <h1 className="text-xl leading-snug font-semibold tracking-[-0.03em] text-foreground [overflow-wrap:anywhere] sm:text-2xl">
            {artifact.name}
          </h1>
        </div>
        <Button
          asChild
          variant="outline"
          size="sm"
          className="h-8 shrink-0 gap-1.5 rounded-lg border-border/80 bg-background/60 px-3 text-xs font-medium shadow-2xs hover:bg-accent"
        >
          <a href={artifact.downloadUrl} rel="noreferrer" target="_blank">
            <span>{t("Open original")}</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5 opacity-70" />
          </a>
        </Button>
      </div>
    </div>
  );
}

function RenderModeIcon({ mode }: { readonly mode: ArtifactRenderMode }) {
  switch (mode) {
    case "image":
      return <ImageIcon aria-hidden="true" className="size-3.5 opacity-75" />;
    case "json":
    case "html":
      return <FileCode2 aria-hidden="true" className="size-3.5 opacity-75" />;
    case "pdf":
      return <Layers aria-hidden="true" className="size-3.5 opacity-75" />;
    default:
      return <FileText aria-hidden="true" className="size-3.5 opacity-75" />;
  }
}

function ArtifactPreviewBody({
  artifact,
}: {
  readonly artifact: ArtifactPreviewData;
}) {
  const { t } = useTranslation();

  switch (artifact.renderMode) {
    case "markdown":
      return <MarkdownPreview content={artifact.content ?? ""} />;
    case "html":
      return (
        <iframe
          className="block h-[76vh] w-full bg-white"
          data-testid="artifact-preview-html"
          sandbox=""
          srcDoc={artifact.content ?? ""}
          title={artifact.name}
        />
      );
    case "json": {
      const formatted = prettyJson(artifact.content ?? "");
      const lineCount = formatted ? formatted.split("\n").length : 0;
      return (
        <div className="flex flex-col">
          <div className="flex items-center justify-between border-b border-border/60 bg-muted/35 px-6 py-2 font-mono text-[11px] text-muted-foreground sm:px-8">
            <span>JSON</span>
            <span>{lineCount} lines</span>
          </div>
          <pre
            className="max-h-[75vh] overflow-auto bg-muted/15 px-6 py-5 font-mono text-[13px] leading-6 text-foreground/90 sm:px-8 sm:py-6"
            data-testid="artifact-preview-json"
          >
            {formatted}
          </pre>
        </div>
      );
    }
    case "text": {
      const text = artifact.content ?? "";
      const lineCount = text ? text.split("\n").length : 0;
      return (
        <div className="flex flex-col">
          <div className="flex items-center justify-between border-b border-border/60 bg-muted/35 px-6 py-2 font-mono text-[11px] text-muted-foreground sm:px-8">
            <span>PLAIN TEXT</span>
            <span>{lineCount} lines</span>
          </div>
          <pre
            className="max-h-[75vh] overflow-auto bg-muted/15 px-6 py-5 font-mono text-[13px] leading-6 whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere] sm:px-8 sm:py-6"
            data-testid="artifact-preview-text"
          >
            {text}
          </pre>
        </div>
      );
    }
    case "image":
      return (
        <div className="grid min-h-[56vh] place-items-center bg-[#f0f1ec] bg-[radial-gradient(rgba(44,45,39,0.09)_1px,transparent_1px)] [background-size:16px_16px] p-6 dark:bg-[#191b17] dark:bg-[radial-gradient(rgba(236,238,230,0.08)_1px,transparent_1px)] sm:p-10">
          <img
            alt={artifact.name}
            className="max-h-[74vh] max-w-full rounded-xl bg-white/80 object-contain shadow-[0_8px_30px_rgba(0,0,0,0.08)] ring-1 ring-black/6 dark:bg-black/20 dark:ring-white/10"
            data-testid="artifact-preview-image"
            src={artifact.downloadUrl}
          />
        </div>
      );
    case "pdf":
      return (
        <iframe
          className="block h-[78vh] w-full bg-muted"
          data-testid="artifact-preview-pdf"
          src={artifact.downloadUrl}
          title={artifact.name}
        />
      );
    case "binary":
      return (
        <div className="grid min-h-60 place-content-center justify-items-center gap-3.5 px-6 py-12 text-center">
          <span className="grid size-12 place-items-center rounded-2xl border border-border/80 bg-muted/60 text-muted-foreground shadow-2xs">
            <FileText aria-hidden="true" className="size-5" />
          </span>
          <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
            <UiText>This artifact type does not have an inline preview.</UiText>
          </p>
          <Button asChild variant="outline" size="sm" className="mt-1 gap-1.5 rounded-lg">
            <a href={artifact.downloadUrl} rel="noreferrer" target="_blank">
              <Download aria-hidden="true" className="size-3.5" />
              {t("Open original")}
            </a>
          </Button>
        </div>
      );
  }
}

export function MarkdownPreview({ content }: { readonly content: string }) {
  return (
    <article
      className="px-6 py-7 text-[15px] leading-[1.8] text-foreground/92 [overflow-wrap:anywhere] sm:px-12 sm:py-9"
      data-testid="artifact-preview-markdown"
    >
      {renderMarkdownBlocks(stripInlineHtml(content))}
    </article>
  );
}

function renderMarkdownBlocks(markdown: string): ReactNode[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push(<hr className="my-7 border-border/75" key={`hr:${index}`} />);
      index += 1;
      continue;
    }

    const fence = line.match(/^```(\w+)?\s*$/);
    if (fence !== null) {
      const lang = fence[1];
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index] ?? "")) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push(
        <div
          className="my-5 overflow-hidden rounded-xl border border-border/80 bg-muted/45"
          key={`code:${index}`}
        >
          {lang && (
            <div className="border-b border-border/60 bg-muted/60 px-3.5 py-1.5 font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
              {lang}
            </div>
          )}
          <pre className="overflow-auto p-4 font-mono text-[13px] leading-6 text-foreground/90">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>,
      );
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading !== null) {
      const level = heading[1]?.length ?? 1;
      const text = (heading[2] ?? "").trim();
      const className =
        level === 1
          ? "mt-8 mb-4 border-b border-border/60 pb-2 text-xl font-semibold tracking-[-0.025em] text-foreground first:mt-0"
          : level === 2
            ? "mt-7 mb-3 text-lg font-semibold tracking-[-0.02em] text-foreground first:mt-0"
            : "mt-5 mb-2 text-[15px] font-semibold text-foreground first:mt-0";
      blocks.push(
        <h2 className={className} key={`heading:${index}`}>
          {renderMarkdownInline(text)}
        </h2>,
      );
      index += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? "")) {
        quoteLines.push((lines[index] ?? "").replace(/^\s*>\s?/, ""));
        index += 1;
      }
      blocks.push(
        <blockquote
          className="my-5 rounded-r-lg border-l-[3px] border-[#a3b69e] bg-muted/40 py-2.5 pr-4 pl-4 text-foreground/80"
          key={`quote:${index}`}
        >
          {renderMarkdownInline(quoteLines.join("\n"))}
        </blockquote>,
      );
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] ?? "")) {
        items.push(
          <li className="pl-1 marker:text-[#7f987a]" key={`li:${index}`}>
            {renderMarkdownInline((lines[index] ?? "").replace(/^\s*[-*+]\s+/, ""))}
          </li>,
        );
        index += 1;
      }
      blocks.push(
        <ul className="my-4 list-disc space-y-1.5 pl-5" key={`ul:${index}`}>
          {items}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index] ?? "")) {
        items.push(
          <li className="pl-1 marker:font-medium marker:text-muted-foreground" key={`oli:${index}`}>
            {renderMarkdownInline((lines[index] ?? "").replace(/^\s*\d+\.\s+/, ""))}
          </li>,
        );
        index += 1;
      }
      blocks.push(
        <ol className="my-4 list-decimal space-y-1.5 pl-5" key={`ol:${index}`}>
          {items}
        </ol>,
      );
      continue;
    }

    const tableStart = parseTableHeaderAndDelimiter(lines, index);
    if (tableStart !== undefined) {
      const rows: string[][] = [];
      index += 2;
      while (
        index < lines.length &&
        (lines[index] ?? "").trim() !== "" &&
        (lines[index] ?? "").includes("|") &&
        !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[index] ?? "") &&
        !/^(#{1,6})\s+/.test(lines[index] ?? "") &&
        !/^```/.test(lines[index] ?? "") &&
        !/^\s*>\s?/.test(lines[index] ?? "")
      ) {
        const cells = splitTableRow(lines[index] ?? "");
        rows.push(tableStart.headers.map((_, colIndex) => cells[colIndex] ?? ""));
        index += 1;
      }
      blocks.push(
        renderMarkdownTable({
          key: `table:${index}`,
          headers: tableStart.headers,
          alignments: tableStart.alignments,
          rows,
        }),
      );
      continue;
    }

    const paragraph: string[] = [];
    while (
      index < lines.length &&
      (lines[index] ?? "").trim() !== "" &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[index] ?? "") &&
      !/^(#{1,6})\s+/.test(lines[index] ?? "") &&
      !/^```/.test(lines[index] ?? "") &&
      !/^\s*>\s?/.test(lines[index] ?? "") &&
      !/^\s*[-*+]\s+/.test(lines[index] ?? "") &&
      !/^\s*\d+\.\s+/.test(lines[index] ?? "") &&
      parseTableHeaderAndDelimiter(lines, index) === undefined
    ) {
      paragraph.push(lines[index] ?? "");
      index += 1;
    }
    blocks.push(
      <p className="my-4 whitespace-pre-wrap first:mt-0 last:mb-0" key={`p:${index}`}>
        {renderMarkdownInline(paragraph.join("\n"))}
      </p>,
    );
  }

  return blocks;
}

type TableAlignment = "left" | "center" | "right";

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  let start = 0;
  let end = trimmed.length;
  if (trimmed.startsWith("|")) {
    start += 1;
  }
  if (end > start && trimmed[end - 1] === "|") {
    let backslashCount = 0;
    let cursor = end - 2;
    while (cursor >= start && trimmed[cursor] === "\\") {
      backslashCount += 1;
      cursor -= 1;
    }
    if (backslashCount % 2 === 0) {
      end -= 1;
    }
  }

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  let codeFenceLen = 0;

  for (let i = start; i < end; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && !inCode && i + 1 < end && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (i + run < end && trimmed[i + run] === "`") {
        run += 1;
      }
      if (!inCode) {
        inCode = true;
        codeFenceLen = run;
      } else if (run === codeFenceLen) {
        inCode = false;
        codeFenceLen = 0;
      }
      current += trimmed.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string): TableAlignment[] | undefined {
  if (!line.includes("|")) {
    return undefined;
  }
  const cells = splitTableRow(line);
  if (cells.length === 0) {
    return undefined;
  }
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) {
      return undefined;
    }
    const startsColon = cell.startsWith(":");
    const endsColon = cell.endsWith(":");
    if (startsColon && endsColon) {
      alignments.push("center");
    } else if (endsColon) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function parseTableHeaderAndDelimiter(
  lines: readonly string[],
  index: number,
):
  | {
      readonly headers: string[];
      readonly alignments: TableAlignment[];
    }
  | undefined {
  const headerLine = lines[index];
  const delimiterLine = lines[index + 1];
  if (headerLine === undefined || delimiterLine === undefined) {
    return undefined;
  }
  if (!headerLine.includes("|")) {
    return undefined;
  }
  const alignments = parseTableDelimiter(delimiterLine);
  if (alignments === undefined) {
    return undefined;
  }
  const headers = splitTableRow(headerLine);
  if (headers.length !== alignments.length) {
    return undefined;
  }
  return { headers, alignments };
}

function tableAlignmentClass(alignment: TableAlignment): string {
  switch (alignment) {
    case "center":
      return "text-center";
    case "right":
      return "text-right";
    default:
      return "text-left";
  }
}

function renderMarkdownTable(input: {
  readonly key: string;
  readonly headers: readonly string[];
  readonly alignments: readonly TableAlignment[];
  readonly rows: readonly (readonly string[])[];
}): ReactNode {
  return (
    <div
      className="my-6 overflow-x-auto rounded-xl border border-border/80 bg-background/40"
      key={input.key}
    >
      <table className="w-full border-collapse text-[13.5px] leading-[1.65]">
        <thead>
          <tr className="border-b border-border/80 bg-muted/55">
            {input.headers.map((header, colIndex) => (
              <th
                className={`border-r border-border/60 px-3.5 py-2.5 align-top font-semibold text-foreground last:border-r-0 ${tableAlignmentClass(input.alignments[colIndex] ?? "left")}`}
                key={`th:${colIndex}`}
                scope="col"
              >
                {renderMarkdownInline(header)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {input.rows.map((row, rowIndex) => (
            <tr
              className="transition-colors even:bg-muted/20 hover:bg-muted/35"
              key={`tr:${rowIndex}`}
            >
              {row.map((cell, colIndex) => (
                <td
                  className={`border-r border-border/50 px-3.5 py-2.5 align-top text-foreground/90 [overflow-wrap:anywhere] last:border-r-0 ${tableAlignmentClass(input.alignments[colIndex] ?? "left")}`}
                  key={`td:${rowIndex}:${colIndex}`}
                >
                  {renderMarkdownInline(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderMarkdownInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let offset = 0;
  const tokenPattern = /(!\[([^\]]*)\]\(([^)\s]+)\))|(\[([^\]]+)\]\(([^)\s]+)\))|(`([^`\n]+)`)|(\*\*([^*]+)\*\*)|(<br\s*\/?>)/gi;
  for (const match of text.matchAll(tokenPattern)) {
    if (match.index === undefined) {
      continue;
    }
    if (match.index > offset) {
      nodes.push(text.slice(offset, match.index));
    }
    if (match[1] !== undefined && match[3] !== undefined) {
      const src = safePreviewUrl(match[3]);
      nodes.push(
        src === undefined
          ? match[0]
          : (
              <img
                alt={match[2] || "image"}
                className="my-5 max-h-[70vh] max-w-full rounded-xl border border-border/80 object-contain shadow-xs"
                key={`image:${match.index}`}
                loading="lazy"
                src={src}
              />
            ),
      );
    } else if (match[4] !== undefined && match[6] !== undefined) {
      const href = safePreviewUrl(match[6]);
      nodes.push(
        href === undefined
          ? match[5]
          : (
              <a
                className="font-medium text-[#476342] underline decoration-[#a3b69e]/70 underline-offset-4 transition-colors hover:decoration-[#476342] dark:text-[#a8c2a2] dark:decoration-[#a3b69e]/45"
                href={href}
                key={`link:${match.index}`}
                rel="noreferrer"
                target="_blank"
              >
                {match[5]}
              </a>
            ),
      );
    } else if (match[7] !== undefined && match[8] !== undefined) {
      nodes.push(
        <code
          className="rounded-md border border-border/60 bg-muted/70 px-1.5 py-0.5 font-mono text-[0.88em] text-foreground"
          key={`code:${match.index}`}
        >
          {match[8]}
        </code>,
      );
    } else if (match[9] !== undefined && match[10] !== undefined) {
      nodes.push(
        <strong className="font-semibold text-foreground" key={`strong:${match.index}`}>
          {match[10]}
        </strong>,
      );
    } else if (match[11] !== undefined) {
      nodes.push(<br key={`br:${match.index}`} />);
    }
    offset = match.index + match[0].length;
  }
  if (offset < text.length) {
    nodes.push(text.slice(offset));
  }
  return nodes;
}

function stripInlineHtml(content: string): string {
  return content.replace(/<\/?(?:font|b|strong|i|em|u|s)(?=\s|\/?>)[^>]*>/gi, "");
}

function safePreviewUrl(url: string): string | undefined {
  if (
    url.startsWith("/") ||
    url.startsWith("#") ||
    /^https?:\/\//i.test(url)
  ) {
    return url;
  }
  return undefined;
}

function PreviewLoadingSkeleton() {
  return (
    <div aria-busy="true">
      <div className="space-y-3 border-b border-border/70 px-6 py-7 sm:px-12 sm:py-9">
        <div className="flex items-center gap-2">
          <div className="h-5 w-14 animate-pulse rounded-full bg-muted" />
          <div className="h-4 w-28 animate-pulse rounded bg-muted/70" />
        </div>
        <div className="h-7 w-72 animate-pulse rounded-lg bg-muted" />
      </div>
      <div className="space-y-4 px-6 py-8 sm:px-12 sm:py-10">
        <div className="h-4 w-full animate-pulse rounded bg-muted/80" />
        <div className="h-4 w-11/12 animate-pulse rounded bg-muted/80" />
        <div className="h-4 w-4/5 animate-pulse rounded bg-muted/80" />
        <div className="mt-6 h-24 w-full animate-pulse rounded-xl bg-muted/50" />
      </div>
    </div>
  );
}

function CenteredStatusState({
  message,
  title,
}: {
  readonly message: string;
  readonly title: string;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 py-20 text-center">
      <span className="mb-4 grid size-12 place-items-center rounded-2xl border border-border/80 bg-card text-muted-foreground shadow-2xs">
        <FileX2 aria-hidden="true" className="size-5" />
      </span>
      <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground">
        {title}
      </h1>
      <p className="mt-1.5 max-w-sm text-sm leading-relaxed text-muted-foreground">
        <UiText>{message}</UiText>
      </p>
      <Button
        asChild
        size="sm"
        className="mt-6 h-9 rounded-lg px-4 text-xs font-medium shadow-xs"
      >
        <a href="/">{t("Home")}</a>
      </Button>
    </div>
  );
}

function previewErrorState(error: unknown): {
  readonly title: string;
  readonly message: string;
} {
  if (error instanceof ApiFetchError) {
    if (error.status === 404) {
      return {
        title: "Artifact not found",
        message: "The artifact does not exist or its backing file is missing.",
      };
    }
    if (error.status === 403) {
      return {
        title: "Artifact link expired",
        message: "This artifact link has expired or you do not have access.",
      };
    }
  }
  return {
    title: "Preview unavailable",
    message: "The artifact preview could not be loaded.",
  };
}

function artifactIdFromPath(pathname: string): string | undefined {
  const match = pathname.match(/^\/artifacts\/([^/]+)\/preview$/);
  if (match?.[1] === undefined) {
    return undefined;
  }
  return decodeURIComponent(match[1]);
}

function prettyJson(content: string): string {
  try {
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    return content;
  }
}
