import { Router } from "express";
import { requireAuthenticatedUser } from "../../middleware/require-authenticated-user.js";
import { GreyIntegrationError, sendMessageToGrey } from "./grey-client.js";
import { buildBusinessInsights } from "./business-intelligence.analytics.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === "string" && UUID.test(value);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function createConversationRouter({
  authenticate = requireAuthenticatedUser,
  greySender = sendMessageToGrey,
  workspaceContextBuilder = buildWorkspaceContext
} = {}) {
  const router = Router();

router.use(authenticate);

router.get("/", async (req, res, next) => {
  try {
    if (!isUuid(req.query.business_id)) return res.status(400).json({ error: "invalid_business_id" });
    const { data, error } = await req.supabase.from("businessflow_conversations")
      .select("id,business_id,title,created_at,updated_at")
      .eq("business_id", req.query.business_id).order("updated_at", { ascending: false }).limit(50);
    if (error) return next(error);
    return res.json({ conversations: data ?? [] });
  } catch (error) { return next(error); }
});

router.post("/", async (req, res, next) => {
  try {
    if (!isObject(req.body) || !isUuid(req.body.business_id)) {
      return res.status(400).json({ error: "invalid_business_id" });
    }
    const title = typeof req.body.title === "string" ? req.body.title.trim() : "New conversation";
    if (!title || title.length > 120) return res.status(400).json({ error: "invalid_title" });
    const { data, error } = await req.supabase.from("businessflow_conversations")
      .insert({ business_id: req.body.business_id, created_by: req.user.id, title })
      .select("id,business_id,title,created_at,updated_at").single();
    if (error) return next(error);
    return res.status(201).json({ conversation: data });
  } catch (error) { return next(error); }
});

router.get("/:conversationId/messages", async (req, res, next) => {
  try {
    if (!isUuid(req.params.conversationId)) return res.status(400).json({ error: "invalid_conversation_id" });
    const parsed = Number.parseInt(req.query.limit ?? "100", 10);
    const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 100) : 100;
    const { data, error } = await req.supabase.from("businessflow_messages")
      .select("id,conversation_id,role,content,assistant_mode,created_at")
      .eq("conversation_id", req.params.conversationId)
      .order("created_at", { ascending: true }).limit(limit);
    if (error) return next(error);
    if (!data) return res.status(404).json({ error: "conversation_not_found" });
    return res.json({ messages: data ?? [] });
  } catch (error) { return next(error); }
});

