
/* BusinessFlow workspace UI. Goals and experiments are cloud-first; browser storage is limited to cache and legacy migration backups. */
"use strict";

const STORAGE_KEY = "businessflow_goals_v1";
const EXPERIMENTS_KEY = "businessflow_experiments_v1";
const MEMORY_KEY = "businessflow_memory_v1";
const LOCAL_GOALS_BACKUP_KEY = "businessflow_goals_local_backup_v1";
const LOCAL_EXPERIMENTS_BACKUP_KEY = "businessflow_experiments_local_backup_v1";
const LOCAL_MEMORY_BACKUP_KEY = "businessflow_memory_local_backup_v1";
let cloudGoalWorkspaceId = null;
let cloudGoalBusy = false;
let cloudExperimentWorkspaceId = null;
let cloudExperimentBusy = false;
let cloudMemoryWorkspaceId = null;
let cloudMemoryBusy = false;

const withBusinessFlowLoading = (task, message) => {
  const loading = window.BusinessFlowLoading;
  return loading?.run ? loading.run(task, { message }) : (typeof task === "function" ? task() : task);
};

const DEFAULT_GOALS = [];

const MEMORY_CATEGORIES = [
  "Decision",
  "Customer insight",
  "Lesson learned",
  "Process",
  "Follow-up",
  "Other"
];

const EXPERIMENT_STATUSES = [
  "draft",
  "planned",
  "running",
  "review",
  "completed",
  "cancelled"
];

let goals = [];
let experiments = [];
let editingExperimentId = null;
let memories = [];
let storageAvailable = true;

const ACTIVITY_KEY = "businessflow_activity_v1";
const ACTIVITY_LIMIT = 80;
let activityItems = [];
let activityReady = false;

function getActivityCloudState() {
  const cloud = window.BusinessFlowCloud?.getState?.();
  return cloud?.signedIn && cloud?.apiConnected && cloud?.businessId ? cloud : null;
}

let activityLoadVersion = 0;
async function loadWorkspaceActivity() {
  const requestVersion = ++activityLoadVersion;
  const cloud = getActivityCloudState();
  activityItems = [];
  renderActivityCenter();
  if (!cloud || typeof window.BusinessFlowCloud?.request !== "function") {
    const status = document.querySelector("#activity-center-status");
    if (status) status.textContent = "Connect to a cloud workspace to view activity.";
    return;
  }
  const isCurrent = () => requestVersion === activityLoadVersion &&
    (() => {
      const latest = getActivityCloudState();
      return latest?.businessId === cloud.businessId;
    })();
  try {
    const result = await window.BusinessFlowCloud.request(
      "/api/business-intelligence/activity?business_id=" + encodeURIComponent(cloud.businessId) + "&limit=80"
    );
    if (!isCurrent()) return;
    activityItems = Array.isArray(result.activity) ? result.activity.map(item => ({
      id: item.id, eventKey: item.event_key, type: item.event_type,
      title: item.title, message: item.message, entityId: item.entity_id || "",
      createdAt: item.created_at, read: Boolean(item.is_read), cloud: true
    })) : [];
    renderActivityCenter();
  } catch (error) {
    if (!isCurrent()) return;
    console.error("BusinessFlow cloud activity could not be loaded:", error);
    activityItems = [];
    renderActivityCenter();
    const status = document.querySelector("#activity-center-status");
    if (status) status.textContent = "Cloud activity is unavailable. No local activity history is being presented as cloud data.";
  }
}

function loadActivity() {
  // Do not hydrate the workspace feed from browser storage. The cloud loader owns this state.
  activityItems = [];
  activityReady = true;
  renderActivityCenter();
}

async function recordActivity(type, title, message, entityId = "") {
  if (!activityReady) return;
  const allowed = ["goal_created","goal_updated","goal_completed","goal_deleted",
    "experiment_created","experiment_updated","experiment_deleted","dataset_imported"];
  if (!allowed.includes(type)) return;
  const cloud = getActivityCloudState();
  if (!cloud || typeof window.BusinessFlowCloud?.request !== "function") {
    console.warn("Activity event was not recorded because no cloud workspace is connected:", type);
    return;
  }
  const payload = {
    business_id: cloud.businessId, event_key: createId(), event_type: type,
    title: String(title).slice(0,120), message: String(message).slice(0,300),
    entity_id: String(entityId).slice(0,100)
  };
  try {
    const result = await window.BusinessFlowCloud.request("/api/business-intelligence/activity", {
      method: "POST", body: JSON.stringify(payload)
    });
    if (getActivityCloudState()?.businessId !== cloud.businessId || !result.activity) return;
    const saved = result.activity;
    activityItems = [{
      id: saved.id, eventKey: saved.event_key, type: saved.event_type,
      title: saved.title, message: saved.message, entityId: saved.entity_id || "",
      createdAt: saved.created_at, read: Boolean(saved.is_read), cloud: true
    }, ...activityItems.filter(entry => entry.id !== saved.id)].slice(0, ACTIVITY_LIMIT);
    renderActivityCenter();
  } catch (error) {
    console.error("BusinessFlow cloud activity write failed:", error);
    const status = document.querySelector("#activity-center-status");
    if (status) status.textContent = "Activity could not be saved to the cloud. The business change remains saved.";
  }
}

function renderActivityCenter() {
  const feed = document.querySelector("#activity-feed");
  const count = document.querySelector("#activity-unread-count");
  const status = document.querySelector("#activity-center-status");
  const unread = activityItems.filter(item => !item.read).length;
  const cloud = getActivityCloudState();
  const topbarCount = document.querySelector("#topbar-notification-count");
  const notificationButton = document.querySelector("#topbar-notifications");
  if (count) count.textContent = unread + " unread";
  if (topbarCount) {
    topbarCount.textContent = unread > 99 ? "99+" : String(unread);
    topbarCount.hidden = unread === 0;
  }
  notificationButton?.setAttribute("aria-label", unread
    ? "View notifications, " + unread + " unread"
    : "View notifications");
  if (status) status.textContent = cloud
    ? activityItems.length + " workspace events · Loaded from cloud"
    : "Connect to a cloud workspace to view activity.";
  if (!feed) return;
  if (!activityItems.length) {
    feed.innerHTML = '<p class="empty-state">No activity yet. Saving a goal, updating an experiment or importing data will appear here.</p>';
    return;
  }
  feed.innerHTML = activityItems.map(item => {
    const date = new Date(item.createdAt);
    const when = Number.isNaN(date.getTime()) ? "Saved event" : date.toLocaleString();
    const symbol = item.type.startsWith("goal") ? "◎" : item.type.startsWith("experiment") ? "◇" : "↥";
    return '<article class="activity-event ' + (item.read ? "is-read" : "is-unread") + '"><span class="activity-event-icon" aria-hidden="true">' + symbol + '</span><div class="activity-event-copy"><strong>' + escapeHTML(item.title) + '</strong><p>' + escapeHTML(item.message) + '</p><small>' + escapeHTML(when) + '</small></div><span class="activity-read-state">' + (item.read ? "Read" : "New") + '</span></article>';
  }).join("");
}

function setupActivityCenter() {
  document.querySelector("#activity-mark-read")?.addEventListener("click", async () => {
    const cloud = getActivityCloudState();
    if (!cloud || typeof window.BusinessFlowCloud?.request !== "function") {
      showToast("Connect to a cloud workspace before updating activity.");
      return;
    }
    const pending = activityItems.filter(item => !item.read && item.cloud && item.id);
    if (!pending.length) return;
    try {
      await withBusinessFlowLoading(async () => {
        for (const item of pending) {
          await window.BusinessFlowCloud.request("/api/business-intelligence/activity/" + encodeURIComponent(item.id), {
            method: "PATCH", body: JSON.stringify({ business_id: cloud.businessId, is_read: true })
          });
        }
      }, "Updating workspace activity…");
      if (getActivityCloudState()?.businessId !== cloud.businessId) return;
      activityItems = activityItems.map(item => ({ ...item, read: true }));
      renderActivityCenter();
    } catch (error) {
      console.error("Could not update cloud activity read state:", error);
      showToast("Could not update activity in the cloud. No local-only change was made.");
    }
  });

  document.querySelector("#activity-clear")?.addEventListener("click", async () => {
    const cloud = getActivityCloudState();
    if (!cloud || typeof window.BusinessFlowCloud?.request !== "function") {
      showToast("Connect to a cloud workspace before clearing activity.");
      return;
    }
    if (!activityItems.length || !window.confirm("Clear this workspace's cloud activity history? This does not delete goals, experiments or imported datasets.")) return;
    try {
      await withBusinessFlowLoading(
        () => window.BusinessFlowCloud.request("/api/business-intelligence/activity?business_id=" + encodeURIComponent(cloud.businessId), { method: "DELETE" }),
        "Clearing workspace activity…"
      );
      if (getActivityCloudState()?.businessId !== cloud.businessId) return;
      activityItems = [];
      renderActivityCenter();
    } catch (error) {
      console.error("Could not clear cloud activity:", error);
      showToast("Cloud activity could not be cleared. Existing activity was preserved.");
    }
  });
}

window.addEventListener("businessflow:cloud-state", () => { void loadWorkspaceActivity(); });


/* ---------- Shared helpers ---------- */

function escapeHTML(value) {
  const entities = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  };

  return String(value ?? "").replace(/[&<>"']/g, char => entities[char]);
}

function formatText(value) {
  return escapeHTML(value).replace(/\r?\n/g, "<br>");
}

function showToast(message) {
  let toast = document.querySelector(".toast");

  if (!toast) {
    toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    document.body.appendChild(toast);
  }

  toast.textContent = message;
  toast.classList.add("show");

  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => {
    toast.classList.remove("show");
  }, 3000);
}

function createId() {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }

  return "record-" + Date.now() + "-" +
    Math.random().toString(36).slice(2, 10);
}

function updateStorageStatus() {
  const cloud = window.BusinessFlowCloud?.getState?.();
  let message;
  if (!cloud?.signedIn) message = "Sign in to access your cloud goals, experiments, and Business Memory.";
  else if (!cloud.apiConnected) message = "Cloud connection unavailable. Changes are paused; existing cloud records are preserved.";
  else if (!cloud.businessId) message = "Select a business workspace to load cloud goals, experiments, and Business Memory.";
  else {
    const goalsReady = cloudGoalWorkspaceId === cloud.businessId;
    const experimentsReady = cloudExperimentWorkspaceId === cloud.businessId;
    const memoriesReady = cloudMemoryWorkspaceId === cloud.businessId;
    message = goalsReady && experimentsReady && memoriesReady
      ? "Goals, experiments, and Business Memory are saved in your selected cloud workspace."
      : "Loading goals, experiments, and Business Memory from your cloud workspace…";
  }
  document.querySelectorAll("[data-storage-status]").forEach(element => { element.textContent = message; });
}

function saveCollection(key, collection) {
  try {
    localStorage.setItem(key, JSON.stringify(collection));
    storageAvailable = true;
    updateStorageStatus();
    return true;
  } catch (error) {
    storageAvailable = false;
    updateStorageStatus();
    console.error("BusinessFlow could not save data:", error);
    showToast("Could not save. Browser storage may be unavailable.");
    return false;
  }
}

function loadCollection(key) {
  try {
    const saved = localStorage.getItem(key);

    if (saved === null) return [];

    const parsed = JSON.parse(saved);

    if (!Array.isArray(parsed)) {
      throw new Error("Saved data must be an array.");
    }

    return parsed;
  } catch (error) {
    storageAvailable = false;
    updateStorageStatus();
    console.error("BusinessFlow could not load saved data:", error);
    return [];
  }
}

function formatDate(dateString) {
  if (!dateString) return "No date";

  const date = new Date(dateString + "T00:00:00");

  if (Number.isNaN(date.getTime())) return escapeHTML(dateString);

  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

/* ---------- Goals ---------- */

function saveGoals() {
  // Cloud is authoritative. Legacy browser data is read only by the explicit import flow.
  return true;
}

function isValidGoal(goal) {
  return Boolean(
    goal &&
    typeof goal.id === "string" &&
    typeof goal.title === "string" &&
    goal.title.trim().length > 0 &&
    Number.isFinite(Number(goal.current)) &&
    Number(goal.current) >= 0 &&
    Number.isFinite(Number(goal.target)) &&
    Number(goal.target) > 0 &&
    (goal.unit === undefined || typeof goal.unit === "string")
  );
}

function preserveLegacyBackup(sourceKey, backupKey) {
  try {
    if (localStorage.getItem(backupKey) === null) {
      const snapshot = localStorage.getItem(sourceKey);
      if (snapshot !== null) localStorage.setItem(backupKey, snapshot);
    }
  } catch (error) { console.warn("Could not preserve legacy BusinessFlow data:", error); }
}

function updateLegacyImportControls() {
  const hasRecords = (backupKey, sourceKey, validator) => {
    try {
      const raw = localStorage.getItem(backupKey) ?? localStorage.getItem(sourceKey);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) && parsed.some(validator);
    } catch { return false; }
  };
  const goalsButton = document.querySelector("#businessflow-import-local-goals");
  const experimentsButton = document.querySelector("#import-local-experiments");
  const memoryButton = document.querySelector("#import-local-memories");
  if (goalsButton) goalsButton.hidden = !hasRecords(LOCAL_GOALS_BACKUP_KEY, STORAGE_KEY, isValidGoal);
  if (experimentsButton) experimentsButton.hidden = !hasRecords(LOCAL_EXPERIMENTS_BACKUP_KEY, EXPERIMENTS_KEY, isValidExperiment);
  if (memoryButton) memoryButton.hidden = !hasRecords(LOCAL_MEMORY_BACKUP_KEY, MEMORY_KEY, isValidMemory);
}

function loadGoals() {
  preserveLegacyBackup(STORAGE_KEY, LOCAL_GOALS_BACKUP_KEY);
  goals = [];
  updateLegacyImportControls();
}

function getProgress(goal) {
  return Math.min(
    100,
    Math.round((Number(goal.current) / Number(goal.target)) * 100)
  );
}

function formatGoalValue(value, unit) {
  const number = new Intl.NumberFormat().format(Number(value) || 0);

  if (unit === "₦") return "₦" + number;

  return number + (unit ? " " + escapeHTML(unit) : "");
}

function renderGoalList(container) {
  if (!container) return;

  if (goals.length === 0) {
    container.innerHTML =
      '<p class="empty-state">No goals yet. Create your first business goal.</p>';
    return;
  }

  container.innerHTML = goals.map(goal => {
    const id = escapeHTML(goal.id);
    const title = escapeHTML(goal.title);
    const progress = getProgress(goal);
    const unit = goal.unit || "units";

    return `
      <article class="goal-item" data-goal-id="${id}">
        <div class="goal-top">
          <strong>${title}</strong>
          <span>${progress}%</span>
        </div>

        <div class="progress-track"
          role="progressbar"
          aria-label="${title} progress"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow="${progress}">
          <div class="progress-fill ${progress >= 100 ? "complete" : ""}"
            style="width:${progress}%"></div>
        </div>

        <small>
          ${formatGoalValue(goal.current, unit)}
          of ${formatGoalValue(goal.target, unit)} target
        </small>

        <div class="record-actions">
          <button class="small-button" type="button"
            data-action="update" data-id="${id}">
            Update progress
          </button>
          <button class="small-button" type="button"
            data-action="edit" data-id="${id}">
            Edit goal
          </button>
          <button class="small-button danger" type="button"
            data-action="delete" data-id="${id}">
            Delete goal
          </button>
        </div>
      </article>
    `;
  }).join("");
}

function renderAnalyticsGoals() {
  const container = document.querySelector("#analytics-goals");
  const summary = document.querySelector("#analytics-goal-summary");
  const total = document.querySelector("#analytics-goal-total");
  if (!container) return;

  const validGoals = goals.filter(goal =>
    Number.isFinite(Number(goal.current)) &&
    Number.isFinite(Number(goal.target)) &&
    Number(goal.target) > 0
  );
  const completed = validGoals.filter(goal => getProgress(goal) >= 100).length;
  const average = validGoals.length
    ? Math.round(validGoals.reduce((sum, goal) => sum + getProgress(goal), 0) / validGoals.length)
    : 0;

  if (total) total.textContent = validGoals.length + (validGoals.length === 1 ? " goal" : " goals");
  if (summary) summary.innerHTML = validGoals.length
    ? '<div class="analytics-summary-tile"><span>Average progress</span><strong>' + average + '%</strong></div><div class="analytics-summary-tile"><span>Completed goals</span><strong>' + completed + ' / ' + validGoals.length + '</strong></div>'
    : '<div class="analytics-data-readiness"><span class="analytics-readiness-mark" aria-hidden="true">◎</span><div><strong>Goal analytics are ready when you are</strong><p>Create measurable goals to see progress comparisons and completion rates here.</p></div></div>';

  if (!validGoals.length) {
    container.innerHTML = '<p class="empty-state">No measurable goals are available yet. Add a goal with a target greater than zero.</p>';
    return;
  }

  container.innerHTML = validGoals.slice()
    .sort((a, b) => getProgress(b) - getProgress(a))
    .map(goal => {
      const title = escapeHTML(goal.title);
      const progress = getProgress(goal);
      const unit = goal.unit || "units";
      return '<article class="analytics-goal-row"><div class="analytics-goal-row-head"><strong>' + title + '</strong><span>' + progress + '%</span></div><div class="analytics-goal-track" role="progressbar" aria-label="' + title + ' progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + progress + '"><div class="analytics-goal-fill ' + (progress >= 100 ? "is-complete" : "") + '" style="width:' + progress + '%"></div></div><div class="analytics-goal-meta"><span>' + formatGoalValue(goal.current, unit) + ' current</span><span>' + formatGoalValue(goal.target, unit) + ' target</span></div></article>';
    }).join("");
}

function renderAnalyticsDataReadiness() {
  const node = document.querySelector("#analytics-data-readiness");
  if (!node) return;
  const coverage = latestBusinessInsights?.coverage || {};
  const qualityNotes = Array.isArray(latestBusinessInsights?.dataQuality?.notes)
    ? latestBusinessInsights.dataQuality.notes.filter(note => typeof note === "string" && note.trim())
    : [];
  const records = Number(coverage.recordsAnalysed || 0);
  const datasets = Number(coverage.datasetCount || 0);
  const heading = records > 0 || datasets > 0
    ? records.toLocaleString() + " records analysed across " + datasets.toLocaleString() + " datasets" +
      (coverage.importsTruncated ? " · historical import cap reached" : "")
    : "Connect or import a business dataset";
  const description = records > 0
    ? "These figures are calculated from saved imported records. Review the checks below before relying on financial totals or trends."
    : "BusinessFlow analyses recognised fields and shows metrics only when the underlying records support them.";
  const warningMarkup = qualityNotes.length
    ? '<div class="analytics-data-quality"><strong>Data quality checks</strong><ul class="analytics-data-quality-notes">' +
      qualityNotes.slice(0, 6).map(note => '<li>' + escapeHTML(note) + '</li>').join("") +
      (qualityNotes.length > 6 ? '<li>' + (qualityNotes.length - 6) + ' additional checks are available in the saved dataset readout.</li>' : '') +
      '</ul></div>'
    : "";
  node.innerHTML = '<span class="analytics-readiness-mark" aria-hidden="true">' +
    (qualityNotes.length ? "!" : records > 0 || datasets > 0 ? "✓" : "↗") +
    '</span><div><strong>' + escapeHTML(heading) + '</strong><p>' +
    escapeHTML(description) + '</p>' + warningMarkup + '</div>';
}
function renderGoals() {
  renderGoalList(document.querySelector("#goal-list"));
  renderGoalList(document.querySelector("#all-goals-list"));
  renderAnalyticsGoals();

  const count = document.querySelector("#goal-count");
  if (count) count.textContent = String(goals.length);

  renderWorkspacePulse();
  updateStorageStatus();
}

