/**
 * OpenClaw → HQ Runner (Phase 2A) — CLEAN RESET VERSION
 *
 * Schemas:
 *  /next   => 200 { ok:true, data: task|null }  (null = idle)
 *  /claim  <= { actor, leaseSeconds }
 *  /deliver<= { actor, status: "succeeded"|"failed", result }
 *
 * Security:
 *  - Header: X-RUNNER-SECRET
 *  - Hard-stop on 401/403 (config/auth mismatch)
 *  - Never logs secrets
 *
 * Ops:
 *  - Poll + idle backoff + jitter
 *  - Heartbeat every 60s to /api/runner/heartbeat (best effort)
 */

const HQ_BASE_URL = (process.env.HQ_BASE_URL || "").replace(/\/+$/, "");
const RUNNER_SECRET = process.env.RUNNER_SECRET || "";
const ACTOR = process.env.ACTOR || process.env.RUNNER_NAME || "openclaw";
const LEASE_SECONDS = clampInt(process.env.LEASE_SECONDS, 30, 3600, 600);

const HQ_ENV = (process.env.HQ_ENV || "prod").toLowerCase(); // "prod" | "local"
const POLL_MS = clampInt(process.env.POLL_MS, 5000, 10000, 5000);
const IDLE_MAX_MS = clampInt(process.env.IDLE_MAX_MS, 10000, 60000, 60000);
const FETCH_TIMEOUT_MS = clampInt(process.env.FETCH_TIMEOUT_MS, 2000, 15000, 8000);
const JITTER_MAX_MS = clampInt(process.env.JITTER_MAX_MS, 0, 2000, 500);

const ENABLE_LOCAL_COMMANDS = process.env.ENABLE_LOCAL_COMMANDS === "1";

if (!HQ_BASE_URL) {
  die("HQ_BASE_URL missing");
}
if (!RUNNER_SECRET) {
  die("RUNNER_SECRET missing");
}
guardEnvMixup(HQ_ENV, HQ_BASE_URL);

let idleMs = POLL_MS;
let inFlight = false;

process.on("SIGINT", () => {
  log("SIGINT → exit");
  process.exit(0);
});
process.on("SIGTERM", () => {
  log("SIGTERM → exit");
  process.exit(0);
});

log(
  `Startup: HQ_ENV=${HQ_ENV}, HQ_BASE_URL=${HQ_BASE_URL}, ACTOR=${ACTOR}, LEASE_SECONDS=${LEASE_SECONDS}, ` +
    `POLL_MS=${POLL_MS}, IDLE_MAX_MS=${IDLE_MAX_MS}, JITTER_MAX_MS=${JITTER_MAX_MS}, ENABLE_LOCAL_COMMANDS=${ENABLE_LOCAL_COMMANDS}`,
);

// Heartbeat (best-effort, never breaks main loop)
setInterval(() => {
  hqHeartbeat().catch(() => {});
}, 60000);

main().catch((e) => {
  logErr("Fatal", sanitizeErr(e));
  process.exit(1);
});

async function main() {
  for (;;) {
    try {
      if (inFlight) {
        await sleep(250);
        continue;
      }
      inFlight = true;

      const task = await hqNextTask();
      if (!task) {
        idleMs = Math.min(Math.floor(idleMs * 1.5), IDLE_MAX_MS);
        inFlight = false;
        await sleep(withJitter(idleMs));
        continue;
      }

      idleMs = POLL_MS;

      const taskId = task.id || task.task_id || task.taskId;
      if (!taskId) {
        logErr("HQ /next returned task without id", safeJson(task));
        inFlight = false;
        await sleep(withJitter(POLL_MS));
        continue;
      }

      const claimed = await hqClaim(taskId);
      if (!claimed) {
        inFlight = false;
        await sleep(withJitter(POLL_MS));
        continue;
      }

      const execResult = await executeTask(task, taskId);
      await hqDeliver(taskId, execResult.status, execResult.result);

      inFlight = false;
      await sleep(withJitter(250));
    } catch (e) {
      inFlight = false;
      logErr("Loop error", sanitizeErr(e));
      await sleep(withJitter(Math.min(idleMs, IDLE_MAX_MS)));
    }
  }
}

