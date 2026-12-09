import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github/workflows/review-thread-resolution.yml");

const BEFORE = `name: Review Thread Resolution

on:
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  schedule:
    - cron: "17 18 * * *"
  workflow_dispatch:
    inputs:
      pr_number:
        description: PR number to refresh. Leave empty to refresh all open main PRs.
        required: false
        type: string
      wait_for_other_checks:
        description: Wait for other PR checks before evaluating review threads.
        required: false
        default: true
        type: boolean

jobs:
  refresh:
    uses: j5ik2o/ci/.github/workflows/review-thread-resolution.yml@v1
`;

const SKIP_BOT_NO_BODY_IF = `\${{ github.event_name != 'pull_request_review'
|| github.event.action != 'submitted'
|| github.event.review.body != ''
|| github.event.sender.type != 'Bot' }}`;

const TOKEN_RE = /\s*(?:('(?:[^']|'')*')|(&&|\|\||==|!=|[!().])|([A-Za-z_][A-Za-z0-9_-]*))/y;

function tokenize(source) {
  const text = source
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .trim();
  const tokens = [];
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < text.length) {
    const match = TOKEN_RE.exec(text);
    if (!match) {
      throw new Error(`Unexpected token in expression: ${text.slice(TOKEN_RE.lastIndex, TOKEN_RE.lastIndex + 20)}`);
    }
    if (match[1] !== undefined) tokens.push({ kind: "str", text: match[1] });
    else if (match[2] !== undefined) tokens.push({ kind: "op", text: match[2] });
    else tokens.push({ kind: "name", text: match[3] });
  }
  return tokens;
}

function isTruthy(value) {
  return value !== null && value !== undefined && value !== false && value !== 0 && value !== "";
}

function looseEqual(left, right) {
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return (left ?? "") === (right ?? "");
}

