import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createConversationRouter } from "../src/modules/business-intelligence/conversation.routes.js";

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
    greyCalls: []
  };

  const supabase = {
    from(table) {
      let operation = "select";
      let payload;
      const filters = {};
      const query = {
        select() { return query; },
        insert(value) { operation = "insert"; payload = value; return query; },
        update(value) { operation = "update"; payload = value; return query; },
        eq(column, value) { filters[column] = value; return query; },
        order() { return query; },
        limit() { return query; },
        async single() {
          if (table === "businessflow_messages" && operation === "insert") {
            const duplicate = state.messages.find(message =>
              message.conversation_id === payload.conversation_id &&
              message.client_message_id === payload.client_message_id
            );
            if (duplicate) return { data: null, error: { code: "23505" } };
            const message = {
              id: MESSAGE_ID,
              ...payload,
              created_at: new Date().toISOString()
            };
            state.messages.push(message);
            return { data: message, error: null };
          }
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
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        }
      };
      return query;
    },
    async rpc(name, args) {
      if (name === "businessflow_set_message_context") return { data: {}, error: null };
      if (name === "businessflow_append_assistant_message") {
        const existing = state.messages.find(item => item.reply_to_message_id === args.p_reply_to_message_id);
        if (existing) return { data: existing, error: null };
        const userMessage = state.messages.find(item => item.id === args.p_reply_to_message_id);
        const assistant = {
          id: "66666666-6666-4666-8666-666666666666",
          conversation_id: args.p_conversation_id,
          role: "assistant",
          content: args.p_content,
          reply_to_message_id: args.p_reply_to_message_id,
          created_at: new Date().toISOString()
        };
        assert.ok(userMessage);
        state.messages.push(assistant);
        return { data: assistant, error: null };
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

    assert.ok(responses.every(response => response.status === 201 || response.status === 200));
    assert.equal(harness.state.messages.filter(item => item.role === "user").length, 1);
    assert.equal(harness.state.messages.filter(item => item.role === "assistant").length, 1);
    assert.equal(harness.state.greyCalls.length, 2);
    assert.deepEqual(
      harness.state.greyCalls.map(call => call.requestId),
      [clientId, clientId]
    );
    assert.equal(bodies[0].assistant_message.id, bodies[1].assistant_message.id);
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
