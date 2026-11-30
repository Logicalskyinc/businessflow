import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const config = window.BUSINESSFLOW_CONFIG ?? {};
const status = document.querySelector("#account-status");
const apiStatus = document.querySelector("#api-status");
const form = document.querySelector("#account-form");
const email = document.querySelector("#account-email");
const password = document.querySelector("#account-password");
const signIn = document.querySelector("#account-submit");
const signUp = document.querySelector("#account-signup");
const signOut = document.querySelector("#account-signout");
const workspaceSelect = document.querySelector("#business-workspace-select");
const workspaceForm = document.querySelector("#business-workspace-form");
const workspaceName = document.querySelector("#business-workspace-name");
const workspaceBasics = document.querySelector("#business-workspace-basics");
const workspaceGoal = document.querySelector("#business-workspace-goal");
const workspaceCreate = document.querySelector("#business-workspace-create");
const importLocalGoals = document.querySelector("#businessflow-import-local-goals");
const workspaceStatus = document.querySelector("#business-workspace-status");
const workspaceCount = document.querySelector("#business-workspace-count");
const workspaceAdd = document.querySelector("#business-workspace-add");
const workspaceCreateArea = document.querySelector("#business-workspace-create-area");
const workspaceCancel = document.querySelector("#business-workspace-cancel");
const workspaceUpgrade = document.querySelector("#business-workspace-upgrade");

let supabase = null;
let session = null;
let businesses = [];
let activeBusinessId = null;
let apiConnected = false;

function workspaceStorageKey() {
  return "businessflow_active_workspace_" + String(session?.user?.id || "anonymous");
}
function getSavedWorkspaceId() {
  try { return localStorage.getItem(workspaceStorageKey()); } catch { return null; }
}
function saveWorkspaceId(id) {
  try {
    if (id) localStorage.setItem(workspaceStorageKey(), String(id));
    else localStorage.removeItem(workspaceStorageKey());
  } catch (error) { console.warn("Could not persist the selected workspace:", error); }
}

const show = message => { if (status) status.textContent = message; };
const showApi = message => { if (apiStatus) apiStatus.textContent = message; };
const showWorkspace = message => { if (workspaceStatus) workspaceStatus.textContent = message; };
const withBusinessFlowLoading = (task, message) => {
  const loading = window.BusinessFlowLoading;
  return loading?.run ? loading.run(task, { message }) : (typeof task === "function" ? task() : task);
};

function emitCloudState() {
  window.dispatchEvent(new CustomEvent("businessflow:cloud-state", {
    detail: {
      signedIn: Boolean(session?.user),
      apiConnected,
      businessId: activeBusinessId,
      businessName: businesses.find(item => String(item.id) === String(activeBusinessId))?.name ?? null,
      userEmail: session?.user?.email ?? null
    }
  }));
}

function setSession(next) {
  session = next ?? null;
  const signedIn = Boolean(session?.user);
  if (signIn) signIn.hidden = signedIn;
  if (signUp) signUp.hidden = signedIn;
  if (signOut) signOut.hidden = !signedIn;
  const sidebarSignOut = document.querySelector("#sidebar-signout");
  const settingsAccountStatus = document.querySelector("#settings-account-status");
  if (sidebarSignOut) sidebarSignOut.hidden = !signedIn;
  if (settingsAccountStatus) {
    settingsAccountStatus.textContent = signedIn
      ? "Signed in as " + (session.user.email ?? "your account") + "."
      : "You are not signed in on this device.";
  }
  if (email) email.disabled = signedIn;
  if (password) password.disabled = signedIn;
  if (workspaceSelect) workspaceSelect.disabled = !(signedIn && apiConnected);
  if (workspaceCreate) workspaceCreate.disabled = !(signedIn && apiConnected) || businesses.length >= 2;
  if (workspaceAdd) workspaceAdd.disabled = !(signedIn && apiConnected) || businesses.length >= 2;
  if (importLocalGoals) importLocalGoals.disabled = !(signedIn && apiConnected && activeBusinessId);
  document.body.classList.toggle("auth-required", !signedIn);
  document.body.classList.toggle("auth-pending", false);
  document.body.classList.toggle("authenticated", signedIn);
  window.dispatchEvent(new CustomEvent("businessflow:auth-state", { detail: { signedIn } }));
  emitCloudState();
}