async function createGoal(title, current, target, unit) {
  const cleanTitle = String(title).trim();
  const currentValue = Number(current);
  const targetValue = Number(target);
  const cleanUnit = String(unit).trim();

  if (!cleanTitle || cleanTitle.length > 120) {
    showToast("Goal name must contain 1–120 characters.");
    return false;
  }

  if (!Number.isFinite(currentValue) || currentValue < 0) {
    showToast("Current value must be zero or greater.");
    return false;
  }

  if (!Number.isFinite(targetValue) || targetValue <= 0) {
    showToast("Target must be greater than zero.");
    return false;
  }

  if (cleanUnit.length > 40) {
    showToast("Measurement unit must be 40 characters or fewer.");
    return false;
  }

  const cloud = window.BusinessFlowCloud?.getState?.();
  if (!cloud?.signedIn || !cloud.apiConnected || !cloud.businessId) {
    showToast("Connect and select a cloud workspace before saving a goal. No browser-only goal was created.");
    return false;
  }
  if (cloudGoalWorkspaceId !== cloud.businessId) {
    showToast("Cloud goals are still loading for this workspace. Try again in a moment.");
    return false;
  }
  if (cloud?.signedIn && cloud.apiConnected) {
    if (cloudGoalBusy) return false;
    cloudGoalBusy = true;
    try {
      const saved = await window.BusinessFlowCloud.createGoal(cloud.businessId, {
        title: cleanTitle, current: currentValue, target: targetValue, unit: cleanUnit || "units"
      });
      goals.push({
        id: saved.id, title: saved.title, current: Number(saved.current_value ?? 0),
        target: Number(saved.target_value ?? targetValue), unit: saved.metric_name || cleanUnit || "units"
      });
      if (!saveGoals()) showToast("Cloud goal saved, but the local browser copy could not be updated.");
      renderGoals();
      recordActivity("goal_created", "Goal created", cleanTitle, saved.id);
      showToast("Goal saved to your BusinessFlow cloud workspace.");
      return true;
    } catch (error) {
      showToast("Cloud save failed: " + error.message);
      return false;
    } finally {
      cloudGoalBusy = false;
    }
  }

  return false;
}

async function handleGoalAction(action, id) {
  const goal = goals.find(item => item.id === id);

  if (!goal) {
    showToast("Goal not found. Refresh and try again.");
    return;
  }
  const cloud = window.BusinessFlowCloud?.getState?.();
  if (!cloud?.signedIn || !cloud.apiConnected || !cloud.businessId ||
      cloud.businessId !== cloudGoalWorkspaceId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    showToast("This goal is not ready for cloud editing. Load or import it into the selected workspace first.");
    return;
  }

  if (action === "delete") {
    if (!confirm(
      'Delete "' + goal.title +
      '"? This permanently deletes the goal from the selected cloud workspace.'
    )) return;

    const cloud = window.BusinessFlowCloud?.getState?.();
    if (cloud?.signedIn && cloud.apiConnected && cloud.businessId === cloudGoalWorkspaceId && /^[0-9a-f-]{36}$/i.test(id)) {
      try {
        await withBusinessFlowLoading(() => window.BusinessFlowCloud.deleteGoal(cloud.businessId, id), "Deleting your business goal…");
      } catch (error) {
        showToast("Cloud delete failed: " + error.message);
        return;
      }
    }
    const index = goals.findIndex(item => item.id === id);
    const removed = goals.splice(index, 1)[0];
    saveGoals();
    renderGoals();
    recordActivity("goal_deleted", "Goal deleted", goal.title, id);
    showToast("Goal deleted from the cloud workspace.");
    return;
  }

  if (action === "update") {
    const input = prompt(
      'Current progress for "' + goal.title + '":',
      String(goal.current)
    );

    if (input === null) return;

    const value = Number(input);

    if (input.trim() === "" || !Number.isFinite(value) || value < 0) {
      showToast("Enter a valid number of zero or greater.");
      return;
    }

    const nextGoal = { ...goal, current: value };
    try {
      await withBusinessFlowLoading(() => window.BusinessFlowCloud.updateGoal(cloud.businessId, nextGoal), "Updating your business goal…");
    } catch (error) {
      showToast("Cloud update failed: " + error.message);
      return;
    }
    Object.assign(goal, nextGoal);
    saveGoals();
    renderGoals();
    recordActivity("goal_updated", "Goal progress updated", goal.title + ": " + value + " " + (goal.unit || "units"), id);
    showToast("Progress updated in the cloud workspace.");
    return;
  }

  if (action === "edit") {
    const title = prompt("Goal name:", goal.title);
    if (title === null) return;

    if (!title.trim() || title.trim().length > 120) {
      showToast("Goal name must contain 1–120 characters.");
      return;
    }

    const targetInput = prompt("Target value:", String(goal.target));
    if (targetInput === null) return;

    const target = Number(targetInput);

    if (
      targetInput.trim() === "" ||
      !Number.isFinite(target) ||
      target <= 0
    ) {
      showToast("Target must be greater than zero.");
      return;
    }

    const unit = prompt("Measurement unit:", goal.unit || "units");
    if (unit === null) return;

    if (unit.trim().length > 40) {
      showToast("Measurement unit must be 40 characters or fewer.");
      return;
    }

    const nextGoal = { ...goal, title: title.trim(), target, unit: unit.trim() || "units" };
    try {
      await window.BusinessFlowCloud.updateGoal(cloud.businessId, nextGoal);
    } catch (error) {
      showToast("Cloud update failed: " + error.message);
      return;
    }
    Object.assign(goal, nextGoal);
    saveGoals();
    renderGoals();
    recordActivity("goal_updated", "Goal details updated", goal.title, id);
    showToast("Goal updated in the cloud workspace.");
  }
}

function setupGoalForm() {
  const form = document.querySelector("#goal-form");
  if (!form) return;

  form.addEventListener("submit", async event => {
    event.preventDefault();

    if (!form.reportValidity()) return;

    const title = document.querySelector("#goal-title")?.value ?? "";
    const current = document.querySelector("#goal-current")?.value ?? "0";
    const target = document.querySelector("#goal-target")?.value ?? "";
    const unit = document.querySelector("#goal-unit")?.value ?? "units";

    const submitButton = event.submitter instanceof HTMLButtonElement ? event.submitter : form.querySelector('button[type="submit"]');
    const saved = window.BusinessFlowLoading
      ? await window.BusinessFlowLoading.runButton(submitButton, () => createGoal(title, current, target, unit), { message: "Saving your business goal…", buttonLabel: "Saving…" })
      : await createGoal(title, current, target, unit);
    if (saved) {
      form.reset();

      const currentField = document.querySelector("#goal-current");
      const unitField = document.querySelector("#goal-unit");

      if (currentField) currentField.value = "0";
      if (unitField) unitField.value = "customers";
    }
  });
}

function setupGoalActions() {
  document.addEventListener("click", event => {
    if (!(event.target instanceof Element)) return;

    const actionButton = event.target.closest("[data-action]");

    if (actionButton) {
      handleGoalAction(
        actionButton.dataset.action,
        actionButton.dataset.id
      );
      return;
    }

    const createButton = event.target.closest(
      "#goal-button, #create-goal, #add-goal"
    );

    if (createButton) {
      event.preventDefault();
      navigateTo("goals");
      document.querySelector("#goal-title")?.focus();
    }
  });
}

/* ---------- Experiments ---------- */

function isValidExperiment(item) {
  return Boolean(
    item &&
    typeof item.id === "string" &&
    typeof item.title === "string" &&
    item.title.trim() &&
    typeof item.hypothesis === "string" &&
    item.hypothesis.trim() &&
    (item.baseline === null ||
      item.baseline === undefined ||
      (Number.isFinite(Number(item.baseline)) && Number(item.baseline) >= 0)) &&
    (item.result === null ||
      item.result === undefined ||
      (Number.isFinite(Number(item.result)) && Number(item.result) >= 0)) &&
    EXPERIMENT_STATUSES.includes(item.status) &&
    typeof (item.notes ?? "") === "string"
  );
}

function loadExperiments() {
  preserveLegacyBackup(EXPERIMENTS_KEY, LOCAL_EXPERIMENTS_BACKUP_KEY);
  experiments = [];
  updateLegacyImportControls();
}

function saveExperiments() {
  // Cloud is authoritative. Legacy browser data is read only by the explicit import flow.
  return true;
}

let cloudExperimentsLoadVersion = 0;
async function loadCloudExperimentsForWorkspace(businessId) {
  const requestVersion = ++cloudExperimentsLoadVersion;
  const cloud = window.BusinessFlowCloud?.getState?.();
  const isCurrent = () => {
    const latest = window.BusinessFlowCloud?.getState?.();
    return requestVersion === cloudExperimentsLoadVersion &&
      latest?.signedIn && latest.apiConnected && latest.businessId === businessId;
  };
  experiments = [];
  cloudExperimentWorkspaceId = null;
  renderExperiments();
  if (!cloud?.signedIn || !cloud.apiConnected || !businessId || cloud.businessId !== businessId) {
    updateLegacyImportControls();
    updateStorageStatus();
    return;
  }
  try {
    preserveLegacyBackup(EXPERIMENTS_KEY, LOCAL_EXPERIMENTS_BACKUP_KEY);
    updateLegacyImportControls();
    const records = await window.BusinessFlowCloud.loadExperiments(businessId);
    if (!isCurrent()) return;
    experiments = records.filter(record =>
      record && typeof record.id === "string" && typeof record.title === "string" &&
      EXPERIMENT_STATUSES.includes(record.status)
    ).map(record => ({
      id: record.id, title: record.title, hypothesis: record.hypothesis || "",
      successMetric: record.success_metric || "",
      baseline: record.baseline_value == null ? null : Number(record.baseline_value),
      result: record.result_value == null ? null : Number(record.result_value),
      status: record.status, notes: record.learning_notes || record.result_summary || "",
      startedAt: record.started_at || null, completedAt: record.completed_at || null,
      createdAt: record.created_at || new Date().toISOString(),
      updatedAt: record.updated_at || record.created_at || new Date().toISOString()
    }));
    cloudExperimentWorkspaceId = businessId;
    renderExperiments();
    updateStorageStatus();
  } catch (error) {
    if (!isCurrent()) return;
    console.error("BusinessFlow cloud experiments could not load:", error);
    experiments = [];
    cloudExperimentWorkspaceId = null;
    renderExperiments();
    updateStorageStatus();
    showToast("Could not load cloud experiments. No cached experiments were substituted.");
  }
}

async function importLocalExperimentsToCloud() {
  const cloud = window.BusinessFlowCloud?.getState?.();
  if (!cloud?.signedIn || !cloud.apiConnected || !cloud.businessId) {
    showToast("Sign in, connect the backend, and select a business workspace first.");
    return;
  }
  let localRecords = [];
  try {
    const snapshot = localStorage.getItem(LOCAL_EXPERIMENTS_BACKUP_KEY) ?? localStorage.getItem(EXPERIMENTS_KEY);
    const parsed = snapshot ? JSON.parse(snapshot) : [];
    if (Array.isArray(parsed)) localRecords = parsed.filter(isValidExperiment);
  } catch {
    showToast("Could not read your browser experiment backup.");
    return;
  }
  if (!localRecords.length) { showToast("No browser experiments are available to import."); return; }
  if (!confirm("Import " + localRecords.length + " browser experiment(s) into this workspace? Existing cloud experiments with the same title will be skipped. Your browser backup will be retained.")) return;
  try {
    const remote = await withBusinessFlowLoading(() => window.BusinessFlowCloud.loadExperiments(cloud.businessId), "Checking existing experiments…");
    const titles = new Set(remote.map(item => String(item.title).trim().toLowerCase()));
    let imported = 0, skipped = 0;
    for (const item of localRecords) {
      const key = item.title.trim().toLowerCase();
      if (titles.has(key)) { skipped++; continue; }
      await withBusinessFlowLoading(() => window.BusinessFlowCloud.createExperiment(cloud.businessId, item), "Importing experiments…");
      titles.add(key); imported++;
    }
    await loadCloudExperimentsForWorkspace(cloud.businessId);
    showToast("Experiment import complete: " + imported + " imported, " + skipped + " skipped. Browser backup retained.");
  } catch (error) {
    showToast("Experiment import stopped: " + error.message + ". Browser backup retained.");
  }
}

function renderOverviewExperiments() {
  const activeCount = experiments.filter(item => item.status === "running").length;
  document.querySelectorAll('[data-metric-value="active-experiments"]').forEach(node => { node.textContent = String(activeCount); });
  document.querySelectorAll('[data-metric-note="active-experiments"]').forEach(node => { node.textContent = "From saved experiments"; });
  const overview = document.querySelector("#overview-experiment-list");
  if (!overview) return;
  if (experiments.length === 0) {
    overview.innerHTML = '<p class="empty-state">No experiments saved yet. Create one to start learning from real tests.</p>';
    return;
  }
  overview.innerHTML = [...experiments]
    .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))
    .slice(0, 3)
    .map(item => {
      const status = String(item.status || "planned");
      const label = status.charAt(0).toUpperCase() + status.slice(1);
      return '<div class="simple-item"><div><strong>' + escapeHTML(item.title) +
        '</strong><p>' + escapeHTML(label) + '</p></div><span class="status-pill ' +
        escapeHTML(status) + '">' + escapeHTML(label) + '</span></div>';
    }).join("");
  renderWorkspacePulse();
}

function renderExperiments() {
  const container = document.querySelector("#experiment-list");
  const count = document.querySelector("#experiment-count");

  if (count) count.textContent = String(experiments.length);
  renderOverviewExperiments();
  if (!container) return;

  if (experiments.length === 0) {
    container.innerHTML = `
      <p class="empty-state">
        No experiments saved yet. Create one to start testing ideas.
      </p>
    `;
    return;
  }

  container.innerHTML = experiments.map(item => {
    const id = escapeHTML(item.id);
    const result = item.result === null
      ? "Not recorded yet"
      : escapeHTML(new Intl.NumberFormat().format(item.result));
    const status = item.status.charAt(0).toUpperCase() +
      item.status.slice(1);

    return `
      <article class="record-item panel">
        <div class="record-heading">
          <div>
            <h3>${escapeHTML(item.title)}</h3>
            <span class="count-pill">${escapeHTML(status)}</span>
          </div>
        </div>

        <p><strong>Hypothesis</strong></p>
        <p>${formatText(item.hypothesis)}</p>

        <div class="record-details">
          <p><strong>Baseline:</strong>
            ${item.baseline === null
              ? "Not recorded yet"
              : escapeHTML(new Intl.NumberFormat().format(item.baseline))}
          </p>
          <p><strong>Test result:</strong> ${result}</p>
        </div>

        ${item.notes ? `
          <p><strong>Learning notes</strong></p>
          <p>${formatText(item.notes)}</p>
        ` : ""}

        <div class="record-actions">
          <button class="small-button" type="button"
            data-experiment-action="edit" data-id="${id}">
            Edit
          </button>
          <button class="small-button danger" type="button"
            data-experiment-action="delete" data-id="${id}">
            Delete
          </button>
        </div>
      </article>
    `;
  }).join("");
}

function setExperimentFormMode(isEditing) {
  const form = document.querySelector("#experiment-form");
  const submitButton = form?.querySelector('button[type="submit"]');
  const cancelButton = document.querySelector("#experiment-cancel-edit");

  if (submitButton) {
    submitButton.textContent = isEditing ? "Save changes" : "Save experiment";
  }

  if (cancelButton) cancelButton.hidden = !isEditing;
}

function cancelExperimentEdit() {
  editingExperimentId = null;
  const form = document.querySelector("#experiment-form");
  form?.reset();
  setExperimentFormMode(false);
}

function setupExperimentForm() {
  const form = document.querySelector("#experiment-form");
  if (!form) return;

  const cancelButton = document.querySelector("#experiment-cancel-edit");
  cancelButton?.addEventListener("click", cancelExperimentEdit);

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;

    const title = document.querySelector("#experiment-title").value.trim();
    const hypothesis = document.querySelector(
      "#experiment-hypothesis"
    ).value.trim();
    const baselineInput = document.querySelector(
      "#experiment-baseline"
    ).value.trim();
    const resultInput = document.querySelector(
      "#experiment-result"
    ).value.trim();
    const status = document.querySelector("#experiment-status").value;
    const notes = document.querySelector("#experiment-notes").value.trim();

    const baseline = baselineInput === "" ? null : Number(baselineInput);
    const result = resultInput === "" ? null : Number(resultInput);

    if (!title || title.length > 120) {
      showToast("Experiment name must contain 1–120 characters.");
      return;
    }

    if (!hypothesis || hypothesis.length > 1000) {
      showToast("Enter a hypothesis of up to 1,000 characters.");
      return;
    }

    if (
      baselineInput !== "" &&
      (!Number.isFinite(baseline) || baseline < 0)
    ) {
      showToast("Baseline must be zero or greater, or left blank until measured.");
      return;
    }

    if (
      resultInput !== "" &&
      (!Number.isFinite(result) || result < 0)
    ) {
      showToast("Test result must be zero or greater.");
      return;
    }

    if (!EXPERIMENT_STATUSES.includes(status)) {
      showToast("Choose a valid experiment status.");
      return;
    }

    if (notes.length > 2000) {
      showToast("Learning notes must be 2,000 characters or fewer.");
      return;
    }

    const now = new Date().toISOString();
    const cloud = window.BusinessFlowCloud?.getState?.();
    const cloudReady = Boolean(cloud?.signedIn && cloud.apiConnected && cloud.businessId &&
      cloud.businessId === cloudExperimentWorkspaceId &&
      typeof window.BusinessFlowCloud?.createExperiment === "function");
    if (!cloudReady) {
      showToast("Connect and select a cloud workspace before saving an experiment. No browser-only experiment was created.");
      return;
    }
    if (cloudExperimentBusy) return;
    if (cloudReady) cloudExperimentBusy = true;

    if (editingExperimentId !== null) {
      const item = experiments.find(entry => entry.id === editingExperimentId);

      if (!item) {
        cancelExperimentEdit();
        showToast("Experiment not found. Please try editing it again.");
        return;
      }

      const next = { ...item, title, hypothesis, baseline, result, status, notes, updatedAt: now,
        completedAt: status === "completed" ? (item.completedAt || now) : null };
      try {
        const updateTask = () => window.BusinessFlowCloud.updateExperiment(cloud.businessId, next);
        if (window.BusinessFlowLoading) await window.BusinessFlowLoading.runButton(form.querySelector('button[type="submit"]'), updateTask, { message: "Updating your experiment…", buttonLabel: "Updating…" });
        else await updateTask();
      } catch (error) {
        showToast("Cloud update failed: " + error.message); return;
      } finally { cloudExperimentBusy = false; }
      Object.assign(item, next);
      saveExperiments();
      renderExperiments(); cancelExperimentEdit();
      recordActivity("experiment_updated", "Experiment updated", title + " · " + status, item.id);
      showToast("Experiment updated in the cloud workspace.");
      return;
    }

    const newItem = { id: createId(), title, hypothesis, baseline, result, status, notes,
      successMetric: "", startedAt: status === "running" ? now : null,
      completedAt: status === "completed" ? now : null, createdAt: now, updatedAt: now };
    if (cloudReady) {
      try {
        const createTask = () => window.BusinessFlowCloud.createExperiment(cloud.businessId, newItem);
        const saved = window.BusinessFlowLoading
          ? await window.BusinessFlowLoading.runButton(form.querySelector('button[type="submit"]'), createTask, { message: "Saving your experiment…", buttonLabel: "Saving…" })
          : await createTask();
        Object.assign(newItem, { id: saved.id, status: saved.status,
          baseline: saved.baseline_value == null ? null : Number(saved.baseline_value),
          result: saved.result_value == null ? null : Number(saved.result_value),
          notes: saved.learning_notes || "", startedAt: saved.started_at || null,
          completedAt: saved.completed_at || null, createdAt: saved.created_at || now,
          updatedAt: saved.updated_at || now });
      } catch (error) { showToast("Cloud save failed: " + error.message); return; }
      finally { cloudExperimentBusy = false; }
    }
    experiments.unshift(newItem);
    saveExperiments();
    renderExperiments(); form.reset();
    recordActivity("experiment_created", "Experiment created", title + " · " + status, newItem.id);
    showToast("Experiment saved to your cloud workspace.");
  });
}

