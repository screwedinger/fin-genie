import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse, stringify } from "lossless-json";
import { requestChatV2 } from "../src/features/ai-v2/api.js";
import { compareExact } from "../src/features/ai-v2/decimal.js";
import { decodeChat } from "../src/features/ai-v2/contracts.js";
import { readChatEvents } from "../src/features/ai-v2/eventStream.js";
import { createAiCooldown } from "../src/features/ai-v2/cooldown.js";
import { prepareScenario } from "../src/features/ai-v2/scenario.js";
import {
  activeTurns,
  completedHistory,
  createConversation,
} from "../src/features/assistant/conversation.js";
import { createSummarySession } from "../src/features/summary/summaryService.js";

const documentId = "30000000-0000-4000-8000-000000000001";
const scope = {
  documentId,
  workspaceId: "owned",
  token: "scoped",
  message: "Review my statement",
  history: [],
};
const fixture = (name) =>
  parse(
    readFileSync(
      new URL(`../../contracts/examples/ai-v2/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const examples = fixture("chat-blocks");
const answer = (name) => decodeChat(stringify(examples[name].response), scope);
const frames = (events, nl = "\n") =>
  events
    .map(
      ({ event, data }) =>
        `event: ${event}${nl}data: ${stringify(data)}${nl}${nl}`,
    )
    .join("");
function stream(raw, chunkSize = 17) {
  const bytes = new TextEncoder().encode(raw);
  let index = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (index >= bytes.length) controller.close();
        else {
          controller.enqueue(bytes.slice(index, index + chunkSize));
          index += chunkSize;
        }
      },
    }),
    { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

test("all nine generated block types validate with exact tokens and document-bound evidence", () => {
  const types = new Set(
    Object.keys(examples).flatMap((name) =>
      answer(name).blocks.map(({ type }) => type),
    ),
  );
  assert.deepEqual([...types].sort(), [
    "chart",
    "findings",
    "metrics",
    "recommendations",
    "scenario",
    "table",
    "text",
    "transactions",
    "unavailable",
  ]);
  const raw = stringify(examples.debits.response).replace(
    /"value":2400(?:\.00)?/,
    '"value":9007199254740993.123456',
  );
  assert.equal(
    decodeChat(raw, scope).blocks[1].items[0].value,
    "9007199254740993.123456",
  );
  const badSources = stringify(examples.transactions.response).replaceAll(
    documentId,
    "another-document",
  );
  assert.throws(() => decodeChat(badSources, scope));
  assert.throws(() =>
    decodeChat(
      raw.replace("9007199254740993.123456", '"9007199254740993.123456"'),
      scope,
    ),
  );
  const duplicate = examples.debits.response.blocks[0];
  assert.throws(() =>
    decodeChat(
      stringify({
        ...examples.debits.response,
        blocks: [duplicate, duplicate],
      }),
      scope,
    ),
  );
});

test("scenario results match the fixtures, round only the reduction, and fail closed", () => {
  for (const name of [
    "total_scenario",
    "category_scenario",
    "recurring_scenario",
  ]) {
    const block = answer(name).blocks.find(({ type }) => type === "scenario");
    const model = prepareScenario(block);
    assert.ok(model, name);
    const output = model.calculate(model.initial);
    for (const { key, value } of block.results)
      assert.equal(compareExact(output[key], value), 0);
    assert.equal(
      prepareScenario({ ...block, operation: "evaluate_arbitrary_formula" }),
      null,
    );
    block.results[0].value = "1234";
    assert.equal(prepareScenario(block), null);
  }
  const scenario = answer("total_scenario").blocks[1];
  const model = prepareScenario(scenario);
  assert.deepEqual(model.calculate("100"), {
    estimated_savings: "2400",
    projected_total_debit: "0",
    projected_net_cash_flow: "1500",
  });
  for (const percent of ["101", "-1", "1e1", "0.001", "20+20", ""])
    assert.equal(model.calculate(percent), null);
  const inputs = Object.fromEntries(
    scenario.verified_inputs.map((item) => [item.key, item]),
  );
  const results = Object.fromEntries(
    scenario.results.map((item) => [item.key, item]),
  );
  inputs.target_spend.value = "9007199254740993.1234";
  inputs.current_total_debit.value = "9007199254740993.1234";
  inputs.current_net_cash_flow.value = "-0.005";
  scenario.parameters[0].current_value = "0";
  results.estimated_savings.value = "0";
  results.projected_total_debit.value = "9007199254740993.1234";
  results.projected_net_cash_flow.value = "-0.005";
  assert.equal(
    prepareScenario(scenario).calculate("100").projected_net_cash_flow,
    "9007199254740993.1184",
  );
  inputs.target_spend.value = "0.005";
  assert.equal(
    prepareScenario(scenario).calculate("99.99").estimated_savings,
    "0",
  );
  assert.equal(
    prepareScenario(scenario).calculate("100").estimated_savings,
    "0.005",
  );
  inputs.target_spend.value = "0.03";
  assert.equal(
    prepareScenario(scenario).calculate("50").estimated_savings,
    "0.02",
  );
});

test("SSE reads fragmented CRLF and Unicode, reports real progress and ignores late events", async () => {
  const { events } = fixture("sse-success");
  const labels = [];
  events.at(-1).data.text += " ✓";
  const reply = await readChatEvents(
    stream(
      `: heartbeat\r\n\r\n${frames(events, "\r\n")}${frames([{ event: "verifying", data: {} }])}`,
      1,
    ),
    { documentId, onProgress: (label) => labels.push(label) },
  );
  assert.match(reply.text, /✓$/);
  assert.deepEqual(labels, [
    "Workspace document loaded",
    "Checking spending categories",
    "Verifying figures and evidence",
  ]);
});

test("SSE withholds answers on terminal, malformed, interrupted and aborted streams", async () => {
  const { events } = fixture("sse-error");
  await assert.rejects(readChatEvents(stream(frames(events)), scope), {
    code: "ai_validation_failed",
  });
  await assert.rejects(
    readChatEvents(stream(frames(events.slice(0, -1))), scope),
    { code: "interrupted_chat_stream" },
  );
  await assert.rejects(
    readChatEvents(
      stream('event: done\ndata: {"text":"Unverified INR 1"}\n\n'),
      scope,
    ),
    { code: "invalid_chat_response" },
  );
  await assert.rejects(
    readChatEvents(
      stream(
        frames([
          {
            event: "error",
            data: { code: "rate_limit_exceeded", message: "Throttled" },
          },
        ]),
      ),
      scope,
    ),
    { status: 429 },
  );
  const controller = new AbortController();
  let canceled = false;
  const pending = readChatEvents(
    new Response(
      new ReadableStream({
        cancel() {
          canceled = true;
        },
      }),
      {
        headers: { "Content-Type": "text/event-stream" },
      },
    ),
    { ...scope, signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(canceled, true);
});

test("chat JSON and SSE use captured authentication and never replay failed requests", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.endsWith("/workspaces/owned/chat/v2"));
    assert.equal(options.headers.Authorization, "Bearer scoped");
    assert.equal(options.headers.Accept, "application/json");
    assert.deepEqual(JSON.parse(options.body), {
      message: scope.message,
      history: [],
    });
    return new Response(stringify(examples.debits.response), {
      headers: { "Content-Type": "application/json" },
    });
  });
  assert.deepEqual(
    await requestChatV2({ ...scope, transport: "json" }),
    answer("debits"),
  );
  mock.mock.mockImplementation(async (url, options) => {
    assert.ok(url.endsWith("/workspaces/owned/chat/v2/stream"));
    assert.equal(options.headers.Authorization, "Bearer scoped");
    assert.equal(options.headers.Accept, "text/event-stream");
    const { response, http_status: status } = fixture("sse-preflight-error");
    return Response.json(response, { status: Number(status.toString()) });
  });
  await assert.rejects(requestChatV2({ ...scope, transport: "stream" }), {
    status: 404,
    code: "workspace_not_found",
  });
  assert.equal(mock.mock.callCount(), 2);
});

test("active-thread context is paired and bounded, and edits fork without stale subsequent answers", async () => {
  const chat = createConversation(createAiCooldown(), "owned", "2.0");
  const requests = [];
  async function ask(message, signal, processing) {
    requests.push({ message, signal, ...processing });
    return { text: `Answer to ${message}` };
  }
  chat.send("First question", ask);
  await Promise.resolve();
  chat.send("Second question", ask);
  await Promise.resolve();
  chat.send("Third question", ask);
  await Promise.resolve();
  const original = chat.getSnapshot().activeId;
  assert.equal(requests[2].history.length, 4);
  chat.edit(activeTurns(chat.getSnapshot())[1].id, "Second revised", ask);
  assert.deepEqual(requests[3].history, [
    { role: "user", content: "First question" },
    { role: "assistant", content: "Answer to First question" },
  ]);
  await Promise.resolve();
  assert.notEqual(chat.getSnapshot().activeId, original);
  assert.equal(activeTurns(chat.getSnapshot()).length, 2);
  chat.switchChat(original);
  assert.equal(activeTurns(chat.getSnapshot()).length, 3);
  chat.newChat();
  chat.send("Fresh", ask);
  assert.deepEqual(requests.at(-1).history, []);
  const history = completedHistory(
    Array.from({ length: 30 }, (_, id) => ({
      message: `Q${id}`,
      status: "answered",
      response: { text: "🧾".repeat(5000) },
    })),
  );
  assert.equal(history.length, 4);
  assert.equal(Array.from(history[1].content).length, 4000);
  assert.equal(history[0].content, "Q28");
  assert.equal(
    completedHistory(
      Array.from({ length: 30 }, () => ({
        message: "short",
        status: "answered",
        response: { text: "short" },
      })),
    ).length,
    20,
  );
});

test("Stop cancels the originating chat when another is open, ignores late results and permits explicit retry", async () => {
  const chat = createConversation(createAiCooldown(), "owned", "2.0");
  let resolve, context, originalSignal;
  chat.send("Question", (_, signal, processing) => {
    originalSignal = signal;
    context = processing;
    return new Promise((done) => {
      resolve = done;
    });
  });
  const oldChat = chat.getSnapshot().activeId;
  context.onProgress("Checking spending categories");
  assert.deepEqual(activeTurns(chat.getSnapshot())[0].activity, [
    "Checking spending categories",
  ]);
  chat.newChat();
  chat.stop();
  assert.equal(originalSignal.aborted, true);
  context.onProgress("Late private progress");
  resolve(answer("debits"));
  await Promise.resolve();
  chat.switchChat(oldChat);
  const stopped = activeTurns(chat.getSnapshot())[0];
  assert.equal(stopped.failure.message, "Generation stopped.");
  assert.equal(stopped.response, undefined);
  assert.deepEqual(stopped.activity, ["Checking spending categories"]);
  chat.retry(stopped.id, async (_, __, { history }) => {
    assert.deepEqual(history, []);
    return answer("debits");
  });
  await Promise.resolve();
  assert.equal(activeTurns(chat.getSnapshot())[0].status, "answered");
});

test("Summary and Assistant share an allowance deadline across workspaces in one account", async () => {
  const cooldown = createAiCooldown();
  const chat = createConversation(cooldown, "workspace-a", "2.0");
  const summary = createSummarySession({
    cooldown,
    request: async () => {
      throw Object.assign(new Error("Throttled"), {
        status: 429,
        retryAfter: "9",
      });
    },
  });
  summary.setContext("doc", "account");
  await summary.generate("doc", "workspace-b", documentId);
  assert.ok(cooldown.getSnapshot() > Date.now());
  assert.equal(
    chat.send("Question", () => assert.fail("Cooldown must block work")),
    false,
  );
  assert.equal(
    createConversation(createAiCooldown(), "workspace-a", "2.0").getSnapshot()
      .retryAt,
    0,
  );
});
