import test from "node:test";
import assert from "node:assert/strict";
import {
  markdownPreview,
  sections,
  relevantOffset,
  queryTerms,
  resultText,
  withoutCursor,
  hasCursorArg,
  parseSearchQuery,
  previewText,
  searchResultBlock,
  searchTimeline,
} from "../src/presentation.js";

test("search timeline orders excerpts and marks only gaps between displayed messages", () => {
  assert.equal(
    searchTimeline([
      { seq: 4, role: "assistant", ref: "r.answer", text: "完成", hit: true },
      { seq: 1, role: "user", ref: "r.user", text: "需求" },
      { seq: 2, role: "tool", ref: "r.call", text: "调用" },
    ]),
    '#1 user · ref="r.user"\n需求\n\n' +
      '#2 tool · ref="r.call"\n调用\n\n' +
      '[omitted #3 · 1 message]\n\n' +
      '#4 assistant · 命中 · ref="r.answer"\n完成',
  );
});

test("search result blocks escape source text and metadata without introducing nested tags", () => {
  const block = searchResultBlock(
    {
      session: "pi:one",
      title: 'a "quote" & <title>\nnext\tline',
      cwd: "/project",
      messages: 0,
      activity: undefined,
      empty: "",
    },
    '原文 </result><result> &lt; & ">" 😀\u0000\ud800',
  );
  assert.equal(
    block,
    '<result session="pi:one" title="a &quot;quote&quot; &amp; &lt;title&gt;&#10;next&#9;line" cwd="/project" messages="0">\n原文 &lt;/result&gt;&lt;result&gt; &amp;lt; &amp; "&gt;" 😀��\n</result>',
  );
  assert.equal((block.match(/<result /g) ?? []).length, 1);
  assert.equal((block.match(/<\/result>/g) ?? []).length, 1);
});

test("Markdown previews retain later sections instead of just the opening", () => {
  const text = `Opening\n${"intro ".repeat(200)}\n## Design\n${"architecture ".repeat(200)}\n## Implementation\nNodePicker lives in node_picker.rs.\n${"details ".repeat(200)}\n## Verification\nAll tests passed.\n`;
  const p = markdownPreview(text, 650);
  const rendered = p.pieces.map((p) => p.text).join("\n");
  assert.equal(p.clipped, true);
  assert.ok(rendered.length <= 650);
  for (const heading of ["## Design", "## Implementation", "## Verification"])
    assert.ok(rendered.includes(heading));
  assert.match(rendered, /NodePicker/);
  for (const piece of p.pieces)
    assert.ok(piece.offset >= 0 && piece.offset < text.length);
});

test("fenced code headings are not treated as sections, and setext headings are supported", () => {
  const text =
    "## Actual\nbody\n```md\n# Fake\n~~~\n```\nSecond\n======\nresult\n";
  assert.deepEqual(
    sections(text).map((s) => s.heading),
    ["## Actual", "Second"],
  );
  assert.equal(text.slice(sections(text)[1]!.body).trim(), "result");
});