async function handleExperimentAction(action, id) {
  const index = experiments.findIndex(item => item.id === id);
  if (index < 0) {
    showToast("Experiment not found.");
    return;
  }

  const item = experiments[index];
  const cloud = window.BusinessFlowCloud?.getState?.();
  const cloudReady = Boolean(cloud?.signedIn && cloud.apiConnected && cloud.businessId &&
    cloud.businessId === cloudExperimentWorkspaceId &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));
  if (!cloudReady) {
    showToast("This experiment is not ready for cloud editing. Load or import it into the selected workspace first.");
    return;
  }

  if (action === "delete") {
    if (!confirm(
      'Delete "' + item.title +
      '" from the selected cloud workspace?'
    )) return;

    if (cloudReady) {
      try { await withBusinessFlowLoading(() => window.BusinessFlowCloud.deleteExperiment(cloud.businessId, id), "Deleting your experiment…"); }
      catch (error) { showToast("Cloud delete failed: " + error.message); return; }
    }
    const removed = experiments.splice(index, 1)[0];
    saveExperiments();
    if (editingExperimentId === id) cancelExperimentEdit();
    renderExperiments(); recordActivity("experiment_deleted", "Experiment deleted", item.title, id);
    showToast("Experiment deleted from the cloud workspace.");
    return;
  }

  if (action !== "edit") return;

  const form = document.querySelector("#experiment-form");
  if (!form) {
    showToast("The experiment form is unavailable.");
    return;
  }

  editingExperimentId = id;
  document.querySelector("#experiment-title").value = item.title;
  document.querySelector("#experiment-hypothesis").value = item.hypothesis;
  document.querySelector("#experiment-baseline").value =
    item.baseline === null ? "" : String(item.baseline);
  document.querySelector("#experiment-result").value =
    item.result === null ? "" : String(item.result);
  document.querySelector("#experiment-status").value = item.status;
  document.querySelector("#experiment-notes").value = item.notes;

  setExperimentFormMode(true);
  form.scrollIntoView({ behavior: "smooth", block: "start" });
  document.querySelector("#experiment-title").focus({ preventScroll: true });
}

function setupExperimentActions() {
  document.querySelector("#import-local-experiments")?.addEventListener("click", () => {
    void importLocalExperimentsToCloud();
  });
  document.addEventListener("click", event => {
    if (!(event.target instanceof Element)) return;

    const button = event.target.closest("[data-experiment-action]");
    if (!button) return;

    handleExperimentAction(
      button.dataset.experimentAction,
      button.dataset.id
    );
  });
}

/* ---------- Business Memory ---------- */
const MEMORY_CATEGORY_TO_API={"Decision":"decision","Customer insight":"observation","Lesson learned":"lesson","Process":"business_context","Follow-up":"experiment_result","Other":"preference"};
const MEMORY_CATEGORY_FROM_API=Object.fromEntries(Object.entries(MEMORY_CATEGORY_TO_API).map(([k,v])=>[v,k]));
function isValidMemory(x){return Boolean(x&&typeof x.id==="string"&&typeof x.title==="string"&&x.title.trim()&&MEMORY_CATEGORIES.includes(x.category)&&typeof x.date==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(x.date)&&typeof x.content==="string"&&x.content.trim());}
function loadMemories(){preserveLegacyBackup(MEMORY_KEY,LOCAL_MEMORY_BACKUP_KEY);memories=[];cloudMemoryWorkspaceId=null;updateLegacyImportControls();}
function saveMemories(){return true;}
function memoryFromCloud(r){const c=r?.content&&typeof r.content==="object"?r.content:{};const category=MEMORY_CATEGORY_FROM_API[r?.category];if(!r?.id||!category||typeof c.title!=="string"||typeof c.date!=="string"||typeof c.details!=="string")return null;const x={id:r.id,title:c.title,category,date:c.date,content:c.details,createdAt:r.created_at||new Date().toISOString(),updatedAt:r.updated_at||r.created_at||new Date().toISOString()};return isValidMemory(x)?x:null;}
let cloudMemoriesLoadVersion = 0;
async function loadCloudMemoriesForWorkspace(businessId) {
  const requestVersion = ++cloudMemoriesLoadVersion;
  const cloud = window.BusinessFlowCloud?.getState?.();
  const isCurrent = () => {
    const latest = window.BusinessFlowCloud?.getState?.();
    return requestVersion === cloudMemoriesLoadVersion &&
      latest?.signedIn && latest.apiConnected && latest.businessId === businessId;
  };
  memories = [];
  cloudMemoryWorkspaceId = null;
  renderMemories();
  updateLegacyImportControls();
  if (!cloud?.signedIn || !cloud.apiConnected || !businessId || cloud.businessId !== businessId) {
    updateStorageStatus();
    return;
  }
  try {
    preserveLegacyBackup(MEMORY_KEY, LOCAL_MEMORY_BACKUP_KEY);
    const records = await window.BusinessFlowCloud.loadMemories(businessId);
    if (!isCurrent()) return;
    memories = records.map(memoryFromCloud).filter(Boolean);
    cloudMemoryWorkspaceId = businessId;
    renderMemories();
    updateLegacyImportControls();
    updateStorageStatus();
  } catch (error) {
    if (!isCurrent()) return;
    console.error("BusinessFlow cloud memory could not load:", error);
    memories = [];
    cloudMemoryWorkspaceId = null;
    renderMemories();
    updateStorageStatus();
    showToast("Could not load cloud Business Memory. No browser cache was substituted.");
  }
}

function renderMemories(){const box=document.querySelector("#memory-list"),count=document.querySelector("#memory-count"),q=(document.querySelector("#memory-search")?.value||"").trim().toLowerCase();if(count)count.textContent=String(memories.length);if(!box)return;const rows=memories.filter(x=>[x.title,x.category,x.content,x.date].join(" ").toLowerCase().includes(q));if(!rows.length){box.innerHTML=q?'<p class="empty-state">No matching business memory found.</p>':'<p class="empty-state">No business knowledge saved in this cloud workspace yet. Add your first note.</p>';return;}box.innerHTML=rows.map(x=>{const id=escapeHTML(x.id);return `<article class="record-item panel"><div class="record-heading"><div><h3>${escapeHTML(x.title)}</h3><span class="count-pill">${escapeHTML(x.category)}</span></div><small>${formatDate(x.date)}</small></div><p>${formatText(x.content)}</p><div class="record-actions"><button class="small-button" type="button" data-memory-action="edit" data-id="${id}">Edit</button><button class="small-button danger" type="button" data-memory-action="delete" data-id="${id}">Delete</button></div></article>`;}).join("");}
function getMemoryCloudState(){const c=window.BusinessFlowCloud?.getState?.();return c?.signedIn&&c.apiConnected&&c.businessId&&c.businessId===cloudMemoryWorkspaceId&&typeof window.BusinessFlowCloud?.createMemory==="function"?c:null;}
function validateMemoryFields(t,c,d,v){if(!t||t.length>120)return "Title must contain 1–120 characters.";if(!MEMORY_CATEGORIES.includes(c))return "Choose a valid memory category.";if(!/^\d{4}-\d{2}-\d{2}$/.test(d))return "Choose a valid date.";const parsed=new Date(d+"T00:00:00");if(Number.isNaN(parsed.getTime())||parsed.toISOString().slice(0,10)!==d)return "Choose a valid calendar date.";if(!v||v.length>4000)return "Details must contain 1–4,000 characters.";return null;}
function memoryPayload(x){return {category:MEMORY_CATEGORY_TO_API[x.category],content:{title:x.title,date:x.date,details:x.content},source:"user"};}
function setupMemoryForm(){const form=document.querySelector("#memory-form");if(!form)return;const dateInput=document.querySelector("#memory-date");if(dateInput&&!dateInput.value)dateInput.value=new Date().toISOString().slice(0,10);form.addEventListener("submit",async e=>{e.preventDefault();if(!form.reportValidity())return;const cloud=getMemoryCloudState();if(!cloud){showToast("Select a connected cloud workspace and wait for Business Memory to finish loading.");return;}if(cloudMemoryBusy)return;const title=document.querySelector("#memory-title").value.trim(),category=document.querySelector("#memory-category").value,date=document.querySelector("#memory-date").value,content=document.querySelector("#memory-content").value.trim(),err=validateMemoryFields(title,category,date,content);if(err){showToast(err);return;}cloudMemoryBusy=true;const button=form.querySelector('button[type="submit"]');const saveTask=()=>window.BusinessFlowCloud.createMemory(cloud.businessId,{title,category,date,content});try{const saved=window.BusinessFlowLoading?await window.BusinessFlowLoading.runButton(button,saveTask,{message:"Saving Business Memory…",buttonLabel:"Saving…"}):await saveTask();if(window.BusinessFlowCloud?.getState?.()?.businessId!==cloud.businessId)return;const item=memoryFromCloud(saved);if(!item)throw Error("Server returned an unsupported memory record.");memories.unshift(item);renderMemories();form.reset();if(dateInput)dateInput.value=new Date().toISOString().slice(0,10);showToast("Business memory saved to your cloud workspace.");}catch(e){showToast("Cloud save failed: "+e.message);}finally{cloudMemoryBusy=false;}});}
async function handleMemoryAction(action,id){const cloud=getMemoryCloudState(),i=memories.findIndex(x=>x.id===id);if(!cloud||i<0){showToast("This memory is not loaded from the selected cloud workspace.");return;}if(cloudMemoryBusy)return;const item=memories[i];if(action==="delete"){if(!confirm('Delete "'+item.title+'" permanently from the selected cloud workspace?'))return;cloudMemoryBusy=true;try{await withBusinessFlowLoading(() => window.BusinessFlowCloud.deleteMemory(cloud.businessId,id), "Deleting Business Memory…");if(window.BusinessFlowCloud?.getState?.()?.businessId!==cloud.businessId)return;memories.splice(i,1);renderMemories();showToast("Memory deleted from the cloud workspace.");}catch(e){showToast("Cloud delete failed: "+e.message);}finally{cloudMemoryBusy=false;}return;}if(action!=="edit")return;const title=prompt("Memory title:",item.title);if(title===null)return;const category=prompt("Category: Decision, Customer insight, Lesson learned, Process, Follow-up, or Other",item.category);if(category===null)return;const date=prompt("Date (YYYY-MM-DD):",item.date);if(date===null)return;const content=prompt("Details:",item.content);if(content===null)return;const next={...item,title:title.trim(),category:category.trim(),date:date.trim(),content:content.trim()},err=validateMemoryFields(next.title,next.category,next.date,next.content);if(err){showToast(err);return;}cloudMemoryBusy=true;try{const saved=await withBusinessFlowLoading(() => window.BusinessFlowCloud.updateMemory(cloud.businessId,id,memoryPayload(next)), "Updating Business Memory…");if(window.BusinessFlowCloud?.getState?.()?.businessId!==cloud.businessId)return;const updated=memoryFromCloud(saved);if(!updated)throw Error("Server returned an unsupported updated memory.");memories[i]=updated;renderMemories();showToast("Memory updated in the cloud workspace.");}catch(e){showToast("Cloud update failed: "+e.message);}finally{cloudMemoryBusy=false;}}
async function importLocalMemoriesToCloud(){const cloud=getMemoryCloudState();if(!cloud){showToast("Sign in and select a cloud workspace first.");return;}let rows=[];try{const raw=localStorage.getItem(LOCAL_MEMORY_BACKUP_KEY)??localStorage.getItem(MEMORY_KEY),parsed=raw?JSON.parse(raw):[];if(Array.isArray(parsed))rows=parsed.filter(isValidMemory);}catch{showToast("Could not read the browser memory backup.");return;}if(!rows.length){showToast("No valid browser memories are available to import.");return;}if(!confirm("Import "+rows.length+" browser memory item(s) into this cloud workspace? Matching titles will be skipped. The browser backup will be retained."))return;cloudMemoryBusy=true;try{const remote=await withBusinessFlowLoading(() => window.BusinessFlowCloud.loadMemories(cloud.businessId), "Checking existing Business Memory…"),titles=new Set(remote.map(x=>String(x.content?.title||"").trim().toLowerCase()));let imported=0,skipped=0;for(const x of rows){const key=x.title.trim().toLowerCase();if(titles.has(key)){skipped++;continue;}await withBusinessFlowLoading(() => window.BusinessFlowCloud.createMemory(cloud.businessId,x), "Importing Business Memory…");titles.add(key);imported++;}await loadCloudMemoriesForWorkspace(cloud.businessId);showToast("Memory import complete: "+imported+" imported, "+skipped+" skipped. Browser backup retained.");}catch(e){showToast("Memory import stopped: "+e.message+". Browser backup retained.");}finally{cloudMemoryBusy=false;}}
function setupMemoryActions(){document.querySelector("#import-local-memories")?.addEventListener("click",()=>void importLocalMemoriesToCloud());document.addEventListener("click",e=>{if(!(e.target instanceof Element))return;const b=e.target.closest("[data-memory-action]");if(b)void handleMemoryAction(b.dataset.memoryAction,b.dataset.id);});}
function setupMemorySearch(){document.querySelector("#memory-search")?.addEventListener("input",renderMemories);}
/* ---------- Navigation ---------- */

function setSidebarNavigationOpen(isOpen, restoreFocus = false) {
  const sidebar = document.querySelector("#sidebar");
  const menuButton = document.querySelector(".menu-button");
  const backdrop = document.querySelector("#sidebar-backdrop");
  if (!sidebar || !menuButton) return;

  const mobile = window.matchMedia("(max-width: 760px)").matches;
  sidebar.classList.toggle("open", Boolean(isOpen));
  document.body.classList.toggle("navigation-open", Boolean(isOpen) && mobile);
  menuButton.setAttribute("aria-expanded", String(Boolean(isOpen)));

  if (mobile) {
    sidebar.inert = !isOpen;
    sidebar.setAttribute("aria-hidden", String(!isOpen));
  } else {
    sidebar.inert = false;
    sidebar.removeAttribute("aria-hidden");
  }
  backdrop?.setAttribute("aria-hidden", String(!isOpen));

  if (isOpen && mobile) {
    sidebar.querySelector('a[href], button:not([disabled])')?.focus();
  } else if (restoreFocus && mobile) {
    menuButton.focus();
  }
}

function navigateTo(pageId, options = {}) {
  let page = document.getElementById(pageId);
  if (!page || !page.classList.contains("page")) return;

  const cloudState = window.BusinessFlowCloud?.getState?.();
  if (pageId === "account" && cloudState?.signedIn) {
    pageId = "settings";
    page = document.getElementById(pageId);
  } else if (pageId !== "account" && !cloudState?.signedIn) {
    pageId = "account";
    page = document.getElementById(pageId);
  }

  const progress = document.querySelector("#bf-route-progress");
  if (progress) {
    progress.classList.remove("is-active");
    void progress.offsetWidth;
    progress.classList.add("is-active");
    window.clearTimeout(navigateTo.progressTimer);
    navigateTo.progressTimer = window.setTimeout(() => {
      progress.classList.remove("is-active");
    }, 650);
  }

  document.querySelectorAll(".page").forEach(item => {
    item.classList.toggle("active", item === page);
  });

  document.querySelectorAll(".nav-link[data-page], .mobile-tab[data-page]").forEach(link => {
    const active = link.dataset.page === pageId;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });

  const breadcrumb = document.querySelector("#current-section");
  const activeLink = document.querySelector('.nav-link[data-page="' + pageId + '"]');
  if (breadcrumb) {
    breadcrumb.textContent = activeLink
      ? activeLink.textContent.trim()
      : (page.querySelector("h1")?.textContent || "Workspace");
  }

  setSidebarNavigationOpen(false);
  const pageHeading = page.querySelector("h1");
  if (pageHeading) {
    pageHeading.setAttribute("tabindex", "-1");
    pageHeading.focus({ preventScroll: true });
  }

  if (location.hash !== "#" + pageId) {
    if (options.history !== false) history.pushState({ pageId }, "", "#" + pageId);
    else history.replaceState({ pageId }, "", "#" + pageId);
  }
}

function setupNavigation() {
  document.querySelectorAll(".nav-link[data-page]").forEach(link => {
    link.addEventListener("click", event => {
      event.preventDefault();
      navigateTo(link.dataset.page);
    });
  });

  document.querySelectorAll("[data-go-to]").forEach(button => {
    button.addEventListener("click", () => {
      navigateTo(button.dataset.goTo);
    });
  });

  document.querySelector("#topbar-notifications")?.addEventListener("click", () => {
    navigateTo("activity");
  });
  document.querySelector("#topbar-settings")?.addEventListener("click", () => {
    navigateTo("settings");
  });

  const menuButton = document.querySelector(".menu-button");
  const sidebar = document.querySelector("#sidebar");
  const backdrop = document.querySelector("#sidebar-backdrop");

  setSidebarNavigationOpen(false);
  menuButton?.addEventListener("click", () => {
    const isOpen = menuButton.getAttribute("aria-expanded") !== "true";
    setSidebarNavigationOpen(isOpen);
  });
  backdrop?.addEventListener("click", () => {
    setSidebarNavigationOpen(false, true);
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !sidebar?.classList.contains("open")) return;
    setSidebarNavigationOpen(false, true);
  });
  window.addEventListener("resize", () => {
    const isOpen = sidebar?.classList.contains("open") || false;
    if (!window.matchMedia("(max-width: 760px)").matches) {
      setSidebarNavigationOpen(false);
    } else {
      setSidebarNavigationOpen(isOpen);
    }
  });

  document.querySelectorAll(".mobile-tab[data-page]").forEach(link => {
    link.addEventListener("click", event => {
      event.preventDefault();
      navigateTo(link.dataset.page);
    });
  });

  const restoreRouteFromHistory = () => {
    const pageId = location.hash.slice(1);
    const page = document.getElementById(pageId);
    if (page?.classList.contains("page")) navigateTo(pageId, { history: false });
  };
  window.addEventListener("popstate", restoreRouteFromHistory);
  window.addEventListener("hashchange", restoreRouteFromHistory);
}