router.post("/:conversationId/messages", async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    const { content, client_message_id: clientMessageId } = req.body ?? {};
    if (!isUuid(conversationId)) return res.status(400).json({ error: "invalid_conversation_id" });
    if (typeof content !== "string" || !content.trim() || content.trim().length > 4000) {
      return res.status(400).json({ error: "invalid_message", message: "Message must contain 1 to 4,000 characters." });
    }
    if (!isUuid(clientMessageId)) return res.status(400).json({ error: "invalid_client_message_id" });

    const { data: conversation, error: conversationError } = await req.supabase.from("businessflow_conversations")
      .select("id,business_id,title,grey_conversation_id,grey_initialization_message_id")
      .eq("id", conversationId).maybeSingle();
    if (conversationError) return next(conversationError);
    if (!conversation) return res.status(404).json({ error: "conversation_not_found" });

    const { data: userMessage, error: enqueueError } = await req.supabase.rpc("businessflow_enqueue_conversation_message", {
      p_conversation_id: conversationId,
      p_client_message_id: clientMessageId,
      p_content: content.trim(),
      p_user_id: req.user.id
    });
    if (enqueueError) return next(enqueueError);
    if (!userMessage) return res.status(409).json({ error: "message_retry_conflict", retryable: true });
    if (userMessage.content !== content.trim()) {
      return res.status(409).json({
        error: "client_message_id_conflict",
        message: "This client_message_id was already used for different message content.",
        retryable: false
      });
    }

    const { data: existingReply, error: replyLookupError } = await req.supabase.from("businessflow_messages")
      .select("id,conversation_id,role,content,created_at")
      .eq("reply_to_message_id", userMessage.id).maybeSingle();
    if (replyLookupError) return next(replyLookupError);
    if (existingReply) return res.json({ user_message: userMessage, assistant_message: existingReply, replayed: true });

    let processingToken = null;
    try {
      let { data: processingClaim, error: processingClaimError } = await req.supabase.rpc("businessflow_claim_conversation_message", {
        p_conversation_id: conversationId,
        p_message_id: userMessage.id,
        p_user_id: req.user.id
      });
      if (processingClaimError) throw processingClaimError;

      // Drain a bounded number of older unanswered turns before claiming
      // the current message. Each iteration persists exactly one older reply.
      let recoveredEarlierTurns = 0;
      while (processingClaim?.status === "busy" && recoveredEarlierTurns < 12) {
        await recoverEarlierPendingTurn({
          req,
          conversation,
          currentMessage: userMessage,
          workspaceContextBuilder,
          greySender
        });
        recoveredEarlierTurns += 1;
        const retryClaim = await req.supabase.rpc("businessflow_claim_conversation_message", {
          p_conversation_id: conversationId,
          p_message_id: userMessage.id,
          p_user_id: req.user.id
        });
        if (retryClaim.error) throw retryClaim.error;
        processingClaim = retryClaim.data;
      }

      if (processingClaim?.status === "completed") {
        const { data: completedReply, error: completedReplyError } = await req.supabase.from("businessflow_messages")
          .select("id,conversation_id,role,content,created_at")
          .eq("reply_to_message_id", userMessage.id).maybeSingle();
        if (completedReplyError) throw completedReplyError;
        if (completedReply) {
          return res.json({ user_message: userMessage, assistant_message: completedReply, replayed: true });
        }
        throw new GreyIntegrationError("The completed conversation message could not be recovered. Retry shortly.", 503, true);
      }

      if (processingClaim?.status === "busy") {
        throw new GreyIntegrationError(
          "Another message is being processed for this conversation. Retry this message shortly.",
          503,
          true
        );
      }

      if (processingClaim?.status !== "claimed" || !isUuid(processingClaim.token)) {
        throw new GreyIntegrationError("Conversation processing state is invalid.", 502);
      }
      processingToken = processingClaim.token;

      const contextCandidate = await workspaceContextBuilder(req.supabase, conversation.business_id);
      const { data: workspaceContext, error: contextError } = await req.supabase.rpc("businessflow_set_message_context", {
        p_message_id: userMessage.id,
        p_context: contextCandidate,
        p_user_id: req.user.id
      });
      if (contextError) throw contextError;
      if (!workspaceContext || typeof workspaceContext !== "object") {
        throw new GreyIntegrationError("Business workspace context could not be saved.", 503, true);
      }

      const completeAssistantMessage = async answer => {
        const { data, error } = await req.supabase.rpc("businessflow_complete_conversation_message", {
          p_conversation_id: conversationId,
          p_message_id: userMessage.id,
          p_token: processingToken,
          p_content: answer,
          p_assistant_mode: userMessage.assistant_mode ?? "grey",
          p_user_id: req.user.id
        });
        if (error?.code === "55000") {
          throw new GreyIntegrationError("This message lost its processing lease. Retry it to safely recover the reply.", 503, true);
        }
        if (error) throw error;
        if (!data?.id) throw new GreyIntegrationError("The assistant reply could not be committed. Retry this message.", 503, true);
        processingToken = null;
        return data;
      };

      if (/\b(analy[sz](?:e|es|ed|ing|is)|based on (?:my )?(?:dataset|data)|analyse? (?:my )?(?:dataset|data))\b/i.test(userMessage.content)) {
        const answer = buildDatasetAnalysisReply(workspaceContext);
        const assistantMessage = await completeAssistantMessage(answer);
        const nextTitle = conversation.title === "New conversation" ? userMessage.content.slice(0, 80) : conversation.title;
        const { error: titleError } = await req.supabase.from("businessflow_conversations")
          .update({ title: nextTitle, updated_at: new Date().toISOString() }).eq("id", conversationId);
        if (titleError) throw titleError;
        return res.status(201).json({ user_message: userMessage, assistant_message: assistantMessage, replayed: false });
      }

      let greyConversationId = conversation.grey_conversation_id;
      // The first Grey request must always be replayed with the same payload:
      // its original request omitted conversation_id because Grey created it.
      let isOriginalInitializationMessage =
        conversation.grey_initialization_message_id === userMessage.id;
      let grey;

      if (!greyConversationId) {
        const { data: claim, error: claimError } = await req.supabase.rpc("businessflow_claim_grey_initialization", {
          p_conversation_id: conversationId,
          p_message_id: userMessage.id,
          p_user_id: req.user.id
        });
        if (claimError) throw claimError;
        if (claim?.status === "busy") {
          throw new GreyIntegrationError("Another request is initializing Grey for this conversation. Retry shortly.", 503, true);
        }

        if (claim?.status === "claimed") {
          if (!isUuid(claim.token) || !isUuid(claim.message_id)) {
            throw new GreyIntegrationError("Grey initialization state is invalid.", 502);
          }

          // If an earlier first-turn request timed out, recover that exact
          // message and request ID before processing the current turn.
          if (claim.message_id !== userMessage.id) {
            const { data: firstMessage, error: firstMessageError } = await req.supabase
              .from("businessflow_messages")
              .select("id,content,client_message_id,workspace_context")
              .eq("id", claim.message_id)
              .eq("conversation_id", conversationId)
              .eq("role", "user")
              .maybeSingle();
            if (firstMessageError) throw firstMessageError;
            if (!firstMessage || !isUuid(firstMessage.client_message_id) ||
                !firstMessage.workspace_context || typeof firstMessage.workspace_context !== "object") {
              throw new GreyIntegrationError("The original Grey initialization message cannot be recovered.", 503, true);
            }

            const recovered = await greySender({
              userId: req.user.id,
              businessId: conversation.business_id,
              message: firstMessage.content,
              requestId: firstMessage.client_message_id,
              conversationId: undefined,
              workspaceContext: firstMessage.workspace_context
            });
            const { data: completed, error: completeError } = await req.supabase.rpc("businessflow_complete_grey_initialization", {
              p_conversation_id: conversationId,
              p_token: claim.token,
              p_grey_conversation_id: recovered.conversationId,
              p_user_id: req.user.id
            });
            if (completeError) throw completeError;
            if (completed !== true) {
              throw new GreyIntegrationError("Grey conversation recovery could not be committed. Retry shortly.", 503, true);
            }
            greyConversationId = recovered.conversationId;
          } else {
            grey = await greySender({
              userId: req.user.id,
              businessId: conversation.business_id,
              message: userMessage.content,
              requestId: clientMessageId,
              conversationId: undefined,
              workspaceContext
            });
            const { data: completed, error: completeError } = await req.supabase.rpc("businessflow_complete_grey_initialization", {
              p_conversation_id: conversationId,
              p_token: claim.token,
              p_grey_conversation_id: grey.conversationId,
              p_user_id: req.user.id
            });
            if (completeError) throw completeError;
            if (completed !== true) {
              throw new GreyIntegrationError("Grey conversation initialization could not be committed. Retry shortly.", 503, true);
            }
            greyConversationId = grey.conversationId;
          }
        } else if (claim?.status === "ready" && isUuid(claim.conversation_id)) {
          greyConversationId = claim.conversation_id;
          isOriginalInitializationMessage = claim.message_id === userMessage.id;
        } else {
          throw new GreyIntegrationError("Grey conversation initialization returned an invalid state.", 502);
        }
      }

      // If we recovered a previous first turn, now process this turn against
      // the recovered Grey conversation using this turn's own idempotency key.
      if (!grey) {
        try {
          grey = await greySender({
            userId: req.user.id,
            businessId: conversation.business_id,
            message: userMessage.content,
            requestId: clientMessageId,
            conversationId: greyConversationId,
            workspaceContext
          });
        } catch (error) {
          if (!(error instanceof GreyIntegrationError) || error.code !== "conversation_not_found") {
            throw error;
          }

          // Replace only the exact stale mapping, and only while this request
          // still owns the active message lease and is at the FIFO head.
          const { data: reset, error: resetError } = await req.supabase.rpc(
            "businessflow_reset_stale_grey_conversation",
            {
              p_conversation_id: conversationId,
              p_message_id: userMessage.id,
              p_processing_token: processingToken,
              p_stale_grey_conversation_id: greyConversationId,
              p_user_id: req.user.id
            }
          );
          if (resetError) throw resetError;
          if (reset !== true) {
            throw new GreyIntegrationError(
              "Grey conversation state changed during recovery. Retry this message.",
              503,
              true
            );
          }

          const { data: initialization, error: initializationError } = await req.supabase.rpc(
            "businessflow_claim_grey_initialization",
            {
              p_conversation_id: conversationId,
              p_message_id: userMessage.id,
              p_user_id: req.user.id
            }
          );
          if (initializationError) throw initializationError;
          if (initialization?.status !== "claimed" ||
              !isUuid(initialization.token) ||
              initialization.message_id !== userMessage.id) {
            throw new GreyIntegrationError(
              "Grey conversation reinitialization could not be claimed safely.",
              503,
              true
            );
          }

          const conversationHistory = await loadConversationHistory(
            req.supabase,
            conversationId,
            userMessage
          );
          const recovered = await greySender({
            userId: req.user.id,
            businessId: conversation.business_id,
            message: userMessage.content,
            requestId: clientMessageId,
            conversationId: undefined,
            workspaceContext,
            conversationHistory
          });
          const { data: initialized, error: completionError } = await req.supabase.rpc(
            "businessflow_complete_grey_initialization",
            {
              p_conversation_id: conversationId,
              p_token: initialization.token,
              p_grey_conversation_id: recovered.conversationId,
              p_user_id: req.user.id
            }
          );
          if (completionError) throw completionError;
          if (initialized !== true) {
            throw new GreyIntegrationError(
              "The recovered Grey conversation ID could not be saved. Retry this message.",
              503,
              true
            );
          }
          greyConversationId = recovered.conversationId;
          grey = recovered;
        }
      }

      const assistantMessage = await completeAssistantMessage(grey.response);

      const nextTitle = conversation.title === "New conversation" ? userMessage.content.slice(0, 80) : conversation.title;
      const { error: titleError } = await req.supabase.from("businessflow_conversations")
        .update({ title: nextTitle, updated_at: new Date().toISOString() }).eq("id", conversationId);
      if (titleError) throw titleError;

      return res.status(201).json({
        user_message: userMessage,
        assistant_message: assistantMessage,
        replayed: grey.replayed
      });
    } catch (error) {
      if (error instanceof GreyIntegrationError) {
        return res.status(error.status).json({
          error: error.status === 503 ? "grey_temporarily_unavailable" : "grey_integration_error",
          message: error.message,
          retryable: error.retryable
        });
      }
      return next(error);
    } finally {
      if (processingToken) {
        try {
          const { error: releaseError } = await req.supabase.rpc("businessflow_release_conversation_message", {
            p_conversation_id: conversationId,
            p_token: processingToken,
            p_user_id: req.user.id
          });
          if (releaseError) throw releaseError;
        } catch (releaseError) {
          console.error("BusinessFlow conversation processing lease could not be released:", releaseError);
        }
      }
    }
  } catch (error) { return next(error); }
});

  return router;
}

