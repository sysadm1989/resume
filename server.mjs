#!/usr/bin/env node
/**
 * Static resume site + vacancy match via LLM API (Kimi Platform by default).
 * Docker: mount repo → node image (no app build).
 */
import express from "express";
import multer from "multer";
import { access, readFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFParse } from "pdf-parse";
import { buildResumePdf } from "./lib/resume-pdf.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.RESUME_ROOT || __dirname;
const PUBLIC = path.join(ROOT, "public");
const CONTENT = path.join(ROOT, "content");
const FONTS = path.join(ROOT, "assets", "fonts");
const RESUME_MD = path.join(CONTENT, "resume.md");
const PROMPT_MD = path.join(ROOT, "prompts", "match.md");
const PHOTO_CANDIDATES = [
  "photo.jpg",
  "photo.jpeg",
  "photo.png",
  "photo.webp",
  "photo.svg",
  "avatar.jpg",
  "avatar.jpeg",
  "avatar.png",
  "avatar.webp",
  "avatar.svg",
];
const PHOTO_MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
// Primary provider: Kimi Code API (OpenAI-compatible). Legacy HF_* env still works.
const LLM_PROVIDER =
  process.env.LLM_PROVIDER ||
  (process.env.LLM_API_KEY || !process.env.HF_TOKEN ? "kimi" : "huggingface");
const IS_HF = LLM_PROVIDER === "huggingface";
const LLM_LABEL = IS_HF ? "Hugging Face" : "Kimi";
const LLM_API_KEY = String(
  process.env.LLM_API_KEY || (IS_HF ? process.env.HF_TOKEN : "") || ""
).trim();
const LLM_API_BASE = String(
  process.env.LLM_API_BASE ||
    (IS_HF ? process.env.HF_API_BASE : null) ||
    "https://api.kimi.ai/coding/v1"
).replace(/\/$/, "");
const LLM_MODEL =
  process.env.LLM_MODEL ||
  (IS_HF ? process.env.HF_MODEL : null) ||
  "kimi-for-coding";
const LLM_KEY_ENV = IS_HF ? "HF_TOKEN" : "LLM_API_KEY";
const LLM_KEY_HINT = IS_HF
  ? "Задайте HF_TOKEN в .env (https://huggingface.co/settings/tokens, Inference Providers)"
  : "Задайте LLM_API_KEY в .env (API Key из Kimi Code Console, нужна membership)";
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 120_000);
const MAX_VACANCY_CHARS = Number(process.env.MAX_VACANCY_CHARS || 80_000);
// kimi-for-coding принимает только temperature=1
const LLM_TEMPERATURE = Number(process.env.LLM_TEMPERATURE || (IS_HF ? 0.2 : 1));

// Защита публичного /api/match от выжигания LLM-квоты
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 3_600_000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 10);
const MATCH_CACHE_TTL_MS = Number(process.env.MATCH_CACHE_TTL_MS || 86_400_000);
const MATCH_CACHE_MAX = Number(process.env.MATCH_CACHE_MAX || 100);

const rateBuckets = new Map(); // ip -> [ts]
const matchCache = new Map(); // hash -> { ts, result }

function checkRateLimit(ip) {
  const now = Date.now();
  const from = now - RATE_LIMIT_WINDOW_MS;
  const arr = (rateBuckets.get(ip) || []).filter((t) => t > from);
  if (arr.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(ip, arr);
    return { ok: false, retryAfterSec: Math.ceil((arr[0] + RATE_LIMIT_WINDOW_MS - now) / 1000) };
  }
  arr.push(now);
  rateBuckets.set(ip, arr);
  if (rateBuckets.size > 5000) {
    for (const [key, times] of rateBuckets) {
      if (!times.length || times[times.length - 1] < from) rateBuckets.delete(key);
    }
  }
  return { ok: true };
}

function cacheKey(vacancy) {
  return createHash("sha256").update(vacancy.trim().toLowerCase()).digest("hex");
}

function getCached(key) {
  const entry = matchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > MATCH_CACHE_TTL_MS) {
    matchCache.delete(key);
    return null;
  }
  return entry.result;
}

function setCached(key, result) {
  if (matchCache.size >= MATCH_CACHE_MAX) {
    matchCache.delete(matchCache.keys().next().value);
  }
  matchCache.set(key, { ts: Date.now(), result });
}

function startSse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  return {
    send(event, data) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      res.end();
    },
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use(express.static(PUBLIC));

app.get("/api/health", async (_req, res) => {
  const llm = await probeLlm();
  res.json({
    ok: true,
    service: "resume-match",
    provider: LLM_PROVIDER,
    model: LLM_MODEL,
    llmOk: llm.ok,
    llmError: llm.ok ? null : llm.error,
  });
});