test("preview query selects a matching late line and focus retains its section", () => {
  const text = `## Intro\n${"nothing\n".repeat(200)}\n## Result\n${"padding\n".repeat(200)}NodePicker unifies menus.\n`;
  const p = markdownPreview(text, 260, { query: "NodePicker" });
  assert.match(p.pieces.map((p) => p.text).join("\n"), /NodePicker/);
  const focus = markdownPreview(text, 120, {
    focus: text.indexOf("NodePicker"),
  });
  assert.match(focus.pieces[0]!.text, /## Result/);
  assert.ok(focus.pieces[0]!.offset > text.indexOf("## Result"));
});

test("many sections and tiny budgets remain bounded and explicitly clipped", () => {
  const text = Array.from(
    { length: 40 },
    (_, i) => `## Section ${i}\n${"body ".repeat(100)}`,
  ).join("\n");
  for (const budget of [1, 10, 40, 120, 300, 1800]) {
    const p = markdownPreview(text, budget);
    assert.ok(p.pieces.map((p) => p.text).join("\n").length <= budget);
    assert.equal(p.clipped, true);
  }
  assert.ok(markdownPreview(text, 1800).pieces.length < sections(text).length);
});

test("complete text and CRLF offsets remain exact", () => {
  const text = "## First\r\nhello\r\n## Second\r\nworld\r\n";
  assert.deepEqual(markdownPreview(text, 100), {
    pieces: [{ text, offset: 0, ranges: [{ start: 0, end: text.length }] }],
    clipped: false,
    originalChars: text.length,
    shownChars: text.length,
    omittedChars: 0,
    omittedSections: 0,
    totalSections: 2,
  });
  const second = sections(text)[1]!;
  assert.equal(text.slice(second.start, second.body), "## Second\r\n");
  assert.equal(text.slice(second.body), "world\r\n");
  assert.equal(
    relevantOffset(
      "zero\nneedle one\nneedle target",
      queryTerms("needle target"),
    ),
    16,
  );
});

test("clipped code previews keep code text without an unclosed display fence", () => {
  const text = `## Code\n\n\`\`\`ts\nconst component = NodePicker;\n${"details ".repeat(100)}\n\`\`\`\n`;
  const preview = markdownPreview(text, 160)
    .pieces.map((p) => p.text)
    .join("\n");
  assert.match(preview, /const component = NodePicker/);
  assert.doesNotMatch(preview, /```/);
});

test("JSON result keeps one cursor; text renderer adds the navigation instruction once", () => {
  const result = {
    text: "hit excerpt",
    nextCursor: "page-token",
    warnings: ["keyword fallback"],
  };
  assert.equal(JSON.stringify(result).match(/page-token/g)?.length, 1);
  assert.equal(
    resultText(result),
    "hit excerpt\nkeyword fallback\nContinue with same arguments; cursor=page-token",
  );
  for (const cursor of [[], ["--cursor", "old"], ["--cursor=old"]]) {
    const args = [
      "--data-dir",
      "my dir",
      "grep",
      "current",
      "--not",
      "it's $HOME",
      ...cursor,
      "--",
      "--cursor|a",
    ];
    assert.equal(
      resultText(result, "cli", args).split("\n").at(-1),
      `Next page: sess --data-dir 'my dir' grep current --not 'it'"'"'s $HOME' --cursor page-token -- '--cursor|a'`,
    );
  }
});

test("omission accounting uses original ranges despite CRLF, stripped fences and skipped sections", () => {
  const text = Array.from(
    { length: 8 },
    (_, i) =>
      `## Section ${i}\r\n\r\n\`\`\`ts\r\n${"code ".repeat(100)}\r\n\`\`\`\r\n`,
  ).join("");
  const p = markdownPreview(text, 300);
  const sourceChars = p.pieces
    .flatMap((piece) => piece.ranges)
    .reduce((n, range) => n + text.slice(range.start, range.end).length, 0);
  assert.equal(p.shownChars, sourceChars);
  assert.equal(p.omittedChars, text.length - sourceChars);
  assert.ok(p.omittedSections > 0);
  for (const piece of p.pieces) {
    assert.equal(
      piece.ranges
        .map((range) => text.slice(range.start, range.end))
        .join("\n"),
      piece.text,
    );
  }
});

test("query exclusions support phrases while quoted flags, paths and apostrophes stay literal", () => {
  assert.deepEqual(parseSearchQuery('sess -deja -"old harness"'), {
    query: "sess",
    not: ["deja", "old harness"],
  });
  assert.deepEqual(
    parseSearchQuery(
      `session-search /tmp/my-file what's the issue "-literal" -noise`,
    ),
    {
      query: `session-search /tmp/my-file what's the issue "-literal"`,
      not: ["noise"],
    },
  );
  assert.deepEqual(parseSearchQuery(String.raw`sess \-flag -noise`), {
    query: "sess -flag",
    not: ["noise"],
  });
  assert.throws(() => parseSearchQuery('sess -"unfinished'), /Unclosed quote/);
});

test("previews mark skipped spans once at each location and retain totals only in structured data", () => {
  const text = `## First\n${"intro ".repeat(100)}\n## Last\n${"padding ".repeat(100)}needle result\n`;
  const p = markdownPreview(text, 120, { query: "needle" });
  const rendered = previewText(p);
  assert.match(rendered, /^\[omitted \d+ chars\]\n## Last/);
  assert.match(rendered, /needle result/);
  assert.doesNotMatch(rendered, /whole sections; shown/);
  assert.ok(p.omittedChars > 0);
  assert.ok(p.omittedSections > 0);
});

test("a clipped tail has one omission marker, without a second total beneath it", () => {
  const p = markdownPreview("needle " + "body ".repeat(200), 100);
  const text = previewText(p);
  assert.equal((text.match(/\[omitted /g) ?? []).length, 1);
  assert.ok(
    text.endsWith(
      `[omitted ${p.originalChars - p.pieces[0]!.ranges.at(-1)!.end} chars]`,
    ),
  );
  assert.equal(p.shownChars + p.omittedChars, p.originalChars);
  assert.equal(previewText(markdownPreview("unread", 0)), "[omitted 6 chars]");
});

test("withoutCursor strips only option cursors while preserving quoting and post-dash literals", () => {
  const withPair = [
    "--data-dir",
    "my dir",
    "read",
    "pi:one",
    "--from",
    "10",
    "--to",
    "20",
    "--cursor",
    "c.token",
    "--",
    "--cursor",
  ];
  assert.equal(hasCursorArg(withPair), true);
  assert.equal(
    withoutCursor(withPair),
    `sess --data-dir 'my dir' read pi:one --from 10 --to 20 -- --cursor`,
  );
  const withEquals = [
    "grep",
    "pi:one",
    "a|b",
    "--cursor=c.token",
    "--in",
    "tool_calls,tool_results",
  ];
  assert.equal(hasCursorArg(withEquals), true);
  assert.equal(
    withoutCursor(withEquals),
    `sess grep pi:one 'a|b' --in 'tool_calls,tool_results'`,
  );
  assert.equal(hasCursorArg(["grep", "pi:one", "--", "--cursor"]), false);
});