async function executeTask(task, taskId) {
  const payload = task.payload || task.input || {};
  const kind = task.kind || payload.type || payload.kind || "generic";
  const startedAt = new Date().toISOString();

  // UI-friendly artifacts; safe placeholders
  const branch = payload?.result?.branch || payload?.branch || "runner-placeholder";
  const compare_url = payload?.result?.compare_url || payload?.compare_url || HQ_BASE_URL;
  const commit_url = payload?.result?.commit_url || payload?.commit_url || HQ_BASE_URL;

  if (!ENABLE_LOCAL_COMMANDS) {
    return {
      status: "succeeded",
      result: {
        branch,
        compare_url,
        commit_url,
        actor: ACTOR,
        kind,
        mode: "no-side-effects",
        task_id: taskId,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      },
    };
  }

  const cmd = payload.command || task.command;
  const rawCmd = (cmd || "").trim();
  const normalizedCmd = rawCmd.replace(/^\s*(BUILD|RUNNER_PROOF|CMD)\s*:\s*/i, "").trim();

  if (!cmd || typeof cmd !== "string") {
    return {
      status: "failed",
      result: {
        branch: branchFromStdout || branch,
        compare_url,
        commit_url,
        actor: ACTOR,
        kind,
        mode: "local-command",
        _debug_cmd_raw: rawCmd.slice(0, 200),
        _debug_cmd_norm: normalizedCmd.slice(0, 200),
        task_id: taskId,
        error: "ENABLE_LOCAL_COMMANDS=1 but payload.command missing",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      },
    };
  }

  const { exec } = await import("node:child_process");
  const maxBuffer = 1024 * 1024;

  return new Promise((resolve) => {
    exec(normalizedCmd, { timeout: 10 * 60 * 1000, maxBuffer }, (err, stdout, stderr) => {
      const finishedAt = new Date().toISOString();
      const branchFromStdout = (() => {
        const out = String(stdout || "");
        // Example: "branch 'oc-proof-YYYYMMDD-HHMMSS' set up to track ..."
        const m1 = out.match(/branch\s+'([^']+)'\s+set up to track/i);
        if (m1 && m1[1]) {
          return m1[1].trim();
        }
        // Example: "[oc-proof-YYYYMMDD-HHMMSS a07d588] ..."
        const m2 = out.match(/^\[([^\s\]]+)\s+[0-9a-f]{6,}\]/m);
        if (m2 && m2[1]) {
          return m2[1].trim();
        }
        return "";
      })();
      if (err) {
        resolve({
          status: "failed",
          result: {
            branch: branchFromStdout || branch,
            compare_url,
            commit_url,
            actor: ACTOR,
            kind,
            mode: "local-command",
            _debug_cmd_raw: rawCmd.slice(0, 200),
            _debug_cmd_norm: normalizedCmd.slice(0, 200),
            task_id: taskId,
            command: "[redacted]",
            code: err.code ?? null,
            signal: err.signal ?? null,
            stderr: trim(stderr, 4000),
            started_at: startedAt,
            finished_at: finishedAt,
          },
        });
        return;
      }
      resolve({
        status: "succeeded",
        result: {
          branch: branchFromStdout || branch,
          compare_url,
          commit_url,
          actor: ACTOR,
          kind,
          mode: "local-command",
          task_id: taskId,
          command: "[redacted]",
          stdout: trim(stdout, 4000),
          started_at: startedAt,
          finished_at: finishedAt,
        },
      });
    });
  });
}

/* ===================== HQ API ===================== */

async function hqHeartbeat() {
  const url = `${HQ_BASE_URL}/api/runner/heartbeat`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: JSON.stringify({ actor: ACTOR, meta: { hq_env: HQ_ENV } }),
  });
  hardStopOnAuthFail(res, "/runner/heartbeat");
}