let cloudGoalsLoadVersion = 0;
async function loadCloudGoalsForWorkspace(businessId) {
  const requestVersion = ++cloudGoalsLoadVersion;
  const cloud = window.BusinessFlowCloud?.getState?.();
  const isCurrent = () => {
    const latest = window.BusinessFlowCloud?.getState?.();
    return requestVersion === cloudGoalsLoadVersion &&
      latest?.signedIn && latest.apiConnected && latest.businessId === businessId;
  };
  goals = [];
  cloudGoalWorkspaceId = null;
  renderGoals();
  if (!cloud?.signedIn || !cloud.apiConnected || !businessId || cloud.businessId !== businessId) {
    updateLegacyImportControls();
    updateStorageStatus();
    return;
  }
  try {
    preserveLegacyBackup(STORAGE_KEY, LOCAL_GOALS_BACKUP_KEY);
    updateLegacyImportControls();
    const records = await window.BusinessFlowCloud.loadGoals(businessId);
    if (!isCurrent()) return;
    goals = records.filter(record =>
      record && typeof record.id === "string" && typeof record.title === "string" &&
      Number.isFinite(Number(record.current_value)) && Number(record.current_value) >= 0 &&
      record.target_value !== null && Number.isFinite(Number(record.target_value)) && Number(record.target_value) > 0
    ).map(record => ({
      id: record.id, title: record.title, current: Number(record.current_value),
      target: Number(record.target_value), unit: record.metric_name || "units"
    }));
    cloudGoalWorkspaceId = businessId;
    renderGoals();
    updateStorageStatus();
  } catch (error) {
    if (!isCurrent()) return;
    console.error("BusinessFlow cloud goals could not load:", error);
    goals = [];
    cloudGoalWorkspaceId = null;
    renderGoals();
    updateStorageStatus();
    showToast("Could not load cloud goals. No cached goals were substituted.");
  }
}

async function importLocalGoalsToCloud() {
  const cloud = window.BusinessFlowCloud?.getState?.();
  if (!cloud?.signedIn || !cloud.apiConnected || !cloud.businessId) {
    showToast("Sign in, connect the backend, and select a business workspace first.");
    return;
  }
  let localRecords = [];
  try {
    const snapshot = localStorage.getItem(LOCAL_GOALS_BACKUP_KEY) ?? localStorage.getItem(STORAGE_KEY);
    const parsed = snapshot ? JSON.parse(snapshot) : [];
    if (Array.isArray(parsed)) localRecords = parsed.filter(isValidGoal);
  } catch (error) {
    showToast("Could not read local goals for import.");
    return;
  }
  if (!localRecords.length) {
    showToast("No valid browser goals were found to import.");
    return;
  }
  if (!confirm("Import " + localRecords.length + " browser goal(s) into the selected business? Existing cloud goals with the same name will be skipped. Your local backup will be kept.")) return;

  try {
    const remote = await withBusinessFlowLoading(() => window.BusinessFlowCloud.loadGoals(cloud.businessId), "Checking existing business goals…");
    const existingTitles = new Set(remote.map(item => String(item.title).trim().toLowerCase()));
    let imported = 0, skipped = 0;
    for (const local of localRecords) {
      if (existingTitles.has(local.title.trim().toLowerCase())) {
        skipped++;
        continue;
      }
      await withBusinessFlowLoading(() => window.BusinessFlowCloud.createGoal(cloud.businessId, local), "Importing business goals…");
      existingTitles.add(local.title.trim().toLowerCase());
      imported++;
    }
    await loadCloudGoalsForWorkspace(cloud.businessId);
    showToast("Import complete: " + imported + " imported, " + skipped + " skipped. Local backup retained.");
  } catch (error) {
    showToast("Import stopped: " + error.message + ". Your local backup was retained; retry safely.");
  }
}

window.addEventListener("businessflow:auth-state", event => {
  const signedIn = Boolean(event.detail?.signedIn);
  if (!signedIn) {
    navigateTo("account");
  } else if (location.hash === "#account" || document.querySelector("#account")?.classList.contains("active")) {
    navigateTo("settings");
  }
});

window.addEventListener("businessflow:workspace-ready", event => {
  const required = Boolean(event.detail?.onboardingRequired);
  const hasWorkspace = Boolean(event.detail?.hasWorkspace);
  const gate = document.querySelector("#onboarding-gate");
  if (gate) gate.hidden = !required || hasWorkspace;
  updateWorkspaceIdentity({ signedIn: true, apiConnected: true, businessId: event.detail?.businessId, businessName: event.detail?.businessName });
  navigateTo("overview");
});

document.querySelector("#onboarding-setup")?.addEventListener("click", () => {
  const gate = document.querySelector("#onboarding-gate");
  if (gate) gate.hidden = true;
  navigateTo("settings");
  document.querySelector("#business-workspace-name")?.focus({ preventScroll: true });
});

window.addEventListener("businessflow:onboarding-skipped", () => {
  const gate = document.querySelector("#onboarding-gate");
  if (gate) gate.hidden = true;
  navigateTo("overview");
});

window.addEventListener("businessflow:workspace-changed", event => {
  const businessId = event.detail?.businessId ?? null;
  void loadCloudGoalsForWorkspace(businessId);
  void loadCloudExperimentsForWorkspace(businessId);
  void loadCloudMemoriesForWorkspace(businessId);
  void loadBusinessInsights(businessId);
});

let latestBusinessInsights = null;
/* ---------- Workspace pulse: derived only from saved records ---------- */
function renderWorkspacePulse() {
  const goalCount = document.querySelector("#pulse-goals-count");
  const experimentCount = document.querySelector("#pulse-experiments-count");
  const insightCount = document.querySelector("#pulse-insights-count");
  const experimentFeed = document.querySelector("#pulse-experiment-activity");
  const goalFocus = document.querySelector("#pulse-goal-focus");
  const caption = document.querySelector("#workspace-pulse-caption");
  const running = experiments.filter(item => item.status === "running").length;
  const insights = Array.isArray(latestBusinessInsights?.insights) ? latestBusinessInsights.insights : [];

  if (goalCount) goalCount.textContent = String(goals.length);
  if (experimentCount) experimentCount.textContent = String(running);
  if (insightCount) insightCount.textContent = String(insights.length);
  if (caption) {
    const cloud = window.BusinessFlowCloud?.getState?.();
    caption.textContent = cloud?.signedIn && cloud?.businessId
      ? "Summary of saved goals, experiments and verified business insights."
      : "Browser-saved goals and experiments. Connect a workspace for cloud intelligence.";
  }

  if (experimentFeed) {
    const recent = [...experiments]
      .sort((a,b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))
      .slice(0,3);
    experimentFeed.innerHTML = recent.length ? recent.map(item => {
      const status = String(item.status || "planned");
      const date = item.updatedAt || item.createdAt;
      const dateLabel = date && !Number.isNaN(Date.parse(date)) ? new Date(date).toLocaleDateString(undefined,{month:"short",day:"numeric"}) : "Saved experiment";
      return '<article class="pulse-activity-item"><span class="pulse-activity-mark" aria-hidden="true">◇</span><div class="pulse-activity-copy"><strong>' + escapeHTML(item.title) + '</strong><small>' + escapeHTML(status.charAt(0).toUpperCase()+status.slice(1)) + ' · ' + escapeHTML(dateLabel) + '</small></div></article>';
    }).join("") : '<p class="pulse-empty">No experiments saved yet. Create a test to start recording what your business learns.</p>';
  }

  if (goalFocus) {
    const focus = [...goals].sort((a,b) => getProgress(b)-getProgress(a)).slice(0,3);
    goalFocus.innerHTML = focus.length ? focus.map(goal => {
      const progress = getProgress(goal);
      return '<article class="pulse-goal-item"><div class="pulse-goal-top"><strong>' + escapeHTML(goal.title) + '</strong><span>' + progress + '%</span></div><div class="progress-track" role="progressbar" aria-label="' + escapeHTML(goal.title) + ' progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + progress + '"><div class="progress-fill ' + (progress >= 100 ? "complete" : "") + '" style="width:' + progress + '%"></div></div></article>';
    }).join("") : '<p class="pulse-empty">No saved goals yet. Create a goal to give your business a measurable direction.</p>';
  }
}

function renderGreyWorkspaceBrief() {
  const root = document.querySelector("#grey-brief-insights");
  const status = document.querySelector("#grey-brief-status");
  if (!root) return;
  const state = window.BusinessFlowCloud?.getState?.() ?? {};
  if (!state.signedIn || !state.apiConnected || !state.businessId) {
    if (status) status.textContent = "Sign in and select a connected workspace to load verified business context.";
    root.innerHTML = '<p class="empty-state">Grey needs an authenticated business workspace before it can review your records.</p>';
    return;
  }
  const result = latestBusinessInsights;
  if (!result || result.business?.id !== state.businessId) {
    if (status) status.textContent = "Loading verified workspace context…";
    root.innerHTML = '<p class="empty-state">Business insights are being loaded. No business conclusions are available yet.</p>';
    return;
  }
  const coverage = result.coverage || {};
  const metrics = result.metrics || {};
  if (status) status.textContent = (result.business?.name || state.businessName || "Selected workspace") +
    " · " + (result.engine || "BusinessFlow analysis") + " · " +
    (result.generatedAt ? "Updated " + new Date(result.generatedAt).toLocaleString() : "Current workspace snapshot");
  const metricRows = [
    ["Records analysed", Number(coverage.recordsAnalysed || 0).toLocaleString()],
    ["Active goals", Number(coverage.activeGoalsCount || 0).toLocaleString()],
    ["Active experiments", Number(coverage.activeExperimentsCount || 0).toLocaleString()],
    ["Revenue total", metrics.revenueTotal == null ? "Not available" : Number(metrics.revenueTotal).toLocaleString() + " " + String(metrics.revenueCurrency || result.business?.currencyCode || "XOF")]
  ];
  const metricMarkup = metricRows.map(([label,value]) =>
    '<div class="grey-brief-metric"><span>' + escapeHTML(label) + '</span><strong>' + escapeHTML(value) + '</strong></div>'
  ).join("");
  const insights = Array.isArray(result.insights) ? result.insights.slice(0,4) : [];
  const insightMarkup = insights.map(item =>
    '<article class="grey-brief-insight"><strong>' + escapeHTML(item.title || "Workspace insight") +
    '</strong><p>' + escapeHTML(item.summary || "No summary available.") +
    '</p><small>Evidence: ' + escapeHTML(item.evidence || "No supporting records") +
    '</small><p class="grey-brief-next"><b>Suggested next step:</b> ' +
    escapeHTML(item.recommendedAction || "Review the underlying business records.") + '</p></article>'
  ).join("");
  root.innerHTML = '<div class="grey-brief-metrics">' + metricMarkup + '</div>' +
    (insightMarkup || '<p class="empty-state">No verified insights are available yet.</p>') +
    '<p class="grey-brief-disclaimer">This briefing uses saved workspace records and rule-based analysis. Recommendations are not completed actions.</p>';
}

function renderDashboardMetrics(result) {
  const metrics = result?.metrics || {};
  const coverage = result?.coverage || {};
  const records = Number(coverage.recordsAnalysed || 0);
  const currency = String(metrics.revenueCurrency || result?.business?.currencyCode || "XOF");
  const format = value => Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });

  document.querySelectorAll('[data-business-metric="revenue"]').forEach(node => {
    node.textContent = metrics.revenueTotal == null ? "—" : format(metrics.revenueTotal) + " " + currency;
  });
  document.querySelectorAll('[data-business-metric-note="revenue"]').forEach(node => {
    node.textContent = metrics.revenueTotal == null
      ? "No verified revenue field mapped"
      : records.toLocaleString() + " imported rows · snapshot";
  });
  document.querySelectorAll('[data-business-metric="customers"]').forEach(node => {
    node.textContent = metrics.customers == null ? "—" : Number(metrics.customers).toLocaleString();
  });
  document.querySelectorAll('[data-business-metric-note="customers"]').forEach(node => {
    node.textContent = metrics.customers == null
      ? "Map a customer ID, email or name"
      : Number(metrics.repeatCustomers || 0).toLocaleString() + " repeat customers · imported snapshot";
  });
  document.querySelectorAll('[data-business-metric="conversion"]').forEach(node => { node.textContent = "—"; });
  document.querySelectorAll('[data-business-metric-note="conversion"]').forEach(node => {
    node.textContent = "Not calculated: conversion events are not mapped";
  });

  const status = records
    ? records.toLocaleString() + " imported records analysed. These figures describe the saved dataset, not a live connection."
    : "No imported records are available for this workspace yet.";
  ["#overview-data-status", "#analytics-data-status"].forEach(selector => {
    const node = document.querySelector(selector);
    if (node) node.textContent = status;
  });
}

function renderAnalyticsRevenueTrend(result) {
  const selectors = ["#analytics-revenue-chart", "#overview-revenue-chart"];
  const metrics = result?.metrics || {};
  const rawPoints = Array.isArray(metrics.monthlyRevenue) ? metrics.monthlyRevenue : [];
  const byMonth = new Map();

  for (const point of rawPoints) {
    if (!point || typeof point.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(point.month)) continue;
    if (point.total === null || point.total === undefined || point.total === "") continue;
    const total = Number(point.total);
    if (!Number.isFinite(total)) continue;
    byMonth.set(point.month, { month: point.month, total });
  }

  const points = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  const currency = String(metrics.revenueCurrency || result?.business?.currencyCode || "currency units");
  const monthOrdinal = month => {
    const [year, value] = month.split("-").map(Number);
    return year * 12 + value - 1;
  };
  const formatAmount = value => new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 2
  }).format(value);
  const formatMonth = month => {
    const [year, value] = month.split("-").map(Number);
    return new Date(Date.UTC(year, value - 1, 1)).toLocaleDateString(undefined, {
      month: "short", year: "numeric", timeZone: "UTC"
    });
  };

  selectors.forEach(selector => {
    const root = document.querySelector(selector);
    if (!root) return;
    root.classList.remove("chart-empty");

    if (points.length < 2 || monthOrdinal(points[0].month) === monthOrdinal(points[points.length - 1].month)) {
      root.classList.add("chart-empty");
      const hasMultipleCurrencies = Array.isArray(metrics.revenueCurrencies) && metrics.revenueCurrencies.length > 1;
      const emptyMessage = hasMultipleCurrencies
        ? "Revenue is available in multiple currencies. BusinessFlow keeps these totals separate and withholds a combined monthly trend; the revenue insight lists each currency separately."
        : "A verified revenue and date mapping across at least two distinct months is required to show a trend.";
      root.innerHTML = '<p class="empty-state">' + escapeHTML(emptyMessage) + '</p>';
      const noteNode = document.querySelector(selector === "#analytics-revenue-chart"
        ? "#analytics-revenue-chart-note" : "#overview-revenue-chart-note");
      if (noteNode) noteNode.textContent = emptyMessage;
      return;
    }

    const width = 920;
    const height = 360;
    const left = 88;
    const right = 24;
    const top = 24;
    const bottom = 58;
    const plotWidth = width - left - right;
    const plotHeight = height - top - bottom;
    const firstMonth = monthOrdinal(points[0].month);
    const lastMonth = monthOrdinal(points[points.length - 1].month);
    const minValue = Math.min(0, ...points.map(point => point.total));
    const maxValue = Math.max(0, ...points.map(point => point.total));
    const valueSpan = maxValue - minValue || 1;
    const yMin = minValue - valueSpan * 0.08;
    const yMax = maxValue + valueSpan * 0.08;
    const xForMonth = month => left + ((monthOrdinal(month) - firstMonth) / (lastMonth - firstMonth)) * plotWidth;
    const yForValue = value => top + ((yMax - value) / (yMax - yMin)) * plotHeight;
    const tickCount = 4;
    const grid = [];
    for (let index = 0; index <= tickCount; index++) {
      const value = yMin + ((yMax - yMin) * index / tickCount);
      const y = yForValue(value);
      grid.push(
        '<line class="revenue-trend-grid-line" x1="' + left + '" y1="' + y.toFixed(2) +
        '" x2="' + (width - right) + '" y2="' + y.toFixed(2) + '"></line>' +
        '<text class="revenue-trend-y-label" x="' + (left - 12) + '" y="' + (y + 4).toFixed(2) +
        '" text-anchor="end">' + escapeHTML(formatAmount(value)) + '</text>'
      );
    }

    const firstYear = Number(points[0].month.slice(0, 4));
    const lastYear = Number(points[points.length - 1].month.slice(0, 4));
    const xTicks = new Map();
    xTicks.set(points[0].month, formatMonth(points[0].month));
    for (let year = firstYear; year <= lastYear; year++) {
      const jan = String(year) + "-01";
      if (monthOrdinal(jan) >= firstMonth && monthOrdinal(jan) <= lastMonth) {
        xTicks.set(jan, String(year));
      }
    }
    xTicks.set(points[points.length - 1].month, formatMonth(points[points.length - 1].month));
    const xLabels = [...xTicks.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([month, label]) => {
      const x = xForMonth(month);
      return '<line class="revenue-trend-tick" x1="' + x.toFixed(2) + '" y1="' + (height - bottom) +
        '" x2="' + x.toFixed(2) + '" y2="' + (height - bottom + 6) + '"></line>' +
        '<text class="revenue-trend-x-label" x="' + x.toFixed(2) + '" y="' + (height - bottom + 25) +
        '" text-anchor="middle">' + escapeHTML(label) + '</text>';
    }).join("");

    const segments = [];
    let currentSegment = [];
    for (const point of points) {
      if (currentSegment.length && monthOrdinal(point.month) - monthOrdinal(currentSegment[currentSegment.length - 1].month) > 1) {
        segments.push(currentSegment);
        currentSegment = [];
      }
      currentSegment.push(point);
    }
    if (currentSegment.length) segments.push(currentSegment);

    const paths = segments.filter(segment => segment.length > 1).map(segment => {
      const commands = segment.map((point, index) =>
        (index === 0 ? "M" : "L") + xForMonth(point.month).toFixed(2) + " " + yForValue(point.total).toFixed(2)
      ).join(" ");
      return '<path class="revenue-trend-line" d="' + commands + '"></path>';
    }).join("");

    const pointsMarkup = points.map(point => {
      const x = xForMonth(point.month);
      const y = yForValue(point.total);
      const label = formatMonth(point.month) + ": " + formatAmount(point.total) + " " + currency;
      return '<circle class="revenue-trend-point" cx="' + x.toFixed(2) + '" cy="' + y.toFixed(2) +
        '" r="4"><title>' + escapeHTML(label) + '</title></circle>';
    }).join("");

    const zeroY = yForValue(0);
    const svg = '<svg class="revenue-trend-svg" viewBox="0 0 ' + width + " " + height +
      '" role="img" aria-label="' + escapeHTML("Monthly revenue trend in " + currency) + '">' +
      '<title>Monthly revenue trend</title>' +
      '<desc>Imported monthly revenue values. Months with no imported records are shown as gaps and are not treated as zero.</desc>' +
      grid.join("") +
      '<line class="revenue-trend-zero-line" x1="' + left + '" y1="' + zeroY.toFixed(2) +
      '" x2="' + (width - right) + '" y2="' + zeroY.toFixed(2) + '"></line>' +
      paths + pointsMarkup + xLabels +
      '<text class="revenue-trend-axis-title" x="18" y="' + (top + plotHeight / 2) +
      '" text-anchor="middle" transform="rotate(-90 18 ' + (top + plotHeight / 2) + ')">Amount (' +
      escapeHTML(currency) + ')</text></svg>';

    const missingMonths = Array.isArray(metrics.monthlyRevenueMissingMonths)
      ? metrics.monthlyRevenueMissingMonths.length : 0;
    const note = missingMonths
      ? "Observed months only. " + missingMonths + " month(s) without imported rows are shown as gaps, not zero revenue."
      : "Monthly totals calculated from saved imported records. This is not a live feed.";
    root.innerHTML = svg;
    root.setAttribute("aria-describedby", selector.slice(1) + "-note");
    const noteNode = document.querySelector(selector === "#analytics-revenue-chart"
      ? "#analytics-revenue-chart-note" : "#overview-revenue-chart-note");
    if (noteNode) noteNode.textContent = note;
  });
}