function createEvaluator(tokens, context) {
  let index = 0;
  const peek = () => tokens[index];
  const consume = (expected) => {
    const token = tokens[index];
    if (!token || (expected !== undefined && token.text !== expected)) {
      throw new Error(`Expected ${expected ?? "token"}, got ${token?.text ?? "EOF"}`);
    }
    index += 1;
    return token;
  };

  function parsePrimary() {
    const token = peek();
    if (!token) throw new Error("Unexpected end of expression");
    if (token.kind === "op" && token.text === "(") {
      consume("(");
      const value = parseOr();
      consume(")");
      return value;
    }
    if (token.kind === "str") {
      consume();
      return token.text.slice(1, -1).replace(/''/g, "'");
    }
    if (token.kind === "name") {
      consume();
      if (token.text === "true") return true;
      if (token.text === "false") return false;
      if (token.text === "null") return null;
      let current = context[token.text];
      while (peek()?.kind === "op" && peek().text === ".") {
        consume(".");
        const prop = consume().text;
        current = current && typeof current === "object" ? current[prop] : undefined;
      }
      return current;
    }
    throw new Error(`Unexpected token: ${token.text}`);
  }

  function parseUnary() {
    if (peek()?.kind === "op" && peek().text === "!") {
      consume("!");
      return !isTruthy(parseUnary());
    }
    return parsePrimary();
  }

  function parseEquality() {
    let left = parseUnary();
    while (peek()?.kind === "op" && (peek().text === "==" || peek().text === "!=")) {
      const op = consume().text;
      const right = parseUnary();
      const eq = looseEqual(left, right);
      left = op === "==" ? eq : !eq;
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek()?.kind === "op" && peek().text === "&&") {
      consume("&&");
      const right = parseEquality();
      left = isTruthy(left) ? right : left;
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.kind === "op" && peek().text === "||") {
      consume("||");
      const right = parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  }

  const value = parseOr();
  if (index !== tokens.length) {
    throw new Error(`Trailing token: ${tokens[index].text}`);
  }
  return value;
}

function evaluateExpression(expr, context) {
  return createEvaluator(tokenize(expr), context);
}

function parseInlineList(raw) {
  const match = raw.match(/^\[(.*)\]$/);
  if (!match) return null;
  return match[1]
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function parseWorkflow(source) {
  const lines = source.split(/\r?\n/);
  const triggers = {};
  let section = null;
  let currentTrigger = null;
  let inRefresh = false;
  let refreshIf = undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^[a-zA-Z0-9_-]+:/.test(line)) {
      section = line.split(":")[0];
      currentTrigger = null;
      inRefresh = false;
      continue;
    }

    if (section === "on") {
      const triggerMatch = line.match(/^  ([a-zA-Z0-9_-]+):(.*)$/);
      if (triggerMatch) {
        currentTrigger = triggerMatch[1];
        triggers[currentTrigger] = {};
        continue;
      }
      if (currentTrigger) {
        const propMatch = line.match(/^    (types|branches):\s*(.+)$/);
        if (propMatch) {
          triggers[currentTrigger][propMatch[1]] = parseInlineList(propMatch[2].trim());
        }
      }
    }

    if (section === "jobs") {
      const jobMatch = line.match(/^  ([a-zA-Z0-9_-]+):$/);
      if (jobMatch) {
        inRefresh = jobMatch[1] === "refresh";
        continue;
      }
      if (inRefresh) {
        const ifMatch = line.match(/^    if:\s*(.*)$/);
        if (ifMatch) {
          const rest = ifMatch[1].trim();
          if (rest === ">-" || rest === ">" || rest === "|-" || rest === "|") {
            const blockLines = [];
            while (i + 1 < lines.length && (/^      /.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
              i += 1;
              if (lines[i].trim()) blockLines.push(lines[i].trim());
            }
            refreshIf = blockLines.join(" ");
          } else {
            refreshIf = rest;
          }
        }
      }
    }
  }

  return { on: triggers, jobs: { refresh: { if: refreshIf } } };
}

const sender = (login) => ({
  login,
  type: login.endsWith("[bot]") ? "Bot" : "User",
});

const prEvent = (action, login, changes) => ({
  action,
  sender: sender(login),
  pull_request: { number: 42 },
  ...(changes ? { changes } : {}),
});

const reviewEvent = (action, login, body) => ({
  action,
  sender: sender(login),
  review: { body },
  pull_request: { number: 42 },
});

const commentEvent = (action, login) => ({
  action,
  sender: sender(login),
  comment: { body: "comment" },
});

const EVENTS = [
  { name: "PR を開く", event: "pull_request", payload: prEvent("opened", "j5ik2o"), expected: ["evaluated"] },
  { name: "人の push", event: "pull_request", payload: prEvent("synchronize", "j5ik2o"), expected: ["evaluated"] },
  { name: "ボットの push", event: "pull_request", payload: prEvent("synchronize", "dependabot[bot]"), expected: ["evaluated"] },
  { name: "PR を開き直す", event: "pull_request", payload: prEvent("reopened", "j5ik2o"), expected: ["evaluated"] },
  {
    name: "base を main に付け替える",
    event: "pull_request",
    payload: prEvent("edited", "j5ik2o", { base: { ref: { from: "feature" } } }),
    expected: ["evaluated"],
  },
  {
    name: "PR 本文の編集",
    event: "pull_request",
    payload: prEvent("edited", "j5ik2o", { body: { from: "old" } }),
    expected: ["skipped", "no run"],
  },
  {
    name: "PR タイトルの編集",
    event: "pull_request",
    payload: prEvent("edited", "j5ik2o", { title: { from: "old" } }),
    expected: ["skipped", "no run"],
  },
  {
    name: "ボットの本文ありレビュー",
    event: "pull_request_review",
    payload: reviewEvent("submitted", "coderabbitai[bot]", "Actionable comments posted: 1"),
    expected: ["evaluated"],
  },
  {
    name: "ボットの本文なしレビュー",
    event: "pull_request_review",
    payload: reviewEvent("submitted", "coderabbitai[bot]", ""),
    expected: ["evaluated"],
  },
  {
    name: "ボットの本文 null レビュー",
    event: "pull_request_review",
    payload: reviewEvent("submitted", "coderabbitai[bot]", null),
    expected: ["evaluated"],
  },
  {
    name: "レビューの編集",
    event: "pull_request_review",
    payload: reviewEvent("edited", "j5ik2o", "updated"),
    expected: ["evaluated"],
  },
  {
    name: "レビューの却下",
    event: "pull_request_review",
    payload: reviewEvent("dismissed", "coderabbitai[bot]", null),
    expected: ["evaluated"],
  },
  {
    name: "スレッドへの返信コメント",
    event: "pull_request_review_comment",
    payload: commentEvent("created", "coderabbitai[bot]"),
    expected: ["no run"],
  },
  {
    name: "トップレベルコメント作成",
    event: "issue_comment",
    payload: commentEvent("created", "j5ik2o"),
    expected: ["no run"],
  },
  {
    name: "ボット要約コメント編集",
    event: "issue_comment",
    payload: commentEvent("edited", "coderabbitai[bot]"),
    expected: ["no run"],
  },
  { name: "定期再評価", event: "schedule", payload: {}, expected: ["evaluated"] },
  { name: "手動再評価", event: "workflow_dispatch", payload: {}, expected: ["evaluated"] },
];

function outcome(workflow, { event, payload }) {
  if (!(event in workflow.on)) return "no run";
  const types = workflow.on[event]?.types;
  if (typeof payload.action === "string" && types && !types.includes(payload.action)) {
    return "no run";
  }
  const jobIf = workflow.jobs.refresh.if;
  if (jobIf === undefined) return "evaluated";
  const context = { github: { event_name: event, event: payload }, inputs: {} };
  return isTruthy(evaluateExpression(jobIf, context)) ? "evaluated" : "skipped";
}

function violations(workflow) {
  return EVENTS.filter((e) => !e.expected.includes(outcome(workflow, e))).map(
    (e) => `${e.name}: ${outcome(workflow, e)} (expected ${e.expected.join(" or ")})`,
  );
}

function readCurrentWorkflow() {
  return parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf-8"));
}

describe("Review Thread Resolution workflow trigger contract", () => {
  it("subscribes only to PR events, schedule, and workflow_dispatch with base-only edit filter", () => {
    const workflow = readCurrentWorkflow();
    assert.equal("issue_comment" in workflow.on, false);
    assert.equal("pull_request_review_comment" in workflow.on, false);
    assert.deepEqual(workflow.on.pull_request?.branches, ["main"]);
    assert.deepEqual(workflow.on.pull_request?.types, ["opened", "synchronize", "reopened", "edited"]);
    assert.deepEqual(workflow.on.pull_request_review?.types, ["submitted", "edited", "dismissed"]);
    assert.equal("schedule" in workflow.on, true);
    assert.equal("workflow_dispatch" in workflow.on, true);
    assert.deepEqual(violations(workflow), []);
  });

  it("negative control: previous workflow fails on comments, pushes, and retargets", () => {
    assert.deepEqual(violations(parseWorkflow(BEFORE)), [
      "PR を開く: no run (expected evaluated)",
      "人の push: no run (expected evaluated)",
      "ボットの push: no run (expected evaluated)",
      "PR を開き直す: no run (expected evaluated)",
      "base を main に付け替える: no run (expected evaluated)",
      "スレッドへの返信コメント: evaluated (expected no run)",
      "トップレベルコメント作成: evaluated (expected no run)",
      "ボット要約コメント編集: evaluated (expected no run)",
    ]);
  });

  it("negative control: omitting edited from pull_request misses base retarget to main", () => {
    const workflow = readCurrentWorkflow();
    workflow.on.pull_request = { branches: ["main"], types: ["opened", "synchronize", "reopened"] };
    workflow.jobs.refresh.if = undefined;
    assert.deepEqual(violations(workflow), ["base を main に付け替える: no run (expected evaluated)"]);
  });

  it("negative control: omitting refresh.if evaluates body and title edits", () => {
    const workflow = readCurrentWorkflow();
    workflow.jobs.refresh.if = undefined;
    assert.deepEqual(violations(workflow), [
      "PR 本文の編集: evaluated (expected skipped or no run)",
      "PR タイトルの編集: evaluated (expected skipped or no run)",
    ]);
  });

  it("negative control: skipping bot reviews with empty body misses new threads", () => {
    const workflow = readCurrentWorkflow();
    workflow.jobs.refresh.if = SKIP_BOT_NO_BODY_IF;
    assert.deepEqual(violations(workflow), [
      "PR 本文の編集: evaluated (expected skipped or no run)",
      "PR タイトルの編集: evaluated (expected skipped or no run)",
      "ボットの本文なしレビュー: skipped (expected evaluated)",
      "ボットの本文 null レビュー: skipped (expected evaluated)",
    ]);
  });
});