async function hqNextTask() {
  const url = `${HQ_BASE_URL}/api/agent-tasks/next`;
  const res = await fetchWithTimeout(url, { method: "GET", headers: headers() });
  hardStopOnAuthFail(res, "/next");

  if (res.status === 204) {
    return null;
  }
  if (!res.ok) {
    logErr("HQ /next failed", `${res.status} ${await safeText(res)}`);
    return null;
  }

  const json = await res.json().catch(() => null);
  if (!json || json.ok !== true) {
    return null;
  }
  if (json.data == null) {
    return null;
  }
  return json.data;
}

async function hqClaim(taskId) {
  const url = `${HQ_BASE_URL}/api/agent-tasks/${encodeURIComponent(taskId)}/claim`;
  const body = { actor: ACTOR, leaseSeconds: LEASE_SECONDS };

  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  hardStopOnAuthFail(res, "/claim");

  if (res.status === 409 || res.status === 423) {
    return false;
  }
  if (!res.ok) {
    logErr(`HQ /claim failed for ${taskId}`, `${res.status} ${await safeText(res)}`);
    return false;
  }
  return true;
}

async function hqDeliver(taskId, status, result) {
  const url = `${HQ_BASE_URL}/api/agent-tasks/${encodeURIComponent(taskId)}/deliver`;
  const body = { actor: ACTOR, status, result: result || {} };

  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  hardStopOnAuthFail(res, "/deliver");

  if (res.status === 409) {
    logErr(`HQ /deliver refused for ${taskId}`, `${res.status} ${await safeText(res)}`);
    return false;
  }
  if (!res.ok) {
    logErr(`HQ /deliver failed for ${taskId}`, `${res.status} ${await safeText(res)}`);
    return false;
  }
  log(`delivered ${taskId} → ${status}`);
  return true;
}

/* ===================== Safety / Ops ===================== */

function hardStopOnAuthFail(res, where) {
  if (res.status === 401 || res.status === 403) {
    logErr(
      "AUTH",
      `${where} returned ${res.status}. Hard-stopping (RUNNER_SECRET mismatch/missing).`,
    );
    process.exit(1);
  }
}

function guardEnvMixup(env, baseUrl) {
  const isLocal = /localhost|127\.0\.0\.1/i.test(baseUrl);
  if (env === "local" && !isLocal) {
    die(`HQ_ENV=local but HQ_BASE_URL is not local (${baseUrl})`);
  }
  if (env === "prod" && isLocal) {
    die(`HQ_ENV=prod but HQ_BASE_URL is local (${baseUrl})`);
  }
}

function withJitter(ms) {
  const j = JITTER_MAX_MS > 0 ? randInt(0, JITTER_MAX_MS) : 0;
  return ms + j;
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/* ===================== Helpers ===================== */

function headers() {
  return { "x-runner-secret": RUNNER_SECRET };
}

async function fetchWithTimeout(url, init) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

function clampInt(v, min, max, def) {
  const n = parseInt(String(v ?? ""), 10);
  if (!Number.isFinite(n)) {
    return def;
  }
  return Math.max(min, Math.min(max, n));
}

function trim(s, max) {
  const x = String(s ?? "");
  return x.length > max ? x.slice(0, max) + "…(trimmed)" : x;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function die(msg) {
  logErr("CONFIG", msg);
  process.exit(1);
}

function log(msg) {
  console.log(`[hq-runner] ${msg}`);
}

function logErr(prefix, msg) {
  console.error(`[hq-runner][err] ${prefix}: ${msg}`);
}

function sanitizeErr(e) {
  const msg = e?.name === "AbortError" ? "Fetch timeout" : e?.message || String(e);
  return msg.replace(/[A-Za-z0-9_-]{20,}/g, "[redacted]");
}

async function safeText(res) {
  try {
    const t = await res.text();
    return t.replace(/[A-Za-z0-9_-]{20,}/g, "[redacted]");
  } catch {
    return "(no body)";
  }
}

function safeJson(obj) {
  try {
    const s = JSON.stringify(obj);
    return s.replace(/[A-Za-z0-9_-]{20,}/g, "[redacted]");
  } catch {
    return "(unserializable)";
  }
}