app.get("/api/llm", async (_req, res) => {
  const llm = await probeLlm();
  const status = llm.ok ? 200 : 503;
  res.status(status).json({
    ok: llm.ok,
    provider: LLM_PROVIDER,
    model: LLM_MODEL,
    apiBase: LLM_API_BASE,
    error: llm.ok ? null : llm.error,
    hint: llm.ok ? null : LLM_KEY_HINT,
  });
});

app.get("/api/resume.md", async (_req, res) => {
  try {
    const md = await readFile(RESUME_MD, "utf8");
    res.type("text/markdown; charset=utf-8").send(md);
  } catch (err) {
    res.status(500).json({ error: `Cannot read resume.md: ${err.message}` });
  }
});

app.get("/api/resume.pdf", async (_req, res) => {
  try {
    const md = await readFile(RESUME_MD, "utf8");
    const photo = await findPhoto();
    const pdf = await buildResumePdf({
      md,
      fontsDir: FONTS,
      photoPath: photo?.path || null,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="Nazarov-Alexey-DevOps.pdf"'
    );
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.send(pdf);
  } catch (err) {
    console.error("[resume.pdf]", err);
    return res.status(500).json({ error: `Cannot build PDF: ${err.message}` });
  }
});

app.get("/api/photo", async (_req, res) => {
  try {
    const photo = await findPhoto();
    if (!photo) {
      return res.status(404).json({
        error: "Фото не найдено. Положите content/photo.jpg (или .png/.webp)",
      });
    }
    res.setHeader("Content-Type", photo.mime);
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.sendFile(photo.path);
  } catch (err) {
    return res.status(500).json({ error: `Cannot read photo: ${err.message}` });
  }
});

app.get("/api/photo/meta", async (_req, res) => {
  const photo = await findPhoto();
  res.json({
    ok: Boolean(photo),
    file: photo ? path.basename(photo.path) : null,
  });
});

app.post("/api/match", upload.single("pdf"), async (req, res) => {
  const started = Date.now();
  const wantsStream = String(req.headers.accept || "").includes("text/event-stream");
  const sse = wantsStream ? startSse(res) : null;

  const fail = (payload, httpStatus) => {
    const body = {
      model: LLM_MODEL,
      provider: LLM_PROVIDER,
      elapsedMs: Date.now() - started,
      ...payload,
    };
    if (sse) {
      sse.send("error", body);
      sse.end();
    } else {
      res.status(httpStatus).json(body);
    }
  };

  try {
    // honeypot: боты заполняют скрытое поле, люди его не видят
    if (String(req.body?.company || "").trim()) {
      return fail({ error: "Запрос отклонён", code: "honeypot" }, 400);
    }

    const vacancy = await resolveVacancy(req);
    if (!vacancy.trim()) {
      return fail({ error: "Пустая вакансия: нужен text, url или pdf", code: "vacancy_empty" }, 400);
    }
    if (vacancy.length > MAX_VACANCY_CHARS) {
      return fail({
        error: `Вакансия слишком длинная (${vacancy.length} > ${MAX_VACANCY_CHARS} символов)`,
        code: "vacancy_too_long",
      }, 400);
    }

    const key = cacheKey(vacancy);
    const cached = getCached(key);
    if (cached) {
      const payload = { ...cached, cached: true, elapsedMs: Date.now() - started };
      if (sse) {
        sse.send("result", payload);
        sse.end();
      } else {
        res.json(payload);
      }
      return;
    }

    const rl = checkRateLimit(req.ip || req.socket.remoteAddress || "unknown");
    if (!rl.ok) {
      return fail({
        error: "Слишком много запросов на сравнение",
        code: "rate_limit",
        hint: `Лимит ${RATE_LIMIT_MAX} запросов в час с одного адреса. Повторите через ~${Math.ceil(rl.retryAfterSec / 60)} мин.`,
        retryAfterSec: rl.retryAfterSec,
      }, 429);
    }

    sse?.send("status", { stage: "prepare", message: "Читаю резюме и промпт…" });

    const resume = await readFile(RESUME_MD, "utf8");
    const promptTpl = await readFile(PROMPT_MD, "utf8");
    const message = [
      promptTpl.trim(),
      "",
      "===== РЕЗЮМЕ =====",
      resume.trim(),
      "",
      "===== ВАКАНСИЯ =====",
      vacancy.trim(),
    ].join("\n");

    sse?.send("status", { stage: "llm", message: "Запрос к модели…" });

    const raw = sse
      ? await runLlmStream(message, (_delta, total) => sse.send("delta", { chars: total }))
      : await runLlm(message);

    const parsed = extractJson(raw);
    parsed.model = LLM_MODEL;
    parsed.provider = LLM_PROVIDER;
    parsed.elapsedMs = Date.now() - started;
    parsed.vacancyChars = vacancy.length;
    setCached(key, parsed);

    if (sse) {
      sse.send("result", parsed);
      sse.end();
    } else {
      res.json(parsed);
    }
    return;
  } catch (err) {
    console.error("[match]", err);
    const classified = classifyMatchError(err);
    return fail(
      {
        error: classified.error,
        code: classified.code,
        hint: classified.hint,
        detail: classified.detail || undefined,
      },
      classified.status
    );
  }
});

// SPA-like fallback (Express 5 path syntax)
app.get("/{*path}", (_req, res) => {
  res.sendFile(path.join(PUBLIC, "index.html"));
});

async function findPhoto() {
  for (const name of PHOTO_CANDIDATES) {
    const full = path.join(CONTENT, name);
    try {
      await access(full, fsConstants.R_OK);
      const ext = path.extname(name).toLowerCase();
      return { path: full, mime: PHOTO_MIME[ext] || "application/octet-stream" };
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function resolveVacancy(req) {
  if (req.file) {
    const parser = new PDFParse({ data: req.file.buffer });
    try {
      const out = await parser.getText();
      return String(out?.text || "").trim();
    } finally {
      await parser.destroy().catch(() => {});
    }
  }

  const body = req.body || {};
  if (body.url) return fetchUrlText(String(body.url).trim());
  if (body.text) return String(body.text);
  return "";
}

async function fetchUrlText(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Некорректный URL");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Разрешены только http/https");
  }

  const host = parsed.hostname.toLowerCase();
  const isHh = /(^|\.)hh\.(ru|kz|uz|by)$/i.test(host) || host.includes("headhunter");

  // hh.ru / многие ATS режут бот-UA → 423/403/406
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
    "Cache-Control": "no-cache",
    "Upgrade-Insecure-Requests": "1",
  };

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 25_000);
  try {
    if (isHh) {
      const fromApi = await fetchHhVacancyApi(parsed, headers, ctrl.signal);
      if (fromApi) return fromApi;
    }

    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers,
    });
    if (!res.ok) {
      if ([401, 403, 406, 423, 429, 503].includes(res.status)) {
        throw new Error(
          `vacancy_url_blocked: сайт вакансии ответил HTTP ${res.status} (anti-bot). Вставьте текст вакансии вручную`
        );
      }
      throw new Error(`Не удалось скачать URL: HTTP ${res.status}`);
    }
    const ctype = res.headers.get("content-type") || "";
    const buf = Buffer.from(await res.arrayBuffer());

    if (ctype.includes("pdf") || url.toLowerCase().endsWith(".pdf")) {
      const parser = new PDFParse({ data: buf });
      try {
        const out = await parser.getText();
        return String(out?.text || "").trim();
      } finally {
        await parser.destroy().catch(() => {});
      }
    }

    const html = buf.toString("utf8");
    const extracted = extractVacancyHtml(html, { preferJobPosting: isHh });
    if (!extracted || extracted.length < 80) {
      throw new Error(
        "vacancy_url_empty: не удалось извлечь текст вакансии со страницы. Вставьте текст вручную (вкладка «Текст»)"
      );
    }
    return extracted;
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error("vacancy_url_blocked: таймаут загрузки страницы вакансии. Вставьте текст вручную");
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}