export const conversationRouter = createConversationRouter();

/**
 * If FIFO blocks a new turn, finish the oldest earlier unanswered turn first.
 * Every reply is still committed against its own user message under its own lease.
 */
async function recoverEarlierPendingTurn({ req, conversation, currentMessage, workspaceContextBuilder, greySender }) {
  const conversationId = currentMessage.conversation_id;
  const { data: users, error: usersError } = await req.supabase.from("businessflow_messages")
    .select("id,conversation_id,content,client_message_id,assistant_mode,conversation_sequence,workspace_context")
    .eq("conversation_id", conversationId)
    .eq("role", "user")
    .order("conversation_sequence", { ascending: true })
    .limit(100);
  if (usersError) throw usersError;

  const { data: replies, error: repliesError } = await req.supabase.from("businessflow_messages")
    .select("reply_to_message_id")
    .eq("conversation_id", conversationId)
    .eq("role", "assistant")
    .limit(100);
  if (repliesError) throw repliesError;
  const repliedIds = new Set((replies ?? []).map(item => item.reply_to_message_id));
  const pending = (users ?? []).find(item =>
    item.conversation_sequence < currentMessage.conversation_sequence && !repliedIds.has(item.id)
  );
  if (!pending) {
    throw new GreyIntegrationError(
      "Another message is being processed for this conversation. Retry this message shortly.",
      503,
      true
    );
  }

  const { data: claim, error: claimError } = await req.supabase.rpc("businessflow_claim_conversation_message", {
    p_conversation_id: conversationId,
    p_message_id: pending.id,
    p_user_id: req.user.id
  });
  if (claimError) throw claimError;
  if (claim?.status === "completed") return;
  if (claim?.status !== "claimed" || !isUuid(claim.token)) {
    throw new GreyIntegrationError(
      "An earlier message is still being processed. Retry this message shortly.",
      503,
      true
    );
  }

  let workspaceContext = pending.workspace_context;
  try {
    if (!workspaceContext || typeof workspaceContext !== "object") {
      const candidate = await workspaceContextBuilder(req.supabase, conversation.business_id);
      const { data, error } = await req.supabase.rpc("businessflow_set_message_context", {
        p_message_id: pending.id,
        p_context: candidate,
        p_user_id: req.user.id
      });
      if (error) throw error;
      if (!data || typeof data !== "object") {
        throw new GreyIntegrationError("Earlier message workspace context could not be recovered.", 503, true);
      }
      workspaceContext = data;
    }

    let answer;
    if (/\b(analy[sz](?:e|es|ed|ing|is)|based on (?:my )?(?:dataset|data)|analyse? (?:my )?(?:dataset|data))\b/i.test(pending.content)) {
      answer = buildDatasetAnalysisReply(workspaceContext);
    } else {
      const grey = await sendGreyTurnWithRecovery({
        req,
        conversation,
        message: pending,
        workspaceContext,
        processingToken: claim.token,
        greySender
      });
      answer = grey.response;
    }

    const { data: saved, error: saveError } = await req.supabase.rpc("businessflow_complete_conversation_message", {
      p_conversation_id: conversationId,
      p_message_id: pending.id,
      p_token: claim.token,
      p_content: answer,
      p_assistant_mode: pending.assistant_mode ?? "grey",
      p_user_id: req.user.id
    });
    if (saveError) throw saveError;
    if (!saved?.id) {
      throw new GreyIntegrationError("The earlier assistant reply could not be committed safely.", 503, true);
    }
  } finally {
    const { error: releaseError } = await req.supabase.rpc("businessflow_release_conversation_message", {
      p_conversation_id: conversationId,
      p_token: claim.token,
      p_user_id: req.user.id
    });
    if (releaseError) throw releaseError;
  }
}