function renderOverviewRecommendation() {
  const root = document.querySelector("#overview-recommendation");
  const warning = document.querySelector("#overview-currency-warning");
  const result = latestBusinessInsights;
  const insights = Array.isArray(result?.insights) ? result.insights : [];
  const preferredTypes = ["customers", "revenue", "mapping", "product_mix", "product", "goals", "experiments", "coverage"];
  const item = preferredTypes.map(type => insights.find(insight => insight.type === type)).find(Boolean) || insights[0];
  if (root) {
    root.innerHTML = item
      ? '<article class="overview-recommendation"><strong>' + escapeHTML(item.title || "Business recommendation") +
        '</strong><p>' + escapeHTML(item.summary || "Review the available business evidence.") +
        '</p><p class="insight-action"><b>Next step:</b> ' + escapeHTML(item.recommendedAction || "Review the underlying business records.") +
        '</p><small><b>Evidence:</b> ' + escapeHTML(item.evidence || "No supporting records available.") + '</small></article>'
      : '<p class="empty-state">No verified recommendation is available yet. Import business records or connect a supported data source.</p>';
  }
  const currencyNote = (result?.dataQuality?.notes || []).find(note => /mapped amount column indicates|source currency/i.test(String(note)));
  if (warning) {
    warning.hidden = !currencyNote;
    warning.textContent = currencyNote ? "Currency check required: " + currencyNote : "";
  }
}

function renderBusinessInsights() {
  const analytics = document.querySelector("#analytics-insights");
  const result = latestBusinessInsights;
  renderDashboardMetrics(result);
  renderAnalyticsRevenueTrend(result);
  renderOverviewRecommendation();
  if (!result) {
    if (analytics) analytics.innerHTML = '<p class="empty-state">Select a workspace to generate verified business insights.</p>';
    renderWorkspacePulse();
    renderAnalyticsDataReadiness();
    return;
  }
  const coverage = result.coverage || {};
  const markup = (result.insights || []).map(item => {
    const priority = item.priority === "high" ? "Priority" : item.priority === "low" ? "Monitor" : "Insight";
    return '<article class="insight-item"><div class="insight-item-top"><span class="insight-type">' + escapeHTML(priority) + '</span><strong>' + escapeHTML(item.title) + '</strong></div><p>' + escapeHTML(item.summary) + '</p><small><b>Evidence:</b> ' + escapeHTML(item.evidence || "No supporting records") + '</small><p class="insight-action"><b>Recommended next step:</b> ' + escapeHTML(item.recommendedAction) + '</p></article>';
  }).join("");
  const content = markup || '<p class="empty-state">No recommendations are available yet.</p>';
  if (analytics) analytics.innerHTML = content;
  renderWorkspacePulse();
  renderAnalyticsDataReadiness();
  renderGreyWorkspaceBrief();
}
let businessInsightsLoadVersion = 0;
async function loadBusinessInsights(businessId) {
  const requestVersion = ++businessInsightsLoadVersion;
  const cloud = window.BusinessFlowCloud;
  const status = document.querySelector("#overview-intelligence-status");
  const isCurrent = () => {
    const latest = cloud?.getState?.();
    return requestVersion === businessInsightsLoadVersion &&
      latest?.signedIn && latest?.apiConnected && latest?.businessId === businessId;
  };
  if (!businessId || !cloud?.getState?.().signedIn || !cloud?.getState?.().apiConnected || typeof cloud.loadInsights !== "function") {
    latestBusinessInsights = null;
    renderBusinessInsights();
    renderGreyWorkspaceBrief();
    return;
  }
  if (status) status.textContent = "Analysing your business records…";
  try {
    const result = await cloud.loadInsights(businessId);
    if (!isCurrent()) return;
    latestBusinessInsights = result;
    renderBusinessInsights();
    renderGreyWorkspaceBrief();
  } catch (error) {
    if (!isCurrent()) return;
    latestBusinessInsights = null;
    if (status) status.textContent = error.message || "Business intelligence could not load.";
    renderBusinessInsights();
    renderGreyWorkspaceBrief();
  }
}

function updateWorkspaceIdentity(state = {}) {
  const name = String(state.businessName || "").trim();
  const signedIn = Boolean(state.signedIn);
  const connected = Boolean(state.apiConnected);
  const profileName = document.querySelector("#workspace-profile-name");
  const avatar = document.querySelector("#workspace-avatar");
  const caption = document.querySelector("#workspace-profile-caption");
  const syncLabel = document.querySelector("#workspace-sync-label");
  const greeting = document.querySelector("#overview-greeting");
  const workspaceContext = document.querySelector("#overview-workspace-context");
  const manageButton = document.querySelector("#manage-workspace-button");
  if (profileName) profileName.textContent = name || (signedIn ? "Choose a workspace" : "Your business");
  if (avatar) avatar.textContent = name ? name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase() : "BF";
  if (caption) caption.textContent = name ? "Active business workspace" : "Business workspace";
  if (syncLabel) syncLabel.textContent = !signedIn ? "Sign in to sync your workspace" : !connected ? "Connection unavailable" : name ? "Connected · " + name : "Connected · Select a workspace";
  if (greeting) {
    const hour = Number(new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Abidjan",
      hour: "2-digit",
      hourCycle: "h23"
    }).format(new Date()));
    const salutation = hour >= 5 && hour < 12 ? "Good morning"
      : hour >= 12 && hour < 17 ? "Good afternoon"
      : hour >= 17 && hour < 21 ? "Good evening"
      : "Welcome back";
    greeting.textContent = name ? salutation + ", " + name + "." : salutation + " to BusinessFlow.";
  }
  if (workspaceContext) {
    workspaceContext.textContent = name ? "Business workspace · XOF"
      : signedIn ? "Choose a business workspace" : "Business workspace · XOF";
  }
  if (manageButton) manageButton.textContent = name ? "Manage workspace" : "Set up workspace";
  document.body.classList.toggle("workspace-ready", Boolean(signedIn && connected && state.businessId));
}

window.addEventListener("businessflow:cloud-state", event => {
  const state = event.detail ?? {};
  updateWorkspaceIdentity(state);
  if (!state.signedIn || !state.apiConnected || !state.businessId) {
    cloudGoalsLoadVersion++;
    cloudExperimentsLoadVersion++;
    cloudMemoriesLoadVersion++;
    cloudGoalWorkspaceId = null;
    cloudExperimentWorkspaceId = null;
    cloudMemoryWorkspaceId = null;
    loadGoals();
    loadExperiments();
    memories = [];
    renderGoals();
    renderExperiments();
    renderMemories();
    updateStorageStatus();
  }
});
window.addEventListener("businessflow:import-local-goals-requested", () => {
  void importLocalGoalsToCloud();
});
window.addEventListener("businessflow:import-local-experiments-requested", () => {
  void importLocalExperimentsToCloud();
});

/* ---------- Shared BusinessFlow loading manager ---------- */
function initializeBusinessFlowLoading() {
  const boot = document.querySelector("#bf-loading-screen");
  const action = document.querySelector("#bf-action-loading");
  const message = document.querySelector("#bf-action-loading-message");
  const active = new Map();
  let nextToken = 0;
  let revealTimer = null;
  let bootFinished = false;

  const finishBoot = () => {
    if (bootFinished) return;
    bootFinished = true;
    boot?.classList.add("is-leaving");
    window.setTimeout(() => boot?.remove(), 350);
  };

  const syncOverlay = () => {
    if (!active.size) {
      if (revealTimer !== null) {
        window.clearTimeout(revealTimer);
        revealTimer = null;
      }
      action?.classList.remove("is-visible");
      action?.setAttribute("aria-hidden", "true");
      return;
    }

    if (revealTimer !== null || action?.classList.contains("is-visible")) return;
    revealTimer = window.setTimeout(() => {
      revealTimer = null;
      if (!active.size) return;
      const latest = Array.from(active.values()).at(-1);
      if (message) message.textContent = latest?.message || "Working on your workspace…";
      action?.classList.add("is-visible");
      action?.setAttribute("aria-hidden", "false");
    }, 200);
  };

  const begin = (options = {}) => {
    const token = ++nextToken;
    active.set(token, {
      message: typeof options === "string"
        ? options
        : (options.message || "Working on your workspace…")
    });
    syncOverlay();
    return token;
  };

  const end = token => {
    if (token === undefined || token === null) {
      const oldest = active.keys().next();
      if (!oldest.done) active.delete(oldest.value);
    } else {
      active.delete(token);
    }
    syncOverlay();
  };

  const run = async (task, options = {}) => {
    const token = begin(options);
    try {
      return await (typeof task === "function" ? task() : task);
    } finally {
      end(token);
    }
  };

  const runButton = async (button, task, options = {}) => {
    if (!(button instanceof HTMLButtonElement)) return run(task, options);
    if (button.dataset.bfBusy === "true") return;
    const wasDisabled = button.disabled;
    const originalHTML = button.innerHTML;
    button.dataset.bfBusy = "true";
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    if (options.buttonLabel) button.textContent = options.buttonLabel;
    try {
      return await run(task, options);
    } finally {
      button.innerHTML = originalHTML;
      button.disabled = wasDisabled;
      button.removeAttribute("aria-busy");
      delete button.dataset.bfBusy;
    }
  };

  // Authentication emits cloud-state after its initial session check. The
  // timeout remains a fail-safe so a failed auth/network request cannot trap
  // the user behind the startup screen.
  window.addEventListener("businessflow:cloud-state", finishBoot, { once: true });
  window.setTimeout(finishBoot, 6500);

  window.BusinessFlowLoading = Object.freeze({
    begin,
    end,
    run,
    runButton,
    show: begin,
    hide: end,
    get activeCount() { return active.size; }
  });
}

/* ---------- Start the app ---------- */

function initializeBusinessFlow() {
  initializeBusinessFlowLoading();
  loadGoals();
  loadExperiments();
  loadMemories();
  loadActivity();

  setupNavigation();
  setupActivityCenter();
  setupConnections();
  setupDataImport();

  setupGoalForm();
  setupGoalActions();

  setupExperimentForm();
  setupExperimentActions();

  setupMemoryForm();
  setupMemoryActions();
  setupMemorySearch();

  renderGoals();
  renderExperiments();
  renderMemories();
  renderBusinessInsights();
  updateStorageStatus();

  const initialPage = location.hash.slice(1);
  const page = document.getElementById(initialPage);

  if (page?.classList.contains("page")) {
    navigateTo(initialPage);
  }
}

/* Startup is registered after feature declarations at the end of this file. */

/* ---------- Connections directory ---------- */
const CONNECTION_CATALOG = [
  { id:"hubspot", name:"HubSpot", category:"CRM & customers", kind:"CRM", description:"Bring customer records, lead stages, and sales activity into business analysis.", access:"OAuth authorization; start with read-only contacts, companies, and deals scopes.", requirements:["A HubSpot account with permission to authorize apps.","A secure OAuth connector and workspace-level token storage.","Explicit selection of the records and scopes BusinessFlow may read."] },
  { id:"salesforce", name:"Salesforce", category:"CRM & customers", kind:"CRM", description:"Analyze sales pipeline, customer relationships, and opportunity movement.", access:"OAuth authorization; read-only scopes first.", requirements:["A Salesforce organization and an authorized administrator or user.","Registered OAuth app and approved scopes.","Server-side token storage and workspace isolation."] },
  { id:"zoho-crm", name:"Zoho CRM", category:"CRM & customers", kind:"CRM", description:"Use leads, contacts, and deal stages to understand sales performance.", access:"OAuth authorization with least-privilege CRM scopes.", requirements:["A Zoho CRM account.","OAuth application configuration for the selected region.","Permission review and workspace-level token storage."] },
  { id:"pipedrive", name:"Pipedrive", category:"CRM & customers", kind:"CRM", description:"Understand lead conversion, deal velocity, and pipeline bottlenecks.", access:"OAuth or approved API access; read-only by default.", requirements:["A Pipedrive account.","Approved OAuth scopes or securely stored API credentials.","A clear mapping from pipeline data to BusinessFlow metrics."] },
  { id:"excel", name:"Microsoft Excel", category:"Spreadsheets & files", kind:"Spreadsheet", description:"Analyze business figures from Excel workbooks and structured tables.", access:"File import first; cloud workbook sync can follow through Microsoft Graph.", requirements:["For file import: a workbook in a supported format.","For cloud sync: Microsoft sign-in and Graph permissions.","Column mapping, validation, and a preview before importing."] },
  { id:"google-sheets", name:"Google Sheets", category:"Spreadsheets & files", kind:"Spreadsheet", description:"Use existing sales, stock, finance, or customer sheets as a business data source.", access:"Google OAuth with access limited to files the user selects.", requirements:["A Google account and explicit file-selection permission.","A secure OAuth flow and server-side token handling.","A preview and confirmation before data is imported."] },
  { id:"csv-import", name:"CSV & Excel file import", category:"Spreadsheets & files", kind:"File import", description:"Start with a spreadsheet export without connecting an external account.", access:"User-selected file upload; no external account access.", requirements:["A CSV or supported Excel file.","Column mapping, size limits, validation, and duplicate handling.","A review screen before saving imported records."] },
  { id:"whatsapp-business", name:"WhatsApp Business Platform", category:"Messaging & email", kind:"Messaging", description:"Analyze approved business messaging events and customer-service activity.", access:"Meta business authorization; only approved business assets and scopes.", requirements:["A WhatsApp Business Platform setup and eligible business assets.","Meta app review and permissions where required.","Webhook verification, customer privacy safeguards, and clear consent rules."] },
  { id:"gmail", name:"Gmail", category:"Messaging & email", kind:"Email", description:"Connect selected business email signals for approved workflow and response analysis.", access:"Google OAuth; minimal scopes, preferably metadata or user-selected data.", requirements:["A Google Workspace or Gmail account.","OAuth consent and only the scopes needed for the chosen feature.","Clear limits on message access, retention, and analysis."] },
  { id:"outlook", name:"Microsoft Outlook", category:"Messaging & email", kind:"Email", description:"Connect approved mailbox or calendar data for business workflow insights.", access:"Microsoft Graph authorization with least-privilege scopes.", requirements:["A Microsoft account or Microsoft 365 organization.","Microsoft identity app configuration and consent.","Explicit permissions and a way to revoke access."] },
  { id:"slack", name:"Slack", category:"Messaging & email", kind:"Team messaging", description:"Bring approved team workflow signals into operational reviews.", access:"Slack OAuth with narrowly scoped workspace permissions.", requirements:["A Slack workspace and authorized app installation.","A review of channel and message permissions.","Workspace-level token protection and access auditing."] },
  { id:"teams", name:"Microsoft Teams", category:"Messaging & email", kind:"Team messaging", description:"Connect approved collaboration and operational signals from Teams.", access:"Microsoft Graph permissions and admin consent where required.", requirements:["A Microsoft 365 tenant.","Registered app and permission approval.","A clear scope for messages, meetings, or activity data."] },
  { id:"quickbooks", name:"QuickBooks", category:"Finance & payments", kind:"Accounting", description:"Analyze approved financial summaries, expenses, and accounting trends.", access:"OAuth; start with read-only accounting scopes.", requirements:["A supported QuickBooks account and region.","Intuit developer app and OAuth configuration.","Currency, fiscal period, and accounting-category mapping."] },
  { id:"xero", name:"Xero", category:"Finance & payments", kind:"Accounting", description:"Use accounting records to understand cash flow and business performance.", access:"OAuth with the minimum accounting scopes required.", requirements:["A Xero organization.","Registered app and approved connection scopes.","Careful treatment of financial data and workspace permissions."] },
  { id:"stripe", name:"Stripe", category:"Finance & payments", kind:"Payments", description:"Analyze payment outcomes, refunds, and revenue events from authorized data.", access:"Restricted read-only API key or OAuth where supported; backend only.", requirements:["A Stripe account.","A restricted key or approved authorization flow stored server-side.","A clear definition of gross revenue, fees, refunds, and currency."] },
  { id:"shopify", name:"Shopify", category:"E-commerce & sales", kind:"E-commerce", description:"Understand orders, product performance, and customer purchase trends.", access:"Shopify app authorization with minimum required scopes.", requirements:["A Shopify store and authorized app installation.","Approved scopes and secure webhook verification if used.","Data mapping for orders, refunds, products, and currencies."] },
  { id:"woocommerce", name:"WooCommerce", category:"E-commerce & sales", kind:"E-commerce", description:"Analyze store orders, product sales, and customer trends.", access:"Restricted WooCommerce REST API credentials stored server-side.", requirements:["A WooCommerce store with HTTPS.","A dedicated key with the minimum required permissions.","Secure credential storage and webhook validation."] },
  { id:"meta-ads", name:"Meta Ads", category:"Marketing & ads", kind:"Advertising", description:"Measure campaign results and customer acquisition performance.", access:"Meta OAuth and approved advertising permissions; reporting first.", requirements:["A Meta business portfolio and ad account.","App review and business verification if required.","Read-only reporting first; any campaign changes require separate approval."] },
  { id:"google-ads", name:"Google Ads", category:"Marketing & ads", kind:"Advertising", description:"Compare campaign spending, conversions, and acquisition performance.", access:"Google OAuth and the required Google Ads API access.", requirements:["A Google Ads account and developer token where required.","OAuth configuration and approved access.","Reporting metrics mapped to the business's attribution model."] },
  { id:"google-analytics", name:"Google Analytics", category:"Marketing & ads", kind:"Analytics", description:"Understand website traffic and conversion trends using approved properties.", access:"Google OAuth with access to selected Analytics properties.", requirements:["A GA4 property and permission to authorize access.","Google Analytics Data API setup.","Defined conversion events and date ranges."] },
  { id:"notion", name:"Notion", category:"Projects & teams", kind:"Knowledge base", description:"Use selected operational documents and plans as business context.", access:"Notion integration authorization limited to pages shared with it.", requirements:["A Notion workspace.","An integration authorized by the workspace owner.","Explicitly shared pages and a clear data-retention policy."] },
  { id:"trello", name:"Trello", category:"Projects & teams", kind:"Project management", description:"Track project progress, task movement, and operational bottlenecks.", access:"Trello authorization with minimum board permissions.", requirements:["A Trello account and selected boards.","Secure authorization and workspace token storage.","A mapping for boards, lists, cards, and completion states."] },
  { id:"asana", name:"Asana", category:"Projects & teams", kind:"Project management", description:"Understand project delivery, task progress, and team workflows.", access:"OAuth with selected workspace and project scopes.", requirements:["An Asana workspace and authorization.","OAuth configuration and least-privilege scopes.","Clear rules for which projects BusinessFlow may read."] },
  { id:"postgresql", name:"PostgreSQL database", category:"Custom data", kind:"Database", description:"Connect a supported database for governed business reporting and analysis.", access:"Backend-only connection using a dedicated read-only database role.", requirements:["A reachable PostgreSQL instance with TLS where supported.","A dedicated read-only role restricted to approved schemas and tables.","Network controls, secret storage, query limits, and a tested isolation model."] },
  { id:"rest-api", name:"REST APIs & webhooks", category:"Custom data", kind:"Developer tools", description:"Connect custom business systems that do not have a built-in integration.", access:"Server-side API credentials or signed webhook verification.", requirements:["API documentation and an authorized credential or signing secret.","A server-side connector with timeouts, retries, and rate limits.","Validated payloads, audit logs, and secret rotation."] },
  { id:"pos-inventory", name:"POS & inventory systems", category:"Operations & inventory", kind:"Operations", description:"Understand stock movement, point-of-sale activity, and order operations.", access:"Provider-specific OAuth or restricted API access.", requirements:["The exact POS or inventory provider must be identified.","Provider API access and supported data scopes.","A mapping for products, stock levels, sales, and locations."] },
  { id:"logistics", name:"Shipping & logistics", category:"Operations & inventory", kind:"Operations", description:"Track delivery status, fulfilment delays, and order operations.", access:"Provider-specific authorization or signed webhooks.", requirements:["The shipping or logistics provider used by the business.","API or webhook access approved by that provider.","Validation of shipment events and customer information handling."] }
];

