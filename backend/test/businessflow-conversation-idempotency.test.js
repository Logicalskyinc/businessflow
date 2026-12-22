import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createConversationRouter } from "../src/modules/business-intelligence/conversation.routes.js";
import { GreyIntegrationError } from "../src/modules/business-intelligence/grey-client.js";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const BUSINESS_ID = "22222222-2222-4222-8222-222222222222";
const CONVERSATION_ID = "33333333-3333-4333-8333-333333333333";
const GREY_CONVERSATION_ID = "44444444-4444-4444-8444-444444444444";
const MESSAGE_ID = "55555555-5555-4555-8555-555555555555";

function createHarness({ greySender } = {}) {
  const state = {
    conversation: {
      id: CONVERSATION_ID,
      business_id: BUSINESS_ID,
      title: "New conversation",
      grey_conversation_id: GREY_CONVERSATION_ID,
      grey_initialization_message_id: MESSAGE_ID
    },
    messages: [],
    greyCalls: [],
    activeLease: null,
    nextMessageNumber: 1,
    enqueueNumber: 1
  };
  const nextMessageId = () =>
    "55555555-5555-4555-8555-" + String(state.nextMessageNumber++).padStart(12, "0");

  const supabase = {
    from(table) {
      let operation = "select";
      let payload;
      const filters = {};
      const lteFilters = {};
      let orderBy = null;
      let orderAscending = true;
      let limitValue = null;
      const query = {
        select() { return query; },
        insert(value) { operation = "insert"; payload = value; return query; },
        update(value) { operation = "update"; payload = value; return query; },
        eq(column, value) { filters[column] = value; return query; },
        lte(column, value) { lteFilters[column] = value; return query; },
        order(column, options = {}) { orderBy = column; orderAscending = options.ascending !== false; return query; },
        limit(value) { limitValue = value; return query; },
        async single() {
          return { data: null, error: null };
        },
        async maybeSingle() {
          if (table === "businessflow_conversations") {
            return { data: state.conversation.id === filters.id ? state.conversation : null, error: null };
          }
          if (table === "businessflow_messages") {
            const message = state.messages.find(item =>
              Object.entries(filters).every(([key, value]) => item[key] === value)
            );
            return { data: message ?? null, error: null };
          }
          return { data: null, error: null };
        },
        then(resolve, reject) {
          if (table === "businessflow_conversations" && operation === "update") {
            Object.assign(state.conversation, payload);
            return Promise.resolve({ data: null, error: null }).then(resolve, reject);
          }
          if (table === "businessflow_messages" && operation === "select") {
            let rows = state.messages.filter(item =>
              Object.entries(filters).every(([key, value]) => item[key] === value) &&
              Object.entries(lteFilters).every(([key, value]) => item[key] <= value)
            );
            if (orderBy) rows = rows.sort((a, b) =>
              (a[orderBy] ?? 0) < (b[orderBy] ?? 0) ? (orderAscending ? -1 : 1) :
              (a[orderBy] ?? 0) > (b[orderBy] ?? 0) ? (orderAscending ? 1 : -1) : 0
            );
            if (limitValue !== null) rows = rows.slice(0, limitValue);
            return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        }
      };
      return query;
    },
    async rpc(name, args) {
      if (name === "businessflow_enqueue_conversation_message") {
        const existing = state.messages.find(item =>
          item.conversation_id === args.p_conversation_id &&
          item.client_message_id === args.p_client_message_id
        );
        if (existing) return { data: existing, error: null };
        const message = {
          id: nextMessageId(),
          conversation_id: args.p_conversation_id,
          created_by: args.p_user_id,
          role: "user",
          content: args.p_content,
          client_message_id: args.p_client_message_id,
          assistant_mode: "grey",
          conversation_sequence: state.enqueueNumber++,
          created_at: new Date().toISOString()
        };
        state.messages.push(message);
        return { data: message, error: null };
      }
      if (name === "businessflow_reset_stale_grey_conversation") {
        if (state.conversation.grey_conversation_id !== args.p_stale_grey_conversation_id ||
            state.activeLease?.token !== args.p_processing_token) return { data: false, error: null };
        state.conversation.grey_conversation_id = null;
        state.conversation.grey_initialization_message_id = args.p_message_id;
        return { data: true, error: null };
      }
      if (name === "businessflow_claim_grey_initialization") {
        const token = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        return { data: { status: "claimed", token, message_id: args.p_message_id }, error: null };
      }
      if (name === "businessflow_complete_grey_initialization") {
        state.conversation.grey_conversation_id = args.p_grey_conversation_id;
        return { data: true, error: null };
      }
      if (name === "businessflow_set_message_context") return { data: {}, error: null };
      if (name === "businessflow_claim_conversation_message") {
        if (state.messages.some(item => item.reply_to_message_id === args.p_message_id)) {
          return { data: { status: "completed" }, error: null };
        }
        const target = state.messages.find(item => item.id === args.p_message_id);
        const earlierPending = state.messages.some(item =>
          item.role === "user" &&
          item.conversation_id === args.p_conversation_id &&
          item.conversation_sequence < target.conversation_sequence &&
          !state.messages.some(reply => reply.reply_to_message_id === item.id)
        );
        if (earlierPending || state.activeLease) return { data: { status: "busy" }, error: null };
        const token = "aaaaaaaa-aaaa-4aaa-8aaa-" + String(state.nextMessageNumber).padStart(12, "0");
        state.activeLease = { token, messageId: args.p_message_id };
        return { data: { status: "claimed", token }, error: null };
      }
      if (name === "businessflow_complete_conversation_message") {
        if (!state.activeLease ||
            state.activeLease.token !== args.p_token ||
            state.activeLease.messageId !== args.p_message_id) {
          return { data: null, error: { code: "55000", message: "conversation_processing_lease_lost" } };
        }
        const existing = state.messages.find(item => item.reply_to_message_id === args.p_message_id);
        if (existing) return { data: existing, error: null };
        const assistant = {
          id: nextMessageId(),
          conversation_id: args.p_conversation_id,
          role: "assistant",
          content: args.p_content,
          assistant_mode: args.p_assistant_mode,
          reply_to_message_id: args.p_message_id,
          created_at: new Date().toISOString()
        };
        state.messages.push(assistant);
        state.activeLease = null;
        return { data: assistant, error: null };
      }
      if (name === "businessflow_release_conversation_message") {
        if (state.activeLease?.token === args.p_token) state.activeLease = null;
        return { data: true, error: null };
      }
      throw new Error("Unexpected RPC: " + name);
    }
  };

  const app = express();
  app.use(express.json());
  app.use("/conversations", createConversationRouter({
    authenticate: (req, _res, next) => {
      req.user = { id: USER_ID };
      req.supabase = supabase;
      next();
    },
    workspaceContextBuilder: async () => ({ source: "test" }),
    greySender: async request => {
      state.greyCalls.push(request);
      return greySender
        ? greySender(request)
        : { response: "Grey test reply", conversationId: GREY_CONVERSATION_ID, replayed: false };
    }
  }));
  const server = app.listen(0);
  return new Promise(resolve => server.once("listening", () => {
    const address = server.address();
    resolve({
      state,
      seedUserMessage: (clientMessageId, messageContent, sequence = 0) => {
        const message = {
          id: nextMessageId(),
          conversation_id: CONVERSATION_ID,
          created_by: USER_ID,
          role: "user",
          content: messageContent,
          client_message_id: clientMessageId,
          assistant_mode: "grey",
          conversation_sequence: sequence,
          created_at: new Date(Date.now() - 10000 + sequence * 1000).toISOString()
        };
        state.enqueueNumber = Math.max(state.enqueueNumber, sequence + 1);
        state.messages.push(message);
        return message;
      },
      replaceLeaseToken: token => {
        state.activeLease = { token, messageId: state.activeLease?.messageId };
      },
      close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done())),
      post: (clientMessageId, content = "Hello Grey") => fetch(
        `http://127.0.0.1:${address.port}/conversations/${CONVERSATION_ID}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_message_id: clientMessageId, content })
        }
      )
    });
  }));
}

test("sequential retry with the same client ID returns the saved assistant reply", async () => {
  const harness = await createHarness();
  try {
    const clientId = "77777777-7777-4777-8777-777777777777";
    const first = await harness.post(clientId);
    const firstBody = await first.json();
    const retry = await harness.post(clientId);
    const retryBody = await retry.json();

    assert.equal(first.status, 201);
    assert.equal(retry.status, 200);
    assert.equal(retryBody.replayed, true);
    assert.equal(retryBody.assistant_message.id, firstBody.assistant_message.id);
    assert.equal(harness.state.messages.filter(item => item.role === "user").length, 1);
    assert.equal(harness.state.messages.filter(item => item.role === "assistant").length, 1);
    assert.equal(harness.state.greyCalls.length, 1);
  } finally {
    await harness.close();
  }
});

test("concurrent retries with the same client ID do not duplicate persisted messages", async () => {
  let releaseGrey;
  const greyGate = new Promise(resolve => { releaseGrey = resolve; });
  const harness = await createHarness({
    greySender: async () => {
      await greyGate;
      return { response: "One logical Grey reply", conversationId: GREY_CONVERSATION_ID, replayed: true };
    }
  });
  try {
    const clientId = "88888888-8888-4888-8888-888888888888";
    const firstRequest = harness.post(clientId);
    const secondRequest = harness.post(clientId);
    await new Promise(resolve => setTimeout(resolve, 30));
    releaseGrey();
    const responses = await Promise.all([firstRequest, secondRequest]);
    const bodies = await Promise.all(responses.map(response => response.json()));

    const statuses = responses.map(response => response.status);
    const createdIndex = statuses.indexOf(201);
    const duplicateIndex = statuses.findIndex((status, index) => index !== createdIndex);

    assert.equal(statuses.filter(status => status === 201).length, 1);
    assert.ok(
      statuses.every(status => status === 200 || status === 201 || status === 503),
      "the competing request must either replay the completed reply or receive a retryable busy response"
    );
    assert.notEqual(duplicateIndex, -1);

    assert.equal(harness.state.messages.filter(item => item.role === "user").length, 1);
    assert.equal(harness.state.messages.filter(item => item.role === "assistant").length, 1);
    assert.equal(harness.state.greyCalls.length, 1);

    const createdBody = bodies[createdIndex];
    assert.ok(createdBody.assistant_message?.id);

    if (statuses[duplicateIndex] === 200) {
      assert.equal(bodies[duplicateIndex].replayed, true);
      assert.equal(
        bodies[duplicateIndex].assistant_message?.id,
        createdBody.assistant_message.id
      );
    } else {
      assert.equal(statuses[duplicateIndex], 503);
      assert.equal(bodies[duplicateIndex].error, "grey_temporarily_unavailable");
      assert.equal(bodies[duplicateIndex].retryable, true);
    }

    const retry = await harness.post(clientId);
    const retryBody = await retry.json();
    assert.equal(retry.status, 200);
    assert.equal(retryBody.replayed, true);
    assert.equal(harness.state.greyCalls.length, 1);
  } finally {
    await harness.close();
  }
});

test("reusing a client ID with different content is rejected", async () => {
  const harness = await createHarness();
  try {
    const clientId = "99999999-9999-4999-8999-999999999999";
    const first = await harness.post(clientId, "Original content");
    const conflict = await harness.post(clientId, "Changed content");
    const body = await conflict.json();

    assert.equal(first.status, 201);
    assert.equal(conflict.status, 409);
    assert.equal(body.error, "client_message_id_conflict");
    assert.equal(harness.state.messages.filter(item => item.role === "user").length, 1);
    assert.equal(harness.state.greyCalls.length, 1);
  } finally {
    await harness.close();
  }
});

test("different messages in one conversation are serialized and can retry in order", async () => {
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const harness = await createHarness({
    greySender: async request => {
      if (request.requestId === "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb") {
        await firstGate;
        return { response: "First reply", conversationId: GREY_CONVERSATION_ID, replayed: false };
      }
      return { response: "Second reply", conversationId: GREY_CONVERSATION_ID, replayed: false };
    }
  });
  try {
    const firstId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const secondId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const firstRequest = harness.post(firstId, "First message");
    await new Promise(resolve => setTimeout(resolve, 20));
    const secondAttempt = await harness.post(secondId, "Second message");
    const secondBody = await secondAttempt.json();

    assert.equal(secondAttempt.status, 503);
    assert.equal(secondBody.retryable, true);
    assert.equal(harness.state.greyCalls.length, 1);

    releaseFirst();
    const firstResponse = await firstRequest;
    assert.equal(firstResponse.status, 201);

    const secondRetry = await harness.post(secondId, "Second message");
    assert.equal(secondRetry.status, 201);
    assert.equal(harness.state.greyCalls.length, 2);
    assert.deepEqual(
      harness.state.greyCalls.map(call => call.requestId),
      [firstId, secondId]
    );
    assert.deepEqual(
      harness.state.messages.filter(item => item.role === "assistant").map(item => item.content),
      ["First reply", "Second reply"]
    );
  } finally {
    releaseFirst?.();
    await harness.close();
  }
});


test("later message cannot overtake an earlier persisted message after its lease is gone", async () => {
  const harness = await createHarness();
  try {
    const firstId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const secondId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const firstMessage = harness.seedUserMessage(firstId, "Earlier pending message");

    const laterAttempt = await harness.post(secondId, "Later message");
    const laterBody = await laterAttempt.json();
    assert.equal(laterAttempt.status, 201);
    assert.equal(laterBody.assistant_message?.reply_to_message_id, harness.state.messages.find(item => item.client_message_id === secondId)?.id);
    assert.equal(harness.state.greyCalls.length, 2);

    const earlierReply = harness.state.messages.find(item => item.reply_to_message_id === firstMessage.id);
    assert.ok(earlierReply, "the older message must be answered before the current turn");
    const currentReply = harness.state.messages.find(item => item.reply_to_message_id === laterBody.user_message.id);
    assert.ok(currentReply, "the current reply must remain associated with the current user message");
    assert.deepEqual(
      harness.state.messages.filter(item => item.role === "assistant").map(item => item.content),
      ["Grey test reply", "Grey test reply"]
    );
  } finally {
    await harness.close();
  }
});

test("drains multiple earlier unanswered turns before the current turn", async () => {
  const harness = await createHarness();
  try {
    const firstId = "13131313-1313-4313-8313-131313131313";
    const secondId = "14141414-1414-4414-8414-141414141414";
    const currentId = "15151515-1515-4515-8515-151515151515";
    const first = harness.seedUserMessage(firstId, "First pending", 0);
    const second = harness.seedUserMessage(secondId, "Second pending", 1);

    const response = await harness.post(currentId, "Current message");
    const body = await response.json();

    assert.equal(response.status, 201);
    assert.equal(harness.state.greyCalls.length, 3);
    assert.ok(harness.state.messages.some(item => item.reply_to_message_id === first.id));
    assert.ok(harness.state.messages.some(item => item.reply_to_message_id === second.id));
    assert.ok(harness.state.messages.some(item => item.reply_to_message_id === body.user_message.id));
    assert.deepEqual(
      harness.state.messages.filter(item => item.role === "assistant").map(item => item.content),
      ["Grey test reply", "Grey test reply", "Grey test reply"]
    );
  } finally {
    await harness.close();
  }
});

test("reinitializes an unavailable Grey conversation under the active message lease", async () => {
  const replacementId = "66666666-6666-4666-8666-666666666666";
  let calls = 0;
  const harness = await createHarness({
    greySender: async request => {
      calls += 1;
      if (request.conversationId === GREY_CONVERSATION_ID) {
        throw new GreyIntegrationError(
          "The saved Grey conversation is unavailable and must be reinitialized.",
          409,
          false,
          "conversation_not_found"
        );
      }
      return { response: "Recovered Grey reply", conversationId: replacementId, replayed: false };
    }
  });
  try {
    const prior = harness.seedUserMessage(
      "16161616-1616-4616-8616-161616161616",
      "Earlier question",
      0
    );
    harness.state.messages.push({
      id: "17171717-1717-4717-8717-171717171717",
      conversation_id: CONVERSATION_ID,
      role: "assistant",
      content: "Earlier answer",
      reply_to_message_id: prior.id,
      created_at: new Date(Date.now() - 9000).toISOString()
    });
    const clientId = "12121212-1212-4212-8212-121212121212";
    const response = await harness.post(clientId, "Continue after Grey reset");
    const body = await response.json();

    assert.equal(response.status, 201);
    assert.equal(body.assistant_message.content, "Recovered Grey reply");
    assert.equal(harness.state.conversation.grey_conversation_id, replacementId);
    assert.equal(calls, 2);
    assert.deepEqual(harness.state.greyCalls[1].conversationHistory, [
      { role: "user", content: "Earlier question" },
      { role: "assistant", content: "Earlier answer" }
    ]);
    assert.equal(harness.state.messages.filter(item => item.role === "assistant").length, 2);
  } finally {
    await harness.close();
  }
});


test("stale Grey reinitialization excludes later queued turns from an older pending message's transcript", async () => {
  const replacementId = "68686868-6868-4686-8686-686868686868";
  const calls = [];
  const harness = await createHarness({
    greySender: async request => {
      calls.push(request);
      if (request.conversationId === GREY_CONVERSATION_ID) {
        throw new GreyIntegrationError(
          "The saved Grey conversation is unavailable.",
          409,
          false,
          "conversation_not_found"
        );
      }
      return {
        response: "Recovered in order",
        conversationId: replacementId,
        replayed: false
      };
    }
  });
  try {
    const prior = harness.seedUserMessage(
      "20202020-2020-4020-8020-202020202020",
      "Prior answered question",
      0
    );
    harness.state.messages.push({
      id: "21212121-2121-4121-8121-212121212121",
      conversation_id: CONVERSATION_ID,
      role: "assistant",
      content: "Prior answer",
      reply_to_message_id: prior.id,
      created_at: new Date(Date.now() - 9500).toISOString()
    });
    const pending = harness.seedUserMessage(
      "22222222-2222-4222-8222-222222222222",
      "Oldest pending question",
      1
    );
    harness.seedUserMessage(
      "23232323-2323-4323-8323-232323232323",
      "Later queued question",
      2
    );

    const response = await harness.post(
      "24242424-2424-4424-8424-242424242424",
      "Current question"
    );
    assert.equal(response.status, 201);

    const reinitialized = calls.find(call => Array.isArray(call.conversationHistory));
    assert.ok(reinitialized);
    assert.deepEqual(reinitialized.conversationHistory, [
      { role: "user", content: "Prior answered question" },
      { role: "assistant", content: "Prior answer" }
    ]);
    assert.ok(!reinitialized.conversationHistory.some(item =>
      item.content === "Later queued question" || item.content === "Current question"
    ));
    assert.ok(harness.state.messages.some(item => item.reply_to_message_id === pending.id));
  } finally {
    await harness.close();
  }
});

test("a worker whose lease was replaced cannot commit its stale Grey response", async () => {
  let releaseGrey;
  const greyGate = new Promise(resolve => { releaseGrey = resolve; });
  const harness = await createHarness({
    greySender: async () => {
      await greyGate;
      return { response: "Stale response", conversationId: GREY_CONVERSATION_ID, replayed: false };
    }
  });
  try {
    const clientId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const request = harness.post(clientId);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(harness.state.activeLease);

    harness.replaceLeaseToken("99999999-9999-4999-8999-999999999998");
    releaseGrey();

    const response = await request;
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.retryable, true);
    assert.equal(body.error, "grey_temporarily_unavailable");
    assert.equal(harness.state.messages.filter(item => item.role === "assistant").length, 0);
    assert.equal(harness.state.activeLease?.token, "99999999-9999-4999-8999-999999999998");
  } finally {
    releaseGrey?.();
    await harness.close();
  }
});