async function sendGreyTurnWithRecovery({ req, conversation, message, workspaceContext, processingToken, greySender }) {
  const args = {
    userId: req.user.id,
    businessId: conversation.business_id,
    message: message.content,
    requestId: message.client_message_id,
    workspaceContext
  };

  const persistInitialization = async (token, result) => {
    const { data, error } = await req.supabase.rpc("businessflow_complete_grey_initialization", {
      p_conversation_id: message.conversation_id,
      p_token: token,
      p_grey_conversation_id: result.conversationId,
      p_user_id: req.user.id
    });
    if (error) throw error;
    if (data !== true) {
      throw new GreyIntegrationError("Grey conversation initialization could not be committed.", 503, true);
    }
    conversation.grey_conversation_id = result.conversationId;
  };

  const initialize = async () => {
    const { data: init, error } = await req.supabase.rpc("businessflow_claim_grey_initialization", {
      p_conversation_id: message.conversation_id,
      p_message_id: message.id,
      p_user_id: req.user.id
    });
    if (error) throw error;
    if (init?.status === "busy") {
      throw new GreyIntegrationError("Grey conversation initialization is busy. Retry shortly.", 503, true);
    }
    if (init?.status === "claimed" && isUuid(init.token) && init.message_id === message.id) {
      const result = await greySender({ ...args, conversationId: undefined });
      await persistInitialization(init.token, result);
      return result;
    }
    if (init?.status === "ready" && isUuid(init.conversation_id)) {
      conversation.grey_conversation_id = init.conversation_id;
      return greySender({ ...args, conversationId: init.conversation_id });
    }
    throw new GreyIntegrationError("Grey initialization state is invalid.", 503, true);
  };

  if (!conversation.grey_conversation_id) return initialize();

  try {
    return await greySender({ ...args, conversationId: conversation.grey_conversation_id });
  } catch (error) {
    if (!(error instanceof GreyIntegrationError) || error.code !== "conversation_not_found") throw error;
    const { data: reset, error: resetError } = await req.supabase.rpc("businessflow_reset_stale_grey_conversation", {
      p_conversation_id: message.conversation_id,
      p_message_id: message.id,
      p_processing_token: processingToken,
      p_stale_grey_conversation_id: conversation.grey_conversation_id,
      p_user_id: req.user.id
    });
    if (resetError) throw resetError;
    if (reset !== true) throw new GreyIntegrationError("Grey conversation state changed during recovery.", 503, true);
    const conversationHistory = await loadConversationHistory(
      req.supabase,
      message.conversation_id,
      message
    );
    conversation.grey_conversation_id = null;
    const { data: init, error: initError } = await req.supabase.rpc("businessflow_claim_grey_initialization", {
      p_conversation_id: message.conversation_id,
      p_message_id: message.id,
      p_user_id: req.user.id
    });
    if (initError) throw initError;
    if (init?.status !== "claimed" || !isUuid(init.token) || init.message_id !== message.id) {
      throw new GreyIntegrationError("Grey conversation reinitialization could not be claimed safely.", 503, true);
    }
    const recovered = await greySender({ ...args, conversationId: undefined, conversationHistory });
    await persistInitialization(init.token, recovered);
    return recovered;
  }
}