function renderConnections() {
  const grid = document.querySelector("#connections-grid");
  if (!grid) return;
  const query = (document.querySelector("#connections-search")?.value || "").trim().toLowerCase();
  const category = document.querySelector("#connections-category")?.value || "all";
  const filtered = CONNECTION_CATALOG.filter(item => {
    const matchesCategory = category === "all" || item.category === category;
    const searchable = [item.name, item.category, item.kind, item.description].join(" ").toLowerCase();
    return matchesCategory && (!query || searchable.includes(query));
  });
  grid.innerHTML = filtered.map(item => `
    <article class="connection-card">
      <div class="connection-card-top"><span class="connection-logo" aria-hidden="true">${escapeHTML(item.name.split(/\\s+/).map(part => part[0]).join("").slice(0,2))}</span><span class="connection-status"><i></i> Not connected</span></div>
      <p class="connection-category">${escapeHTML(item.category)}</p>
      <h2>${escapeHTML(item.name)}</h2>
      <p class="connection-description">${escapeHTML(item.description)}</p>
      <div class="connection-card-footer"><span>${escapeHTML(item.kind)}</span><button type="button" class="text-button" data-connection-details="${escapeHTML(item.id)}">View details <span aria-hidden="true">→</span></button></div>
    </article>`).join("");
  const count = document.querySelector("#connections-count");
  if (count) count.textContent = filtered.length + " integration option" + (filtered.length === 1 ? "" : "s");
  const empty = document.querySelector("#connections-empty");
  if (empty) empty.hidden = filtered.length > 0;
}

function showConnectionDetails(id) {
  const item = CONNECTION_CATALOG.find(connection => connection.id === id);
  const panel = document.querySelector("#connection-detail");
  if (!item || !panel) return;
  document.querySelector("#connection-detail-title").textContent = item.name;
  document.querySelector("#connection-detail-description").textContent = item.description;
  document.querySelector("#connection-detail-category").textContent = item.category + " · " + item.kind;
  const requirements = document.querySelector("#connection-detail-requirements");
  requirements.innerHTML = item.requirements.map(value => "<li>" + escapeHTML(value) + "</li>").join("");
  panel.hidden = false;
  panel.scrollIntoView({ behavior: "smooth", block: "start" });
}

function setupConnections() {
  document.querySelector("#connections-search")?.addEventListener("input", renderConnections);
  document.querySelector("#connections-category")?.addEventListener("change", renderConnections);
  document.querySelector("#connections-grid")?.addEventListener("click", event => {
    const button = event.target.closest("[data-connection-details]");
    if (button) showConnectionDetails(button.dataset.connectionDetails);
  });
  document.querySelector("#connection-detail-close")?.addEventListener("click", () => {
    document.querySelector("#connection-detail").hidden = true;
  });
  renderConnections();
}

/* CSV / Excel dataset import */
const IMPORT_MAPPING_OPTIONS = [["","Keep as source field"],["customer_name","Customer name"],["email","Email address"],["phone","Phone number"],["revenue","Revenue / amount"],["order_date","Order / transaction date"],["product","Product / service"],["quantity","Quantity"],["status","Status"],["customer_id","Customer ID"],["location","Location"],["notes","Notes / description"]];
let pendingImport = null;
let importedDatasets = [];

