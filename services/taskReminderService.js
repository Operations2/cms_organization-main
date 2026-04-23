// QStash-based task reminder scheduling and dispatch.
const { Client, Receiver } = require("@upstash/qstash");
const Task = require("../models/task");
const CustomFieldDefinition = require("../models/customFieldDefinition");
const EmailTemplateModel = require("../models/emailTemplateModel");
const { sendMail } = require("./emailService");
const { renderTemplate } = require("../utils/templateRenderer");

const REMINDER_FIELD_NAME = "Field_8";
const DUE_DATETIME_FIELD_NAME = "Field_7";
const ASSIGNED_TO_FIELD_NAME = "Field_6";
const OWNER_FIELD_NAME = "Field_69";
const HIRING_MANAGER_EMAIL_FIELD_NAME = "Field_7";
const TASK_LABEL_CACHE_TTL_MS = 2 * 60 * 1000;
let taskFieldLabelCache = { reminderLabel: null, dueDateTimeLabel: null, expiresAt: 0 };
let hiringManagerEmailLabelCache = { label: null, expiresAt: 0 };
let hiringManagerAssignedLabelCache = { label: null, expiresAt: 0 };
let ownerLabelCache = { label: null, expiresAt: 0 };

function parseReminderMinutes(reminderValue) {
  if (reminderValue == null || reminderValue === "") return null;
  const parsed =
    typeof reminderValue === "number"
      ? Math.trunc(reminderValue)
      : parseInt(String(reminderValue).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function toIsoDateOnly(rawDate) {
  if (!rawDate) return null;
  const str = String(rawDate).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function toIsoTime(rawTime) {
  if (!rawTime) return null;
  const str = String(rawTime).trim();
  const match = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return null;
  const [, h, m, s] = match;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s || "00").padStart(2, "0")}`;
}

function getDueDateTime(task) {
  const customFields = task.custom_fields || {};
  const field7 = customFields[DUE_DATETIME_FIELD_NAME];
  if (field7 != null && String(field7).trim() !== "") {
    const raw = String(field7).trim();
    if (raw.includes("T")) {
      const dt = new Date(raw);
      if (!Number.isNaN(dt.getTime())) return dt;
    }
    const dateOnly = toIsoDateOnly(raw);
    if (dateOnly) {
      return new Date(`${dateOnly}T00:00:00Z`);
    }
  }

  const dateOnly = toIsoDateOnly(task.due_date);
  if (!dateOnly) return null;
  const timeOnly = toIsoTime(task.due_time) || "00:00:00";
  return new Date(`${dateOnly}T${timeOnly}Z`);
}

async function getTaskFieldLabels(pool) {
  const now = Date.now();
  if (taskFieldLabelCache.expiresAt > now) {
    return taskFieldLabelCache;
  }

  const customFieldModel = new CustomFieldDefinition(pool);
  const [reminderLabel, dueDateTimeLabel] = await Promise.all([
    customFieldModel.getFieldLabelByFieldName("tasks", REMINDER_FIELD_NAME),
    customFieldModel.getFieldLabelByFieldName("tasks", DUE_DATETIME_FIELD_NAME),
  ]);

  taskFieldLabelCache = {
    reminderLabel: reminderLabel || null,
    dueDateTimeLabel: dueDateTimeLabel || null,
    expiresAt: now + TASK_LABEL_CACHE_TTL_MS,
  };
  return taskFieldLabelCache;
}

async function getHiringManagerEmailLabel(pool) {
  const now = Date.now();
  if (hiringManagerEmailLabelCache.expiresAt > now) {
    return hiringManagerEmailLabelCache.label;
  }
  const customFieldModel = new CustomFieldDefinition(pool);
  const label = await customFieldModel.getFieldLabelByFieldName("hiring-managers", HIRING_MANAGER_EMAIL_FIELD_NAME);
  hiringManagerEmailLabelCache = {
    label: label || null,
    expiresAt: now + TASK_LABEL_CACHE_TTL_MS,
  };
  return hiringManagerEmailLabelCache.label;
}

async function getHiringManagerAssignedLabel(pool) {
  const now = Date.now();
  if (hiringManagerAssignedLabelCache.expiresAt > now) {
    return hiringManagerAssignedLabelCache.label;
  }
  const customFieldModel = new CustomFieldDefinition(pool);
  const label = await customFieldModel.getFieldLabelByFieldName("tasks", ASSIGNED_TO_FIELD_NAME);
  hiringManagerAssignedLabelCache = {
    label: label || null,
    expiresAt: now + TASK_LABEL_CACHE_TTL_MS,
  };
  return hiringManagerAssignedLabelCache.label;
}

async function getOwnerLabel(pool) {
  const now = Date.now();
  if (ownerLabelCache.expiresAt > now) {
    return ownerLabelCache.label;
  }
  const customFieldModel = new CustomFieldDefinition(pool);
  const label = await customFieldModel.getFieldLabelByFieldName("tasks", OWNER_FIELD_NAME);
  ownerLabelCache = {
    label: label || null,
    expiresAt: now + TASK_LABEL_CACHE_TTL_MS,
  };
  return ownerLabelCache.label;
}

function normalizeCustomFields(customFields) {
  if (!customFields) return {};
  if (typeof customFields === "string") {
    try {
      return JSON.parse(customFields);
    } catch {
      return {};
    }
  }
  return typeof customFields === "object" ? customFields : {};
}

function parseIdValue(value) {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  const str = String(value).trim();
  if (!str) return null;
  const direct = Number(str);
  if (Number.isFinite(direct) && direct > 0) return Math.trunc(direct);
  const match = str.match(/(\d+)/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
}

async function resolveAssignedToEmailFromTaskCustomFields(pool, task) {
  const taskCustomFields = normalizeCustomFields(task.custom_fields);
  const assignedLabel = await getHiringManagerAssignedLabel(pool);
  const hiringManagerId = parseIdValue(
    (assignedLabel ? taskCustomFields[assignedLabel] : undefined) ??
      taskCustomFields[ASSIGNED_TO_FIELD_NAME]
  );
  if (!hiringManagerId) {
    return { assignedToEmail: null, hiringManagerId: null, assignedLabel, hiringManagerEmailLabel: null };
  }

  const hmResult = await pool.query(
    "SELECT custom_fields FROM hiring_managers WHERE id = $1 LIMIT 1",
    [hiringManagerId]
  );
  const hmCustomFields = normalizeCustomFields(hmResult.rows?.[0]?.custom_fields);
  const hiringManagerEmailLabel = await getHiringManagerEmailLabel(pool);
  const emailCandidate =
    (hiringManagerEmailLabel ? hmCustomFields[hiringManagerEmailLabel] : undefined) ??
    hmCustomFields[HIRING_MANAGER_EMAIL_FIELD_NAME];
  const email = emailCandidate != null ? String(emailCandidate).trim() : "";
  return { assignedToEmail: email || null, hiringManagerId, assignedLabel, hiringManagerEmailLabel };
}

async function resolveOwnerEmailFromTaskCustomFields(pool, task) {
  const taskCustomFields = normalizeCustomFields(task.custom_fields);
  const ownerLabel = await getOwnerLabel(pool);
  const ownerUserId = parseIdValue(
    (ownerLabel ? taskCustomFields[ownerLabel] : undefined) ??
      taskCustomFields[OWNER_FIELD_NAME]
  );
  if (!ownerUserId) {
    return { ownerEmail: null, ownerUserId: null, ownerLabel };
  }
  const ownerRes = await pool.query("SELECT email FROM users WHERE id = $1 LIMIT 1", [ownerUserId]);
  const ownerEmail = ownerRes.rows?.[0]?.email ? String(ownerRes.rows[0].email).trim() : "";
  return { ownerEmail: ownerEmail || null, ownerUserId, ownerLabel };
}

function getDueDateTimeWithLabels(task, labels) {
  const customFields = task.custom_fields || {};
  const dueValueFromFieldName = customFields[DUE_DATETIME_FIELD_NAME];
  const dueValueFromLabel = labels?.dueDateTimeLabel ? customFields[labels.dueDateTimeLabel] : undefined;
  const field7 = dueValueFromFieldName ?? dueValueFromLabel;

  if (field7 != null && String(field7).trim() !== "") {
    const raw = String(field7).trim();
    if (raw.includes("T")) {
      const dt = new Date(raw);
      if (!Number.isNaN(dt.getTime())) return dt;
    }
    const dateOnly = toIsoDateOnly(raw);
    if (dateOnly) {
      return new Date(`${dateOnly}T00:00:00Z`);
    }
  }

  const dateOnly = toIsoDateOnly(task.due_date);
  if (!dateOnly) return null;
  const timeOnly = toIsoTime(task.due_time) || "00:00:00";
  return new Date(`${dateOnly}T${timeOnly}Z`);
}

function getReminderContextWithLabels(task, labels) {
  const customFields = task.custom_fields || {};
  const reminderFromFieldName = customFields[REMINDER_FIELD_NAME];
  const reminderFromLabel = labels?.reminderLabel ? customFields[labels.reminderLabel] : undefined;

  const reminderMinutes = parseReminderMinutes(
    task.reminder_minutes_before_due ?? reminderFromFieldName ?? reminderFromLabel
  );
  const dueDateTime = getDueDateTimeWithLabels(task, labels);
  if (!reminderMinutes || !dueDateTime || Number.isNaN(dueDateTime.getTime())) {
    return null;
  }
  const reminderTime = new Date(dueDateTime.getTime() - reminderMinutes * 60 * 1000);
  return { reminderMinutes, dueDateTime, reminderTime };
}

function getQstashClient() {
  const token = process.env.QSTASH_TOKEN;
  if (!token) return null;
  return new Client({ token });
}

function getQstashReceiver() {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) return null;
  return new Receiver({ currentSigningKey, nextSigningKey });
}

function getReminderDispatchUrl() {
  if (process.env.TASK_REMINDER_CALLBACK_URL) {
    return process.env.TASK_REMINDER_CALLBACK_URL;
  }
  if (process.env.BACKEND_PUBLIC_URL) {
    return `${process.env.BACKEND_PUBLIC_URL.replace(/\/$/, "")}/api/tasks/reminders/dispatch`;
  }
  return null;
}

async function scheduleTaskReminder(pool, taskId) {
  const taskModel = new Task(pool);
  const labels = await getTaskFieldLabels(pool);
  const task = await taskModel.getById(taskId, null);
  if (!task) {
    return { success: false, scheduled: false, message: "Task not found" };
  }
  if (task.is_completed) {
    return { success: true, scheduled: false, message: "Task already completed" };
  }

  const context = getReminderContextWithLabels(task, labels);
  if (!context) {
    return { success: true, scheduled: false, message: "Missing due datetime or reminder minutes" };
  }

  const now = new Date();
  if (context.reminderTime <= now) {
    return dispatchTaskReminderById(pool, task.id, { reason: "reminder_time_passed_at_schedule" });
  }

  const client = getQstashClient();
  const dispatchUrl = getReminderDispatchUrl();
  if (!client || !dispatchUrl) {
    return {
      success: false,
      scheduled: false,
      message: "QStash not configured (QSTASH_TOKEN and TASK_REMINDER_CALLBACK_URL/BACKEND_PUBLIC_URL required)",
    };
  }

  const notBeforeUnixSeconds = Math.floor(context.reminderTime.getTime() / 1000);
  const publishResult = await client.publishJSON({
    url: dispatchUrl,
    body: { taskId: task.id },
    notBefore: notBeforeUnixSeconds,
  });

  return {
    success: true,
    scheduled: true,
    taskId: task.id,
    messageId: publishResult?.messageId,
    dueDateTime: context.dueDateTime.toISOString(),
    reminderTime: context.reminderTime.toISOString(),
    reminderMinutes: context.reminderMinutes,
  };
}

async function dispatchTaskReminderById(pool, taskId, meta = {}) {
  const taskModel = new Task(pool);
  const labels = await getTaskFieldLabels(pool);
  const emailTemplateModel = new EmailTemplateModel(pool);
  const task = await taskModel.getById(taskId, null);

  if (!task) {
    return { success: false, sent: false, message: "Task not found" };
  }
  if (task.is_completed) {
    return { success: true, sent: false, message: "Task completed; skipped" };
  }
  if (task.reminder_sent_at) {
    return { success: true, sent: false, message: "Reminder already sent" };
  }

  const context = getReminderContextWithLabels(task, labels);
  if (!context) {
    return { success: true, sent: false, message: "Reminder config missing or invalid" };
  }
  if (context.reminderTime > new Date()) {
    return { success: true, sent: false, message: "Reminder invoked too early; skipped" };
  }

  const ownerResolved = await resolveOwnerEmailFromTaskCustomFields(pool, task);
  const assignedResolved = await resolveAssignedToEmailFromTaskCustomFields(pool, task);
  const ownerEmail = ownerResolved.ownerEmail;
  const assignedToEmail = assignedResolved.assignedToEmail;

  const emails = [];
  if (ownerEmail) emails.push(ownerEmail);
  if (assignedToEmail && assignedToEmail !== ownerEmail) {
    emails.push(assignedToEmail);
  }
  if (emails.length === 0) {
    await taskModel.markReminderSent(task.id);
    return { success: false, sent: false, message: "No recipient emails; marked as sent to avoid retries" };
  }

  const template = await emailTemplateModel.getTemplateByType("TASK_REMINDER");
  const dueDateText = context.dueDateTime.toLocaleDateString();
  const dueTimeText = context.dueDateTime.toISOString().substring(11, 16);
  const dueDateAndTimeText = `${dueDateText} ${dueTimeText}`;

  const baseUrl =
    process.env.FRONTEND_URL || process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
  const taskLink = `${baseUrl}/dashboard/tasks/view?id=${task.id}`;
  const taskLinkHtml = `<a href="${taskLink}" style="display:inline-block;background-color:#4CAF50;color:white;padding:10px 20px;text-decoration:none;border-radius:5px;">View Task</a>`;

  const vars = {
    taskTitle: task.title || "Task",
    taskDescription: task.description || "",
    dueDate: dueDateText,
    dueTime: dueTimeText,
    dueDateAndTime: dueDateAndTimeText,
    assignedTo: task.assigned_to_name || "Not assigned",
    createdBy: task.created_by_name || "Unknown",
    organizationName: task.organization_name || "",
    hiringManagerName: task.hiring_manager_name || "",
    taskLink,
  };

  const bodyVars = { ...vars, taskLink: taskLinkHtml };
  const safeKeys = ["taskLink"];

  let subject;
  let html;
  let text;

  if (template) {
    subject = renderTemplate(template.subject, vars, safeKeys);
    html = renderTemplate(template.body, bodyVars, safeKeys).replace(/\r\n/g, "\n").replace(/\n/g, "<br/>");
    text = renderTemplate(template.body, vars, safeKeys);
  } else {
    subject = `Task reminder: ${task.title || "Task"}`;
    html = `<p>This is a reminder for the following task:</p><p><strong>${task.title || "Task"}</strong></p><p>Due: ${dueDateAndTimeText}</p><p>You are receiving this as the task owner or assignee.</p><p>${taskLinkHtml}</p>`;
    text = `Task reminder: ${task.title || "Task"}. Due: ${dueDateAndTimeText}. View task: ${taskLink}`;
  }

  await sendMail({ to: emails, subject, html, text });
  await taskModel.markReminderSent(task.id);

  return {
    success: true,
    sent: true,
    taskId: task.id,
    recipients: emails,
    reminderTime: context.reminderTime.toISOString(),
    meta,
  };
}

async function handleQstashReminderWebhook(pool, req, res) {
  try {
    const receiver = getQstashReceiver();
    if (!receiver) {
      return res.status(500).json({
        success: false,
        message: "QStash signing keys are not configured",
      });
    }

    const signature = req.headers["upstash-signature"];
    if (!signature || typeof signature !== "string") {
      return res.status(401).json({ success: false, message: "Missing Upstash-Signature header" });
    }

    const forwardedProto = req.headers["x-forwarded-proto"];
    const protocol =
      typeof forwardedProto === "string" && forwardedProto.length > 0
        ? forwardedProto.split(",")[0].trim()
        : req.protocol || "https";
    const host = req.get("host");
    const requestUrl = `${protocol}://${host}${req.originalUrl}`;
    const rawBody =
      typeof req.rawBody === "string"
        ? req.rawBody
        : JSON.stringify(req.body ?? {});

    const verified = await receiver.verify({
      signature,
      body: rawBody,
      url: requestUrl,
    });
    if (!verified) {
      return res.status(401).json({ success: false, message: "Invalid QStash signature" });
    }

    const parsedBody =
      typeof req.rawBody === "string"
        ? JSON.parse(req.rawBody || "{}")
        : (req.body ?? {});
    const taskId = Number(parsedBody?.taskId);
    if (!Number.isFinite(taskId) || taskId <= 0) {
      return res.status(400).json({ success: false, message: "taskId is required" });
    }

    const result = await dispatchTaskReminderById(pool, taskId, { source: "qstash_webhook" });
    return res.status(200).json(result);
  } catch (error) {
    console.error("Task reminder dispatch webhook failed:", error);
    return res.status(500).json({
      success: false,
      message: "Task reminder dispatch failed",
      error: process.env.NODE_ENV === "production" ? undefined : error.message,
    });
  }
}

module.exports = {
  scheduleTaskReminder,
  dispatchTaskReminderById,
  handleQstashReminderWebhook,
};