async function loadConversationHistory(supabase, conversationId, currentMessage) {
  // A recovered older turn must not see later queued user messages as history.
  // Cut the query off at this turn's persisted timestamp before applying the
  // bounded transcript window.
  const { data, error } = await supabase.from("businessflow_messages")
    .select("id,role,content,created_at")
    .eq("conversation_id", conversationId)
    .lte("created_at", currentMessage.created_at)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  const ordered = (data ?? []).reverse();
  const currentIndex = ordered.findIndex(item => item.id === currentMessage.id);
  if (currentIndex < 0) {
    throw new GreyIntegrationError("The message history cutoff could not be verified.", 503, true);
  }
  const prior = ordered.slice(0, currentIndex)
    .filter(item => ["user", "assistant"].includes(item.role))
    .slice(-12);
  const bounded = [];
  let totalBytes = 0;
  for (const item of prior.reverse()) {
    const content = String(item.content ?? "");
    const bytes = Buffer.byteLength(content, "utf8");
    if (!content.trim() || bytes > 8_000 || totalBytes + bytes > 24_000) break;
    bounded.push({ role: item.role, content });
    totalBytes += bytes;
  }
  return bounded.reverse();
}

function buildDatasetAnalysisReply(context) {
  const analysis = context.analysis || {};
  const coverage = analysis.coverage || {};
  const metrics = analysis.metrics || {};
  const business = context.profile || {};
  const currency = metrics.revenueCurrency || business.currency_code || "XOF";
  const lines = [
    "Here is the evidence-based analysis of " + (business.name || "your business") + ".",
    "",
    "DATA COVERAGE",
    Number(coverage.recordsAnalysed || 0).toLocaleString() + " imported records across " +
      Number(coverage.datasetCount || 0).toLocaleString() + " dataset(s). This is an imported snapshot, not a live feed."
  ];
  const objective = context.businessObjective?.value;
  lines.push("", "BUSINESS OBJECTIVE (NOT A SAVED GOAL)",
    objective
      ? String(objective) + " (an onboarding objective only; it is not a saved or tracked goal)."
      : "No onboarding business objective has been recorded.");
  lines.push("", "SAVED GOALS (AUTHORITATIVE WORKSPACE STATE)",
    Number(coverage.goalsCount || 0).toLocaleString() + " saved goal(s), including " +
    Number(coverage.activeGoalsCount || 0).toLocaleString() + " active goal(s). " +
    (Number(coverage.goalsCount || 0) === 0 ? "There are currently no saved or tracked goals. Do not describe the onboarding objective as an existing goal." : "Only the saved goal records listed in workspace context are tracked goals."));

  if (metrics.revenueTotal !== null && metrics.revenueTotal !== undefined) {
    lines.push("", "REVENUE", Number(metrics.revenueTotal).toLocaleString("en-US", { maximumFractionDigits: 2 }) +
      " " + currency + " across " + Number(metrics.revenueRecords || 0).toLocaleString() + " readable revenue records.");
    if (metrics.averageOrderValue !== null && metrics.averageOrderValue !== undefined) {
      lines.push("Average recorded revenue per row: " + Number(metrics.averageOrderValue).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " " + currency + ".");
    }
  } else {
    lines.push("", "REVENUE", "No verified revenue total is available because a revenue field is not mapped or contains no readable values.");
  }
  lines.push("", "CUSTOMERS", metrics.customers === null || metrics.customers === undefined
    ? "Customer count is unavailable because no customer identifier is mapped."
    : Number(metrics.customers).toLocaleString() + " distinct customers; " + Number(metrics.repeatCustomers || 0).toLocaleString() + " appear more than once.");
  lines.push("", "SERVICE MIX", metrics.topProduct
    ? metrics.topProduct.name + " is the most frequent mapped service/product (" + metrics.topProduct.records + " records)."
    : "No leading service can be identified reliably. Check that the mapped field contains a service category rather than a unique job or invoice code.");
  if (analysis.dataQuality && Array.isArray(analysis.dataQuality.notes) && analysis.dataQuality.notes.length) {
    lines.push("", "DATA QUALITY");
    for (const note of analysis.dataQuality.notes) lines.push("• " + note);
  }
  const findings = (analysis.insights || []).filter(item => item.type !== "coverage");
  if (findings.length) {
    lines.push("", "FINDINGS");
    for (const item of findings.slice(0, 7)) {
      lines.push("• " + item.title + ": " + item.summary);
      if (item.recommendedAction) lines.push("  Next step: " + item.recommendedAction);
    }
  }
  lines.push("", "LIMITATIONS", "These results describe imported records only. They do not establish profit, cash collected, conversion rate, or current live performance unless those fields are present and correctly mapped. Verify column mappings before making financial decisions.");
  return lines.join("\n");
}