function parseCsvText(source) {
  const rows=[]; let row=[], cell="", quoted=false;
  for(let i=0;i<source.length;i++){const ch=source[i];
    if(quoted){if(ch==='"'&&source[i+1]==='"'){cell+='"';i++;}else if(ch==='"')quoted=false;else cell+=ch;}
    else if(ch==='"'&&cell.length===0)quoted=true;
    else if(ch===","){row.push(cell);cell="";}
    else if(ch==="\n"||ch==="\r"){if(ch==="\r"&&source[i+1]==="\n")i++;row.push(cell);cell="";if(row.some(v=>v.trim()!==""))rows.push(row);row=[];if(rows.length>252)throw Error("This file has more than 250 data rows. Split it into smaller imports.");}
    else cell+=ch;
  }
  if(quoted)throw Error("The CSV contains an unfinished quoted field.");
  if(cell.length||row.length){row.push(cell);if(row.some(v=>v.trim()!==""))rows.push(row);}
  return rows;
}
function normalizeImportRows(matrix){
  if(!Array.isArray(matrix)||matrix.length<2)throw Error("The file needs a header row and at least one data row.");
  const raw=matrix[0].map((v,i)=>String(v??"").trim()||"Column "+(i+1));
  if(raw.length>40)throw Error("This file has more than 40 columns.");
  const seen=new Map(),columns=raw.map(name=>{const key=name.toLowerCase(),count=(seen.get(key)||0)+1;seen.set(key,count);return count===1?name:name+" ("+count+")";});
  const data=matrix.slice(1).filter(row=>row.some(v=>String(v??"").trim()!==""));
  if(!data.length)throw Error("No data rows were found below the header.");
  if(data.length>250)throw Error("This import has "+data.length+" rows. The current limit is 250.");
  const rows=data.map((row,index)=>{const out={};columns.forEach((column,i)=>{const value=row[i]===null||row[i]===undefined?"":String(row[i]);if(value.length>1000)throw Error("A cell in data row "+(index+1)+" exceeds 1,000 characters.");out[column]=value;});return out;});
  return {columns,rows};
}
async function readImportFile(file){
  if(!file)throw Error("Choose a file first.");
  if(file.size>2*1024*1024)throw Error("The file is larger than 2 MB. Split it into smaller files.");
  const name=file.name.toLowerCase();let matrix;
  if(name.endsWith(".csv")||file.type==="text/csv")matrix=parseCsvText(await file.text());
  else if(name.endsWith(".xlsx")||name.endsWith(".xls")){
    if(!window.XLSX)throw Error("The Excel reader could not load. Check your connection or save the workbook as CSV.");
    const workbook=window.XLSX.read(await file.arrayBuffer(),{type:"array",cellDates:false,raw:true});
    const sheet=workbook.Sheets[workbook.SheetNames[0]];
    if(!sheet)throw Error("The workbook has no readable worksheet.");
    matrix=window.XLSX.utils.sheet_to_json(sheet,{header:1,raw:true,defval:""});
  }else throw Error("Choose a CSV, XLSX, or XLS file.");
  return normalizeImportRows(matrix);
}
function inferImportBusinessField(column, rows) {
  const name = String(column || "").toLowerCase();
  const samples = (Array.isArray(rows) ? rows : []).slice(0, 30)
    .map(row => String(row?.[column] ?? "").trim()).filter(Boolean);
  const sample = samples[0] || "";
  if (/e-?mail/.test(name) || samples.some(value => /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(value))) return "email";
  if (/phone|mobile|tel|whatsapp/.test(name) || samples.filter(value => /^\\+?[0-9() .-]{7,}$/.test(value)).length >= Math.max(2, Math.ceil(samples.length * 0.7))) return "phone";
  if (/customer.?name|client.?name|buyer.?name|full.?name/.test(name)) return "customer_name";
  if (/customer.?id|client.?id|buyer.?id|account.?id/.test(name)) return "customer_id";
  if (/date|day|created|transaction.?time|timestamp/.test(name) || samples.filter(value => /^\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}/.test(value) || /^\\d{1,2}[-/]\\d{1,2}[-/]\\d{2,4}$/.test(value)).length >= Math.max(2, Math.ceil(samples.length * 0.7))) return "order_date";
  if (/revenue|amount|price|cost|payment|paid|sales|income|turnover|fee|charge/.test(name)) return "revenue";
  if (/quantity|qty|units|items.?count/.test(name)) return "quantity";
  if (/product|item|service|job|package|offering/.test(name)) return "product";
  if (/status|progress|state/.test(name)) return "status";
  if (/location|address|area|zone|city|region|branch/.test(name)) return "location";
  if (/note|description|comment|detail|remark/.test(name)) return "notes";
  return "";
}
function renderImportReview(){
  if(!pendingImport)return;
  const review=document.querySelector("#import-review"),mappings=document.querySelector("#import-column-mapping"),head=document.querySelector("#import-preview-head"),body=document.querySelector("#import-preview-body");
  if(!review||!mappings||!head||!body)return;
  review.hidden=false;document.querySelector("#import-row-count").textContent=pendingImport.rows.length+" rows · "+pendingImport.columns.length+" columns";
  mappings.replaceChildren();
  const assignedFields = new Set();
  pendingImport.columns.forEach(column=>{
    const label=document.createElement("label");label.className="import-mapping-item";
    const title=document.createElement("span");title.textContent=column;
    const select=document.createElement("select");select.dataset.importColumn=column;
    IMPORT_MAPPING_OPTIONS.forEach(([value,text])=>{const option=document.createElement("option");option.value=value;option.textContent=text;select.append(option);});
    let guess=inferImportBusinessField(column,pendingImport.rows);
    if(guess && assignedFields.has(guess)) guess="";
    if(guess) assignedFields.add(guess);
    select.value=guess;
    select.addEventListener("change",()=>{
      const selected=select.value;
      if(!selected)return;
      const duplicate=[...mappings.querySelectorAll("[data-import-column]")].find(other=>other!==select&&other.value===selected);
      if(duplicate){
        duplicate.value="";
        document.querySelector("#import-review-status").textContent="BusinessFlow kept both source columns. Only one is mapped to each standard field; the other remains available for Intelligence analysis.";
      }
    });
    label.append(title,select);mappings.append(label);
  });
  head.replaceChildren();body.replaceChildren();
  const hr=document.createElement("tr");pendingImport.columns.forEach(c=>{const th=document.createElement("th");th.textContent=c;hr.append(th);});head.append(hr);
  pendingImport.rows.slice(0,10).forEach(row=>{const tr=document.createElement("tr");pendingImport.columns.forEach(c=>{const td=document.createElement("td");td.textContent=row[c]??"";tr.append(td);});body.append(tr);});
  document.querySelector("#import-review-status").textContent="BusinessFlow Intelligence has suggested fields from your column names and sample values. Unmapped columns will still be saved and analysed.";
  document.querySelector("#import-save").disabled=false;
}
function currentImportMapping(){
  const mapping={},assigned=new Set();
  document.querySelectorAll("[data-import-column]").forEach(select=>{
    const field=select.value||null;
    if(field && assigned.has(field)){select.value="";mapping[select.dataset.importColumn]=null;return;}
    if(field)assigned.add(field);
    mapping[select.dataset.importColumn]=field;
  });
  return mapping;
}
async function loadSavedImports(){
  const list=document.querySelector("#saved-imports-list"),status=document.querySelector("#saved-imports-status"),cloud=window.BusinessFlowCloud?.getState?.();if(!list||!status)return;
  if(!cloud?.signedIn||!cloud?.apiConnected||!cloud?.businessId){list.innerHTML='<p class="empty-state">Sign in, connect to the BusinessFlow API, and select a business workspace to view saved datasets.</p>';status.textContent="";importedDatasets=[];return;}
  status.textContent="Loading saved datasets…";
  try{
    const result=await withBusinessFlowLoading(() => window.BusinessFlowCloud.request("/api/business-intelligence/imports?business_id="+encodeURIComponent(cloud.businessId)), "Refreshing saved datasets…");
    importedDatasets=Array.isArray(result.imports)?result.imports:[];list.replaceChildren();
    if(!importedDatasets.length){const empty=document.createElement("p");empty.className="empty-state";empty.textContent="No datasets imported yet. Choose a file above to get started.";list.append(empty);}
    importedDatasets.forEach(item=>{const row=document.createElement("div");row.className="record-item import-record";const content=document.createElement("div");content.className="record-content";const title=document.createElement("strong");title.textContent=item.name;const detail=document.createElement("p");detail.textContent=item.source_filename+" · "+item.row_count+" rows · "+new Date(item.created_at).toLocaleString();content.append(title,detail);const button=document.createElement("button");button.className="small-button";button.type="button";button.textContent="View data";button.dataset.importId=item.id;row.append(content,button);list.append(row);});
    status.textContent=importedDatasets.length+" saved dataset"+(importedDatasets.length===1?"":"s")+" in this workspace.";
  }catch(error){status.textContent=error.message||"Could not load saved datasets.";}
}
function buildDatasetReadout(dataset){
  const mapping = dataset.column_mapping && typeof dataset.column_mapping === "object" ? dataset.column_mapping : {};
  const sourceFor = field => Object.keys(mapping).find(column => mapping[column] === field);
  const rows = Array.isArray(dataset.rows) ? dataset.rows : [];
  const cards = [{ label: "Records imported", value: String(rows.length) }];
  const notes = [];
  const customerColumn = sourceFor("customer_name") || sourceFor("customer_id") || sourceFor("email") || sourceFor("phone");

  if (customerColumn) {
    const unique = new Set(rows.map(row => String(row[customerColumn] ?? "").trim().toLowerCase()).filter(Boolean));
    cards.push({ label: "Distinct customers", value: String(unique.size) });
  }

  const revenueColumn = sourceFor("revenue");
  if (revenueColumn) {
    const columnCurrencyMatch = revenueColumn.match(/(?:^|_)(USD|EUR|GBP|XOF|XAF|CAD|AUD|CHF|JPY|NGN|GHS|KES|ZAR|MAD|CNY|INR|BRL|NZD|SGD|HKD)$/i);
    const columnCurrency = columnCurrencyMatch ? columnCurrencyMatch[1].toUpperCase() : null;
    const workspaceCurrency = String(latestBusinessInsights?.business?.currencyCode || "").toUpperCase();
    const buckets = new Map();
    let missing = 0, invalid = 0, ambiguous = 0, currencyAmbiguous = 0, assumedWorkspaceCurrency = 0;

    const parseAmount = value => {
      if (value === null || value === undefined || String(value).trim() === "") return { status: "empty" };
      if (typeof value === "number") return Number.isFinite(value) ? { status: "valid", value, currency: columnCurrency || "Unspecified" } : { status: "invalid" };
      let raw = String(value).trim();
      let negative = false;
      if (/^\(.*\)$/.test(raw)) { negative = true; raw = raw.slice(1, -1).trim(); }
      const codeMatch = raw.match(/\b(USD|EUR|GBP|XOF|XAF|CAD|AUD|CHF|JPY|NGN|GHS|KES|ZAR|MAD|CNY|INR|BRL)\b/i);
      const code = codeMatch ? codeMatch[1].toUpperCase() : null;
      if (code && columnCurrency && code !== columnCurrency) return { status: "invalid" };
      const symbolCurrency = raw.includes("€") ? "EUR" : raw.includes("£") ? "GBP" : raw.includes("₹") ? "INR" : null;
      if (symbolCurrency && code && symbolCurrency !== code) return { status: "invalid" };
      const columnCurrencyCodes = {
        dollar_symbol: ["USD", "CAD", "AUD", "NZD", "SGD", "HKD"],
        yen_symbol: ["JPY", "CNY"],
        franc_symbol: ["CHF"],
        euro_symbol: ["EUR"],
        pound_symbol: ["GBP"],
        rupee_symbol: ["INR"],
        cfa_currency: ["XOF", "XAF"]
      };
      const rawHasDollar = raw.includes("$");
      const rawHasYen = raw.includes("¥");
      const rawHasFranc = raw.includes("₣");
      const rawHasEuro = raw.includes("€");
      const rawHasPound = raw.includes("£");
      const rawHasRupee = raw.includes("₹");
      const rawHasCfa = /\b(?:FCFA|CFA)\b/i.test(raw);
      const symbolReason = rawHasDollar ? "dollar_symbol" : rawHasYen ? "yen_symbol" :
        rawHasFranc ? "franc_symbol" : rawHasEuro ? "euro_symbol" :
        rawHasPound ? "pound_symbol" : rawHasRupee ? "rupee_symbol" :
        rawHasCfa ? "cfa_currency" : null;
      if (symbolReason && columnCurrency && !columnCurrencyCodes[symbolReason].includes(columnCurrency)) {
        return { status: "currency_conflict" };
      }
      const hasCfaCode = /\b(?:FCFA|CFA)\b/i.test(raw);
      const hasDollarSymbol = raw.includes("$");
      const hasYenSymbol = raw.includes("¥");
      const symbolResolvedByWorkspace =
        (hasDollarSymbol && ["USD", "CAD", "AUD", "NZD", "SGD", "HKD"].includes(workspaceCurrency)) ||
        (hasYenSymbol && ["JPY", "CNY"].includes(workspaceCurrency)) ||
        (rawHasFranc && workspaceCurrency === "CHF") ||
        (hasCfaCode && ["XOF", "XAF"].includes(workspaceCurrency));
      const currency = code || symbolCurrency || columnCurrency ||
        (symbolResolvedByWorkspace ? workspaceCurrency : hasCfaCode ? "CFA" : workspaceCurrency || "Unspecified");
      if (!code && !symbolReason && !columnCurrency && workspaceCurrency) assumedWorkspaceCurrency++;
      if (((hasDollarSymbol || hasYenSymbol || rawHasFranc) && !code && !columnCurrency && !symbolResolvedByWorkspace && !symbolCurrency) ||
          (hasCfaCode && !columnCurrency && !symbolResolvedByWorkspace)) return { status: "currency_ambiguous" };
      raw = raw.replace(/\b(?:USD|EUR|GBP|XOF|XAF|CAD|AUD|CHF|JPY|NGN|GHS|KES|ZAR|MAD|CNY|INR|BRL|NZD|SGD|HKD|FCFA|CFA)\b/gi, "");
      raw = raw.replace(/[€£$¥₹₣]/g, "").replace(/[\u00A0\u202F\u2007\u2009]/g, " ").trim();
      if (/^-/.test(raw)) { if (negative) return { status: "invalid" }; negative = true; raw = raw.slice(1).trim(); }
      else if (/^\+/.test(raw)) { if (negative) return { status: "invalid" }; raw = raw.slice(1).trim(); }
      else if (/-$/.test(raw)) { if (negative) return { status: "invalid" }; negative = true; raw = raw.slice(0, -1).trim(); }
      if (/[+-]/.test(raw)) return { status: "invalid" };
      if (raw.includes(" ")) {
        if (!/^\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/.test(raw)) return { status: "invalid" };
        raw = raw.replace(/ /g, "");
      }
      if (!/^[\d.,]+$/.test(raw)) return { status: "invalid" };
      const comma = raw.includes(",");
      const dot = raw.includes(".");
      let normalized = raw;
      if (comma && dot) {
        const decimal = raw.lastIndexOf(",") > raw.lastIndexOf(".") ? "," : ".";
        const grouping = decimal === "," ? "." : ",";
        const decimalIndex = raw.lastIndexOf(decimal);
        const integer = raw.slice(0, decimalIndex);
        const fraction = raw.slice(decimalIndex + 1);
        if (!/^\d{1,6}$/.test(fraction)) return { status: "invalid" };
        if (integer.includes(grouping) && !/^\d{1,3}(?:[,\.]\d{3})+$/.test(integer)) return { status: "invalid" };
        normalized = integer.split(grouping).join("") + "." + fraction;
      } else if (comma || dot) {
        const separator = comma ? "," : ".";
        const parts = raw.split(separator);
        if (parts.length > 2) {
          if (!/^\d{1,3}(?:[,\.]\d{3})+$/.test(raw)) return { status: "invalid" };
          normalized = parts.join("");
        } else {
          const [integer, fraction] = parts;
          if (!fraction || !/^\d{1,6}$/.test(fraction) || (integer && !/^\d+$/.test(integer))) return { status: "invalid" };
          if (fraction.length === 3 && integer.length <= 3) return { status: "ambiguous" };
          normalized = (integer || "0") + "." + fraction;
        }
      } else if (!/^\d+$/.test(raw)) return { status: "invalid" };
      const parsed = Number((negative ? "-" : "") + normalized);
      return Number.isFinite(parsed) ? { status: "valid", value: parsed, currency } : { status: "invalid" };
    };

    for (const row of rows) {
      const parsed = parseAmount(row[revenueColumn]);
      if (parsed.status === "empty") { missing++; continue; }
      if (parsed.status === "ambiguous") { ambiguous++; continue; }
      if (parsed.status === "currency_ambiguous") { currencyAmbiguous++; continue; }
      if (parsed.status === "currency_conflict") { invalid++; continue; }
      if (parsed.status !== "valid") { invalid++; continue; }
      const bucket = buckets.get(parsed.currency) || { total: 0, count: 0 };
      bucket.total += parsed.value;
      bucket.count++;
      buckets.set(parsed.currency, bucket);
    }

    if (buckets.size) {
      for (const [currency, bucket] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        cards.push({
          label: "Total mapped amount (" + currency + ")",
          value: bucket.total.toLocaleString(undefined, { maximumFractionDigits: 2 })
        });
        cards.push({
          label: "Average amount (" + currency + ")",
          value: (bucket.total / bucket.count).toLocaleString(undefined, { maximumFractionDigits: 2 })
        });
      }
      notes.push("Amounts are grouped by detected currency. Unmarked numeric values use the configured workspace currency; unresolved currency symbols are excluded for review.");
    } else {
      notes.push("The mapped amount column contains no safely readable amounts.");
    }
    if (missing) notes.push(missing + " amount cells are blank and were excluded.");
    if (invalid) notes.push(invalid + " amount cells are invalid and were excluded.");
    if (ambiguous) notes.push(ambiguous + " amount cells have ambiguous decimal/thousands separators and need review.");
    if (currencyAmbiguous) notes.push(currencyAmbiguous + " amount cells use an ambiguous currency symbol or code without a reliable source/workspace currency.");
    if (assumedWorkspaceCurrency) notes.push(assumedWorkspaceCurrency + " unmarked amount values were interpreted using workspace currency " + workspaceCurrency + ".");
    if (columnCurrency) notes.push("The mapped source-column name indicates " + columnCurrency + ".");
  } else {
    notes.push("Map the column containing job prices, payments or sales amounts to “Revenue / amount” to calculate totals.");
  }

  const dateColumn = sourceFor("order_date");
  if (dateColumn) {
    const parsedDates = [];
    let invalidDates = 0, ambiguousDates = 0, missingDates = 0;
    for (const row of rows) {
      const raw = String(row[dateColumn] ?? "").trim();
      if (!raw) { missingDates++; continue; }
      let iso = null;
      let match = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[T ])/);
      if (match) {
        const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
        const date = new Date(Date.UTC(year, month - 1, day));
        if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) {
          iso = year + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
        }
      } else if (/^\d{5,6}$/.test(raw)) {
        const serial = Number(raw);
        if (serial >= 1 && serial <= 2958465) {
          const date = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
          iso = date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0") +
            "-" + String(date.getUTCDate()).padStart(2, "0");
        }
      } else {
        match = raw.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{2}|\d{4})$/);
        if (match) {
          const first = Number(match[1]), second = Number(match[2]);
          const year = match[3].length === 2 ? (Number(match[3]) >= 70 ? 1900 : 2000) + Number(match[3]) : Number(match[3]);
          let month = null, day = null;
          if (first > 12 && second <= 12) { day = first; month = second; }
          else if (second > 12 && first <= 12) { month = first; day = second; }
          else if (first === second) { month = first; day = second; }
          else if (first <= 12 && second <= 12) { ambiguousDates++; continue; }
          if (month !== null) {
            const date = new Date(Date.UTC(year, month - 1, day));
            if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) {
              iso = year + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
            }
          }
        }
      }
      if (iso) parsedDates.push(iso);
      else invalidDates++;
    }
    parsedDates.sort();
    if (parsedDates.length) cards.push({
      label: "Date coverage",
      value: new Date(parsedDates[0] + "T00:00:00Z").toLocaleDateString(undefined, { timeZone: "UTC" }) + " – " +
        new Date(parsedDates[parsedDates.length - 1] + "T00:00:00Z").toLocaleDateString(undefined, { timeZone: "UTC" })
    });
    if (invalidDates) notes.push(invalidDates + " date cells are invalid and were excluded from coverage.");
    if (ambiguousDates) notes.push(ambiguousDates + " date cells are ambiguous, for example day/month values where both parts are 12 or less.");
    if (missingDates) notes.push(missingDates + " date cells are blank.");
  }

  const statusColumn = sourceFor("status");
  if (statusColumn) {
    const counts = new Map();
    rows.forEach(row => {
      const value = String(row[statusColumn] ?? "").trim();
      if (value) counts.set(value, (counts.get(value) || 0) + 1);
    });
    if (counts.size) notes.push("Status breakdown: " + [...counts.entries()].sort((a,b) => b[1]-a[1]).slice(0,4)
      .map(([label,count]) => label + ": " + count).join(" · "));
  }
  if (!customerColumn) notes.push("Map a customer/client name, ID, email or phone column to count distinct customers.");
  if (!dateColumn) notes.push("Map your cleaning/job date column to show the period covered.");
  return { cards, notes };
}
async function viewSavedImport(id){
  const cloud=window.BusinessFlowCloud?.getState?.(),panel=document.querySelector("#saved-import-detail");if(!cloud?.businessId||!panel)return;
  panel.hidden=false;panel.textContent="Loading dataset…";
  try{
    const result=await withBusinessFlowLoading(() => window.BusinessFlowCloud.request("/api/business-intelligence/imports/"+encodeURIComponent(id)+"?business_id="+encodeURIComponent(cloud.businessId)), "Opening your saved dataset…"),dataset=result.import;
    panel.replaceChildren();const title=document.createElement("h3");title.textContent=dataset.name;const meta=document.createElement("p");meta.textContent=dataset.row_count+" rows · "+dataset.columns.length+" columns · "+dataset.source_filename;
    const analysis=buildDatasetReadout(dataset);const analysisPanel=document.createElement("section");analysisPanel.className="dataset-readout";const analysisTitle=document.createElement("h4");analysisTitle.textContent="BusinessFlow data readout";analysisPanel.append(analysisTitle);const analysisNote=document.createElement("p");analysisNote.className="muted";analysisNote.textContent="Calculated from your saved records and column mapping. These are summaries, not invented forecasts.";analysisPanel.append(analysisNote);const cards=document.createElement("div");cards.className="dataset-readout-grid";analysis.cards.forEach(item=>{const card=document.createElement("article");card.className="dataset-readout-card";const label=document.createElement("span");label.textContent=item.label;const value=document.createElement("strong");value.textContent=item.value;card.append(label,value);cards.append(card);});analysisPanel.append(cards);if(analysis.notes.length){const list=document.createElement("ul");analysis.notes.forEach(note=>{const li=document.createElement("li");li.textContent=note;list.append(li);});analysisPanel.append(list);}panel.append(analysisPanel);const wrap=document.createElement("div");wrap.className="import-preview-wrap";const table=document.createElement("table");table.className="import-preview-table";const thead=document.createElement("thead"),tr=document.createElement("tr");
    dataset.columns.forEach(c=>{const th=document.createElement("th");th.textContent=c;tr.append(th);});thead.append(tr);const tbody=document.createElement("tbody");
    dataset.rows.slice(0,25).forEach(row=>{const line=document.createElement("tr");dataset.columns.forEach(c=>{const td=document.createElement("td");td.textContent=row[c]??"";line.append(td);});tbody.append(line);});
    table.append(thead,tbody);wrap.append(table);panel.append(title,meta,wrap);if(dataset.rows.length>25){const note=document.createElement("p");note.className="muted";note.textContent="Showing the first 25 rows of "+dataset.rows.length+".";panel.append(note);}
  }catch(error){panel.textContent=error.message||"Could not load this dataset.";}
}
function setupDataImport(){
  const input=document.querySelector("#import-file");
  const fileStatus=document.querySelector("#import-file-status");
  const review=document.querySelector("#import-review");
  if(!input||!fileStatus||!review)return;

  // Keep a visible, direct picker control for iPhone/Safari. The native input
  // remains available as a fallback and both paths use the same handler.
  let chooseButton=document.querySelector("#import-choose-file");
  if(!chooseButton){
    chooseButton=document.createElement("button");
    chooseButton.type="button";
    chooseButton.id="import-choose-file";
    chooseButton.className="secondary-button";
    chooseButton.textContent="Choose file";
    chooseButton.style.marginTop="12px";
    input.closest(".import-dropzone")?.insertAdjacentElement("afterend",chooseButton);
  }
  chooseButton.addEventListener("click",()=>{fileStatus.textContent="Choose a CSV or Excel file from Files on your device.";input.click();});

  let processingFile=null;
  const handleSelectedFile=async()=>{
    const file=input.files&&input.files.length?input.files[0]:null;
    if(!file){
      fileStatus.textContent="No file selected yet. Tap Choose file and select a file in the Files picker.";
      return;
    }
    if(processingFile===file)return;
    processingFile=file;
    pendingImport=null;
    review.hidden=true;
    fileStatus.textContent="File selected: "+file.name+". Reading file…";
    const loadingToken = window.BusinessFlowLoading?.begin({ message: "Reading and checking your file…" });
    try{
      pendingImport=await readImportFile(file);
      pendingImport.filename=file.name;
      const name=document.querySelector("#import-dataset-name");
      if(name&&!name.value.trim())name.value=file.name.replace(/\.(csv|xlsx|xls)$/i,"").slice(0,160);
      fileStatus.textContent="File ready: "+file.name+". Review the preview below, then tap Add to BusinessFlow.";
      renderImportReview();
      review.scrollIntoView({behavior:"smooth",block:"start"});
    }catch(error){
      fileStatus.textContent="Could not read "+file.name+": "+(error.message||"Unsupported or invalid file.");
    }finally{
      processingFile=null;
      window.BusinessFlowLoading?.end(loadingToken);
    }
  };
  input.addEventListener("change",handleSelectedFile);
  input.addEventListener("input",handleSelectedFile);
  // Capture file changes at document level as well: iOS Safari can behave
  // differently when the native picker is opened from a label.
  document.addEventListener("change",event=>{
    if(event.target===input)void handleSelectedFile();
  },true);
  // Re-check after the iOS Files picker returns focus/visibility to the page.
  const recheckSelectedFile=()=>{
    if(input.files&&input.files.length)void handleSelectedFile();
  };
  window.addEventListener("focus",recheckSelectedFile);
  document.addEventListener("visibilitychange",()=>{
    if(document.visibilityState==="visible")recheckSelectedFile();
  });

  document.querySelector("#import-save")?.addEventListener("click",async()=>{
    const button=document.querySelector("#import-save");
    const status=document.querySelector("#import-review-status");
    const cloud=window.BusinessFlowCloud?.getState?.();
    if(!pendingImport){status.textContent="Choose and review a file first.";return;}
    if(!cloud?.signedIn||!cloud?.apiConnected||!cloud?.businessId){status.textContent="Sign in and select a connected business workspace before saving.";return;}
    button.disabled=true;
    status.textContent="Validating and saving the reviewed dataset…";
    const loadingToken = window.BusinessFlowLoading?.begin({ message: "Adding your dataset and updating business intelligence…" });
    try{
      const mapping=currentImportMapping();
      const name=document.querySelector("#import-dataset-name").value.trim();
      if(!name)throw Error("Enter a name for this dataset.");
      const result=await withBusinessFlowLoading(() => window.BusinessFlowCloud.request("/api/business-intelligence/imports",{method:"POST",body:JSON.stringify({business_id:cloud.businessId,name,source_filename:pendingImport.filename,columns:pendingImport.columns,column_mapping:mapping,rows:pendingImport.rows})}), "Saving your dataset…");
      status.textContent="Added "+result.import.row_count+" rows to this business workspace.";
      recordActivity("dataset_imported", "Dataset imported", result.import.row_count + " rows added to the workspace", result.import.id || "");
      showToast("Dataset added to BusinessFlow.");
      await loadSavedImports();
      status.textContent="Dataset saved. BusinessFlow Intelligence is analysing the updated workspace…";
      await loadBusinessInsights(cloud.businessId);
      document.querySelector("#saved-import-detail")?.setAttribute("hidden","");
      navigateTo("overview");
      status.textContent="Dataset added. Your BusinessFlow dashboard has been updated with the available findings.";
    }catch(error){status.textContent=error.message||"Import failed. Your file remains on this device.";}
    finally{button.disabled=false;window.BusinessFlowLoading?.end(loadingToken);}
  });
  document.querySelector("#imports-refresh")?.addEventListener("click",loadSavedImports);
  document.querySelector("#saved-imports-list")?.addEventListener("click",event=>{const button=event.target.closest("[data-import-id]");if(button)viewSavedImport(button.dataset.importId);});
  window.addEventListener("businessflow:cloud-state",loadSavedImports);
  renderImportReview();
  loadSavedImports();
}


/* Persistent BusinessFlow Intelligence conversations */
document.querySelector("#grey-refresh-brief")?.addEventListener("click", async event => {
  const button = event.currentTarget;
  const cloud = window.BusinessFlowCloud?.getState?.();
  if (!cloud?.businessId || !cloud.signedIn || !cloud.apiConnected) {
    renderGreyWorkspaceBrief();
    return;
  }
  const status = document.querySelector("#grey-brief-status");
  if (status) status.textContent = "Refreshing verified business context…";
  const refreshTask = () => loadBusinessInsights(cloud.businessId);
  if (window.BusinessFlowLoading) await window.BusinessFlowLoading.runButton(button, refreshTask, { message: "Refreshing Grey’s business briefing…", buttonLabel: "Refreshing…" });
  else await refreshTask();
});