async function fetchHhVacancyApi(parsed, baseHeaders, signal) {
  const m = parsed.pathname.match(/\/vacancy\/(\d+)/i);
  if (!m) return null;
  const id = m[1];
  try {
    const res = await fetch(`https://api.hh.ru/vacancies/${id}`, {
      signal,
      headers: {
        ...baseHeaders,
        Accept: "application/json",
        "HH-User-Agent": "ResumeMatch/1.0 (sysadm1989@gmail.com)",
      },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const parts = [];
    if (data.name) parts.push(`Вакансия: ${data.name}`);
    if (data.employer?.name) parts.push(`Компания: ${data.employer.name}`);
    if (data.area?.name) parts.push(`Город: ${data.area.name}`);
    if (data.experience?.name) parts.push(`Опыт: ${data.experience.name}`);
    if (data.schedule?.name) parts.push(`График: ${data.schedule.name}`);
    if (Array.isArray(data.key_skills) && data.key_skills.length) {
      parts.push(`Навыки: ${data.key_skills.map((s) => s.name).filter(Boolean).join(", ")}`);
    }
    if (data.description) parts.push(htmlToText(String(data.description)));
    const text = parts.join("\n").trim();
    return text.length >= 80 ? text : null;
  } catch {
    return null;
  }
}

function extractVacancyHtml(html, opts = {}) {
  if (opts.preferJobPosting) {
    const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    for (const block of blocks) {
      try {
        const raw = block[1].trim();
        const data = JSON.parse(raw);
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          const graph = item["@graph"] || [item];
          for (const node of graph) {
            if (!node || typeof node !== "object") continue;
            const type = String(node["@type"] || "");
            if (!/JobPosting/i.test(type)) continue;
            const parts = [];
            if (node.title) parts.push(`Вакансия: ${node.title}`);
            if (node.hiringOrganization?.name) parts.push(`Компания: ${node.hiringOrganization.name}`);
            if (node.jobLocation?.address?.addressLocality) {
              parts.push(`Город: ${node.jobLocation.address.addressLocality}`);
            }
            if (node.description) parts.push(htmlToText(String(node.description)));
            const text = parts.join("\n").trim();
            if (text.length >= 80) return text;
          }
        }
      } catch {
        // next block
      }
    }

    const qa = html.match(/data-qa=["']vacancy-description["'][^>]*>([\s\S]*?)<\/div>/i);
    if (qa?.[1]) {
      const text = htmlToText(qa[1]);
      if (text.length >= 80) return text;
    }
  }
  return htmlToText(html);
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|h1|h2|h3|h4|li|br|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function probeLlm() {
  if (isPlaceholderKey(LLM_API_KEY)) {
    return Promise.resolve({
      ok: false,
      error: `${LLM_KEY_ENV} не задан или это заглушка из .env.example`,
    });
  }
  return Promise.resolve({ ok: true });
}

function isPlaceholderKey(key) {
  return (
    !key || key.includes("xxxxxxxx") || /^(hf_|sk-)x+$/i.test(key)
  );
}

function classifyMatchError(err) {
  const raw = err?.message || String(err);
  const lower = raw.toLowerCase();

  if (/vacancy_url_blocked|anti-bot|http (401|403|423|429|503)/i.test(raw)) {
    return {
      status: 422,
      code: "vacancy_url_blocked",
      error: "Не удалось скачать вакансию по ссылке",
      hint: "hh.ru и похожие сайты часто блокируют автоматическую загрузку. Откройте вакансию, скопируйте текст и вставьте во вкладку «Текст»",
      detail: raw,
    };
  }

  if (/vacancy_url_empty|не удалось извлечь текст/i.test(raw)) {
    return {
      status: 422,
      code: "vacancy_url_empty",
      error: "По ссылке не удалось прочитать текст вакансии",
      hint: "Вставьте описание вакансии вручную во вкладку «Текст»",
      detail: raw,
    };
  }

  if (/некорректный url|разрешены только http/i.test(raw)) {
    return {
      status: 400,
      code: "vacancy_url_invalid",
      error: "Некорректная ссылка на вакансию",
      hint: "Укажите полный URL вида https://…",
      detail: raw,
    };
  }

  if (/timeout|aborted/i.test(raw)) {
    return {
      status: 504,
      code: "llm_timeout",
      error: "Модель не ответила вовремя",
      hint: `Увеличьте LLM_TIMEOUT_MS или смените LLM_MODEL (сейчас ${LLM_MODEL})`,
      detail: raw,
    };
  }

  if (/api_key|hf_token|заглушка|не задан/i.test(raw)) {
    return {
      status: 503,
      code: "llm_auth",
      error: `Нет API-ключа ${LLM_LABEL}`,
      hint: LLM_KEY_HINT,
      detail: raw,
    };
  }

  if (/401|403|unauthorized|invalid.*(token|key)/i.test(lower)) {
    return {
      status: 503,
      code: "llm_auth",
      error: `API-ключ ${LLM_LABEL} отклонён`,
      hint:
        LLM_PROVIDER === "huggingface"
          ? "Проверьте HF_TOKEN и право Make calls to Inference Providers"
          : "Проверьте LLM_API_KEY (Kimi Code Console)",
      detail: raw,
    };
  }

  if (/404|model.*(not found|unavailable)|does not exist/i.test(lower)) {
    return {
      status: 503,
      code: "llm_model",
      error: `Модель недоступна: ${LLM_MODEL}`,
      hint: "Смените LLM_MODEL в .env",
      detail: raw,
    };
  }

  if (/429|rate limit|quota|payment|credits|balance|insufficient/i.test(lower)) {
    return {
      status: 429,
      code: "llm_quota",
      error: `Лимит ${LLM_LABEL} исчерпан`,
      hint:
        LLM_PROVIDER === "huggingface"
          ? "Подождите или смените модель / тариф HF"
          : "Подождите обновления квоты membership или смените LLM_MODEL",
      detail: raw,
    };
  }

  if (/пустой ответ/i.test(raw)) {
    return {
      status: 502,
      code: "llm_empty",
      error: "Модель вернула пустой ответ",
      hint: "Повторите запрос или смените LLM_MODEL",
      detail: raw,
    };
  }

  if (/не удалось разобрать json/i.test(raw)) {
    return {
      status: 502,
      code: "llm_bad_json",
      error: "Модель ответила не в JSON",
      hint: "Повторите сравнение. При частых сбоях смените модель",
      detail: raw,
    };
  }

  if (/huggingface|hf api|router\.huggingface|moonshot|kimi/i.test(raw)) {
    return {
      status: 502,
      code: "llm_failed",
      error: `${LLM_LABEL} API не выполнил сравнение`,
      hint: "Смотрите docker compose logs -f resume",
      detail: raw,
    };
  }

  return {
    status: 500,
    code: "match_failed",
    error: raw.slice(0, 400),
    hint: "Ошибка на сервере match. Проверьте логи сервиса",
    detail: raw,
  };
}

async function runLlm(message) {
  if (isPlaceholderKey(LLM_API_KEY)) {
    throw new Error(`${LLM_KEY_ENV} не задан`);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);

  try {
    const res = await fetch(`${LLM_API_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        temperature: LLM_TEMPERATURE,
        max_tokens: 4096,
        messages: [
          {
            role: "system",
            content:
              "Ты отвечаешь только одним валидным JSON-объектом. Без markdown, без пояснений до/после JSON.",
          },
          { role: "user", content: message },
        ],
      }),
      signal: ctrl.signal,
    });

    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`LLM API HTTP ${res.status}: ${text.slice(0, 400)}`);
    }

    if (!res.ok) {
      const msg =
        data?.error?.message ||
        data?.error ||
        data?.message ||
        text.slice(0, 400);
      throw new Error(`LLM API HTTP ${res.status}: ${msg}`);
    }

    const content = data?.choices?.[0]?.message?.content;
    if (content == null || String(content).trim() === "") {
      throw new Error("Модель вернула пустой ответ");
    }
    return String(content);
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`LLM timeout after ${LLM_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function runLlmStream(message, onDelta) {
  if (isPlaceholderKey(LLM_API_KEY)) {
    throw new Error(`${LLM_KEY_ENV} не задан`);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);

  try {
    const res = await fetch(`${LLM_API_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${LLM_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        temperature: LLM_TEMPERATURE,
        max_tokens: 4096,
        stream: true,
        messages: [
          {
            role: "system",
            content:
              "Ты отвечаешь только одним валидным JSON-объектом. Без markdown, без пояснений до/после JSON.",
          },
          { role: "user", content: message },
        ],
      }),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      let msg = text.slice(0, 400);
      try {
        const data = JSON.parse(text);
        msg = data?.error?.message || data?.error || data?.message || msg;
      } catch {
        // оставляем сырой текст
      }
      throw new Error(`LLM API HTTP ${res.status}: ${msg}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let content = "";
    let finished = false;

    while (!finished) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const data = t.slice(5).trim();
        if (data === "[DONE]") {
          finished = true;
          break;
        }
        try {
          const json = JSON.parse(data);
          const delta = json?.choices?.[0]?.delta?.content;
          if (delta) {
            content += delta;
            onDelta(delta, content.length);
          }
          if (json?.choices?.[0]?.finish_reason === "stop") finished = true;
        } catch {
          // частичная строка — пропускаем
        }
      }
    }

    if (!content.trim()) throw new Error("Модель вернула пустой ответ");
    return content;
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`LLM timeout after ${LLM_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(blob) {
  const text = String(blob || "").trim();
  if (!text) throw new Error("Модель вернула пустой ответ");

  const fenced = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const candidates = [
    fenced,
    text,
    ...((text.match(/\{[\s\S]*\}/g) || []).sort((a, b) => b.length - a.length)),
  ];

  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      // next
    }
  }

  throw new Error(`Не удалось разобрать JSON от модели. Фрагмент: ${text.slice(0, 400)}`);
}

app.listen(PORT, HOST, () => {
  console.log(`[resume] http://${HOST}:${PORT}`);
  console.log(`[resume] provider=${LLM_PROVIDER} model=${LLM_MODEL} base=${LLM_API_BASE}`);
  console.log(`[resume] source=${RESUME_MD}`);
});