function apiBase() {
  return typeof config.apiBaseUrl === "string" ? config.apiBaseUrl.trim().replace(/\/+$/, "") : "";
}

async function apiRequest(path, options = {}) {
  if (!session?.access_token) throw new Error("Sign in to use BusinessFlow cloud storage.");
  const base = apiBase();
  if (!base) throw new Error("The BusinessFlow backend URL is not configured yet.");

  const {
    timeoutMs = 30000,
    signal: callerSignal,
    ...requestOptions
  } = options;
  const controller = new AbortController();
  let timedOut = false;
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1000, Number(timeoutMs) || 30000));
  const abortFromCaller = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });

  const headers = new Headers(requestOptions.headers ?? {});
  headers.set("Authorization", "Bearer " + session.access_token);
  headers.set("Accept", "application/json");
  if (requestOptions.body !== undefined) headers.set("Content-Type", "application/json");

  try {
    const response = await fetch(base + path, {
      ...requestOptions, headers, signal: controller.signal, cache: "no-store"
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) {
        throw new Error("Your session expired. Sign out and sign in again.");
      }
      const detail = Array.isArray(result.errors) ? result.errors.join(" ") : result.message || result.error;
      throw new Error(detail || "BusinessFlow API request failed (HTTP " + response.status + ").");
    }
    return result;
  } catch (error) {
    if (timedOut) {
      throw new Error("BusinessFlow request timed out. If this was a chat message, retry it using the same message ID.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}

async function checkBackend() {
  const base = apiBase();
  apiConnected = false;
  if (!base) {
    showApi("BusinessFlow API: not connected. Backend URL is not configured.");
    setSession(session);
    return;
  }
  try {
    const response = await fetch(base + "/health", { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const result = await response.json();
    if (result.service !== "businessflow-backend" || result.status !== "ok") throw new Error("Unexpected backend health response");
    apiConnected = true;
    showApi("BusinessFlow API: reachable.");
    setSession(session);
  } catch (error) {
    console.error("BusinessFlow backend health check failed:", error);
    showApi("BusinessFlow API: unreachable or blocked by network/CORS settings.");
    setSession(session);
  }
}

function renderBusinesses() {
  if (!workspaceSelect) return;
  const previous = activeBusinessId || getSavedWorkspaceId();
  workspaceSelect.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = businesses.length ? "Select a business workspace" : "Create your first business workspace";
  workspaceSelect.append(placeholder);
  for (const business of businesses) {
    const option = document.createElement("option");
    option.value = business.id;
    option.textContent = business.name;
    workspaceSelect.append(option);
  }
  activeBusinessId = businesses.some(item => String(item.id) === String(previous))
    ? businesses.find(item => String(item.id) === String(previous)).id
    : businesses[0]?.id ?? null;
  saveWorkspaceId(activeBusinessId);
  workspaceSelect.value = activeBusinessId ?? "";
  if (importLocalGoals) importLocalGoals.disabled = !(session?.user && apiConnected && activeBusinessId);
  if (workspaceCount) workspaceCount.textContent = businesses.length + " of 2 businesses";
  if (workspaceAdd) {
    workspaceAdd.disabled = !(session?.user && apiConnected) || businesses.length >= 2;
    workspaceAdd.textContent = businesses.length >= 2 ? "Upgrade required to add more" : "+ Add another business";
  }
  if (workspaceUpgrade) workspaceUpgrade.hidden = businesses.length < 2;
  if (businesses.length === 0 && workspaceCreateArea) workspaceCreateArea.hidden = false;
  emitCloudState();
}

async function loadBusinesses(preferredId = null) {
  if (!session?.user || !apiConnected) {
    businesses = [];
    activeBusinessId = null;
    renderBusinesses();
    return;
  }
  try {
    const result = await apiRequest("/api/business-intelligence/businesses");
    businesses = Array.isArray(result.businesses) ? result.businesses : [];
    if (preferredId) activeBusinessId = preferredId;
    renderBusinesses();
    window.dispatchEvent(new CustomEvent("businessflow:workspace-changed", {
      detail: { businessId: activeBusinessId }
    }));
    showWorkspace(activeBusinessId
      ? (businesses.find(item => String(item.id) === String(activeBusinessId))?.name || "Your workspace") + " is selected. Your cloud workspace is ready."
      : "No cloud workspace yet. Create one to begin storing business data.");
    const metadata = session?.user?.user_metadata ?? {};
    const onboardingRequired = businesses.length === 0 && metadata.businessflow_onboarding_skipped !== true && metadata.businessflow_onboarding_completed !== true;
    window.dispatchEvent(new CustomEvent("businessflow:workspace-ready", {
      detail: { hasWorkspace: businesses.length > 0, businessId: activeBusinessId, businessName: businesses.find(item => String(item.id) === String(activeBusinessId))?.name ?? null, onboardingRequired }
    }));
  } catch (error) {
    showWorkspace(error.message);
    throw error;
  }
}

async function createBusiness(event) {
  event.preventDefault();
  if (!session?.user || !apiConnected) {
    showWorkspace("Sign in and connect the BusinessFlow backend before creating a cloud workspace.");
    return;
  }
  const name = workspaceName?.value.trim() ?? "";
  if (businesses.length >= 2) {
    showWorkspace("Your Starter plan includes 2 businesses. Upgrade your plan to add another.");
    return;
  }
  const basics = workspaceBasics?.value.trim() ?? "";
  const goal = workspaceGoal?.value.trim() ?? "";
  if (!name || !basics || !goal) {
    showWorkspace("Complete the business name, business description, and main goal.");
    return;
  }
  if (businessCreateBusy) return;
  businessCreateBusy = true;
  if (workspaceCreate) workspaceCreate.disabled = true;
  showWorkspace("Creating business workspace…");
  try {
    const result = await withBusinessFlowLoading(() => apiRequest("/api/business-intelligence/onboarding", {
      method: "POST",
      body: JSON.stringify({ name, answers: { business_basics: basics, primary_goal: goal } })
    }), "Creating your business workspace…");
    if (!result.business?.id) throw new Error("Workspace was created but the response did not contain its ID.");
    workspaceForm.reset();
    await loadBusinesses(result.business.id);
    window.dispatchEvent(new CustomEvent("businessflow:workspace-changed", {
      detail: { businessId: result.business.id }
    }));
    showWorkspace("Cloud workspace created. Goals can now be saved to this business.");
    try {
      const { error: metadataError } = await supabase.auth.updateUser({ data: { businessflow_onboarding_completed: true, businessflow_onboarding_skipped: false } });
      if (metadataError) console.warn("Workspace created, but onboarding metadata could not be updated:", metadataError.message);
      if (session?.user) session.user.user_metadata = { ...(session.user.user_metadata ?? {}), businessflow_onboarding_completed: true, businessflow_onboarding_skipped: false };
    } catch (metadataError) { console.warn("Could not update onboarding metadata:", metadataError); }
    window.dispatchEvent(new CustomEvent("businessflow:workspace-ready", { detail: { hasWorkspace: true, onboardingRequired: false } }));
  } catch (error) {
    showWorkspace(error.message);
  } finally {
    businessCreateBusy = false;
    if (workspaceCreate) workspaceCreate.disabled = !(session?.user && apiConnected) || businesses.length >= 2;
  }
}
let businessCreateBusy = false;

workspaceForm?.addEventListener("submit", createBusiness);
workspaceAdd?.addEventListener("click", () => {
  if (businesses.length < 2 && workspaceCreateArea) workspaceCreateArea.hidden = false;
});
workspaceCancel?.addEventListener("click", () => {
  workspaceForm?.reset();
  if (workspaceCreateArea) workspaceCreateArea.hidden = businesses.length > 0;
});

document.querySelector("#onboarding-skip")?.addEventListener("click", async () => {
  const button = document.querySelector("#onboarding-skip");
  const message = document.querySelector("#onboarding-status");
  if (!session?.user || !supabase) return;
  if (button) button.disabled = true;
  if (message) message.textContent = "Saving your preference…";
  try {
    const { error } = await withBusinessFlowLoading(() => supabase.auth.updateUser({ data: { businessflow_onboarding_skipped: true } }), "Saving your onboarding preference…");
    if (error) throw error;
    session.user.user_metadata = { ...(session.user.user_metadata ?? {}), businessflow_onboarding_skipped: true };
    if (message) message.textContent = "";
    window.dispatchEvent(new CustomEvent("businessflow:onboarding-skipped"));
  } catch (error) {
    if (message) message.textContent = "We couldn’t save that preference. Please try again. " + (error.message || "");
  } finally { if (button) button.disabled = false; }
});
workspaceSelect?.addEventListener("change", () => {
  activeBusinessId = businesses.some(item => String(item.id) === String(workspaceSelect.value)) ? workspaceSelect.value : null;
  saveWorkspaceId(activeBusinessId);
  emitCloudState();
  window.dispatchEvent(new CustomEvent("businessflow:workspace-changed", {
    detail: { businessId: activeBusinessId }
  }));
  showWorkspace(activeBusinessId ? "Loading goals for the selected cloud workspace…" : "Select or create a workspace.");
});

importLocalGoals?.addEventListener("click", () => {
  if (!activeBusinessId || !apiConnected || !session?.user) return;
  window.dispatchEvent(new CustomEvent("businessflow:import-local-goals-requested", {
    detail: { businessId: activeBusinessId }
  }));
});

form?.addEventListener("submit", async event => {
  event.preventDefault();
  if (!supabase) { show("Sign-in is not configured. Check the Supabase public configuration."); return; }
  signIn.disabled = true;
  if (signUp) signUp.disabled = true;
  show("Signing in…");
  try {
    const { data, error } = await withBusinessFlowLoading(() => supabase.auth.signInWithPassword({ email: email.value.trim(), password: password.value }), "Signing in securely…");
    if (error) throw error;
    setSession(data.session);
    password.value = "";
    show("Signed in as " + (data.user?.email ?? "your account") + ".");
    await checkBackend();
    if (apiConnected) await loadBusinesses();
  } catch (error) {
    show(error?.message || "Sign-in failed. Check your credentials.");
  } finally {
    signIn.disabled = Boolean(session?.user);
    if (signUp) signUp.disabled = Boolean(session?.user);
  }
});

signUp?.addEventListener("click", async () => {
  if (!supabase) { show("Account creation is not configured."); return; }
  const address = email.value.trim(), secret = password.value;
  if (!address || secret.length < 8) { show("Enter a valid email and a password with at least 8 characters."); return; }
  signIn.disabled = true; signUp.disabled = true; show("Creating account…");
  try {
    const { data, error } = await withBusinessFlowLoading(() => supabase.auth.signUp({
      email: address,
      password: secret,
      options: { emailRedirectTo: window.location.href.split("#")[0] }
    }), "Creating your BusinessFlow account…");
    if (error) throw error;
    if (data.session) {
      setSession(data.session);
      show("Account created and signed in.");
      await checkBackend();
      if (apiConnected) await loadBusinesses();
    } else {
      show("Account request received. Check your email if confirmation is enabled, then sign in.");
    }
  } catch (error) { show(error?.message || "Account creation failed."); }
  finally {
    signIn.disabled = Boolean(session?.user);
    signUp.disabled = Boolean(session?.user);
  }
});

async function performSignOut() {
  if (!supabase || !session?.user) return;
  if (signOut) signOut.disabled = true;
  const sidebarSignOut = document.querySelector("#sidebar-signout");
  if (sidebarSignOut) sidebarSignOut.disabled = true;
  try {
    const { error } = await withBusinessFlowLoading(() => supabase.auth.signOut({ scope: "local" }), "Signing out of this device…");
    if (error) throw error;
    businesses = [];
    activeBusinessId = null;
    setSession(null);
    renderBusinesses();
    if (password) password.value = "";
    show("You are signed out of this device. Your business data has not been deleted.");
    showWorkspace("Sign in to reconnect your business workspace.");
    window.dispatchEvent(new CustomEvent("businessflow:workspace-changed", { detail: { businessId: null } }));
  } catch (error) {
    show(error?.message || "Sign-out failed. Your session may still be active.");
  } finally {
    if (signOut) signOut.disabled = Boolean(session?.user);
    if (sidebarSignOut) sidebarSignOut.disabled = Boolean(session?.user);
  }
}
signOut?.addEventListener("click", performSignOut);
document.querySelector("#sidebar-signout")?.addEventListener("click", performSignOut);

function memoryPayloadForApi(memory) { const categories={"Decision":"decision","Customer insight":"observation","Lesson learned":"lesson","Process":"business_context","Follow-up":"experiment_result","Other":"preference"}; return {category:categories[memory.category]||memory.category,content:{title:memory.title,date:memory.date,details:memory.content},source:"user"}; }

window.BusinessFlowCloud = Object.freeze({
  getState: () => ({
    signedIn: Boolean(session?.user),
    apiConnected,
    businessId: activeBusinessId,
    businessName: businesses.find(item => String(item.id) === String(activeBusinessId))?.name ?? null,
    userId: session?.user?.id ?? null
  }),
  request: apiRequest,
  loadInsights: async businessId => apiRequest("/api/business-intelligence/insights?business_id=" + encodeURIComponent(businessId)),
  listBusinesses: () => [...businesses],
  loadBusinesses,
  getBusinessId: () => activeBusinessId,
  loadGoals: async businessId => {
    const result = await apiRequest("/api/business-intelligence/goals?business_id=" + encodeURIComponent(businessId));
    return Array.isArray(result.goals) ? result.goals : [];
  },
  createGoal: async (businessId, goal) => {
    const result = await apiRequest("/api/business-intelligence/goals", {
      method: "POST",
      body: JSON.stringify({
        business_id: businessId,
        title: goal.title,
        metric_name: goal.unit || "units",
        current_value: Number(goal.current),
        target_value: Number(goal.target),
        due_date: goal.dueDate || null,
        status: goal.status || "active"
      })
    });
    if (!result.goal?.id) throw new Error("Goal was saved but the response did not contain its ID.");
    return result.goal;
  },
  updateGoal: async (businessId, goal) => {
    const result = await apiRequest("/api/business-intelligence/goals/" + encodeURIComponent(goal.id), {
      method: "PATCH",
      body: JSON.stringify({
        business_id: businessId,
        title: goal.title,
        metric_name: goal.unit || "units",
        current_value: Number(goal.current),
        target_value: Number(goal.target),
        due_date: goal.dueDate || null,
        status: goal.status || "active"
      })
    });
    return result.goal;
  },
  deleteGoal: async (businessId, goalId) => apiRequest(
    "/api/business-intelligence/goals/" + encodeURIComponent(goalId) + "?business_id=" + encodeURIComponent(businessId),
    { method: "DELETE" }
  ),
  loadExperiments: async businessId => {
    const result = await apiRequest("/api/business-intelligence/experiments?business_id=" + encodeURIComponent(businessId));
    return Array.isArray(result.experiments) ? result.experiments : [];
  },
  createExperiment: async (businessId, experiment) => {
    const result = await apiRequest("/api/business-intelligence/experiments", {
      method: "POST",
      body: JSON.stringify({
        business_id: businessId, title: experiment.title, hypothesis: experiment.hypothesis,
        success_metric: experiment.successMetric || null, baseline_value: experiment.baseline,
        result_value: experiment.result, learning_notes: experiment.notes || null,
        status: experiment.status, started_at: experiment.startedAt || null,
        completed_at: experiment.completedAt || null
      })
    });
    if (!result.experiment?.id) throw new Error("Experiment save did not return its ID.");
    return result.experiment;
  },
  updateExperiment: async (businessId, experiment) => {
    const result = await apiRequest("/api/business-intelligence/experiments/" + encodeURIComponent(experiment.id), {
      method: "PATCH",
      body: JSON.stringify({
        business_id: businessId, title: experiment.title, hypothesis: experiment.hypothesis,
        success_metric: experiment.successMetric || null, baseline_value: experiment.baseline,
        result_value: experiment.result, learning_notes: experiment.notes || null,
        status: experiment.status, started_at: experiment.startedAt || null,
        completed_at: experiment.completedAt || null
      })
    });
    return result.experiment;
  },
  deleteExperiment: async (businessId, experimentId) => apiRequest(
    "/api/business-intelligence/experiments/" + encodeURIComponent(experimentId) + "?business_id=" + encodeURIComponent(businessId),
    { method: "DELETE" }
  ),
  loadMemories: async businessId => { const result=await apiRequest("/api/business-intelligence/memory?business_id="+encodeURIComponent(businessId)); return Array.isArray(result.memory)?result.memory:[]; },
  createMemory: async (businessId,memory) => { const result=await apiRequest("/api/business-intelligence/memory",{method:"POST",body:JSON.stringify({business_id:businessId,...memoryPayloadForApi(memory)})}); if(!result.memory?.id)throw Error("Memory save did not return its ID."); return result.memory; },
  updateMemory: async (businessId,memoryId,payload) => { const result=await apiRequest("/api/business-intelligence/memory/"+encodeURIComponent(memoryId),{method:"PATCH",body:JSON.stringify({business_id:businessId,...payload})}); if(!result.memory?.id)throw Error("Memory update did not return the updated record."); return result.memory; },
  deleteMemory: async (businessId,memoryId) => apiRequest("/api/business-intelligence/memory/"+encodeURIComponent(memoryId)+"?business_id="+encodeURIComponent(businessId),{method:"DELETE"})
});

async function initialize() {
  if (!config.supabaseUrl || !config.supabasePublishableKey) {
    show("Account sign-in is not configured. Supabase URL and publishable key are required.");
    await checkBackend();
    return;
  }
  try {
    supabase = createClient(config.supabaseUrl, config.supabasePublishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    setSession(data.session);
    show(data.session?.user
      ? "Signed in as " + (data.session.user.email ?? "your account") + "."
      : "Not signed in. Sign in or create a BusinessFlow account.");
    supabase.auth.onAuthStateChange((_event, next) => {
      setSession(next);
      if (next?.user) {
        show("Signed in as " + (next.user.email ?? "your account") + ".");
        queueMicrotask(async () => {
          await checkBackend();
          if (apiConnected) {
            try { await loadBusinesses(); } catch (error) { console.error(error); }
          } else {
            window.dispatchEvent(new CustomEvent("businessflow:workspace-ready", {
              detail: { hasWorkspace: false, onboardingRequired: false }
            }));
          }
        });
      }
    });
  } catch (error) {
    console.error("BusinessFlow Auth initialization failed:", error);
    show("Could not initialize Supabase Auth. Check network access and project configuration.");
  }
  await checkBackend();
  if (session?.user && apiConnected) {
    try { await loadBusinesses(); } catch (error) { console.error(error); }
  } else if (session?.user) {
    window.dispatchEvent(new CustomEvent("businessflow:workspace-ready", {
      detail: { hasWorkspace: false, onboardingRequired: false }
    }));
  }
}
initialize();