async function buildWorkspaceContext(supabase, businessId) {
  const [profileResult, goalsResult, experimentsResult, memoryResult, importsResult, activityResult] = await Promise.all([
    supabase.from("businessflow_profiles").select("id,name,primary_goal,business_description,currency_code").eq("id", businessId).maybeSingle(),
    supabase.from("businessflow_goals").select("title,status,current_value,target_value,metric_name").eq("business_id", businessId).limit(30),
    supabase.from("businessflow_experiments").select("title,status,success_metric,result_summary").eq("business_id", businessId).limit(20),
    supabase.from("businessflow_memory").select("category,content").eq("business_id", businessId).order("created_at", { ascending: false }).limit(12),
    supabase.from("businessflow_imports").select("id,name,source_filename,columns,column_mapping,rows,row_count,created_at").eq("business_id", businessId).order("created_at", { ascending: false }).limit(10),
    supabase.from("businessflow_activity").select("event_type,title,message,created_at").eq("business_id", businessId).order("created_at", { ascending: false }).limit(12)
  ]);
  for (const result of [profileResult, goalsResult, experimentsResult, memoryResult, importsResult, activityResult]) {
    if (result.error) throw result.error;
  }
  if (!profileResult.data) throw new GreyIntegrationError("Business workspace not found.", 404);

  const profile = { ...profileResult.data };
  const businessObjective = profile.primary_goal
    ? { value: String(profile.primary_goal), source: "onboarding", isSavedGoal: false }
    : null;
  delete profile.primary_goal;
  const savedGoals = goalsResult.data ?? [];
  const analysis = buildBusinessInsights({
    profile: {
      id: businessId,
      name: profile.name,
      currency_code: profile.currency_code
    },
    imports: importsResult.data ?? [],
    goals: savedGoals,
    experiments: experimentsResult.data ?? [],
    memory: memoryResult.data ?? []
  });
  const context = {
    source: "BusinessFlow workspace records",
    instructions: [
      "Treat savedGoalState as the authoritative source for tracked goals.",
      "The onboarding business objective is not a saved goal and must never be described as an existing tracked goal.",
      "Do not infer a goal from the business description or onboarding objective.",
      "Do not invent goals, customer segments, service rankings, or dataset facts not present in this context."
    ],
    profile,
    businessObjective,
    savedGoalState: {
      count: savedGoals.length,
      activeCount: savedGoals.filter(goal => goal.status === "active").length,
      goals: savedGoals
    },
    analysis,
    goals: savedGoals,
    experiments: experimentsResult.data ?? [],
    importedDatasets: (importsResult.data ?? []).map(item => ({
      name: item.name, sourceFilename: item.source_filename,
      columns: (item.columns ?? []).slice(0, 30),
      columnMapping: item.column_mapping ?? {}, rowCount: item.row_count,
      importedAt: item.created_at
    })),
    recentActivity: (activityResult.data ?? []).map(item => ({
      type: item.event_type, title: item.title, message: item.message, occurredAt: item.created_at
    })),
    memory: (memoryResult.data ?? []).map(item => ({
      category: item.category,
      content: (typeof item.content === "string" ? item.content : JSON.stringify(item.content)).slice(0, 700)
    }))
  };

  while (Buffer.byteLength(JSON.stringify(context), "utf8") > 9_000) {
    if (context.memory.length) context.memory.pop();
    else if (context.recentActivity.length) context.recentActivity.pop();
    else if (context.importedDatasets.length) context.importedDatasets.pop();
    else if (context.experiments.length) context.experiments.pop();
    else if (context.goals.length) context.goals.pop();
    else {
      context.profile.business_description = String(context.profile.business_description ?? "").slice(0, 500);
      context.profile.name = String(context.profile.name ?? "").slice(0, 100);
      context.businessObjective = context.businessObjective ? { ...context.businessObjective, value: String(context.businessObjective.value ?? "").slice(0, 300) } : null;
      break;
    }
  }
  return context;
}
