import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MarkdownPreview } from "../src/app/artifacts/artifact-preview-page";

function renderMarkdown(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownPreview, { content }));
}

describe("MarkdownPreview tables", () => {
  test("renders GFM pipe tables with headers, rows, and inline formatting", () => {
    const html = renderMarkdown([
      "**对照表**",
      "",
      "| 能力 | 旧 Fragment 独立页 | 新 KMP 独立页 | 对齐结论 |",
      "|---|---|---|---|",
      "| 进度条拖拽热区 | `outside_video_normal_config.progress_drag_hotzone` | **同 key** | [详情](/artifacts/art-1/preview) |",
      "| 跨源续播 | 默认 `false` | 默认 `false` | 父 group 不同 |",
    ].join("\n"));

    expect(html).toContain("<table");
    expect(html).toContain("<thead");
    expect(html).toContain("<tbody");
    expect(html).toContain('<th ');
    expect(html).toContain("能力</th>");
    expect(html).toContain("对齐结论</th>");
    expect(html).toContain("outside_video_normal_config.progress_drag_hotzone</code>");
    expect(html).toContain("同 key</strong>");
    expect(html).toContain('href="/artifacts/art-1/preview"');
    expect(html).toContain("父 group 不同</td>");
    expect(html).not.toContain("|---|---|---|---|");
  });

  test("applies left, center, and right column alignments", () => {
    const html = renderMarkdown([
      "| Left | Center | Right |",
      "| :--- | :---: | ---: |",
      "| a | b | c |",
    ].join("\n"));

    expect(html).toContain("text-left");
    expect(html).toContain("text-center");
    expect(html).toContain("text-right");
  });

  test("preserves escaped pipes and pipes inside inline code spans", () => {
    const html = renderMarkdown([
      "| Syntax | Meaning |",
      "| --- | --- |",
      "| `string | number` | union \\| type |",
    ].join("\n"));

    expect(html).toContain("string | number</code>");
    expect(html).toContain("union | type</td>");
  });

  test("supports tables without outer pipes and tables immediately after a paragraph", () => {
    const html = renderMarkdown([
      "Summary paragraph",
      "Key | Value",
      "--- | ---",
      "env | prod",
    ].join("\n"));

    expect(html).toContain("<p ");
    expect(html).toContain("Summary paragraph</p>");
    expect(html).toContain("Key</th>");
    expect(html).toContain("Value</th>");
    expect(html).toContain("env</td>");
    expect(html).toContain("prod</td>");
  });

  test("renders <br> inside table cells as line breaks and normalizes ragged rows", () => {
    const html = renderMarkdown([
      "| Col A | Col B |",
      "| --- | --- |",
      "| line 1<br>line 2 |",
    ].join("\n"));

    expect(html).toContain("line 1<br/>line 2</td>");
    expect(html).toContain("</td><td ");
  });

  test("does not mistake horizontal rules or mismatched pipe lines for tables", () => {
    const html = renderMarkdown([
      "A | B",
      "---",
      "",
      "| Only | Two |",
      "| --- | --- | --- |",
    ].join("\n"));

    expect(html).not.toContain("<table");
    expect(html).toContain("<hr");
  });
});