function initializeBusinessFlowChat() {
  const panel = document.querySelector("#businessflow-intelligence-panel");
  const list = document.querySelector("#bf-conversation-list");
  const messages = document.querySelector("#bf-chat-messages");
  const form = document.querySelector("#bf-chat-form");
  const input = document.querySelector("#bf-chat-input");
  const send = document.querySelector("#bf-chat-send");
  const status = document.querySelector("#bf-chat-status");
  const newButton = document.querySelector("#bf-new-conversation");
  if (!panel || !list || !messages || !form || !input || !send) return;

  const PENDING_PREFIX = "businessflow_chat_pending_v1:";
  let conversations = [];
  let activeConversationId = null;
  let busy = false;
  let refreshAfterSend = false;
  let pendingClientMessageId = null;
  let pendingClientMessageContent = null;
  let displayedMessages = [];
  const api = () => window.BusinessFlowCloud;
  const state = () => api()?.getState?.() ?? {};
  const stateUserId = () => state().userId ?? null;
  let lastUserId = stateUserId();
  let accountIdentityInitialized = Boolean(lastUserId);
  const setStatus = value => { if (status) status.textContent = value; };

  function uuid() {
    const cryptoApi = window.crypto;
    if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
    if (!cryptoApi?.getRandomValues) return null;
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0"));
    return [
      hex.slice(0, 4).join(""),
      hex.slice(4, 6).join(""),
      hex.slice(6, 8).join(""),
      hex.slice(8, 10).join(""),
      hex.slice(10, 16).join("")
    ].join("-");
  }

  function pendingStorageKey(target = state(), conversationId = activeConversationId) {
    if (!target.userId || !target.businessId || !conversationId) return null;
    return PENDING_PREFIX + [target.userId, target.businessId, conversationId].join(":");
  }

  function clearPendingStorageForOtherUsers(userId) {
    const ownPrefix = PENDING_PREFIX + userId + ":";
    try {
      for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(PENDING_PREFIX) && !key.startsWith(ownPrefix)) {
          sessionStorage.removeItem(key);
        }
      }
    } catch (error) {
      console.warn("BusinessFlow could not isolate pending chat drafts by account:", error);
    }
  }

  function clearAllPendingStorage() {
    try {
      for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(PENDING_PREFIX)) sessionStorage.removeItem(key);
      }
    } catch (error) {
      console.warn("BusinessFlow could not clear pending chat drafts:", error);
    }
    pendingClientMessageId = null;
    pendingClientMessageContent = null;
  }

  function findPendingConversationId(target, items) {
    if (!target.userId || !target.businessId) return null;
    const prefix = PENDING_PREFIX + target.userId + ":" + target.businessId + ":";
    try {
      for (let index = 0; index < sessionStorage.length; index += 1) {
        const key = sessionStorage.key(index);
        if (!key?.startsWith(prefix)) continue;
        const conversationId = key.slice(prefix.length);
        if (items.some(item => item.id === conversationId)) return conversationId;
      }
    } catch (error) {
      console.warn("BusinessFlow could not locate a pending chat draft:", error);
    }
    return null;
  }

  function persistPending(target, conversationId, clientMessageId, content) {
    const key = pendingStorageKey(target, conversationId);
    if (!key) return;
    try {
      sessionStorage.setItem(key, JSON.stringify({
        clientMessageId,
        content,
        savedAt: Date.now()
      }));
    } catch (error) {
      console.warn("BusinessFlow could not persist the pending chat message:", error);
    }
  }

  function clearPending(target, conversationId, clientMessageId) {
    const key = pendingStorageKey(target, conversationId);
    if (key) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(key) || "null");
        if (!saved || saved.clientMessageId === clientMessageId) sessionStorage.removeItem(key);
      } catch (error) {
        console.warn("BusinessFlow could not clear the confirmed chat message:", error);
      }
    }
    if (pendingClientMessageId === clientMessageId) {
      pendingClientMessageId = null;
      pendingClientMessageContent = null;
    }
  }

  function restorePending(target = state(), conversationId = activeConversationId) {
    pendingClientMessageId = null;
    pendingClientMessageContent = null;
    const key = pendingStorageKey(target, conversationId);
    if (!key) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || "null");
      if (!saved || typeof saved.content !== "string" ||
          typeof saved.clientMessageId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(saved.clientMessageId)) {
        if (saved) sessionStorage.removeItem(key);
        return;
      }
      pendingClientMessageId = saved.clientMessageId;
      pendingClientMessageContent = saved.content;
      if (!input.value.trim()) input.value = saved.content;
      setStatus("An unsent or unconfirmed message was restored. Retry it to safely continue.");
    } catch (error) {
      console.warn("BusinessFlow could not restore the pending chat message:", error);
    }
  }

  function renderList() {
    if (!conversations.length) {
      list.innerHTML = '<p class="empty-state">No conversations yet. Start a new one.</p>';
      return;
    }
    list.innerHTML = conversations.map(item =>
      '<button type="button" class="bf-conversation-item' + (item.id === activeConversationId ? ' active' : '') +
      '" data-conversation-id="' + escapeHTML(item.id) + '"><strong>' + escapeHTML(item.title || 'New conversation') +
      '</strong><small>' + escapeHTML(new Date(item.updated_at).toLocaleDateString()) + '</small></button>'
    ).join("");
  }

  function renderMessages(items) {
    displayedMessages = Array.isArray(items) ? items : [];
    if (!displayedMessages.length) {
      messages.innerHTML = '<div class="bf-chat-empty"><strong>What should we work on?</strong><p>Ask a question about your business. I will use the records saved in this workspace.</p></div>';
      return;
    }
    messages.innerHTML = displayedMessages.map(item =>
      '<article class="bf-message ' + (item.role === "user" ? "user" : "assistant") + '"><span>' +
      (item.role === "user" ? "YOU" : "GREY") + '</span><p>' +
      formatText(item.content) + '</p></article>'
    ).join("");
    messages.scrollTop = messages.scrollHeight;
  }

  let conversationLoadVersion = 0;
  async function loadConversations(keepActive = true) {
    if (busy) {
      refreshAfterSend = true;
      return;
    }
    const current = state();
    const isCurrent = () => {
      const latest = state();
      return requestVersion === conversationLoadVersion &&
        latest.signedIn && latest.apiConnected &&
        latest.businessId === current.businessId;
    };
    if (!current.signedIn || !current.apiConnected || !current.businessId) {
      conversations = [];
      activeConversationId = null;
      renderList();
      renderMessages([]);
      setStatus("Sign in and select a business workspace to use saved conversations.");
      return;
    }
    setStatus("Loading your saved conversations…");
    try {
      const result = await api().request("/api/business-intelligence/conversations?business_id=" + encodeURIComponent(current.businessId));
      if (stateUserId() !== current.userId || state().businessId !== current.businessId) return;
      conversations = Array.isArray(result.conversations) ? result.conversations : [];
      if (!keepActive || !conversations.some(item => item.id === activeConversationId)) {
        activeConversationId = findPendingConversationId(current, conversations) ??
          conversations[0]?.id ?? null;
      }
      renderList();
      if (activeConversationId) {
        await loadMessages(activeConversationId, current.businessId);
        restorePending(current, activeConversationId);
      } else {
        renderMessages([]);
        restorePending(current, null);
      }
      if (isCurrent()) setStatus("Grey conversation history is saved to this business workspace.");
    } catch (error) {
      if (!isCurrent()) return;
      setStatus(error.message || "Could not load conversation history.");
    }
  }

  async function loadMessages(conversationId, businessId = state().businessId) {
    const requestVersion = conversationLoadVersion;
    const result = await api().request("/api/business-intelligence/conversations/" + encodeURIComponent(conversationId) + "/messages");
    const latest = state();
    if (requestVersion !== conversationLoadVersion || latest.businessId !== businessId ||
        !latest.signedIn || !latest.apiConnected || activeConversationId !== conversationId) return;
    renderMessages(Array.isArray(result.messages) ? result.messages : []);
  }

  async function createConversation() {
    const current = state();
    if (!current.signedIn || !current.apiConnected || !current.businessId) {
      setStatus("Sign in and select a business workspace first.");
      return;
    }
    if (busy) return;
    busy = true;
    newButton.disabled = true;
    try {
      const createTask = () => api().request("/api/business-intelligence/conversations", {
        method: "POST",
        body: JSON.stringify({ business_id: current.businessId, title: "New conversation" })
      });
      if (stateUserId() !== current.userId || state().businessId !== current.businessId) return;
      activeConversationId = result.conversation.id;
      conversations.unshift(result.conversation);
      renderList();
      renderMessages([]);
      input.focus();
      setStatus("New Grey conversation created. Messages are saved automatically.");
    } catch (error) {
      setStatus(error.message || "Could not create a conversation.");
    } finally {
      busy = false;
      newButton.disabled = false;
      if (refreshAfterSend) {
        refreshAfterSend = false;
        void loadConversations(true);
      }
    }
  }

  list.addEventListener("click", async event => {
    const button = event.target.closest("[data-conversation-id]");
    if (!button || busy) return;
    activeConversationId = button.dataset.conversationId;
    renderList();
    renderMessages([]);
    try {
      await loadMessages(activeConversationId);
      restorePending(state(), activeConversationId);
    } catch (error) { setStatus(error.message || "Could not load messages."); }
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const content = input.value.trim();
    if (!content || busy) return;
    let current = state();
    if (!current.signedIn || !current.apiConnected || !current.businessId || !current.userId) {
      setStatus("Sign in and select a business workspace before sending a message.");
      return;
    }
    if (!activeConversationId) await createConversation();
    if (!activeConversationId) return;
    current = state();
    if (!current.signedIn || !current.apiConnected || !current.businessId || !current.userId) return;

    const conversationId = activeConversationId;
    const clientMessageId = pendingClientMessageContent === content
      ? pendingClientMessageId
      : uuid();
    if (!clientMessageId) {
      setStatus("This browser cannot create a secure message ID. Update your browser and try again.");
      return;
    }
    pendingClientMessageId = clientMessageId;
    pendingClientMessageContent = content;
    persistPending(current, conversationId, clientMessageId, content);

    busy = true;
    send.disabled = true;
    input.disabled = true;
    newButton.disabled = true;
    const previous = input.value;
    input.value = "";
    setStatus("Grey is reviewing your workspace…");
    const sendTask = async () => {
      const result = await api().request("/api/business-intelligence/conversations/" + encodeURIComponent(conversationId) + "/messages", {
        method: "POST",
        timeoutMs: 45000,
        body: JSON.stringify({ content, client_message_id: clientMessageId })
      });
      if (!result.assistant_message?.id || !result.user_message?.id) {
        throw new Error("The server response did not confirm that Grey's reply was saved. Retry the same message.");
      }

      const merged = new Map(displayedMessages.map(item => [item.id, item]));
      merged.set(result.user_message.id, result.user_message);
      merged.set(result.assistant_message.id, result.assistant_message);
      const immediateMessages = Array.from(merged.values()).sort((a, b) =>
        new Date(a.created_at) - new Date(b.created_at)
      );
      if (activeConversationId === conversationId) renderMessages(immediateMessages);

      const found = conversations.find(item => item.id === conversationId);
      if (found) found.updated_at = new Date().toISOString();
      conversations.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
      renderList();
      clearPending(current, conversationId, clientMessageId);
      setStatus(result.replayed ? "Previous response restored safely." : "Saved to your business workspace.");

      void loadMessages(conversationId).catch(error => {
        if (activeConversationId === conversationId) {
          setStatus("Reply saved. Conversation history refresh failed: " + (error.message || "network error"));
        }
      });
    };
    try {
      if (window.BusinessFlowLoading) {
        await window.BusinessFlowLoading.runButton(send, sendTask, {
          message: "Grey is working on your message…",
          buttonLabel: "Sending…"
        });
      } else {
        await sendTask();
      }
    } catch (error) {
      const currentState = state();
      input.value = currentState.userId === current.userId && currentState.businessId === current.businessId
        ? previous
        : "";
      setStatus(error.message || "Message could not be saved. Your text is still here so you can retry.");
    } finally {
      busy = false;
      send.disabled = false;
      input.disabled = false;
      newButton.disabled = false;
      input.focus();
      if (refreshAfterSend) {
        refreshAfterSend = false;
        void loadConversations(true);
      }
    }
  });

  newButton.addEventListener("click", createConversation);
  const refreshOnCloudChange = () => {
    if (busy) {
      refreshAfterSend = true;
      return;
    }
    void loadConversations(false);
  };
  const clearOnAccountChange = () => {
    const nextUserId = stateUserId();
    if (!accountIdentityInitialized && nextUserId) {
      clearPendingStorageForOtherUsers(nextUserId);
      lastUserId = nextUserId;
      accountIdentityInitialized = true;
    } else if (accountIdentityInitialized && nextUserId !== lastUserId) {
      clearAllPendingStorage();
      lastUserId = nextUserId;
    }
    refreshOnCloudChange();
  };
  window.addEventListener("businessflow:cloud-state", clearOnAccountChange);
  window.addEventListener("businessflow:workspace-changed", refreshOnCloudChange);
  window.addEventListener("businessflow:auth-state", clearOnAccountChange);
  void loadConversations(false);
}

function initializeBusinessFlowBilling() {
  const root = document.querySelector("#businessflow-billing");
  if (!root || root.dataset.initialized === "true") return;
  root.dataset.initialized = "true";

  const currentPlan = root.querySelector("#billing-current-plan");
  const currentStatus = root.querySelector("#billing-current-status");
  const feedback = root.querySelector("#billing-feedback");
  const planList = root.querySelector("#billing-plan-list");
  const portalButton = root.querySelector("#billing-portal-button");
  const entitlementsWrap = root.querySelector("#billing-entitlements");
  const entitlementList = root.querySelector("#billing-entitlement-list");
  let plans = [];
  let subscription = null;
  let busy = false;

  const setFeedback = (message, isError = false) => {
    feedback.textContent = message;
    feedback.classList.toggle("is-error", isError);
  };

  const state = () => window.BusinessFlowCloud?.getState?.() ?? {};
  const api = () => window.BusinessFlowCloud?.request;

  function formatPrice(plan) {
    if (plan.unit_amount == null || !plan.currency) return "Contact us for pricing";
    try {
      const currency = String(plan.currency).toUpperCase();
      const digits = new Intl.NumberFormat(undefined, { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
      return new Intl.NumberFormat(undefined, {
        style: "currency", currency, maximumFractionDigits: digits
      }).format(Number(plan.unit_amount) / (10 ** digits));
    } catch {
      return String(plan.unit_amount) + " " + String(plan.currency).toUpperCase();
    }
  }

  function readableInterval(interval) {
    if (interval === "month") return "per month";
    if (interval === "year") return "per year";
    if (interval === "week") return "per week";
    if (interval === "day") return "per day";
    return "Recurring billing";
  }

  function readableFeature(key) {
    return String(key).replace(/[_-]+/g, " ").replace(/\b\w/g, letter => letter.toUpperCase());
  }

  function renderPlans() {
    planList.replaceChildren();
    if (!plans.length) {
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "Paid plans are being prepared. Starter remains available without a payment method.";
      planList.append(empty);
      return;
    }

    for (const plan of plans) {
      const card = document.createElement("article");
      card.className = "billing-plan-card";
      const heading = document.createElement("div");
      heading.className = "billing-plan-top";
      const title = document.createElement("h4");
      title.textContent = plan.display_name || readableFeature(plan.plan_key);
      heading.append(title);
      card.append(heading);

      const features = plan.entitlements && typeof plan.entitlements === "object"
        ? Object.entries(plan.entitlements).filter(([, value]) => value === true || (value && typeof value === "object" && value.enabled !== false))
        : [];
      const list = document.createElement("ul");
      list.className = "billing-feature-list";
      for (const [key, value] of features.slice(0, 6)) {
        const item = document.createElement("li");
        const detail = value && typeof value === "object" && value.limit != null
          ? " · " + Number(value.limit).toLocaleString() + " included"
          : "";
        item.textContent = readableFeature(key) + detail;
        list.append(item);
      }
      if (features.length) card.append(list);

      const variants = Array.isArray(plan.prices) ? plan.prices : [];
      if (!variants.length) {
        const pending = document.createElement("p");
        pending.className = "billing-interval";
        pending.textContent = "Pricing is being configured.";
        card.append(pending);
      }
      for (const variant of variants) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "primary-button billing-select-button";
        const amount = formatPrice(variant);
        const period = readableInterval(variant.billing_interval);
        button.textContent = amount + " " + period;
        const isCurrent = subscription?.plan_key === plan.plan_key &&
          subscription?.stripe_price_id === variant.stripe_price_id &&
          ["active", "trialing", "past_due"].includes(subscription.status);
        button.disabled = busy || isCurrent || Boolean(subscription && ["active", "trialing", "past_due"].includes(subscription.status));
        button.addEventListener("click", () => startCheckout(plan.plan_key, variant, button));
        card.append(button);
      }
      planList.append(card);
    }
  }

  function renderEntitlements(items) {
    entitlementList.replaceChildren();
    const valid = Array.isArray(items) ? items.filter(item => item && item.enabled) : [];
    if (!valid.length) {
      entitlementsWrap.hidden = true;
      return;
    }
    for (const item of valid) {
      const li = document.createElement("li");
      const limit = item.limit_value == null ? "" : " · limit " + Number(item.limit_value).toLocaleString();
      li.textContent = readableFeature(item.feature_key) + limit;
      entitlementList.append(li);
    }
    entitlementsWrap.hidden = false;
  }

  let billingLoadVersion = 0;
  async function loadBilling() {
    const requestVersion = ++billingLoadVersion;
    const current = state();
    const isCurrent = () => {
      const latest = state();
      return requestVersion === billingLoadVersion &&
        latest.signedIn === current.signedIn &&
        latest.apiConnected === current.apiConnected &&
        latest.businessId === current.businessId;
    };
    if (!current.signedIn || !current.apiConnected || !current.businessId || typeof api() !== "function") {
      currentPlan.textContent = "Starter";
      currentStatus.textContent = "Sign in and select a connected business workspace to view its billing status.";
      portalButton.hidden = true;
      plans = [];
      subscription = null;
      renderPlans();
      renderEntitlements([]);
      setFeedback("Billing is waiting for an authenticated workspace.");
      return;
    }

    setFeedback("Loading plans and subscription details…");
    portalButton.hidden = true;
    try {
      const businessId = encodeURIComponent(current.businessId);
      const [planResult, subscriptionResult, entitlementResult] = await Promise.all([
        api()("/api/billing/plans"),
        api()("/api/billing/subscription?business_id=" + businessId),
        api()("/api/billing/entitlements?business_id=" + businessId)
      ]);
      if (!isCurrent()) return;

      plans = Array.isArray(planResult.plans) ? planResult.plans : [];
      subscription = subscriptionResult.subscription ?? null;
      const active = subscription && ["active", "trialing", "past_due"].includes(subscription.status);
      const matchingPlan = plans.find(item => item.plan_key === subscription?.plan_key);
      currentPlan.textContent = active
        ? (matchingPlan?.display_name || readableFeature(subscription.plan_key || "Paid plan"))
        : "Starter";
      if (active) {
        const statusLabel = subscription.status.replace(/_/g, " ");
        const renewal = subscription.current_period_end
          ? " · current period ends " + new Date(subscription.current_period_end).toLocaleDateString()
          : "";
        currentStatus.textContent = statusLabel.charAt(0).toUpperCase() + statusLabel.slice(1) + renewal +
          (subscription.cancel_at_period_end ? " · cancellation scheduled" : "");
        portalButton.hidden = false;
      } else {
        currentStatus.textContent = "Free workspace access. No payment method required.";
        portalButton.hidden = !subscription;
      }
      renderPlans();
      renderEntitlements(entitlementResult.entitlements);
      setFeedback(plans.length ? "Billing details are up to date for " + (current.businessName || "this workspace") + "." : "No paid plans are active yet. Starter remains available.");
    } catch (error) {
      if (!isCurrent()) return;
      plans = [];
      subscription = null;
      portalButton.hidden = true;
      renderPlans();
      renderEntitlements([]);
      setFeedback(error.message || "Could not load billing details. Try again shortly.", true);
    }
  }

  async function startCheckout(planKey, price, button) {
    const current = state();
    if (busy || !current.businessId) return;
    busy = true;
    button.disabled = true;
    setFeedback("Preparing secure Stripe Checkout…");
    try {
      const result = await withBusinessFlowLoading(() => api()("/api/billing/checkout", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ business_id: current.businessId, plan_key: planKey, currency: price.currency, billing_interval: price.billing_interval })
      }), "Preparing secure checkout…");
      if (!result.checkout_url || !/^https:\/\/checkout\.stripe\.com\//i.test(result.checkout_url)) {
        throw new Error("Stripe did not return a valid Checkout URL.");
      }
      window.location.assign(result.checkout_url);
    } catch (error) {
      setFeedback(error.message || "Could not start checkout.", true);
      busy = false;
      renderPlans();
    }
  }

  portalButton.addEventListener("click", async () => {
    const current = state();
    if (busy || !current.businessId) return;
    busy = true;
    portalButton.disabled = true;
    setFeedback("Opening Stripe's secure billing portal…");
    try {
      const openPortal = async () => {
        const result = await api()("/api/billing/portal", {
          method: "POST",
          body: JSON.stringify({ business_id: current.businessId })
        });
        if (!result.portal_url || !/^https:\/\/billing\.stripe\.com\//i.test(result.portal_url)) {
          throw new Error("Stripe did not return a valid billing portal URL.");
        }
        window.location.assign(result.portal_url);
      };
      if (window.BusinessFlowLoading) await window.BusinessFlowLoading.runButton(portalButton, openPortal, { message: "Opening secure billing portal…", buttonLabel: "Opening…" });
      else await openPortal();
    } catch (error) {
      setFeedback(error.message || "Could not open the billing portal.", true);
      busy = false;
      portalButton.disabled = false;
    }
  });

  window.addEventListener("businessflow:cloud-state", () => { void loadBilling(); });
  void loadBilling();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => { initializeBusinessFlow(); initializeBusinessFlowChat(); initializeBusinessFlowBilling(); }, {
    once: true
  });
} else {
  initializeBusinessFlow();
  initializeBusinessFlowChat();
  initializeBusinessFlowBilling();
}
