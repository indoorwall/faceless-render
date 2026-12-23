// Faceless Studio — worker del pipeline
// Autenticación propia: cabecera x-cron-secret (pg_cron) o JWT de un miembro (web).
import { createClient } from "npm:@supabase/supabase-js@2";
import { jsonrepair } from "npm:jsonrepair@3.13.1";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
// Motor B (retos): el mismo código que usan la web y el servidor de montaje
import { timeline as retosTimeline, validateProject, mergeConfig as retosConfig, hashStr, buildProject, makeChallenge, projectStrings, QUIZ_TOPICS, CATEGORY_ORDER as RETOS_CLASSIC, SOUNDS as RETOS_SOUNDS, MUSIC as RETOS_MUSIC } from "../../../web/retos/engine.js";
import { WORLD } from "../../../web/retos/world.js";
import { validateFormat, makeNumero, makePiano, SONGS as PIANO_SONGS } from "../../../web/retos/formats.js";
const WORLD_MECH = new Set(Object.keys(WORLD));
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SELF_URL = `${SB_URL}/functions/v1/worker`;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const MODEL_SCRIPT = "claude-opus-5-5";
const MODEL_FAST = "claude-sonnet-5-5";
const MODEL_CHEAP = "claude-haiku-5-5";
const MUSIC_MODEL = "music_v2_5";
const SFX_MODEL = "eleven_text_to_sound_v3";
const MUSIC_LIBRARY = 8;
// Efectos de sonido: un catálogo fijo que se genera una sola vez por canal y se reutiliza siempre
const SFX_LIB: Record<string, string> = {
  whoosh: "deep cinematic whoosh transition",
  boom: "low cinematic impact boom with long reverb tail",
  riser: "short tense cinematic riser building suspense",
  hit: "sharp dramatic orchestral hit stinger",
  paper: "old paper document unfolding",
  typewriter: "vintage typewriter keys clacking",
  radio: "old military radio static and beeps",
  heartbeat: "slow deep heartbeat pulse",
  crowd: "distant crowd murmur",
  explosion: "distant muffled explosion rumble",
};
const sfxKey = (p: string) => { const t = String(p ?? "").toLowerCase(); return Object.keys(SFX_LIB).find((k) => t.includes(k)) ?? (/impact|thud|slam/.test(t) ? "boom" : /tension|suspense|rise/.test(t) ? "riser" : /map|letter|document/.test(t) ? "paper" : /static|morse|signal/.test(t) ? "radio" : "whoosh"); };
let KEYS: Record<string, string> = {};
// Errores ya cometidos convertidos en reglas para todos los canales (app_config.global_rules)
let GLOBAL_RULES = "";
let CRON_SECRET = "";

class UserError extends Error {}
// La petición va por la API de lotes (mitad de precio) y aún no tiene respuesta: el trabajo vuelve a la cola
class Pending extends Error {}
// Presupuesto diario (app_config.daily_cap_eur) agotado: el trabajo espera a mañana
class OverBudget extends Error {}
// Cuota diaria de la API de YouTube agotada: la subida espera al día siguiente (medianoche del Pacífico)
class QuotaWait extends Error {}
// Canal del trabajo en curso: cada gasto se apunta también a su canal (tope propio en channels.daily_budget_eur)
let CUR_CH: string | null = null;
async function reserve(k: string, n: number) {
  if (!n) return;
  const { data, error } = await sb.rpc("reserve_spend", { p_key: k, p_n: n, p_channel: CUR_CH });
  if (error) throw new Error(`Presupuesto: ${error.message}`);
  if (data !== true) throw new OverBudget(k);
}
// Si la llamada falla, se devuelve lo reservado (no se ha gastado)
async function unreserve(k: string, n: number) {
  if (n) await sb.rpc("record_spend", { p_key: k, p_n: -n, p_channel: CUR_CH });
}
// Claude: antes de llamar se comprueba que queda margen; al recibir la respuesta se apunta lo gastado
async function claudeGuard(model: string) {
  const { data, error } = await sb.rpc("budget_left", { p_channel: CUR_CH });
  if (error) throw new Error(`Presupuesto: ${error.message}`);
  if (Number(data ?? 0) < (model.includes("opus") ? 0.3 : 0.05)) throw new OverBudget("claude");
}
// deno-lint-ignore no-explicit-any
async function claudeSpent(model: string, d: any, batch = false) {
  const tier = model.includes("opus") ? "opus" : model.includes("haiku") ? "haiku" : "sonnet";
  const f = batch ? 0.5 : 1;
  await sb.rpc("record_spend", { p_key: `${tier}_in`, p_n: (d?.usage?.input_tokens ?? 0) * f, p_channel: CUR_CH });
  await sb.rpc("record_spend", { p_key: `${tier}_out`, p_n: (d?.usage?.output_tokens ?? 0) * f, p_channel: CUR_CH });
  const ws = d?.usage?.server_tool_use?.web_search_requests ?? 0;
  if (ws) await sb.rpc("record_spend", { p_key: "web_searches", p_n: ws, p_channel: CUR_CH });
}
// Llamada directa a Claude que respeta el tope: reserva antes lo que puede costar y luego apunta lo real
const CL_PRICE: Record<string, [number, number]> = { opus: [0.0000037, 0.0000186], sonnet: [0.00000186, 0.0000093], haiku: [0.000000093, 0.000000465] };
// deno-lint-ignore no-explicit-any
async function claudeCall(body: any, headers: Record<string, string> = AH()) {
  const model = String(body.model);
  await claudeGuard(model);
  const tier = model.includes("opus") ? "opus" : model.includes("haiku") ? "haiku" : "sonnet";
  const inEst = JSON.stringify(body.messages ?? "").length / 3.5 + String(body.system ?? "").length / 3.5;
  const hold = Math.round((inEst * CL_PRICE[tier][0] + Math.min(Number(body.max_tokens ?? 8000), 8000) * CL_PRICE[tier][1]) * 1000) / 1000;
  if (hold > 0.001) await reserve("hold_eur", hold);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`Claude ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = await r.json();
    await claudeSpent(model, d);
    return d;
  } finally { if (hold > 0.001) await unreserve("hold_eur", hold); }
}
// El presupuesto del día se libera por tramos de 6 h (00:00, 06:00, 12:00 y 18:00, hora de Madrid):
// sin presupuesto, el trabajo espera al siguiente tramo (5 min después de que empiece)
function nextBudgetSlot() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const sec = Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second);
  const next = (Math.floor(sec / 21600) + 1) * 21600;
  return { at: new Date(Date.now() + (next - sec + 300) * 1000).toISOString(), hour: (next / 3600) % 24 };
}
function key(name: string) {
  const v = KEYS[name];
  if (!v) throw new UserError(`Falta la clave ${name}. Añádela en Ajustes.`);
  return v;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const { data: cfg } = await sb.from("app_config").select("value").eq("key", "cron_secret").single();
  CRON_SECRET = cfg?.value ?? "";
  let ok = false;
  const cs = req.headers.get("x-cron-secret");
  if (cs) ok = cs === CRON_SECRET && CRON_SECRET.length > 0;
  else {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (token) {
      const { data } = await sb.auth.getUser(token);
      if (data?.user) {
        const { data: m } = await sb.from("members").select("user_id").eq("user_id", data.user.id).maybeSingle();
        ok = !!m;
      }
    }
  }
  if (!ok) return json({ error: "unauthorized" }, 401);
  EdgeRuntime.waitUntil(runLoop());
  return json({ ok: true }, 202);
});

async function runLoop() {
  const t0 = Date.now();
  const { data: k } = await sb.rpc("get_api_keys");
  KEYS = (k ?? {}) as Record<string, string>;
  const { data: gr } = await sb.from("app_config").select("value").eq("key", "global_rules").maybeSingle();
  GLOBAL_RULES = String(gr?.value ?? "");
  let processed = 0; let budgetLogged = false;
  while (Date.now() - t0 < 60_000) {
    const { data: job } = await sb.rpc("claim_job");
    if (!job || !job.id) break;
    processed++;
    try {
      CUR_CH = job.channel_id ?? null;
      if (!CUR_CH && job.video_id) { const { data: vv } = await sb.from("videos").select("channel_id").eq("id", job.video_id).maybeSingle(); CUR_CH = vv?.channel_id ?? null; }
      await runStep(job);
      await sb.from("jobs").update({ status: "done", error: null }).eq("id", job.id);
    } catch (e) {
      if (e instanceof OverBudget) {
        const nb = nextBudgetSlot();
        const hh = `${String(nb.hour).padStart(2, "0")}:00`;
        await sb.from("jobs").update({ status: "queued", attempts: Math.max(0, job.attempts - 1), payload: job.payload, run_after: nb.at }).eq("id", job.id);
        if (job.video_id && MAIN_STEPS.has(job.step)) await sb.from("videos").update({ stage: `Esperando presupuesto (siguiente tramo a las ${hh})` }).eq("id", job.video_id);
        if (!budgetLogged) { budgetLogged = true; await log(job, `Presupuesto de este tramo agotado (${e.message}): ${job.step} y lo que venga detrás siguen a las ${hh}`, "warn"); }
        continue;
      }
      if (e instanceof QuotaWait) {
        const pt = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" })); const ms = ((24 - pt.getHours()) * 60 - pt.getMinutes() + 10) * 60000;
        await sb.from("jobs").update({ status: "queued", attempts: Math.max(0, job.attempts - 1), run_after: new Date(Date.now() + ms).toISOString() }).eq("id", job.id);
        if (job.video_id && !["reschedule", "yt_retitle", "voice_test"].includes(job.step)) await sb.from("videos").update({ stage: "Esperando cuota de YouTube (se sube hacia las 9:10)" }).eq("id", job.video_id);
        await log(job, job.step === "reschedule" ? "Cuota diaria de YouTube agotada: el cambio de fecha se hará hacia las 9:10" : "Cuota diaria de YouTube agotada: la subida sigue mañana", "warn");
        continue;
      }
      if (e instanceof Pending) {
        await sb.from("jobs").update({ status: "queued", attempts: Math.max(0, job.attempts - 1), payload: job.payload, run_after: new Date(Date.now() + 90_000).toISOString() }).eq("id", job.id);
        continue;
      }
      const msg = e instanceof Error ? e.message : String(e);
      console.error(job.step, msg);
      const final = e instanceof UserError || job.attempts >= 3;
      if (final) {
        await sb.from("jobs").update({ status: "failed", error: msg }).eq("id", job.id);
        // El análisis y las miniaturas son opcionales: si fallan, el vídeo sigue su curso
        if (job.step === "analyze" && job.video_id) await sb.from("videos").update({ analysis: { status: "failed", error: msg } }).eq("id", job.video_id);
        else if (job.video_id && !["thumbs", "learn", "compare", "audio_asset", "reschedule", "yt_retitle", "voice_test"].includes(job.step)) await sb.from("videos").update({ status: "failed", error: `${job.step}: ${msg}` }).eq("id", job.video_id);
        await log(job, `Error en ${job.step}: ${msg}`, "error");
        const prov = creditProvider(msg);
        if (prov) await notify(`saldo:${prov}`, `⚠️ Sin saldo en ${prov}`, `<p><b>${esc2(prov)}</b> se ha quedado sin saldo y la producción se ha parado.</p><p>Error: <i>${esc2(msg.slice(0, 200))}</i></p><p>Recárgalo y los vídeos seguirán solos.</p>`, 6);
        else if (job.video_id && !["thumbs", "learn", "compare", "audio_asset", "analyze", "repackage", "reschedule", "yt_retitle", "voice_test"].includes(job.step)) {
          const { data: vv } = await sb.from("videos").select("title,idea_title,channel:channels(name)").eq("id", job.video_id).maybeSingle();
          await notify(`fallo:${job.video_id}`, `❌ Un vídeo ha fallado: ${String(vv?.title ?? vv?.idea_title ?? "").slice(0, 60)}`, `<p>El vídeo <b>${esc2(vv?.title ?? vv?.idea_title)}</b> (${esc2((vv?.channel as { name?: string } | null)?.name)}) ha fallado en el paso <b>${esc2(job.step)}</b>.</p><p>Error: <i>${esc2(msg.slice(0, 300))}</i></p><p>En la app puedes pulsar «Reintentar».</p>`, 48);
        }
      } else {
        await sb.from("jobs").update({ status: "queued", error: msg, payload: { ...(job.payload ?? {}), batches: null }, run_after: new Date(Date.now() + 90_000 * job.attempts).toISOString() }).eq("id", job.id);
      }
    }
  }
  if (processed > 0) {
    const { count } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("status", "queued").lte("run_after", new Date().toISOString());
    if ((count ?? 0) > 0) await fetch(SELF_URL, { method: "POST", headers: { "x-cron-secret": CRON_SECRET, "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  }
}

// deno-lint-ignore no-explicit-any
type Job = any;
// ---------- Avisos por email (Resend): falta de saldo, vídeos con error o parados y aprobaciones urgentes ----------
// Cada aviso tiene una clave: el mismo aviso no se repite antes de `hours` horas
async function notify(key: string, subject: string, body: string, hours = 12): Promise<string> {
  if (!KEYS["RESEND_API_KEY"] || !KEYS["ALERT_EMAIL"]) return "sin clave de Resend o sin email";
  try {
    const { data: last } = await sb.from("alerts_sent").select("at").eq("key", key).maybeSingle();
    if (last?.at && Date.now() - new Date(last.at).getTime() < hours * 3600e3) return "ya avisado";
    const app = "https://faceless-studio-xzen.vercel.app";
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${KEYS["RESEND_API_KEY"]}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "Faceless Studio <onboarding@resend.dev>", to: [KEYS["ALERT_EMAIL"]], subject, html: `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5">${body}<p style="margin-top:18px"><a href="${app}" style="background:#111;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Abrir la app</a></p></div>` }) });
    if (r.ok) { await sb.from("alerts_sent").upsert({ key, at: new Date().toISOString() }); return "enviado"; }
    const t = `Resend ${r.status}: ${(await r.text()).slice(0, 200)}`; console.error(t); return t;
  } catch (e) { console.error("notify", (e as Error).message); return (e as Error).message; }
}
const esc2 = (x: unknown) => String(x ?? "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" } as Record<string, string>)[c]);
// Qué proveedor se ha quedado sin saldo (por el texto del error)
function creditProvider(msg: string) {
  if (!/sin crédito|sin cr[eé]dito|locked|no credits|insufficient_quota|billing|exceeded your current quota|credit balance|quota_exceeded|payment/i.test(msg)) return null;
  return /openai/i.test(msg) ? "OpenAI (imágenes)" : /fal\\.ai|flux/i.test(msg) ? "fal.ai (imágenes FLUX)" : /eleven|voz|música|efecto/i.test(msg) ? "ElevenLabs (voz y música)" : /claude|anthropic/i.test(msg) ? "Anthropic (Claude)" : "un proveedor";
}

// Pasos que hacen avanzar el vídeo: solo estos cambian su estado al quedarse sin presupuesto.
const MAIN_STEPS = new Set(["script", "revise", "voice", "audio", "visuals", "fix_visuals", "visual_check", "render", "render_check", "publish", "direct", "dub", "clips"]);

async function runStep(job: Job) {
  switch (job.step) {
    case "ideas": return stepIdeas(job);
    case "proposals": return stepProposals(job);
    case "guide": return stepGuide(job);
    case "script": return stepScript(job);
    case "revise": return stepRevise(job);
    case "voice": return stepVoice(job);
    case "audio": return stepAudio(job);
    case "visuals": return stepVisuals(job);
    case "fix_visuals": return stepFixVisuals(job);
    case "render": return stepRender(job);
    case "render_check": return stepRenderCheck(job);
    case "publish": return stepPublish(job);
    case "direct": return stepDirect(job);
    case "analyze": return stepAnalyze(job);
    case "thumbs": return stepThumbs(job);
    case "refill_ideas": return stepRefillIdeas(job);
    case "learn": return stepLearn(job);
    case "metrics": return stepMetrics(job);
    case "compare": return stepCompare(job);
    case "analytics": return stepAnalytics(job);
    case "retos_assets": return stepRetosAssets(job);
    case "audio_asset": return stepAudioAsset(job);
    case "retos_generate": return stepRetosGenerate(job);
    case "quiz_refill": return stepQuizRefill(job);
    case "budget": return stepBudget(job);
    case "planner": return stepPlanner(job);
    case "money": return stepMoney(job);
    case "audience": return stepAudience(job);
    case "top_videos": return stepTopVideos(job);
    case "voice_search": return stepVoiceSearch(job);
    case "packaging_study": return stepPackagingStudy(job);
    case "repackage": return stepRepackage(job);
    case "voice_pick": return stepVoicePick(job);
    case "research": return stepResearch(job);
    case "advise": return stepAdvise(job);
    case "daily_report": return stepDailyReport(job);
    case "trends": return stepTrends(job);
    case "sequels": return stepSequels(job);
    case "playlists": return stepPlaylists(job);
    case "watchdog": return stepWatchdog(job);
    case "comments": return stepComments(job);
    case "compile": return stepCompile(job);
    case "reschedule": return stepReschedule(job);
    case "yt_retitle": return stepRetitle(job);
    case "voice_test": return stepVoiceTest(job);
    case "yt_check": return stepYtCheck(job);
    case "visual_check": return stepVisualCheck(job);
    case "voice_design": return stepVoiceDesign(job);
    case "explore": return stepExplore(job);
    case "explore_search": return stepExploreSearch(job);
    case "explore_adapt": return stepExploreAdapt(job);
    case "explore_refresh": return stepExploreRefresh(job);
    case "bench": return stepBench(job);
    case "style_test": return stepStyleTest(job);
    case "studio": return stepStudio(job);
    // Calibración: solo puntúa con el crítico el guion de un vídeo (no cambia nada)
    case "critic_test": { const v = await getVideo(job.video_id); const c = await criticScore(v, v.channel, v.script ?? {}, v.channel.format === "short"); await log(job, `Calibración del crítico: «${v.title}» → ${c.score}/10 · ${c.issues.slice(0, 3).join(" | ").slice(0, 600)}`); return; }
    case "notify_test": { const res = await notify(`test:${Date.now()}`, "✅ Prueba: los avisos funcionan", "<p>Este es el aviso de prueba de Faceless Studio. A partir de ahora te escribiré aquí si falta saldo, un vídeo falla o se queda parado, o hay un vídeo de actualidad para aprobar.</p>", 0); await log(job, `Aviso de prueba por email: ${res}`, res === "enviado" ? "info" : "warn"); return; }
    case "dub": return stepDub(job);
    case "clips": return stepClips(job);
    default: throw new UserError(`Paso desconocido: ${job.step}`);
  }
}

// ---------- utilidades ----------
async function log(job: Job, message: string, level = "info") {
  await sb.from("activity").insert({ video_id: job.video_id ?? null, channel_id: job.channel_id ?? null, message, level });
}
async function enqueue(step: string, o: { video_id?: string; channel_id?: string; payload?: unknown; delaySec?: number }) {
  await sb.from("jobs").insert({ step, video_id: o.video_id ?? null, channel_id: o.channel_id ?? null, payload: o.payload ?? {}, run_after: new Date(Date.now() + (o.delaySec ?? 0) * 1000).toISOString() });
}
async function getVideo(id: string) {
  const { data, error } = await sb.from("videos").select("*, channel:channels(*)").eq("id", id).single();
  if (error || !data) throw new UserError("Vídeo no encontrado");
  // Cada vídeo puede tener su propio formato (Short o largo) dentro del mismo canal
  const fmt = data.format ?? data.channel?.format ?? "long";
  data.channel = { ...data.channel, format: fmt, target_minutes: Number(data.target_minutes ?? (fmt === "long" ? (data.channel?.format === "long" ? data.channel?.target_minutes : data.channel?.long_minutes ?? 8) : data.channel?.target_minutes ?? 1)) };
  return data;
}
async function upload(path: string, bytes: Uint8Array, contentType: string) {
  const { error } = await sb.storage.from("media").upload(path, bytes, { contentType, upsert: true });
  if (error) throw new Error(`Storage: ${error.message}`);
  return sb.storage.from("media").getPublicUrl(path).data.publicUrl + `?v=${Date.now()}`;
}
// Decodificación rápida: la versión anterior agotaba el tiempo de CPU de la función con las imágenes grandes
const B64 = new Uint8Array(128); for (let i = 0; i < 64; i++) B64["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(i)] = i;
function b64ToBytes(b64: string) {
  const n = b64.length, pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((n * 3) / 4 - pad);
  let o = 0;
  for (let i = 0; i < n; i += 4) {
    const x = (B64[b64.charCodeAt(i)] << 18) | (B64[b64.charCodeAt(i + 1)] << 12) | (B64[b64.charCodeAt(i + 2)] << 6) | B64[b64.charCodeAt(i + 3)];
    out[o++] = x >> 16; if (o < out.length) out[o++] = (x >> 8) & 255; if (o < out.length) out[o++] = x & 255;
  }
  return out;
}
// deno-lint-ignore no-explicit-any
function parseJson<T = any>(text: string): T {
  const tag = text.match(/<json>([\s\S]*?)<\/json>/);
  let s = tag ? tag[1] : text;
  s = s.replace(/```json|```/g, "");
  const a = Math.min(...[s.indexOf("{"), s.indexOf("[")].filter((i) => i >= 0));
  const b = Math.max(s.lastIndexOf("}"), s.lastIndexOf("]"));
  if (!isFinite(a) || b < a) throw new Error("La IA no devolvió JSON válido");
  const raw = s.slice(a, b + 1);
  // A veces el modelo deja una comilla sin escapar o una coma de más: se repara antes de rendirse
  try { return JSON.parse(raw); } catch (_) { return JSON.parse(jsonrepair(raw)); }
}
function addUsage(u: Record<string, number>, k: string, n: number) { u[k] = (u[k] ?? 0) + n; return u; }
async function bumpUsage(videoId: string, patch: Record<string, number>, extra: Record<string, unknown> = {}) {
  const { data: fresh } = await sb.from("videos").select("usage").eq("id", videoId).single();
  const u = { ...(fresh?.usage ?? {}) };
  for (const [k, n] of Object.entries(patch)) addUsage(u, k, n);
  await sb.from("videos").update({ usage: u, ...extra }).eq("id", videoId);
}

// ---------- API de lotes de Claude: misma respuesta, mitad de precio, tarda minutos ----------
const AH = () => ({ "x-api-key": key("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" });
// deno-lint-ignore no-explicit-any
async function batched(job: Job, tag: string, body: any): Promise<any> {
  job.payload = job.payload ?? {};
  const st = job.payload.batches?.[tag];
  if (st?.message) return st.message;
  if (!st) {
    await claudeGuard(String(body.model));
    // Lo que costará el lote se aparta ya (si no, varios lotes a la vez se saltaban el tope al cobrarse al terminar)
    const hold = String(body.model).includes("opus") ? 0.3 : 0.1;
    await reserve("hold_eur", hold);
    job.payload = { ...(job.payload ?? {}), hold_eur: (Number(job.payload?.hold_eur ?? 0) + hold) };
    const r = await fetch("https://api.anthropic.com/v1/messages/batches", { method: "POST", headers: AH(), body: JSON.stringify({ requests: [{ custom_id: tag.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60), params: body }] }) });
    if (!r.ok) throw new Error(`Claude lotes ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = await r.json();
    job.payload.batches = { ...(job.payload.batches ?? {}), [tag]: { id: d.id, at: Date.now() } };
    await sb.from("jobs").update({ payload: job.payload }).eq("id", job.id);
    throw new Pending();
  }
  const r = await fetch(`https://api.anthropic.com/v1/messages/batches/${st.id}`, { headers: AH() });
  if (!r.ok) throw new Error(`Claude lotes ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const d = await r.json();
  if (d.processing_status !== "ended" || !d.results_url) throw new Pending();
  const rr = await fetch(d.results_url, { headers: AH() });
  if (!rr.ok) throw new Error(`Claude lotes resultados ${rr.status}`);
  const line = (await rr.text()).split("\n").map((l) => l.trim()).filter(Boolean)[0];
  const res = line ? JSON.parse(line).result : null;
  // Si el lote falla o caduca, se olvida para volver a pedirlo en el siguiente intento; si va bien, se guarda la respuesta
  if (res?.type !== "succeeded") {
    delete job.payload.batches[tag];
    if (Number(job.payload?.hold_eur ?? 0) > 0) { await unreserve("hold_eur", Number(job.payload.hold_eur)); job.payload.hold_eur = 0; }
    await sb.from("jobs").update({ payload: job.payload }).eq("id", job.id);
    throw new Error(`Claude lotes: ${res?.type ?? "sin resultado"} ${JSON.stringify(res?.error ?? "").slice(0, 200)}`);
  }
  await claudeSpent(String(body.model), res.message, true);
  if (Number(job.payload?.hold_eur ?? 0) > 0) { await unreserve("hold_eur", Number(job.payload.hold_eur)); job.payload.hold_eur = 0; }
  job.payload.batches[tag] = { ...st, message: res.message };
  await sb.from("jobs").update({ payload: job.payload }).eq("id", job.id);
  return res.message;
}

async function claude(model: string, system: string, user: string, opts: { search?: number; maxTokens?: number; batch?: { job: Job; tag: string }; stop?: string[] } = {}) {
  // deno-lint-ignore no-explicit-any
  const messages: any[] = [{ role: "user", content: user }];
  // deno-lint-ignore no-explicit-any
  const body: any = { model, max_tokens: opts.maxTokens ?? 8000, system, messages, ...(opts.stop ? { stop_sequences: opts.stop } : {}) };
  if (opts.search) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: opts.search }];
  let text = ""; let inTok = 0; let outTok = 0; let searches = 0; let stop = "";
  for (let i = 0; i < 4; i++) {
    // deno-lint-ignore no-explicit-any
    let d: any;
    if (opts.batch) d = await batched(opts.batch.job, `${opts.batch.tag}_${i}`, body);
    else {
      d = await claudeCall(body);
    }
    inTok += d.usage?.input_tokens ?? 0; outTok += d.usage?.output_tokens ?? 0; searches += d.usage?.server_tool_use?.web_search_requests ?? 0;
    // deno-lint-ignore no-explicit-any
    text += (d.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    stop = d.stop_reason ?? "";
    if (d.stop_reason === "pause_turn") { messages.push({ role: "assistant", content: d.content }); continue; }
    // Si se corta por el tope de tokens, se continúa desde donde iba (prefill) en vez de rehacer
    // el guion entero: antes esto lanzaba error y el trabajo se repetía hasta 3 veces (gastaba IA
    // y dejaba el vídeo sin hacer). El tope de palabras/validación se comprueba igual después.
    if (d.stop_reason === "max_tokens") {
      // deno-lint-ignore no-explicit-any
      const parcial = (d.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trimEnd();
      if (parcial) { messages.push({ role: "assistant", content: parcial }); continue; }
    }
    break;
  }
  return { text, inTok, outTok, searches, model, stop, batch: !!opts.batch };
}
// deno-lint-ignore no-explicit-any
const scriptWords = (sc: any) => (sc?.scenes ?? []).reduce((a: number, x: any) => a + String(x.narration ?? (x.shots ?? []).map((y: any) => y.line).join(" ")).split(/\s+/).filter(Boolean).length, 0);
// Consumo por modelo para calcular el coste real de cada vídeo
function usageOf(r: { inTok: number; outTok: number; searches?: number; model: string; batch?: boolean }) {
  const tier = r.model.includes("opus") ? "opus" : r.model.includes("haiku") ? "haiku" : "sonnet";
  // Los tokens por lotes se apuntan aparte porque cuestan la mitad
  const b = r.batch ? "_batch" : "";
  return { claude_in: r.inTok, claude_out: r.outTok, [`${tier}${b}_in`]: r.inTok, [`${tier}${b}_out`]: r.outTok, web_searches: r.searches ?? 0 };
}

// ---------- YouTube: investigación ----------
async function yt(path: string, params: Record<string, string>) {
  const u = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("key", KEYS["YOUTUBE_API_KEY"]);
  const r = await fetch(u);
  if (!r.ok) throw new Error(`YouTube ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
// Descarta vídeos en otro idioma: YouTube no filtra por idioma, solo da preferencia
// deno-lint-ignore no-explicit-any
function langOk(sn: any, lang: string) {
  const l = String(sn?.defaultAudioLanguage || sn?.defaultLanguage || "").toLowerCase();
  if (l) return l.startsWith(lang);
  const t = ` ${String(sn?.title ?? "").toLowerCase()} `;
  const count = (re: RegExp) => (t.match(re) ?? []).length;
  const es = count(/[ñ¿¡]|\b(el|los|las|del|que|por|qué|cómo|cuánto|para|una|esto|así|y)\b/g);
  const pt = count(/[ãõ]|ção\b|ções\b|\b(você|não|são|isso|então|muito|cidade|aluguel|golpe|verdade|sobre o|do|da)\b/g);
  const en = count(/\b(the|and|of|is|why|how|what|most|ever|you|your|this|with)\b/g);
  if (lang === "es") return pt === 0 && !(en >= 2 && es === 0);
  if (lang === "en") return es < 2 && pt === 0;
  return true;
}
async function youtubeResearch(query: string, opts: { language?: string; short?: boolean; refChannels?: string[] } = {}) {
  if (!KEYS["YOUTUBE_API_KEY"]) return [];
  const after = new Date(Date.now() - 75 * 864e5).toISOString();
  const ids = new Set<string>();
  const s = await yt("search", { part: "id", q: query, type: "video", order: "viewCount", publishedAfter: after, maxResults: "25", relevanceLanguage: opts.language ?? "es", videoDuration: opts.short ? "short" : "medium" });
  // deno-lint-ignore no-explicit-any
  s.items?.forEach((i: any) => i.id?.videoId && ids.add(i.id.videoId));
  for (const ch of (opts.refChannels ?? []).filter((c) => c.startsWith("UC")).slice(0, 4)) {
    const r = await yt("search", { part: "id", channelId: ch, type: "video", order: "date", maxResults: "10" });
    // deno-lint-ignore no-explicit-any
    r.items?.forEach((i: any) => i.id?.videoId && ids.add(i.id.videoId));
  }
  if (!ids.size) return [];
  const v = await yt("videos", { part: "snippet,statistics,contentDetails", id: [...ids].slice(0, 50).join(",") });
  // deno-lint-ignore no-explicit-any
  const chIds = [...new Set(v.items.map((i: any) => i.snippet.channelId))] as string[];
  const c = await yt("channels", { part: "statistics,snippet", id: chIds.slice(0, 50).join(",") });
  // deno-lint-ignore no-explicit-any
  const subs = new Map(c.items.map((i: any) => [i.id, Number(i.statistics.subscriberCount ?? 0)]));
  // deno-lint-ignore no-explicit-any
  return v.items.filter((i: any) => langOk(i.snippet, opts.language ?? "es")).map((i: any) => {
    const views = Number(i.statistics.viewCount ?? 0);
    const sc = Number(subs.get(i.snippet.channelId) ?? 0);
    return { id: i.id, title: i.snippet.title, channel: i.snippet.channelTitle, channel_id: i.snippet.channelId, url: `https://youtu.be/${i.id}`, thumb: `https://i.ytimg.com/vi/${i.id}/mqdefault.jpg`, views, subscribers: sc, published: i.snippet.publishedAt.slice(0, 10), duration: i.contentDetails.duration, score: Math.round((views / Math.max(sc, 1000)) * 10) / 10 };
  }).sort((a: { score: number }, b: { score: number }) => b.score - a.score).slice(0, 20);
}

// ---------- Paso: ideas de vídeo ----------
async function stepIdeas(job: Job) {
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch) throw new UserError("Canal no encontrado");
  const research = await youtubeResearch(ch.niche, { language: ch.language, short: ch.format === "short", refChannels: ch.reference_channels ?? [] });
  const { data: prev } = await sb.from("videos").select("idea_title,status").eq("channel_id", ch.id).order("created_at", { ascending: false }).limit(80);
  const n = job.payload?.count ?? ch.ideas_per_run ?? 5;
  const system = `Eres el estratega de contenidos de un canal de YouTube faceless. Tu objetivo es que los vídeos se hagan virales: propones premisas que se entienden en una frase, provocan sorpresa o emoción inmediata, dan ganas de compartirlas y tienen un ángulo propio (nada genérico ni repetido). Te apoyas en los outliers del nicho: qué tienen en común los vídeos que multiplican las visitas de su canal. Responde SOLO con JSON dentro de <json></json>.`;
  const user = `Canal: ${ch.name}\nNicho: ${ch.niche}\nIdioma: ${ch.language}\nFormato: ${ch.format === "short" ? "Shorts verticales de 45-60 s" : `vídeos largos de ~${ch.target_minutes} min`}\nAudiencia: ${ch.audience ?? "-"}\nTono: ${ch.tone ?? "-"}\n${ch.style_guide ? `\nGuía del canal (respétala al elegir temas y ángulos):\n${String(ch.style_guide).slice(0, 4000)}\n` : ""}\nVídeos que están funcionando ahora en el nicho (score = visualizaciones / suscriptores del canal; >3 es un outlier):\n${research.length ? JSON.stringify(research, null, 1) : "(sin datos de YouTube API: usa la búsqueda web para detectar temas en tendencia)"}\n\nIdeas ya usadas o rechazadas (no repetir ni parafrasear):\n${(prev ?? []).map((p) => `- ${p.idea_title} [${p.status}]`).join("\n") || "-"}\n${job.payload?.hint ? `\nIndicación del autor: ${job.payload.hint}` : ""}\n\nPropón ${n} ideas. Para cada una: un título final atractivo (sin clickbait falso), el ángulo diferencial que aporta el canal, por qué funcionará (apóyate en los datos) y las referencias que lo justifican.\nFormato: <json>[{"title":"","angle":"","reason":"","evidence":[{"title":"","url":"","views":0,"score":0}]}]</json>`;
  const r = await claude(MODEL_CHEAP, system, user, { search: research.length ? 0 : 2, maxTokens: 5000 });
  const ideas = parseJson<Array<{ title: string; angle: string; reason: string; evidence: unknown[] }>>(r.text);
  const rows = ideas.slice(0, n).map((i) => ({ channel_id: ch.id, status: "idea_review", idea_title: i.title, idea_angle: i.angle, idea_reason: i.reason, idea_evidence: i.evidence ?? [], usage: {} }));
  // El coste de la tanda se apunta solo en la primera idea, para no contarlo cinco veces
  if (rows.length) rows[0].usage = usageOf(r);
  if (rows.length) await sb.from("videos").insert(rows);
  await log(job, `${rows.length} ideas nuevas para ${ch.name}`);
}

// ---------- Paso: propuestas de canales nuevos ----------
const clean = (s: unknown) => String(s ?? "").replace(/<\/?cite[^>]*>/g, "").replace(/\s+/g, " ").trim();
const PROPOSAL_TOOL = {
  name: "guardar_propuestas",
  description: "Guarda las propuestas de canal finales. Llámala una sola vez, al terminar la investigación.",
  input_schema: {
    type: "object",
    required: ["proposals"],
    properties: {
      proposals: {
        type: "array", minItems: 3, maxItems: 6,
        items: {
          type: "object",
          required: ["name", "tagline", "niche", "description", "format", "audience", "why_now", "rpm_low", "rpm_high", "rpm_currency", "competition", "production", "sample_titles", "youtube_queries"],
          properties: {
            name: { type: "string", description: "Nombre del canal, 1-4 palabras, memorable" },
            tagline: { type: "string", description: "Promesa del canal en una frase de máximo 90 caracteres" },
            niche: { type: "string", description: "Nicho en máximo 10 palabras" },
            description: { type: "string", description: "Qué hace cada vídeo y qué lo diferencia, máximo 260 caracteres" },
            format: { type: "string", enum: ["long", "short"] },
            audience: { type: "string", description: "Público objetivo, máximo 110 caracteres" },
            why_now: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3, description: "Razones concretas con datos, cada una de máximo 120 caracteres" },
            risks: { type: "array", items: { type: "string" }, maxItems: 2, description: "Riesgos reales, máximo 110 caracteres cada uno" },
            rpm_low: { type: "number" }, rpm_high: { type: "number" },
            rpm_currency: { type: "string", enum: ["EUR", "USD"] },
            rpm_note: { type: "string", description: "Contexto del RPM, máximo 90 caracteres" },
            rpm_source: { type: "string", description: "URL de la fuente del RPM" },
            competition: { type: "string", enum: ["baja", "media", "alta"] },
            competition_note: { type: "string", description: "Máximo 110 caracteres" },
            production: { type: "string", enum: ["facil", "media", "dificil"], description: "Dificultad de producir con IA y stock" },
            production_note: { type: "string", description: "Máximo 110 caracteres" },
            sample_titles: { type: "array", items: { type: "string" }, minItems: 4, maxItems: 5 },
            youtube_queries: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3, description: "Búsquedas cortas (2-5 palabras) que haría el público en YouTube, en su idioma" },
            sources: { type: "array", maxItems: 4, items: { type: "object", properties: { title: { type: "string" }, url: { type: "string" } }, required: ["title", "url"] } },
          },
        },
      },
    },
  },
};
async function claudeWithTool(model: string, system: string, user: string, tool: typeof PROPOSAL_TOOL, search: number) {
  // deno-lint-ignore no-explicit-any
  const messages: any[] = [{ role: "user", content: user }];
  let inTok = 0; let outTok = 0;
  for (let i = 0; i < 4; i++) {
    const d = await claudeCall({ model, max_tokens: 12000, system, messages, tools: search > 0 ? [{ type: "web_search_20250305", name: "web_search", max_uses: search }, tool] : [tool] }, { "x-api-key": key("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" });
    inTok += d.usage?.input_tokens ?? 0; outTok += d.usage?.output_tokens ?? 0;
    // deno-lint-ignore no-explicit-any
    const call = (d.content ?? []).find((b: any) => b.type === "tool_use" && b.name === tool.name);
    if (call) return { input: call.input, inTok, outTok };
    messages.push({ role: "assistant", content: d.content });
    if (d.stop_reason !== "pause_turn") messages.push({ role: "user", content: `Ahora llama a ${tool.name} con las propuestas finales.` });
  }
  throw new Error("La IA no entregó las propuestas");
}
const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
async function stepProposals(job: Job) {
  const lang = job.payload?.language === "en" ? "en" : "es";
  const focus = job.payload?.focus ? clean(job.payload.focus) : "";
  const { data: chs } = await sb.from("channels").select("name,niche").neq("status", "archived");
  const { data: prev } = await sb.from("channel_proposals").select("name,niche,status").order("created_at", { ascending: false }).limit(60);
  const system = `Eres analista de mercado de YouTube especializado en canales faceless rentables. Usas tu conocimiento del mercado (demanda, RPM por nicho y país, competencia); la demanda real se comprobará después con la API de YouTube. Solo propones nichos donde un canal con guion propio y criterio editorial aporta valor, porque YouTube desmonetiza el contenido masivo y repetitivo. Propuestas variadas entre sí: no repitas la misma temática con distinto nombre. Escribe en español, frases cortas y concretas, sin marcas de cita ni HTML. Llama directamente a guardar_propuestas.`;
  const user = `Mercado: ${lang === "en" ? "angloparlante (EE. UU., Reino Unido, Canadá, Australia)" : "hispanohablante (España y LATAM)"}\n${focus ? `Enfoque pedido por el autor: ${focus}\n` : "Sin enfoque concreto: busca las mejores oportunidades en temáticas distintas.\n"}Canales que ya tengo (no los dupliques): ${(chs ?? []).map((c) => `${c.name} (${c.niche})`).join("; ") || "ninguno"}\nPropuestas anteriores (no repetir): ${(prev ?? []).map((p) => p.name).join("; ") || "-"}\n\nPropón 5 canales faceless nuevos, producibles con voz IA, imágenes IA o stock y montaje automático.`;
  // Sin búsqueda web: cada búsqueda metía decenas de miles de tokens. La demanda real la mide la API de YouTube (gratis).
  // Y sin reintentos automáticos: si falla, se vuelve a pedir a mano.
  // deno-lint-ignore no-explicit-any
  let r: any;
  try { r = await claudeWithTool(MODEL_FAST, system, user, PROPOSAL_TOOL, 0); } catch (e) { throw new UserError((e as Error).message); }
  // deno-lint-ignore no-explicit-any
  const props: any[] = r.input?.proposals ?? [];
  if (!props.length) throw new UserError("Sin propuestas");
  const rows = [];
  for (const p of props) {
    const short = p.format === "short";
    // Demanda real en YouTube con las búsquedas del público
    // deno-lint-ignore no-explicit-any
    const seen = new Map<string, any>();
    for (const q of (p.youtube_queries ?? []).slice(0, 2)) {
      try { for (const v of await youtubeResearch(clean(q), { language: lang, short })) seen.set(v.id, v); } catch (_) { /* cuota o error puntual */ }
    }
    const vids = [...seen.values()];
    const views = vids.map((v) => v.views);
    const outliers = vids.filter((v) => v.score >= 3);
    const smallWins = vids.filter((v) => v.subscribers < 100_000 && v.views >= 100_000);
    const metrics = vids.length ? {
      sample: vids.length, median_views: Math.round(median(views)), outliers: outliers.length, small_channel_hits: smallWins.length,
      channels: new Set(vids.map((v) => v.channel_id)).size, window_days: 75,
    } : {};
    // Puntuación 0-100: demanda, huecos para canales pequeños, rentabilidad y competencia
    const lg = (x: number) => Math.log10(Math.max(1, x));
    const demand = vids.length ? Math.min(1, Math.max(0, (lg(metrics.median_views as number) - 3.5) / 2.5)) : 0.35;
    const gap = vids.length ? Math.min(1, outliers.length / 8) * 0.6 + Math.min(1, smallWins.length / 4) * 0.4 : 0.3;
    const rpm = Math.min(1, Math.max(0, Number(p.rpm_high ?? 0) / 8)) * (short ? 0.5 : 1);
    const comp = p.competition === "alta" ? 0.3 : p.competition === "media" ? 0.65 : 1;
    const prod = p.production === "dificil" ? 0.6 : p.production === "media" ? 0.85 : 1;
    const score = Math.round(100 * (0.35 * demand + 0.25 * gap + 0.2 * rpm + 0.2 * comp) * (0.85 + 0.15 * prod));
    const top = [...vids].sort((a, b) => b.score - a.score).slice(0, 4).map((v) => ({ id: v.id, title: v.title, url: v.url, thumb: v.thumb, views: v.views, subscribers: v.subscribers, score: v.score, channel: v.channel }));
    rows.push({
      name: clean(p.name), tagline: clean(p.tagline), niche: clean(p.niche), description: clean(p.description), format: short ? "short" : "long",
      language: lang, audience: clean(p.audience), why_now: (p.why_now ?? []).map(clean), risks: (p.risks ?? []).map(clean),
      rpm_low: p.rpm_low ?? null, rpm_high: p.rpm_high ?? null, rpm_currency: p.rpm_currency ?? "EUR", rpm_note: clean(p.rpm_note), rpm_source: clean(p.rpm_source) || null,
      competition: p.competition, competition_note: clean(p.competition_note), production: p.production, production_note: clean(p.production_note),
      sample_titles: (p.sample_titles ?? []).map(clean), metrics, videos: top,
      // deno-lint-ignore no-explicit-any
      sources: (p.sources ?? []).filter((s: any) => /^https?:\/\//.test(s?.url ?? "")).map((s: any) => ({ title: clean(s.title), url: s.url })),
      score, focus: focus || null,
      rationale: (p.why_now ?? []).map(clean).join(" "), rpm_estimate: p.rpm_low != null ? `${p.rpm_low}–${p.rpm_high} ${p.rpm_currency ?? ""}` : null,
    });
  }
  await sb.from("channel_proposals").insert(rows);
  await log(job, `${rows.length} propuestas de canal nuevas`);
}

// ---------- Paso: guía del canal a partir de un análisis o feedback ----------
async function stepGuide(job: Job) {
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch) throw new UserError("Canal no encontrado");
  const feedback = String(job.payload?.feedback ?? "").slice(0, 30000);
  if (!feedback.trim()) throw new UserError("No hay texto que analizar");
  const system = `Eres director de contenidos de canales de YouTube faceless. Mantienes la "guía del canal": el documento que siguen el guionista y el equipo de producción en cada vídeo. Conviertes análisis y feedback en reglas claras, accionables y generalizables a todos los vídeos del canal (no solo al vídeo analizado; usa ese vídeo solo como ejemplo breve si ayuda). Escribe en español, en frases cortas e imperativas.`;
  const user = `Canal: ${ch.name}\nNicho: ${ch.niche}\nFormato: ${ch.format === "short" ? "Shorts verticales" : `vídeos largos de ~${ch.target_minutes} min`}\n\nGUÍA ACTUAL:\n${ch.style_guide || "(vacía)"}\n\nANÁLISIS O FEEDBACK NUEVO:\n${feedback}\n\nReescribe la guía completa integrando lo aprendido. Conserva lo que ya había salvo que el feedback lo contradiga (entonces manda lo nuevo). Descarta lo anecdótico o lo que no se pueda aplicar a otros vídeos. Incluye cifras concretas cuando el feedback las dé (segundos, número de planos, palabras por subtítulo, porcentajes de tipos de imagen). Máximo unas 700 palabras. Usa exactamente estos apartados con "## ", en este orden, y omite los que queden vacíos: Identidad y promesa, Público, Tono y voz, Estructura del guion, Gancho, Ritmo y planos, Imágenes, Subtítulos y texto en pantalla, Cierre, Prohibido. Devuelve SOLO la guía dentro de <guia></guia>.`;
  const r = await claude(MODEL_FAST, system, user, { maxTokens: 5000 }); // Sonnet: un 70 % más barato que Opus y suficiente para ordenar la guía
  const m = r.text.match(/<guia>([\s\S]*?)<\/guia>/);
  const guide = (m ? m[1] : r.text).trim();
  if (guide.length < 80) throw new Error("La guía generada está vacía");
  await sb.from("channels").update({ style_guide: guide, guide_updated_at: new Date().toISOString() }).eq("id", ch.id);
  await log(job, `Guía de ${ch.name} actualizada con el análisis`);
}

// Escena con planos coherente: la narración es la unión de las frases de sus planos
const VTYPES = ["ai", "archive", "stock_photo", "stock_video", "reframe"];
// deno-lint-ignore no-explicit-any
function normalizeScene(sc: any) {
  // deno-lint-ignore no-explicit-any
  let shots: any[] = Array.isArray(sc.shots) ? sc.shots.filter((x: any) => String(x?.line ?? "").trim()) : [];
  if (!shots.length) shots = [{ line: sc.narration ?? "", visual_type: sc.visual_type ?? "ai", visual_prompt: sc.visual_prompt ?? "", stock_query: sc.stock_query ?? "" }];
  // deno-lint-ignore no-explicit-any
  shots = shots.map((x: any, k: number) => {
    let type = VTYPES.includes(x.visual_type) ? x.visual_type : "ai";
    if (type === "reframe" && k === 0 && !sc.n) type = "ai";
    const rf = type === "reframe" ? { x: Number(x.reframe?.x ?? 0.5), y: Number(x.reframe?.y ?? 0.4), zoom: Number(x.reframe?.zoom ?? 1.5) } : null;
    // Rótulo en pantalla (estilo de marca): big = gancho grande, label = lugar y dato, lower = nombre y quién es
    const ov = x.overlay && ["big", "label", "lower"].includes(x.overlay.type) && (x.overlay.a || x.overlay.b)
      ? { overlay: { type: x.overlay.type, a: String(x.overlay.a ?? "").slice(0, 40), b: String(x.overlay.b ?? "").slice(0, 60), ...(x.overlay.red ? { red: true } : {}) } } : {};
    return { line: String(x.line).trim(), visual_type: type, visual_prompt: x.visual_prompt ?? "", stock_query: x.stock_query ?? "", archive_query: x.archive_query ?? "", reframe: rf, ...(x.animate ? { animate: true, ...(x.anim_prompt ? { anim_prompt: String(x.anim_prompt) } : {}) } : {}), ...ov };
  });
  const keywords = (Array.isArray(sc.keywords) ? sc.keywords : []).map((k: unknown) => String(k).trim()).filter(Boolean).slice(0, 4);
  // deno-lint-ignore no-explicit-any
  return { ...sc, shots, keywords, narration: shots.map((x: any) => x.line).join(" "), visual_type: shots[0].visual_type, visual_prompt: shots[0].visual_prompt };
}

// Descripción SEO y etiquetas a partir del guion ya escrito (Haiku)
// deno-lint-ignore no-explicit-any
async function seoText(ch: any, s: any) {
  // deno-lint-ignore no-explicit-any
  const narr = (s.scenes ?? []).map((x: any) => x.narration ?? (x.shots ?? []).map((y: any) => y.line).join(" ")).join(" ").replace(/\[[^\]]*\]/g, "").slice(0, 6000);
  // deno-lint-ignore no-explicit-any
  const src = (s.sources ?? []).map((x: any) => `${x.title}: ${x.url}`).join("\n");
  const r = await claudeTool(MODEL_CHEAP, `Escribes descripciones de YouTube optimizadas para búsqueda, en ${ch.language === "es" ? "español" : ch.language}, sin inventar nada que no diga el guion.`, `Canal: ${ch.name} (${ch.niche})\nTítulo: ${s.title}\nGuion: ${narr}\nFuentes:\n${src || "-"}\n\nEscribe una descripción de 3 párrafos cortos (el primero engancha y resume sin destripar el final) y termina con "Fuentes:" y la lista de fuentes con sus enlaces. Añade 8-12 etiquetas. Llama a guardar_seo.`, { name: "guardar_seo", description: "Guarda la descripción y etiquetas", input_schema: { type: "object", required: ["description", "tags"], properties: { description: { type: "string" }, tags: { type: "array", items: { type: "string" }, maxItems: 15 } } } }, 1500);
  return { description: String(r.input.description ?? ""), tags: (r.input.tags ?? []).map((t: unknown) => String(t)).slice(0, 15) };
}

// Documentación gratuita de Wikipedia (es + en) para que el guion se apoye en hechos verificables sin pagar búsquedas web
async function wikiArticle(lang: string, query: string, max: number) {
  const base = `https://${lang}.wikipedia.org/w/api.php`;
  const H = { "User-Agent": "FacelessStudio/1.0 (https://github.com/indoorwall/faceless-render)" };
  const s = await fetch(`${base}?action=query&list=search&srlimit=1&format=json&srsearch=${encodeURIComponent(query)}`, { headers: H }).then((r) => r.json()).catch(() => null);
  const title = s?.query?.search?.[0]?.title;
  if (!title) return null;
  const d = await fetch(`${base}?action=query&prop=extracts&explaintext=1&redirects=1&format=json&titles=${encodeURIComponent(title)}`, { headers: H }).then((r) => r.json()).catch(() => null);
  // deno-lint-ignore no-explicit-any
  const pg: any = Object.values(d?.query?.pages ?? {})[0];
  const text = String(pg?.extract ?? "").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length < 200) return null;
  return { title, url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`, text: text.slice(0, max) };
}
// deno-lint-ignore no-explicit-any
async function researchPack(v: any) {
  // En los canales de listas («5 curiosidades») las curiosidades son datos sueltos de un mismo tema: se documenta el tema
  const list5 = v.channel?.idea_format === "list5";
  const topics: string[] = !list5 && v.idea_kind === "compilation" && (v.idea_stories ?? []).length ? (v.idea_stories ?? []).map((x: { title: string }) => x.title) : [v.idea_evidence?.[0]?.title || v.idea_title];
  const per = topics.length > 1 ? 3500 : 9000;
  const docs: { title: string; url: string; text: string }[] = [];
  for (const t of topics.slice(0, 6)) {
    for (const lang of ["es", "en"]) {
      try { const a = await wikiArticle(lang, t, per); if (a && !docs.some((x) => x.url === a.url)) docs.push(a); } catch (_) { /* sin artículo */ }
    }
  }
  return docs;
}

// ---------- Paso: guion ----------
async function stepScript(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel;
  // Guion nuevo: la revisión de imágenes vuelve a empezar
  if (v.auto?.vcheck) { v.auto = { ...v.auto, vcheck: 0 }; await sb.from("videos").update({ auto: v.auto }).eq("id", v.id); }
  const short = ch.format === "short";
  // Experimento en curso: a cada Short normal le toca la variante A o B por turnos
  const arm = short ? await assignExperiment(ch, v) : null;
  const words = short ? Number(arm?.words ?? ch.schedule?.short_words ?? 120) : Math.round(ch.target_minutes * 150);
  const expBlock = arm?.prompt ? `\n\nEXPERIMENTO EN CURSO (obligatorio, manda sobre cualquier otra indicación de este aspecto): ${arm.prompt}` : "";
  const scenes = short ? "4-7" : `${Math.round(ch.target_minutes * 3)}-${Math.round(ch.target_minutes * 4)}`;
  const allowed = ch.image_source === "ai" ? `"ai" y "reframe"` : ch.image_source === "stock" ? `"archive", "stock_photo", "stock_video" y "reframe"` : `"ai", "archive", "stock_photo", "stock_video" y "reframe"`;
  // Estilo de marca (render_style.brand): serie fija, rótulos documentales y nunca caras inventadas de personas reales
  const brand = ch.render_style?.brand;
  const brandRule = brand ? `\n\nESTILO DOCUMENTAL DE MARCA (obligatorio, manda sobre las reglas de planos anteriores):
- series: elige UNA de estas series para el vídeo y escríbela tal cual: ${(brand.series_list ?? [brand.series]).filter(Boolean).map((x: string) => `«${x}»`).join(", ")}.
- Imagen real primero: usa "archive" (foto real con licencia libre de Wikimedia Commons) siempre que exista una foto del lugar, la montaña, el objeto o la época; "ai" solo para momentos que nadie fotografió. El primer plano puede ser "archive" si hay una foto real impactante.
- NUNCA un plano "ai" que muestre la cara de una persona real: de espaldas, en silueta, de lejos o su entorno.
- Rótulos en pantalla (overlay en el plano, null si no lleva): {"type":"big","a":"","b":""} para el gancho (a = 1-3 palabras arriba, puede ir vacío; b = la frase fuerte, máx. 4 palabras; "red":true si es el remate); {"type":"lower","a":"NOMBRE","b":"quién es · lugar · fecha"} la primera vez que aparece una persona real; {"type":"label","a":"LUGAR","b":"dato verificado: altura ≈, fecha"} cuando la historia se sitúa en un lugar concreto. Primer plano: siempre big. Como mucho un rótulo cada 2-3 planos. Solo datos verificados en la documentación.` : "";
  const visualRule = `PLANOS: cada escena es un bloque de locución y se divide en planos (shots). Cada plano es un fragmento literal de la narración (line) con su visual; la unión de las line de una escena es su narración completa, sin cambiar ni una palabra. Duración de cada plano: ${short ? "1,5-3,5 s (4-9 palabras)" : "3-6 s (8-15 palabras)"}. Los cambios de plano acompañan lo que se cuenta, nunca cortes sin sentido. Tipos de visual permitidos en este canal: ${allowed}.
- "ai": recreación generada para lo que no se puede fotografiar. visual_prompt en inglés, UNA sola línea de 25 palabras como máximo, con el sujeto principal claro y dónde está (izquierda, centro, arriba...) para poder reencuadrarla. Como máximo ${short ? 6 : 12} planos "ai" en todo el vídeo: reserva la IA para los momentos clave y usa archive, stock y reframe para el resto. ${short ? 'El PRIMER plano del vídeo (el gancho) es siempre de tipo "ai", con un visual_prompt muy cuidado: la imagen más impactante y fiel a la primera frase.' : ""}
- "archive": foto histórica real de personas, lugares, objetos o documentos reales. archive_query en inglés, 2-5 palabras, como se titularía en Wikimedia Commons (ej. "Wojtek bear Polish army").
- "stock_photo" / "stock_video": material real genérico (paisajes, ciudades, objetos). stock_query en inglés, 2-4 palabras.
- "reframe": reutiliza la imagen del plano anterior con un acercamiento a un detalle (cara, manos, objeto): reframe {"x":0-1,"y":0-1,"zoom":1.3-2}, donde x,y es la posición del detalle en esa imagen. Da ritmo sin coste extra.
Mezcla orientativa salvo que la guía diga otra cosa: en temas reales e históricos ~25% archive, ~35% ai, ~25% reframe y el resto stock. Nunca generes con IA documentos, fotos de época o titulares haciéndolos pasar por auténticos.
keywords: 1-3 palabras o cifras de la escena que se resaltan en amarillo en los subtítulos; solo lo realmente importante.`;
  const sfxRule = ch.sfx_enabled ? `sfx: efecto de sonido para el arranque de la escena, elegido SOLO de este catálogo: ${Object.keys(SFX_LIB).join(", ")}. Úsalo con criterio profesional: en el gancho, en revelaciones y en cambios de bloque, como máximo en 1 de cada 3 escenas; en el resto deja "".` : `sfx: deja siempre "".`;
  const musicRule = ch.music_mode === "video" ? `music_prompt: prompt en inglés para una banda sonora instrumental de fondo hecha a medida de este vídeo (género, mood, tempo en BPM, instrumentos, evolución), discreta para no tapar la voz${ch.music_style ? `, coherente con el sello sonoro del canal: ${ch.music_style}` : ""}.` : `music_prompt: deja "".`;
  // Guionista y director en uno: escribe, se revisa con ojo de director y entrega solo la versión final (una sola llamada a Opus)
  // Lo que ha funcionado DE VERDAD en YouTube (visitas y retención reales), no lo que dice una nota
  let real = "";
  try {
    const { data: pub } = await sb.from("videos").select("title,script,stats,published_at").eq("channel_id", ch.id).eq("format", "short").not("youtube_video_id", "is", null).lte("published_at", new Date(Date.now() - 36 * 3600e3).toISOString()).order("published_at", { ascending: false }).limit(40);
    const rows = (pub ?? []).map((p) => ({ t: String(p.title ?? "").replace(/#\S+/g, "").trim(), hook: String(p.script?.scenes?.[0]?.shots?.[0]?.line ?? p.script?.scenes?.[0]?.narration ?? "").slice(0, 140), views: Number(p.stats?.views ?? 0), pct: p.stats?.analytics?.avg_pct })).filter((r) => r.views > 0).sort((a, b) => b.views - a.views);
    if (rows.length >= 6) {
      const fmt = (r: { t: string; hook: string; views: number; pct?: number }) => `«${r.t}» — ${r.views} visitas${r.pct != null ? `, ${Math.round(r.pct)} % visto` : ""}. Empezaba: «${r.hook}»`;
      real = `\n\nRESULTADOS REALES EN YOUTUBE DE ESTE CANAL (lo que manda; imita lo que tienen los primeros, evita lo de los últimos):\nDespegaron:\n- ${rows.slice(0, 3).map(fmt).join("\n- ")}\nSe quedaron en el suelo:\n- ${rows.slice(-3).map(fmt).join("\n- ")}`;
    }
  } catch (_) { /* sin datos */ }
  // Variedad: que no todos los vídeos empiecen y acaben igual (YouTube no monetiza lo repetitivo)
  try {
    const { data: recent } = await sb.from("videos").select("script").eq("channel_id", ch.id).neq("id", v.id).not("script", "is", null).order("created_at", { ascending: false }).limit(6);
    const hooks = (recent ?? []).map((p) => String(p.script?.scenes?.[0]?.shots?.[0]?.line ?? p.script?.scenes?.[0]?.narration ?? "").slice(0, 110)).filter(Boolean);
    const ends = (recent ?? []).map((p) => { const sc = p.script?.scenes ?? []; const last = sc[sc.length - 1]; const sh = last?.shots ?? []; return String(sh[sh.length - 1]?.line ?? last?.narration ?? "").slice(-110); }).filter(Boolean);
    if (hooks.length >= 3) real += `\n\nVARIEDAD (obligatoria): los últimos vídeos del canal empezaron así: «${hooks.join("» · «")}» y acabaron así: «${ends.join("» · «")}». ${ch.idea_format === "list5" ? "Usa una estructura distinta (por ejemplo: empezar por el final, una pregunta directa al espectador, una cifra imposible, un diálogo, una escena en primera persona) y un cierre distinto." : "Varía la historia y el cierre, pero NO el tipo de gancho: la primera frase es SIEMPRE una escena concreta y visual con una contradicción («Cuatro nazis pisaron Nueva York en bañador», «Más de 1.400 proyectiles al cielo… y ni un avión enemigo»), con un nombre que el público conoce si lo hay (Hitler, los nazis…). Nunca una pregunta hipotética al espectador («¿Qué cargarías…?», «¿Cómo se lucha…?») ni repetir el título como dato plano: con esos ganchos el vídeo no pasa de 300 visitas."} Nada de fórmulas repetidas.`;
  } catch (_) { /* sin historial */ }
  // Lo que más ha fallado últimamente en este canal (análisis de vídeos montados y crítico de guiones): el guionista lo evita desde el principio
  let fails = "";
  try {
    const { data: prevA } = await sb.from("videos").select("analysis,script").eq("channel_id", ch.id).neq("id", v.id).order("updated_at", { ascending: false }).limit(12);
    const lines: string[] = [];
    for (const p of prevA ?? []) {
      for (const i of (Array.isArray(p.analysis?.issues) ? p.analysis.issues : [])) if (i && i.severity === "alta" && i.problem) lines.push(String(i.problem).slice(0, 160));
      for (const i of (Array.isArray(p.script?.director?.critic?.issues) ? p.script.director.critic.issues : [])) lines.push(String(i).slice(0, 160));
    }
    const uniq = [...new Set(lines)].slice(0, 10);
    if (uniq.length) fails = `\n\nFALLOS QUE MÁS SE REPITEN EN ESTE CANAL (evítalos desde el primer borrador):\n- ${uniq.join("\n- ")}`;
  } catch (_) { /* sin historial */ }
  const system = `Eres a la vez el guionista senior y el director de contenidos de un canal de YouTube faceless que se hace viral. Escribes con voz propia, datos verificados y estructura variada (no uses siempre la misma plantilla). Prioridad absoluta: retención, rebote y compartidos. La afirmación más sorprendente va en la primera frase, sin contexto previo; bucles de curiosidad abiertos y cerrados a lo largo del vídeo; cada frase se gana su sitio; cierre con emoción o giro final. Básate en la DOCUMENTACIÓN que se te da (artículos de Wikipedia) y en hechos que conozcas con seguridad; cita como fuentes solo esos artículos. Si un dato no está documentado o es dudoso, cuéntalo como testimonio o no lo uses. Nunca inventes cifras. Antes de entregar, repasa tu propio guion con ojo de director implacable contra los criterios de viralidad, la guía y los aprendizajes del canal, y corrige todo lo que falle, pero haz esa revisión en silencio: no escribas borradores, notas ni explicaciones; tu respuesta empieza directamente por <json> y contiene solo la versión final, lista para producir. Si el canal tiene guía, es obligatoria y prevalece sobre cualquier regla general de este mensaje (duración de escenas, estructura, gancho, cierre, estilo visual). Responde SOLO con JSON dentro de <json></json>.`;
  const user = `${ch.style_guide ? `GUÍA DEL CANAL (obligatoria):\n${String(ch.style_guide).slice(0, 8000)}\n\n` : ""}${playbookBlock(ch)}Canal: ${ch.name} — ${ch.niche}\nIdioma de la narración: ${ch.language}\nTono: ${ch.tone ?? "divulgativo, cercano, con criterio"}\nAudiencia: ${ch.audience ?? "-"}\nFormato: ${short ? "Short vertical de ${Math.round(words / 2.4)}-${Math.round(words * 1.1 / 2.3)} s: MÁXIMO ${Math.round(words * 1.1)} palabras de narración en total (con más se alarga y la gente se va)" : `vídeo largo de ~${ch.target_minutes} min`} (~${words} palabras de narración en total, ${scenes} escenas)\n\nIdea aprobada: ${v.idea_title}\nÁngulo: ${v.idea_angle ?? "-"}\n${v.idea_hook ? `Gancho propuesto (úsalo o mejóralo): ${v.idea_hook}\n` : ""}${v.idea_kind === "compilation" && (v.idea_stories ?? []).length ? `VÍDEO RECOPILATORIO: cuenta estas ${(v.idea_stories ?? []).length} historias, de menos a más impactante, unidas por el hilo del título. El gancho anuncia el hilo y promete la más fuerte sin destriparla. Cada historia arranca con su propio mini-gancho, transiciones rápidas sin relleno, y la mejor al final.\n${ch.idea_format === "list5" ? "PREGUNTA-HILO (obligatorio): la primera frase plantea al espectador la pregunta del título; cada curiosidad acerca la respuesta y lo dice («y esto explica…»); a mitad, recuerda la pregunta en media frase; la 5.ª curiosidad la RESUELVE con el giro final y la última frase la remata. Así se ve hasta el final.\n" : ""}${(v.idea_stories ?? []).map((x: { title: string; hook: string }, k: number) => `${k + 1}. ${x.title}: ${x.hook}`).join("\n")}\n` : ""}${v.script_notes ? `Indicaciones del autor (obligatorias): ${v.script_notes}\n` : ""}${v.review_feedback && v.script ? `\nVersión anterior rechazada. Corrige según este feedback: ${v.review_feedback}\nGuion anterior: ${JSON.stringify(v.script).slice(0, 12000)}\n` : ""}\n${VIRAL_RULES(short)}\n\n${QUALITY_RUBRIC(short)}${fails}${real}\n\nReglas de escenas: cada escena dura 6-15 s de locución. ${visualRule}${brandRule}\nEstilo visual del canal para las imágenes IA: ${ch.style_prompt ?? "cinematic documentary, realistic lighting"}. ${sfxRule} Para ElevenLabs v3 puedes usar etiquetas de emoción puntuales como [pause] o [excited] dentro de narration, con moderación.\n${musicRule}\n\n${short ? `Los Shorts no llevan miniatura: deja thumbnail_concepts, thumbnail_texts y thumbnail_prompt vacíos.` : `Miniaturas: 3 conceptos distintos (escena en inglés, sin texto, sujeto claro con emoción fuerte, alto contraste, el sujeto en la mitad derecha y la izquierda despejada para el texto) y 3 textos de 2-4 palabras que complementan el título sin repetirlo.`}\nDeja stock_query, archive_query o visual_prompt vacíos cuando no correspondan al tipo de plano, y reframe en null salvo en los planos reframe.\nAUTOEVALUACIÓN OBLIGATORIA antes de responder: repasa el guion criterio por criterio de los CRITERIOS DE CALIDAD como lo haría un crítico exigente, y corrige en el propio guion todo lo que falle (sobre todo los FALLOS QUE MÁS SE REPITEN). self_score: la nota que le pondría ese crítico independiente (se comprobará; si la inflas, el guion se rehace y el vídeo cuesta el doble). self_check: 2-4 frases cortas con lo que has corregido al revisarlo.\n\nDevuelve:\n<json>{"title":"título final <55 caracteres","title_options":["",""],"thumbnail_text":"","thumbnail_concepts":["","",""],"thumbnail_texts":["","",""],"thumbnail_prompt":"","self_score":0,"self_check":[""],"music_prompt":"","sources":[{"title":"","url":""}],${brand ? '"series":"",' : ""}"scenes":[{"n":1,"sfx":"","keywords":[""],"shots":[{"line":"","visual_type":"ai","visual_prompt":"","stock_query":"","archive_query":"","reframe":null${brand ? ',"overlay":null' : ""}}]}]}</json>`;
  // Opus por la API de lotes (mitad de precio) y con la documentación de Wikipedia en vez de búsquedas web de pago
  const redo = !!(v.review_feedback && v.script);
  let docs: { title: string; url: string; text: string }[] = [];
  if (!job.payload?.batches?.script_0) { docs = await researchPack(v); await sb.from("videos").update({ stage: ["trend", "sequel"].includes(v.idea_kind) ? "Escribiendo el guion (al momento)" : "Escribiendo el guion (por lotes, a mitad de precio)" }).eq("id", v.id); }
  const docBlock = docs.length ? `\n\nDOCUMENTACIÓN (Wikipedia):\n${docs.map((d, k) => `[${k + 1}] ${d.title} — ${d.url}\n${d.text}`).join("\n\n")}` : "";
  // Actualidad: al momento (por lotes puede tardar horas y la noticia caduca)
  const r = await claude(short ? MODEL_FAST : MODEL_SCRIPT, system, user + expBlock + docBlock, { maxTokens: short ? 16000 : 32000, batch: ["trend", "sequel"].includes(v.idea_kind) ? undefined : { job, tag: "script" }, stop: ["</json>"] });
  if (r.stop === "max_tokens") throw new Error("El guion salió cortado; se reintenta");
  // deno-lint-ignore no-explicit-any
  const s = parseJson<any>(r.text);
  if (!Array.isArray(s.scenes) || !s.scenes.length) throw new Error("Guion sin escenas");
  if (short && scriptWords(s) > Math.round(words * 1.3) && job.attempts < 2) throw new Error(`Guion demasiado largo para un Short (${scriptWords(s)} palabras, máximo ${Math.round(words * 1.1)}); se reintenta`);
  if (scriptWords(s) < words * 0.55) throw new Error(`Guion demasiado corto (${scriptWords(s)} palabras de ~${words}); se reintenta`);
  // deno-lint-ignore no-explicit-any
  s.scenes = s.scenes.map((sc: any, i: number) => normalizeScene({ ...sc, n: i + 1, sfx: ch.sfx_enabled ? (sc.sfx ?? "") : "" }));
  if (!s.thumbnail_prompt && (s.thumbnail_concepts ?? []).length) s.thumbnail_prompt = s.thumbnail_concepts[0];
  if (!(s.sources ?? []).length && docs.length) s.sources = docs.map((d) => ({ title: d.title, url: d.url }));
  // Descripción y etiquetas con Haiku (casi gratis) en vez de con Opus
  if (!s.description) {
    try { Object.assign(s, await seoText(ch, s)); } catch (_) { s.description = s.description ?? ""; s.tags = s.tags ?? []; }
  }
  // Título y descripción con el estudio real del nicho (si el canal lo tiene)
  if (ch.packaging?.title_rules) {
    try { const p = await packageVideo(ch, s, v); if (p) Object.assign(s, p); } catch (e) { await log(job, `Título con el estudio no disponible: ${(e as Error).message}`, "warn"); }
  }
  if (!s.thumbnail_text && (s.thumbnail_texts ?? []).length) s.thumbnail_text = s.thumbnail_texts[0];
  const score = Number(s.self_score ?? 0) || null;
  s.director = { merged: true, score_before: score, score_after: score, changes: s.self_check ?? [], title_options: s.title_options ?? [], at: new Date().toISOString() };
  const usage = { ...(v.usage ?? {}) };
  for (const [k, n] of Object.entries(usageOf(r))) addUsage(usage, k, n);
  // Antes de pasar a revisión, un crítico independiente lo puntúa (y el director lo reescribe si no llega a 8)
  await sb.from("videos").update({ script: s, title: s.title, description: s.description, tags: s.tags ?? [], sources: s.sources ?? [], stage: "Revisando el guion (crítico)", error: null, usage }).eq("id", v.id);
  await enqueue("direct", { video_id: v.id, payload: { round: 0 } });
  if (redo && v.review_feedback) await enqueue("learn", { channel_id: ch.id, video_id: v.id, payload: { source: "feedback", material: `El autor rechazó el guion de «${v.title ?? v.idea_title}» y pidió: ${String(v.review_feedback).slice(0, 3000)}` } });
  await log(job, `Guion listo para revisar: ${s.title}${score ? ` (${score}/10)` : ""}`);
}

// ---------- Paso: corregir el guion con el feedback (solo lo necesario, con Sonnet) ----------
const SHOT_PROPS = { line: { type: "string" }, visual_type: { type: "string", enum: VTYPES }, visual_prompt: { type: "string", description: "En inglés, una línea" }, archive_query: { type: "string" }, stock_query: { type: "string" } };
const REVISE_TOOL = {
  name: "aplicar_cambios",
  description: "Guarda los cambios mínimos al guion.",
  input_schema: {
    type: "object", required: ["full_rewrite", "changes", "summary"],
    properties: {
      full_rewrite: { type: "boolean", description: "true SOLO si el feedback pide otra historia, otro enfoque completo o reescribir todo; entonces deja changes vacío" },
      title: { type: "string", description: "Título nuevo solo si hay que cambiarlo" },
      thumbnail_text: { type: "string", description: "Texto de miniatura nuevo solo si hay que cambiarlo" },
      summary: { type: "array", items: { type: "string" }, maxItems: 5, description: "Qué has cambiado, frases cortas" },
      changes: {
        type: "array", maxItems: 40,
        items: {
          type: "object", required: ["op", "scene"],
          properties: {
            op: { type: "string", enum: ["replace_shot", "delete_shot", "insert_shot", "delete_scene", "insert_scene", "set_keywords"] },
            scene: { type: "integer", description: "Número de escena del guion ACTUAL (E1 = 1). En insert_scene la nueva va después de esta (0 = al principio)" },
            shot: { type: "integer", description: "Número de plano del guion ACTUAL (P1 = 1). En insert_shot el nuevo va después de este (0 = al principio de la escena)" },
            ...SHOT_PROPS,
            keywords: { type: "array", items: { type: "string" }, maxItems: 3 },
            shots: { type: "array", description: "Solo insert_scene: los planos de la escena nueva", items: { type: "object", required: ["line", "visual_type"], properties: SHOT_PROPS } },
          },
        },
      },
    },
  },
};
// deno-lint-ignore no-explicit-any
function applyChanges(script: any, changes: any[]) {
  // deno-lint-ignore no-explicit-any
  const S: any[] = (script.scenes ?? []).map((sc: any) => ({ sc: { ...sc }, del: false, head: [] as any[], shots: (sc.shots ?? []).map((x: any) => ({ x: { ...x }, del: false, after: [] as any[] })), afterScenes: [] as any[] }));
  // deno-lint-ignore no-explicit-any
  const headScenes: any[] = [];
  // deno-lint-ignore no-explicit-any
  const mk = (c: any) => ({ line: String(c.line ?? "").trim(), visual_type: VTYPES.includes(c.visual_type) ? c.visual_type : "ai", visual_prompt: c.visual_prompt ?? "", archive_query: c.archive_query ?? "", stock_query: c.stock_query ?? "", reframe: null });
  for (const c of changes ?? []) {
    const si = Number(c.scene) - 1; const E = S[si];
    if (c.op === "insert_scene") {
      const shots = (c.shots ?? []).map(mk).filter((x: { line: string }) => x.line);
      if (!shots.length) continue;
      const ns = { n: 0, sfx: "", keywords: c.keywords ?? [], shots };
      if (si < 0) headScenes.push(ns); else if (E) E.afterScenes.push(ns);
      continue;
    }
    if (!E) continue;
    if (c.op === "delete_scene") { E.del = true; continue; }
    if (c.op === "set_keywords") { E.sc.keywords = c.keywords ?? []; continue; }
    const pi = Number(c.shot ?? 0) - 1;
    if (c.op === "insert_shot") { const x = mk(c); if (!x.line) continue; if (pi < 0) E.head.push(x); else if (E.shots[pi]) E.shots[pi].after.push(x); continue; }
    const P = E.shots[pi]; if (!P) continue;
    if (c.op === "delete_shot") { P.del = true; continue; }
    if (c.op === "replace_shot") {
      const changedVisual = c.visual_type || c.visual_prompt || c.archive_query || c.stock_query;
      P.x = { ...P.x, ...(c.line ? { line: String(c.line).trim() } : {}), ...(changedVisual ? { visual_type: VTYPES.includes(c.visual_type) ? c.visual_type : P.x.visual_type, visual_prompt: c.visual_prompt ?? P.x.visual_prompt, archive_query: c.archive_query ?? P.x.archive_query, stock_query: c.stock_query ?? P.x.stock_query, reframe: c.visual_type === "reframe" ? { x: 0.5, y: 0.4, zoom: 1.5 } : P.x.reframe } : {}) };
    }
  }
  // deno-lint-ignore no-explicit-any
  const out: any[] = [...headScenes];
  for (const E of S) {
    if (!E.del) {
      // deno-lint-ignore no-explicit-any
      const shots: any[] = [...E.head];
      for (const P of E.shots) { if (!P.del) shots.push(P.x); shots.push(...P.after); }
      if (shots.length) out.push({ ...E.sc, shots });
    }
    out.push(...E.afterScenes);
  }
  return out;
}
async function stepRevise(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel; const short = ch.format === "short";
  const cur = v.script;
  const fb = String(v.review_feedback ?? "").trim();
  if (!cur?.scenes?.length || !fb) { await enqueue("script", { video_id: v.id }); return; }
  await sb.from("videos").update({ stage: "Aplicando tus cambios", error: null }).eq("id", v.id);
  // deno-lint-ignore no-explicit-any
  const listing = cur.scenes.map((sc: any, i: number) => `E${i + 1}${sc.keywords?.length ? ` (amarillo: ${sc.keywords.join(", ")})` : ""}\n${(sc.shots ?? []).map((x: any, k: number) => `  P${k + 1} [${x.visual_type}] ${x.line}${x.visual_type === "ai" ? ` || ${String(x.visual_prompt ?? "").slice(0, 160)}` : x.archive_query || x.stock_query ? ` || ${x.archive_query || x.stock_query}` : ""}`).join("\n")}`).join("\n");
  const system = `Eres el editor de guiones de un canal de YouTube faceless. Aplicas el feedback del autor con cambios MÍNIMOS y quirúrgicos: tocas solo las frases y planos que el feedback pide (o que hay que retocar para que el texto siga fluyendo) y dejas todo lo demás exactamente igual, porque cada plano intacto ahorra voz e imágenes ya producidas. Mantienes el idioma, el tono, la guía del canal y el rigor: no inventes datos. Llama a aplicar_cambios.`;
  const user = `${ch.style_guide ? `GUÍA DEL CANAL:\n${String(ch.style_guide).slice(0, 3000)}\n\n` : ""}${playbookBlock(ch)}${VIRAL_RULES(short)}\n\nTítulo actual: ${cur.title}\nTexto de miniatura: ${cur.thumbnail_text ?? "-"}\n\nGUION ACTUAL (E = escena, P = plano; [tipo] frase || visual):\n${listing}\n\nFEEDBACK DEL AUTOR (obligatorio):\n${fb.slice(0, 5000)}\n\nCada plano dura ${short ? "1,5-3,5 s (4-9 palabras)" : "3-6 s (8-15 palabras)"}. Los tipos de visual permitidos son: ${ch.image_source === "ai" ? "ai, reframe" : ch.image_source === "stock" ? "archive, stock_photo, stock_video, reframe" : VTYPES.join(", ")}. Si cambias solo la frase de un plano y su imagen sigue valiendo, no toques el visual.`;
  const r = await claudeTool(MODEL_FAST, system, user, REVISE_TOOL, 6000, { job, tag: "revise" });
  await bumpUsage(v.id, usageOf(r));
  if (r.input.full_rewrite) { await log(job, "El feedback pide reescribir el guion entero: se rehace desde cero."); await enqueue("script", { video_id: v.id }); return; }
  const scenes = applyChanges(cur, r.input.changes ?? []);
  if (!scenes.length) throw new UserError("Los cambios dejaron el guion vacío");
  // deno-lint-ignore no-explicit-any
  const s: any = { ...cur, scenes: scenes.map((sc: any, i: number) => normalizeScene({ ...sc, n: i + 1, sfx: ch.sfx_enabled ? (sc.sfx ?? "") : "" })) };
  if (r.input.title) s.title = clean(r.input.title);
  if (r.input.thumbnail_text) s.thumbnail_text = clean(r.input.thumbnail_text);
  s.director = { merged: true, revised: true, score_before: cur.director?.score_after ?? null, score_after: cur.director?.score_after ?? null, changes: r.input.summary ?? [], title_options: cur.director?.title_options ?? [], at: new Date().toISOString() };
  await sb.from("videos").update({ script: s, title: s.title, stage: "Revisando el guion (crítico)", error: null }).eq("id", v.id);
  await enqueue("direct", { video_id: v.id, payload: { round: 0 } });
  await enqueue("learn", { channel_id: ch.id, video_id: v.id, payload: { source: "feedback", material: `El autor pidió cambios en el guion de «${cur.title ?? v.idea_title}»: ${fb.slice(0, 3000)}` } });
  await log(job, `Cambios aplicados al guion (${(r.input.changes ?? []).length} retoques): ${s.title}`);
}

// Palabras con sus tiempos a partir del alineamiento por caracteres de ElevenLabs (sin etiquetas [pause] etc.)
// deno-lint-ignore no-explicit-any
function wordsFromAlignment(al: any) {
  const ch: string[] = al?.characters ?? [];
  const st: number[] = al?.character_start_times_seconds ?? [];
  const en: number[] = al?.character_end_times_seconds ?? [];
  const out: { w: string; s: number; e: number }[] = [];
  let cur = ""; let s0 = 0; let e0 = 0; let inTag = false;
  const flush = () => { if (cur.trim()) out.push({ w: cur.trim(), s: Math.round(s0 * 1000) / 1000, e: Math.round(e0 * 1000) / 1000 }); cur = ""; };
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    if (c === "[") { flush(); inTag = true; continue; }
    if (inTag) { if (c === "]") inTag = false; continue; }
    if (/\s/.test(c)) { flush(); continue; }
    if (!cur) s0 = st[i] ?? 0;
    cur += c; e0 = en[i] ?? e0;
  }
  flush();
  return out.length ? out : null;
}

async function forcedAlign(audioUrl: string, narration: string) {
  const audio = await fetch(audioUrl);
  if (!audio.ok) throw new Error(`audio ${audio.status}`);
  const fd = new FormData();
  fd.append("file", new Blob([await audio.arrayBuffer()], { type: "audio/mpeg" }), "voice.mp3");
  fd.append("text", String(narration).replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim());
  const r = await fetch("https://api.elevenlabs.io/v1/forced-alignment", { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY") }, body: fd });
  if (!r.ok) throw new Error(`ElevenLabs alineado ${r.status}: ${(await r.text()).slice(0, 150)}`);
  const d = await r.json();
  // deno-lint-ignore no-explicit-any
  const words = (d.words ?? []).filter((w: any) => String(w.text ?? "").trim()).map((w: any) => ({ w: String(w.text).trim(), s: Number(w.start), e: Number(w.end) }));
  return words.length ? words : null;
}

// ---------- Paso: voz (por lotes) ----------
// Frases que hunden la retención en los Shorts (datos del 14-nov: la gente se va justo ahí). Se quitan solas antes de grabar.
const BAD_SHORT_LINE = /(s[ií]gueme|s[ií]guenos|\bsigue (el|al|para)\b|suscr[ií]bete|qu[eé]date para|parte \d|ma[ñn]ana,? (otra|m[aá]s)|^primero,|te (dejo|guardo) .*(para el )?final|(va|queda|guardo) (para el|al) final|la (m[aá]s|historia m[aá]s|curiosidad m[aá]s) [^.]* (va |queda )?(para el|al) final|lo sabr[aá]s (al|en el) final|lo (m[aá]s )?(fuerte|raro|loco|incre[ií]ble)[^.]*(al|viene al|llega al) final|(la|el) [uú]ltim[oa] (dato|curiosidad|respuesta|pista|rareza)?[^.]*es (la|el) m[aá]s|lo sabr[aá]s en la [uú]ltima|\bstay (until|till|to) the end|wait for the (last|end)|\bsubscribe\b|\bfollow (for|me)|comentario|^m[aá]s (historias|guerras|curiosidades|inventos|animales|datos|fugas)\b|\baqu[ií]\.$)/i;
// En la última escena, además, fuera las preguntas al espectador («¿Habrías…?», «¿Fue suerte o…?»): rompen el bucle
// deno-lint-ignore no-explicit-any
function cleanShortScript(script: any) {
  const removed: string[] = [];
  const all = script?.scenes ?? [];
  // deno-lint-ignore no-explicit-any
  const scenes = all.map((sc: any, i: number) => {
    const last = i === all.length - 1;
    // deno-lint-ignore no-explicit-any
    const shots = (sc.shots ?? []).filter((sh: any) => { const t = String(sh.line ?? "").trim(); const bad = BAD_SHORT_LINE.test(t) || (last && /\?\s*$/.test(t)); if (bad) removed.push(t); return !bad; });
    // deno-lint-ignore no-explicit-any
    return { ...sc, shots, narration: shots.map((sh: any) => String(sh.line ?? "").trim()).join(" ") };
  // deno-lint-ignore no-explicit-any
  }).filter((sc: any) => sc.shots.length);
  return { script: { ...script, scenes }, removed };
}

async function stepVoice(job: Job) {
  const v = await getVideo(job.video_id);
  if (!job.payload?.cont && v.format === "short" && Array.isArray(v.script?.scenes)) {
    const { script, removed } = cleanShortScript(v.script);
    if (removed.length && script.scenes.length) {
      v.script = script; await sb.from("videos").update({ script }).eq("id", v.id);
      await log(job, `Guion: quitadas ${removed.length} frase(s) que hacen irse a la gente («${removed.map((x) => x.slice(0, 50)).join("» · «")}»)`);
    }
  }
  if (!job.payload?.cont) {
    // Se reaprovecha la voz, los efectos y las imágenes de lo que no ha cambiado desde el último montaje
    const { data: old } = await sb.from("scenes").select("narration,audio_url,audio_duration,words,sfx_prompt,sfx_url,shots").eq("video_id", v.id);
    const norm = (t: unknown) => String(t ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    // deno-lint-ignore no-explicit-any
    const oldVoice = new Map<string, any>(); const byLine = new Map<string, any>(); const byVisual = new Map<string, any>();
    for (const o of old ?? []) {
      if (o.audio_url) oldVoice.set(norm(o.narration), o);
      for (const sh of o.shots ?? []) {
        if (!sh.media_url || sh.visual_type === "reframe") continue;
        byLine.set(`${sh.visual_type}|${norm(sh.line)}`, sh);
        const vk = norm(sh.visual_prompt || sh.archive_query || sh.stock_query);
        if (vk) byVisual.set(`${sh.visual_type}|${vk}`, sh);
      }
    }
    let reusedVoice = 0, reusedShots = 0;
    // deno-lint-ignore no-explicit-any
    const rows = (v.script?.scenes ?? []).map((raw: any, i: number) => {
      const s = normalizeScene({ ...raw, n: i + 1 });
      const sfx = v.channel.sfx_enabled && s.sfx && String(s.sfx).trim() ? String(s.sfx).trim() : null;
      // deno-lint-ignore no-explicit-any
      const shots = s.shots.map((sh: any) => {
        if (sh.visual_type === "reframe") return sh;
        const m = byLine.get(`${sh.visual_type}|${norm(sh.line)}`) ?? byVisual.get(`${sh.visual_type}|${norm(sh.visual_prompt || sh.archive_query || sh.stock_query)}`);
        if (!m) return sh;
        reusedShots++;
        return { ...sh, media_url: m.media_url, media_kind: m.media_kind, fit: m.fit ?? "cover", reframe: m.reframe ?? null, credit: m.credit ?? null, gen: m.gen ?? null };
      });
      // deno-lint-ignore no-explicit-any
      const allMedia = shots.every((x: any) => x.media_url);
      const pv = oldVoice.get(norm(s.narration));
      if (pv) reusedVoice++;
      return { video_id: v.id, n: i + 1, narration: s.narration, visual_prompt: s.visual_prompt, visual_type: ["ai", "stock_photo", "stock_video"].includes(s.visual_type) ? s.visual_type : "ai", stock_query: s.shots[0].stock_query, shots, keywords: s.keywords, sfx_prompt: sfx,
        ...(pv ? { audio_url: pv.audio_url, audio_duration: pv.audio_duration, words: pv.words } : {}),
        ...(pv && sfx && pv.sfx_prompt === sfx && pv.sfx_url ? { sfx_url: pv.sfx_url } : {}),
        ...(allMedia ? { media_url: shots[0].media_url, media_kind: shots[0].media_kind } : {}) };
    });
    if (!rows.length) throw new UserError("El guion no tiene escenas");
    await sb.from("scenes").delete().eq("video_id", v.id);
    await sb.from("scenes").insert(rows);
    await sb.from("videos").update({ stage: "Generando voz", progress: 2, error: null, credits: [], analysis: null }).eq("id", v.id);
    if (reusedVoice || reusedShots) await log(job, `Se reaprovechan ${reusedVoice} escenas de voz y ${reusedShots} imágenes del montaje anterior`);
  }
  const voice = v.channel.voice_id || "JBFqnCBsd6RMkjVDRZzb";
  const ch = v.channel;
  const fish = ch.voice_provider === "fish";
  if (fish && !ch.fish_voice_id) throw new UserError("El canal usa Fish Audio pero no tiene voz elegida. Pon el ID de la voz en el canal.");
  const { data: pending } = await sb.from("scenes").select("*").eq("video_id", v.id).is("audio_url", null).order("n").limit(fish ? 4 : 8);
  let chars = 0; let fishBytes = 0; let sttSec = 0;
  const own = ch.voice_provider === "modal" && !!KEYS["MODAL_TOKEN_SECRET"];
  let ownSec = 0;
  for (const s of pending ?? []) {
    // Voz propia (Modal): casi gratis; si falla, esa escena se hace con ElevenLabs para no parar el vídeo
    if (own) {
      try {
        const t = await modalTts(plain(s.narration), String(ch.language ?? "es").slice(0, 2), { ref_url: ch.voice_options?.ref_url ?? undefined, ref_start: ch.voice_options?.ref_start ?? undefined, exaggeration: ch.voice_options?.exaggeration ?? undefined });
        const url = await upload(`${v.id}/a_${String(s.n).padStart(3, "0")}_${Date.now()}.mp3`, t.bytes, "audio/mpeg");
        // Los tiempos de Whisper se ajustan a las palabras exactas del guion (subtítulos sin erratas)
        await sb.from("scenes").update({ audio_url: url, audio_duration: t.duration, words: t.words.length ? alignWords(plain(s.narration), t.words, t.duration) : null }).eq("id", s.id);
        ownSec += t.duration;
        continue;
      } catch (e) { if (e instanceof OverBudget) throw e; await log(job, `Escena ${s.n}: voz propia no disponible (${(e as Error).message.slice(0, 120)}); se usa ElevenLabs`, "warn"); }
    }
    if (fish) {
      // Fish Audio: voz por escena y tiempos por palabra con la transcripción de OpenAI (si falla, el montaje los estima)
      const text = plain(s.narration);
      const bytes = await fishTts(text, ch.fish_voice_id, FISH_MODEL);
      const url = await upload(`${v.id}/a_${String(s.n).padStart(3, "0")}_${Date.now()}.mp3`, bytes, "audio/mpeg");
      // deno-lint-ignore no-explicit-any
      let t: any = null;
      if (KEYS["OPENAI_API_KEY"]) {
        try { t = await whisperWords(bytes, text, ch.language); sttSec += t.duration; } catch (e) { await log(job, `Escena ${s.n}: sin tiempos por palabra (${(e as Error).message || (e as Error).constructor.name}); se estiman`, "warn"); }
      }
      await sb.from("scenes").update({ audio_url: url, audio_duration: t?.duration ?? bytes.length / 16000, words: t?.words ?? null }).eq("id", s.id);
      fishBytes += new TextEncoder().encode(text).length;
      continue;
    }
    await reserve("tts_chars", s.narration.length);
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}/with-timestamps?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({ text: s.narration, model_id: "eleven_v3", language_code: v.channel.language }),
    });
    if (!r.ok) { await unreserve("tts_chars", s.narration.length); await elevenFail(r, "voz"); }
    const d = await r.json();
    const ends: number[] = d.alignment?.character_end_times_seconds ?? [];
    const url = await upload(`${v.id}/a_${String(s.n).padStart(3, "0")}_${Date.now()}.mp3`, b64ToBytes(d.audio_base64), "audio/mpeg");
    await sb.from("scenes").update({ audio_url: url, audio_duration: ends.length ? ends[ends.length - 1] : null, words: wordsFromAlignment(d.alignment) }).eq("id", s.id);
    chars += s.narration.length;
  }
  const { count: total } = await sb.from("scenes").select("id", { count: "exact", head: true }).eq("video_id", v.id);
  const { count: left } = await sb.from("scenes").select("id", { count: "exact", head: true }).eq("video_id", v.id).is("audio_url", null);
  await bumpUsage(v.id, { tts_chars: chars, ...(ownSec ? { own_tts_sec: Math.round(ownSec) } : {}), ...(fishBytes ? { fish_bytes: fishBytes } : {}), ...(sttSec ? { stt_sec: Math.round(sttSec) } : {}) }, { progress: Math.round(2 + 33 * (1 - (left ?? 0) / Math.max(total ?? 1, 1))) });
  if ((left ?? 0) > 0) await enqueue("voice", { video_id: v.id, payload: { cont: true } });
  else { await enqueue("audio", { video_id: v.id }); await log(job, "Voz terminada"); }
}

// ---------- Paso: música y efectos de sonido (ElevenLabs) ----------
async function elevenFail(r: Response, what: string): Promise<never> {
  const t = (await r.text()).slice(0, 200);
  if (r.status === 401 && /quota|credits|limit/i.test(t) || /quota_exceeded/i.test(t)) throw new UserError("ElevenLabs se ha quedado sin créditos. Recárgalos y vuelve a lanzar el vídeo.");
  throw new Error(`ElevenLabs ${what} ${r.status}: ${t}`);
}
async function elevenMusic(prompt: string, seconds: number) {
  await reserve("music_sec", seconds);
  const r = await fetch(`https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, music_length_ms: Math.round(Math.min(600, Math.max(10, seconds)) * 1000), model_id: MUSIC_MODEL, force_instrumental: true }),
  });
  if (!r.ok) { await unreserve("music_sec", seconds); await elevenFail(r, "música"); }
  return new Uint8Array(await r.arrayBuffer());
}
async function elevenSfx(text: string, seconds = 2.5) {
  await reserve("sfx", 1);
  const r = await fetch(`https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify({ text, model_id: SFX_MODEL, duration_seconds: Math.max(0.5, Math.min(22, seconds)), prompt_influence: 0.5 }),
  });
  if (!r.ok) { await unreserve("sfx", 1); await elevenFail(r, "efecto"); }
  return new Uint8Array(await r.arrayBuffer());
}
async function stepAudio(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel; const short = ch.format === "short";
  // 1) Banda sonora
  if (!job.payload?.music_done) {
    await sb.from("videos").update({ stage: "Componiendo música", progress: 36 }).eq("id", v.id);
    const { data: sc } = await sb.from("scenes").select("audio_duration").eq("video_id", v.id);
    const voiceSec = (sc ?? []).reduce((a, s) => a + Number(s.audio_duration ?? 4) + 0.35, 0);
    let musicSec = 0;
    if (ch.music_mode === "video") {
      const prompt = v.script?.music_prompt || ch.music_style || `subtle instrumental background score for a ${ch.niche} documentary, unobtrusive under narration`;
      // La pista anterior vale si es la misma música y dura lo suficiente (se ahorra volver a componerla)
      const meta = v.script?.music_meta;
      const need = short ? voiceSec + 0.5 : Math.min(voiceSec, 170);
      // Biblioteca musical del canal: se componen como mucho MUSIC_LIBRARY pistas por canal y después se van rotando (componer es lo más caro de ElevenLabs)
      const { data: lib } = await sb.from("videos").select("music_url,script,updated_at").eq("channel_id", ch.id).neq("id", v.id).not("music_url", "is", null).order("updated_at", { ascending: false }).limit(80);
      // Pista → su descripción y duración (de la primera vez que se compuso)
      const info = new Map<string, { prompt: string; sec: number }>();
      for (const x of lib ?? []) { const u = String(x.music_url), m = x.script?.music_meta; if (!info.has(u) || (m?.prompt && !m?.library)) info.set(u, { prompt: String(m?.prompt ?? ""), sec: Number(m?.sec ?? 60) }); }
      const tracks = [...info.keys()];
      if (v.music_url && meta?.prompt === prompt && Number(meta?.sec) >= need) {
        await log(job, "Se reaprovecha la música del montaje anterior");
      } else if (tracks.length >= MUSIC_LIBRARY && (short || tracks.some((t) => info.get(t)!.sec >= 120)) &&
                 tracks.some((t) => !(lib ?? []).slice(0, Number(ch.render_style?.music_fresh ?? 2)).map((x) => String(x.music_url)).includes(t) && (short || info.get(t)!.sec >= 120))) {
        // La pista de la biblioteca que mejor encaja con el tono del vídeo, sin repetir las últimas usadas
        // (render_style.music_fresh = cuántos vídeos seguidos sin repetir pista; si no queda ninguna libre, se compone una nueva:
        // repetir el mismo audio en muchos Shorts es una señal de contenido en serie para YouTube)
        const recent = (lib ?? []).slice(0, Number(ch.render_style?.music_fresh ?? 2)).map((x) => String(x.music_url));
        const words = (t: string) => new Set(t.toLowerCase().split(/[^a-záéíóúñü]+/).filter((w) => w.length > 3));
        const want = words(prompt);
        const score = (t: string) => { const w = words(info.get(t)!.prompt); let n = 0; for (const x of want) if (w.has(x)) n++; return n / Math.max(1, want.size); };
        const pool = tracks.filter((t) => !recent.includes(t) && (short || info.get(t)!.sec >= 120));
        const pick = (pool.length ? pool : tracks).sort((a, b) => score(b) - score(a))[0];
        await sb.from("videos").update({ music_url: pick, script: { ...v.script, music_meta: { prompt, sec: 180, library: true } } }).eq("id", v.id);
        await log(job, "Música de la biblioteca del canal (sin coste)");
      } else {
        // Largos: pistas de 3 min (se repiten con fundidos). Shorts: solo lo que dura el vídeo (componer cuesta por segundo)
        musicSec = short ? Math.min(90, Math.ceil(need + 3)) : 180;
        const bytes = await elevenMusic(`${prompt}. Instrumental only, no vocals, mix leaves space for a voiceover.`, musicSec);
        const url = await upload(`${v.id}/music_${Date.now()}.mp3`, bytes, "audio/mpeg");
        await sb.from("videos").update({ music_url: url, script: { ...v.script, music_meta: { prompt, sec: musicSec } } }).eq("id", v.id);
      }
    } else if (ch.music_mode === "channel" && !ch.generated_music_url) {
      const prompt = ch.music_style || `signature instrumental background theme for a YouTube channel about ${ch.niche}, unobtrusive under narration`;
      musicSec = 180;
      const bytes = await elevenMusic(`${prompt}. Instrumental only, no vocals, loopable, mix leaves space for a voiceover.`, musicSec);
      const url = await upload(`channels/${ch.id}/theme.mp3`, bytes, "audio/mpeg");
      await sb.from("channels").update({ generated_music_url: url }).eq("id", ch.id);
    }
    if (musicSec) await bumpUsage(v.id, { music_sec: Math.round(musicSec) });
    await enqueue("audio", { video_id: v.id, payload: { music_done: true } });
    return;
  }
  // 2) Efectos de sonido, por lotes
  await sb.from("videos").update({ stage: "Diseño de sonido", progress: 40 }).eq("id", v.id);
  const { data: pending } = await sb.from("scenes").select("id,n,sfx_prompt").eq("video_id", v.id).not("sfx_prompt", "is", null).is("sfx_url", null).order("n").limit(6);
  let newSfx = 0;
  for (const s of pending ?? []) {
    const k = sfxKey(s.sfx_prompt);
    const path = `channels/${ch.id}/sfx/${k}.mp3`;
    const { data: ex } = await sb.storage.from("media").list(`channels/${ch.id}/sfx`, { search: `${k}.mp3` });
    let url = sb.storage.from("media").getPublicUrl(path).data.publicUrl;
    if (!(ex ?? []).some((f) => f.name === `${k}.mp3`)) { url = await upload(path, await elevenSfx(SFX_LIB[k]), "audio/mpeg"); newSfx++; }
    await sb.from("scenes").update({ sfx_url: url }).eq("id", s.id);
  }
  if (newSfx) await bumpUsage(v.id, { sfx: newSfx });
  const { count: left } = await sb.from("scenes").select("id", { count: "exact", head: true }).eq("video_id", v.id).not("sfx_prompt", "is", null).is("sfx_url", null);
  if ((left ?? 0) > 0) await enqueue("audio", { video_id: v.id, payload: { music_done: true } });
  else { await enqueue("visuals", { video_id: v.id }); await log(job, "Música y efectos terminados"); }
}

// ---------- Paso: imágenes y vídeo de stock (por lotes) ----------
async function aiImage(prompt: string, short: boolean, quality = "medium") {
  const uk = quality === "low" ? "ai_images_low" : "ai_images";
  await reserve(uk, 1);
  const r = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { Authorization: `Bearer ${key("OPENAI_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-image-2", prompt, size: short ? "1024x1536" : "1536x1024", quality, n: 1, output_format: "jpeg", output_compression: 90 }),
  });
  if (!r.ok) { await unreserve(uk, 1); const t = (await r.text()).slice(0, 200); if (/insufficient_quota|billing|exceeded your current quota|no credits/i.test(t)) throw new UserError("OpenAI se ha quedado sin crédito. Recárgalo y vuelve a lanzar el vídeo."); throw new Error(`OpenAI ${r.status}: ${t}`); }
  const d = await r.json();
  return b64ToBytes(d.data[0].b64_json);
}
let OPENAI_DOWN = false, FLUX_DOWN = false;
// Sin ningún proveedor de imágenes IA disponible (sin clave o sin crédito): se usan fotos reales y acercamientos
const aiDown = () => (OPENAI_DOWN || !KEYS["OPENAI_API_KEY"]) && (FLUX_DOWN || !KEYS["FAL_KEY"]);
const creditError = (e: unknown) => /sin crédito|sin cr[eé]dito|locked|no credits|insufficient_quota|billing|exceeded your current quota|\(40[13]\)/i.test(String((e as Error)?.message ?? e));
// Si el filtro de OpenAI rechaza el prompt, se reintenta una vez con una versión suavizada
const SOFTEN = /\b(half-starved|starv\w*|gaunt|emaciated|wounded|injur\w*|blood\w*|corpse\w*|dead|dying|kill\w*|gun\w*|rifle\w*|weapon\w*|ammunition|ammo|artillery|shell\w*|bomb\w*|explosi\w*|battle\w*|combat|smoking ridge|war-torn|warfare|trooper\w*|military)\b/gi;
// Escenas en calidad baja (casi igual en el móvil, unas 3 veces más barata); las miniaturas siguen en media
const SCENE_QUALITY = "low";
async function safeImage(prompt: string, short: boolean, quality = "medium"): Promise<Uint8Array | null> {
  try { return await aiImage(prompt, short, quality); } catch (e) {
    if (!/safety|rejected|content_policy|moderation/i.test(String((e as Error).message))) throw e;
  }
  const soft = prompt.replace(SOFTEN, "").replace(/\s{2,}/g, " ") + " Family-friendly, peaceful, non-violent scene: no weapons, no injuries, no suffering.";
  try { return await aiImage(soft, short, quality); } catch (e) {
    if (!/safety|rejected|content_policy|moderation/i.test(String((e as Error).message))) throw e;
    return null;
  }
}
// Pixabay: fotos y vídeos reales gratis (alternativa o complemento a Pexels)
async function pixabay(kind: "photo" | "video", query: string, short: boolean, used: Set<string>) {
  if (!KEYS["PIXABAY_API_KEY"]) return null;
  const base = kind === "photo" ? "https://pixabay.com/api/" : "https://pixabay.com/api/videos/";
  const q = new URLSearchParams({ key: KEYS["PIXABAY_API_KEY"], q: query.slice(0, 95), per_page: "20", safesearch: "true", ...(kind === "photo" ? { image_type: "photo", orientation: short ? "vertical" : "horizontal" } : {}) });
  const r = await fetch(`${base}?${q}`);
  if (!r.ok) throw new Error(`Pixabay ${r.status}`);
  const d = await r.json();
  if (kind === "photo") {
    // deno-lint-ignore no-explicit-any
    const p = (d.hits ?? []).map((x: any) => x.largeImageURL).find((x: string) => x && !used.has(x));
    return p ? { url: p, kind: "image" } : null;
  }
  // deno-lint-ignore no-explicit-any
  for (const h of d.hits ?? []) { const f = h.videos?.large?.url || h.videos?.medium?.url; if (f && !used.has(f)) return { url: f, kind: "video" }; }
  return null;
}
async function pexels(kind: "photo" | "video", query: string, short: boolean, used: Set<string>) {
  const orientation = short ? "portrait" : "landscape";
  const u = kind === "photo" ? `https://api.pexels.com/v1/search?per_page=15&orientation=${orientation}&query=${encodeURIComponent(query)}` : `https://api.pexels.com/videos/search?per_page=15&orientation=${orientation}&query=${encodeURIComponent(query)}`;
  const r = await fetch(u, { headers: { Authorization: key("PEXELS_API_KEY") } });
  if (!r.ok) throw new Error(`Pexels ${r.status}`);
  const d = await r.json();
  if (kind === "photo") {
    // deno-lint-ignore no-explicit-any
    const p = (d.photos ?? []).map((x: any) => x.src?.large2x).find((x: string) => x && !used.has(x));
    return p ? { url: p, kind: "image" } : null;
  }
  // deno-lint-ignore no-explicit-any
  for (const vid of d.videos ?? []) {
    // deno-lint-ignore no-explicit-any
    const files = (vid.video_files ?? []).filter((f: any) => f.file_type === "video/mp4" && f.width && f.height).sort((a: any, b: any) => Math.abs((short ? a.height : a.width) - 1920) - Math.abs((short ? b.height : b.width) - 1920));
    if (files[0] && !used.has(files[0].link)) return { url: files[0].link, kind: "video" };
  }
  return null;
}
// Fotos históricas de Wikimedia Commons con licencia libre (dominio público, CC0, CC BY, CC BY-SA)
const stripHtml = (h: unknown) => String(h ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
// Palabras que no sirven para saber si una foto es la buena
const STOP = new Set("the of and in on at to a an with for from by photo photograph photography picture image archive archival footage film original public domain close up closeup portrait historic historical old vintage black white view scene".split(" "));
// Une identificadores como «U-995», «U 995» o «U-boat» en una sola palabra («u995», «uboat») para poder compararlos
const normTxt = (q: string) => String(q ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\b([a-z]{1,3})[- ]?(\d{1,4}|boat)\b/g, "$1$2");
const keyWords = (q: string) => normTxt(q).split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
// Proporción de palabras clave de la búsqueda que aparecen en el título y la descripción de la foto
function matchScore(query: string, text: string) {
  const k = keyWords(query); if (!k.length) return 0;
  const t = " " + normTxt(text).replace(/[^a-z0-9]+/g, " ") + " ";
  const named = k.filter((w) => !/^\d+s?$/.test(w));
  const has = (w: string) => t.includes(" " + w) || t.includes(w + " ");
  const hits = named.filter(has).length;
  // Un identificador exacto (U-995, HMS Hood 51...) basta para dar la foto por buena
  if (named.some((w) => /[a-z]/.test(w) && /\d/.test(w) && has(w))) return Math.max(0.75, named.length ? hits / named.length : 0);
  return named.length ? hits / named.length : 0;
}
async function commons(query: string, used: Set<string>) {
  const u = new URL("https://commons.wikimedia.org/w/api.php");
  u.search = new URLSearchParams({ action: "query", format: "json", generator: "search", gsrsearch: `${query} filetype:bitmap`, gsrnamespace: "6", gsrlimit: "15", prop: "imageinfo", iiprop: "url|size|mime|extmetadata", iiurlwidth: "2000" }).toString();
  const r = await fetch(u, { headers: { "User-Agent": "FacelessStudio/1.0 (https://github.com/indoorwall/faceless-render)" } });
  if (!r.ok) throw new Error(`Wikimedia ${r.status}`);
  const d = await r.json();
  // deno-lint-ignore no-explicit-any
  const pages: any[] = Object.values(d?.query?.pages ?? {}).sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0));
  // Solo se acepta una foto si su título o descripción encaja de verdad con lo que se busca (nada de fotos al azar)
  // deno-lint-ignore no-explicit-any
  let best: any = null; let bestScore = 0;
  for (const p of pages) {
    const ii = p.imageinfo?.[0]; if (!ii) continue;
    const md = ii.extmetadata ?? {};
    const lic = stripHtml(md.LicenseShortName?.value);
    if (!/^(public domain|pd|cc0|cc by)/i.test(lic) || /nc|nd/i.test(lic)) continue;
    if (!/image\/(jpeg|png)/.test(ii.mime ?? "") || (ii.width ?? 0) < 700) continue;
    const url = ii.thumburl || ii.url;
    if (!url || used.has(url)) continue;
    const text = `${p.title} ${stripHtml(md.ObjectName?.value)} ${stripHtml(md.ImageDescription?.value).slice(0, 600)} ${stripHtml(md.Categories?.value)}`;
    const sc = matchScore(query, text);
    if (sc > bestScore) {
      bestScore = sc;
      const artist = stripHtml(md.Artist?.value).slice(0, 80) || "Autor desconocido";
      best = { url, kind: "image", fit: "contain", match: sc, credit: { title: stripHtml(md.ObjectName?.value || p.title?.replace(/^File:/, "")).slice(0, 90), author: artist, license: lic, source: ii.descriptionurl } };
    }
  }
  const need = keyWords(query).filter((w) => !/^\d+s?$/.test(w)).length <= 2 ? 1 : 0.5;
  if (!best || bestScore < need) return null;
  // Copia propia: Wikimedia corta las descargas masivas (429) y el montaje fallaba
  try {
    const r2 = await fetch(best.url, { headers: { "User-Agent": "FacelessStudio/1.0 (https://github.com/indoorwall/faceless-render)" } });
    if (r2.ok) {
      const bytes = new Uint8Array(await r2.arrayBuffer());
      const h = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(best.url)))).map((b) => b.toString(16).padStart(2, "0")).join("");
      const png = /\.png/i.test(best.url);
      best.src = best.url;
      best.url = await upload(`commons/${h}.${png ? "png" : "jpg"}`, bytes, png ? "image/png" : "image/jpeg");
    }
  } catch (_) { /* se usa el enlace original */ }
  return best;
}
// Vídeo real gratis (sin clave): Wikimedia Commons y NASA. Se guarda una copia propia (Wikimedia corta las descargas masivas)
const UA = { "User-Agent": "FacelessStudio/1.0 (https://github.com/indoorwall/faceless-render)" };
async function copyVideo(url: string, tag: string) {
  const head = await fetch(url, { method: "HEAD", headers: UA }).catch(() => null);
  const len = Number(head?.headers.get("content-length") ?? 0);
  if (len > 60e6) return null; // demasiado grande para copiarlo en la función
  const r = await fetch(url, { headers: UA });
  if (!r.ok) return null;
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > 60e6) return null;
  const webm = /\.webm/i.test(url);
  const h = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(url)))).map((b) => b.toString(16).padStart(2, "0")).join("");
  return await upload(`${tag}/${h}.${webm ? "webm" : "mp4"}`, bytes, webm ? "video/webm" : "video/mp4");
}
async function commonsVideo(query: string, used: Set<string>) {
  const u = new URL("https://commons.wikimedia.org/w/api.php");
  u.search = new URLSearchParams({ action: "query", format: "json", generator: "search", gsrsearch: `${query} filetype:video`, gsrnamespace: "6", gsrlimit: "15", prop: "videoinfo", viprop: "url|size|mime|extmetadata|derivatives" }).toString();
  const r = await fetch(u, { headers: UA });
  if (!r.ok) throw new Error(`Wikimedia ${r.status}`);
  const d = await r.json();
  // deno-lint-ignore no-explicit-any
  const pages: any[] = Object.values(d?.query?.pages ?? {}).sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0));
  // deno-lint-ignore no-explicit-any
  let best: any = null; let bestScore = 0;
  for (const p of pages) {
    const vi = p.videoinfo?.[0]; if (!vi) continue;
    const md = vi.extmetadata ?? {};
    const lic = stripHtml(md.LicenseShortName?.value);
    if (!/^(public domain|pd|cc0|cc by)/i.test(lic) || /nc|nd/i.test(lic)) continue;
    if (Number(vi.duration ?? md.Duration?.value ?? 0) > 1800) continue;
    // deno-lint-ignore no-explicit-any
    const ders: any[] = (vi.derivatives ?? []).filter((x: any) => /webm|mp4/.test(String(x.type)) && Number(x.height ?? 0) >= 360 && Number(x.height ?? 0) <= 1080);
    ders.sort((a, b) => Math.abs(Number(a.height) - 720) - Math.abs(Number(b.height) - 720));
    const url = ders[0]?.src || (/webm|mp4/.test(vi.mime ?? "") && (vi.size ?? 0) < 60e6 ? vi.url : null);
    if (!url || used.has(url)) continue;
    const text = `${p.title} ${stripHtml(md.ObjectName?.value)} ${stripHtml(md.ImageDescription?.value).slice(0, 600)} ${stripHtml(md.Categories?.value)}`;
    const sc = matchScore(query, text);
    if (sc > bestScore) { bestScore = sc; best = { url, kind: "video", fit: "cover", match: sc, credit: { title: stripHtml(md.ObjectName?.value || p.title?.replace(/^File:/, "")).slice(0, 90), author: stripHtml(md.Artist?.value).slice(0, 80) || "Autor desconocido", license: lic, source: vi.descriptionurl } }; }
  }
  const need = keyWords(query).filter((w) => !/^\d+s?$/.test(w)).length <= 2 ? 1 : 0.5;
  if (!best || bestScore < need) return null;
  const own = await copyVideo(best.url, "commons_v").catch(() => null);
  if (!own) return null;
  best.src = best.url; best.url = own;
  return best;
}
async function nasaVideo(query: string, used: Set<string>) {
  const r = await fetch(`https://images-api.nasa.gov/search?media_type=video&q=${encodeURIComponent(query)}`);
  if (!r.ok) throw new Error(`NASA ${r.status}`);
  const d = await r.json();
  for (const it of (d?.collection?.items ?? []).slice(0, 10)) {
    const meta = it.data?.[0] ?? {};
    if (matchScore(query, `${meta.title ?? ""} ${String(meta.description ?? "").slice(0, 600)} ${(meta.keywords ?? []).join(" ")}`) < 0.5) continue;
    const m = await fetch(it.href).then((x) => x.ok ? x.json() : []).catch(() => []);
    // deno-lint-ignore no-explicit-any
    const files: string[] = (m as any[]).filter((x) => typeof x === "string" && /\.mp4$/i.test(x));
    const pick = files.find((x) => /~mobile\.mp4$/i.test(x)) ?? files.find((x) => /~small\.mp4$/i.test(x)) ?? files.find((x) => /~medium\.mp4$/i.test(x));
    if (!pick || used.has(pick)) continue;
    const own = await copyVideo(pick.replace(/^http:/, "https:"), "nasa_v").catch(() => null);
    if (!own) continue;
    return { url: own, src: pick, kind: "video", fit: "cover", credit: { title: String(meta.title ?? "NASA").slice(0, 90), author: "NASA", license: "Public domain", source: `https://images.nasa.gov/details/${meta.nasa_id}` } };
  }
  return null;
}
// Animación con IA (fal.ai, cola asíncrona): convierte la imagen de un plano marcado con «animate» en un clip de 5 s
async function falVideoModel() {
  const { data } = await sb.from("app_config").select("value").eq("key", "fal_video_model").maybeSingle();
  return String(data?.value ?? "fal-ai/kling-video/v1.6/standard/image-to-video");
}
// Devuelve true si queda alguna animación en curso
// deno-lint-ignore no-explicit-any
async function animateShots(job: Job, v: any, short: boolean) {
  if (!KEYS["FAL_KEY"]) return false;
  const { data: scs } = await sb.from("scenes").select("id,n,shots").eq("video_id", v.id).order("n");
  let pending = false; const model = await falVideoModel();
  const H = { Authorization: `Key ${key("FAL_KEY")}`, "Content-Type": "application/json" };
  for (const sc of scs ?? []) {
    let changed = false;
    for (const sh of sc.shots ?? []) {
      if (!sh.animate || sh.anim_done || !sh.media_url || sh.media_kind === "video") continue;
      try {
        if (!sh.anim_req) {
          await reserve("fal_video", 1);
          const prompt = `${String(sh.anim_prompt || sh.visual_prompt || sh.line).slice(0, 400)}. Subtle cinematic motion, slow camera push-in, natural movement (wind, snow, clouds), no text, no new objects.`;
          const r = await fetch(`https://queue.fal.run/${model}`, { method: "POST", headers: H, body: JSON.stringify({ prompt, image_url: String(sh.media_url).split("?")[0], duration: "5", aspect_ratio: short ? "9:16" : "16:9" }) });
          if (!r.ok) { await unreserve("fal_video", 1); throw new Error(`fal vídeo ${r.status}: ${(await r.text()).slice(0, 160)}`); }
          const q = await r.json();
          sh.anim_req = { status_url: q.status_url, response_url: q.response_url, at: Date.now() };
          changed = true; pending = true; continue;
        }
        const st = await fetch(sh.anim_req.status_url, { headers: H }).then((x) => x.json());
        if (st.status === "COMPLETED") {
          const res = await fetch(sh.anim_req.response_url, { headers: H }).then((x) => x.json());
          const url = res?.video?.url;
          if (!url) throw new Error("fal vídeo sin resultado");
          const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
          const own = await upload(`${v.id}/anim_${String(sc.n).padStart(3, "0")}_${(sc.shots ?? []).indexOf(sh)}_${Date.now()}.mp4`, bytes, "video/mp4");
          Object.assign(sh, { still_url: sh.media_url, media_url: own, media_kind: "video", fit: "cover", reframe: null, anim_done: true });
          changed = true;
        } else if (Date.now() - Number(sh.anim_req.at ?? 0) > 20 * 60e3) {
          sh.anim_done = true; sh.anim_error = "tiempo agotado"; changed = true;
        } else pending = true;
      } catch (e) {
        if (e instanceof OverBudget) throw e;
        sh.anim_done = true; sh.anim_error = String((e as Error).message ?? e).slice(0, 200); changed = true;
        await log(job, `No se pudo animar el plano «${String(sh.line).slice(0, 50)}»: se queda la imagen fija (${sh.anim_error})`, "warn");
      }
    }
    if (changed) await sb.from("scenes").update({ shots: sc.shots }).eq("id", sc.id);
  }
  return pending;
}
// Prompt de imagen siempre con contexto: nunca se genera a partir de la frase suelta (salían imágenes sin relación)
// deno-lint-ignore no-explicit-any
function ctxPrompt(sh: any, v: any, ch: any) {
  const base = String(sh.visual_prompt || [sh.archive_query, sh.stock_query].filter(Boolean).join(", ")).trim();
  const story = v.script?.title || v.title || v.idea_title;
  const hist = sh.visual_type === "archive" ? " Period-accurate historical recreation in a painterly documentary illustration style (clearly an illustration, not a fake photograph)." : "";
  return `${base ? base + ". " : ""}This image illustrates the moment narrated as: "${sh.line}", in the true story "${story}"${v.idea_angle ? ` (${String(v.idea_angle).slice(0, 200)})` : ""}. Show only what fits this story, its place and its era; nothing modern or unrelated.${hist} Style: ${ch.style_prompt ?? "cinematic documentary still, realistic lighting"}. No text, no watermarks, no logos.`;
}
async function stepVisuals(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel; const short = ch.format === "short";
  // FLUX (fal.ai) para los planos IA; OpenAI solo para el primero del vídeo (el gancho)
  const fluxOn = (ch.image_provider === "flux" || OPENAI_DOWN || !KEYS["OPENAI_API_KEY"]) && !!KEYS["FAL_KEY"] && !FLUX_DOWN;
  // Si en esta ejecución ya se vio que no queda saldo de IA, el vídeo espera sin intentarlo
  if (ch.image_source !== "stock" && (OPENAI_DOWN || FLUX_DOWN) && aiDown()) {
    await sb.from("videos").update({ stage: "Esperando saldo de imágenes IA (recarga fal.ai)", error: null }).eq("id", v.id);
    await enqueue("visuals", { video_id: v.id, delaySec: 2 * 3600 });
    return;
  }
  await sb.from("videos").update({ stage: "Generando imágenes" }).eq("id", v.id);
  const { data: allScenes } = await sb.from("scenes").select("*").eq("video_id", v.id).order("n");
  const used = new Set<string>();
  for (const sc of allScenes ?? []) for (const sh of sc.shots ?? []) { if (sh.media_url) used.add(sh.media_url); if (sh.src) used.add(sh.src); }
  // Tope de imágenes IA por vídeo: el resto, archivo, stock gratis o acercamientos
  const aiCap = fluxOn ? (short ? 10 : 40) : (short ? 6 : 12);
  // deno-lint-ignore no-explicit-any
  let aiUsed = (allScenes ?? []).flatMap((sc: any) => sc.shots ?? []).filter((x: any) => x.gen === "ai" && x.media_url).length;
  let aiBudget = fluxOn ? 5 : 3; let images = 0; let fluxN = 0; let hookImages = 0;
  // Planos sin búsqueda (el guionista a veces no la escribe): Haiku propone una búsqueda en inglés para cada uno, una sola vez por vídeo
  // deno-lint-ignore no-explicit-any
  const noQuery: any[] = [];
  for (const sc of allScenes ?? []) for (const sh of sc.shots ?? []) if (!sh.media_url && sh.visual_type !== "reframe" && !sh.stock_query && !sh.archive_query && !sh.visual_prompt) noQuery.push(sh);
  if (noQuery.length) {
    try {
      const r = await claudeTool(MODEL_CHEAP, "Propones búsquedas de imágenes reales para cada frase de un vídeo. Respondes con la herramienta.", `Vídeo: «${v.title ?? v.idea_title}»\nPara cada frase, una búsqueda en INGLÉS de 2-4 palabras para encontrar una foto o vídeo REAL que la ilustre en un banco de imágenes (sujeto concreto y visible; p. ej. «dog sniffing grass», «rabbit ears close up»). Si la frase es abstracta, usa el sujeto principal del vídeo.\n${noQuery.map((x, i) => `${i}. ${String(x.line).slice(0, 160)}`).join("\n")}`, { name: "busquedas", description: "Una búsqueda por frase", input_schema: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "object", required: ["i", "q"], properties: { i: { type: "integer" }, q: { type: "string" } } } } } } }, 2000);
      for (const it of r.input?.items ?? []) if (noQuery[it.i] && it.q) noQuery[it.i].stock_query = String(it.q).slice(0, 60);
    } catch (_) { /* sin búsquedas: se usa el tema del vídeo */ }
  }
  // Nunca la misma imagen en más de 2 planos seguidos (antes, sin resultado se repetía la anterior y quedaba clavada)
  const reuse = new Map<string, number>();
  for (const sc of allScenes ?? []) for (const sh of sc.shots ?? []) if (sh.media_url) reuse.set(sh.media_url, (reuse.get(sh.media_url) ?? 0) + 1);
  const canReuse = (u?: string) => !!u && (reuse.get(u) ?? 0) < 2;
  // deno-lint-ignore no-explicit-any
  let prev: any = null;
  for (const sc of allScenes ?? []) {
    // deno-lint-ignore no-explicit-any
    const shots: any[] = Array.isArray(sc.shots) && sc.shots.length ? sc.shots : [{ line: sc.narration, visual_type: sc.visual_type, visual_prompt: sc.visual_prompt, stock_query: sc.stock_query }];
    if (sc.media_url) { prev = shots[shots.length - 1]?.media_url ? shots[shots.length - 1] : { media_url: sc.media_url, media_kind: sc.media_kind, fit: "cover" }; continue; }
    if (aiBudget <= 0) break;
    for (const sh of shots) {
      if (sh.media_url) { prev = sh; continue; }
      let type = sh.visual_type as string;
      if (type === "reframe" && (!prev || !canReuse(prev.media_url))) type = sh.stock_query || sh.archive_query ? "stock_photo" : "ai";
      // Gancho: el primer plano del vídeo es siempre una imagen IA en calidad alta (decide si la gente sigue mirando)
      const isHook = sc.n === 1 && shots.indexOf(sh) === 0;
      if (isHook && ch.image_source !== "stock" && type !== "archive") type = "ai";
      if (ch.image_source === "ai" && !["ai", "reframe"].includes(type)) type = "ai";
      if (ch.image_source === "stock" && type === "ai") type = "stock_photo";
      if (type === "ai" && !KEYS["OPENAI_API_KEY"] && !fluxOn) type = "stock_photo";
      if (type === "reframe") { Object.assign(sh, { media_url: prev.media_url, media_kind: prev.media_kind, fit: prev.fit ?? "cover", reframe: sh.reframe ?? { x: 0.5, y: 0.4, zoom: 1.5 } }); reuse.set(prev.media_url, (reuse.get(prev.media_url) ?? 0) + 1); prev = sh; continue; }
      // deno-lint-ignore no-explicit-any
      let media: any = null;
      if (type === "archive") {
        try { media = await commons(sh.archive_query || sh.stock_query || sh.visual_prompt?.split(",")[0] || ch.niche, used); } catch (_) { /* sin resultado: se busca alternativa */ }
        // Las fotos de stock son modernas: para una foto de archivo no sirven
        if (!media && ch.image_source === "stock" && KEYS["PEXELS_API_KEY"]) media = await pexels("photo", sh.archive_query || sh.stock_query || ch.niche, short, used);
      } else if ((type === "stock_photo" || type === "stock_video") && KEYS["PEXELS_API_KEY"]) {
        media = await pexels(type === "stock_video" ? "video" : "photo", sh.stock_query || sh.visual_prompt?.split(",")[0] || v.idea_title, short, used);
        if (!media && type === "stock_video") media = await pexels("photo", sh.stock_query || v.idea_title, short, used);
      }
      // Sin Pexels (o sin resultado): Pixabay y, si no, foto real de Wikimedia Commons con la misma búsqueda
      if (!media && (type === "stock_photo" || type === "stock_video") && KEYS["PIXABAY_API_KEY"]) {
        const q = sh.stock_query || sh.visual_prompt?.split(",")[0] || v.idea_title;
        try { media = await pixabay(type === "stock_video" ? "video" : "photo", q, short, used); if (!media && type === "stock_video") media = await pixabay("photo", q, short, used); } catch (_) { /* sigue */ }
      }
      // Vídeo real sin clave: Wikimedia Commons y NASA
      if (!media && type === "stock_video") {
        const q = sh.stock_query || sh.visual_prompt?.split(",")[0] || v.idea_title;
        try { media = await commonsVideo(q, used); } catch (_) { /* sigue */ }
        if (!media) { try { media = await nasaVideo(q, used); } catch (_) { /* sigue */ } }
      }
      if (!media && (type === "stock_photo" || type === "stock_video") && sh.stock_query) {
        try { media = await commons(sh.stock_query, used); } catch (_) { /* sigue */ }
      }
      // Con el tope de IA alcanzado: foto de archivo, stock o acercamiento al plano anterior
      if (!media && aiUsed >= aiCap) {
        const q = sh.archive_query || String(sh.visual_prompt ?? "").split(/[,.]/)[0].split(/\s+/).slice(0, 6).join(" ");
        if (ch.image_source !== "ai") {
          try { media = await commons(q, used); } catch (_) { /* sigue */ }
          if (!media && type !== "archive" && KEYS["PEXELS_API_KEY"]) { try { media = await pexels("photo", sh.stock_query || q, short, used); } catch (_) { /* sigue */ } }
        }
        if (!media && canReuse(prev?.media_url)) media = { url: prev.media_url, kind: prev.media_kind, fit: prev.fit ?? "cover", reframe: { x: 0.35 + Math.random() * 0.3, y: 0.35, zoom: 1.4 + Math.random() * 0.3 } };
        // Si no queda nada que reutilizar, se permite una imagen IA más aunque se pase del tope (mejor que una imagen clavada)
        if (!media) aiBudget = Math.max(aiBudget, 1);
      }
      if (!media && ch.image_source !== "stock" && (KEYS["OPENAI_API_KEY"] || fluxOn) && !aiDown()) {
        if (aiBudget <= 0) break;
        let viaFlux = fluxOn && (OPENAI_DOWN || !(sc.n === 1 && shots.indexOf(sh) === 0 && KEYS["OPENAI_API_KEY"]));
        let bytes: Uint8Array | null;
        try {
          if (viaFlux) bytes = await fluxImage(ctxPrompt(sh, v, ch), short);
          else {
            try { bytes = await safeImage(ctxPrompt(sh, v, ch), short, isHook ? "medium" : SCENE_QUALITY); if (isHook) hookImages++; } catch (e) {
              // OpenAI sin crédito o caído: si hay FLUX, se usa FLUX y no se vuelve a probar OpenAI en esta ejecución
              if (e instanceof OverBudget || !KEYS["FAL_KEY"] || FLUX_DOWN) throw e;
              OPENAI_DOWN = true; viaFlux = true;
              await log(job, `OpenAI no responde (${String((e as Error).message).slice(0, 80)}); se usa FLUX`, "warn");
              bytes = await fluxImage(ctxPrompt(sh, v, ch), short);
            }
          }
        } catch (e) {
          // Sin presupuesto a mitad de escena: se guarda lo ya generado para no pagarlo otra vez
          if (e instanceof OverBudget) { await sb.from("scenes").update({ shots }).eq("id", sc.id); await bumpUsage(v.id, { ai_images_low: images, flux_images: fluxN }); throw e; }
          // Proveedor sin crédito: si no queda ninguno, el vídeo espera al saldo (no se baja la calidad con fotos de relleno)
          if (!creditError(e)) throw e;
          if (viaFlux) FLUX_DOWN = true; else OPENAI_DOWN = true;
          if (aiDown()) {
            await sb.from("scenes").update({ shots }).eq("id", sc.id); await bumpUsage(v.id, { ai_images_low: images, flux_images: fluxN });
            await sb.from("videos").update({ stage: "Esperando saldo de imágenes IA (recarga fal.ai)", error: null }).eq("id", v.id);
            await enqueue("visuals", { video_id: v.id, delaySec: 2 * 3600 });
            const { count } = await sb.from("activity").select("id", { count: "exact", head: true }).ilike("message", "Sin saldo de imágenes IA%").gte("created_at", new Date(Date.now() - 6 * 3600e3).toISOString());
            if (!count) await log(job, `Sin saldo de imágenes IA (${String((e as Error).message).slice(0, 90)}). Los vídeos esperan y siguen solos cuando recargues fal.ai.`, "warn");
            await notify("saldo:imagenes", "⚠️ Sin saldo para las imágenes de IA", `<p>No queda saldo en OpenAI${KEYS["FAL_KEY"] ? " ni en fal.ai" : ""} para generar imágenes. Los vídeos esperan (no bajan de calidad) y siguen solos en cuanto recargues.</p><p>Recarga OpenAI en <a href="https://platform.openai.com/settings/organization/billing">platform.openai.com → Billing</a>.</p>`, 12);
            return;
          }
          bytes = null;
        }
        if (bytes) {
          media = { url: await upload(`${v.id}/i_${String(sc.n).padStart(3, "0")}_${shots.indexOf(sh)}_${Date.now()}.jpg`, bytes, "image/jpeg"), kind: "image", fit: "cover", gen: "ai", provider: viaFlux ? "flux" : "openai" };
          if (viaFlux) fluxN++; else images++;
          aiBudget--; aiUsed++;
        } else {
          // OpenAI no quiere generarla: foto de archivo del tema o, si no hay, un acercamiento al plano anterior
          try { media = await commons(sh.archive_query || v.idea_title, used); } catch (_) { /* sigue */ }
          if (!media && canReuse(prev?.media_url)) media = { url: prev.media_url, kind: prev.media_kind, fit: prev.fit ?? "cover", reframe: { x: 0.5, y: 0.4, zoom: 1.4 } };
          if (!aiDown()) await log(job, `${viaFlux ? "FLUX" : "OpenAI"} rechazó una imagen del plano «${String(sh.line).slice(0, 50)}»; se usa ${media ? "una alternativa" : "nada"}.`, "warn");
        }
      }
      // Último recurso: otra imagen del mismo vídeo con menos de 2 usos (mejor un acercamiento que parar el vídeo)
      if (!media) {
        const spare = [...reuse.entries()].filter(([, n]) => n < 2).map(([u]) => u).pop() ?? prev?.media_url;
        if (spare) media = { url: spare, kind: /\.mp4|video/i.test(spare) ? "video" : "image", fit: "cover", reframe: { x: 0.4 + Math.random() * 0.2, y: 0.4, zoom: 1.6 } };
      }
      if (!media) throw new UserError(`No se encontró imagen para el plano «${String(sh.line).slice(0, 60)}». Añade la clave de Pexels o Pixabay en Ajustes.`);
      Object.assign(sh, { media_url: media.url, media_kind: media.kind, fit: media.fit ?? "cover", reframe: media.reframe ?? null, credit: media.credit ?? null, gen: media.gen ?? null, provider: media.provider ?? null });
      if (media.src) { sh.src = media.src; used.add(media.src); }
      used.add(media.url); reuse.set(media.url, (reuse.get(media.url) ?? 0) + 1); prev = sh;
    }
    const done = shots.every((x) => x.media_url);
    await sb.from("scenes").update({ shots, ...(done ? { media_url: shots[0].media_url, media_kind: shots[0].media_kind } : {}) }).eq("id", sc.id);
    if (!done) break;
  }
  const { count: total } = await sb.from("scenes").select("id", { count: "exact", head: true }).eq("video_id", v.id);
  const { count: left } = await sb.from("scenes").select("id", { count: "exact", head: true }).eq("video_id", v.id).is("media_url", null);
  await bumpUsage(v.id, { ai_images_low: images - hookImages, ...(hookImages ? { ai_images: hookImages } : {}), ...(fluxN ? { flux_images: fluxN } : {}) }, { progress: Math.round(45 + 35 * (1 - (left ?? 0) / Math.max(total ?? 1, 1))) });
  if ((left ?? 0) > 0) await enqueue("visuals", { video_id: v.id });
  else {
    // Créditos a partir de las fotos de archivo realmente usadas (también las reaprovechadas)
    const { data: fin } = await sb.from("scenes").select("shots").eq("video_id", v.id);
    // deno-lint-ignore no-explicit-any
    const credits = (fin ?? []).flatMap((sc: any) => (sc.shots ?? []).map((x: any) => x.credit)).filter(Boolean);
    await sb.from("videos").update({ credits }).eq("id", v.id);
    // Créditos de las fotos de archivo al final de la descripción
    if (credits.length) {
      const seenC = new Set<string>();
      const lines = credits.filter((c) => !seenC.has(c.source) && seenC.add(c.source)).map((c) => `· ${c.title} — ${c.author} (${c.license}) ${c.source}`);
      const lbl = descLabel(ch.language, "img");
      const baseDesc = String(v.description ?? "").split(/\n\n(?:Imágenes de archivo|Archive images|Imagens de arquivo):/)[0];
      await sb.from("videos").update({ description: `${baseDesc}\n\n${lbl}:\n${lines.join("\n")}`.trim() }).eq("id", v.id);
    }
    // Planos marcados para animar: se esperan (la cola de fal tarda 1-3 min por clip)
    if (await animateShots(job, v, short)) { await sb.from("videos").update({ stage: "Animando planos con IA" }).eq("id", v.id); throw new Pending(); }
    await enqueue("visual_check", { video_id: v.id }); await log(job, "Visuales terminados");
  }
}

// ---------- Paso: montaje en Creatomate ----------
// deno-lint-ignore no-explicit-any
function buildSource(v: any, scenes: any[]) {
  const ch = v.channel; const short = ch.format === "short";
  const W = short ? 1080 : 1920; const H = short ? 1920 : 1080;
  const T = 0.5;
  let total = 0;
  const comps = scenes.map((s, i) => {
    const dur = Math.max(1.5, Number(s.audio_duration ?? 4) + 0.35);
    total += dur - (i > 0 ? T : 0);
    const zoomIn = i % 2 === 0;
    const media = s.media_kind === "video"
      ? { type: "video", track: 1, source: s.media_url, loop: true, volume: "0%", fit: "cover" }
      : { type: "image", track: 1, source: s.media_url, fit: "cover", animations: [{ type: "scale", easing: "linear", scope: "element", start_scale: zoomIn ? "100%" : "114%", end_scale: zoomIn ? "114%" : "100%", fade: false }] };
    // deno-lint-ignore no-explicit-any
    const els: any[] = [
      media,
      { type: "audio", track: 2, name: `a${s.n}`, source: s.audio_url, duration: null },
      { type: "text", track: 3, transcript_source: `a${s.n}`, transcript_effect: "highlight", transcript_maximum_length: short ? 16 : 32, transcript_color: "#FFD400", x: "50%", y: short ? "64%" : "85%", width: "88%", height: short ? "22%" : "18%", x_alignment: "50%", y_alignment: "50%", font_family: "Montserrat", font_weight: "800", font_size: short ? "7 vmin" : "5 vmin", fill_color: "#FFFFFF", stroke_color: "#000000", stroke_width: "1.1 vmin" },
    ];
    if (s.sfx_url) els.push({ type: "audio", track: 4, time: 0, source: s.sfx_url, duration: null, volume: `${ch.sfx_volume ?? 55}%` });
    return { type: "composition", track: 1, duration: dur, animations: i > 0 ? [{ time: "start", duration: T, transition: true, type: "fade" }] : [], elements: els };
  });
  // deno-lint-ignore no-explicit-any
  const elements: any[] = [...comps];
  const music = ch.music_mode === "video" ? v.music_url : ch.music_mode === "channel" ? ch.generated_music_url : ch.music_mode === "url" ? ch.music_url : null;
  if (music) elements.push({ type: "audio", track: 5, time: 0, duration: total, source: music, loop: true, volume: `${ch.music_volume ?? 12}%`, audio_fade_in: 1, audio_fade_out: 2.5 });
  return { source: { output_format: "mp4", width: W, height: H, frame_rate: 30, elements }, total };
}
// Crédito corto de una foto o vídeo real para mostrar en pantalla («Foto: Autor · CC BY-SA 4.0»)
// deno-lint-ignore no-explicit-any
function creditLine(c: any): string | null {
  if (!c || !c.license) return null;
  const who = String(c.author ?? "").replace(/\s+/g, " ").trim().slice(0, 34) || "Autor desconocido";
  return `${/nasa/i.test(who) ? "Imagen" : "Foto"}: ${who} · ${String(c.license).slice(0, 24)}`;
}
async function stepRender(job: Job) {
  const v = await getVideo(job.video_id);
  if (v.engine === "challenges") return stepRenderRetos(job, v);
  const short = v.channel.format === "short";
  await sb.from("videos").update({ stage: "Montando vídeo", progress: 82 }).eq("id", v.id);
  // Las miniaturas se generan en paralelo, sin retrasar el montaje
  if (!short && !(v.thumbnails ?? []).length && KEYS["OPENAI_API_KEY"] && !job.payload?.no_thumbs) await enqueue("thumbs", { video_id: v.id });
  // Recopilación: los Shorts ya montados se juntan tal cual en horizontal
  if (v.auto?.compile?.clips?.length) {
    const outPath = `${v.id}/final.mp4`;
    const { data: signed, error: se } = await sb.storage.from("media").createSignedUploadUrl(outPath, { upsert: true });
    if (se || !signed) throw new Error(`No se pudo preparar la subida: ${se?.message}`);
    const spec = { id: v.id, kind: "compile", width: 1920, height: 1080, upload_url: signed.signedUrl, clips: v.auto.compile.clips.map((c: { url: string; label: string }) => ({ url: c.url, label: c.label })) };
    const base = key("RENDER_URL").replace(/\/+$/, "");
    const r = await fetch(`${base}/jobs`, { method: "POST", headers: { Authorization: `Bearer ${key("RENDER_SECRET")}`, "Content-Type": "application/json" }, body: JSON.stringify(spec) });
    if (!r.ok && r.status !== 409) throw new Error(`Servidor de render ${r.status}: ${(await r.text()).slice(0, 300)}`);
    await sb.from("videos").update({ render_id: `own:${v.id}`, stage: "Montando la recopilación", progress: 85 }).eq("id", v.id);
    await enqueue("render_check", { video_id: v.id, delaySec: 60 });
    return;
  }
  const { data: scenes } = await sb.from("scenes").select("*").eq("video_id", v.id).order("n");
  // Montaje propio (FFmpeg) si está configurado; si no, Creatomate
  if (KEYS["RENDER_URL"] && KEYS["RENDER_SECRET"]) {
    const ch = v.channel; const sh = ch.format === "short";
    // Escenas sin tiempos por palabra: alineado forzado con ElevenLabs sobre el audio ya generado
    for (const s of scenes ?? []) {
      if (Array.isArray(s.words) && s.words.length) continue;
      try {
        s.words = await forcedAlign(s.audio_url, s.narration);
        if (s.words) await sb.from("scenes").update({ words: s.words }).eq("id", s.id);
      } catch (e) { await log(job, `Alineado de subtítulos no disponible en la escena ${s.n}: ${(e as Error).message}`, "warn"); }
    }
    const music = ch.music_mode === "video" ? v.music_url : ch.music_mode === "channel" ? ch.generated_music_url : ch.music_mode === "url" ? ch.music_url : null;
    const outPath = `${v.id}/final.mp4`;
    const { data: signed, error: se } = await sb.storage.from("media").createSignedUploadUrl(outPath, { upsert: true });
    if (se || !signed) throw new Error(`No se pudo preparar la subida: ${se?.message}`);
    // Estilo de marca del canal (render_style.brand): serie, créditos, rótulos, fotos a pantalla completa y final con logo
    const brand = ch.render_style?.brand ?? null;
    const outro = brand ? (sh ? brand.outro_short_url : brand.outro_long_url) : null;
    const spec = {
      id: v.id, width: sh ? 1080 : 1920, height: sh ? 1920 : 1080, fps: 30, transition: 0.5,
      ...(brand ? { brand: { series: v.script?.series || brand.series || "", accent: brand.accent ?? "#FF2800", fullbleed: brand.fullbleed !== false, credits: brand.credits !== false, outro_url: outro ?? null, intro_url: sh ? null : (brand.intro_long_url ?? null) } } : {}),
      upload_url: signed.signedUrl,
      // deno-lint-ignore no-explicit-any
      scenes: (scenes ?? []).map((s) => ({ media_url: s.media_url, media_kind: s.media_kind, audio_url: s.audio_url, sfx_url: s.sfx_url, narration: s.narration, voice_duration: s.audio_duration, words: s.words, keywords: s.keywords ?? [], shots: (s.shots ?? []).map((x: any) => ({ media_url: x.media_url, media_kind: x.media_kind, fit: x.fit ?? "cover", reframe: x.reframe ?? null, line: x.line, ...(brand ? { overlay: x.overlay ?? null, credit: creditLine(x.credit) } : {}) })) })),
      music: music ? { url: music, volume: ch.music_volume ?? 12, fade_in: 1, fade_out: 2.5 } : null,
      sfx_volume: ch.sfx_volume ?? 55,
      subtitles: { ...(sh ? { max_words: 3, y: 0.64, size: 0.07 } : { max_words: 6, y: 0.86, size: 0.05 }), ...subStyleOf(ch, sh), ...(brand ? { mode: "current", highlight: brand.accent ?? "#FF2800" } : {}) },
      ...(await titleOverlayOf(v, ch, sh)),
      // Botón «Suscríbete» animado al final (en los Shorts sustituye a la invitación hablada, que rompía el bucle)
      ...(outro ? {} : { subscribe_cta: (({ es: ["Suscríbete", "Suscrito"], ca: ["Subscriu-t'hi", "Subscrit"], en: ["Subscribe", "Subscribed"], fr: ["Abonne-toi", "Abonné"], pt: ["Inscreva-se", "Inscrito"], it: ["Iscriviti", "Iscritto"], de: ["Abonnieren", "Abonniert"] } as Record<string, string[]>)[String(ch.language ?? "es").slice(0, 2)] ?? ["Suscríbete", "Suscrito"]).reduce((o, x, i) => ({ ...o, [i ? "done" : "text"]: x }), {} as Record<string, string>) }),
      ...(sh ? await chaptersOf(v, ch, scenes ?? []) : {}),
    };
    const base = KEYS["RENDER_URL"].replace(/\/+$/, "");
    const r = await fetch(`${base}/jobs`, { method: "POST", headers: { Authorization: `Bearer ${KEYS["RENDER_SECRET"]}`, "Content-Type": "application/json" }, body: JSON.stringify(spec) });
    if (!r.ok && r.status !== 409) throw new Error(`Servidor de render ${r.status}: ${(await r.text()).slice(0, 300)}`);
    await sb.from("videos").update({ render_id: `own:${v.id}`, stage: "Renderizando vídeo", progress: 85 }).eq("id", v.id);
    await enqueue("render_check", { video_id: v.id, delaySec: 20 });
    return;
  }
  const { source, total } = buildSource(v, scenes ?? []);
  const r = await fetch("https://api.creatomate.com/v2/renders", {
    method: "POST",
    headers: { Authorization: `Bearer ${key("CREATOMATE_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...source, metadata: v.id }),
  });
  if (!r.ok) throw new Error(`Creatomate ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = await r.json();
  const render = Array.isArray(d) ? d[0] : d;
  await sb.from("videos").update({ render_id: render.id, duration_sec: Math.round(total), stage: "Renderizando vídeo", progress: 85 }).eq("id", v.id);
  await enqueue("render_check", { video_id: v.id, delaySec: 40 });
}
async function stepRenderCheck(job: Job) {
  const v = await getVideo(job.video_id);
  if (String(v.render_id ?? "").startsWith("own:")) {
    const base = key("RENDER_URL").replace(/\/+$/, "");
    const r = await fetch(`${base}/jobs/${v.id}`, { headers: { Authorization: `Bearer ${key("RENDER_SECRET")}` } });
    if (r.status === 404) { await enqueue("render", { video_id: v.id }); return; } // el servidor se reinició: volver a encargarlo
    if (!r.ok) throw new Error(`Servidor de render ${r.status}`);
    const d = await r.json();
    if (d.status === "succeeded" && v.engine === "challenges") return finishRetos(job, v, d);
    if (d.status === "succeeded") {
      const url = sb.storage.from("media").getPublicUrl(`${v.id}/final.mp4`).data.publicUrl + `?v=${Date.now()}`;
      await sb.from("videos").update({ video_url: url, status: "final_review", stage: null, progress: 100, duration_sec: Math.round((d.duration ?? 0) * 10) / 10 }).eq("id", v.id);
      await log(job, `Vídeo listo para revisión: ${v.title}`);
      if (v.channel?.autopilot === "auto" || v.auto?.preapproved) await kickPlanner(v.channel_id, 5);
      // Actualidad en un canal que apruebas tú: aviso inmediato (la noticia caduca)
      else if (v.idea_kind === "trend") await notify(`urgente:${v.id}`, `⏰ Vídeo de actualidad listo: ${String(v.title ?? "").slice(0, 60)}`, `<p>El Short de actualidad <b>${esc2(v.title)}</b> (${esc2(v.channel?.name)}) ya está montado y <b>se publica en cuanto lo apruebes</b>. Cuanto antes salga, más visitas: la noticia caduca.</p>`, 48);
    } else if (d.status === "failed") {
      throw new UserError(`Render fallido: ${d.error ?? "sin detalle"}`);
    } else {
      await sb.from("videos").update({ stage: d.stage ?? "Renderizando vídeo", progress: Math.max(85, Math.min(99, 85 + Math.round((d.progress ?? 0) * 0.14))) }).eq("id", v.id);
      await enqueue("render_check", { video_id: v.id, delaySec: 15 });
    }
    return;
  }
  const r = await fetch(`https://api.creatomate.com/v2/renders/${v.render_id}`, { headers: { Authorization: `Bearer ${key("CREATOMATE_API_KEY")}` } });
  if (!r.ok) throw new Error(`Creatomate ${r.status}`);
  const d = await r.json();
  if (d.status === "succeeded") {
    await sb.from("videos").update({ video_url: d.url, status: "final_review", stage: null, progress: 100, duration_sec: d.duration ?? v.duration_sec }).eq("id", v.id);
    await log(job, `Vídeo listo para revisión: ${v.title}`);
  } else if (d.status === "failed") {
    throw new UserError(`Render fallido: ${d.error_message ?? "sin detalle"}`);
  } else {
    await sb.from("videos").update({ progress: Math.min(99, (v.progress ?? 85) + 2) }).eq("id", v.id);
    await enqueue("render_check", { video_id: v.id, delaySec: 30 });
  }
}

// ---------- Paso: publicar en YouTube ----------
// Palabras que el título debe llevar sí o sí (p. ej. «GTA 6» en los vídeos que aprovechan una búsqueda): se piden en el ángulo de la idea
// deno-lint-ignore no-explicit-any
function titleMust(v: any): string | null { return String(v.idea_angle ?? "").match(/T[IÍ]TULO FINAL DEBE CONTENER «([^»]+)»/i)?.[1] ?? null; }
// deno-lint-ignore no-explicit-any
function withMust(v: any, t: string, alts: string[] = []): string {
  const m = titleMust(v); if (!m) return t;
  const has = (x: string) => x.toLowerCase().includes(m.toLowerCase());
  if (has(t)) return t;
  const alt = alts.find((x) => has(x) && x.length <= 100); if (alt) return alt;
  return `${m}: ${t}`.slice(0, 100);
}
// Fuentes visibles al final de la descripción (rigor: lo que diferencia un canal de divulgación de uno de relleno)
// deno-lint-ignore no-explicit-any
// Etiquetas fijas de la descripción en el idioma del canal (los canales en otros idiomas no deben llevar «Fuentes:»)
function descLabel(lang: string, k: "img" | "src") {
  const L: Record<string, [string, string]> = { es: ["Imágenes de archivo", "Fuentes"], en: ["Archive images", "Sources"], pt: ["Imagens de arquivo", "Fontes"] };
  return (L[String(lang ?? "es").slice(0, 2)] ?? L.es)[k === "img" ? 0 : 1];
}
// deno-lint-ignore no-explicit-any
function withSources(v: any): string {
  const d = String(v.description ?? "");
  const lbl = descLabel(v.channel?.language, "src");
  // deno-lint-ignore no-explicit-any
  const src = (Array.isArray(v.sources) ? v.sources : (v.script?.sources ?? [])).filter((x: any) => x?.url && /^https?:\/\//.test(x.url)).slice(0, 5);
  if (!src.length || /(^|\n)(Fuentes|Sources|Fontes):/.test(d)) return d.slice(0, 4900);
  // deno-lint-ignore no-explicit-any
  return `${d.trim()}\n\n${lbl}:\n${src.map((x: any) => `· ${String(x.title ?? "").slice(0, 80)} — ${x.url}`).join("\n")}`.slice(0, 4900);
}
async function stepPublish(job: Job) {
  const v = await getVideo(job.video_id);
  if (!v.video_url) throw new UserError("No hay vídeo renderizado");
  if (/\[object Object\]/.test(String(v.title ?? ""))) throw new UserError("El título está roto: corrígelo antes de publicar");
  // Ya subido (otro trabajo de publicar llegó antes): no se vuelve a subir ni se borra nada
  if (v.youtube_video_id && ["scheduled", "published"].includes(v.status) && !(v.auto?.replace && !v.auto.replace.deleted)) return;
  const access_token = await ytAccess(v.channel_id);
  if (!access_token) throw new UserError("Conecta el canal de YouTube en la ficha del canal antes de publicar.");
  // Vídeo rehecho que no llegó a tiempo: el original ya es público, así que no se borra ni se sube otro igual
  if (v.auto?.replace && v.youtube_video_id && !v.auto.replace.deleted && v.auto.replace.publish_at && new Date(v.auto.replace.publish_at).getTime() <= Date.now()) {
    await sb.from("videos").update({ status: "final_review", stage: null, auto: { ...v.auto, final: { held: "la versión nueva no llegó a tiempo: el original ya se publicó y no se sustituye", at: new Date().toISOString() } } }).eq("id", v.id);
    await log(job, `«${v.title}»: la versión rehecha llegó tarde (el original ya es público); no se sustituye`, "warn");
    return;
  }
  // Vídeo rehecho: se borra la versión anterior de YouTube y se sube la nueva a la misma hora (si aún no ha pasado)
  // La cuota de la subida se reserva antes de borrar: si no hay para subir la nueva, el original se queda como está
  let prepaid = false;
  if (v.auto?.replace && !v.auto.replace.deleted && v.youtube_video_id) {
    if (!(await sb.rpc("yt_quota_take", { p_units: 1700, p_project: await ytProject(v.channel_id) })).data) throw new QuotaWait("youtube");
    prepaid = true;
    const d = await fetch(`https://www.googleapis.com/youtube/v3/videos?id=${v.youtube_video_id}`, { method: "DELETE", headers: { Authorization: `Bearer ${access_token}` } });
    if (!d.ok && d.status !== 404) throw new Error(`YouTube (borrar versión anterior) ${d.status}: ${(await d.text()).slice(0, 200)}`);
    const keep = v.auto.replace.publish_at && new Date(v.auto.replace.publish_at) > new Date(Date.now() + 15 * 60000) ? v.auto.replace.publish_at : null;
    await log(job, `Versión anterior borrada de YouTube (${v.youtube_video_id}); se sube la nueva${keep ? ` para la misma hora` : ""}`);
    v.youtube_video_id = null; v.publish_at = keep;
    await sb.from("videos").update({ youtube_video_id: null, publish_at: keep, auto: { ...v.auto, replace: { ...v.auto.replace, deleted: true } } }).eq("id", v.id);
  }
  // Sin fecha elegida: el siguiente hueco libre del calendario del canal (si tiene ritmo para ese formato)
  // Actualidad: sale en cuanto está aprobada (la noticia caduca)
  if (!v.publish_at && v.idea_kind === "trend") { v.publish_at = new Date(Date.now() + 10 * 60000).toISOString(); await sb.from("videos").update({ publish_at: v.publish_at }).eq("id", v.id); }
  if (!v.publish_at && v.auto?.publish_now !== true) { const slot = await nextSlot(v.channel, v.format ?? v.channel.format ?? "long", undefined, strongVideo(v)); if (slot) { v.publish_at = slot.toISOString(); await sb.from("videos").update({ publish_at: v.publish_at }).eq("id", v.id); } }
  // Vídeos largos: capítulos con tiempos en la descripción (ayudan a aparecer en Google y en YouTube)
  if (v.format === "long" && !/(^|\n)0?0:00 /.test(String(v.description ?? ""))) {
    try { const ch2 = await chaptersText(v); if (ch2) { v.description = `${String(v.description ?? "").trim()}\n\nCapítulos:\n${ch2}`.slice(0, 4900); await sb.from("videos").update({ description: v.description }).eq("id", v.id); } } catch (e) { if (e instanceof OverBudget) throw e; await log(job, `Capítulos no añadidos: ${(e as Error).message}`, "warn"); }
  }
  // Cuota: subir un vídeo gasta 1.600 unidades y la miniatura 50 (10.000 al día por proyecto)
  if (!prepaid) {
    const { data: qok } = await sb.rpc("yt_quota_take", { p_units: 1650, p_project: await ytProject(v.channel_id) });
    if (qok !== true) throw new QuotaWait("youtube");
  }
  // Tenía fecha pero la subida se retrasó (p. ej. esperando cuota): sale en 10 minutos como programado, no con la privacidad por defecto del canal
  if (v.publish_at && new Date(v.publish_at) <= new Date(Date.now() + 5 * 60000)) { v.publish_at = new Date(Date.now() + 10 * 60000).toISOString(); await sb.from("videos").update({ publish_at: v.publish_at }).eq("id", v.id); }
  const future = v.publish_at && new Date(v.publish_at) > new Date();
  const meta = {
    snippet: { title: withMust(v, String(v.title ?? v.idea_title)).slice(0, 100), description: withSources(v), tags: v.tags ?? [], defaultLanguage: v.channel.language, defaultAudioLanguage: v.channel.language, categoryId: "27" },
    status: { privacyStatus: future ? "private" : v.channel.publish_privacy, publishAt: future ? new Date(v.publish_at).toISOString() : undefined, selfDeclaredMadeForKids: false, containsSyntheticMedia: v.ai_disclosure },
  };
  const head = await fetch(v.video_url, { method: "HEAD" });
  const size = head.headers.get("content-length");
  const init = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "video/mp4", ...(size ? { "X-Upload-Content-Length": size } : {}) },
    body: JSON.stringify(meta),
  });
  if (!init.ok) throw new Error(`YouTube init ${init.status}: ${(await init.text()).slice(0, 300)}`);
  const loc = init.headers.get("Location")!;
  const src = await fetch(v.video_url);
  const up = await fetch(loc, { method: "PUT", headers: { "Content-Type": "video/mp4", ...(size ? { "Content-Length": size } : {}) }, body: src.body });
  if (!up.ok) throw new Error(`YouTube upload ${up.status}: ${(await up.text()).slice(0, 300)}`);
  const res = await up.json();
  if (v.thumbnail_url) {
    try {
      const img = await fetch(v.thumbnail_url).then((r) => r.arrayBuffer());
      await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${res.id}`, { method: "POST", headers: { Authorization: `Bearer ${access_token}`, "Content-Type": /\.jpe?g(\?|$)/i.test(v.thumbnail_url) ? "image/jpeg" : "image/png" }, body: img });
    } catch (_) { /* la miniatura personalizada requiere canal verificado */ }
  }
  // La sustitución ya está hecha: se quita la marca para que otro publicar no borre la versión nueva
  const { data: fa } = await sb.from("videos").select("auto").eq("id", v.id).maybeSingle();
  const autoAfter = { ...((fa?.auto ?? v.auto) ?? {}) }; delete autoAfter.replace;
  await sb.from("videos").update({ youtube_video_id: res.id, status: future ? "scheduled" : "published", stage: null, published_at: future ? new Date(v.publish_at).toISOString() : new Date().toISOString(), auto: autoAfter }).eq("id", v.id);
  await log(job, `${future ? "Programado" : "Publicado"} en YouTube: https://youtu.be/${res.id}`);
  if (v.format === "long") await longVideoTasks(job, v, res.id);
  if (v.channel.clips_per_long > 0 || v.channel.autopilot !== "manual") await kickPlanner(v.channel_id);
}



// Serie del vídeo y su número dentro del canal (se conserva si el vídeo ya tenía una)
// deno-lint-ignore no-explicit-any
async function withSeries(ch: any, v: any, title: string, summary: string, alts: string[] = []) {
  const list: string[] = (ch.schedule?.series ?? []).map((x: unknown) => String(x)).filter(Boolean);
  const base = String(title).replace(/\s*\|\s*[^|]+#\d+\s*$/, "").trim();
  if (!list.length || !v?.id) return base;
  let cur = v.auto?.series as { name: string; n: number } | undefined;
  if (!cur?.name || !list.includes(cur.name)) {
    const r = await claudeTool(MODEL_CHEAP, "Clasificas vídeos de YouTube en la serie del canal que mejor encaja. Si ninguna encaja de verdad, responde «ninguna».", `Series: ${list.join(" · ")}\n\nVídeo: «${base}»\n${summary}`,
      { name: "serie", description: "Serie elegida", input_schema: { type: "object", required: ["serie"], properties: { serie: { type: "string", enum: [...list, "ninguna"] } } } }, 200);
    const name = String(r.input?.serie ?? "ninguna");
    if (!list.includes(name)) return base;
    const { count } = await sb.from("videos").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).neq("id", v.id).eq("auto->series->>name", name).neq("status", "idea_rejected");
    cur = { name, n: (count ?? 0) + 1 };
    const { data: fresh } = await sb.from("videos").select("auto").eq("id", v.id).maybeSingle();
    await sb.from("videos").update({ auto: { ...(fresh?.auto ?? {}), series: cur } }).eq("id", v.id);
  }
  const tag = ` | ${cur.name} #${cur.n}`;
  if (base.length + tag.length <= 100) return base + tag;
  // Título demasiado largo para llevar la serie: otra de las propuestas que sí quepa (la más larga que entre)
  const fit = alts.map((x) => x.replace(/\s*\|\s*[^|]+#\d+\s*$/, "").trim()).filter((x) => x && x.length + tag.length <= 100 && (ch.idea_format !== "list5" || /(^|\D)5(\D|$)|\bcinco\b/i.test(x))).sort((a, b) => b.length - a.length)[0];
  return fit ? fit + tag : base;
}
// Capítulos de un vídeo largo a partir de los tiempos reales de cada escena (6-8 capítulos, títulos con Haiku)
// deno-lint-ignore no-explicit-any
async function chaptersText(v: any) {
  const { data: scenes } = await sb.from("scenes").select("n,audio_duration,narration").eq("video_id", v.id).order("n");
  const tl = sceneTimeline(scenes ?? []); if (tl.length < 4) return null;
  const total = tl[tl.length - 1].start + tl[tl.length - 1].dur; if (total < 120) return null;
  const want = Math.min(8, Math.max(4, Math.round(total / 75)));
  const groups: { start: number; text: string }[] = [];
  for (const x of tl) {
    const target = (groups.length * total) / want;
    if (!groups.length || (x.start >= target && x.start - groups[groups.length - 1].start >= 30)) groups.push({ start: groups.length ? x.start : 0, text: "" });
    groups[groups.length - 1].text += " " + String(x.s.narration ?? "");
  }
  if (groups.length < 3) return null;
  const r = await claudeTool(MODEL_CHEAP, "Escribes títulos de capítulos de YouTube: cortos (máx. 40 caracteres), concretos y atractivos, en el idioma del texto, sin numeración ni emojis.", groups.map((g, i) => `Capítulo ${i + 1}: ${g.text.trim().slice(0, 600)}`).join("\n\n"),
    { name: "capitulos", description: "Títulos de capítulos", input_schema: { type: "object", required: ["titles"], properties: { titles: { type: "array", items: { type: "string" } } } } }, 800);
  const titles: string[] = r.input?.titles ?? [];
  const mmss = (t: number) => { const s2 = Math.floor(t); return `${String(Math.floor(s2 / 60)).padStart(2, "0")}:${String(s2 % 60).padStart(2, "0")}`; };
  return groups.map((g, i) => `${mmss(g.start)} ${clean(titles[i] ?? `Parte ${i + 1}`).slice(0, 60)}`).join("\n");
}
// Al publicar un largo: tareas manuales que YouTube no deja hacer por API
// deno-lint-ignore no-explicit-any
async function longVideoTasks(job: Job, v: any, ytId: string) {
  const { data: shorts } = await sb.from("videos").select("title,idea_title,youtube_video_id").eq("channel_id", v.channel_id).eq("format", "short").not("youtube_video_id", "is", null).order("published_at", { ascending: false }).limit(80);
  const tw = titleWords(`${v.title ?? ""} ${v.idea_title ?? ""}`);
  const rel = (shorts ?? []).map((x) => ({ x, s: jaccard(tw, titleWords(`${x.title ?? ""} ${x.idea_title ?? ""}`)) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 5);
  const list = (rel.length ? rel : (shorts ?? []).slice(0, 3).map((x) => ({ x, s: 0 }))).map(({ x }) => `«${x.title ?? x.idea_title}» (https://youtube.com/shorts/${x.youtube_video_id})`).join(" · ");
  await log(job, `Tarea para ti (2 min en YouTube Studio): 1) en «${v.title}» usa «Probar y comparar» con las 3 miniaturas; 2) en estos Shorts pon como «Vídeo relacionado» el largo https://youtu.be/${ytId}: ${list || "aún no hay Shorts publicados"}`, "warn");
}
// ================= Viralidad: director, análisis del vídeo y miniaturas =================
const VIRAL_RULES = (short: boolean) => `CRITERIOS DE VIRALIDAD (${short ? "Shorts" : "vídeo largo"}):
- Gancho: ${short ? "en el segundo 0-3" : "en los primeros 15-30 s"} va la afirmación más sorprendente o la imagen más potente, sin año, lugar ni contexto previo. La segunda frase sigue en plena acción: nada de "Cuentan que…", "Era 1932, en…" ni presentaciones (ahí se va la gente, lo dicen los datos de retención); el año y el lugar, si hacen falta, van dentro de una frase de acción y más tarde. Abre una pregunta que el espectador necesite resolver. Nunca anuncies una sorpresa que la imagen ya ha desvelado.
- Bucles de curiosidad: ${short ? "cada 8-10 s" : "cada 60-90 s"} algo nuevo (giro, cifra, conflicto, revelación) que justifique seguir mirando. Escala la intensidad hacia el clímax.
- Cero relleno: elimina toda frase que no sorprenda, no emocione o no haga avanzar la historia. Mejor 45 s apretados que 60 s flojos.
- Ritmo visual: cambio de plano cada ${short ? "1,5-3,5 s" : "3-6 s"}, siempre ligado a lo que se dice; alterna recreación, foto real y reencuadre. Una foto real tras una recreación provoca el "¿esto pasó de verdad?".
- Cierre: ${short ? "termina en el giro o el dato más fuerte, con una frase final que conecte con la primera para que el vídeo vuelva a empezar (bucle). SIN invitación hablada a seguir el canal y SIN pregunta al espectador: con «Sígueme…» o «¿Habrías…?» el final retiene la mitad (27 % frente a 55 % en Frente insólito) y se rompe el bucle; el botón de suscripción ya sale animado en pantalla" : "remate emocional, una invitación breve y concreta a seguir el canal y un avance que invite a ver otro vídeo del canal"}. Nunca un "suscríbete" genérico ni preguntas sobre nombres que el público no conoce.
- Compartible: la premisa se puede contar en una frase a un amigo ("¿sabías que...?").
- Empaquetado: título de menos de 55 caracteres, concreto y con curiosidad, sin clickbait falso; texto de miniatura de 2-4 palabras que complementa al título, no lo repite.
- Rigor: lo dudoso se cuenta como testimonio ("cuentan que", "según testigos"), nunca como hecho. Nada inventado.`;

// deno-lint-ignore no-explicit-any
async function claudeTool(model: string, system: string, content: any, tool: any, maxTokens = 12000, batch?: { job: Job; tag: string }) {
  // deno-lint-ignore no-explicit-any
  const messages: any[] = [{ role: "user", content }];
  let inTok = 0; let outTok = 0;
  for (let i = 0; i < 2; i++) {
    const body = { model, max_tokens: maxTokens, system, messages, tools: [tool] };
    // deno-lint-ignore no-explicit-any
    let d: any;
    if (batch) d = await batched(batch.job, `${batch.tag}_${i}`, body);
    else {
      d = await claudeCall(body);
    }
    inTok += d.usage?.input_tokens ?? 0; outTok += d.usage?.output_tokens ?? 0;
    // deno-lint-ignore no-explicit-any
    const call = (d.content ?? []).find((b: any) => b.type === "tool_use" && b.name === tool.name);
    if (call) return { input: call.input, inTok, outTok, model, stop: d.stop_reason as string, batch: !!batch };
    messages.push({ role: "assistant", content: d.content }, { role: "user", content: `Llama ahora a ${tool.name} con el resultado.` });
  }
  throw new Error("La IA no devolvió el resultado");
}

// ---------- Paso: director (revisa el guion para que sea viral y lo reescribe) ----------
// Un crítico independiente puntúa el guion con los mismos criterios que el análisis del vídeo montado.
// Si no llega a 8, el director lo reescribe una vez con esos fallos y se vuelve a puntuar (cada reescritura encarece el vídeo).
const CRITIC_TOOL = { name: "evaluar", description: "Nota del guion", input_schema: { type: "object", required: ["score", "issues"], properties: {
  score: { type: "number", description: "0-10, muy exigente: 8+ solo si el guion está listo para hacerse viral tal cual" },
  issues: { type: "array", maxItems: 6, items: { type: "string" }, description: "Fallos concretos y cómo arreglarlos (frase exacta → cambio)" } } } };
// Criterios de calidad: los usan el guionista (para autoevaluarse), el crítico y, en el fondo, el análisis del vídeo montado
const QUALITY_RUBRIC = (short: boolean) => `CRITERIOS DE CALIDAD (los mismos con los que se juzgará el vídeo montado; si falla uno importante, la nota no pasa de 6):
- Gancho: la primera frase crea una pregunta o sorpresa concreta y NO destripa el final ni la cifra clave.
- Historia: UNA sola historia con protagonista con nombre, objetivo, obstáculo, giro y clímax; nada de resumen de Wikipedia ni lista de datos sueltos${short ? "" : " (en vídeo largo, varias escenas pero un hilo claro)"}.
- Claridad: se entiende a la primera quién, dónde y cuándo; nada de frases crípticas, telegráficas ni contradicciones.
- Cierre: termina en el giro o el dato más fuerte, sin invitación hablada a seguir ni pregunta al espectador en los Shorts (rompen el bucle).
- Título: como mucho 55 caracteres sin contar la etiqueta de serie que va tras «|», despierta curiosidad, no cuenta el desenlace.
- Rigor: nada inventado ni exagerado.
- Actualidad: si el vídeo menciona un tema del momento (p. ej. un videojuego), el enlace con la historia tiene que ser natural y estar justificado en una frase, no un parche.
- Visuales: cada plano muestra EXACTAMENTE lo que dice la voz. En archive_query/stock_query nombra la persona, lugar, objeto y época concretos («Rudolf Hess 1941», «Messerschmitt Bf 110»), nunca algo genérico («soldados», «ciudad»); si es difícil que exista una foto real fiel, usa visual_type ai con un visual_prompt preciso de época (salvo que la guía del canal limite la IA: entonces busca otro material real o cambia la frase).`;
// deno-lint-ignore no-explicit-any
async function criticScore(v: any, ch: any, script: any, short: boolean) {
  const rubric = QUALITY_RUBRIC(short);
  const g = await claudeTool(MODEL_FAST, `Eres un crítico de guiones para YouTube, independiente del guionista y del director. Eres muy exigente y concreto.`,
    `${ch.style_guide ? `GUÍA DEL CANAL:\n${String(ch.style_guide).slice(0, 5000)}\n\n` : ""}${playbookBlock(ch)}${rubric}\n\nCanal: ${ch.name} — ${ch.niche}. Formato: ${short ? "Short vertical" : "vídeo largo"}.\nGUION:\n${JSON.stringify({ title: script.title, scenes: (script.scenes ?? []).map((x: { shots?: { line: string; visual_type: string; visual_prompt?: string; archive_query?: string; stock_query?: string }[] }) => ({ shots: (x.shots ?? []).map((y) => `[${y.visual_type}: ${String(y.archive_query || y.stock_query || y.visual_prompt || "").slice(0, 80)}] ${y.line}`) })) })}\n\nPuntúalo y llama a evaluar.`, CRITIC_TOOL, 1500);
  await bumpUsage(v.id, usageOf(g));
  return { score: Number(g.input?.score ?? 0), issues: (Array.isArray(g.input?.issues) ? g.input.issues : []).map((x: unknown) => String(x)) as string[] };
}
async function stepDirect(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel; const short = ch.format === "short";
  const original = v.script;
  const round = Number(job.payload?.round ?? 0);
  const th = Math.max(8, Number(ch.director_threshold ?? 8));
  const finish = async (script: unknown, extra: Record<string, unknown> = {}) => {
    // deno-lint-ignore no-explicit-any
    const sc = script as any;
    // Nota nueva: el piloto automático lo vuelve a evaluar aunque antes lo hubiera dejado esperando
    await sb.from("videos").update({ script: sc, title: sc.title, description: sc.description, tags: sc.tags ?? [], sources: sc.sources ?? [], status: "script_review", stage: null, progress: 0, auto: { ...(v.auto ?? {}), script: null }, ...extra }).eq("id", v.id);
    if (ch.autopilot !== "manual") await kickPlanner(ch.id, 5);
  };
  if (!original?.scenes?.length) throw new UserError("No hay guion que revisar");
  if (job.attempts >= 2) { await finish(original); await log(job, "El director tardó demasiado. Queda la última versión del guion.", "warn"); return; }
  // 1) Nota del crítico independiente: desactivada por defecto (no predice las visitas: el caballo de madera sacó 4,5 y tiene 10.000).
  //    El guionista ya se autoevalúa con los mismos criterios. Se activa con channels.critic_on = true.
  let crit: { score: number; issues: string[] } | null = null;
  if (ch.critic_on) { try { crit = await criticScore(v, ch, original, short); } catch (e) { if (e instanceof OverBudget) throw e; } }
  else { await finish({ ...original, director: { ...(original.director ?? {}), skipped: true, score_after: Number(original.self_score ?? original.director?.score_after ?? 7), at: new Date().toISOString() } }); return; }
  const first = Number(original.director?.score_before ?? crit?.score ?? NaN);
  if (crit && crit.score >= th) {
    await finish({ ...original, director: { ...(original.director ?? {}), skipped: round === 0, score_before: isFinite(first) ? first : crit.score, score_after: crit.score, critic: crit, rounds: round, at: new Date().toISOString() } });
    await log(job, round ? `Guion mejorado: el crítico le da ${crit.score}/10 tras ${round} reescritura${round > 1 ? "s" : ""}` : `El director no ha tenido que intervenir: el guion ya saca ${crit.score}/10`);
    return;
  }
  // Reescrituras desactivadas mientras se calibra el crítico: cuestan ~0,20 € cada una y no subían la nota de 5 (ch.director_rewrites = true para activarlas)
  if (round >= 1 || !ch.director_rewrites) {
    await finish({ ...original, director: { ...(original.director ?? {}), score_before: isFinite(first) ? first : crit?.score, score_after: crit?.score ?? original.director?.score_after, critic: crit, rounds: round, at: new Date().toISOString() } });
    await log(job, `Crítico (orientativo): «${original.title}» ${crit?.score ?? "?"}/10${round ? " tras una reescritura" : ""}`);
    return;
  }
  const weak: string[] = crit?.issues ?? [];
  const system = `Eres el director de contenidos de canales de YouTube que se hacen virales. Revisas el borrador del guionista con ojo implacable y lo reescribes para maximizar retención, rebote y compartidos, sin perder rigor. Respetas la guía del canal (es obligatoria). Mantienes el formato JSON exacto del borrador. Responde SOLO con JSON dentro de <json></json>.`;
  const user = `${ch.style_guide ? `GUÍA DEL CANAL (obligatoria):\n${String(ch.style_guide).slice(0, 8000)}\n\n` : ""}${playbookBlock(ch)}${VIRAL_RULES(short)}\n${weak.length ? `\nFALLOS QUE HA VISTO EL CRÍTICO (arréglalos todos, uno a uno): ${weak.join(" · ")}\n` : ""}\nCanal: ${ch.name} — ${ch.niche}. Idioma: ${ch.language}. Formato: ${short ? "Short vertical" : `vídeo largo de ~${ch.target_minutes} min`}.\nTipos de plano permitidos: ${ch.image_source === "ai" ? "ai y reframe" : ch.image_source === "stock" ? "archive, stock_photo, stock_video y reframe" : "ai, archive, stock_photo, stock_video y reframe"}.\n${v.review_feedback ? `Feedback del autor que el guion debe cumplir: ${v.review_feedback}\n` : ""}\nBORRADOR DEL GUIONISTA:\n${JSON.stringify(original)}\n\nTareas:\n1. Puntúa el borrador de 0 a 10 en potencial viral.\n2. Reescribe lo necesario (gancho, orden, frases sobrantes, planos, keywords, cierre, título, texto de miniatura). No inventes datos nuevos: usa solo los hechos del borrador y sus fuentes.\n3. Propón 3 conceptos de miniatura distintos (escena en inglés, sin texto, sujeto claro con emoción fuerte, alto contraste, el sujeto en la mitad derecha y la izquierda despejada para el texto) y 3 textos de miniatura alternativos.\nDevuelve: <json>{"review":{"score_before":0,"score_after":0,"changes":["qué has cambiado y por qué, frases cortas"],"title_options":["","",""]},"script":{...mismo formato del borrador, completo...,"thumbnail_concepts":["","",""],"thumbnail_texts":["","",""]}}</json>`;
  try {
    // El director respeta la variante del experimento del vídeo (si no, desharía la prueba)
    const exArm = (ch.experiments?.active?.arms ?? []).find((a: Arm) => v.auto?.exp?.id === ch.experiments?.active?.id && a.key === v.auto?.exp?.arm);
    const r = await claude(short ? MODEL_FAST : MODEL_SCRIPT, system, user + (exArm?.prompt ? `\n\nEXPERIMENTO EN CURSO (respétalo al reescribir): ${exArm.prompt}` : ""), { maxTokens: 20000 });
    await bumpUsage(v.id, usageOf(r));
    // Nunca aceptar una versión cortada o mucho más corta que el borrador
    if (r.stop === "max_tokens") throw new Error("la respuesta salió cortada");
    // deno-lint-ignore no-explicit-any
    const out = parseJson<any>(r.text);
    const s = out.script;
    if (!Array.isArray(s?.scenes) || !s.scenes.length) throw new Error("sin escenas");
    const before = scriptWords(original), after = scriptWords(s);
    if (after < before * 0.65 || s.scenes.length < Math.ceil((original.scenes?.length ?? 1) * 0.6)) throw new Error(`la versión del director es demasiado corta (${after} palabras frente a ${before})`);
    // deno-lint-ignore no-explicit-any
    s.scenes = s.scenes.map((sc: any, i: number) => normalizeScene({ ...sc, n: i + 1, sfx: ch.sfx_enabled ? (sc.sfx ?? "") : "" }));
    for (const k of ["sources", "description", "tags", "music_prompt"]) if (!s[k] || (Array.isArray(s[k]) && !s[k].length)) s[k] = original[k];
    // El director puede mejorar el título, pero se conservan la etiqueta de serie («| Serie #N») y las palabras obligatorias
    if (original.title) {
      const suffix = String(original.title).includes(" | ") ? ` | ${String(original.title).split(" | ").slice(1).join(" | ")}` : "";
      let t = String(s.title || "").split(" | ")[0].trim() || String(original.title).split(" | ")[0];
      t = withMust(v, t);
      s.title = (t + suffix).length <= 100 ? t + suffix : t;
    }
    s.director = { ...(out.review ?? {}), score_before: isFinite(first) ? first : crit?.score, critic_before: crit, at: new Date().toISOString() };
    // La nueva versión se vuelve a puntuar en el siguiente paso (la nota que cuenta es la del crítico, no la del propio director)
    await sb.from("videos").update({ script: s, title: s.title, description: s.description, tags: s.tags ?? [], sources: s.sources ?? [], stage: `Mejorando el guion (ronda ${round + 1})` }).eq("id", v.id);
    await enqueue("direct", { video_id: v.id, payload: { round: round + 1 } });
    await log(job, `Director: el crítico le daba ${crit?.score ?? "?"}/10; guion reescrito (ronda ${round + 1}), se vuelve a puntuar`);
    // Lo que ha tenido que corregir el director se convierte en aprendizaje para el guionista
    if ((out.review?.changes ?? []).length) await enqueue("learn", { channel_id: ch.id, video_id: v.id, payload: { source: "director", material: `El director corrigió el guion de «${s.title}» (crítico: ${crit?.score ?? "?"}/10):\n- ${out.review.changes.join("\n- ")}${weak.length ? `\nFallos que vio el crítico:\n- ${weak.join("\n- ")}` : ""}` } });
  } catch (e) {
    if (e instanceof OverBudget) throw e;
    // Si el director falla, la última versión sigue siendo válida
    await finish({ ...original, director: { ...(original.director ?? {}), score_after: crit?.score ?? original.director?.score_after, critic: crit, rounds: round } });
    await log(job, `El director no pudo revisar el guion (${(e as Error).message}). Queda la última versión (${crit?.score ?? "?"}/10).`, "warn");
  }
}

// ---------- Paso: análisis del vídeo montado ----------
const ANALYSIS_TOOL = {
  name: "guardar_analisis",
  description: "Guarda el análisis del vídeo.",
  input_schema: {
    type: "object",
    required: ["score", "viral_potential", "verdict", "scores", "strengths", "issues", "hook_options", "title_options", "thumbnail_texts", "script_feedback", "guide_rules"],
    properties: {
      score: { type: "number", description: "Nota global 0-10, exigente: 8+ solo si de verdad puede hacerse viral" },
      viral_potential: { type: "string", enum: ["bajo", "medio", "alto"] },
      verdict: { type: "string", description: "Diagnóstico en 1-2 frases: qué frena la viralidad" },
      scores: {
        type: "object",
        required: ["gancho", "ritmo", "estructura", "visuales", "subtitulos", "cierre", "empaquetado"],
        properties: Object.fromEntries(["gancho", "ritmo", "estructura", "visuales", "subtitulos", "cierre", "empaquetado"].map((k) => [k, { type: "number" }])),
      },
      strengths: { type: "array", items: { type: "string" }, maxItems: 4 },
      issues: {
        type: "array", maxItems: 8,
        items: {
          type: "object", required: ["severity", "area", "problem", "fix"],
          properties: {
            t: { type: "number", description: "Segundo del vídeo donde ocurre, si aplica" },
            severity: { type: "string", enum: ["alta", "media", "baja"] },
            area: { type: "string", enum: ["gancho", "ritmo", "estructura", "visuales", "subtitulos", "cierre", "empaquetado", "rigor"] },
            problem: { type: "string", description: "Qué pasa, concreto, máximo 200 caracteres" },
            fix: { type: "string", description: "Cómo arreglarlo, concreto, máximo 200 caracteres" },
          },
        },
      },
      hook_options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3, description: "Primeras frases alternativas, listas para narrar" },
      title_options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3 },
      thumbnail_texts: { type: "array", items: { type: "string" }, maxItems: 3 },
      script_feedback: { type: "string", description: "Instrucciones para reescribir el guion de este vídeo, en imperativo" },
      guide_rules: { type: "array", items: { type: "string" }, maxItems: 6, description: "Reglas generales para todos los vídeos del canal que se deducen de este análisis" },
    },
  },
};
async function stepAnalyze(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel; const short = ch.format === "short";
  if (!v.video_url) throw new UserError("No hay vídeo montado que analizar");
  // Un mismo montaje solo se analiza una vez
  if (v.analysis?.status === "done" && v.analysis?.video_url === v.video_url && !job.payload?.force) return;
  const base = key("RENDER_URL").replace(/\/+$/, "");
  const system = `Eres un analista de retención de YouTube que ha estudiado miles de vídeos virales. Das diagnósticos honestos y accionables, nunca complacientes. Escribe en español, frases cortas.`;
  // Ya encargado por lotes: no hace falta volver a sacar los fotogramas
  if (job.payload?.batches?.analysis_0) {
    const r0 = await claudeTool(MODEL_FAST, system, [], ANALYSIS_TOOL, 6000, { job, tag: "analysis" });
    return finishAnalysis(job, v, ch, r0, job.payload.an_meta ?? {});
  }
  await sb.from("videos").update({ analysis: { status: "running", started_at: new Date().toISOString() } }).eq("id", v.id);
  const fr = await fetch(`${base}/frames`, { method: "POST", headers: { Authorization: `Bearer ${key("RENDER_SECRET")}`, "Content-Type": "application/json" }, body: JSON.stringify({ video_url: v.video_url, max_frames: short ? 20 : 28, every: short ? 2.5 : 8, width: short ? 320 : 480 }) });
  if (!fr.ok) throw new Error(`Fotogramas ${fr.status}: ${(await fr.text()).slice(0, 200)}`);
  const F = await fr.json();
  // Línea de tiempo igual que el montaje: escena = voz + 0,6 s, fundido de 0,5 s
  const { data: scenes } = await sb.from("scenes").select("n,narration,audio_duration,words,shots,keywords").eq("video_id", v.id).order("n");
  let t = 0; const lines: string[] = [];
  for (const [i, sc] of (scenes ?? []).entries()) {
    const dur = Math.max(1.6, Number(sc.audio_duration ?? 3) + 0.6);
    // deno-lint-ignore no-explicit-any
    const shots: any[] = sc.shots?.length ? sc.shots : [{ line: sc.narration, visual_type: "?" }];
    // deno-lint-ignore no-explicit-any
    const words: any[] = sc.words ?? [];
    let wi = 0;
    for (const sh of shots) {
      const n = String(sh.line ?? "").split(/\s+/).filter(Boolean).length;
      const st = words[wi]?.s ?? 0; wi += n;
      lines.push(`[${(t + st).toFixed(1)}s] (${sh.visual_type ?? "?"}${sh.media_kind === "video" ? ", vídeo" : ""}) ${sh.line}`);
    }
    if (sc.keywords?.length) lines.push(`   palabras en amarillo: ${sc.keywords.join(", ")}`);
    t += dur - (i < (scenes ?? []).length - 1 ? 0.5 : 0);
  }
  // deno-lint-ignore no-explicit-any
  const content: any[] = [{ type: "text", text: `${ch.style_guide ? `GUÍA DEL CANAL:\n${String(ch.style_guide).slice(0, 6000)}\n\n` : ""}${VIRAL_RULES(short)}\n\nVídeo de ${ch.name} (${short ? "Short vertical" : "vídeo largo"}), duración ${F.duration} s.\nTítulo: ${v.title}\nTexto de miniatura previsto: ${v.script?.thumbnail_text ?? "-"}\n\nNARRACIÓN CON TIEMPOS Y TIPO DE PLANO:\n${lines.join("\n")}\n\nA continuación, ${F.frames.length} fotogramas del vídeo final (uno cada ${F.step} s), con los subtítulos tal y como se ven:` }];
  // deno-lint-ignore no-explicit-any
  for (const f of F.frames as any[]) {
    content.push({ type: "text", text: `t=${f.t}s` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.b64 } });
  }
  if (v.thumbnail_url && !short) content.push({ type: "text", text: "Miniatura elegida:" }, { type: "image", source: { type: "url", url: v.thumbnail_url } });
  content.push({ type: "text", text: "Analiza el vídeo como lo vería un espectador que hace scroll: ¿se queda en el segundo 1? ¿llega al final? ¿lo comparte? Sé exigente y concreto, con segundos. Comprueba también que la imagen no destripa lo que la voz aún no ha revelado, que los subtítulos no se corten ni tapen lo importante y que las fotos reales y recreaciones estén bien usadas. Llama a guardar_analisis." });
  job.payload = { ...(job.payload ?? {}), an_meta: { frames: F.frames.length, duration: F.duration } };
  const r = await claudeTool(MODEL_FAST, system, content, ANALYSIS_TOOL, 6000, { job, tag: "analysis" });
  return finishAnalysis(job, v, ch, r, job.payload.an_meta);
}
// deno-lint-ignore no-explicit-any
async function finishAnalysis(job: Job, v: any, ch: any, r: any, meta: { frames?: number; duration?: number }) {
  // A veces la IA devuelve una lista como texto roto: se intenta leer y, si no, se deja vacía (si no, la app no puede abrir el vídeo)
  for (const [k, sch] of Object.entries((ANALYSIS_TOOL.input_schema as { properties: Record<string, { type?: string }> }).properties ?? {})) {
    if (sch?.type !== "array" || r.input?.[k] == null || Array.isArray(r.input[k])) continue;
    try { const x = JSON.parse(String(r.input[k])); r.input[k] = Array.isArray(x) ? x : []; } catch { r.input[k] = []; }
  }
  await bumpUsage(v.id, { ...usageOf(r), analyses: 1 }, { analysis: { ...r.input, status: "done", video_url: v.video_url, frames: meta.frames ?? null, duration: meta.duration ?? null, analyzed_at: new Date().toISOString() } });
  await log(job, `Análisis de «${v.title}»: ${r.input.score}/10, potencial ${r.input.viral_potential}`);
  if (ch.autopilot === "auto" || v.auto?.preapproved) await kickPlanner(ch.id, 5);
  // deno-lint-ignore no-explicit-any
  await enqueue("learn", { channel_id: ch.id, video_id: v.id, payload: { source: "analysis", material: `Análisis del vídeo montado «${v.title}» (${r.input.score}/10): ${r.input.verdict}\nProblemas:\n${(r.input.issues ?? []).map((i: any) => `- ${i.area}: ${i.problem} → ${i.fix}`).join("\n")}\nFunciona: ${(r.input.strengths ?? []).join("; ")}` } });
}

// ---------- Paso: miniaturas (3 fondos IA sin texto + texto compuesto en el servidor) ----------
// deno-lint-ignore no-explicit-any
async function composeThumb(v: any, bgUrl: string, text: string, idx: string) {
  const path = `${v.id}/thumb_${idx}.jpg`;
  const { data: signed, error } = await sb.storage.from("media").createSignedUploadUrl(path, { upsert: true });
  if (error || !signed) throw new Error(`No se pudo preparar la subida: ${error?.message}`);
  const base = key("RENDER_URL").replace(/\/+$/, "");
  const r = await fetch(`${base}/thumbnail`, { method: "POST", headers: { Authorization: `Bearer ${key("RENDER_SECRET")}`, "Content-Type": "application/json" }, body: JSON.stringify({ image_url: bgUrl, text, side: v.script?.thumbnail_layout === "top" ? "top" : "left", upload_url: signed.signedUrl }) });
  if (!r.ok) throw new Error(`Miniatura ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return sb.storage.from("media").getPublicUrl(path).data.publicUrl + `?v=${Date.now()}`;
}
async function stepThumbs(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel;
  // deno-lint-ignore no-explicit-any
  let thumbs: any[] = [...(v.thumbnails ?? [])];
  const text = String(job.payload?.text ?? v.script?.thumbnail_text ?? "").trim();
  // Solo cambiar el texto: se recomponen los fondos existentes
  if (job.payload?.recompose) {
    for (const [i, th] of thumbs.entries()) thumbs[i] = { ...th, text, url: await composeThumb(v, th.bg_url, text, `${th.id}_${Date.now() % 100000}`) };
    const sel = thumbs.find((x) => x.selected) ?? thumbs[0];
    await sb.from("videos").update({ thumbnails: thumbs, thumbnail_url: sel?.url ?? null, script: { ...v.script, thumbnail_text: text } }).eq("id", v.id);
    return;
  }
  // deno-lint-ignore no-explicit-any
  const concepts: string[] = (v.script?.thumbnail_concepts ?? []).filter((x: any) => String(x ?? "").trim());
  if (!concepts.length) concepts.push(v.script?.thumbnail_prompt || v.title);
  const batch = Number(job.payload?.batch ?? 0);
  const done = thumbs.filter((x) => (x.batch ?? 0) === batch).length;
  if (done >= (v.format === "long" ? 3 : 2)) return;
  const concept = batch === 0 ? concepts[done % concepts.length] : `${concepts[done % concepts.length]}. Fresh composition and camera angle, different from previous versions (variation ${batch}-${done})`;
  // Diseño «arriba»: texto enorme centrado en la parte superior (como los canales de animación que más crecen)
  const top = v.script?.thumbnail_layout === "top";
  const prompt = top
    ? `YouTube thumbnail, 16:9. ${concept}. The main characters are big and fill the lower two thirds, centered, with exaggerated, instantly readable emotions; the top 30% is a simple, plain background so huge text can go there. Very bold contrast, saturated colors, thick clean outlines, sharp focus. Style: ${v.script?.thumbnail_style ?? ch.style_prompt ?? "cinematic"}. Absolutely no text, letters, logos or watermarks.`
    : `YouTube thumbnail background, 16:9. ${concept}. One clear subject with a strong emotional expression, placed in the right half; the left 45% is simple and uncluttered so large text can go there. Bold contrast, vivid but natural colors, sharp focus, dramatic lighting. Style: ${v.script?.thumbnail_style ?? ch.style_prompt ?? "cinematic"}. Absolutely no text, letters, logos or watermarks.`;
  let bytes: Uint8Array | null;
  try { bytes = OPENAI_DOWN && KEYS["FAL_KEY"] ? await fluxImage(prompt, false) : await safeImage(prompt, false); } catch (e) {
    // OpenAI sin crédito: la miniatura se hace con FLUX
    if (e instanceof OverBudget || !KEYS["FAL_KEY"]) throw e;
    OPENAI_DOWN = true; bytes = await fluxImage(prompt, false);
  }
  if (!bytes) throw new UserError("No se pudo generar la imagen de la miniatura. Prueba «Otras 3».");
  const id = `${batch}_${done}`;
  const bg = await upload(`${v.id}/thumbbg_${id}.jpg`, bytes, "image/jpeg");
  const url = KEYS["RENDER_URL"] ? await composeThumb(v, bg, text, id) : bg;
  thumbs.push({ id, batch, concept, bg_url: bg, url, text, selected: false });
  if (!thumbs.some((x) => x.selected)) thumbs[0].selected = true;
  const sel = thumbs.find((x) => x.selected)!;
  await bumpUsage(v.id, { ai_images: 1 }, { thumbnails: thumbs, thumbnail_url: sel.url });
  if (done + 1 < 2) await enqueue("thumbs", { video_id: v.id, payload: { batch } });
  else await log(job, `Miniaturas listas para «${v.title}»`);
}

// ================= IA que aprende: banco de ideas, manual del canal y métricas =================
// deno-lint-ignore no-explicit-any
function playbookBlock(ch: any) {
  const g = GLOBAL_RULES ? `ERRORES QUE YA COMETIMOS Y NO SE REPITEN (todos los canales; obligatorio):\n${GLOBAL_RULES.slice(0, 2500)}\n\n` : "";
  return g + (ch.playbook ? `APRENDIZAJES DEL CANAL (lo que ya sabemos que funciona y lo que no; aplícalo siempre):\n${String(ch.playbook).slice(0, 4000)}\n\n` : "");
}

// ---------- Paso: generar ideas para el banco del canal (el corazón del canal) ----------
const IDEAS_TOOL = {
  name: "guardar_ideas",
  description: "Guarda las ideas finales, ya filtradas.",
  input_schema: {
    type: "object", required: ["ideas"],
    properties: {
      ideas: {
        type: "array", minItems: 5, maxItems: 22,
        items: {
          type: "object", required: ["kind", "title", "hook", "angle", "fit", "source_hint"],
          properties: {
            format: { type: "string", enum: ["short", "long"], description: "short = Short vertical de 45-60 s; long = vídeo largo horizontal" },
            kind: { type: "string", enum: ["single", "compilation"], description: "single = una historia; compilation = varias historias con un hilo común" },
            title: { type: "string", description: "Título final del vídeo, concreto y con curiosidad, menos de 60 caracteres" },
            hook: { type: "string", description: "La primera frase tal y como se narraría: el dato más sorprendente, sin contexto previo" },
            angle: { type: "string", description: "Qué lo hace increíble y por qué casi nadie lo conoce, 1-2 frases" },
            reason: { type: "string", description: "Por qué se compartiría, 1 frase" },
            stories: { type: "array", maxItems: 6, description: "Solo en recopilatorios: las historias, de menos a más impactante", items: { type: "object", required: ["title", "hook"], properties: { title: { type: "string" }, hook: { type: "string", description: "El dato sorprendente de esa historia, 1 frase" } } } },
            source_hint: { type: "string", description: "Título exacto del artículo de Wikipedia (en español si existe) que lo documenta" },
            fit: { type: "number", description: "0-10: cuánto encaja con la guía y los temas del canal. Sé honesto: menos de 8 si se sale del tema." },
          },
        },
      },
    },
  },
};
async function stepRefillIdeas(job: Job) {
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch) throw new UserError("Canal no encontrado");
  const focus = clean(job.payload?.focus ?? "");
  const want = job.payload?.kind === "compilation" ? "compilation" : job.payload?.kind === "single" ? "single" : "mix";
  const { data: vids } = await sb.from("videos").select("idea_title,status").eq("channel_id", ch.id).order("created_at", { ascending: false }).limit(300);
  const { data: bank } = await sb.from("idea_bank").select("title,focus").eq("channel_id", ch.id).order("created_at", { ascending: false }).limit(300);
  const approved = (vids ?? []).filter((x) => !["idea_review", "idea_rejected"].includes(x.status)).map((x) => x.idea_title).slice(0, 20);
  const rejected = (vids ?? []).filter((x) => x.status === "idea_rejected").map((x) => x.idea_title).slice(0, 30);
  const used = [...new Set([...(vids ?? []).map((x) => x.idea_title), ...(bank ?? []).filter((b) => !String(b.focus ?? "").startsWith("retirada")).map((x) => x.title)])].filter(Boolean);
  // Variedad: cuánto se ha repetido cada tema en los últimos 20 vídeos e ideas del canal
  const lastT = (vids ?? []).slice(0, 20).map((x) => topicOf(String(x.idea_title ?? ""))).filter(Boolean) as string[];
  const counts = Object.entries(lastT.reduce((a: Record<string, number>, t) => { a[t] = (a[t] ?? 0) + 1; return a; }, {})).sort((a, b) => b[1] - a[1]);
  const varietyBlock = focus ? "" : `\nVARIEDAD (obligatoria): como mucho 1 de cada 5 ideas puede ser de perros o gatos, y nunca dos ideas seguidas del mismo animal o tema. Reparte entre TODOS los temas del canal (animales salvajes y marinos, insectos, cuerpo humano, cerebro, comida, lugares del mundo, inventos, historia, espacio, plantas…).${counts.length ? ` En los últimos vídeos ya hay: ${counts.map(([t, n]) => `${t} ×${n}`).join(", ")}; prioriza lo que menos ha salido.` : ""}\n`;
  // Sin ideas de vídeos largos mientras el canal no llegue a los suscriptores fijados para empezar con largos
  const longLocked = Number(ch.schedule?.long_min_subs ?? 0) > Number(ch.yt_stats?.subs ?? 0);
  const allowedF: string[] = (ch.formats?.length ? ch.formats : [ch.format]).filter((f: string) => ["short", "long"].includes(f) && !(f === "long" && longLocked && job.payload?.format !== "long"));
  const wantF = ["short", "long"].includes(job.payload?.format) && allowedF.includes(job.payload.format) ? job.payload.format : allowedF.length === 1 ? allowedF[0] : "mix";
  const longMin = ch.format === "long" ? ch.target_minutes : (ch.long_minutes ?? 8);
  const searchLine = " La mitad de las ideas de vídeo largo responden a algo que la gente busca en YouTube o Google («¿Por qué…?», «¿Qué pasó con…?», «Cómo…»): su título coincide con esa búsqueda para que el vídeo reciba visitas durante años; la otra mitad son ideas virales.";
  const fmtLine = wantF === "short" ? "Shorts verticales de 45-60 s (un recopilatorio en Short tiene 3 historias como máximo). Todas las ideas con format: short." : wantF === "long" ? `vídeos largos de ~${longMin} min (un recopilatorio largo tiene 4-6 historias). Todas las ideas con format: long.${searchLine}` : `el canal publica Shorts (45-60 s, recopilatorio de 3 historias como máximo) Y vídeos largos de ~${longMin} min (historias con más profundidad, o recopilatorios de 4-6 historias). Mezcla: unas 3 de cada 5 en Short y 2 de cada 5 en largo; indica el formato de cada idea.${searchLine}`;
  // Canales de listas («5 curiosidades»): cada idea es un tema + exactamente 5 curiosidades poco conocidas
  const list5 = ch.idea_format === "list5";
  const system = list5 ? `Eres el editor jefe de un canal de YouTube faceless de curiosidades. Cada vídeo es UN tema concreto que el público ya conoce y le importa, contado con EXACTAMENTE 5 curiosidades poco conocidas, reales y comprobables (nada de datos que circulan por todas partes: si es un dato típico, lo cambias por otro). Sigue la guía del canal y su reparto de temas. Escribe en ${ch.language === "es" ? "español" : ch.language}.` : `Eres el editor jefe de un canal de YouTube faceless y tu trabajo más importante es decidir qué historias se cuentan. Conoces a fondo la historia y eliges solo hechos REALES y documentados (nada de leyendas presentadas como hechos ni datos que no puedas respaldar con un artículo de Wikipedia). Cada idea tiene que encajar de lleno con la identidad y los temas del canal: si una historia es buena pero no es del canal, la descartas. Buscas lo poco conocido: nada de lo que sale en todos los documentales. Escribe en ${ch.language === "es" ? "español" : ch.language}.`;
  const user = `CANAL: ${ch.name}
Nicho: ${ch.niche}
TEMAS DEL CANAL (obligatorio, solo de aquí): ${ch.topics || ch.niche}
Formato: ${fmtLine}
${ch.style_guide ? `\nGUÍA DEL CANAL:\n${String(ch.style_guide).slice(0, 5000)}\n` : ""}${playbookBlock(ch)}${focus ? `\nENFOQUE PEDIDO AHORA POR EL AUTOR (todas las ideas deben ir de esto): ${focus}\n` : ""}
${varietyBlock}${approved.length ? `Ideas que el autor APROBÓ (busca más de este estilo, sin repetirlas):\n${approved.map((t) => `- ${t}`).join("\n")}\n` : ""}${rejected.length ? `\nIdeas que el autor RECHAZÓ (evita ese tipo de tema o enfoque):\n${rejected.map((t) => `- ${t}`).join("\n")}\n` : ""}
Ya usadas o en cola (no repetir ni parafrasear la misma historia):
${used.slice(0, 220).map((t) => `- ${t}`).join("\n") || "-"}

${list5 ? `TAREA: elige mentalmente (sin escribirlos) unos 20 temas y entrega directamente con guardar_ideas los 12 mejores, que cumplan TODO:
1. Un tema concreto y popular (un animal, una parte del cuerpo o la mente, un personaje o evento de actualidad, un objeto cotidiano…), según el reparto de temas de la guía. Nada de temas ya usados.
2. PREGUNTA-HILO (lo que hizo que «¿Los cuervos guardan rencor durante años?» tuviera 9.666 visitas y se viera entero, frente a ~1.300 de las listas sueltas): el vídeo gira alrededor de UNA pregunta intrigante y emocional que el espectador quiere ver resuelta («¿Tu perro sabe cuándo vas a volver?», «¿Por qué un cuervo podría odiarte sin conocerte?»). Nada de temas sin intriga (historia de un alimento, listas de cifras).
3. kind: compilation, y en stories EXACTAMENTE 5 curiosidades de ese tema (title: 2-5 palabras; hook: el dato en una frase), de menos a más sorprendente, y conectadas con la pregunta: las 4 primeras acercan la respuesta y la 5.ª la RESUELVE con el giro más fuerte. Todas reales y poco conocidas.
4. title: la pregunta-hilo tal cual, de 45 caracteres como máximo, sin hashtags ni emojis y sin número.
5. hook: la primera frase, que plantea la pregunta directamente al espectador («¿Sabes por qué un cuervo podría guardarte rencor durante años?»).
6. source_hint: el artículo de Wikipedia del tema. fit: 8 o más solo si encaja de lleno con la guía.
Todas con format: short. Varía los temas entre sí. Llama a guardar_ideas.` : `TAREA: piensa unas 30 candidatas y quédate solo con las 20 mejores, que cumplan TODO:
1. Encajan con los temas del canal (fit 8 o más).
2. Son hechos reales y documentados, con un artículo de Wikipedia que los respalde.
3. Se entienden en una frase y provocan "¿en serio pasó esto?".
4. El gancho (hook) es la frase con la que arrancaría el vídeo: el dato más fuerte primero.
${want === "compilation" ? "5. TODAS deben ser recopilatorios (kind: compilation): un hilo común potente (\"Los 3 animales que...\", \"4 errores que...\") y cada historia con su dato sorprendente." : want === "single" ? "5. Todas deben ser de una sola historia (kind: single)." : "5. Mezcla: unas 2 de cada 3 de una sola historia y 1 de cada 3 recopilatorios con un hilo común potente (\"Los 3 animales que...\", \"4 errores que...\")."}
Varía épocas, países y tipos de historia. Llama a guardar_ideas.`}`;
  // Pedidas desde la web (now): al momento. Las automáticas de cada mañana, por lotes (la mitad de precio, pueden tardar)
  const r = await claudeTool(MODEL_FAST, system, user, IDEAS_TOOL, list5 ? 32000 : 20000, job.payload?.now ? undefined : { job, tag: "ideas" });
  // A veces el modelo entrega la lista como texto JSON en vez de como array
  // deno-lint-ignore no-explicit-any
  let ideas: any = r.input?.ideas ?? [];
  if (typeof ideas === "string") { try { ideas = parseJson(ideas); } catch (_) { ideas = []; } }
  if (!Array.isArray(ideas)) ideas = [];
  if (!ideas.length) throw new Error(`El generador no devolvió ideas (${r.stop}; claves: ${Object.keys(r.input ?? {}).join(",")})`);
  const seen = new Set(used.map((t) => String(t).toLowerCase()));
  const rows = ideas
    // deno-lint-ignore no-explicit-any
    .filter((i: any) => i?.title && Number(i.fit ?? 0) >= 7.5 && !seen.has(String(i.title).toLowerCase()))
    // deno-lint-ignore no-explicit-any
    .map((i: any) => ({ ...i, format: wantF === "mix" ? (allowedF.includes(i.format) ? i.format : allowedF[0]) : wantF }))
    // Shorts recopilatorios (varias historias) fuera, salvo en los canales de «5 curiosidades»: los datos dicen que un Short funciona con una sola historia
    // deno-lint-ignore no-explicit-any
    .filter((i: any) => list5 || i.format !== "short" || !(i.kind === "compilation" && Array.isArray(i.stories) && i.stories.length >= 2))
    // deno-lint-ignore no-explicit-any
    .map((i: any) => ({
      channel_id: ch.id, format: i.format, title: clean(i.title), angle: clean(i.angle), reason: clean(i.reason), hook: clean(i.hook),
      kind: i.kind === "compilation" && Array.isArray(i.stories) && i.stories.length >= 2 ? "compilation" : "single",
      // deno-lint-ignore no-explicit-any
      stories: i.kind === "compilation" && Array.isArray(i.stories) ? i.stories.slice(0, list5 ? 5 : i.format === "short" ? 3 : 6).map((x: any) => ({ title: clean(x.title), hook: clean(x.hook) })) : [],
      source_hint: clean(i.source_hint) || null, fit: Number(i.fit ?? 0), focus: focus || null,
    }));
  // deno-lint-ignore no-explicit-any
  let inserted: any[] = [];
  if (rows.length) { const { data } = await sb.from("idea_bank").insert(rows).select("id"); inserted = data ?? []; }
  await log(job, `Ideas nuevas para ${ch.name}: ${rows.length} de ${ideas.length} candidatas pasan el filtro de la guía${focus ? ` (enfoque: ${focus})` : ""}`);
  const n = Number(job.payload?.then_draw ?? 0);
  if (n > 0 && (focus || want !== "mix" || job.payload?.format)) {
    // Ideas pedidas con un enfoque: van directas a Revisar
    const ids = inserted.slice(0, n).map((x) => x.id);
    if (ids.length) {
      const { data: picked } = await sb.from("idea_bank").update({ used: true }).in("id", ids).select("*");
      if (picked?.length) await sb.from("videos").insert(picked.map((b) => ({ channel_id: b.channel_id, format: b.format, status: "idea_review", idea_title: b.title, idea_angle: b.angle, idea_reason: b.reason, idea_hook: b.hook, idea_kind: b.kind, idea_stories: b.stories, idea_evidence: b.source_hint ? [{ title: b.source_hint, url: `https://es.wikipedia.org/w/index.php?search=${encodeURIComponent(b.source_hint)}` }] : [], usage: {} })));
    }
  } else if (n > 0) await sb.rpc("draw_ideas_internal", { p_channel: ch.id, p_n: n });
}

// ---------- Paso: aprender (actualiza el manual del canal con lo que ha pasado) ----------
async function stepLearn(job: Job) {
  const { data: ch } = await sb.from("channels").select("id,name,niche,format,playbook").eq("id", job.channel_id).single();
  if (!ch) return;
  const material = String(job.payload?.material ?? "").slice(0, 6000);
  if (!material.trim()) return;
  const system = `Mantienes el "manual aprendido" de un canal de YouTube: reglas cortas y concretas que el guionista aplica en cada vídeo para no repetir errores y repetir lo que funciona. Generalizas: conviertes cada corrección o dato en una regla aplicable a vídeos futuros, no en una nota sobre un vídeo concreto. Escribe en español.`;
  const user = `Canal: ${ch.name} (${ch.niche}, ${ch.format === "short" ? "Shorts" : "vídeos largos"})\n\nMANUAL ACTUAL:\n${ch.playbook || "(vacío)"}\n\nLO QUE ACABA DE PASAR (${job.payload?.source}):\n${material}\n\nActualiza el manual: añade lo nuevo, refuerza lo que se repite, corrige lo que contradiga datos reales (las métricas de YouTube mandan sobre las opiniones) y elimina lo redundante. Máximo 25 reglas en viñetas, agrupadas por: Gancho, Guion, Planos e imágenes, Subtítulos, Cierre, Títulos y temas. Llama a guardar.`;
  const r = await claudeTool(MODEL_CHEAP, system, user, { name: "guardar", description: "Guarda el manual actualizado", input_schema: { type: "object", required: ["playbook", "new_lessons"], properties: { playbook: { type: "string" }, new_lessons: { type: "array", items: { type: "string" }, maxItems: 3, description: "Lo nuevo aprendido ahora, 1 frase cada una" } } } }, 3000);
  let pb = String(r.input.playbook ?? "").trim();
  // Las reglas fijas del dueño se conservan siempre, literales y al principio
  const fixed = String(ch.playbook ?? "").match(/^REGLAS FIJAS DEL DUEÑO[\s\S]*?\n\n/)?.[0];
  if (fixed) pb = fixed + pb.replace(/^REGLAS FIJAS DEL DUEÑO[\s\S]*?\n\n/, "");
  if (pb.length > 40) await sb.from("channels").update({ playbook: pb.slice(0, 6000), playbook_updated_at: new Date().toISOString() }).eq("id", ch.id);
  const ls = (r.input.new_lessons ?? []).map((l: string) => ({ channel_id: ch.id, video_id: job.video_id ?? null, source: String(job.payload?.source ?? "otro"), lesson: clean(l).slice(0, 300) })).filter((x: { lesson: string }) => x.lesson);
  if (ls.length) await sb.from("lessons").insert(ls);
  if (job.video_id) await bumpUsage(job.video_id, usageOf(r));
}

// ---------- Paso: métricas de YouTube (API gratuita) y aprendizaje semanal ----------
async function stepMetrics(job: Job) {
  if (!KEYS["YOUTUBE_API_KEY"]) return;
  const { data: vids } = await sb.from("videos").select("id,channel_id,youtube_video_id,title,published_at,stats,duration_sec,script").not("youtube_video_id", "is", null).in("status", ["published", "scheduled"]).order("created_at", { ascending: false }).limit(200);
  const list = vids ?? [];
  for (let i = 0; i < list.length; i += 50) {
    const chunk = list.slice(i, i + 50);
    const d = await yt("videos", { part: "statistics,snippet", id: chunk.map((x) => x.youtube_video_id).join(",") });
    // deno-lint-ignore no-explicit-any
    const by = new Map((d.items ?? []).map((it: any) => [it.id, it]));
    for (const v of chunk) {
      // deno-lint-ignore no-explicit-any
      const it: any = by.get(v.youtube_video_id); if (!it) continue;
      const st = { views: Number(it.statistics.viewCount ?? 0), likes: Number(it.statistics.likeCount ?? 0), comments: Number(it.statistics.commentCount ?? 0) };
      const hist = [...((v.stats?.history ?? []) as unknown[]), { d: new Date().toISOString().slice(0, 10), ...st }].slice(-60);
      const published = v.published_at ?? it.snippet?.publishedAt ?? null;
      await sb.from("videos").update({ stats: { ...(v.stats ?? {}), ...st, history: hist }, stats_at: new Date().toISOString(), published_at: published }).eq("id", v.id);
      Object.assign(v, { stats: { ...st }, published_at: published });
    }
  }
  // Canales conectados con su cuenta de YouTube: analíticas completas (retención, fuentes de tráfico…) y aprenden de ellas
  const { data: conn } = await sb.from("youtube_tokens").select("channel_id");
  const connected = new Set((conn ?? []).map((x) => x.channel_id));
  for (const id of connected) { await enqueue("sequels", { channel_id: id, delaySec: 900 }); await enqueue("analytics", { channel_id: id }); await enqueue("money", { channel_id: id, delaySec: 60 }); await enqueue("audience", { channel_id: id, delaySec: 120 }); }
  // Calendario recomendado de los canales sin YouTube conectado (los conectados lo recalculan tras leer su público)
  const { data: allCh } = await sb.from("channels").select("id").neq("status", "archived");
  for (const c of allCh ?? []) if (!connected.has(c.id)) await enqueue("advise", { channel_id: c.id, delaySec: 300 });
  // El resto, una vez por semana y canal, aprende solo de las métricas públicas
  const byCh = new Map<string, typeof list>();
  for (const v of list) { if (!byCh.has(v.channel_id)) byCh.set(v.channel_id, []); byCh.get(v.channel_id)!.push(v); }
  for (const [chId, vs] of byCh) {
    if (connected.has(chId)) continue;
    const mature = vs.filter((v) => v.published_at && Date.now() - new Date(v.published_at).getTime() > 2 * 864e5);
    if (mature.length < 2) continue;
    const { data: last } = await sb.from("lessons").select("created_at").eq("channel_id", chId).eq("source", "metricas").order("created_at", { ascending: false }).limit(1);
    if (last?.[0] && Date.now() - new Date(last[0].created_at).getTime() < 7 * 864e5) continue;
    const rows = mature.map((v) => {
      const days = Math.max(1, (Date.now() - new Date(v.published_at!).getTime()) / 864e5);
      const first = v.script?.scenes?.[0]?.shots?.[0]?.line ?? v.script?.scenes?.[0]?.narration ?? "";
      return `- «${v.title}» | ${v.stats?.views ?? 0} visitas (${Math.round((v.stats?.views ?? 0) / days)}/día), ${v.stats?.likes ?? 0} likes, ${v.stats?.comments ?? 0} comentarios, ${v.duration_sec ?? "?"} s | gancho: «${String(first).slice(0, 140)}»`;
    }).join("\n");
    await enqueue("learn", { channel_id: chId, payload: { source: "metricas", material: `Rendimiento real en YouTube de los vídeos del canal (compara los mejores con los peores y deduce qué temas, ganchos, títulos y duraciones funcionan):\n${rows}` } });
  }
}

// ---------- Paso: revisar las imágenes de un vídeo ya montado (sin gastar tokens de Claude) ----------
// Quita las imágenes que no encajan (IA generada desde la frase suelta o foto de archivo que no corresponde) y las vuelve a buscar
async function stepFixVisuals(job: Job) {
  const v = await getVideo(job.video_id);
  const { data: scenes } = await sb.from("scenes").select("id,n,shots").eq("video_id", v.id).order("n");
  let bad = 0; const notes: string[] = [];
  for (const sc of scenes ?? []) {
    let changed = false;
    // deno-lint-ignore no-explicit-any
    const shots = (sc.shots ?? []).map((sh: any) => {
      const url = String(sh.media_url ?? "");
      if (!url || sh.visual_type === "reframe") return sh;
      const aiFile = /\/i_\d+_\d+(_\d+)?\.(png|jpg)/.test(url);
      const lineOnlyAi = aiFile && sh.visual_type !== "ai" && !sh.gen;
      // En las miniaturas de Commons el nombre real va en el penúltimo tramo de la ruta (el último es «3840px-thumbnail.jpg»)
      const parts = url.split("?")[0].split("/");
      const file = decodeURIComponent((/thumbnail\.\w+$/.test(parts[parts.length - 1]) ? parts[parts.length - 2] : parts[parts.length - 1]) ?? "").replace(/^\d+px-/, "");
      // Lo que se buscaba: la búsqueda de archivo o, si la foto vino de un plan B, el principio del prompt visual
      const want = sh.archive_query || sh.stock_query || String(sh.visual_prompt ?? "").split(/[,.]/)[0].split(/\s+/).slice(0, 6).join(" ");
      const wrongArchive = /wiki(media|pedia)\.org/.test(url) && (sh.credit || sh.archive_query) && want && matchScore(want, `${file} ${sh.credit?.title ?? ""}`) < 0.5;
      if (!lineOnlyAi && !wrongArchive) return sh;
      bad++; changed = true;
      if (notes.length < 6) notes.push(`«${String(sh.line).slice(0, 40)}» (${lineOnlyAi ? "imagen IA sin contexto" : "foto de archivo que no corresponde"})`);
      return { ...sh, media_url: null, media_kind: null, credit: null, gen: null, reframe: sh.visual_type === "reframe" ? sh.reframe : null };
    });
    // Los acercamientos que dependían de una imagen quitada se recalculan
    // deno-lint-ignore no-explicit-any
    for (let i = 0; i < shots.length; i++) if (shots[i].visual_type === "reframe" && i > 0 && !shots[i - 1].media_url) { shots[i] = { ...shots[i], media_url: null }; changed = true; }
    if (changed && !job.payload?.dry) await sb.from("scenes").update({ shots, media_url: null, media_kind: null }).eq("id", sc.id);
  }
  if (!bad) { await log(job, `Revisión de imágenes de «${v.title}»: todo encaja`); return; }
  await log(job, `Revisión de imágenes de «${v.title}»: ${bad} imágenes no encajaban y se rehacen. ${notes.join("; ")}`, "warn");
  if (job.payload?.dry) return;
  await sb.from("videos").update({ status: "producing", stage: "Volviendo a montar", progress: 45, error: null, analysis: null }).eq("id", v.id);
  await enqueue("visuals", { video_id: v.id });
}

// ---------- Proveedores baratos: Fish Audio (voz), transcripción de OpenAI (tiempos por palabra) y FLUX en fal.ai (imágenes) ----------
const FISH_MODEL = "s2-pro";
const FLUX_MODEL = "fal-ai/flux/schnell";
const plain = (t: unknown) => String(t ?? "").replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
async function fishTts(text: string, voiceId: string | undefined, model = FISH_MODEL) {
  const nb = new TextEncoder().encode(text).length;
  await reserve("fish_bytes", nb);
  const r = await fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: { Authorization: `Bearer ${key("FISH_AUDIO_API_KEY")}`, "Content-Type": "application/json", model },
    body: JSON.stringify({ text, ...(voiceId ? { reference_id: voiceId } : {}), format: "mp3", mp3_bitrate: 128, normalize: true, latency: "normal" }),
  });
  if (!r.ok) {
    await unreserve("fish_bytes", nb);
    const t = (await r.text()).slice(0, 200);
    if (r.status === 401 || r.status === 402 || /balance|credit|payment/i.test(t)) throw new UserError(`Fish Audio: sin crédito o clave no válida (${r.status}): ${t}`);
    throw new Error(`Fish Audio ${r.status}: ${t}`);
  }
  return new Uint8Array(await r.arrayBuffer());
}
// Voces de la biblioteca de Fish en un idioma, de más a menos valoradas
// Generador de voz propio en Modal (Chatterbox en tarjeta gráfica por segundos). Devuelve audio mp3 y tiempos por palabra.
// La clave del generador se deriva del secreto de Modal (igual que en .github/workflows/modal-deploy.yml)
const MODAL_TTS_URL = "https://giolmacia--faceless-tts.modal.run";
async function modalAuth() {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${key("MODAL_TOKEN_SECRET")}tts`));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}
async function modalTts(text: string, language: string, opts: { ref_url?: string; ref_start?: number; ref_len?: number; exaggeration?: number; cfg_weight?: number } = {}) {
  // Por encargo: se pide (devuelve un número) y se recoge cuando está lista. La primera vez del día tarda ~1 min
  // (arranca la tarjeta gráfica); si no llega en ~100 s, el trabajo se reintenta con el generador ya encendido.
  const auth = await modalAuth();
  const r = await fetch(MODAL_TTS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auth, text, language, ...opts }) });
  if (!r.ok) throw new Error(`Voz propia (Modal) ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const sub = await r.json();
  if (sub.error || !sub.call_id) throw new Error(`Voz propia (Modal): ${sub.error ?? "sin número de encargo"}`);
  // deno-lint-ignore no-explicit-any
  let d: any = { pending: true };
  for (let i = 0; i < 34 && d.pending; i++) {
    await new Promise((res) => setTimeout(res, 3000));
    const g = await fetch(`${MODAL_TTS_URL.replace("faceless-tts", "faceless-tts-result")}?call_id=${encodeURIComponent(sub.call_id)}&auth=${auth}`);
    if (g.ok) d = await g.json();
  }
  if (d.pending) throw new Error("Voz propia (Modal): el generador está arrancando, se reintenta");
  if (d.error) throw new Error(`Voz propia (Modal): ${d.error}`);
  return { bytes: b64ToBytes(d.audio_b64), duration: Number(d.duration), words: (d.words ?? []) as { word: string; start: number; end: number }[] };
}
async function fishVoices(lang: string, n: number) {
  const r = await fetch(`https://api.fish.audio/model?page_size=${n}&page_number=1&sort_by=score&language=${encodeURIComponent(lang)}`, { headers: { Authorization: `Bearer ${key("FISH_AUDIO_API_KEY")}` } });
  if (!r.ok) throw new Error(`Fish Audio voces ${r.status}: ${(await r.text()).slice(0, 150)}`);
  const d = await r.json();
  // deno-lint-ignore no-explicit-any
  return (d.items ?? []).map((x: any) => ({ id: String(x._id ?? x.id), title: String(x.title ?? "") })).filter((x: { id: string }) => x.id && x.id !== "undefined");
}
const normW = (w: string) => String(w).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9ñ]/g, "");
// Los subtítulos muestran el texto del guion con los tiempos de la transcripción; las palabras que no casan (cifras, nombres) se reparten entre sus vecinas
function alignWords(text: string, ww: { word: string; start: number; end: number }[], dur: number) {
  const sw = text.split(/\s+/).filter(Boolean);
  const nw = ww.map((x) => normW(x.word));
  const out = sw.map((w) => ({ w, s: NaN, e: NaN }));
  let j = 0;
  sw.forEach((w, i) => {
    const n = normW(w); if (!n) return;
    for (let k = j; k < Math.min(j + 5, nw.length); k++) if (nw[k] === n) { out[i].s = Number(ww[k].start); out[i].e = Number(ww[k].end); j = k + 1; break; }
  });
  for (let i = 0; i < out.length; i++) {
    if (!isNaN(out[i].s)) continue;
    let k = i; while (k < out.length && isNaN(out[k].s)) k++;
    const a = i > 0 ? out[i - 1].e : 0; const b = k < out.length ? out[k].s : dur;
    const step = Math.max(0, b - a) / (k - i);
    for (let m = i; m < k; m++) { out[m].s = a + step * (m - i); out[m].e = a + step * (m - i + 1); }
    i = k - 1;
  }
  return out.map((x) => ({ w: x.w, s: Math.round(x.s * 1000) / 1000, e: Math.round(x.e * 1000) / 1000 }));
}
async function whisperWords(bytes: Uint8Array, text: string, lang: string) {
  const est = bytes.length / 16000; // mp3 a 128 kbps
  await reserve("stt_sec", Math.ceil(est));
  const fd = new FormData();
  fd.append("file", new Blob([bytes as unknown as BlobPart], { type: "audio/mpeg" }), "voice.mp3");
  fd.append("model", "whisper-1");
  fd.append("response_format", "verbose_json");
  fd.append("timestamp_granularities[]", "word");
  if (lang) fd.append("language", String(lang).slice(0, 2));
  fd.append("prompt", text.slice(0, 800));
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key("OPENAI_API_KEY")}` }, body: fd });
  if (!r.ok) { await unreserve("stt_sec", Math.ceil(est)); throw new Error(`transcripción ${r.status}: ${(await r.text()).slice(0, 150)}`); }
  const d = await r.json();
  const duration = Number(d.duration) || est;
  return { words: alignWords(text, d.words ?? [], duration), duration };
}
// FLUX: devuelve null si el filtro de contenido la marca (se busca alternativa, como con OpenAI)
async function fluxImage(prompt: string, short: boolean, model = FLUX_MODEL) {
  await reserve("flux_images", 1);
  const r = await fetch(`https://fal.run/${model}`, {
    method: "POST",
    headers: { Authorization: `Key ${key("FAL_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, image_size: short ? { width: 864, height: 1536 } : { width: 1536, height: 864 }, num_images: 1, output_format: "jpeg", enable_safety_checker: true }),
  });
  if (!r.ok) {
    await unreserve("flux_images", 1);
    const t = (await r.text()).slice(0, 200);
    if (r.status === 401 || r.status === 403 || /balance|credit|locked/i.test(t)) throw new UserError(`fal.ai: sin crédito o clave no válida (${r.status}): ${t}`);
    throw new Error(`fal.ai ${r.status}: ${t}`);
  }
  const d = await r.json();
  if (d.has_nsfw_concepts?.[0]) return null;
  const url = d.images?.[0]?.url;
  if (!url) throw new Error("fal.ai no devolvió imagen");
  const img = await fetch(url);
  if (!img.ok) throw new Error(`fal.ai descarga ${img.status}`);
  return new Uint8Array(await img.arrayBuffer());
}

// ---------- Paso: prueba de proveedores (no toca el vídeo) ----------
// Genera la narración de un Short ya hecho con varias voces de Fish y sus imágenes IA con FLUX,
// y lo deja en media/tests/{video}/compare.json junto a la voz de ElevenLabs y las imágenes de GPT que ya tenía.
// payload: { gpt_quality?: "low" (GPT Image en esa calidad, mismos planos), shots?: [índices de planos IA], fish_voice?: un ID concreto, voices?: 3 (si no hay ID, las más valoradas en el idioma del canal), fish_model?, flux_model?, images?: 4, skip_voice?, skip_images? }
async function stepCompare(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel; const short = ch.format === "short";
  const p = job.payload ?? {};
  const dir = `tests/${v.id}`;
  const { data: scenes } = await sb.from("scenes").select("n,narration,audio_url,audio_duration,shots").eq("video_id", v.id).order("n");
  if (!scenes?.length) throw new UserError("El vídeo no tiene escenas");
  // Lo ya generado se guarda en el payload: si el trabajo se corta, no se paga dos veces
  // deno-lint-ignore no-explicit-any
  const out: any = p.out ?? { video_id: v.id, title: v.title, format: ch.format, created: new Date().toISOString(), notes: [] };
  const save = async () => { job.payload = { ...p, out }; await sb.from("jobs").update({ payload: job.payload }).eq("id", job.id); };
  if (!p.skip_voice && KEYS["FISH_AUDIO_API_KEY"] && !out.voice?.done) {
    const text = scenes.map((s) => plain(s.narration)).join(" ");
    const model = p.fish_model || FISH_MODEL;
    out.voice = out.voice ?? { text, chars: text.length, bytes_text: new TextEncoder().encode(text).length, model, eleven: scenes.map((s) => ({ n: s.n, url: s.audio_url, duration: s.audio_duration })), fish: [] };
    let voices: { id: string; title: string }[] = p.fish_voice ? [{ id: String(p.fish_voice), title: "elegida" }] : [];
    if (!voices.length) { try { voices = await fishVoices(String(ch.language || "es"), Number(p.voices ?? 3)); } catch (e) { out.notes.push(`No se pudo listar voces: ${(e as Error).message}`); } }
    if (!voices.length) voices = [{ id: "", title: "por defecto" }];
    for (const vo of voices) {
      if (out.voice.fish.some((x: { id: string }) => x.id === vo.id)) continue;
      const t0 = Date.now();
      const bytes = await fishTts(text, vo.id || undefined, model);
      // deno-lint-ignore no-explicit-any
      const item: any = { id: vo.id, title: vo.title, url: await upload(`${dir}/fish_${vo.id || "default"}.mp3`, bytes, "audio/mpeg"), seconds_to_generate: Math.round((Date.now() - t0) / 100) / 10, audio_seconds: Math.round(bytes.length / 1600) / 10 };
      // Con la primera voz se prueba también el cálculo de tiempos de los subtítulos
      if (!out.voice.fish.length && KEYS["OPENAI_API_KEY"]) {
        try { const w = await whisperWords(bytes, text, ch.language); item.words_sample = w.words.slice(0, 25); item.duration = w.duration; } catch (e) { out.notes.push(`Tiempos por palabra: ${(e as Error).message || (e as Error).constructor.name}`); }
      }
      out.voice.fish.push(item);
      await save();
    }
    out.voice.done = true;
  } else if (!p.skip_voice && !KEYS["FISH_AUDIO_API_KEY"]) out.notes.push("Falta FISH_AUDIO_API_KEY: no se ha probado la voz");
  if (!p.skip_images && KEYS["FAL_KEY"] && !out.images?.done) {
    const model = p.flux_model || FLUX_MODEL;
    // deno-lint-ignore no-explicit-any
    const shots = scenes.flatMap((s) => (s.shots ?? []).filter((x: any) => x.gen === "ai" && x.media_url)).slice(0, Number(p.images ?? 4));
    out.images = out.images ?? { model, items: [] };
    for (const sh of shots.slice(out.images.items.length)) {
      const prompt = ctxPrompt(sh, v, ch);
      const bytes = await fluxImage(prompt, short, model);
      out.images.items.push({ line: sh.line, prompt, gpt: sh.media_url, flux: bytes ? await upload(`${dir}/flux_${out.images.items.length}.jpg`, bytes, "image/jpeg") : null });
      await save();
    }
    out.images.done = true;
  } else if (!p.skip_images && !KEYS["FAL_KEY"]) out.notes.push("Falta FAL_KEY: no se han probado las imágenes");
  if (p.gpt_quality && !out.gpt?.done) {
    // deno-lint-ignore no-explicit-any
    const all = scenes.flatMap((s) => (s.shots ?? []).filter((x: any) => x.gen === "ai" && x.media_url));
    // deno-lint-ignore no-explicit-any
    const pick: any[] = Array.isArray(p.shots) ? p.shots.map((i: number) => all[i]).filter(Boolean) : all.slice(0, Number(p.images ?? 4));
    out.gpt = out.gpt ?? { quality: p.gpt_quality, items: [] };
    for (const sh of pick.slice(out.gpt.items.length)) {
      const prompt = ctxPrompt(sh, v, ch);
      const bytes = await aiImage(prompt, short, String(p.gpt_quality));
      out.gpt.items.push({ line: sh.line, prompt, medium: sh.media_url, [String(p.gpt_quality)]: await upload(`${dir}/gpt_${p.gpt_quality}_${out.gpt.items.length}.jpg`, bytes, "image/jpeg") });
      await save();
    }
    out.gpt.done = true;
  }
  await upload(`${dir}/compare.json`, new TextEncoder().encode(JSON.stringify(out, null, 2)), "application/json");
  await log(job, `Prueba de proveedores lista: ${out.voice?.fish?.length ?? 0} voces de Fish y ${out.images?.items?.length ?? 0} imágenes FLUX en media/${dir}/compare.json`);
}

// ---------- YouTube con la cuenta del canal (OAuth): analíticas reales ----------
// Proyecto de Google Cloud del canal: «2» usa GOOGLE_CLIENT_ID_2/SECRET_2 y su propia cuota diaria (10.000 unidades más)
async function ytProject(channelId: string): Promise<string | null> {
  const { data } = await sb.from("channels").select("yt_project").eq("id", channelId).maybeSingle();
  const p = String(data?.yt_project ?? "").trim();
  return p && p !== "1" ? p : null;
}
async function ytAccess(channelId: string): Promise<string | null> {
  const { data: tok } = await sb.from("youtube_tokens").select("refresh_token").eq("channel_id", channelId).maybeSingle();
  if (!tok) return null;
  const proj = await ytProject(channelId); const sfx = proj ? `_${proj}` : "";
  const t = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: key(`GOOGLE_CLIENT_ID${sfx}`), client_secret: key(`GOOGLE_CLIENT_SECRET${sfx}`), refresh_token: tok.refresh_token, grant_type: "refresh_token" }) });
  if (!t.ok) throw new UserError(`No se pudo renovar el acceso a YouTube (${t.status}). Vuelve a conectar el canal.`);
  return (await t.json()).access_token;
}
// deno-lint-ignore no-explicit-any
async function ytGet(token: string, url: string, params: Record<string, string>): Promise<any> {
  const u = new URL(url); u.search = new URLSearchParams(params).toString();
  const r = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) {
    const t = (await r.text()).slice(0, 250);
    if (r.status === 403 && /insufficient|scope|PERMISSION/i.test(t)) throw new UserError("Falta el permiso de analíticas de YouTube: vuelve a conectar el canal (Reconectar YouTube).");
    if (r.status === 403 && /accessNotConfigured|has not been used|disabled/i.test(t)) throw new UserError(`Activa la «${/analytics/i.test(url) ? "YouTube Analytics API" : "YouTube Data API v3"}» en Google Cloud (APIs y servicios → Biblioteca) y vuelve a pedir las analíticas.`);
    throw new Error(`YouTube ${r.status}: ${t}`);
  }
  return r.json();
}
const YTA = "https://youtubeanalytics.googleapis.com/v2/reports";
// Inicio de cada escena en el vídeo montado (como render.js: voz + 0,6 s, fundidos de 0,5 s)
// deno-lint-ignore no-explicit-any
function sceneTimeline(scenes: any[]) {
  let t = 0;
  return scenes.map((s, i) => {
    const dur = Math.max(1.6, Number(s.audio_duration ?? 3) + 0.6);
    const r = { start: t, dur, s };
    t += dur - (i < scenes.length - 1 ? 0.5 : 0);
    return r;
  });
}
// La frase que se estaba oyendo en el segundo `sec`
// deno-lint-ignore no-explicit-any
function lineAt(tl: { start: number; dur: number; s: any }[], sec: number) {
  if (!tl.length) return null;
  const sc = [...tl].reverse().find((x) => x.start <= sec) ?? tl[0];
  // deno-lint-ignore no-explicit-any
  const shots: any[] = sc.s.shots?.length ? sc.s.shots : [{ line: sc.s.narration }];
  const rel = sec - sc.start;
  let idx = Math.min(shots.length - 1, Math.floor((rel / sc.dur) * shots.length));
  const words = sc.s.words;
  if (Array.isArray(words) && words.length) {
    const k = words.findIndex((w: { s: number }) => w.s > rel);
    const wi = k < 0 ? words.length - 1 : Math.max(0, k - 1);
    let acc = 0; idx = shots.length - 1;
    for (let j = 0; j < shots.length; j++) { acc += String(shots[j].line ?? "").split(/\s+/).filter(Boolean).length; if (wi < acc) { idx = j; break; } }
  }
  return { scene: sc.s.n, line: String(shots[idx]?.line ?? sc.s.narration ?? "").slice(0, 160) };
}
const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
const TRAFFIC: Record<string, string> = { SHORTS: "feed de Shorts", YT_SEARCH: "búsqueda", SUGGESTED_VIDEO: "sugeridos", BROWSE: "inicio y suscripciones", EXT_URL: "webs externas", PLAYLIST: "listas", YT_CHANNEL: "página del canal", NOTIFICATION: "notificaciones", NO_LINK_OTHER: "directo u otros", RELATED_VIDEO: "relacionados", END_SCREEN: "pantalla final", HASHTAGS: "hashtags", SOUND_PAGE: "página de sonido", YT_OTHER_PAGE: "otras páginas de YouTube" };

// ---------- Paso: analíticas de YouTube de un canal (gratis) y aprendizaje ----------
// Visitas, % visto, retención segundo a segundo (y en qué frase se va la gente), fuentes de tráfico y suscriptores.
async function stepAnalytics(job: Job) {
  const chId = job.channel_id;
  const token = await ytAccess(chId);
  if (!token) return;
  // El canal de YouTube de la cuenta conectada (también se guarda si al conectar no se pudo leer)
  const me = await ytGet(token, "https://www.googleapis.com/youtube/v3/channels", { part: "snippet,contentDetails", mine: "true" });
  const yc = me.items?.[0];
  if (!yc) throw new UserError("La cuenta de Google conectada no tiene canal de YouTube. Si el canal es de una cuenta de marca, vuelve a conectar y elígela en la lista.");
  await sb.from("channels").update({ youtube_channel_id: yc.id }).eq("id", chId).is("youtube_channel_id", null);
  await sb.from("youtube_tokens").update({ youtube_channel_title: yc.snippet?.title ?? null }).eq("channel_id", chId).is("youtube_channel_title", null);
  const { data: vids } = await sb.from("videos").select("id,title,format,youtube_video_id,published_at,duration_sec,stats,script").eq("channel_id", chId).in("status", ["published", "scheduled"]);
  const all = vids ?? [];
  // 1) Vídeos subidos a mano: se enlazan con los del canal por el título
  const nt = (t: unknown) => String(t ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9ñ]+/g, " ").trim();
  const missing = all.filter((v) => !v.youtube_video_id && v.title);
  if (missing.length && !job.payload?.cont) {
    const up = yc.contentDetails?.relatedPlaylists?.uploads;
    // deno-lint-ignore no-explicit-any
    const items: any[] = []; let page = "";
    for (let i = 0; i < 6 && up; i++) {
      const d = await ytGet(token, "https://www.googleapis.com/youtube/v3/playlistItems", { part: "snippet", playlistId: up, maxResults: "50", ...(page ? { pageToken: page } : {}) });
      items.push(...(d.items ?? [])); page = d.nextPageToken; if (!page) break;
    }
    // Títulos parecidos (sin #hashtags ni signos): palabras en común sobre el total, el mejor por encima de 0,6
    const words = (t: unknown) => new Set(nt(String(t ?? "").replace(/#\S+/g, " ")).split(" ").filter((w) => w.length > 1));
    const sim = (a: Set<string>, b: Set<string>) => { let n = 0; for (const w of a) if (b.has(w)) n++; return n / Math.max(1, new Set([...a, ...b]).size); };
    const taken = new Set(all.map((v) => v.youtube_video_id).filter(Boolean));
    let linked = 0;
    for (const v of missing) {
      const wv = words(v.title);
      // deno-lint-ignore no-explicit-any
      let best: { it: any; s: number } | null = null;
      for (const it of items) {
        const id = it.snippet?.resourceId?.videoId; if (!id || taken.has(id)) continue;
        const sc = sim(wv, words(it.snippet?.title));
        if (sc >= 0.6 && (!best || sc > best.s)) best = { it, s: sc };
      }
      if (!best) continue;
      v.youtube_video_id = best.it.snippet.resourceId.videoId; taken.add(v.youtube_video_id);
      v.published_at = v.published_at ?? best.it.snippet.publishedAt;
      await sb.from("videos").update({ youtube_video_id: v.youtube_video_id, published_at: v.published_at }).eq("id", v.id);
      linked++;
    }
    const still = missing.filter((v) => !v.youtube_video_id).length;
    await log(job, `Vídeos subidos a mano: ${linked} enlazados con YouTube${still ? `, ${still} sin encontrar (en YouTube hay ${items.length} vídeos)` : ""}`, still ? "warn" : "info");
  }
  // Fecha y duración reales de YouTube para los que no las tienen
  const noDate = all.filter((v) => v.youtube_video_id && (!v.published_at || !v.duration_sec));
  for (let i = 0; i < noDate.length; i += 50) {
    const chunk = noDate.slice(i, i + 50);
    const d = await ytGet(token, "https://www.googleapis.com/youtube/v3/videos", { part: "snippet,contentDetails", id: chunk.map((v) => v.youtube_video_id).join(",") });
    for (const it of d.items ?? []) {
      const v = chunk.find((x) => x.youtube_video_id === it.id); if (!v) continue;
      const m = String(it.contentDetails?.duration ?? "").match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
      const secs = m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
      v.published_at = v.published_at ?? it.snippet?.publishedAt ?? null;
      v.duration_sec = v.duration_sec || secs || null;
      await sb.from("videos").update({ published_at: v.published_at, duration_sec: v.duration_sec }).eq("id", v.id);
    }
  }
  const live = all.filter((v) => v.youtube_video_id && v.published_at && new Date(v.published_at) < new Date());
  if (!live.length) return;
  const today = new Date().toISOString().slice(0, 10);
  const start = live.map((v) => String(v.published_at).slice(0, 10)).sort()[0];
  const base = { ids: "channel==MINE", startDate: start, endDate: today };
  // 2) Resumen de todos los vídeos de una vez
  const sum = new Map<string, number[]>();
  for (let i = 0; i < live.length; i += 200) {
    const ids = live.slice(i, i + 200).map((v) => v.youtube_video_id);
    const d = await ytGet(token, YTA, { ...base, metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares,subscribersGained", dimensions: "video", filters: `video==${ids.join(",")}`, maxResults: "200" });
    for (const row of d.rows ?? []) sum.set(String(row[0]), row.slice(1).map(Number));
  }
  // 3) Retención y fuentes de tráfico, vídeo a vídeo (se refrescan cada 3 días; 12 por ejecución)
  let done = 0; let pending = 0;
  for (const v of live) {
    const m = sum.get(v.youtube_video_id);
    const prev = v.stats?.analytics ?? {};
    // deno-lint-ignore no-explicit-any
    const a: any = { ...prev, at: new Date().toISOString() };
    if (m) Object.assign(a, { views: m[0], minutes: m[1], avg_view_sec: m[2], avg_pct: m[3], likes: m[4], comments: m[5], shares: m[6], subs: m[7] });
    const fresh = prev.retention_at && Date.now() - new Date(prev.retention_at).getTime() < 3 * 864e5;
    if (!fresh && (m?.[0] ?? 0) > 0) {
      if (done >= 12) pending++;
      else {
        done++;
        const r = await ytGet(token, YTA, { ...base, metrics: "audienceWatchRatio,relativeRetentionPerformance", dimensions: "elapsedVideoTimeRatio", filters: `video==${v.youtube_video_id}` });
        const pts: number[][] = (r.rows ?? []).map((x: number[]) => [Number(x[0]), Math.round(Number(x[1]) * 1000) / 1000, Math.round(Number(x[2]) * 100) / 100]);
        const tr = await ytGet(token, YTA, { ...base, metrics: "views", dimensions: "insightTrafficSourceType", filters: `video==${v.youtube_video_id}`, sort: "-views" });
        const tv = (tr.rows ?? []).reduce((s2: number, x: number[]) => s2 + Number(x[1]), 0) || 1;
        a.traffic = (tr.rows ?? []).slice(0, 5).map((x: [string, number]) => [x[0], Math.round((Number(x[1]) / tv) * 100)]);
        a.retention = pts.map((x) => [x[0], x[1]]);
        a.relative = pts.length ? Math.round((pts.reduce((s2, x) => s2 + x[2], 0) / pts.length) * 100) / 100 : null;
        a.retention_at = new Date().toISOString();
        // Dónde se va la gente: las dos mayores caídas, con la frase que sonaba
        const dur = Number(v.duration_sec ?? 0);
        if (dur > 0 && pts.length > 3) {
          const at = (sec: number) => { const r0 = sec / dur; let best = pts[0]; for (const x of pts) if (Math.abs(x[0] - r0) < Math.abs(best[0] - r0)) best = x; return best[1]; };
          a.hold_3s = at(3); a.hold_end = pts[pts.length - 1][1]; a.hold_mid = at(dur / 2);
          const { data: scenes } = await sb.from("scenes").select("n,audio_duration,words,shots,narration").eq("video_id", v.id).order("n");
          const tl = sceneTimeline(scenes ?? []);
          const win = Math.max(1, Math.round(pts.length * 0.04));
          const drops: { sec: number; from: number; to: number; scene?: number; line?: string }[] = [];
          for (let i = 0; i + win < pts.length; i++) drops.push({ sec: Math.round(pts[i][0] * dur * 10) / 10, from: pts[i][1], to: pts[i + win][1] });
          drops.sort((x, y) => (y.from - y.to) - (x.from - x.to));
          const top: typeof drops = [];
          for (const d of drops) { if (top.length >= 2) break; if (d.from - d.to < 0.03) break; if (top.some((t2) => Math.abs(t2.sec - d.sec) < dur * 0.1)) continue; top.push({ ...d, ...(lineAt(tl, d.sec) ?? {}) }); }
          a.drops = top;
        }
      }
    }
    await sb.from("videos").update({ stats: { ...(v.stats ?? {}), analytics: a } }).eq("id", v.id);
    v.stats = { ...(v.stats ?? {}), analytics: a };
  }
  if (pending) { await enqueue("analytics", { channel_id: chId, payload: { cont: true }, delaySec: 5 }); return; }
  await log(job, `Analíticas de YouTube actualizadas (${live.length} vídeos)`);
  // 4) Aprender de los datos: cada 4 días, con al menos 2 vídeos de más de 2 días
  const mature = live.filter((v) => Date.now() - new Date(v.published_at!).getTime() > 2 * 864e5 && v.stats?.analytics?.views);
  if (mature.length < 2) return;
  const { data: last } = await sb.from("lessons").select("created_at").eq("channel_id", chId).eq("source", "metricas").order("created_at", { ascending: false }).limit(1);
  if (last?.[0] && Date.now() - new Date(last[0].created_at).getTime() < 4 * 864e5 && !job.payload?.force) return;
  const pct = (x: unknown) => x == null ? "?" : `${Math.round(Number(x) * 100)} %`;
  const rows = mature.sort((x, y) => Number(y.stats.analytics.views) - Number(x.stats.analytics.views)).slice(0, 30).map((v) => {
    const a = v.stats.analytics;
    const days = Math.max(1, (Date.now() - new Date(v.published_at!).getTime()) / 864e5);
    const first = v.script?.scenes?.[0]?.shots?.[0]?.line ?? v.script?.scenes?.[0]?.narration ?? "";
    // deno-lint-ignore no-explicit-any
    const traffic = (a.traffic ?? []).map((t: any) => `${TRAFFIC[t[0]] ?? t[0]} ${t[1]} %`).join(", ");
    // deno-lint-ignore no-explicit-any
    const drops = (a.drops ?? []).map((d: any) => `en ${mmss(d.sec)} del ${pct(d.from)} al ${pct(d.to)} con «${d.line ?? "?"}»`).join("; ");
    return `- «${v.title}» (${v.format === "short" ? "Short" : "largo"}, ${v.duration_sec ?? "?"} s) | ${a.views} visitas (${Math.round(a.views / days)}/día) | vista media ${Math.round(a.avg_pct ?? 0)} % (${Math.round(a.avg_view_sec ?? 0)} s) | a los 3 s sigue ${pct(a.hold_3s)}, a mitad ${pct(a.hold_mid)}, al final ${pct(a.hold_end)}${a.relative != null ? ` | retención frente a vídeos parecidos: ${a.relative}` : ""} | +${a.subs ?? 0} suscriptores, ${a.shares ?? 0} compartidos, ${a.likes ?? 0} likes | tráfico: ${traffic || "?"}${drops ? ` | caídas: ${drops}` : ""} | gancho: «${String(first).slice(0, 140)}»`;
  }).join("\n");
  await enqueue("learn", { channel_id: chId, payload: { source: "metricas", material: `Analíticas reales de YouTube del canal, de más a menos visto. Compara los mejores con los peores y deduce reglas concretas: qué ganchos retienen los 3 primeros segundos, en qué tipo de frase se va la gente (las caídas indican la frase exacta), qué duración, temas y títulos funcionan, y qué atrae suscriptores y compartidos. "Retención frente a vídeos parecidos" por encima de 0,5 es mejor que la media de YouTube.\n${rows}` } });
}

// ================= Motor B: retos interactivos =================
// Los acertijos, el dibujo y el montaje son código (web/retos). Aquí solo se valida, se aseguran los
// sonidos, músicas y frases reutilizables del canal y se encarga el montaje.
const voiceKey = (voiceId: string, text: string) => `v_${hashStr(`${voiceId}|${text}`).toString(36)}`;
// deno-lint-ignore no-explicit-any
function retosProject(v: any) {
  const ch = v.channel;
  return { ...(v.retos ?? {}), format: v.format === "short" ? "short" : "long", config: retosConfig({ ...(ch.retos_config ?? {}), ...(v.retos?.overrides ?? {}) }), theme: v.retos?.theme ?? ch.theme ?? {} };
}
async function audioPath(chId: string, kind: string, code: string, version: number) { return `channels/${chId}/audio/${kind}/${code}_v${version}_${Date.now() % 100000}.mp3`; }
// Genera (o regenera) un recurso de audio del canal y guarda la versión anterior en el historial
// deno-lint-ignore no-explicit-any
async function generateAudio(chId: string, kind: "sfx" | "music" | "voice", code: string, opts: { prompt?: string; seconds?: number; text?: string; voiceId?: string; language?: string; name?: string; onlyIfMissing?: boolean }): Promise<any> {
  const { data: cur, error: curErr } = await sb.from("channel_audio").select("*").eq("channel_id", chId).eq("kind", kind).eq("code", code).maybeSingle();
  if (curErr) throw new Error(`Biblioteca de audio: ${curErr.message}`);
  // Al montar nunca se sustituye un recurso que ya existe: solo «Regenerar» crea versiones nuevas
  if (opts.onlyIfMissing && cur?.url && cur.status === "ready") return cur;
  let bytes: Uint8Array; let seconds = opts.seconds ?? null;
  if (kind === "sfx") bytes = await elevenSfx(opts.prompt!, opts.seconds ?? 1.5);
  else if (kind === "music") bytes = await elevenMusic(`${opts.prompt}`, opts.seconds ?? 60);
  else {
    await reserve("tts_chars", opts.text!.length);
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${opts.voiceId}?output_format=mp3_44100_128`, { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ text: opts.text, model_id: "eleven_v3", language_code: opts.language ?? "es" }) });
    if (!r.ok) { await unreserve("tts_chars", opts.text!.length); await elevenFail(r, "voz"); }
    bytes = new Uint8Array(await r.arrayBuffer()); seconds = bytes.length / 16000;
  }
  const version = (cur?.version ?? 0) + (cur?.url ? 1 : 0) || 1;
  const path = await audioPath(chId, kind, code, version);
  const url = await upload(path, bytes, "audio/mpeg");
  const history = cur?.url ? [{ url: cur.url, path: cur.path, version: cur.version, source: cur.source, prompt: cur.prompt, volume: cur.volume, at: cur.updated_at }, ...(cur.history ?? [])].slice(0, 10) : (cur?.history ?? []);
  const row = { channel_id: chId, kind, code, name: opts.name ?? cur?.name ?? code, url, path, version, source: "elevenlabs", prompt: opts.prompt ?? opts.text ?? null, license: "ElevenLabs (uso comercial según tu plan)", duration_sec: seconds, status: "ready", error: null, history, volume: cur?.volume ?? 100, meta: { ...(cur?.meta ?? {}), ...(opts.text ? { text: opts.text, voice_id: opts.voiceId } : {}) } };
  const { data, error } = await sb.from("channel_audio").upsert(row, { onConflict: "channel_id,kind,code" }).select().single();
  if (error) throw new Error(`Biblioteca de audio: ${error.message}`);
  return data;
}

// ---------- Estilo visual del canal en el montaje (channels.render_style) ----------
// sub_style: "classic" (palabra clave en amarillo) o "box" (la palabra que suena en una caja amarilla, letra de cómic)
// title_template: título fijo en pantalla, p. ej. «CURIOSIDADES DE {tema}»; title_accent: la palabra que va en caja roja
// deno-lint-ignore no-explicit-any
function subStyleOf(ch: any, sh: boolean) {
  const rs = ch.render_style ?? {};
  if (rs.sub_style !== "box") return {};
  return { style: "box", font: rs.sub_font ?? "Bangers", ...(sh ? { y: rs.sub_y ?? 0.76, size: 0.068 } : {}) };
}
// deno-lint-ignore no-explicit-any
async function titleOverlayOf(v: any, ch: any, sh: boolean) {
  const rs = ch.render_style ?? {};
  if (!rs.title_template || (rs.title_shorts_only !== false && !sh)) return {};
  let text: string = v.script?.overlay ?? "";
  if (!text) {
    let tema = "";
    if (String(rs.title_template).includes("{tema}")) {
      // 1) El título ya lleva el tema en mayúsculas («No sabías esto de los LOROS», «Tu CEREBRO borra…»)
      const m = String(v.title ?? v.idea_title ?? "").replace(/#\S+/g, " ").match(/(?:\b(tus?|Tus?|TUS?)\s+)?\b[A-ZÁÉÍÓÚÑÜ]{3,}(?:\s+[A-ZÁÉÍÓÚÑÜ]{3,})*\b/);
      if (m) tema = m[0];
    }
    if (!tema && String(rs.title_template).includes("{tema}")) {
      const r = await claude(MODEL_CHEAP, "Respondes solo con el tema, sin comillas ni punto.", `Título del vídeo: «${v.title ?? v.idea_title}»\nPrimera frase: «${v.script?.scenes?.[0]?.narration ?? ""}»\n\n¿De qué tema trata? Responde en 1-3 palabras tal como iría detrás de «CURIOSIDADES DE» (p. ej. «gatos», «tu cerebro», «el Papa», «Eurovisión», «las fobias»).`, { maxTokens: 60 });
      tema = r.text.trim().replace(/^[«"']|[»"'.]$/g, "").split("\n")[0].slice(0, 28);
    }
    // Sin tema no se pone un título a medias («CURIOSIDADES DE»)
    if (String(rs.title_template).includes("{tema}") && !tema.trim()) { await sb.from("activity").insert({ video_id: v.id, channel_id: ch.id, message: `Título fijo sin tema en «${v.title}»: se monta sin título`, level: "warn" }); return {}; }
    text = String(rs.title_template).replace("{tema}", tema).replace(/\s+/g, " ").trim().toUpperCase();
    v.script = { ...(v.script ?? {}), overlay: text };
    await sb.from("videos").update({ script: v.script }).eq("id", v.id);
  }
  const acc = String(rs.title_accent ?? "").toUpperCase().trim();
  const words = text.split(" ");
  const ai = acc ? words.indexOf(acc) : -1;
  const lines = ai > 0 ? [words.slice(0, ai).join(" "), acc, words.slice(ai + 1).join(" ")].filter(Boolean) : [text];
  return { title_overlay: { lines, accent: ai > 0 ? 1 : -1, accent_bg: rs.title_accent_bg ?? "#E83030" } };
}
// Título de cada curiosidad en pantalla (render_style.chapters): de las curiosidades de la idea o, si no cuadran con las escenas, por IA
const CHAP_TOOL = { name: "capitulos", description: "Dónde empieza cada curiosidad", input_schema: { type: "object", required: ["chapters"], properties: { chapters: { type: "array", items: { type: "object", required: ["scene", "title"], properties: { scene: { type: "integer", description: "Número de escena (empieza en 1) donde arranca la curiosidad" }, title: { type: "string", description: "Título de la curiosidad, 2-5 palabras" } } } } } } };
// deno-lint-ignore no-explicit-any
async function chaptersOf(v: any, ch: any, scenes: any[]) {
  if (!ch.render_style?.chapters || scenes.length < 2) return {};
  // deno-lint-ignore no-explicit-any
  if (Array.isArray(v.script?.chapters) && v.script.chapters.length) return { chapters: v.script.chapters };
  // deno-lint-ignore no-explicit-any
  const stories: any[] = Array.isArray(v.idea_stories) ? v.idea_stories : [];
  const n = scenes.length;
  // deno-lint-ignore no-explicit-any
  let chapters: any[] = [];
  void n;
  {
    // Siempre por el contenido: el guionista puede contar las curiosidades en otro orden que la idea
    try {
      const r = await claudeTool(MODEL_CHEAP, "Divides el guion de un Short de curiosidades en sus curiosidades. Respondes con la herramienta.", `Escenas del guion:\n${scenes.map((s, i) => `${i + 1}. ${String(s.narration ?? "").slice(0, 400)}`).join("\n")}\n\n${stories.length ? `Curiosidades previstas (pueden estar en otro orden en el guion): ${stories.map((x) => x.title).join(" · ")}\n\n` : ""}Indica en qué escena empieza cada curiosidad, EN EL ORDEN EN QUE SE CUENTAN, y dale un título corto y llamativo (2-5 palabras) que corresponda exactamente a lo que dice esa escena. El gancho inicial no es una curiosidad.`, CHAP_TOOL, 1500);
      // deno-lint-ignore no-explicit-any
      const raw: any[] = (r.input?.chapters ?? []).filter((c: any) => Number(c.scene) >= 1 && Number(c.scene) <= n);
      raw.sort((a, b) => Number(a.scene) - Number(b.scene));
      chapters = raw.map((c, i) => ({ scene: Number(c.scene) - 1, n: i + 1, of: raw.length, title: String(c.title ?? "").slice(0, 40), after_question: Number(c.scene) === 1 }));
    } catch (_) { chapters = []; }
  }
  if (!chapters.length) return {};
  await sb.from("videos").update({ script: { ...(v.script ?? {}), chapters } }).eq("id", v.id);
  v.script = { ...(v.script ?? {}), chapters };
  return { chapters };
}
// ---------- Traducción de retos (canales en otros idiomas) ----------
// Memoria de traducciones (i18n_cache): las frases se repiten mucho entre vídeos, así que casi todo sale gratis.
const I18N_TOOL = { name: "traducciones", description: "Devuelve la traducción de cada texto, en el mismo orden", input_schema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { i: { type: "integer" }, t: { type: "string" } }, required: ["i", "t"] } } }, required: ["items"] } };
// deno-lint-ignore no-explicit-any
async function translateRetos(job: Job, v: any) {
  const lang = v.channel.language;
  const project = retosProject(v);
  const src: string[] = projectStrings(project);
  const map: Record<string, string> = { ...(v.retos?.i18n?.lang === lang ? v.retos.i18n.map : {}) };
  if (v.title && !Object.values(map).includes(v.title)) src.push(v.title);
  let todo = src.filter((s) => !map[s]);
  if (!todo.length && v.retos?.i18n?.lang === lang) return;
  if (todo.length) {
    for (let k = 0; k < todo.length; k += 40) {
      const { data: cached } = await sb.from("i18n_cache").select("src,dst").eq("lang", lang).in("src", todo.slice(k, k + 40));
      for (const r of cached ?? []) map[r.src] = r.dst;
    }
    todo = todo.filter((s) => !map[s]);
  }
  for (let k = 0; k < todo.length; k += 60) {
    const part = todo.slice(k, k + 60);
    const res = await claudeTool(MODEL_CHEAP, `Traduces textos de un vídeo de YouTube de retos y acertijos del español al ${LANG_NAME[lang] ?? lang}. Tono natural y nativo, corto y directo, como un youtuber de ese idioma. Conserva números, emojis, signos y mayúsculas. Si un texto es una respuesta o una opción, tradúcelo de forma que la respuesta siga siendo correcta en ese idioma. No añadas nada.`,
      part.map((t, i) => `${i}. ${t}`).join("\n"), I18N_TOOL, 8000);
    const rows: { lang: string; src: string; dst: string }[] = [];
    // deno-lint-ignore no-explicit-any
    for (const it of (res.input?.items ?? []) as any[]) { const s = part[it.i]; if (s && typeof it.t === "string" && it.t.trim()) { map[s] = it.t.trim(); rows.push({ lang, src: s, dst: map[s] }); } }
    if (rows.length) await sb.from("i18n_cache").upsert(rows, { onConflict: "lang,src" });
  }
  const miss = src.filter((s) => !map[s]);
  if (miss.length) throw new Error(`Faltan ${miss.length} traducciones (${miss[0].slice(0, 40)}…); se reintenta`);
  const patch: Record<string, unknown> = { retos: { ...(v.retos ?? {}), i18n: { lang, map } } };
  if (v.title && map[v.title]) patch.title = map[v.title];
  await sb.from("videos").update(patch).eq("id", v.id);
  v.retos = patch.retos; if (patch.title) v.title = patch.title;
  await log(job, `Retos traducidos al ${LANG_NAME[lang] ?? lang}: ${src.length} textos (${todo.length} nuevos con IA, el resto de la memoria)`);
}
// ---------- Paso: validar y asegurar los recursos reutilizables (solo se genera lo que falta) ----------
async function stepRetosAssets(job: Job) {
  const v = await getVideo(job.video_id);
  if (v.engine !== "challenges") throw new UserError("Este vídeo no es de retos");
  const ch = v.channel;
  // Formatos dibujados con código: el sonido se sintetiza en el servidor, no hace falta preparar nada
  if (v.retos?.kind === "formato") { await enqueue("render", { video_id: v.id }); return; }
  // Canal en otro idioma: se traducen los textos del reto antes de montar (voz incluida)
  if ((ch.language ?? "es") !== "es") await translateRetos(job, v);
  const project = retosProject(v);
  // Nunca se monta un reto cuya respuesta no esté comprobada
  const val = validateProject(project);
  if (!val.ok) throw new UserError(`Retos sin validar, no se monta: ${val.errors.slice(0, 3).join(" · ")}`);
  const tl = retosTimeline(project);
  await sb.from("videos").update({ stage: "Preparando sonidos del canal", progress: 10, error: null }).eq("id", v.id);
  const { data: lib, error: libErr } = await sb.from("channel_audio").select("kind,code,url,status").eq("channel_id", ch.id);
  // Si la consulta falla no se supone que falta todo (se regenerarían sonidos ya hechos): se reintenta
  if (libErr || !lib) throw new Error(`No se pudo leer la biblioteca sonora: ${libErr?.message ?? "sin datos"}`);
  const have = new Set((lib ?? []).filter((x) => x.url && x.status === "ready").map((x) => `${x.kind}|${x.code}`));
  const voiceId = ch.voice_id || "JBFqnCBsd6RMkjVDRZzb";
  const needSfx = RETOS_SOUNDS.filter((s) => tl.events.some((e: { code: string }) => e.code === s.code) && !have.has(`sfx|${s.code}`));
  const moods = new Set(tl.music.map((m: { mood: string }) => m.mood));
  // Música: biblioteca del canal (M1-M3, se reutiliza) o una propia para este vídeo (más cara)
  const mcode = (code: string) => (project.config.music_mode === "video" ? `${code}_${String(v.id).slice(0, 8)}` : code);
  const needMusic = project.config.music_mode === "none" ? [] : RETOS_MUSIC.filter((m) => moods.has(m.mood) && !have.has(`music|${mcode(m.code)}`));
  const texts = [...new Set(tl.voice.map((x: { text: string }) => x.text))] as string[];
  const needVoice = texts.filter((t) => !have.has(`voice|${voiceKey(voiceId, t)}`));
  // Por ejecución: hasta 4 efectos, 1 música o 6 frases (la función tiene tiempo limitado)
  let made = 0;
  for (const s of needSfx.slice(0, 4)) { await generateAudio(ch.id, "sfx", s.code, { prompt: s.prompt, seconds: s.seconds, name: s.name, onlyIfMissing: true }); made++; }
  if (!made) for (const m of needMusic.slice(0, 1)) { await generateAudio(ch.id, "music", mcode(m.code), { prompt: m.prompt, seconds: m.seconds, name: project.config.music_mode === "video" ? `${m.name} · ${v.title ?? "vídeo"}` : m.name, onlyIfMissing: true }); made++; }
  if (!made) for (const t of needVoice.slice(0, 6)) { await generateAudio(ch.id, "voice", voiceKey(voiceId, t), { text: t, voiceId, language: ch.language, name: t.slice(0, 40), onlyIfMissing: true }); made++; }
  const left = needSfx.length + needMusic.length + needVoice.length - made;
  if (made) await log(job, `Biblioteca sonora del canal: ${made} recursos nuevos (se reutilizarán en todos los vídeos)`);
  if (left > 0) { await enqueue("retos_assets", { video_id: v.id }); return; }
  await enqueue("render", { video_id: v.id });
}


// ---------- Formatos dibujados con código dentro del canal de retos ----------
const GANARIA_TOOL = { name: "duelo", description: "Duelo de ¿Quién ganaría?", input_schema: { type: "object", required: ["a", "b", "stats", "note"], properties: {
  a: { type: "object", required: ["emoji", "name"], properties: { emoji: { type: "string", description: "Un solo emoji que lo represente" }, name: { type: "string", description: "Nombre corto, máximo 18 caracteres" } } },
  b: { type: "object", required: ["emoji", "name"], properties: { emoji: { type: "string" }, name: { type: "string" } } },
  stats: { type: "array", minItems: 5, maxItems: 5, items: { type: "object", required: ["label", "a", "b", "unit", "higher"], properties: {
    label: { type: "string", description: "Qué se compara, máximo 14 caracteres (Peso, Mordida, Velocidad…)" }, a: { type: "number" }, b: { type: "number" },
    unit: { type: "string", description: "Unidad corta (kg, km/h, m, PSI…) o vacío" }, dec: { type: "integer", description: "Decimales a mostrar (0 o 1)" }, higher: { type: "boolean", description: "true si gana el valor más alto" } } } },
  note: { type: "string", description: "Aclaración de los datos, máximo 50 caracteres (p. ej. «Datos medios de machos adultos»)" } } } };
const PRECIOS_TOOL = { name: "precios", description: "Precios en pesetas y hoy", input_schema: { type: "object", required: ["items"], properties: {
  items: { type: "array", minItems: 5, maxItems: 5, items: { type: "object", required: ["emoji", "name", "ptas", "today"], properties: {
    emoji: { type: "string" }, name: { type: "string", description: "Producto, máximo 24 caracteres" }, ptas: { type: "number", description: "Precio aproximado en pesetas ese año en España" },
    today: { type: "number", description: "Precio aproximado hoy en euros en España" }, word: { type: "string", description: "Solo si no es un precio (p. ej. un sueldo): «más alto»" } } } } } } };
// deno-lint-ignore no-explicit-any
async function generateFormatShort(job: Job, ch: any, theme: { key: string; label: string; format: string }) {
  const { data: prevV } = await sb.from("videos").select("retos").eq("channel_id", ch.id).eq("engine", "challenges").contains("retos", { kind: "formato", format: theme.format }).order("created_at", { ascending: false }).limit(60);
  // deno-lint-ignore no-explicit-any
  const prev = (prevV ?? []).map((x: any) => x.retos?.data ?? {});
  // deno-lint-ignore no-explicit-any
  let data: any; let summary = "";
  if (theme.format === "numero") {
    const last = new Set(prev.slice(0, 6).map((d: { steps?: { b: string }[]; result?: number }) => JSON.stringify([d.steps?.map((x) => x.b), d.result])));
    for (let i = 0; i < 20; i++) { data = makeNumero(Date.now() + i * 7919); if (!last.has(JSON.stringify([data.steps.map((x: { b: string }) => x.b), data.result]))) break; }
    summary = `Truco de magia matemática: ${data.steps.map((x: { a: string; b: string }) => `${x.a} ${x.b}`).join(" → ")} → siempre sale ${data.result}`;
  } else if (theme.format === "piano") {
    const used = prev.map((d: { song?: string }) => d.song);
    const keys = Object.keys(PIANO_SONGS).sort((a, b) => (used.indexOf(a) === -1 ? -1 : used.indexOf(a)) - (used.indexOf(b) === -1 ? -1 : used.indexOf(b)));
    // La que no ha salido nunca o la que hace más tiempo
    const fresh = keys.filter((k) => !used.includes(k));
    data = makePiano(fresh.length ? fresh[Math.floor(Math.random() * fresh.length)] : keys[keys.length - 1]);
    const song = (PIANO_SONGS as Record<string, { title: string; by: string }>)[data.song];
    summary = `Tutorial de piano fácil para principiantes: «${song.title}» (${song.by}) con las notas DO RE MI cayendo sobre el teclado`;
  } else if (theme.format === "ganaria") {
    const done = prev.map((d: { a?: { name: string }; b?: { name: string } }) => `${d.a?.name} vs ${d.b?.name}`).slice(0, 40);
    const r = await claudeTool(MODEL_FAST, "Preparas duelos «¿Quién ganaría?» para Shorts de YouTube en español (todos los públicos). Solo datos reales y aproximados de fuentes fiables (Wikipedia, National Geographic); nunca inventes cifras. Rivales que generen debate: animales, dinosaurios, vehículos, máquinas, fenómenos naturales o superlativos del mundo real. Nada de personas reales ni marcas.",
      `Propón un duelo nuevo y emocionante con 5 rondas comparables y equilibradas (que no gane uno 5 a 0). ${done.length ? `Ya hechos (no repitas ni uses la misma pareja):\n${done.join("\n")}` : ""}`, GANARIA_TOOL, 2500);
    data = r.input;
    summary = `Duelo ¿Quién ganaría?: ${data?.a?.name} contra ${data?.b?.name} en ${(data?.stats ?? []).map((x: { label: string }) => x.label).join(", ")}`;
  } else if (theme.format === "precios") {
    const years = prev.map((d: { year?: number }) => d.year).filter(Boolean);
    const pool = [1975, 1978, 1980, 1982, 1985, 1988, 1990, 1992, 1995, 1998].filter((y) => !years.slice(0, 6).includes(y));
    const year = pool[Math.floor(Math.random() * pool.length)] ?? 1985;
    const items = prev.filter((d: { year?: number }) => d.year === year).flatMap((d: { items?: { name: string }[] }) => (d.items ?? []).map((x) => x.name));
    const r = await claudeTool(MODEL_FAST, "Recopilas precios históricos de España en pesetas para Shorts de YouTube. Solo cifras bien documentadas (INE, prensa de la época, BOE); redondea a cifras realistas y conservadoras. Si no estás seguro de un precio, elige otro producto.",
      `Año ${year}. Elige 5 productos o servicios cotidianos y muy reconocibles (con 1 sueldo o vivienda como máximo) y da su precio aproximado en pesetas en ${year} y su precio aproximado hoy en euros. ${items.length ? `Ya usados para este año: ${items.join(", ")}.` : ""}`, PRECIOS_TOOL, 2500);
    data = { year, items: r.input?.items ?? [], note: "Cifras aproximadas · 1 € = 166,386 pesetas" };
    summary = `¿Cuánto costaba en ${year}? ${(data.items ?? []).map((x: { name: string; ptas: number; today: number }) => `${x.name}: ${x.ptas} pesetas, hoy ${x.today} €`).join(" · ")}`;
  }
  const val = validateFormat(theme.format, data);
  if (!val.ok) throw new Error(`${theme.label}: datos no válidos (${val.errors[0]}); se reintenta`);
  let pack: { title: string; description: string; tags: string[] } | null = null;
  try { pack = await packageRetos(ch, { format: "short", challenges: [{ question: summary }] }, theme.label); } catch (e) { if (e instanceof OverBudget) throw e; await log(job, `Título con IA no disponible: ${(e as Error).message}`, "warn"); }
  const n = (prevV ?? []).length + 1;
  const base = (pack?.title ?? theme.label).replace(/\s*\|\s*[^|]+#\d+\s*$/, "");
  const title = `${base} | ${theme.label} #${n}`.length <= 100 ? `${base} | ${theme.label} #${n}` : base;
  const { data: v, error } = await sb.from("videos").insert({ channel_id: ch.id, engine: "challenges", status: "script_review", format: "short", title, auto: { series: { name: theme.label, n } }, idea_title: title, description: pack?.description ?? summary, tags: pack?.tags ?? [], retos: { kind: "formato", format: theme.format, theme: theme.key, data, summary } }).select("id").single();
  if (error) throw new Error(error.message);
  if (ch.autopilot !== "manual") await kickPlanner(ch.id, 5);
  await log({ ...job, video_id: v.id }, `${theme.label} preparado: «${title}»`);
}
// deno-lint-ignore no-explicit-any
async function renderFormatShort(job: Job, v: any) {
  const sign = async (path: string) => { const { data, error } = await sb.storage.from("media").createSignedUploadUrl(path, { upsert: true }); if (error || !data) throw new Error(`No se pudo preparar la subida: ${error?.message}`); return data.signedUrl; };
  const spec = { kind: "formato", id: v.id, width: 1080, height: 1920, fps: 30, scenes: [], upload_url: await sign(`${v.id}/final.mp4`), format: v.retos.format, data: v.retos.data, brand: v.channel?.name ?? "" };
  const base = KEYS["RENDER_URL"].replace(/\/+$/, "");
  const r = await fetch(`${base}/jobs`, { method: "POST", headers: { Authorization: `Bearer ${KEYS["RENDER_SECRET"]}`, "Content-Type": "application/json" }, body: JSON.stringify(spec) });
  if (!r.ok && r.status !== 409) throw new Error(`Servidor de render ${r.status}: ${(await r.text()).slice(0, 300)}`);
  await sb.from("videos").update({ render_id: `own:${v.id}`, stage: "Dibujando y montando", progress: 30 }).eq("id", v.id);
  await enqueue("render_check", { video_id: v.id, delaySec: 20 });
}
// ---------- Paso: montaje de retos en el servidor propio ----------
// deno-lint-ignore no-explicit-any
async function stepRenderRetos(job: Job, v: any) {
  if (!KEYS["RENDER_URL"] || !KEYS["RENDER_SECRET"]) throw new UserError("Los retos necesitan el servidor de montaje propio (RENDER_URL en Ajustes)");
  const ch = v.channel; const short = v.format === "short";
  if (v.retos?.kind === "formato") return renderFormatShort(job, v);
  const project = retosProject(v);
  const tl = retosTimeline(project);
  const { data: lib } = await sb.from("channel_audio").select("kind,code,url,volume,status").eq("channel_id", ch.id).eq("status", "ready");
  const get = (kind: string, code: string) => (lib ?? []).find((x) => x.kind === kind && x.code === code && x.url);
  const sounds = Object.fromEntries(RETOS_SOUNDS.map((s) => [s.code, get("sfx", s.code)]).filter(([, x]) => x).map(([c, x]) => [c, { url: (x as { url: string }).url, volume: (x as { volume: number }).volume }]));
  const mcode = (code: string) => (project.config.music_mode === "video" ? `${code}_${String(v.id).slice(0, 8)}` : code);
  const music = project.config.music_mode === "none" ? {} : Object.fromEntries(RETOS_MUSIC.map((m) => [m.mood, get("music", mcode(m.code))]).filter(([, x]) => x).map(([mood, x]) => [mood, { url: (x as { url: string }).url, volume: (x as { volume: number }).volume }]));
  const voiceId = ch.voice_id || "JBFqnCBsd6RMkjVDRZzb";
  const voice = [...new Set(tl.voice.map((x: { text: string }) => x.text))].map((t) => ({ text: t, url: get("voice", voiceKey(voiceId, t as string))?.url })).filter((x) => x.url);
  const sign = async (path: string) => { const { data, error } = await sb.storage.from("media").createSignedUploadUrl(path, { upsert: true }); if (error || !data) throw new Error(`No se pudo preparar la subida: ${error?.message}`); return data.signedUrl; };
  const spec = {
    // scenes vacío: los servidores anteriores exigen esta lista aunque los retos no la usen
    kind: "retos", id: v.id, width: short ? 1080 : 1920, height: short ? 1920 : 1080, fps: 30, scenes: [],
    upload_url: await sign(`${v.id}/final.mp4`), ...(short ? {} : { thumb_upload_url: await sign(`${v.id}/thumb_retos.jpg`) }),
    project: { ...project, title: v.title ?? project.title }, sounds, music, voice,
  };
  const base = KEYS["RENDER_URL"].replace(/\/+$/, "");
  const r = await fetch(`${base}/jobs`, { method: "POST", headers: { Authorization: `Bearer ${KEYS["RENDER_SECRET"]}`, "Content-Type": "application/json" }, body: JSON.stringify(spec) });
  if (!r.ok && r.status !== 409) throw new Error(`Servidor de render ${r.status}: ${(await r.text()).slice(0, 300)}`);
  await sb.from("videos").update({ render_id: `own:${v.id}`, stage: "Dibujando y montando", progress: 30 }).eq("id", v.id);
  await enqueue("render_check", { video_id: v.id, delaySec: 20 });
}
// deno-lint-ignore no-explicit-any
async function finishRetos(job: Job, v: any, d: any) {
  const url = sb.storage.from("media").getPublicUrl(`${v.id}/final.mp4`).data.publicUrl + `?v=${Date.now()}`;
  const rep = d.report ?? {};
  // deno-lint-ignore no-explicit-any
  const patch: any = { video_url: url, status: "final_review", stage: null, progress: 100, duration_sec: Math.round((d.duration ?? 0) * 10) / 10, retos: { ...(v.retos ?? {}), report: { ...rep, at: new Date().toISOString() } } };
  if (v.format !== "short" && rep.thumbnail) {
    const th = sb.storage.from("media").getPublicUrl(`${v.id}/thumb_retos.jpg`).data.publicUrl + `?v=${Date.now()}`;
    Object.assign(patch, { thumbnail_url: th, thumbnails: [{ id: "retos", batch: 0, concept: "Miniatura programática", bg_url: th, url: th, text: "", selected: true }] });
  }
  await sb.from("videos").update(patch).eq("id", v.id);
  await bumpUsage(v.id, { ai_images: 0, retos_sfx_reused: rep.sfx_files ?? 0, retos_music_reused: rep.music_files ?? 0, retos_voice_lines: rep.voice_files ?? 0, render_sec: rep.render_seconds ?? 0 });
  // Historial de retos usados (para no repetirlos en el canal)
  // deno-lint-ignore no-explicit-any
  const rows = (v.retos?.challenges ?? []).map((c: any) => ({ channel_id: v.channel_id, video_id: v.id, signature: c.signature, mechanic: c.mechanic, category: c.category, reused: !!c.reused }));
  if (rows.length) { await sb.from("challenge_history").delete().eq("video_id", v.id); await sb.from("challenge_history").insert(rows); }
  if (v.channel?.autopilot === "auto") await kickPlanner(v.channel_id, 5);
  await log(job, `Vídeo de retos listo para revisión: ${v.title} (0 imágenes IA, ${rep.sfx_files ?? 0} efectos y ${rep.music_files ?? 0} músicas reutilizados, sonido ${rep.audio?.lufs ?? "?"} LUFS)`);
}

// ---------- Paso: generar o regenerar un sonido, música o frase de la biblioteca del canal ----------
// payload: { kind: "sfx"|"music", code, prompt? }
async function stepAudioAsset(job: Job) {
  const { kind, code } = job.payload ?? {};
  const def = kind === "music" ? RETOS_MUSIC.find((m) => m.code === code) : RETOS_SOUNDS.find((s) => s.code === code);
  if (!def || !["sfx", "music"].includes(kind)) throw new UserError("Sonido desconocido");
  const prompt = String(job.payload?.prompt || def.prompt).slice(0, 450);
  await sb.from("channel_audio").upsert({ channel_id: job.channel_id, kind, code, name: def.name, status: "generating", error: null }, { onConflict: "channel_id,kind,code", ignoreDuplicates: false });
  try {
    await generateAudio(job.channel_id, kind, code, { prompt, seconds: def.seconds, name: def.name });
    await log(job, `${kind === "music" ? "Música" : "Sonido"} ${code} (${def.name}) generado`);
  } catch (e) {
    await sb.from("channel_audio").update({ status: "failed", error: (e as Error).message.slice(0, 300) }).eq("channel_id", job.channel_id).eq("kind", kind).eq("code", code);
    throw e;
  }
}

// ---------- Paso: generar un vídeo de retos sin pasar por la web (automatización y pruebas) ----------
// payload: { format: "long"|"short", category?, difficulty?, count?, minutes?, seconds?, title? } → vídeo en «Retos por revisar»
// Temas de Reto Imposible en automático: rotan para que el canal sea variado (los largos lo mezclan todo)
// weight: cuántas veces más sale en la rotación (memoria es lo que mejor funciona en el canal)
// format: Short dibujado con código de otro tipo (web/retos/formats.js) en vez de una ronda de retos
const RETO_THEMES: { key: string; label: string; categories?: string[]; game_style?: string; weight?: number; format?: string }[] = [
  { key: "ganaria", label: "¿Quién ganaría?", format: "ganaria", weight: 1.5 },
  { key: "precios", label: "¿Cuánto costaba?", format: "precios" },
  { key: "numero", label: "Piensa un número", format: "numero" },
  { key: "piano", label: "Piano fácil", format: "piano" },
  { key: "memory", label: "Memoria y observación", categories: ["memory", "odd", "differences", "hidden"], weight: 2 },
  { key: "history", label: "Historia", categories: ["history"] },
  { key: "pix", label: "Minijuegos de Pix", game_style: "world" },
  { key: "geography", label: "Geografía", categories: ["geography", "culture"] },
  { key: "visual", label: "Retos visuales", categories: RETOS_CLASSIC },
  { key: "science", label: "Ciencia y animales", categories: ["science", "animals"] },
  { key: "general", label: "Cultura general", categories: ["general", "sports"] },
];
const RETO_LONG_MIX: { key: string; label: string; categories?: string[]; game_style?: string } = { key: "mix", label: "Mezcla de todo", categories: ["history", "geography", "science", "general", "animals", "sports", ...RETOS_CLASSIC] };
async function stepRetosGenerate(job: Job) {
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch || ch.production_type !== "challenges") throw new UserError("El canal no es de retos");
  const p = job.payload ?? {};
  const format = p.format === "short" ? "short" : "long";
  const lang = String(ch.language ?? "es").slice(0, 2);
  // Tema: el pedido, o en automático el siguiente de la rotación (los largos, mezcla de todo)
  let theme = p.theme ? (RETO_THEMES.find((t) => t.key === p.theme) ?? (p.theme === "mix" ? RETO_LONG_MIX : null)) : null;
  if (!theme && p.auto) {
    if (format === "long") theme = RETO_LONG_MIX;
    else {
      // El tema menos usado en los últimos 12 Shorts (y nunca el mismo que el anterior)
      const { data: last } = await sb.from("videos").select("retos").eq("channel_id", ch.id).eq("engine", "challenges").eq("format", "short").order("created_at", { ascending: false }).limit(12);
      const keys = (last ?? []).map((x) => x.retos?.theme).filter(Boolean) as string[];
      const uses = (k: string) => keys.filter((x) => x === k).length;
      // Peso de cada tema: el que fija el informe diario según los resultados, o el de serie
      // Peso 0 = tema retirado (no funciona en el canal)
      const w = (t: { key: string; weight?: number }) => { const x = Number(ch.schedule?.theme_weights?.[t.key] ?? t.weight ?? 1); return x <= 0 ? 0 : Math.max(0.2, x); };
      const order = RETO_THEMES.map((t, i) => ({ t, i })).filter((x) => x.t.key !== keys[0] && w(x.t) > 0).sort((a, b) => uses(a.t.key) / w(a.t) - uses(b.t.key) / w(b.t) || a.i - b.i);
      theme = order[0]?.t ?? RETO_THEMES[0];
    }
  }
  if (theme && "format" in theme && theme.format) return generateFormatShort(job, ch, theme as { key: string; label: string; format: string });
  // Preguntas tipo test del banco (sin repetir en el canal)
  const quizTopics = (theme?.categories ?? (p.category ? [p.category] : [])).filter((c) => (QUIZ_TOPICS as Record<string, unknown>)[c]);
  // deno-lint-ignore no-explicit-any
  let quiz: any[] = [];
  if (quizTopics.length) {
    const per = format === "short" ? 4 : 6;
    for (const t of quizTopics) {
      const { data: qs } = await sb.from("quiz_bank").select("id,topic,difficulty,q,correct,wrong,explanation,used_by").eq("lang", lang).eq("topic", t).not("used_by", "cs", `{${ch.id}}`).order("created_at").limit(per);
      quiz.push(...(qs ?? []));
      const { count } = await sb.from("quiz_bank").select("id", { count: "exact", head: true }).eq("lang", lang).eq("topic", t).not("used_by", "cs", `{${ch.id}}`);
      if ((count ?? 0) < 12) {
        const { count: pend } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("step", "quiz_refill").in("status", ["queued", "running"]).contains("payload", { topic: t, lang });
        if (!pend) await enqueue("quiz_refill", { channel_id: ch.id, payload: { topic: t, lang } });
      }
    }
    // Un tema solo de preguntas sin preguntas todavía: se espera a que el banco se rellene
    const onlyQuiz = (theme?.categories ?? []).every((c) => (QUIZ_TOPICS as Record<string, unknown>)[c]);
    if (!quiz.length && onlyQuiz) {
      // Se vuelve a intentar cuando el banco se haya rellenado (si la recarga espera al presupuesto, después de ella)
      const { data: rq } = await sb.from("jobs").select("run_after").eq("step", "quiz_refill").in("status", ["queued", "running"]).order("run_after", { ascending: false }).limit(1);
      const wait = Math.max(240, rq?.[0]?.run_after ? Math.round((new Date(rq[0].run_after).getTime() - Date.now()) / 1000) + 300 : 0);
      await enqueue("retos_generate", { channel_id: ch.id, payload: { ...p, theme: p.auto ? undefined : theme?.key, waiting: true }, delaySec: wait });
      if (!p.waiting) await log(job, `Retos de ${theme?.label}: preparando preguntas nuevas`);
      return;
    }
  }
  const { data: hist } = await sb.from("challenge_history").select("signature").eq("channel_id", ch.id).order("created_at", { ascending: false }).limit(1500);
  const gameStyle = theme?.game_style ?? (theme ? "classic" : (p.game_style ?? ch.retos_config?.game_style));
  // deno-lint-ignore no-explicit-any
  const mk = (secs?: number): any => buildProject({ game_style: gameStyle, format, category: theme ? undefined : (p.category ?? "mixed"), categories: theme?.categories, difficulty: p.difficulty ?? "progressive", count: Number(p.count) || 0, minutes: Number(p.minutes) || undefined, seconds: secs ?? (Number(p.seconds) || undefined), history: (hist ?? []).map((x) => x.signature), config: ch.retos_config, seed: `${ch.id}-${Date.now()}-${secs ?? 0}`, title: p.title, quiz });
  let project = mk();
  // Shorts de retos: 30 s como máximo (los de 78-90 s se vieron al 7-24 %); si sale largo, se rehace con menos retos
  if (format === "short") for (const secs of [22, 15, 8]) { if (retosTimeline({ ...project, config: retosConfig(ch.retos_config ?? {}) }).duration <= 32) break; project = mk(secs); }
  // deno-lint-ignore no-explicit-any
  if (theme) (project as any).theme = theme.key;
  const val = validateProject(project);
  if (!val.ok) throw new Error(`Generación inválida: ${val.errors[0]}`);
  // Preguntas usadas: no se repiten en este canal
  // deno-lint-ignore no-explicit-any
  const usedQ = project.challenges.map((c: any) => c.data?.qid).filter(Boolean);
  for (const id of usedQ) { const q = quiz.find((x) => x.id === id); await sb.from("quiz_bank").update({ used_by: [...(q?.used_by ?? []), ch.id] }).eq("id", id); }
  // Título, texto de la portada y descripción llamativos (IA con el estudio de YouTube del canal)
  let pack: { title: string; screen_title?: string; description: string; tags: string[] } | null = null;
  if (!p.title) {
    // Sin presupuesto: se espera (nunca sale con un título genérico); otros fallos, se avisa y se usa el del motor
    try { pack = await packageRetos(ch, project, theme?.label ?? "Retos variados"); } catch (e) { if (e instanceof OverBudget) throw e; await log(job, `Título de retos con IA no disponible: ${(e as Error).message}`, "warn"); }
  }
  if (pack?.screen_title) project.title = pack.screen_title;
  const title = pack?.title ?? project.title;
  const { data: v, error } = await sb.from("videos").insert({ channel_id: ch.id, engine: "challenges", status: "script_review", format: project.format, title, idea_title: title, description: pack?.description ?? null, tags: pack?.tags ?? [], retos: project, usage: {}, target_minutes: project.format === "long" ? Number(p.minutes) || 8 : null }).select("id").single();
  if (error) throw new Error(error.message);
  if (ch.autopilot !== "manual") await kickPlanner(ch.id, 5);
  await log({ ...job, video_id: v.id }, `Retos generados (${project.challenges.length}${theme ? `, ${theme.label}` : ""}): «${title}»`);
}

// ---------- Banco de preguntas tipo test: Sonnet las escribe y Haiku las comprueba a ciegas (solo se guardan las que acierta) ----------
const QUIZ_TOOL = { name: "preguntas", description: "Preguntas tipo test", input_schema: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "object", required: ["q", "correct", "wrong", "explanation", "difficulty"], properties: {
  q: { type: "string", description: "Pregunta, máximo 95 caracteres" }, correct: { type: "string", description: "Respuesta correcta, máximo 32 caracteres" },
  wrong: { type: "array", items: { type: "string" }, description: "3 respuestas falsas pero creíbles, del mismo tipo que la correcta, máximo 32 caracteres" },
  explanation: { type: "string", description: "Dato que lo explica, una frase de máximo 85 caracteres" }, difficulty: { type: "string", enum: ["easy", "medium", "hard", "extreme"] }, source: { type: "string", description: "Artículo de Wikipedia que lo documenta" },
} } } } } };
async function stepQuizRefill(job: Job) {
  const topic = String(job.payload?.topic ?? "general"), lang = String(job.payload?.lang ?? "es");
  // deno-lint-ignore no-explicit-any
  const T = (QUIZ_TOPICS as any)[topic]; if (!T) throw new UserError(`Tema desconocido: ${topic}`);
  const { data: prev } = await sb.from("quiz_bank").select("q").eq("lang", lang).eq("topic", topic).order("created_at", { ascending: false }).limit(200);
  const r = await claudeTool(MODEL_FAST, `Eres guionista de un canal de YouTube de retos y trivia para todos los públicos (España y Latinoamérica). Escribes preguntas tipo test en ${LANG_NAME[lang] ?? lang} sobre ${T.label}. Solo hechos indiscutibles y verificables en Wikipedia, con UNA única respuesta correcta sin ambigüedad. Nada que cambie con el tiempo («actualmente», récords vigentes, población actual). Nada político, violento ni sensible. Preguntas que sorprendan y apetezca acertar.`,
    `Escribe 30 preguntas de ${T.label}: 8 fáciles, 10 de dificultad media, 8 difíciles y 4 extremas. Las respuestas falsas tienen que ser del mismo tipo (si la correcta es un año, las falsas son años cercanos; si es un país, países de la misma zona). Varía mucho los temas.\n\nYa existen (no las repitas ni las parafrasees):\n${(prev ?? []).map((x) => `- ${x.q}`).join("\n") || "-"}`,
    QUIZ_TOOL, 9000);
  // deno-lint-ignore no-explicit-any
  const items: any[] = (r.input?.items ?? []).filter((x: any) => x?.q && x.correct && Array.isArray(x.wrong) && x.wrong.length >= 3 && String(x.q).length <= 110 && [x.correct, ...x.wrong].every((o: string) => String(o).length <= 40) && new Set([x.correct, ...x.wrong.slice(0, 3)].map((o: string) => String(o).trim().toLowerCase())).size === 4);
  if (!items.length) throw new Error("No salieron preguntas válidas");
  // Comprobación a ciegas: Haiku responde sin saber cuál es la buena; solo se guardan las que coinciden
  const lettered = items.map((x, i) => { const opts = [x.correct, ...x.wrong.slice(0, 3)].sort(() => Math.random() - 0.5); return { i, opts, ans: opts.indexOf(x.correct) }; });
  const chk = await claudeTool(MODEL_CHEAP, "Respondes preguntas tipo test con la herramienta. Si no estás seguro o hay más de una respuesta válida, contesta -1.", lettered.map((l) => `${l.i}. ${items[l.i].q}\n${l.opts.map((o: string, k: number) => `   ${k}) ${o}`).join("\n")}`).join("\n"),
    { name: "respuestas", description: "Respuestas", input_schema: { type: "object", required: ["answers"], properties: { answers: { type: "array", items: { type: "object", required: ["i", "a"], properties: { i: { type: "integer" }, a: { type: "integer" } } } } } } }, 3000);
  const ok = new Set<number>();
  for (const a of chk.input?.answers ?? []) { const l = lettered.find((x) => x.i === a.i); if (l && a.a === l.ans) ok.add(a.i); }
  const rows = items.filter((_, i) => ok.has(i)).map((x) => ({ lang, topic, difficulty: ["easy", "medium", "hard", "extreme"].includes(x.difficulty) ? x.difficulty : "medium", q: String(x.q).trim(), correct: String(x.correct).trim(), wrong: x.wrong.slice(0, 3).map((o: string) => String(o).trim()), explanation: String(x.explanation ?? "").trim().slice(0, 100), source: x.source ?? null }));
  if (rows.length) await sb.from("quiz_bank").insert(rows);
  await log(job, `Banco de preguntas de ${T.label}: ${rows.length} nuevas (de ${items.length}; ${items.length - rows.length} descartadas en la comprobación)`);
}

// ---------- Título y descripción de un vídeo de retos (con el estudio de YouTube del canal si lo hay) ----------
// deno-lint-ignore no-explicit-any
async function packageRetos(ch: any, project: any, themeLabel: string) {
  const P = ch.packaging;
  const { data: prev } = await sb.from("videos").select("title").eq("channel_id", ch.id).not("title", "is", null).order("created_at", { ascending: false }).limit(20);
  // deno-lint-ignore no-explicit-any
  const sample = project.challenges.slice(0, 6).map((c: any) => `- ${c.question}${c.answer?.label ? ` (respuesta: ${c.answer.label})` : ""}`).join("\n");
  const tool = { name: "empaquetado", description: "Título y descripción", input_schema: { type: "object", required: ["candidates", "title", "screen_title", "description", "tags"], properties: {
    candidates: { type: "array", items: { type: "string" }, description: "8 títulos distintos" }, title: { type: "string", description: "El mejor, máximo 60 caracteres" },
    screen_title: { type: "string", description: "Texto corto para la portada dentro del vídeo, máximo 34 caracteres" }, description: { type: "string" }, tags: { type: "array", items: { type: "string" }, maxItems: 15 } } } };
  const r = await claudeTool(MODEL_FAST, `Escribes títulos y descripciones de YouTube ${project.format === "short" ? "Shorts" : ""} para «${ch.name}», un canal de retos y preguntas para todos los públicos (España y Latinoamérica) con la mascota Pix. Títulos que retan al espectador y dan ganas de jugar, concretos y distintos entre sí; nada de títulos genéricos tipo «¿Lo resuelves a tiempo?» o «¿Puedes superar los 3 niveles?». Nunca prometas algo que el vídeo no tiene.`,
    `${playbookBlock(ch)}${P?.title_rules ? `ESTUDIO REAL DE YOUTUBE PARA ESTE NICHO:\n${P.summary}\nReglas:\n- ${(P.title_rules ?? []).join("\n- ")}\nTítulos con más visitas:\n${(P.sample ?? []).slice(0, 12).map((x: { title: string; views: number }) => `- «${x.title}» (${x.views.toLocaleString("es-ES")})`).join("\n")}\n\n` : ""}VÍDEO: ${project.format === "short" ? "Short" : "vídeo largo"} de ${themeLabel}, ${project.challenges.length} retos.\nRetos:\n${sample}\n\nTítulos recientes del canal (no repitas su estructura):\n${(prev ?? []).map((x) => `- ${x.title}`).join("\n") || "-"}\n\nEscribe 8 títulos candidatos (ideas: el dato de que poca gente acierta, comparar con un nivel o edad, «${themeLabel}» concreto, una pregunta del vídeo como gancho…), elige el mejor, un texto corto para la portada del vídeo y una descripción de 2-3 líneas que invite a jugar y a comentar cuántas acertó, con 3-5 hashtags al final (#shorts si es Short).`,
    tool, 2000);
  const t = String(r.input?.title ?? "").trim(); if (!t) return null;
  return { title: t.slice(0, 100), screen_title: String(r.input?.screen_title ?? "").trim().slice(0, 40) || undefined, description: String(r.input?.description ?? "").trim(), tags: (r.input?.tags ?? []).map((x: unknown) => String(x)).slice(0, 15) };
}

// ======================================================================================================
// Piloto automático por canal (manual · semi · auto), calendario de publicación y control de políticas
// - semi: aprueba solo las ideas y los guiones que pasan los controles; tú solo ves el vídeo final.
// - auto: además aprueba el vídeo final (nota del análisis ≥ quality_min y controles de políticas) y lo programa.
// Lo que no pasa un control se queda esperándote con el motivo (nunca se publica a ciegas).
// ======================================================================================================
const DEF_SCHEDULE: { long_per_week: number; shorts_per_week: number; long_time: string; short_times: string[]; buffer_days: number; long_days?: number[]; auto_tune?: boolean } = { long_per_week: 2, shorts_per_week: 7, long_time: "18:30", short_times: ["13:00", "20:30"], buffer_days: 5 };
// deno-lint-ignore no-explicit-any
function scheduleOf(ch: any) {
  const s = { ...DEF_SCHEDULE, ...(ch.schedule ?? {}) };
  const fm: string[] = ch.formats?.length ? ch.formats : [ch.format ?? "long"];
  if (!fm.includes("long")) s.long_per_week = 0;
  // Sin vídeos largos hasta llegar a los suscriptores fijados (primero se crece con Shorts)
  if (Number(s.long_min_subs ?? 0) > Number(ch.yt_stats?.subs ?? 0)) s.long_per_week = 0;
  if (!fm.includes("short") && !(ch.clips_per_long > 0)) s.shorts_per_week = 0;
  return s;
}
// Hora de Madrid ↔ UTC (con el cambio de horario)
function madridOffsetMin(d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(d.getTime() / 60000) * 60000) / 60000;
}
function madridToUtc(y: number, m: number, d: number, hh: number, mm: number) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - madridOffsetMin(new Date(guess)) * 60000;
  t = guess - madridOffsetMin(new Date(t)) * 60000;
  return new Date(t);
}
// Huecos de publicación de los próximos días: n por semana repartidos de forma regular
// deno-lint-ignore no-explicit-any
function slotsFor(ch: any, format: string, days = 21) {
  const s = scheduleOf(ch), n = format === "short" ? s.shorts_per_week : s.long_per_week;
  const times: string[] = format === "short" ? (s.short_times?.length ? s.short_times : ["13:00"]) : [s.long_time || "18:30"];
  const out: Date[] = []; if (!n) return out;
  const now = new Date(), base = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Madrid" }));
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.UTC(base.getFullYear(), base.getMonth(), base.getDate() + i));
    const idx = Math.floor(day.getTime() / 86400000);
    // Días fijos para los largos (los elige el calendario recomendado); si no, repartidos de forma regular
    const dow = new Date(day.getTime()).getUTCDay();
    const fixed: number[] | null = format === "long" && Array.isArray(s.long_days) && s.long_days.length ? s.long_days : null;
    const count = fixed ? (fixed.includes(dow) ? 1 : 0) : Math.floor(((idx + 1) * n) / 7) - Math.floor((idx * n) / 7);
    for (let k = 0; k < count; k++) {
      const [hh, mm] = String(times[(idx + k) % times.length]).split(":").map(Number);
      const t = madridToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), (hh + (k >= times.length ? 2 * Math.floor(k / times.length) : 0)) % 24, mm || 0);
      if (t.getTime() > now.getTime() + 60 * 60000) out.push(t);
    }
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}
// Primer hueco libre del calendario para ese formato (o null si el canal no tiene ritmo para él)
// deno-lint-ignore no-explicit-any
async function nextSlot(ch: any, format: string, notBefore?: Date, preferWeekend = false) {
  const slots = slotsFor(ch, format, 42); if (!slots.length) return null;
  const { data: taken } = await sb.from("videos").select("id,publish_at,published_at,format").eq("channel_id", ch.id).in("status", ["publishing", "scheduled", "published"]).gte("publish_at", new Date(Date.now() - 86400000).toISOString());
  const busy = (taken ?? []).filter((x) => (x.format ?? ch.format) === format).map((x) => new Date(x.publish_at ?? x.published_at).getTime());
  const free = slots.filter((t) => (!notBefore || t >= notBefore) && !busy.some((b) => Math.abs(b - t.getTime()) < 45 * 60000));
  // Los mejores vídeos van al fin de semana (en el canal rinden ~70 % más) si hay hueco en los próximos 6 días
  if (preferWeekend && free.length) {
    const dow = (d: Date) => new Date(d.toLocaleString("en-US", { timeZone: "Europe/Madrid" })).getDay();
    const wk = free.find((t) => [0, 6].includes(dow(t)) && t.getTime() - free[0].getTime() < 6 * 864e5);
    if (wk) return wk;
  }
  return free[0] ?? null;
}
// Vídeo fuerte: nota del análisis de 8,5 o más (no aplica a retos, que siempre sacan 10)
// deno-lint-ignore no-explicit-any
const strongVideo = (v: any) => v.engine !== "challenges" && Number(v.analysis?.score ?? 0) >= 8.5;

// ---------- Control de políticas de YouTube (contenido repetitivo, duplicados, transparencia) ----------
const TITLE_STOP = new Set(["el", "la", "los", "las", "de", "del", "que", "y", "en", "un", "una", "por", "con", "para", "the", "of", "and", "to", "a", "in", "es", "se", "lo", "al"]);
function titleWords(t: string) { return new Set(String(t ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9ñ ]+/g, " ").split(/\s+/).filter((w) => w.length > 2 && !TITLE_STOP.has(w))); }
function jaccard(a: Set<string>, b: Set<string>) { if (!a.size || !b.size) return 0; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); }
// deno-lint-ignore no-explicit-any
async function policyCheck(v: any, ch: any) {
  const block: string[] = [], warn: string[] = [];
  const title = v.title ?? v.idea_title ?? "";
  // 1) Títulos casi iguales a otro vídeo del canal o de canales del mismo idioma (YouTube penaliza el contenido repetido)
  const { data: sameLang } = await sb.from("channels").select("id").eq("language", ch.language ?? "es");
  const ids = (sameLang ?? []).map((x) => x.id);
  const { data: others } = await sb.from("videos").select("id,title,channel_id,derived,parent_id").in("channel_id", ids.length ? ids : [ch.id]).in("status", ["publishing", "scheduled", "published", "final_review"]).neq("id", v.id).order("created_at", { ascending: false }).limit(600);
  const tw = titleWords(title);
  for (const o of others ?? []) {
    if (o.id === v.parent_id || o.parent_id === v.id) continue; // un Short sacado de su propio largo sí puede parecerse
    const s = jaccard(tw, titleWords(o.title));
    if (s >= (v.engine === "challenges" ? 0.95 : 0.75)) { (o.channel_id === ch.id ? block : warn).push(`Título casi igual a «${o.title}»`); break; }
  }
  // 2) Retos: no repetir los mismos acertijos ya publicados
  if (v.engine === "challenges") {
    const sigs = (v.retos?.challenges ?? []).map((c: { signature: string }) => c.signature);
    if (sigs.length) {
      const { data: used } = await sb.from("challenge_history").select("signature,video_id").eq("channel_id", ch.id).in("signature", sigs.slice(0, 200));
      const rep = new Set((used ?? []).filter((u) => u.video_id !== v.id).map((u) => u.signature));
      if (rep.size / sigs.length > 0.3) block.push(`${rep.size} de ${sigs.length} retos ya se usaron en otros vídeos`);
    }
  } else {
    // 3) Documental: guion con fuentes y descripción propia (valor añadido y transparencia)
    if (!(v.sources ?? v.script?.sources ?? []).length) warn.push("El guion no cita fuentes");
    if (String(v.description ?? "").trim().length < 80) warn.push("Descripción muy corta");
  }
  // 4) Ritmo: no más de 3 Shorts y 1 largo al día por canal (las ráfagas parecen spam)
  return { ok: block.length === 0, block, warn, at: new Date().toISOString() };
}
// Transparencia: YouTube exige declarar el contenido realista generado con IA. Los retos dibujados no lo son.
// deno-lint-ignore no-explicit-any
async function needsAiDisclosure(v: any, ch: any) {
  if (v.engine === "challenges") return false;
  const { data: sc } = await sb.from("scenes").select("shots,media_url").eq("video_id", v.parent_id ?? v.id).limit(200);
  // deno-lint-ignore no-explicit-any
  const ai = (sc ?? []).some((s: any) => (s.shots ?? []).some((sh: any) => sh?.media?.gen === "ai"));
  return ai || ch.ai_disclosure_default !== false;
}

// Encola el planificador de un canal si no hay ya uno pendiente
async function kickPlanner(chId: string, delaySec = 20) {
  const { count } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("step", "planner").eq("channel_id", chId).eq("status", "queued");
  if (!count) await enqueue("planner", { channel_id: chId, delaySec });
}

// Reparto del presupuesto por prioridad (app_config.budget_mode = "priority"):
// el canal que antes se queda sin vídeo listo en el calendario cobra primero; el que ya tiene cubiertos
// sus próximos días (vídeos terminados o programados) no gasta nada más que un mínimo (comentarios).
// Se guarda en channels.budget_auto.cap_eur (tope de hoy en €, gasto ya hecho incluido) y lo aplica reserve_spend.
const BUDGET_FLOOR = 0.03;
async function allocateBudget() {
  const { data: mode } = await sb.from("app_config").select("value").eq("key", "budget_mode").maybeSingle();
  if (String(mode?.value ?? "") !== "priority") return;
  const { data: capRow } = await sb.from("app_config").select("value").eq("key", "daily_cap_eur").maybeSingle();
  const G = Number(capRow?.value ?? 0); if (!(G > 0)) return;
  const { data: chs } = await sb.from("channels").select("*").eq("status", "active");
  const { data: sp } = await sb.from("spend_daily").select("k,n").eq("day", madridDate()).like("k", "eur%");
  const spent: Record<string, number> = {}; let spentAll = 0;
  for (const x of sp ?? []) { if (x.k === "eur") spentAll = Number(x.n); else spent[x.k.slice(4)] = Number(x.n); }
  const now = Date.now();
  const rows: { ch: { id: string; name: string }; need: number; first: number; det: string[]; sp: number; low: boolean }[] = [];
  for (const ch of chs ?? []) {
    const s = scheduleOf(ch), D = Number(s.buffer_days ?? 2), hz = now + D * 864e5;
    const { data: vidsAll } = await sb.from("videos").select("status,format,publish_at,auto").eq("channel_id", ch.id).in("status", ["final_review", "publishing", "scheduled"]);
    // Un vídeo retenido por el piloto (auto.final.held) no está listo: si contara, el canal se quedaría sin presupuesto para producir otro
    const vids = (vidsAll ?? []).filter((v) => !(v.status === "final_review" && v.auto?.final?.held));
    let need = 0, first = Infinity; const det: string[] = [];
    for (const f of ["short", "long"]) {
      const slots = slotsFor(ch, f, D + 1).filter((t) => t.getTime() > now && t.getTime() <= hz);
      if (!slots.length) continue;
      const ready = (vids ?? []).filter((v) => (v.format ?? ch.format ?? "long") === f && (v.status === "final_review" || !v.publish_at || (new Date(v.publish_at).getTime() > now && new Date(v.publish_at).getTime() <= hz))).length;
      const miss = Math.max(0, slots.length - ready);
      if (miss) { first = Math.min(first, slots[Math.min(ready, slots.length - 1)].getTime()); need += miss * Number(f === "short" ? (s.cost_short ?? 0.3) : (s.cost_long ?? 1)); }
      det.push(`${f === "short" ? "Shorts" : "largos"} listos ${Math.min(ready, slots.length)}/${slots.length}`);
    }
    rows.push({ ch, need, first, det, sp: spent[ch.id] ?? 0, low: !!s.budget_low });
  }
  // Primero el hueco más cercano; los canales marcados como de baja prioridad (schedule.budget_low) solo cogen lo que sobra
  rows.sort((a, b) => (Number(a.low) - Number(b.low)) || (a.first - b.first));
  let free = G - spentAll - rows.length * BUDGET_FLOOR;
  for (const [i, r] of rows.entries()) {
    const alloc = r.need > 0 ? Math.max(0, Math.min(r.need, free)) : 0; free -= alloc;
    const cap = Math.round((r.sp + BUDGET_FLOOR + alloc) * 1000) / 1000;
    const why = r.need <= 0 ? `cubierto (${r.det.join(", ")}): no gasta` : `${r.det.join(", ")} · hueco ${new Date(r.first).toLocaleString("es-ES", { timeZone: "Europe/Madrid", weekday: "short", hour: "2-digit", minute: "2-digit" })} · necesita ≈${r.need.toFixed(2)} €${alloc < r.need - 0.005 ? `, recibe ${alloc.toFixed(2)} €` : ""}`;
    await sb.from("channels").update({ budget_auto: { cap_eur: cap, at: new Date().toISOString(), rank: i + 1, need_eur: Math.round(r.need * 100) / 100, why } }).eq("id", r.ch.id);
  }
}
async function stepPlanner(job: Job) {
  if (!job.channel_id) { try { await allocateBudget(); } catch (e) { await log(job, `Reparto del presupuesto: ${(e as Error).message}`, "warn"); } }
  let q = sb.from("channels").select("*").eq("status", "active");
  if (job.channel_id) q = q.eq("id", job.channel_id);
  const { data: chs } = await q;
  for (const ch of chs ?? []) {
    if (ch.autopilot === "manual" && !(ch.clips_per_long > 0) && !(ch.mirror_of && ch.mirror_auto)) continue;
    CUR_CH = ch.id;
    try { await planChannel(job, ch); } catch (e) { if (e instanceof OverBudget) throw e; await log({ ...job, channel_id: ch.id }, `Piloto automático: ${(e as Error).message}`, "warn"); }
  }
}
// Tema grueso de una idea (para no repetir el mismo animal o tema seguido)
const TOPICS: [string, RegExp][] = [["perros", /\b(perr[oa]s?|cachorr|can(in|es)\b)/i], ["gatos", /\b(gat[oa]s?|felin|minino)/i], ["otras mascotas", /\b(conejo|cobaya|hámster|hamster|loro|periquito|tortuga|mascota)/i], ["cuerpo humano", /\b(cerebro|corazón|piel|huesos?|ojos?|sangre|pelo|uñas|dientes|estómago|sueño|lágrimas)/i]];
const topicOf = (t: string) => TOPICS.find(([, re]) => re.test(t))?.[0] ?? null;
// deno-lint-ignore no-explicit-any
async function planChannel(job: Job, ch: any) {
  const J = { ...job, channel_id: ch.id };
  const { data: vids } = await sb.from("videos").select("id,status,format,engine,auto,analysis,retos,script,title,idea_title,description,sources,publish_at,published_at,video_url,parent_id,derived,created_at,youtube_video_id").eq("channel_id", ch.id).neq("status", "idea_rejected").order("created_at", { ascending: true }).limit(400);
  const V = vids ?? [];
  const fmtOf = (v: { format?: string }) => v.format ?? ch.format ?? "long";
  const minQ = Number(ch.quality_min ?? 8);
  const setAuto = (v: { id: string; auto?: unknown }, patch: Record<string, unknown>, extra: Record<string, unknown> = {}) => sb.from("videos").update({ auto: { ...((v.auto as object) ?? {}), ...patch }, ...extra }).eq("id", v.id);

  if (ch.autopilot !== "manual") {
    const mirrorOnly = !!(ch.mirror_of && ch.mirror_auto);
    // Semiautomático: todo lo que gasta dinero lo aprueba el dueño (la idea → guion ≈0,20 €; el guion → producción ≈0,25 €; el vídeo final → publicación).
    // El piloto solo prepara ideas (del banco, gratis) y programa en el calendario lo que el dueño aprueba.
    const semi = ch.autopilot === "semi";
    // 1) Guiones (y retos) por revisar: se aprueban solos si pasan los controles
    for (const v of V.filter((x) => !mirrorOnly && !semi && x.status === "script_review" && !x.auto?.script)) {
      let score: number | null = null, why = "";
      if (v.engine === "challenges") { const val = v.retos?.kind === "formato" ? validateFormat(v.retos.format, v.retos.data) : validateProject(v.retos ?? {}); if (!val.ok) why = `retos sin validar: ${val.errors[0]}`; else score = 10; }
      // La nota del crítico es orientativa (no predice las visitas reales): solo frena un guion desastroso (por debajo de script_min, 3 por defecto)
      else { score = Number(v.script?.director?.score_after ?? v.script?.director?.score_before ?? NaN); if (!isFinite(score)) score = 7; else if (score < Number(ch.script_min ?? 3)) why = `nota del guion ${score}/10, demasiado baja`; }
      const pol = await policyCheck(v, ch);
      if (!pol.ok) why = pol.block.join(" · ");
      if (!why && score != null) {
        await setAuto(v, { script: { by: "auto", score, at: new Date().toISOString(), warn: pol.warn } }, { status: "producing", progress: 0, stage: "En cola" });
        await log({ ...J, video_id: v.id }, `Piloto automático: guion aprobado (${score}/10) «${v.title ?? v.idea_title}»`);
      } else {
        await setAuto(v, { script: { held: why, at: new Date().toISOString() } });
        await log({ ...J, video_id: v.id }, `Piloto automático: el guion de «${v.title ?? v.idea_title}» te espera (${why})`, "warn");
      }
    }
    // 2) Vídeos finales (solo en automático): análisis + nota mínima + políticas → se programa en el calendario
    // En semiautomático, solo los vídeos que el dueño dejó preaprobados (auto.preapproved) se programan solos al terminar
    if (ch.autopilot === "auto" || semi) {
      for (const v of V.filter((x) => x.status === "final_review" && !x.auto?.final && (ch.autopilot === "auto" || x.auto?.preapproved))) {
        if (!ch.youtube_connected) { await setAuto(v, { final: { held: "conecta el canal de YouTube", at: new Date().toISOString() } }); continue; }
        let score: number | null = null, why = "";
        if (v.engine === "challenges") { const a = v.retos?.report?.audio; if (!a || a.lufs == null) why = "el informe de sonido no está completo"; else score = 10; }
        // Doblaje: el original ya pasó el análisis; no se paga otra vez
        else if (v.derived === "dub") score = Number((await sb.from("videos").select("analysis").eq("id", v.parent_id).maybeSingle()).data?.analysis?.score ?? 7);
        else {
          if (v.analysis?.status !== "done" || v.analysis?.video_url !== v.video_url) {
            if (!v.auto?.analyze_requested) { await enqueue("analyze", { video_id: v.id }); await setAuto(v, { analyze_requested: new Date().toISOString() }, { analysis: { status: "running" } }); }
            continue;
          }
          // La nota del análisis no predice las visitas (El Principito sacó 4,5 y fue de los mejores): solo frenan fallos objetivos graves
          score = Number(v.analysis.score ?? 0);
          const grave = (Array.isArray(v.analysis.issues) ? v.analysis.issues : []).filter((i: { area?: string; severity?: string }) => i && i.severity === "alta" && i.area === "rigor");
          if (grave.length) why = `posible dato falso o exagerado: ${String(grave[0].problem ?? "").slice(0, 140)}`;
          else if (score < Number(ch.final_min ?? 3)) why = `nota del vídeo ${score}/10, demasiado baja`;
        }
        const pol = await policyCheck(v, ch); if (!pol.ok) why = pol.block.join(" · ");
        if (why) { await setAuto(v, { final: { held: why, at: new Date().toISOString() } }); await log({ ...J, video_id: v.id }, `Piloto automático: «${v.title}» te espera (${why})`, "warn"); continue; }
        const parent = v.parent_id ? V.find((x) => x.id === v.parent_id) : null;
        const after = parent?.publish_at ? new Date(new Date(parent.publish_at).getTime() + 3 * 3600000) : undefined;
        const keepAt = v.auto?.replace?.publish_at && new Date(v.auto.replace.publish_at) > new Date(Date.now() + 30 * 60000) ? new Date(v.auto.replace.publish_at) : null;
        const at = keepAt ?? await nextSlot(ch, fmtOf(v), after, strongVideo(v));
        const ai = await needsAiDisclosure(v, ch);
        await setAuto(v, { final: { by: "auto", score, at: new Date().toISOString(), warn: pol.warn } }, { status: "publishing", stage: "Subiendo a YouTube", publish_at: at ? at.toISOString() : null, ai_disclosure: ai });
        await log({ ...J, video_id: v.id }, `Piloto automático: «${v.title}» aprobado (${score}/10) y programado ${at ? `para el ${at.toLocaleString("es-ES", { timeZone: "Europe/Madrid" })}` : "ya"}`);
      }
    }
    // 3) Mantener la cola llena según el calendario
    const s = scheduleOf(ch), horizon = Date.now() + (s.buffer_days ?? 5) * 86400000;
    // Canales «studio»: los guiones los escriben las sesiones diarias de Claude (studio/README.md); el piloto no encarga nada
    for (const f of mirrorOnly || ch.production_type === "studio" ? [] : ["long", "short"]) {
      const slots = slotsFor(ch, f, s.buffer_days ?? 5).filter((t) => t.getTime() <= horizon).length; if (!slots) continue;
      // Lo programado más allá del horizonte no tapa los huecos de los próximos días
      const inFlight = V.filter((v) => fmtOf(v) === f && (["scripting", "script_review", "producing", "final_review"].includes(v.status) || (["publishing", "scheduled"].includes(v.status) && v.publish_at && new Date(v.publish_at).getTime() > Date.now() && new Date(v.publish_at).getTime() <= horizon))).length;
      // También cuentan los encargos que aún esperan (presupuesto o banco de preguntas): si no, cada hora se encargaban más
      const { data: pendJobs } = await sb.from("jobs").select("payload").eq("channel_id", ch.id).eq("step", "retos_generate").in("status", ["queued", "running"]);
      const pend = (pendJobs ?? []).filter((j) => ((j.payload as { format?: string })?.format === "short" ? "short" : "long") === f).length;
      let need = Math.min(slots - inFlight - pend, f === "long" ? 1 : 2); // como mucho 1 largo y 2 Shorts nuevos por hora y canal
      // Como mucho, tantos vídeos nuevos al día como publica el canal al día (ritmo del calendario o channels.schedule.new_per_day)
      if (f === "short") {
        const perDay = Number(s.new_per_day ?? Math.ceil(Number(s.shorts_per_week ?? 7) / 7));
        const dayStart = madridToUtc(...(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date()).split("-").map(Number) as [number, number, number]), 0, 0).getTime();
        const startedToday = V.filter((v) => fmtOf(v) === "short" && v.auto?.idea?.at && new Date(v.auto.idea.at).getTime() >= dayStart).length;
        need = Math.min(need, perDay - startedToday);
        if (need <= 0) continue;
      }
      if (need <= 0) continue;
      if (f === "short" && ch.clips_per_long > 0 && ch.production_type !== "challenges" && !(ch.formats ?? []).includes("short")) continue; // los Shorts salen de los largos
      // Plan de largos del canal (al llegar a los suscriptores fijados): recopilaciones y tipos de vídeo en rotación
      const plan = (f === "long" && Array.isArray(s.long_plan)) ? s.long_plan as { type: string; mode?: string; theme?: string; focus?: string }[] : [];
      if (plan.length && ch.production_type !== "challenges") {
        const nLong = V.filter((v) => fmtOf(v) === "long" && (v.created_at ?? "") >= String(s.long_plan_since ?? "")).length;
        const kind = plan[nLong % plan.length];
        if (kind.type === "compile") {
          const { count: pc } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).eq("step", "compile").in("status", ["queued", "running"]);
          if (!pc) { await enqueue("compile", { channel_id: ch.id, payload: { theme: kind.theme ?? "", mode: kind.mode ?? "hora" } }); await log(J, `Piloto automático: recopilación «${kind.mode ?? "hora"}» para el hueco de vídeo largo`); }
          continue;
        }
        if (kind.focus && !V.some((v) => v.status === "idea_review" && v.format === "long")) {
          const { count: pr } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).eq("step", "refill_ideas").in("status", ["queued", "running"]);
          if (!pr) await enqueue("refill_ideas", { channel_id: ch.id, payload: { format: "long", focus: kind.focus } });
        }
      }
      if (ch.production_type === "challenges") {
        const cfg = ch.retos_config ?? {};
        for (; need > 0; need--) await enqueue("retos_generate", { channel_id: ch.id, payload: { format: f, game_style: cfg.game_style ?? "world", minutes: ch.long_minutes ?? 8, auto: true } });
        await log(J, `Piloto automático: ${f === "long" ? "nuevo vídeo largo" : "nuevo Short"} de retos para llenar el calendario`);
      } else {
        const ideas = V.filter((v) => v.status === "idea_review" && (!v.format || v.format === f));
        // Variedad: si entre los últimos 6 vídeos del canal ya hay 2 del mismo tema (p. ej. perros o gatos), las ideas de ese tema esperan
        const recentT = V.filter((v) => !["idea_review", "idea_rejected"].includes(v.status)).sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))).slice(0, 6).map((v) => topicOf(String(v.title ?? v.idea_title ?? "")));
        const ok = ideas.filter((v) => { const t = topicOf(String(v.idea_title ?? "")); return !t || recentT.filter((x) => x === t).length < 2; });
        const picked: string[] = [];
        for (const v of semi ? [] : ok) {
          if (need <= 0) break;
          const t = topicOf(String(v.idea_title ?? ""));
          if (t && [...recentT, ...picked].filter((x) => x === t).length >= 2) continue;
          if (t) picked.push(t);
          await setAuto(v, { idea: { by: "auto", at: new Date().toISOString() } }, { status: "scripting", format: f }); need--; await log({ ...J, video_id: v.id }, `Piloto automático: idea aprobada «${v.idea_title}»`);
        }
        if (need > 0 && ok.length < 3) await sb.rpc("draw_ideas_internal", { p_channel: ch.id, p_n: Math.max(3, need + 2) });
      }
    }
  }
  // 4) Canal en otro idioma: dobla los vídeos publicados del canal original (uno por pasada)
  // (solo con el canal de YouTube ya conectado: si no, se gastaría en voces que no se pueden subir)
  if (ch.mirror_of && ch.mirror_auto && ch.youtube_connected) {
    const { data: srcAll } = await sb.from("videos").select("id,derived,stats,created_at").eq("channel_id", ch.mirror_of).in("status", ["publishing", "scheduled", "published"]).is("derived", null).order("created_at", { ascending: false }).limit(300);
    // Primero los que mejor funcionaron en el canal original (visitas); los aún sin datos, al final
    const srcV = (srcAll ?? []).sort((a, b) => Number(b.stats?.views ?? -1) - Number(a.stats?.views ?? -1));
    // Solo se dobla si hay hueco en el calendario de los próximos días (si no, se gastaría la voz antes de tiempo)
    const ms = scheduleOf(ch), hz = Date.now() + (ms.buffer_days ?? 5) * 86400000;
    const fm = ch.format ?? "short";
    const free = slotsFor(ch, fm, ms.buffer_days ?? 5).filter((t) => t.getTime() <= hz).length - V.filter((v) => ["producing", "final_review"].includes(v.status) || (["publishing", "scheduled"].includes(v.status) && v.publish_at && new Date(v.publish_at).getTime() > Date.now())).length;
    const { data: done } = await sb.from("videos").select("parent_id").eq("channel_id", ch.id).eq("derived", "dub");
    const have = new Set((done ?? []).map((x) => x.parent_id));
    const { count: running } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("step", "dub").eq("channel_id", ch.id).in("status", ["queued", "running"]);
    const next = (srcV ?? []).find((x) => !have.has(x.id));
    if (next && !running && free > 0) { await enqueue("dub", { video_id: next.id, channel_id: ch.id }); await log(J, "Piloto automático: doblando un vídeo del canal original"); }
  }
  // 5) Shorts a partir de los vídeos largos ya aprobados
  if (ch.clips_per_long > 0) {
    for (const v of V.filter((x) => fmtOf(x) === "long" && !x.derived && ["publishing", "scheduled", "published"].includes(x.status) && !x.auto?.clips)) {
      await setAuto(v, { clips: { requested: new Date().toISOString() } });
      await enqueue("clips", { video_id: v.id, channel_id: ch.id, payload: { n: ch.clips_per_long } });
    }
  }
}

// ======================================================================================================
// Shorts a partir de un vídeo largo
// - Documental: se eligen los mejores tramos (escenas seguidas de 25-58 s que se entienden solas) y se vuelven a
//   MONTAR en vertical con la misma voz e imágenes: subtítulos a tamaño de Short y sin gastar en voz ni imágenes.
// - Retos: un Short nativo por reto, con los más vistosos del largo.
// ======================================================================================================
async function stepClips(job: Job) {
  const v = await getVideo(job.video_id); const ch = v.channel;
  const want = Math.max(1, Math.min(5, Number(job.payload?.n ?? ch.clips_per_long ?? 2)));
  const { data: ex } = await sb.from("videos").select("id").eq("parent_id", v.id).eq("derived", "clip");
  const n = want - (ex ?? []).length; if (n <= 0) return;
  const link = v.youtube_video_id ? `https://youtu.be/${v.youtube_video_id}` : "";
  if (v.engine === "challenges") return clipsRetos(job, v, ch, n, link);
  const { data: sc } = await sb.from("scenes").select("*").eq("video_id", v.id).order("n");
  const scenes = (sc ?? []).filter((x) => x.audio_url && (x.media_url || (x.shots ?? []).length));
  if (scenes.length < 4) throw new UserError("El vídeo largo no tiene escenas producidas para sacar Shorts");
  const dur = (x: { audio_duration?: number }) => Math.max(1.6, Number(x.audio_duration ?? 3) + 0.6);
  const list = scenes.map((x) => `${x.n} (${dur(x).toFixed(1)} s): ${String(x.narration ?? "").replace(/\s+/g, " ").slice(0, 400)}`).join("\n");
  const tool = { name: "cortes", description: "Tramos elegidos para Shorts", input_schema: { type: "object", required: ["clips"], properties: { clips: { type: "array", maxItems: 5, items: { type: "object", required: ["first", "last", "title", "hook"], properties: { first: { type: "integer" }, last: { type: "integer" }, title: { type: "string", description: "Título del Short, < 55 caracteres, concreto y con curiosidad" }, hook: { type: "string", description: "Primera línea de la descripción" } } } } } } };
  let picks: { first: number; last: number; title: string; hook: string }[] = [];
  try {
    const r = await claudeTool(MODEL_CHEAP, `Eres editor de Shorts de YouTube. De un vídeo largo eliges los tramos MÁS sorprendentes (el dato insólito que da título al vídeo va primero) de escenas seguidas que funcionan solos como Short: empiezan con una frase que engancha sin contexto previo, cuentan algo completo y terminan con un remate. El título del Short promete lo más llamativo del tramo. Escribe en ${ch.language === "en" ? "inglés" : "español"}.`, `Vídeo: «${v.title}»\nEscenas (número, duración y narración):\n${list}\n\nElige ${n} tramos distintos, sin solaparse, de 25 a 58 segundos cada uno (suma las duraciones). Llama a cortes.`, tool, 2000);
    await bumpUsage(v.id, usageOf(r));
    picks = (r.input.clips ?? []) as typeof picks;
  } catch (e) { if (e instanceof OverBudget) throw e; }
  // Validación (y plan B sin IA: tramos seguidos repartidos por el vídeo)
  const byN = new Map(scenes.map((x) => [x.n, x]));
  const used = new Set<number>();
  const ok = (p: { first: number; last: number }) => { if (!(p.first <= p.last)) return false; let t = 0; for (let k = p.first; k <= p.last; k++) { const x = byN.get(k); if (!x || used.has(k)) return false; t += dur(x); } return t >= 18 && t <= 59; };
  const chosen: typeof picks = [];
  for (const p of picks) if (chosen.length < n && ok(p)) { chosen.push(p); for (let k = p.first; k <= p.last; k++) used.add(k); }
  for (let start = 1; chosen.length < n && start <= scenes.length; ) {
    let t = 0, k = start; while (k <= scenes.length && t + dur(byN.get(k) ?? {}) <= 55) { t += dur(byN.get(k) ?? {}); k++; }
    const p = { first: start, last: k - 1, title: `${v.title}`.slice(0, 55), hook: "" };
    if (ok(p)) { chosen.push(p); for (let j = p.first; j <= p.last; j++) used.add(j); }
    start = k + Math.max(1, Math.floor(scenes.length / (n + 1)));
  }
  let made = 0;
  for (const p of chosen) {
    const part = scenes.filter((x) => x.n >= p.first && x.n <= p.last);
    const desc = [p.hook, link ? `Historia completa: ${link}` : ""].filter(Boolean).join("\n\n");
    const { data: cv, error } = await sb.from("videos").insert({ channel_id: ch.id, engine: v.engine, status: "producing", stage: "Volviendo a montar", progress: 80, format: "short", derived: "clip", parent_id: v.id, clip: { first: p.first, last: p.last }, title: p.title.slice(0, 100), idea_title: p.title.slice(0, 100), description: desc, tags: v.tags ?? [], sources: v.sources ?? [], music_url: v.music_url, ai_disclosure: v.ai_disclosure, script: { title: p.title, scenes: (v.script?.scenes ?? []).filter((_: unknown, i: number) => i + 1 >= p.first && i + 1 <= p.last) }, usage: {} }).select("id").single();
    if (error) throw new Error(error.message);
    const rows = part.map((x, i) => { const { id: _id, video_id: _v, ...rest } = x; return { ...rest, video_id: cv.id, n: i + 1 }; });
    const { error: e2 } = await sb.from("scenes").insert(rows);
    if (e2) throw new Error(e2.message);
    await enqueue("render", { video_id: cv.id, payload: { no_thumbs: true } });
    made++;
  }
  await sb.from("videos").update({ auto: { ...(v.auto ?? {}), clips: { made, at: new Date().toISOString() } } }).eq("id", v.id);
  await log(job, `${made} Short${made === 1 ? "" : "s"} sacados de «${v.title}»: se están montando en vertical`);
}
// deno-lint-ignore no-explicit-any
async function clipsRetos(job: Job, v: any, ch: any, n: number, link: string) {
  const all = (v.retos?.challenges ?? []) as { mechanic: string; difficulty: string; [k: string]: unknown }[];
  const rank = (c: { mechanic: string; difficulty: string }) => (WORLD_MECH.has(c.mechanic) ? 10 : 0) + ({ easy: 0, medium: 1, hard: 3, extreme: 2 } as Record<string, number>)[c.difficulty];
  const picked: typeof all = [];
  for (const c of [...all].sort((a, b) => rank(b) - rank(a))) if (picked.length < n && !picked.some((x) => x.mechanic === c.mechanic)) picked.push(c);
  let made = 0;
  for (const c of picked) {
    // El laberinto depende de la pantalla: en vertical se genera uno nuevo de la misma dificultad con proporciones de Short
    const one = c.mechanic === "maze" ? makeChallenge({ category: c.category as string, mechanic: "maze", difficulty: c.difficulty, seed: `${c.id}-short`, format: "short", config: ch.retos_config }) : { ...c, format: "short" };
    const project = { ...(v.retos ?? {}), format: "short", title: "¿Lo resuelves a tiempo?", challenges: [one], report: undefined };
    const auto = ch.autopilot !== "manual";
    const { data: cv, error } = await sb.from("videos").insert({ channel_id: ch.id, engine: "challenges", status: auto ? "producing" : "script_review", progress: 2, stage: auto ? "En cola de montaje" : null, format: "short", derived: "clip", parent_id: v.id, title: project.title, idea_title: project.title, description: link ? `¿Lo resuelves a tiempo? Más niveles en el vídeo completo: ${link}` : "", retos: project, usage: {}, auto: auto ? { script: { by: "auto", at: new Date().toISOString() } } : {} }).select("id").single();
    if (error) throw new Error(error.message);
    if (auto) await enqueue("retos_assets", { video_id: cv.id });
    made++;
  }
  await sb.from("videos").update({ auto: { ...(v.auto ?? {}), clips: { made, at: new Date().toISOString() } } }).eq("id", v.id);
  await log(job, `${made} Short${made === 1 ? "" : "s"} de retos sacados de «${v.title}»`);
}

// ======================================================================================================
// Panel de dinero: suscriptores, progreso hacia el Programa de Socios, ingresos estimados (EUR) por día y por vídeo
// ======================================================================================================
async function stepMoney(job: Job) {
  const chId = job.channel_id; const token = await ytAccess(chId); if (!token) return;
  const day = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
  const out: Record<string, unknown> = { at: new Date().toISOString() };
  const me = await ytGet(token, "https://www.googleapis.com/youtube/v3/channels", { part: "statistics", mine: "true" });
  const st = me.items?.[0]?.statistics ?? {};
  Object.assign(out, { subs: Number(st.subscriberCount ?? 0), views: Number(st.viewCount ?? 0), videos: Number(st.videoCount ?? 0) });
  // Requisitos de monetización: 1.000 suscriptores y 4.000 h de vídeos largos en 12 meses, o 10 M de vistas de Shorts en 90 días
  // deno-lint-ignore no-explicit-any
  const rows = async (params: Record<string, string>): Promise<any[]> => (await ytGet(token, YTA, { ids: "channel==MINE", ...params })).rows ?? [];
  try {
    const byType = await rows({ startDate: day(365), endDate: day(1), metrics: "estimatedMinutesWatched,views", dimensions: "creatorContentType" });
    out.ypp_types = byType.map((r) => r[0]);
    out.long_hours_365 = 0;
    for (const r of byType) if (!/SHORT/i.test(String(r[0]))) out.long_hours_365 = Number(out.long_hours_365) + Math.round(Number(r[1]) / 60);
    out.shorts_views_90 = 0;
    for (const r of await rows({ startDate: day(90), endDate: day(1), metrics: "views", dimensions: "creatorContentType" })) if (/SHORT/i.test(String(r[0]))) out.shorts_views_90 = Number(r[1]);
    // Plan B: si YouTube no desglosa por tipo, se usan los totales con los vídeos que conocemos
    if (!byType.length) {
      const tot = await rows({ startDate: day(365), endDate: day(1), metrics: "estimatedMinutesWatched,views" });
      out.long_hours_365 = Math.round(Number(tot[0]?.[0] ?? 0) / 60); out.ypp_approx = true;
    }
  } catch (e) { out.ypp_error = (e as Error).message.slice(0, 160); }
  // Ingresos (solo si el canal está monetizado y se dio el permiso de ingresos)
  try {
    const daily = await rows({ startDate: day(30), endDate: day(1), metrics: "estimatedRevenue,views", dimensions: "day", sort: "day", currency: "EUR" });
    out.revenue_by_day = daily.map((r) => ({ d: r[0], eur: Number(r[1]), views: Number(r[2]) }));
    out.revenue_30 = daily.reduce((a, r) => a + Number(r[1]), 0);
    const tot = await rows({ startDate: day(365), endDate: day(1), metrics: "estimatedRevenue,views", currency: "EUR" });
    out.revenue_365 = Number(tot[0]?.[0] ?? 0);
    out.rpm = tot[0]?.[1] ? (Number(tot[0][0]) / Number(tot[0][1])) * 1000 : null;
    const byV = await rows({ startDate: day(365), endDate: day(1), metrics: "estimatedRevenue,views", dimensions: "video", sort: "-estimatedRevenue", maxResults: "200", currency: "EUR" });
    const { data: vids } = await sb.from("videos").select("id,youtube_video_id").eq("channel_id", chId).not("youtube_video_id", "is", null);
    const map = new Map((vids ?? []).map((v) => [v.youtube_video_id, v.id]));
    for (const r of byV) { const id = map.get(r[0]); if (id) await sb.from("videos").update({ revenue: { eur: Number(r[1]), views: Number(r[2]), at: out.at } }).eq("id", id); }
    out.monetary = true;
  } catch (e) { out.monetary = false; out.money_error = (e as Error).message.slice(0, 200); }
  await sb.from("channels").update({ yt_stats: out, yt_stats_at: out.at }).eq("id", chId);
  await log(job, `Panel de dinero actualizado: ${out.subs} suscriptores${out.monetary ? `, ${Number(out.revenue_30 ?? 0).toFixed(2)} € en 30 días` : ""}`);
}

// ======================================================================================================
// Calendario recomendado: cuántos vídeos y a qué horas publicar en cada canal
// Junta tres fuentes:
//  1) El público del canal (países → husos horarios), de YouTube Analytics (paso audience).
//  2) Lo aprendido: visitas de las primeras 48 h de cada vídeo según la hora y el día en que salió,
//     en el propio canal y en los demás canales del mismo idioma (estudio global).
//  3) Un estudio semanal con búsqueda web por idioma (paso research, tabla schedule_research).
// El resultado va a channels.schedule_advice; si el canal tiene schedule.auto_tune, se aplica solo.
// ======================================================================================================
const TZ: Record<string, string> = {
  ES: "Europe/Madrid", AD: "Europe/Andorra", MX: "America/Mexico_City", AR: "America/Argentina/Buenos_Aires", CO: "America/Bogota", PE: "America/Lima", CL: "America/Santiago", VE: "America/Caracas", EC: "America/Guayaquil",
  US: "America/Chicago", GT: "America/Guatemala", HN: "America/Tegucigalpa", SV: "America/El_Salvador", NI: "America/Managua", CR: "America/Costa_Rica", PA: "America/Panama", BO: "America/La_Paz", PY: "America/Asuncion",
  UY: "America/Montevideo", DO: "America/Santo_Domingo", CU: "America/Havana", PR: "America/Puerto_Rico", BR: "America/Sao_Paulo", PT: "Europe/Lisbon", GB: "Europe/London", IE: "Europe/Dublin", CA: "America/Toronto",
  AU: "Australia/Sydney", NZ: "Pacific/Auckland", IN: "Asia/Kolkata", PH: "Asia/Manila", PK: "Asia/Karachi", NG: "Africa/Lagos", ZA: "Africa/Johannesburg", FR: "Europe/Paris", BE: "Europe/Brussels", CH: "Europe/Zurich",
  MA: "Africa/Casablanca", DZ: "Africa/Algiers", DE: "Europe/Berlin", AT: "Europe/Vienna", IT: "Europe/Rome", NL: "Europe/Amsterdam", AO: "Africa/Luanda", MZ: "Africa/Maputo",
};
const LANG_TZ: Record<string, string> = { es: "America/Mexico_City", en: "America/New_York", pt: "America/Sao_Paulo", fr: "Europe/Paris", de: "Europe/Berlin", it: "Europe/Rome", ca: "Europe/Madrid" };
// Público supuesto mientras el canal no tenga datos propios ni haya otros canales del mismo idioma con datos
const LANG_AUDIENCE: Record<string, [string, number][]> = {
  es: [["ES", 0.32], ["MX", 0.2], ["AR", 0.1], ["CO", 0.1], ["US", 0.08], ["PE", 0.06], ["CL", 0.05], ["EC", 0.04], ["VE", 0.03]],
  en: [["US", 0.5], ["GB", 0.1], ["CA", 0.07], ["AU", 0.05], ["IN", 0.15], ["PH", 0.08], ["NG", 0.05]],
  pt: [["BR", 0.88], ["PT", 0.08], ["AO", 0.04]], fr: [["FR", 0.65], ["CA", 0.1], ["BE", 0.08], ["CH", 0.05], ["MA", 0.07], ["DZ", 0.05]],
  de: [["DE", 0.8], ["AT", 0.1], ["CH", 0.1]], it: [["IT", 0.95], ["CH", 0.05]], ca: [["ES", 0.95], ["AD", 0.05]],
};
const COUNTRY_ES: Record<string, string> = { ES: "España", MX: "México", AR: "Argentina", CO: "Colombia", PE: "Perú", CL: "Chile", VE: "Venezuela", EC: "Ecuador", US: "EE. UU.", GT: "Guatemala", BO: "Bolivia", DO: "R. Dominicana", BR: "Brasil", PT: "Portugal", GB: "Reino Unido", CA: "Canadá", AU: "Australia", IN: "India", PH: "Filipinas", FR: "Francia", DE: "Alemania", IT: "Italia", UY: "Uruguay", PY: "Paraguay", CR: "Costa Rica", PA: "Panamá", HN: "Honduras", SV: "El Salvador", NI: "Nicaragua", CU: "Cuba", PR: "Puerto Rico", AD: "Andorra", BE: "Bélgica", CH: "Suiza", AT: "Austria", MA: "Marruecos" };
// Gente conectada a YouTube por hora local (0-23), entre semana y en fin de semana (curva típica, se corrige con datos)
const ACT_WD = [0.3, 0.16, 0.09, 0.06, 0.05, 0.07, 0.14, 0.24, 0.3, 0.33, 0.37, 0.42, 0.52, 0.62, 0.64, 0.6, 0.62, 0.7, 0.8, 0.9, 1.0, 1.0, 0.86, 0.55];
const ACT_WE = [0.42, 0.27, 0.14, 0.08, 0.06, 0.06, 0.08, 0.15, 0.3, 0.46, 0.6, 0.7, 0.76, 0.76, 0.72, 0.7, 0.72, 0.78, 0.86, 0.93, 1.0, 0.98, 0.86, 0.62];
// Un vídeo se juega su suerte en las primeras horas: un Short en 0-3 h, un largo en 1-5 h
const LEAD: Record<string, [number, number][]> = { short: [[0, 0.6], [1, 1], [2, 0.8], [3, 0.5]], long: [[1, 0.4], [2, 0.8], [3, 1], [4, 0.9], [5, 0.6]] };
const DAYS_ES = ["domingos", "lunes", "martes", "miércoles", "jueves", "viernes", "sábados"];
function tzOffsetMin(tz: string, d = new Date()) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
    return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(d.getTime() / 60000) * 60000) / 60000;
  } catch { return 0; }
}
const act = (arr: number[], h: number) => { const x = ((h % 24) + 24) % 24, i = Math.floor(x), f = x - i; return arr[i] * (1 - f) + arr[(i + 1) % 24] * f; };
// Hora y día de la semana de Madrid de una fecha
function madridHM(iso: string) { const d = new Date(iso); const off = madridOffsetMin(d); const m = new Date(d.getTime() + off * 60000); return { h: m.getUTCHours() + m.getUTCMinutes() / 60, dow: m.getUTCDay() }; }
// Visitas en las primeras 48 h (de Analytics si está; si no, estimadas con las fotos diarias de visitas)
// deno-lint-ignore no-explicit-any
function earlyViews(v: any): number | null {
  const a = v.stats?.analytics; if (a?.v48 != null) return Number(a.v48);
  if (!v.published_at) return null;
  for (const s of v.stats?.history ?? []) {
    const age = (new Date(`${s.d}T05:15:00Z`).getTime() - new Date(v.published_at).getTime()) / 864e5;
    if (age >= 0.75 && age <= 4 && s.views != null) return Number(s.views) * Math.pow(2 / age, age > 2 ? 0.5 : 0.7);
  }
  return null;
}
type Ev = { ch: string; fmt: string; h: number; dow: number; lr: number };
// Rendimiento relativo (log de visitas en 48 h frente a la mediana del canal en ese formato)
// deno-lint-ignore no-explicit-any
function evidenceOf(vids: any[]): Ev[] {
  const groups = new Map<string, { v: any; e: number }[]>();
  for (const v of vids) {
    const e = earlyViews(v); if (e == null || !v.published_at) continue;
    const k = `${v.channel_id}|${v.format === "short" ? "short" : "long"}`;
    if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push({ v, e });
  }
  const out: Ev[] = [];
  for (const [k, arr] of groups) {
    if (arr.length < 3) continue;
    const med = Math.max(1, median(arr.map((x) => x.e)));
    const [ch, fmt] = k.split("|");
    for (const { v, e } of arr) { const t = madridHM(v.published_at); out.push({ ch, fmt, h: t.h, dow: t.dow, lr: Math.log((e + 1) / med) }); }
  }
  return out;
}
// Ajuste por datos: media del rendimiento relativo de los vídeos publicados cerca de esa hora (o ese día), encogida si hay pocos
function evAdjust(ev: Ev[], match: (e: Ev) => number, k: number) {
  let w = 0, s = 0; for (const e of ev) { const m = match(e); if (m > 0) { w += m; s += m * e.lr; } }
  if (!w) return { f: 1, n: 0, m: 0 };
  const m = s / w; return { f: Math.exp(m * (w / (w + k))), n: w, m };
}
const hourDist = (a: number, b: number) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d); };
const hhmm = (h: number) => `${String(Math.floor(h) % 24).padStart(2, "0")}:${h % 1 ? "30" : "00"}`;
// deno-lint-ignore no-explicit-any
function audienceOf(ch: any, sameLang: any[]) {
  if (ch.yt_audience?.countries?.length) return { src: "canal", top: ch.yt_audience.countries as [string, number][] };
  // Media del público real de los otros canales del mismo idioma
  const acc = new Map<string, number>(); let n = 0;
  for (const o of sameLang) if (o.id !== ch.id && o.yt_audience?.countries?.length) { n++; for (const [c, s] of o.yt_audience.countries) acc.set(c, (acc.get(c) ?? 0) + Number(s)); }
  if (n) return { src: "idioma", top: [...acc].map(([c, s]) => [c, s / n] as [string, number]).sort((a, b) => b[1] - a[1]).slice(0, 12) };
  return { src: "supuesto", top: LANG_AUDIENCE[ch.language ?? "es"] ?? LANG_AUDIENCE.es };
}
// Puntuación de publicar a la hora h de Madrid (paso de media hora) para un formato y tipo de día
// deno-lint-ignore no-explicit-any
function priorScore(h: number, fmt: string, weekend: boolean, aud: [string, number][], lang: string, peaks: any) {
  const now = new Date(), mad = madridOffsetMin(now);
  let tot = 0, sw = 0;
  for (const [c, share] of aud) {
    const diff = (tzOffsetMin(TZ[c] ?? LANG_TZ[lang] ?? "Europe/Madrid", now) - mad) / 60;
    const pk: number[] = peaks?.[fmt]?.[weekend ? "weekend" : "weekday"] ?? [];
    let sc = 0;
    for (const [l, w] of LEAD[fmt]) { const lh = h + diff + l; sc += w * act(weekend ? ACT_WE : ACT_WD, lh) * (pk.includes(Math.floor(((lh % 24) + 24) % 24)) ? 1.2 : 1); }
    tot += share * sc; sw += share;
  }
  return sw ? tot / sw : 0;
}

// ---------- Paso: público del canal (países y edades) y visitas de las primeras 48 h de cada vídeo ----------
async function stepAudience(job: Job) {
  const chId = job.channel_id; const token = await ytAccess(chId); if (!token) return;
  const day = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
  // deno-lint-ignore no-explicit-any
  const rows = async (params: Record<string, string>): Promise<any[]> => (await ytGet(token, YTA, { ids: "channel==MINE", ...params })).rows ?? [];
  // deno-lint-ignore no-explicit-any
  const out: any = { at: new Date().toISOString() };
  try {
    const r = await rows({ startDate: day(90), endDate: day(1), metrics: "views", dimensions: "country", sort: "-views", maxResults: "25" });
    const tot = r.reduce((a, x) => a + Number(x[1]), 0);
    out.views_90 = tot;
    // Con muy pocas visitas el reparto por países no es fiable: se usa el del idioma
    if (tot >= 300) out.countries = r.map((x) => [String(x[0]), Math.round((Number(x[1]) / tot) * 1000) / 1000]).filter((x) => (x[1] as number) >= 0.01);
  } catch (e) { out.error = (e as Error).message.slice(0, 160); }
  try {
    const r = await rows({ startDate: day(90), endDate: day(1), metrics: "viewerPercentage", dimensions: "ageGroup,gender" });
    const age: Record<string, number> = {}; let male = 0;
    for (const x of r) { const a = String(x[0]).replace("age", ""); age[a] = Math.round(((age[a] ?? 0) + Number(x[2])) * 10) / 10; if (x[1] === "male") male += Number(x[2]); }
    if (r.length) { out.age = age; out.male_pct = Math.round(male); }
  } catch { /* sin edades: canal pequeño */ }
  // Visitas de las primeras 48 h de cada vídeo (una sola vez por vídeo)
  const { data: vids } = await sb.from("videos").select("id,youtube_video_id,published_at,stats").eq("channel_id", chId).not("youtube_video_id", "is", null).lt("published_at", new Date(Date.now() - 3 * 864e5).toISOString()).limit(300);
  let n = 0;
  for (const v of vids ?? []) {
    if (v.stats?.analytics?.v48 != null || n >= 25) continue;
    const d0 = String(v.published_at).slice(0, 10), d2 = new Date(new Date(v.published_at).getTime() + 2 * 864e5).toISOString().slice(0, 10);
    try {
      const r = await rows({ startDate: d0, endDate: d2, metrics: "views", dimensions: "day", filters: `video==${v.youtube_video_id}` });
      const v48 = r.reduce((a, x) => a + Number(x[1]), 0);
      await sb.from("videos").update({ stats: { ...(v.stats ?? {}), analytics: { ...(v.stats?.analytics ?? {}), v48 } } }).eq("id", v.id);
      n++;
    } catch { break; }
  }
  await sb.from("channels").update({ yt_audience: out }).eq("id", chId);
  await log(job, `Público del canal: ${(out.countries ?? []).slice(0, 3).map((x: [string, number]) => `${COUNTRY_ES[x[0]] ?? x[0]} ${Math.round(x[1] * 100)} %`).join(", ") || "aún sin datos suficientes"}${n ? ` · ${n} vídeos medidos en sus primeras 48 h` : ""}`);
  await enqueue("advise", { channel_id: chId, delaySec: 30 });
}

// ---------- Paso: los vídeos más vistos del canal en YouTube (también los subidos a mano) → channels.yt_top ----------
async function stepTopVideos(job: Job) {
  const chId = job.channel_id; const token = await ytAccess(chId); if (!token) return;
  const me = await ytGet(token, "https://www.googleapis.com/youtube/v3/channels", { part: "contentDetails", mine: "true" });
  const up = me.items?.[0]?.contentDetails?.relatedPlaylists?.uploads; if (!up) return;
  const ids: string[] = []; let page = "";
  for (let i = 0; i < 10; i++) {
    const d = await ytGet(token, "https://www.googleapis.com/youtube/v3/playlistItems", { part: "contentDetails", playlistId: up, maxResults: "50", ...(page ? { pageToken: page } : {}) });
    // deno-lint-ignore no-explicit-any
    ids.push(...(d.items ?? []).map((x: any) => x.contentDetails?.videoId).filter(Boolean)); page = d.nextPageToken; if (!page) break;
  }
  // deno-lint-ignore no-explicit-any
  const rows: any[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const d = await ytGet(token, "https://www.googleapis.com/youtube/v3/videos", { part: "snippet,statistics,contentDetails", id: ids.slice(i, i + 50).join(",") });
    for (const it of d.items ?? []) {
      const m = String(it.contentDetails?.duration ?? "").match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
      const sec = m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
      rows.push({ id: it.id, title: it.snippet?.title, description: String(it.snippet?.description ?? "").slice(0, 300), published: it.snippet?.publishedAt, sec, views: Number(it.statistics?.viewCount ?? 0), likes: Number(it.statistics?.likeCount ?? 0), comments: Number(it.statistics?.commentCount ?? 0) });
    }
  }
  rows.sort((a, b) => b.views - a.views);
  await sb.from("channels").update({ yt_top: { at: new Date().toISOString(), total: rows.length, videos: rows.slice(0, 40) } }).eq("id", chId);
  await log(job, `Vídeos del canal en YouTube: ${rows.length} (el más visto: «${rows[0]?.title ?? "-"}», ${rows[0]?.views ?? 0} visitas)`);
}
// ---------- Voces: buscar en la biblioteca de ElevenLabs y elegir de oído ----------
// voice_search guarda en channels.voice_options las voces nativas del idioma del canal (con su muestra); voice_pick la añade a la cuenta y la pone en el canal
async function stepVoiceSearch(job: Job) {
  const { data: ch } = await sb.from("channels").select("id,language").eq("id", job.channel_id).single();
  if (!ch) return;
  const gender = job.payload?.gender === "male" ? "male" : "female";
  const lang = ch.language ?? "es";
  // deno-lint-ignore no-explicit-any
  const found: any[] = [];
  for (const extra of [{ use_cases: "narrative_story" }, { use_cases: "social_media" }, {}] as Record<string, string>[]) {
    const q = new URLSearchParams({ page_size: "30", gender, language: lang, sort: "usage_character_count_1y", ...extra, ...(job.payload?.search ? { search: String(job.payload.search) } : {}) });
    const r = await fetch(`https://api.elevenlabs.io/v1/shared-voices?${q}`, { headers: { "xi-api-key": key("ELEVENLABS_API_KEY") } });
    if (!r.ok) throw new Error(`ElevenLabs voces ${r.status}: ${(await r.text()).slice(0, 200)}`);
    for (const v of (await r.json()).voices ?? []) if (v.preview_url && !found.some((x) => x.voice_id === v.voice_id)) found.push(v);
    if (found.length >= 24) break;
  }
  const voices = found.slice(0, 12).map((v) => ({ voice_id: v.voice_id, owner: v.public_owner_id, name: v.name, accent: v.accent, age: v.age, gender: v.gender, use_case: v.use_case, description: String(v.description ?? "").slice(0, 200), preview_url: v.preview_url, locale: v.locale, usage: v.usage_character_count_1y }));
  await sb.from("channels").update({ voice_options: { at: new Date().toISOString(), gender, voices } }).eq("id", ch.id);
  await log(job, `Voces encontradas: ${voices.length} (${gender === "female" ? "chica" : "chico"}, ${LANG_NAME[lang] ?? lang})`);
}
async function stepVoicePick(job: Job) {
  const p = job.payload ?? {};
  // Voz diseñada para el canal: se guarda en la cuenta de ElevenLabs y pasa a ser la voz del canal
  if (p.generated_voice_id) {
    const r = await fetch("https://api.elevenlabs.io/v1/text-to-voice", { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ voice_name: String(p.name ?? "Voz del canal").slice(0, 60), voice_description: String(p.description ?? "").slice(0, 500), generated_voice_id: p.generated_voice_id }) });
    let t = await r.text();
    let vid: string | undefined; try { vid = JSON.parse(t).voice_id; } catch (_) { /* sin id */ }
    if (!r.ok || !vid) {
      // Endpoint anterior de ElevenLabs
      const r2 = await fetch("https://api.elevenlabs.io/v1/text-to-voice/create-voice-from-preview", { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ voice_name: String(p.name ?? "Voz del canal").slice(0, 60), voice_description: String(p.description ?? "").slice(0, 500), generated_voice_id: p.generated_voice_id }) });
      t = await r2.text(); try { vid = JSON.parse(t).voice_id; } catch (_) { /* sin id */ }
      if (!r2.ok || !vid) throw new UserError(`ElevenLabs no pudo guardar la voz (${r2.status}): ${t.slice(0, 200)}`);
    }
    await sb.from("channels").update({ voice_id: vid, voice_provider: "elevenlabs" }).eq("id", job.channel_id);
    await log(job, `Voz propia del canal: «${p.name}»`);
    return;
  }
  if (!p.voice_id) throw new UserError("Falta la voz");
  let id = String(p.voice_id);
  if (p.owner) {
    const r = await fetch(`https://api.elevenlabs.io/v1/voices/add/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.voice_id)}`, { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ new_name: String(p.name ?? "Voz").slice(0, 40) }) });
    const t = await r.text();
    // Si ya estaba añadida, ElevenLabs avisa: se usa igual
    if (r.ok) { try { id = JSON.parse(t).voice_id ?? id; } catch (_) { /* id original */ } }
    else if (!/already|exists/i.test(t)) throw new UserError(`No se pudo añadir la voz a tu cuenta de ElevenLabs (${r.status}): ${t.slice(0, 160)}`);
  }
  await sb.from("channels").update({ voice_id: id, voice_provider: "elevenlabs" }).eq("id", job.channel_id);
  await log(job, `Voz del canal cambiada a «${p.name ?? id}»`);
}
// ======================================================================================================
// Títulos y descripciones con datos reales de YouTube
// packaging_study: busca los Shorts/vídeos del nicho con más visitas (últimos 4 meses), y Sonnet saca las fórmulas que funcionan → channels.packaging
// packageVideo: con ese estudio escribe 10 títulos candidatos, elige el mejor y redacta la descripción (se usa al escribir el guion y en «repackage»)
// ======================================================================================================
const PACK_STUDY_TOOL = { name: "estudio_titulos", description: "Estudio de títulos y descripciones que funcionan", input_schema: { type: "object", required: ["title_rules", "title_formulas", "description_rules", "description_template", "hashtags", "avoid", "best_examples", "summary"], properties: {
  summary: { type: "string", description: "3-4 frases en español con las conclusiones clave" },
  title_rules: { type: "array", items: { type: "string" }, description: "Reglas concretas y medibles (longitud, mayúsculas, emojis, pregunta o afirmación, números, palabras que enganchan)" },
  title_formulas: { type: "array", items: { type: "object", required: ["formula", "example"], properties: { formula: { type: "string" }, example: { type: "string", description: "Ejemplo REAL de la muestra" }, views: { type: "number" } } } },
  description_rules: { type: "array", items: { type: "string" } },
  description_template: { type: "string", description: "Plantilla de descripción con huecos entre <>" },
  hashtags: { type: "array", items: { type: "string" }, description: "Hashtags que más usan los vídeos con éxito, sin #" },
  avoid: { type: "array", items: { type: "string" }, description: "Lo que usan los vídeos que NO funcionan o que suena a spam" },
  best_examples: { type: "array", items: { type: "object", required: ["title", "why"], properties: { title: { type: "string" }, views: { type: "number" }, why: { type: "string" } } } },
} } };
async function stepPackagingStudy(job: Job) {
  if (!KEYS["YOUTUBE_API_KEY"]) throw new UserError("Falta YOUTUBE_API_KEY en Ajustes");
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch) return;
  const lang = ch.language ?? "es";
  const short = (ch.formats?.length ? ch.formats : [ch.format]).includes("short");
  // Búsquedas que haría el público (Haiku)
  const q = await claudeTool(MODEL_CHEAP, "Propones búsquedas de YouTube. Respondes con la herramienta.", `Canal: ${ch.name}\nNicho: ${ch.niche}\nTemas: ${String(ch.topics ?? "").slice(0, 600)}\nIdioma: ${LANG_NAME[lang] ?? lang}\n\nDame 7 búsquedas cortas (1-4 palabras), variadas, que harían los espectadores de este tipo de vídeos en YouTube, en su idioma (p. ej. «curiosidades», «datos curiosos», «sabías que», «curiosidades de animales»).`, { name: "busquedas", description: "Búsquedas", input_schema: { type: "object", required: ["queries"], properties: { queries: { type: "array", items: { type: "string" }, maxItems: 8 } } } }, 600);
  const queries: string[] = (q.input?.queries ?? []).map((x: unknown) => String(x)).slice(0, 7);
  const after = new Date(Date.now() - 120 * 864e5).toISOString();
  const ids = new Set<string>();
  for (const query of queries) {
    try {
      const r = await yt("search", { part: "id", q: query, type: "video", order: "viewCount", publishedAfter: after, maxResults: "30", relevanceLanguage: lang, videoDuration: short ? "short" : "medium" });
      // deno-lint-ignore no-explicit-any
      for (const i of r.items ?? []) if ((i as any).id?.videoId) ids.add((i as any).id.videoId);
    } catch (_) { /* una búsqueda fallida no para el estudio */ }
  }
  // deno-lint-ignore no-explicit-any
  const vids: any[] = [];
  const all = [...ids];
  for (let i = 0; i < all.length; i += 50) {
    const v = await yt("videos", { part: "snippet,statistics", id: all.slice(i, i + 50).join(",") });
    vids.push(...(v.items ?? []));
  }
  // deno-lint-ignore no-explicit-any
  const good = vids.filter((i: any) => langOk(i.snippet, lang)).map((i: any) => ({ id: i.id, title: String(i.snippet.title), channel: i.snippet.channelTitle, views: Number(i.statistics?.viewCount ?? 0), likes: Number(i.statistics?.likeCount ?? 0), desc: String(i.snippet.description ?? "").slice(0, 400), tags: (i.snippet.tags ?? []).slice(0, 8) }))
    .sort((a, b) => b.views - a.views);
  if (good.length < 10) throw new UserError(`Pocos vídeos para estudiar (${good.length}). Revisa el nicho del canal.`);
  const top = good.slice(0, 45), low = good.slice(-15);
  const fmt = (x: typeof good[number]) => `- ${x.views.toLocaleString("es-ES")} visitas · «${x.title}» · descripción: ${x.desc.replace(/\s+/g, " ").slice(0, 220) || "(vacía)"}`;
  const r = await claudeTool(MODEL_FAST, `Eres experto en empaquetado de YouTube (títulos y descripciones) para ${short ? "Shorts" : "vídeos"} en ${LANG_NAME[lang] ?? lang}. Analizas datos reales y sacas reglas concretas, no opiniones genéricas.`,
    `Canal: ${ch.name} (${ch.niche}).\n\nLOS ${top.length} VÍDEOS CON MÁS VISITAS de los últimos 4 meses en las búsquedas del nicho:\n${top.map(fmt).join("\n")}\n\nLOS MENOS VISTOS de la misma muestra (para contrastar):\n${low.map(fmt).join("\n")}\n\nSaca qué tienen en común los títulos y descripciones que más funcionan frente a los que menos, y entrégalo con la herramienta. Los ejemplos tienen que ser títulos reales de la lista.`,
    PACK_STUDY_TOOL, 6000);
  const packaging = { at: new Date().toISOString(), queries, sample: top.slice(0, 30).map((x) => ({ title: x.title, views: x.views, channel: x.channel, url: `https://youtu.be/${x.id}` })), ...r.input };
  await sb.from("channels").update({ packaging }).eq("id", ch.id);
  await log(job, `Estudio de títulos de ${ch.name}: ${good.length} vídeos analizados (el más visto: «${top[0].title}», ${top[0].views.toLocaleString("es-ES")} visitas)`);
}
const PACK_TOOL = { name: "empaquetado", description: "Título y descripción finales", input_schema: { type: "object", required: ["candidates", "title", "description", "tags"], properties: {
  candidates: { type: "array", items: { type: "object", required: ["title", "score"], properties: { title: { type: "string" }, score: { type: "number", description: "0-10: probabilidad de clic según el estudio" } } }, description: "10 títulos candidatos distintos" },
  title: { type: "string", description: "El mejor título" },
  description: { type: "string", description: "Descripción final" },
  tags: { type: "array", items: { type: "string" }, maxItems: 15 },
} } };
// deno-lint-ignore no-explicit-any
async function packageVideo(ch: any, s: any, v: any) {
  const P = ch.packaging;
  if (!P?.title_rules) return null;
  // deno-lint-ignore no-explicit-any
  const narr = (s.scenes ?? []).map((x: any) => x.narration ?? (x.shots ?? []).map((y: any) => y.line).join(" ")).join(" ").replace(/\[[^\]]*\]/g, "").slice(0, 3000);
  // deno-lint-ignore no-explicit-any
  const src = (s.sources ?? []).map((x: any) => `${x.title}: ${x.url}`).join("\n");
  const guideTitles = String(ch.style_guide ?? "").split("\n").filter((l) => /t[íi]tulo|emoji|hashtag|descripci/i.test(l)).slice(0, 14).join("\n");
  const { data: prev } = await sb.from("videos").select("title").eq("channel_id", ch.id).not("title", "is", null).neq("id", v.id).order("created_at", { ascending: false }).limit(12);
  // Lo que manda: títulos de ESTE canal con sus visitas reales (los que despegaron y los que se quedaron en el suelo)
  let own = "";
  try {
    const { data: pub } = await sb.from("videos").select("title,stats,format").eq("channel_id", ch.id).not("youtube_video_id", "is", null).lte("published_at", new Date(Date.now() - 36 * 3600e3).toISOString()).order("published_at", { ascending: false }).limit(40);
    const rows = (pub ?? []).filter((x) => (x.format ?? ch.format) === (v.format ?? ch.format) && Number(x.stats?.views) > 0).map((x) => ({ t: String(x.title), n: Number(x.stats.views) })).sort((a, b) => b.n - a.n);
    if (rows.length >= 6) own = `\n\nTÍTULOS DE ESTE MISMO CANAL CON SUS VISITAS REALES (esto MANDA sobre el estudio del nicho: imita lo que tienen los de arriba y evita lo que tienen los de abajo):\nDespegaron:\n${rows.slice(0, 6).map((x) => `- «${x.t}» — ${x.n.toLocaleString("es-ES")} visitas`).join("\n")}\nSe quedaron en el suelo:\n${rows.slice(-5).map((x) => `- «${x.t}» — ${x.n.toLocaleString("es-ES")} visitas`).join("\n")}`;
  } catch (_) { /* sin datos */ }
  const r = await claudeTool(MODEL_FAST, `Eres el mejor especialista en títulos y descripciones de YouTube ${ch.format === "short" ? "Shorts" : ""} en ${LANG_NAME[ch.language ?? "es"] ?? ch.language}. Te basas en el estudio real del nicho y en la guía del canal (la guía manda si hay conflicto). Nada de clickbait falso: el título promete lo que el vídeo cuenta. No inventas datos que no estén en el guion.`,
    `${playbookBlock(ch)}(Si algo de lo anterior choca con el estudio, mandan las REGLAS FIJAS DEL DUEÑO.)\n\nESTUDIO REAL DEL NICHO (${new Date(P.at).toLocaleDateString("es-ES")}):\n${P.summary}\nReglas de título:\n- ${(P.title_rules ?? []).join("\n- ")}${own}\nFórmulas que funcionan:\n${(P.title_formulas ?? []).map((f: { formula: string; example: string; views?: number }) => `- ${f.formula} (ej.: «${f.example}»${f.views ? `, ${f.views.toLocaleString("es-ES")} visitas` : ""})`).join("\n")}\nEvitar:\n- ${(P.avoid ?? []).join("\n- ")}\nTítulos reales con más visitas:\n${(P.sample ?? []).slice(0, 15).map((x: { title: string; views: number }) => `- «${x.title}» (${x.views.toLocaleString("es-ES")})`).join("\n")}\n\nReglas de descripción:\n- ${(P.description_rules ?? []).join("\n- ")}\nPlantilla: ${P.description_template}\nHashtags frecuentes: ${(P.hashtags ?? []).map((h: string) => `#${h}`).join(" ")}\n\n${guideTitles ? `GUÍA DEL CANAL (títulos, emojis, hashtags):\n${guideTitles}\n\n` : ""}Títulos recientes del canal (no repitas su estructura más de una vez seguida):\n${(prev ?? []).map((x) => `- ${x.title}`).join("\n") || "-"}\n\nVÍDEO:\nTema: ${v.idea_title ?? s.title}\n${(v.idea_stories ?? []).length ? `Curiosidades: ${(v.idea_stories ?? []).map((x: { title: string }) => x.title).join(" · ")}\n` : ""}Guion: ${narr}\nFuentes:\n${src || "-"}\n\nEscribe 10 títulos candidatos distintos (aplica las fórmulas, varía la estructura), puntúalos, elige el mejor y redacta la descripción siguiendo la plantilla (incluye las fuentes al final si las hay). Etiquetas: 8-15.`,
    PACK_TOOL, 3000);
  // Los candidatos llegan como objetos { title, score }: aquí se pasan a texto (antes salía «[object Object]»)
  const cands: string[] = (r.input?.candidates ?? []).map((x: unknown) => String(typeof x === "string" ? x : (x as { title?: string })?.title ?? "").trim()).filter(Boolean);
  let t = String(r.input?.title ?? "").trim();
  // Canales que lo piden (p. ej. Frente insólito): títulos limpios, sin hashtags ni emojis (con ellos se quedaban en el suelo)
  if (P.title_clean) t = t.replace(/\s*#[\p{L}\p{N}_]+/gu, "").replace(/\p{Extended_Pictographic}\uFE0F?/gu, "").replace(/\s{2,}/g, " ").trim();
  if (!t) return null;
  // Canales «5 curiosidades»: el título lleva el 5 (con número, sus títulos funcionan un 60 % mejor)
  if (ch.idea_format === "list5" && P.title_number !== false && !/(^|\D)5(\D|$)|\bcinco\b/i.test(t)) { const alt = cands.find((x: string) => /(^|\D)5(\D|$)|\bcinco\b/i.test(x)); if (alt) t = alt; }
  // Serie con número («… | Animales en guerra #4»): da al espectador un motivo para suscribirse y no perderse el siguiente
  try { t = await withSeries(ch, v, t, String(s.scenes?.map((x: { narration?: string }) => x.narration ?? "").join(" ") ?? "").slice(0, 1200), cands); } catch (e) { if (e instanceof OverBudget) throw e; }
  t = withMust(v, t, cands);
  // Longitud máxima del canal (en el feed de Shorts el título se corta hacia los 40-45 caracteres):
  // si se pasa, otro candidato que quepa; si no, sin la etiqueta de serie (la serie sigue en la lista de reproducción)
  const tmax = Number(P.title_max ?? 0);
  if (tmax && t.length > tmax) {
    const fit = cands.map((x: string) => withMust(v, x.replace(/\s*#[\p{L}\p{N}_]+/gu, "").trim())).find((x: string) => x.length <= tmax);
    t = fit ?? t.split(" | ")[0].trim();
  }
  if (/\[object Object\]/.test(t) || !t.trim()) t = cands.find((x) => !tmax || x.length <= tmax) ?? String(v.idea_title ?? s.title ?? "").trim();
  return { title: t.slice(0, 100), description: String(r.input?.description ?? "").trim(), tags: (r.input?.tags ?? []).map((x: unknown) => String(x)).slice(0, 15), title_candidates: r.input?.candidates ?? [] };
}
// Rehacer título y descripción de un vídeo ya escrito o montado
async function stepRepackage(job: Job) {
  const v = await getVideo(job.video_id);
  if (!v.script) throw new UserError("El vídeo aún no tiene guion");
  if (!v.channel.packaging?.title_rules) {
    await enqueue("packaging_study", { channel_id: v.channel_id });
    await enqueue("repackage", { video_id: v.id, delaySec: 120 });
    return;
  }
  const p = await packageVideo(v.channel, v.script, v);
  if (!p) throw new Error("No salió el título");
  const script = { ...v.script, title: p.title, description: p.description, tags: p.tags, title_candidates: p.title_candidates };
  await sb.from("videos").update({ script, title: p.title, description: p.description, tags: p.tags }).eq("id", v.id);
  await log(job, `Título nuevo: «${p.title}»`);
}
// ---------- Paso: tope diario automático (cada noche a las 00:02) ----------
// Calcula lo que cuesta sacar lo que cada canal tiene que publicar al día (según su calendario), más lo que falta
// para cubrir los huecos de los próximos 2 días que aún no tienen vídeo. Coste por vídeo: lo medido en el canal
// (gasto de los últimos 14 días / vídeos terminados) o, si aún no hay datos, una estimación por tipo.
const UNIT_COST: Record<string, { short: number; long: number }> = { documentary: { short: 0.55, long: 2.5 }, challenges: { short: 0.06, long: 0.3 } };
async function stepBudget(job: Job) {
  const { data: cfgRows } = await sb.from("app_config").select("key,value").in("key", ["budget_auto", "budget_max", "budget_min"]);
  const cfg = Object.fromEntries((cfgRows ?? []).map((r) => [r.key, r.value]));
  if (cfg.budget_auto === "false") return;
  const max = Number(cfg.budget_max ?? 10), min = Number(cfg.budget_min ?? 3);
  const { data: chs } = await sb.from("channels").select("*").eq("status", "active");
  const since = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10);
  const lines: string[] = []; let total = 0;
  for (const ch of chs ?? []) {
    const s = scheduleOf(ch);
    const spd = (s.shorts_per_week ?? 0) / 7, lpd = (s.long_per_week ?? 0) / 7;
    if (!spd && !lpd) continue;
    const base = UNIT_COST[ch.production_type === "challenges" ? "challenges" : "documentary"];
    // Coste real medido del canal (si hay datos suficientes)
    const { data: sp } = await sb.from("spend_daily").select("n").eq("k", `eur:${ch.id}`).gte("day", since);
    const spent = (sp ?? []).reduce((a, r) => a + Number(r.n), 0);
    const { count: made } = await sb.from("videos").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).not("video_url", "is", null).gte("updated_at", since);
    let cs = base.short, cl = base.long;
    if ((made ?? 0) >= 4 && spent > 0) { const avg = spent / (made ?? 1); const k = avg / ((spd * base.short + lpd * base.long) / Math.max(0.01, spd + lpd)); cs = base.short * Math.min(2, Math.max(0.5, k)); cl = base.long * Math.min(2, Math.max(0.5, k)); }
    let need = spd * cs + lpd * cl + 0.15; // 0,15 €: ideas, títulos, estudios
    // Huecos de los próximos 2 días sin vídeo preparado: se recuperan a mitad de ritmo
    const { data: V } = await sb.from("videos").select("format,status,publish_at").eq("channel_id", ch.id).in("status", ["scripting", "script_review", "producing", "final_review", "publishing", "scheduled"]);
    let catchUp = 0;
    for (const f of ["short", "long"]) {
      const slots = slotsFor(ch, f, 2).length;
      const have = (V ?? []).filter((v) => (v.format ?? ch.format) === f && (!v.publish_at || new Date(v.publish_at).getTime() > Date.now())).length;
      catchUp += Math.max(0, slots - have) * (f === "short" ? cs : cl) * 0.5;
    }
    need += catchUp; total += need;
    lines.push(`${ch.name} ${need.toFixed(2)} €`);
  }
  const cap = Math.min(max, Math.max(min, Math.ceil(total * 1.1 * 10) / 10));
  await sb.from("app_config").update({ value: String(cap) }).eq("key", "daily_cap_eur");
  await log(job, `Tope de hoy calculado: ${cap.toFixed(2)} € (${lines.join(" · ")}${total * 1.1 > max ? ` · limitado al máximo de ${max} €` : ""})`);
}
// ---------- Paso: estudio global semanal con búsqueda web (por idioma) ----------
const RESEARCH_TOOL = {
  name: "estudio_calendario", description: "Entrega el estudio de frecuencia y horarios de publicación",
  input_schema: { type: "object", properties: {
    summary: { type: "string", description: "3-5 frases en español con las conclusiones clave para este idioma" },
    peaks: { type: "object", description: "Horas LOCALES del público (0-23) con más actividad, por formato y tipo de día", properties: {
      short: { type: "object", properties: { weekday: { type: "array", items: { type: "integer" } }, weekend: { type: "array", items: { type: "integer" } } } },
      long: { type: "object", properties: { weekday: { type: "array", items: { type: "integer" } }, weekend: { type: "array", items: { type: "integer" } } } } } },
    best_days_long: { type: "array", items: { type: "integer" }, description: "Mejores días para largos (0=domingo … 6=sábado), de mejor a peor" },
    cadence: { type: "object", properties: {
      short: { type: "object", properties: { min: { type: "number" }, ideal: { type: "number" }, max: { type: "number" } } },
      long: { type: "object", properties: { min: { type: "number" }, ideal: { type: "number" }, max: { type: "number" } } } } },
    channels: { type: "array", items: { type: "object", properties: { id: { type: "string" }, short_per_week: { type: "number" }, long_per_week: { type: "number" }, why: { type: "string" } }, required: ["id"] } },
    sources: { type: "array", items: { type: "string" } },
  }, required: ["summary", "peaks", "cadence", "channels"] },
};
async function stepResearch(job: Job) {
  const { data: chs } = await sb.from("channels").select("id,name,niche,language,formats,format,production_type,audience,yt_audience,yt_stats").neq("status", "archived");
  const langs = [...new Set((chs ?? []).map((c) => c.language ?? "es"))];
  const { data: prev } = await sb.from("schedule_research").select("lang,updated_at");
  let done = 0;
  for (const lang of langs) {
    const p = (prev ?? []).find((x) => x.lang === lang);
    if (p && !job.payload?.force && Date.now() - new Date(p.updated_at).getTime() < 6 * 864e5) continue;
    const mine = (chs ?? []).filter((c) => (c.language ?? "es") === lang);
    const aud = audienceOf(mine[0], mine).top.slice(0, 6).map(([c, s]) => `${COUNTRY_ES[c] ?? c} ${Math.round(s * 100)} %`).join(", ");
    const list = mine.map((c) => `- id ${c.id} · «${c.name}» · nicho: ${c.niche ?? "?"} · ${c.production_type === "challenges" ? "retos/acertijos visuales" : "documental faceless con voz"} · formatos: ${(c.formats?.length ? c.formats : [c.format]).join(" y ")} · suscriptores: ${c.yt_stats?.subs ?? "?"}${c.audience ? ` · público objetivo: ${String(c.audience).slice(0, 200)}` : ""}`).join("\n");
    const system = `Eres analista de estrategia de YouTube. Investiga con la búsqueda web estudios y datos recientes (2025-2026) sobre la mejor frecuencia y las mejores horas para publicar Shorts y vídeos largos, para canales en ${LANG_NAME[lang] ?? lang} y para estos nichos. Prioriza datos (estudios de Buffer, Hootsuite, vidIQ, TubeBuddy, Sprout Social, YouTube Creator Insider…) sobre opiniones. Ten en cuenta que los canales son nuevos o pequeños, faceless y producidos con IA, y que el objetivo es crecer y monetizar sin parecer contenido repetitivo. Las horas que des son horas LOCALES del público.`;
    const user = `Idioma: ${LANG_NAME[lang] ?? lang}. Público aproximado: ${aud}.\nCanales:\n${list}\n\nDevuelve con la herramienta: resumen, horas pico locales por formato y tipo de día, mejores días para largos, ritmo semanal (mínimo, ideal y máximo) por formato y, para cada canal (por su id), cuántos Shorts y largos por semana le recomiendas y por qué (una frase).`;
    // deno-lint-ignore no-explicit-any
    const r = await claudeWithTool(MODEL_FAST, system, user, RESEARCH_TOOL as any, 3);
    await sb.from("schedule_research").upsert({ lang, data: { ...r.input, at: new Date().toISOString() }, updated_at: new Date().toISOString() });
    done++;
  }
  for (const [i, c] of (chs ?? []).entries()) {
    await enqueue("advise", { channel_id: c.id, delaySec: 20 + i * 5 });
    await enqueue("packaging_study", { channel_id: c.id, delaySec: 60 + i * 30 });
  }
  await log(job, done ? `Estudio global de horarios actualizado (${done} idioma${done > 1 ? "s" : ""})` : "Estudio global de horarios: al día");
}

// ---------- Paso: calendario recomendado de un canal (sin IA, se recalcula cada día) ----------
// La conexión de YouTube es anterior al permiso de listas: se avisa (una vez al día) en vez de reintentar
// deno-lint-ignore no-explicit-any
async function playlistScopeMissing(job: Job, ch: any) {
  const { count } = await sb.from("activity").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).ilike("message", "Listas de reproducción: falta permiso%").gte("created_at", new Date(Date.now() - 864e5).toISOString());
  if (!count) await log(job, `Listas de reproducción: falta permiso. Pulsa «Reconectar YouTube» en la ficha de «${ch.name}» y acepta el permiso para gestionar el canal.`, "warn");
}

// ---------- Paso: vigilancia (cada hora): vídeos parados y aprobaciones pendientes ----------
async function stepWatchdog(_job: Job) {
  if (!KEYS["RESEND_API_KEY"] || !KEYS["ALERT_EMAIL"]) return;
  // Vídeos que no avanzan desde hace más de 6 h sin una espera explicada (presupuesto, cuota, saldo)
  const { data: stuck } = await sb.from("videos").select("id,title,idea_title,status,stage,updated_at,channel:channels(name)").in("status", ["scripting", "producing", "publishing"]).lt("updated_at", new Date(Date.now() - 6 * 3600e3).toISOString()).limit(20);
  const real = (stuck ?? []).filter((v) => !/esperando|en pausa|volviendo/i.test(String(v.stage ?? "")));
  for (const v of real.slice(0, 5)) await notify(`parado:${v.id}`, `⏸️ Vídeo parado: ${String(v.title ?? v.idea_title ?? "").slice(0, 60)}`, `<p>El vídeo <b>${esc2(v.title ?? v.idea_title)}</b> (${esc2((v.channel as { name?: string } | null)?.name)}) lleva más de 6 horas sin avanzar en «${esc2(v.stage ?? v.status)}».</p><p>Ábrelo en la app y pulsa «Reintentar», o dímelo y lo miro.</p>`, 24);
  // Resumen diario de lo que espera tu aprobación desde hace más de 12 h
  const { data: wait } = await sb.from("videos").select("title,idea_title,status,channel:channels(name)").in("status", ["script_review", "final_review"]).lt("updated_at", new Date(Date.now() - 12 * 3600e3).toISOString()).limit(50);
  const mine = (wait ?? []).filter((v) => v.status === "final_review" || v.status === "script_review");
  if (mine.length) await notify("pendientes", `📋 ${mine.length} vídeo${mine.length > 1 ? "s" : ""} esperando tu aprobación`, `<p>Estos vídeos llevan más de 12 horas esperándote:</p><ul>${mine.slice(0, 15).map((v) => `<li>${esc2(v.title ?? v.idea_title)} · <i>${esc2((v.channel as { name?: string } | null)?.name)}</i> (${v.status === "final_review" ? "vídeo" : "guion"})</li>`).join("")}</ul>`, 20);
}
// ---------- Paso: listas de reproducción por serie (quien llega al canal ve más vídeos seguidos) ----------
// Usa la cuota sobrante del día (cada alta cuesta 50 unidades): las subidas de vídeos siempre van primero
async function stepPlaylists(job: Job) {
  if (!job.channel_id) {
    const { data: chs } = await sb.from("channels").select("id,schedule").neq("status", "archived");
    for (const c of chs ?? []) if ((c.schedule?.series ?? []).length) await enqueue("playlists", { channel_id: c.id });
    return;
  }
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch || !(ch.schedule?.series ?? []).length) return;
  const token = await ytAccess(ch.id); if (!token) return;
  const { data: vids } = await sb.from("videos").select("id,title,auto,script,youtube_video_id,status").eq("channel_id", ch.id).not("youtube_video_id", "is", null).in("status", ["published", "scheduled"]).order("published_at").limit(200);
  // Vídeos ya publicados sin serie (de antes de las series): se clasifican sin tocar su título en YouTube
  for (const v of (vids ?? []).filter((x) => !x.auto?.series).slice(0, 15)) {
    try { await withSeries(ch, v, String(v.title ?? ""), (v.script?.scenes ?? []).map((x: { narration?: string }) => x.narration ?? "").join(" ").slice(0, 1200)); } catch (e) { if (e instanceof OverBudget) throw e; }
  }
  const { data: fresh } = await sb.from("videos").select("id,auto,youtube_video_id").eq("channel_id", ch.id).not("youtube_video_id", "is", null).in("status", ["published", "scheduled"]).order("published_at").limit(200);
  const pending = (fresh ?? []).filter((x) => x.auto?.series?.name && !x.auto?.playlisted);
  const lists: Record<string, string> = { ...(ch.yt_playlists ?? {}) };
  let added = 0, made = 0;
  const pp = ch.yt_project && String(ch.yt_project) !== "1" ? String(ch.yt_project) : null;
  for (const v of pending) {
    const name = String(v.auto.series.name);
    if (!lists[name]) {
      if (!(await sb.rpc("yt_quota_take", { p_units: 50, p_project: pp })).data) break;
      const r = await fetch("https://www.googleapis.com/youtube/v3/playlists?part=snippet,status", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ snippet: { title: name, description: `${name}: todos los vídeos de la serie en «${ch.name}», del primero al último.`, defaultLanguage: ch.language ?? "es" }, status: { privacyStatus: "public" } }) });
      if (!r.ok) { await sb.rpc("yt_quota_take", { p_units: -50, p_project: pp }); const t = await r.text(); if (r.status === 403 && /insufficient|scope/i.test(t)) return playlistScopeMissing(job, ch); throw new Error(`YouTube (lista) ${r.status}: ${t.slice(0, 200)}`); }
      lists[name] = (await r.json()).id; made++;
      await sb.from("channels").update({ yt_playlists: lists }).eq("id", ch.id);
    }
    if (!(await sb.rpc("yt_quota_take", { p_units: 50, p_project: pp })).data) break;
    const r = await fetch("https://www.googleapis.com/youtube/v3/playlistItems?part=snippet", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ snippet: { playlistId: lists[name], resourceId: { kind: "youtube#video", videoId: v.youtube_video_id } } }) });
    if (!r.ok && r.status !== 409) { await sb.rpc("yt_quota_take", { p_units: -50, p_project: pp }); const t = await r.text(); if (r.status === 403 && /insufficient|scope/i.test(t)) return playlistScopeMissing(job, ch); throw new Error(`YouTube (añadir a lista) ${r.status}: ${t.slice(0, 200)}`); }
    await sb.from("videos").update({ auto: { ...(v.auto ?? {}), playlisted: lists[name] } }).eq("id", v.id);
    added++;
  }
  if (added || made) await log(job, `Listas de reproducción: ${added} vídeos añadidos${made ? `, ${made} listas nuevas` : ""}${pending.length > added ? ` (quedan ${pending.length - added} para cuando haya cuota)` : ""}`);
}

// ---------- Paso: secuelas (un Short que dobla las visitas normales del canal tiene segunda parte enseguida) ----------
const SEQUEL_TOOL = { name: "secuela", description: "Segunda parte de un Short que ha funcionado", input_schema: { type: "object", required: ["title", "angle", "hook", "wiki_title"], properties: {
  title: { type: "string", description: "Idea de la segunda parte (sin emojis)" },
  angle: { type: "string", description: "Qué cuenta, con datos NUEVOS que no salen en la primera parte" },
  hook: { type: "string", description: "Primera frase: engancha a quien vio la primera parte y también a quien no" },
  wiki_title: { type: "string", description: "Artículo de Wikipedia (es o en) que documenta los datos nuevos" } } } };
async function stepSequels(job: Job) {
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch || ch.production_type === "challenges" || ch.autopilot === "manual") return;
  // Visitas a las 48 h de los últimos 20 Shorts publicados (la referencia del canal)
  const { data: vids } = await sb.from("videos").select("id,title,idea_title,idea_angle,idea_evidence,idea_kind,script,stats,published_at,auto,parent_id").eq("channel_id", ch.id).eq("format", "short").not("youtube_video_id", "is", null).lte("published_at", new Date(Date.now() - 48 * 3600e3).toISOString()).order("published_at", { ascending: false }).limit(20);
  const at48 = (v: { stats?: { history?: { d: string; views: number }[] }; published_at: string }) => {
    const h = v.stats?.history ?? []; const p = new Date(String(v.published_at).slice(0, 10)).getTime();
    return h.find((x) => (new Date(x.d).getTime() - p) / 864e5 >= 2)?.views ?? null;
  };
  const vals = (vids ?? []).map((v) => at48(v)).filter((x): x is number => x != null).sort((a, b) => a - b);
  if (vals.length < 3) return;
  const median = vals[Math.floor(vals.length / 2)];
  // Una secuela al día como mucho; hasta la parte 3 de una misma serie
  const { count: today } = await sb.from("videos").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).eq("idea_kind", "sequel").gte("created_at", new Date(Date.now() - 864e5).toISOString());
  if ((today ?? 0) > 0) return;
  const hit = (vids ?? []).filter((v) => !v.auto?.sequel && (v.auto?.part ?? 1) < 3 && Date.now() - new Date(v.published_at).getTime() < 8 * 864e5)
    // Destaca: 1,6 veces lo normal a las 48 h, o el doble contando lo que sigue creciendo después (segundo empujón de YouTube)
    .map((v) => ({ v, n: at48(v) ?? 0, now: Number(v.stats?.views ?? 0) })).filter((x) => x.n >= 1500 && (x.n >= median * 1.6 || x.now >= median * 2)).sort((a, b) => b.now - a.now)[0];
  if (!hit) return;
  const v = hit.v; const part = Number(v.auto?.part ?? 1) + 1;
  const told = (v.script?.scenes ?? []).map((s: { narration?: string }) => s.narration ?? "").join(" ").slice(0, 2500);
  const r = await claudeTool(MODEL_FAST, `Eres el editor de «${ch.name}». Un Short ha funcionado mucho mejor de lo normal y preparas su parte ${part}: mismo tema y mismo estilo, pero solo con datos NUEVOS, reales y comprobables (nada de repetir lo que ya se contó).`,
    `${playbookBlock(ch)}SHORT ORIGINAL: «${v.title}» (${hit.n} visitas a las 48 h; lo normal en el canal es ${median})\nLO QUE YA SE CONTÓ:\n${told}`, SEQUEL_TOOL, 1500);
  const o = r.input ?? {};
  if (!o.title || !o.wiki_title) return;
  const wiki = clean(o.wiki_title);
  const { data: nv, error } = await sb.from("videos").insert({
    channel_id: ch.id, format: "short", status: "scripting", priority: 8, idea_kind: "sequel", parent_id: v.id,
    idea_title: `${clean(o.title)} (parte ${part})`, idea_hook: clean(o.hook),
    idea_angle: `SECUELA (parte ${part}) de «${v.title}», que funcionó mucho mejor de lo normal en el canal. ${clean(o.angle)} Al final, invita a seguir el canal para la parte ${part + 1}. NO repitas nada de esto: ${told.slice(0, 900)}`,
    idea_reason: `«${v.title}» hizo ${hit.n} visitas a las 48 h (lo normal: ${median})`,
    idea_evidence: [{ title: wiki, url: `https://es.wikipedia.org/wiki/${encodeURIComponent(wiki.replace(/ /g, "_"))}` }],
    auto: { part, sequel_of: v.id },
  }).select("id").single();
  if (error) throw new Error(error.message);
  await sb.from("videos").update({ auto: { ...(v.auto ?? {}), sequel: nv.id } }).eq("id", v.id);
  await enqueue("script", { video_id: nv.id });
  await log({ ...job, video_id: nv.id }, `Secuela en marcha: «${v.title}» hizo ${hit.n} visitas a las 48 h y lleva ${hit.now} (lo normal en el canal: ${median}), así que tendrá parte ${part}`);
}

// ---------- Paso: comentarios (lee los nuevos, prepara la respuesta y convierte las preguntas buenas en vídeos) ----------
const COMMENTS_TOOL = { name: "comentarios", description: "Qué hacer con cada comentario nuevo", input_schema: { type: "object", required: ["items"], properties: {
  items: { type: "array", items: { type: "object", required: ["id", "action"], properties: {
    id: { type: "string" },
    action: { type: "string", enum: ["reply", "hide", "skip"], description: "reply: merece respuesta (casi todos los que tienen texto); hide: insulto, spam o enlace sospechoso; skip: no hay nada que contestar" },
    reply: { type: "string", description: "Respuesta lista para publicar como el canal: en el idioma del comentario, cercana y breve (máx. 280 caracteres), 1-2 emojis como mucho, y cuando encaje termina con una pregunta para seguir la conversación. Si preguntan algo, contéstalo con datos reales y comprobables; si no lo sabes seguro, no lo inventes." } } } },
  idea: { type: "object", description: "SOLO si un comentario pregunta o pide algo que da para un Short NUEVO, bueno y que no esté ya en la lista de vídeos del canal. Como mucho una.", required: ["comment_id", "title", "angle", "hook", "wiki_title"], properties: {
    comment_id: { type: "string" },
    title: { type: "string", description: "Idea del vídeo, sin emojis" },
    angle: { type: "string", description: "Qué se contará (datos nuevos, no repetir el vídeo original)" },
    hook: { type: "string", description: "Primera frase del vídeo" },
    wiki_title: { type: "string", description: "Título EXACTO del artículo de Wikipedia (español o inglés) que lo documenta" } } } } } };
async function stepComments(job: Job) {
  if (!job.channel_id) {
    const { data: chs } = await sb.from("channels").select("id,youtube_channel_id").neq("status", "archived");
    for (const c of chs ?? []) if (c.youtube_channel_id) await enqueue("comments", { channel_id: c.id });
    return;
  }
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch?.youtube_channel_id || !KEYS["YOUTUBE_API_KEY"]) return;
  if (!(await sb.rpc("yt_quota_take", { p_units: 1 })).data) return;
  const d = await yt("commentThreads", { part: "snippet,replies", allThreadsRelatedToChannelId: ch.youtube_channel_id, maxResults: "100", order: "time", textFormat: "plainText" });
  // deno-lint-ignore no-explicit-any
  const threads = (d.items ?? []).map((t: any) => {
    const s = t.snippet?.topLevelComment?.snippet ?? {};
    // deno-lint-ignore no-explicit-any
    const replies = (t.replies?.comments ?? []).map((r: any) => r.snippet ?? {});
    return { id: String(t.id), video: String(s.videoId ?? ""), author: String(s.authorDisplayName ?? ""), text: String(s.textDisplay ?? "").slice(0, 1500), likes: Number(s.likeCount ?? 0), at: String(s.publishedAt ?? ""),
      mine: s.authorChannelId?.value === ch.youtube_channel_id,
      // deno-lint-ignore no-explicit-any
      answered: replies.some((r: any) => r.authorChannelId?.value === ch.youtube_channel_id),
      // deno-lint-ignore no-explicit-any
      thread: replies.map((r: any) => `${r.authorDisplayName}: ${String(r.textDisplay ?? "").slice(0, 300)}`) };
  }).filter((t: { video: string }) => t.video);
  if (!threads.length) return;
  // Los que ya contestaste en YouTube salen solos de la lista
  const answered = threads.filter((t: { answered: boolean }) => t.answered).map((t: { id: string }) => t.id);
  if (answered.length) await sb.from("yt_comments").update({ status: "done", updated_at: new Date().toISOString() }).in("id", answered).in("status", ["new", "pending"]);
  // Los que se quedaron a medias (status «new», p. ej. sin presupuesto) se vuelven a preparar
  const { data: known } = await sb.from("yt_comments").select("id,status").in("id", threads.map((t: { id: string }) => t.id));
  const seen = new Set((known ?? []).filter((k) => k.status !== "new").map((k) => k.id));
  const since = Date.now() - 14 * 864e5;
  const fresh = threads.filter((t: { id: string; mine: boolean; answered: boolean; at: string }) => !seen.has(t.id) && !t.mine && !t.answered && new Date(t.at).getTime() >= since).slice(0, 40);
  if (!fresh.length) return;
  // Título de cada vídeo (primero los de la base; si falta alguno, a YouTube)
  const vidIds = [...new Set(fresh.map((t: { video: string }) => t.video))] as string[];
  const { data: ours } = await sb.from("videos").select("id,title,youtube_video_id,script").in("youtube_video_id", vidIds);
  const titles = new Map((ours ?? []).map((v) => [v.youtube_video_id, String(v.title ?? "")]));
  const missing = vidIds.filter((v) => !titles.get(v));
  if (missing.length && (await sb.rpc("yt_quota_take", { p_units: 1 })).data) {
    try { const vd = await yt("videos", { part: "snippet", id: missing.slice(0, 50).join(",") }); for (const it of vd.items ?? []) titles.set(it.id, String(it.snippet?.title ?? "")); } catch (_) { /* sin título */ }
  }
  await sb.from("yt_comments").upsert(fresh.map((t: { id: string; video: string; author: string; text: string; likes: number; at: string }) => ({ id: t.id, channel_id: ch.id, youtube_video_id: t.video, video_title: titles.get(t.video) ?? null, author: t.author, text: t.text, likes: t.likes, published_at: t.at || null })));
  // Lo que cuenta cada vídeo, para que la respuesta no contradiga el vídeo
  const told = new Map((ours ?? []).map((v) => [v.youtube_video_id, (v.script?.scenes ?? []).map((s: { narration?: string }) => s.narration ?? "").join(" ").slice(0, 700)]));
  const { data: mineV } = await sb.from("videos").select("idea_title,title").eq("channel_id", ch.id).order("created_at", { ascending: false }).limit(150);
  const list = (mineV ?? []).map((v) => v.title || v.idea_title).filter(Boolean).slice(0, 150).join(" · ");
  const canIdea = ch.production_type !== "challenges" && ch.autopilot !== "manual";
  const body = vidIds.map((vid) => {
    const cs = fresh.filter((t: { video: string }) => t.video === vid);
    return `VÍDEO «${titles.get(vid) ?? vid}»${told.get(vid) ? `\nLo que cuenta: ${told.get(vid)}` : ""}\n${cs.map((t: { id: string; author: string; text: string; likes: number; thread: string[] }) => `- [${t.id}] ${t.author} (${t.likes} likes): ${t.text}${t.thread.length ? `\n    respuestas: ${t.thread.join(" | ")}` : ""}`).join("\n")}`;
  }).join("\n\n");
  const r = await claudeTool(MODEL_CHEAP, `Llevas la comunidad del canal de YouTube «${ch.name}» (${ch.niche ?? ""}). Para cada comentario nuevo decides si contestar y escribes la respuesta tal cual se publicará como el canal. Contestar bien hace que la gente vuelva y se suscriba: sé cercano, agradecido y concreto; nada de respuestas genéricas ni de pedir la suscripción en cada respuesta. Nunca inventes datos.${canIdea ? " Además, si alguien pregunta o pide algo que daría para un Short nuevo, propón esa idea (máximo una)." : ""}`,
    `${playbookBlock(ch)}${canIdea ? `VÍDEOS QUE YA TIENE EL CANAL (no repitas): ${list}\n\n` : ""}COMENTARIOS NUEVOS:\n${body}`, COMMENTS_TOOL, 6000);
  const o = r.input ?? {};
  const now = new Date().toISOString();
  let nReply = 0, nHide = 0;
  for (const it of (o.items ?? []) as { id: string; action: string; reply?: string }[]) {
    if (!fresh.some((t: { id: string }) => t.id === it.id)) continue;
    const st = it.action === "reply" && it.reply ? "pending" : it.action === "hide" ? "hide" : "ignored";
    if (st === "pending") nReply++; if (st === "hide") nHide++;
    await sb.from("yt_comments").update({ status: st, suggested_reply: st === "pending" ? clean(it.reply) : null, updated_at: now }).eq("id", it.id);
  }
  await sb.from("yt_comments").update({ status: "ignored", updated_at: now }).in("id", fresh.map((t: { id: string }) => t.id)).eq("status", "new");
  let ideaTxt = "";
  const idea = o.idea;
  if (canIdea && idea?.title && idea?.wiki_title && fresh.some((t: { id: string }) => t.id === idea.comment_id)) {
    // Una idea de comentarios al día por canal como mucho
    const { count } = await sb.from("videos").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).eq("idea_kind", "comment").gte("created_at", new Date(Date.now() - 864e5).toISOString());
    if ((count ?? 0) === 0) {
      const c = fresh.find((t: { id: string }) => t.id === idea.comment_id);
      const parent = (ours ?? []).find((v) => v.youtube_video_id === c.video);
      const wiki = clean(idea.wiki_title);
      const { data: nv, error } = await sb.from("videos").insert({
        channel_id: ch.id, format: "short", status: "scripting", priority: 7, idea_kind: "comment", parent_id: parent?.id ?? null,
        idea_title: clean(idea.title), idea_hook: clean(idea.hook),
        idea_angle: `Lo ha pedido el público en los comentarios de «${titles.get(c.video) ?? ""}»: «${c.text.slice(0, 300)}». ${clean(idea.angle)} Al final, menciona que la idea salió de un comentario e invita a dejar la próxima pregunta.`,
        idea_reason: `Pregunta de ${c.author} en los comentarios`,
        idea_evidence: [{ title: wiki, url: `https://es.wikipedia.org/wiki/${encodeURIComponent(wiki.replace(/ /g, "_"))}` }],
      }).select("id").single();
      if (!error && nv) {
        await sb.from("yt_comments").update({ idea: clean(idea.title), idea_video_id: nv.id }).eq("id", c.id);
        await enqueue("script", { video_id: nv.id });
        ideaTxt = ` Idea nueva sacada de un comentario: «${clean(idea.title)}».`;
      }
    }
  }
  await log(job, `Comentarios: ${fresh.length} nuevos, ${nReply} con respuesta preparada${nHide ? `, ${nHide} para ocultar` : ""}.${ideaTxt}`);
}

// ---------- Paso: recopilación (junta Shorts ya publicados en un vídeo largo: suma horas de visualización casi gratis) ----------
const COMPILE_TOOL = { name: "recopilacion", description: "Recopilación de Shorts del canal en un vídeo largo", input_schema: { type: "object", required: ["title", "description", "thumbnail_text", "thumbnail_concept", "clips"], properties: {
  title: { type: "string", description: "Título del vídeo largo (máx. 90 caracteres, sin hashtags): promete el tema y la duración, p. ej. «20 curiosidades de animales que no sabías (recopilación)»" },
  description: { type: "string", description: "2-3 frases para la descripción, sin capítulos (se añaden solos) ni hashtags" },
  tags: { type: "array", items: { type: "string" }, maxItems: 12 },
  thumbnail_text: { type: "string", description: "2-4 palabras grandes para la miniatura" },
  thumbnail_concept: { type: "string", description: "Escena de la miniatura en inglés: sujeto principal con emoción clara, ambiente acogedor" },
  clips: { type: "array", minItems: 4, items: { type: "object", required: ["video_id", "label"], properties: {
    video_id: { type: "string" },
    label: { type: "string", description: "Título corto del capítulo (máx. 45 caracteres, sin emojis ni hashtags)" } } } } } } };
async function stepCompile(job: Job) {
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch) return;
  // Shorts ya públicos y con el vídeo guardado (los que aún no han salido se reservan para su estreno)
  const { data: vids } = await sb.from("videos").select("id,title,duration_sec,stats,video_url,script,published_at,tags").eq("channel_id", ch.id).eq("format", "short").not("youtube_video_id", "is", null).not("video_url", "is", null).lte("published_at", new Date().toISOString()).order("published_at", { ascending: false }).limit(200);
  const pool = (vids ?? []).filter((v) => Number(v.duration_sec ?? 0) > 10);
  if (pool.length < 4) throw new UserError("Hacen falta al menos 4 Shorts publicados para una recopilación");
  const theme = String(job.payload?.theme ?? "").trim();
  // «dormir»: recopilación tranquila para ponerla de fondo o para dormir (la gente la deja puesta mucho rato)
  const sleep = job.payload?.mode === "dormir";
  const list = pool.map((v) => `- [${v.id}] «${v.title}» · ${Math.round(Number(v.duration_sec))} s · ${v.stats?.views ?? 0} visitas · ${String(v.script?.scenes?.[0]?.narration ?? "").slice(0, 120)}`).join("\n");
  const r = await claudeTool(MODEL_FAST, `Montas recopilaciones para el canal de YouTube «${ch.name}» (${ch.niche ?? ""}, en ${ch.language}). Una recopilación junta Shorts ya publicados en un vídeo horizontal largo para ver de seguido (la gente la pone de fondo o para relajarse). Elige Shorts de un mismo tema${theme ? ` (tema pedido: ${theme})` : ""} para que el vídeo tenga sentido, empieza por el que más visitas tiene (engancha al principio) y alterna los fuertes para que nadie se vaya.${sleep ? " Esta es la versión «para dormir»: usa TODOS los Shorts que encajen (cuanto más larga, mejor), y título y descripción tranquilos del tipo «X curiosidades para dormir y aprender» o «Curiosidades para dormir: …»; la miniatura, un ambiente nocturno y acogedor." : ""} Usa solo los Shorts de la lista y como mucho uno de cada; no inventes datos en el título ni en la descripción.`,
    `${playbookBlock(ch)}SHORTS DISPONIBLES:\n${list}`, COMPILE_TOOL, 3000);
  const o = r.input ?? {};
  const byId = new Map(pool.map((v) => [v.id, v]));
  const seen = new Set<string>();
  const clips = ((o.clips ?? []) as { video_id: string; label: string }[]).filter((c) => byId.has(c.video_id) && !seen.has(c.video_id) && seen.add(c.video_id)).map((c) => ({ v: byId.get(c.video_id)!, label: clean(c.label).replace(/#\S+/g, "").trim().slice(0, 60) }));
  if (clips.length < 4) throw new UserError("La IA no eligió suficientes Shorts para la recopilación");
  // Capítulos con tiempos (YouTube los muestra si empiezan en 0:00 y hay al menos 3)
  let t = 0; const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const chapters = clips.map((c) => { const line = `${mmss(t)} ${c.label}`; t += Number(c.v.duration_sec); return line; }).join("\n");
  const total = t;
  // Se estrena el próximo sábado (o domingo) por la mañana, que es cuando más se ven los vídeos largos
  const now = new Date(); const base = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Madrid" }));
  let pub: Date | null = null;
  for (let i = 2; i < 10 && !pub; i++) { const d = new Date(Date.UTC(base.getFullYear(), base.getMonth(), base.getDate() + i)); if ([0, 6].includes(d.getUTCDay())) pub = madridToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 11, 0); }
  const tags = [...new Set([...(o.tags ?? []), ...clips.flatMap((c) => c.v.tags ?? [])].map((x: string) => String(x).trim()).filter(Boolean))].slice(0, 25);
  const { data: nv, error } = await sb.from("videos").insert({
    channel_id: ch.id, format: "long", status: "producing", stage: "Preparando la recopilación", progress: 80, idea_kind: "compile",
    idea_title: clean(o.title), title: clean(o.title).slice(0, 100), idea_reason: `Recopilación de ${clips.length} Shorts ya publicados (${Math.round(total / 60)} min)`,
    description: `${clean(o.description)}\n\nCapítulos:\n${chapters}`.slice(0, 4900), tags, ai_disclosure: true, publish_at: pub?.toISOString() ?? null,
    script: { scenes: [], thumbnail_text: clean(o.thumbnail_text), thumbnail_concepts: [clean(o.thumbnail_concept)] },
    auto: { compile: { clips: clips.map((c) => ({ video_id: c.v.id, label: c.label, url: c.v.video_url })) } },
  }).select("id").single();
  if (error || !nv) throw new Error(error?.message ?? "No se pudo crear la recopilación");
  await enqueue("render", { video_id: nv.id });
  await enqueue("thumbs", { video_id: nv.id });
  await log({ ...job, video_id: nv.id }, `Recopilación en marcha: «${clean(o.title)}» con ${clips.length} Shorts (${Math.round(total / 60)} min)`);
}

// ---------- Paso: cambiar la fecha de un vídeo programado (también en YouTube si ya está subido) ----------
// Cambiar el título de un vídeo ya subido (prueba: a un Short atascado en el feed se le da un título más general).
// Se lee el snippet actual y se reenvía entero con el título nuevo; el título anterior queda en auto.retitles
// Prueba de voces: el mismo texto con varias voces y motores (Fish Audio y ElevenLabs en sus modos) para escucharlas y comparar coste
// Estado real en YouTube de unos vídeos (por si un Short se queda sin visitas): privacidad, restricciones de edad o país,
// «para niños», licencia y estadísticas. Payload: { video_ids: [ids de la tabla videos] }. Resultado en payload.result y en activity.
async function stepYtCheck(job: Job) {
  const ids = (job.payload?.video_ids ?? []) as string[];
  const { data: vids } = await sb.from("videos").select("id,title,channel_id,youtube_video_id").in("id", ids);
  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  for (const v of vids ?? []) {
    if (!v.youtube_video_id) { out.push({ id: v.id, title: v.title, error: "sin youtube_video_id" }); continue; }
    const token = await ytAccess(v.channel_id);
    if (!token) { out.push({ id: v.id, title: v.title, error: "canal sin conectar" }); continue; }
    const r = await ytGet(token, "https://www.googleapis.com/youtube/v3/videos", { part: "status,contentDetails,statistics,snippet", id: v.youtube_video_id });
    const it = r?.items?.[0];
    out.push(it ? { id: v.id, title: v.title, yt: v.youtube_video_id, privacy: it.status?.privacyStatus, upload: it.status?.uploadStatus, rejection: it.status?.rejectionReason ?? null, failure: it.status?.failureReason ?? null,
      made_for_kids: it.status?.madeForKids, self_kids: it.status?.selfDeclaredMadeForKids, license: it.status?.license, embeddable: it.status?.embeddable, public_stats: it.status?.publicStatsViewable,
      age: it.contentDetails?.contentRating?.ytRating ?? null, region: it.contentDetails?.regionRestriction ?? null, duration: it.contentDetails?.duration, definition: it.contentDetails?.definition,
      licensed: it.contentDetails?.licensedContent, views: it.statistics?.viewCount, published: it.snippet?.publishedAt, category: it.snippet?.categoryId, lang: it.snippet?.defaultAudioLanguage ?? null }
      : { id: v.id, title: v.title, yt: v.youtube_video_id, error: "YouTube no devuelve el vídeo (borrado o privado de otra cuenta)" });
  }
  await sb.from("jobs").update({ payload: { ...(job.payload ?? {}), result: out } }).eq("id", job.id);
  await log(job, `Estado en YouTube: ${out.map((o) => `«${String(o.title).slice(0, 30)}» ${o.error ?? `${o.privacy}/${o.upload}${o.rejection ? ` rechazo ${o.rejection}` : ""}${o.age ? ` edad ${o.age}` : ""}${o.made_for_kids ? " niños" : ""}${o.region ? " restricción país" : ""} · ${o.views} visitas`}`).join(" · ")}`.slice(0, 1800));
}

async function stepVoiceTest(job: Job) {
  const p = job.payload ?? {};
  const text = String(p.text ?? "").trim();
  if (!text) throw new UserError("Falta el texto");
  const lang = String(p.lang ?? "en");
  const out: string[] = []; const errs: string[] = [];
  const name = String(p.name ?? "voces");
  // Fish Audio: las mejores voces del idioma (o las indicadas)
  if (KEYS["FISH_AUDIO_API_KEY"] && p.fish !== false) {
    let voices: { id: string; title: string }[] = (p.fish_voices ?? []).map((id: string) => ({ id, title: id }));
    if (!voices.length) { try { voices = await fishVoices(lang, Number(p.fish_n ?? 3)); } catch (e) { errs.push(`fish lista: ${(e as Error).message}`); } }
    for (const vo of voices) {
      try { const b = await fishTts(text, vo.id, FISH_MODEL); out.push(`FISH «${vo.title}»: ${await upload(`voicetests/${name}_fish_${vo.id}.mp3`, b, "audio/mpeg")}`); } catch (e) { errs.push(`fish ${vo.title}: ${(e as Error).message}`.slice(0, 160)); }
    }
  } else errs.push("Falta FISH_AUDIO_API_KEY");
  // Voz propia (Modal): una variante por voz de referencia (o la voz por defecto del modelo)
  for (const mv of (p.modal ?? []) as { ref_url?: string; ref_start?: number; label?: string; exaggeration?: number; cfg_weight?: number }[]) {
    try { const t = await modalTts(text, lang, mv); out.push(`PROPIA «${mv.label ?? "por defecto"}» (${t.duration}s, ${t.words.length} palabras con tiempo): ${await upload(`voicetests/${name}_propia_${(mv.label ?? "def").replace(/\W+/g, "_")}.mp3`, t.bytes, "audio/mpeg")}`); } catch (e) { errs.push(`propia ${mv.label ?? ""}: ${(e as Error).message}`.slice(0, 200)); }
  }
  // ElevenLabs: modelos indicados (por defecto, el actual v3 y el económico flash)
  for (const ev of (p.eleven === false ? [] : p.eleven ?? [{ voice: "JBFqnCBsd6RMkjVDRZzb", model: "eleven_v3" }, { voice: "JBFqnCBsd6RMkjVDRZzb", model: "eleven_flash_v2_5" }]) as { voice: string; model: string; label?: string }[]) {
    try {
      const factor = /flash|turbo/.test(ev.model) ? 0.5 : 1;
      await reserve("tts_chars", Math.ceil(text.length * factor));
      const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${ev.voice}?output_format=mp3_44100_128`, { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ text, model_id: ev.model, ...(ev.model === "eleven_v3" ? {} : { language_code: lang }) }) });
      if (!r.ok) { await unreserve("tts_chars", Math.ceil(text.length * factor)); throw new Error(`${r.status} ${(await r.text()).slice(0, 120)}`); }
      const b = new Uint8Array(await r.arrayBuffer());
      out.push(`ELEVEN ${ev.label ?? ev.voice} ${ev.model}: ${await upload(`voicetests/${name}_eleven_${ev.voice}_${ev.model}.mp3`, b, "audio/mpeg")}`);
    } catch (e) { errs.push(`eleven ${ev.model}: ${(e as Error).message}`.slice(0, 160)); }
  }
  await log(job, `Prueba de voces «${name}» (${text.length} caracteres): ${out.join(" || ")}${errs.length ? ` · fallos: ${errs.join(" | ")}` : ""}`);
}
async function stepRetitle(job: Job) {
  const v = await getVideo(job.video_id);
  const title = String(job.payload?.title ?? "").trim().slice(0, 100);
  if (!title) throw new UserError("Falta el título nuevo");
  if (!v.youtube_video_id) { await sb.from("videos").update({ title }).eq("id", v.id); return; }
  const token = await ytAccess(v.channel_id);
  if (!token) throw new UserError("Conecta el canal de YouTube para cambiar el título");
  await sb.rpc("yt_quota_take", { p_units: 51 });
  const quota = (e: unknown) => { if (/quota/i.test(String((e as Error)?.message ?? e))) throw new QuotaWait("youtube"); throw e; };
  const cur = await ytGet(token, "https://www.googleapis.com/youtube/v3/videos", { part: "snippet", id: v.youtube_video_id }).catch(quota);
  const sn = cur.items?.[0]?.snippet;
  if (!sn) throw new UserError("No se encuentra el vídeo en YouTube");
  const snippet = { title, description: sn.description ?? "", categoryId: sn.categoryId ?? "27", tags: sn.tags ?? [], defaultLanguage: sn.defaultLanguage, defaultAudioLanguage: sn.defaultAudioLanguage };
  const r = await fetch("https://www.googleapis.com/youtube/v3/videos?part=snippet", { method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ id: v.youtube_video_id, snippet }) });
  if (!r.ok) { const t = await r.text(); if (/quota/i.test(t)) throw new QuotaWait("youtube"); throw new Error(`YouTube ${r.status}: ${t.slice(0, 300)}`); }
  const hist = [...(v.auto?.retitles ?? []), { from: v.title, to: title, at: new Date().toISOString(), views: Number(v.stats?.views ?? 0), why: job.payload?.why ?? null }];
  await sb.from("videos").update({ title, auto: { ...(v.auto ?? {}), retitles: hist } }).eq("id", v.id);
  await log(job, `Título cambiado en YouTube: «${v.title}» → «${title}»`);
}
async function stepReschedule(job: Job) {
  // Si después se pidió otra fecha para el mismo vídeo, manda la última
  const { count: newer } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("step", "reschedule").eq("video_id", job.video_id).eq("status", "queued").gt("id", job.id);
  if ((newer ?? 0) > 0) return;
  const v = await getVideo(job.video_id);
  const at = new Date(String(job.payload?.publish_at ?? ""));
  if (isNaN(at.getTime())) throw new UserError("Fecha no válida");
  if (at.getTime() < Date.now() + 15 * 60000) throw new UserError("La nueva fecha tiene que ser al menos 15 minutos en el futuro");
  // Aún no está en YouTube: basta con cambiar la fecha aquí (se subirá programado para la nueva)
  if (!v.youtube_video_id) {
    await sb.from("videos").update({ publish_at: at.toISOString() }).eq("id", v.id);
    await log(job, `Nueva fecha para «${v.title}»: ${at.toLocaleString("es-ES", { timeZone: "Europe/Madrid" })}`);
    return;
  }
  // Subido a mano por el dueño: la fecha de YouTube la cambia él en Studio; aquí solo se reserva el hueco
  if (v.auto?.manual_upload) { await sb.from("videos").update({ publish_at: at.toISOString(), published_at: at.toISOString() }).eq("id", v.id); return; }
  if (v.status === "published" || (v.publish_at && new Date(v.publish_at).getTime() < Date.now())) throw new UserError("Este vídeo ya es público: no se puede cambiar su fecha");
  const token = await ytAccess(v.channel_id);
  if (!token) throw new UserError("Conecta el canal de YouTube para cambiar la fecha");
  // Cuesta solo 51 unidades: se intenta aunque nuestra cuenta interna diga que el día está lleno (las subidas reservan de más);
  // si YouTube de verdad no tiene cuota, se reintenta cuando se renueve
  await sb.rpc("yt_quota_take", { p_units: 51 });
  const quota = (e: unknown) => { if (/quota/i.test(String((e as Error)?.message ?? e))) throw new QuotaWait("youtube"); throw e; };
  // Se lee el estado actual y se reenvía entero con la nueva fecha (si faltara algún campo, YouTube lo pondría por defecto)
  const cur = await ytGet(token, "https://www.googleapis.com/youtube/v3/videos", { part: "status", id: v.youtube_video_id }).catch(quota);
  const st = cur.items?.[0]?.status;
  if (!st) throw new UserError("No se encuentra el vídeo en YouTube");
  if (st.privacyStatus !== "private") throw new UserError("Este vídeo ya es público en YouTube: no se puede cambiar su fecha");
  const status = { privacyStatus: "private", publishAt: at.toISOString(), selfDeclaredMadeForKids: st.selfDeclaredMadeForKids ?? false, license: st.license, embeddable: st.embeddable, publicStatsViewable: st.publicStatsViewable, ...(st.containsSyntheticMedia != null ? { containsSyntheticMedia: st.containsSyntheticMedia } : {}) };
  const r = await fetch("https://www.googleapis.com/youtube/v3/videos?part=status", { method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ id: v.youtube_video_id, status }) });
  if (!r.ok) { const t = (await r.text()).slice(0, 200); if (/quota/i.test(t)) throw new QuotaWait("youtube"); throw new Error(`YouTube (cambiar fecha) ${r.status}: ${t}`); }
  await sb.from("videos").update({ publish_at: at.toISOString() }).eq("id", v.id);
  await log(job, `Fecha cambiada en YouTube: «${v.title}» saldrá el ${at.toLocaleString("es-ES", { timeZone: "Europe/Madrid", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}`);
}

// ---------- Paso: revisar las imágenes ANTES de montar (cada plano tiene que mostrar lo que dice la voz) ----------
// Lo que no encaja (otro país, otra época, logos ajenos, gente actual en una historia antigua…) se rehace con una imagen IA hecha para esa frase.
const VCHECK_TOOL = { name: "revisar_imagenes", description: "Qué imágenes no corresponden con la voz", input_schema: { type: "object", required: ["bad"], properties: {
  bad: { type: "array", items: { type: "object", required: ["id", "why", "prompt"], properties: {
    id: { type: "string" },
    why: { type: "string", description: "Por qué no encaja, en pocas palabras" },
    prompt: { type: "string", description: "Prompt en inglés para una imagen nueva que muestre EXACTAMENTE lo que dice la voz (lugar, época, personas, objetos), realista y documental, sin texto" },
    query: { type: "string", description: "Búsqueda corta en inglés (2-5 palabras) para encontrar un vídeo o foto REAL de bancos de imágenes que muestre exactamente eso (especie, lugar, objeto)" } } } } } } };
async function stepVisualCheck(job: Job) {
  const v = await getVideo(job.video_id);
  const ch = v.channel;
  const round = Number(v.auto?.vcheck ?? 0);
  const goRender = () => enqueue("render", { video_id: v.id });
  if (round >= 2 || v.engine === "challenges" || v.derived === "dub") return goRender();
  // Si ya hay otra revisión de este vídeo en marcha o recién hecha, esta sobra (evita revisar y rehacer dos veces)
  // Solo sobra si hay OTRA revisión de este vídeo en marcha o en cola (antes también contaban las ya hechas: tras rehacer imágenes,
  // la segunda revisión se saltaba y el vídeo se quedaba parado al 80 % sin pasar al montaje). Las vueltas las limita auto.vcheck.
  const { count: dup } = await sb.from("jobs").select("id", { count: "exact", head: true }).eq("step", "visual_check").eq("video_id", v.id).neq("id", job.id).in("status", ["running", "queued"]);
  if ((dup ?? 0) > 0) return;
  const { data: scenes } = await sb.from("scenes").select("id,n,shots").eq("video_id", v.id).order("n");
  // Miniatura sin recortar (resize=contain) que se descarga aquí y se manda en base64: con enlaces, la IA a veces recibía otra imagen
  const thumb = (u: string) => u.includes("/storage/v1/object/public/") ? u.replace("/storage/v1/object/public/", "/storage/v1/render/image/public/").replace(/\?.*$/, "") + "?width=384&height=384&resize=contain&quality=60" : u;
  // deno-lint-ignore no-explicit-any
  const items: { id: string; line: string; url: string; sc: any; i: number; b64?: string; mt?: string }[] = [];
  for (const sc of scenes ?? []) (sc.shots ?? []).forEach((sh: { media_url?: string; media_kind?: string; visual_type?: string; line?: string; vfix?: number }, i: number) => {
    // Solo fotos de archivo y de bancos de imágenes: las de IA salen de un prompt hecho para esa frase y casi nunca fallan
    if (!sh.media_url || sh.media_kind !== "image" || ["reframe", "ai"].includes(String(sh.visual_type)) || (sh.vfix ?? 0) >= 1) return;
    items.push({ id: `${sc.n}.${i}`, line: String(sh.line ?? ""), url: thumb(sh.media_url), sc, i });
  });
  for (const it of items.slice(0, 30)) {
    try { const r = await fetch(it.url); if (r.ok) { it.mt = (r.headers.get("content-type") ?? "image/jpeg").split(";")[0]; if (!/^image\/(jpeg|png|webp|gif)$/.test(it.mt)) it.mt = "image/jpeg"; it.b64 = encodeBase64(new Uint8Array(await r.arrayBuffer())); } } catch (_) { /* sin miniatura: no se revisa */ }
  }
  const ok = items.slice(0, 30).filter((x) => x.b64);
  if (!ok.length) return goRender();
  await sb.from("videos").update({ stage: "Revisando que cada imagen encaje con la voz", progress: 78 }).eq("id", v.id);
  let bad: { id: string; why: string; prompt: string; query?: string }[] = [];
  // Por tandas de 8: con muchas imágenes en un solo mensaje la IA confunde cuál es cuál
  for (let k = 0; k < ok.length; k += 8) {
    const part = ok.slice(k, k + 8);
    // deno-lint-ignore no-explicit-any
    const content: any[] = [{ type: "text", text: `Vídeo «${v.title ?? v.idea_title}» del canal «${ch.name}» (${ch.niche}). Para cada plano verás lo que dice la voz y, justo después, LA IMAGEN de ese plano. Describe mentalmente cada imagen antes de juzgarla. Marca SOLO las que un espectador vería claramente como incorrectas: otro país, otra época, otro animal u objeto, personas actuales en una historia antigua, escudos, carteles, logos o textos que no tienen nada que ver, o algo sin relación con la frase. Una imagen genérica pero coherente (p. ej. un barco de la época cuando se habla de un barco) está bien.` }];
    for (const it of part) content.push({ type: "text", text: `[${it.id}] voz: «${it.line.slice(0, 200)}»` }, { type: "image", source: { type: "base64", media_type: it.mt, data: it.b64 } });
    content.push({ type: "text", text: "Llama a revisar_imagenes con las que no encajan (lista vacía si todas están bien)." });
    try {
      const r = await claudeTool(MODEL_FAST, "Revisas el montaje de vídeos documentales: compruebas que cada imagen corresponde con lo que dice la voz en ese momento. Eres riguroso con la época, el lugar y los objetos, pero no inventas: si una imagen encaja, no la marques.", content, VCHECK_TOOL, 2000);
      await bumpUsage(v.id, usageOf(r));
      const got = (Array.isArray(r.input?.bad) ? r.input.bad : []).filter((b: { id: string }) => part.some((x) => x.id === String(b.id)));
      // Si marca casi toda la tanda, lo más probable es que haya fallado la revisión, no las imágenes
      if (got.length > Math.max(2, Math.ceil(part.length * 0.6))) { await log(job, `Revisión de imágenes poco fiable en una tanda (marcaba ${got.length} de ${part.length}); se ignora`, "warn"); continue; }
      bad.push(...got);
    } catch (e) {
      if (e instanceof OverBudget) throw e;
      await log(job, `No se pudo revisar una tanda de imágenes (${(e as Error).message})`, "warn");
    }
  }
  const realFirst = !!ch.real_first || /contenido real|material aut[eé]ntico|im[aá]genes reales/i.test(String(ch.tone ?? "") + String(ch.style_guide ?? ""));
  const byId = new Map(items.map((x) => [x.id, x]));
  const touched = new Map<string, { id: string; shots: unknown[] }>();
  let n = 0;
  // Como mucho 4 imágenes rehechas por vídeo (cada una cuesta)
  for (const b of bad.slice(0, 4)) {
    const it = byId.get(String(b.id)); if (!it || !b.prompt) continue;
    const entry = touched.get(it.sc.id) ?? { id: it.sc.id, shots: [...(it.sc.shots ?? [])] };
    // deno-lint-ignore no-explicit-any
    const sh: any = entry.shots[it.i];
    // Canales que piden material real (p. ej. 5 curiosidades): se busca otro vídeo o foto real; si no, una imagen IA hecha para esa frase
    entry.shots[it.i] = realFirst && b.query
      ? { ...sh, visual_type: "stock_video", stock_query: clean(b.query), archive_query: null, visual_prompt: clean(b.prompt), media_url: null, media_kind: null, credit: null, gen: null, vfix: (sh.vfix ?? 0) + 1, vfix_why: clean(b.why) }
      : { ...sh, visual_type: "ai", visual_prompt: clean(b.prompt), archive_query: null, stock_query: null, media_url: null, media_kind: null, credit: null, gen: null, vfix: (sh.vfix ?? 0) + 1, vfix_why: clean(b.why) };
    // Los acercamientos que dependían de esa imagen se recalculan
    // deno-lint-ignore no-explicit-any
    for (let k = it.i + 1; k < entry.shots.length && (entry.shots[k] as any).visual_type === "reframe"; k++) entry.shots[k] = { ...(entry.shots[k] as object), media_url: null };
    touched.set(it.sc.id, entry); n++;
  }
  await sb.from("videos").update({ auto: { ...(v.auto ?? {}), vcheck: round + 1 } }).eq("id", v.id);
  if (!n) { await log(job, `Imágenes revisadas: las ${items.length} encajan con la voz`); return goRender(); }
  for (const e of touched.values()) await sb.from("scenes").update({ shots: e.shots, media_url: null, media_kind: null }).eq("id", e.id);
  await log(job, `Imágenes revisadas: ${n} de ${items.length} no encajaban con la voz y se rehacen (${bad.slice(0, 3).map((b) => b.why).join("; ")})`, "warn");
  await sb.from("videos").update({ stage: "Rehaciendo las imágenes que no encajaban", progress: 60 }).eq("id", v.id);
  await enqueue("visuals", { video_id: v.id });
}

// ---------- Paso: diseñar voces propias del canal (ElevenLabs Voice Design) ----------
// payload: { voices: [{ name, description }], text } → muestras guardadas en channels.voice_options.designed para elegir
async function stepVoiceDesign(job: Job) {
  const { data: ch } = await sb.from("channels").select("id,name,voice_options").eq("id", job.channel_id).single();
  if (!ch) return;
  const text = String(job.payload?.text ?? "").slice(0, 900);
  const wanted = (job.payload?.voices ?? []) as { name: string; description: string }[];
  if (text.length < 100 || !wanted.length) throw new UserError("Faltan las descripciones o el texto de muestra (mínimo 100 caracteres)");
  const designed: { name: string; description: string; generated_voice_id: string; url: string }[] = [];
  for (const [i, w] of wanted.entries()) {
    let r = await fetch("https://api.elevenlabs.io/v1/text-to-voice/design", { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ voice_description: w.description, text, model_id: "eleven_multilingual_ttv_v2", auto_generate_text: false }) });
    if (r.status === 404 || r.status === 422) r = await fetch("https://api.elevenlabs.io/v1/text-to-voice/create-previews", { method: "POST", headers: { "xi-api-key": key("ELEVENLABS_API_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ voice_description: w.description, text }) });
    if (!r.ok) throw new Error(`ElevenLabs (diseño de voz) ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = await r.json();
    const pv = (d.previews ?? [])[0];
    if (!pv?.audio_base_64 || !pv.generated_voice_id) continue;
    const url = await upload(`voices/${ch.id}/design_${Date.now()}_${i}.mp3`, b64ToBytes(pv.audio_base_64), "audio/mpeg");
    designed.push({ name: w.name, description: w.description, generated_voice_id: pv.generated_voice_id, url });
  }
  await sb.from("channels").update({ voice_options: { ...(ch.voice_options ?? {}), designed, designed_at: new Date().toISOString() } }).eq("id", ch.id);
  await log(job, `Voces propias diseñadas para «${ch.name}»: ${designed.map((x) => x.name).join(", ")}`);
}

// ======================================================================================================
// Explorar: analiza canales de otros (como vidIQ / Social Blade), busca canales en auge en cualquier idioma
// y propone cómo adaptarlos al español. Usa la API pública de YouTube (clave YOUTUBE_RESEARCH_API_KEY si existe,
// para no gastar la cuota de las subidas; si no, la normal con un límite diario).
// ======================================================================================================
async function ytx(path: string, params: Record<string, string>, units: number) {
  const own = KEYS["YOUTUBE_RESEARCH_API_KEY"];
  if (!own && !(await sb.rpc("yt_quota_take", { p_units: units })).data) throw new UserError("Hoy no queda cuota de YouTube para explorar (se usa para las subidas). Añade una clave propia de investigación en Ajustes (YOUTUBE_RESEARCH_API_KEY) o prueba mañana.");
  const u = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("key", own || KEYS["YOUTUBE_API_KEY"]);
  const r = await fetch(u);
  if (!r.ok) { const t = (await r.text()).slice(0, 200); if (/quota/i.test(t)) throw new UserError("YouTube no tiene más cuota hoy para explorar."); throw new Error(`YouTube ${r.status}: ${t}`); }
  return r.json();
}
const isoSecs = (x: string) => { const m = String(x ?? "").match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/); if (!m) return 0; const [d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0)); return d * 86400 + h * 3600 + mi * 60 + s; };
// RPM orientativo (€ por 1.000 visitas) de vídeos largos según el idioma del público; los Shorts pagan mucho menos
const RPM_LONG: Record<string, [number, number]> = { en: [3, 8], de: [3, 6], fr: [2, 5], ja: [2, 5], ko: [2, 4], es: [1, 3], pt: [0.8, 2], it: [1.5, 4], zh: [1, 3], ru: [0.3, 1], hi: [0.2, 0.8], ar: [0.5, 2], id: [0.3, 1], tr: [0.3, 1] };
const RPM_SHORT: [number, number] = [0.03, 0.1];
// deno-lint-ignore no-explicit-any
async function analyzeExt(channelId: string, opts: { watched?: boolean } = {}): Promise<any> {
  const c = (await ytx("channels", { part: "snippet,statistics,contentDetails", id: channelId }, 1)).items?.[0];
  if (!c) throw new UserError("No encuentro ese canal en YouTube");
  const uploads = c.contentDetails?.relatedPlaylists?.uploads;
  // deno-lint-ignore no-explicit-any
  let vids: any[] = [];
  if (uploads) {
    const pl = await ytx("playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: "50" }, 1);
    const ids = (pl.items ?? []).map((i: { contentDetails: { videoId: string } }) => i.contentDetails.videoId);
    if (ids.length) vids = (await ytx("videos", { part: "snippet,statistics,contentDetails", id: ids.join(",") }, 1)).items ?? [];
  }
  const now = Date.now();
  const V = vids.map((it) => {
    const age = Math.max(0.5, (now - new Date(it.snippet?.publishedAt).getTime()) / 864e5);
    const views = Number(it.statistics?.viewCount ?? 0), dur = isoSecs(it.contentDetails?.duration);
    return { id: it.id, title: String(it.snippet?.title ?? ""), at: it.snippet?.publishedAt, views, likes: Number(it.statistics?.likeCount ?? 0), comments: Number(it.statistics?.commentCount ?? 0), dur, short: dur > 0 && dur <= 180, age: Math.round(age * 10) / 10, vpd: Math.round(views / age), thumb: it.snippet?.thumbnails?.medium?.url ?? it.snippet?.thumbnails?.default?.url ?? null };
  });
  const sorted = [...V].map((v) => v.views).sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  for (const v of V) (v as { x?: number }).x = median ? Math.round((v.views / median) * 10) / 10 : null as unknown as number;
  const last30 = V.filter((v) => v.age <= 30);
  const lang = String(c.snippet?.defaultLanguage ?? vids[0]?.snippet?.defaultAudioLanguage ?? vids[0]?.snippet?.defaultLanguage ?? "").slice(0, 2).toLowerCase() || null;
  // Visitas al mes: con fotos diarias, la diferencia real; si no, lo que han hecho los vídeos de los últimos 30 días (mínimo)
  const { data: snaps } = await sb.from("ext_snapshots").select("day,subs,views").eq("channel_id", channelId).order("day");
  const totalViews = Number(c.statistics?.viewCount ?? 0), subs = Number(c.statistics?.subscriberCount ?? 0);
  let monthViews = last30.reduce((a, v) => a + v.views, 0), monthHow = "vídeos de los últimos 30 días (mínimo)";
  let subsPerDay: number | null = null;
  const first = (snaps ?? []).find((s) => (now - new Date(s.day).getTime()) / 864e5 >= 3);
  if (first) { const days = Math.max(1, (now - new Date(first.day).getTime()) / 864e5); monthViews = Math.round(((totalViews - Number(first.views)) / days) * 30); subsPerDay = Math.round(((subs - Number(first.subs)) / days) * 10) / 10; monthHow = `crecimiento real medido (${Math.round(days)} días)`; }
  const shortShare = V.length ? V.filter((v) => v.short).length / V.length : 0;
  const mvShort = monthViews * shortShare, mvLong = monthViews - mvShort;
  const rl = RPM_LONG[lang ?? ""] ?? [1, 3];
  const revenue = subs >= 1000 ? [Math.round((mvLong * rl[0] + mvShort * RPM_SHORT[0]) / 1000), Math.round((mvLong * rl[1] + mvShort * RPM_SHORT[1]) / 1000)] : [0, 0];
  const span = V.length >= 2 ? Math.max(1, Math.max(...V.map((v) => v.age)) - Math.min(...V.map((v) => v.age))) : 30;
  const data = {
    subs, total_views: totalViews, videos: Number(c.statistics?.videoCount ?? 0), created: c.snippet?.publishedAt, country: c.snippet?.country ?? null, lang,
    description: String(c.snippet?.description ?? "").slice(0, 600),
    per_week: Math.round((V.length / span) * 7 * 10) / 10, short_share: Math.round(shortShare * 100), median_views: median,
    month_views: monthViews, month_how: monthHow, subs_per_day: subsPerDay, revenue_month_eur: revenue, monetizable: subs >= 1000,
    avg_short: Math.round(V.filter((v) => v.short).reduce((a, v) => a + v.views, 0) / Math.max(1, V.filter((v) => v.short).length)),
    avg_long: Math.round(V.filter((v) => !v.short).reduce((a, v) => a + v.views, 0) / Math.max(1, V.filter((v) => !v.short).length)),
    top: [...V].sort((a, b) => b.views - a.views).slice(0, 12), recent: V.slice(0, 15),
  };
  const row = { id: channelId, title: c.snippet?.title ?? null, handle: c.snippet?.customUrl ?? null, thumb: c.snippet?.thumbnails?.default?.url ?? null, country: data.country, lang, yt_created_at: c.snippet?.publishedAt ?? null, data, analyzed_at: new Date().toISOString(), ...(opts.watched != null ? { watched: opts.watched } : {}) };
  await sb.from("ext_channels").upsert(row);
  await sb.from("ext_snapshots").upsert({ channel_id: channelId, day: new Date().toISOString().slice(0, 10), subs, views: totalViews, videos: data.videos });
  return row;
}
async function resolveChannel(q: string): Promise<string> {
  const s = q.trim();
  const uc = s.match(/(UC[\w-]{22})/); if (uc) return uc[1];
  const vid = s.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/);
  if (vid) { const v = (await ytx("videos", { part: "snippet", id: vid[1] }, 1)).items?.[0]; if (v?.snippet?.channelId) return v.snippet.channelId; }
  const h = s.match(/@([\w.\-À-ɏ一-鿿]+)/u)?.[1] ?? (/^[\w.\-]+$/.test(s) ? s : null);
  if (h) { const c = (await ytx("channels", { part: "id", forHandle: `@${h}` }, 1)).items?.[0]; if (c?.id) return c.id; }
  const r = await ytx("search", { part: "snippet", type: "channel", q: s.replace(/https?:\/\/\S+/g, "").trim() || s, maxResults: "1" }, 100);
  const id = r.items?.[0]?.snippet?.channelId ?? r.items?.[0]?.id?.channelId;
  if (!id) throw new UserError("No encuentro ese canal. Pega el enlace del canal (youtube.com/@nombre) o de uno de sus vídeos.");
  return id;
}
async function stepExplore(job: Job) {
  const id = job.payload?.channel_id ? String(job.payload.channel_id) : await resolveChannel(String(job.payload?.q ?? ""));
  const row = await analyzeExt(id, job.payload?.watch ? { watched: true } : {});
  await log(job, `Explorar: analizado «${row.title}» (${row.data.subs} suscriptores)`);
}
// Canales en auge: los vídeos con más visitas del periodo sobre un tema e idioma, agrupados por canal
async function stepExploreSearch(job: Job) {
  const { data: S } = await sb.from("ext_searches").select("*").eq("id", job.payload?.search_id).single();
  if (!S) return;
  try {
    const after = new Date(Date.now() - Number(S.period_days ?? 30) * 864e5).toISOString();
    const params: Record<string, string> = { part: "snippet", type: "video", order: "viewCount", maxResults: "50", publishedAfter: after, q: String(S.q ?? "") };
    if (S.lang) params.relevanceLanguage = S.lang;
    if (S.region) params.regionCode = S.region;
    if (job.payload?.duration) params.videoDuration = String(job.payload.duration);
    const r = await ytx("search", params, 100);
    // Al ordenar por visitas, YouTube mete vídeos virales que no son del tema: solo cuentan los que lo dicen en el título (sin contar hashtags, que el spam rellena)
    const norm = (t: string) => String(t ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const terms = norm(String(S.q ?? "")).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 || /[^\x00-\x7f]/.test(w));
    // deno-lint-ignore no-explicit-any
    const onTopic = (it: any) => !terms.length || terms.some((w) => norm(String(it.snippet?.title ?? "").replace(/#\S+/g, " ")).includes(w));
    const ids = (r.items ?? []).filter(onTopic).map((i: { id: { videoId: string } }) => i.id?.videoId).filter(Boolean);
    const vids = ids.length ? (await ytx("videos", { part: "snippet,statistics,contentDetails", id: ids.join(",") }, 1)).items ?? [] : [];
    // deno-lint-ignore no-explicit-any
    const byCh = new Map<string, any>();
    for (const v of vids) {
      const cid = v.snippet?.channelId; if (!cid || !onTopic(v)) continue;
      const e = byCh.get(cid) ?? { id: cid, title: v.snippet?.channelTitle, views: 0, n: 0, top: null };
      const views = Number(v.statistics?.viewCount ?? 0); e.views += views; e.n++;
      if (!e.top || views > e.top.views) e.top = { id: v.id, title: v.snippet?.title, views, short: isoSecs(v.contentDetails?.duration) <= 180, at: v.snippet?.publishedAt };
      byCh.set(cid, e);
    }
    const cids = [...byCh.keys()].slice(0, 50);
    if (cids.length) {
      const cs = (await ytx("channels", { part: "snippet,statistics", id: cids.join(",") }, 1)).items ?? [];
      for (const c of cs) { const e = byCh.get(c.id); if (!e) continue; e.subs = Number(c.statistics?.subscriberCount ?? 0); e.videos = Number(c.statistics?.videoCount ?? 0); e.created = c.snippet?.publishedAt; e.thumb = c.snippet?.thumbnails?.default?.url ?? null; e.country = c.snippet?.country ?? null; }
    }
    const res = [...byCh.values()].map((e) => ({ ...e, ratio: e.subs ? Math.round((e.top?.views ?? 0) / e.subs * 10) / 10 : null, young: e.created ? (Date.now() - new Date(e.created).getTime()) / 864e5 < 365 : false }))
      // Primero los canales pequeños o nuevos que pegan fuerte (lo replicable), luego el resto
      .sort((a, b) => (Number(b.young) - Number(a.young)) || ((b.ratio ?? 0) - (a.ratio ?? 0)));
    await sb.from("ext_searches").update({ results: res, status: "done" }).eq("id", S.id);
    await log(job, `Explorar: búsqueda «${S.q}» (${S.lang ?? "todos"}) → ${res.length} canales`);
  } catch (e) {
    await sb.from("ext_searches").update({ status: "failed", error: (e as Error).message }).eq("id", S.id);
    if (!(e instanceof UserError)) throw e;
  }
}
const ADAPT_TOOL = { name: "adaptacion", description: "Cómo adaptar el canal al español", input_schema: { type: "object", required: ["resumen", "por_que_funciona", "encaja", "concepto", "ideas"], properties: {
  resumen: { type: "string", description: "Qué hace el canal (2-3 frases, en español)" },
  por_que_funciona: { type: "array", items: { type: "string" }, maxItems: 5 },
  encaja: { type: "string", enum: ["sí", "con cambios", "no"], description: "Si se puede hacer con nuestro sistema (guion IA, voz IA, imágenes de archivo o IA, montaje automático)" },
  motivo_encaje: { type: "string" },
  concepto: { type: "object", properties: { nombre: { type: "string" }, nicho: { type: "string" }, formato: { type: "string" }, diferencia: { type: "string", description: "Qué lo hace propio y no una copia" } } },
  ideas: { type: "array", maxItems: 10, items: { type: "object", required: ["titulo", "angulo"], properties: { titulo: { type: "string" }, angulo: { type: "string" }, basado_en: { type: "string", description: "Vídeo del canal que lo inspira" } } } },
  riesgos: { type: "array", items: { type: "string" }, maxItems: 4 } } } };
async function stepExploreAdapt(job: Job) {
  const { data: E } = await sb.from("ext_channels").select("*").eq("id", job.payload?.channel_id).single();
  if (!E?.data) throw new UserError("Analiza el canal primero");
  const d = E.data;
  const { data: mine } = await sb.from("channels").select("name,niche").neq("status", "archived");
  const r = await claudeTool(MODEL_FAST, "Eres un estratega de YouTube. Analizas canales de cualquier idioma y propones cómo llevar lo que funciona al mercado hispanohablante con un canal faceless producido con IA, sin copiar: mismo tipo de valor, enfoque propio.",
    `CANAL: «${E.title}» (${d.lang ?? "idioma ?"}, ${d.country ?? "país ?"}), ${d.subs} suscriptores, ${d.total_views} visitas, creado ${String(d.created ?? "").slice(0, 10)}, ${d.per_week} vídeos/semana, ${d.short_share} % Shorts.\nDescripción: ${d.description}\nVÍDEOS MÁS VISTOS:\n${(d.top ?? []).map((v: { title: string; views: number; short: boolean; age: number }) => `- ${v.title} — ${v.views} visitas (${v.short ? "Short" : "largo"}, hace ${Math.round(v.age)} días)`).join("\n")}\nÚLTIMOS:\n${(d.recent ?? []).slice(0, 8).map((v: { title: string; views: number }) => `- ${v.title} — ${v.views}`).join("\n")}\n\nNuestros canales actuales: ${(mine ?? []).map((m) => `${m.name} (${m.niche})`).join("; ")}. Si encaja en uno de ellos, dilo en el concepto. Traduce al español los títulos que cites. Llama a adaptacion.`, ADAPT_TOOL, 4000);
  await sb.from("ext_channels").update({ adapt: { ...(r.input ?? {}), at: new Date().toISOString() } }).eq("id", E.id);
  await log(job, `Explorar: propuesta de adaptación al español de «${E.title}»`);
}
// Cada día: foto de los canales que sigues (suscriptores y visitas) para medir su crecimiento real
async function stepExploreRefresh(job: Job) {
  const { data: W } = await sb.from("ext_channels").select("id").eq("watched", true);
  const ids = (W ?? []).map((w) => w.id);
  for (let i = 0; i < ids.length; i += 50) {
    const cs = (await ytx("channels", { part: "statistics", id: ids.slice(i, i + 50).join(",") }, 1)).items ?? [];
    const day = new Date().toISOString().slice(0, 10);
    for (const c of cs) await sb.from("ext_snapshots").upsert({ channel_id: c.id, day, subs: Number(c.statistics?.subscriberCount ?? 0), views: Number(c.statistics?.viewCount ?? 0), videos: Number(c.statistics?.videoCount ?? 0) });
  }
  // Una vez por semana, análisis completo de cada canal seguido (vídeos nuevos y estimaciones)
  if (new Date().getUTCDay() === 1) for (const id of ids) { try { await analyzeExt(id); } catch (_) { /* sigue con el resto */ } }
  if (ids.length) await log(job, `Explorar: actualizados ${ids.length} canales seguidos`);
}

// ---------- Paso semanal: aprender de los canales que más funcionan (los que sigues en Explorar) ----------
// Para cada canal nuestro: reglas concretas de títulos, miniaturas, duración, narración e imágenes sacadas de lo que les funciona
// a los referentes → manual del canal. Y, de paso, ideas de canales nuevos si algo funciona y no encaja en los actuales.
const BENCH_TOOL = { name: "aprendizajes", description: "Lo que copiar de los referentes", input_schema: { type: "object", required: ["rules"], properties: {
  rules: { type: "array", maxItems: 8, items: { type: "object", required: ["area", "rule", "evidence"], properties: {
    area: { type: "string", enum: ["titulos", "miniaturas", "duracion", "narracion", "imagenes", "ritmo", "temas", "formato"] },
    rule: { type: "string", description: "Regla concreta y aplicable por nuestro sistema (guion IA, voz IA, imágenes de archivo o IA)" },
    evidence: { type: "string", description: "Qué vídeo/canal y cifras lo demuestran" } } } } } } };
const NEWCH_TOOL = { name: "canales_nuevos", description: "Ideas de canales nuevos", input_schema: { type: "object", required: ["ideas"], properties: {
  ideas: { type: "array", maxItems: 3, items: { type: "object", required: ["name", "niche", "lang", "format", "why", "how"], properties: {
    name: { type: "string" }, niche: { type: "string" }, lang: { type: "string" }, format: { type: "string", description: "Shorts, largos o ambos, y duración" },
    why: { type: "string", description: "Datos de los referentes que demuestran que funciona" }, how: { type: "string", description: "Cómo lo haríamos con nuestro sistema y qué lo hace propio" },
    evidence: { type: "array", items: { type: "string" }, maxItems: 4 } } } } } } };
async function stepBench(job: Job) {
  const { data: refs } = await sb.from("ext_channels").select("id,title,lang,data").eq("watched", true);
  const R = (refs ?? []).filter((r) => r.data?.top?.length);
  if (!R.length) return;
  const { data: chs } = await sb.from("channels").select("*").eq("status", "active").neq("production_type", "challenges");
  const refText = R.map((r) => { const d = r.data; return `«${r.title}» (${r.lang ?? "?"}, ${d.subs} suscr., ${d.per_week}/semana, ${d.short_share} % Shorts, media Shorts ${d.avg_short} / largos ${d.avg_long}):\n${(d.top ?? []).slice(0, 8).map((v: { title: string; views: number; short: boolean; dur: number }) => `  - ${v.title} — ${v.views} visitas, ${v.short ? "Short" : Math.round(v.dur / 60) + " min"}`).join("\n")}`; }).join("\n\n");
  // Miniaturas de los vídeos que más funcionan (para aprender del diseño, no copiarlo)
  // deno-lint-ignore no-explicit-any
  const thumbs: any[] = [];
  for (const r of R) for (const v of (r.data.top ?? []).filter((x: { short: boolean; thumb?: string }) => !x.short && x.thumb).slice(0, 2)) if (thumbs.length < 12) thumbs.push({ type: "text", text: `Miniatura de «${v.title}» (${r.title}, ${v.views} visitas):` }, { type: "image", source: { type: "url", url: String(v.thumb).replace(/\/(default|mqdefault)\.jpg/, "/hqdefault.jpg") } });
  for (const ch of chs ?? []) {
    try {
      const r = await claudeTool(MODEL_FAST, `Eres analista de YouTube. Comparas un canal nuestro con los canales de referencia que mejor funcionan y sacas reglas CONCRETAS y medibles para mejorar títulos, miniaturas, duración, narración, imágenes y ritmo. Solo lo que nuestro sistema puede aplicar (guion y voz IA, imágenes de archivo o IA, montaje automático). Nada de copiar: el estilo, no el contenido.`,
        [{ type: "text", text: `NUESTRO CANAL: «${ch.name}» (${ch.niche}). ${ch.style_guide ? `Guía: ${String(ch.style_guide).slice(0, 1500)}` : ""}\n\nREFERENTES (datos reales de YouTube):\n${refText}\n\nUsa solo los referentes que tengan que ver con nuestro canal; ignora el resto.` }, ...thumbs, { type: "text", text: "Llama a aprendizajes." }], BENCH_TOOL, 2500);
      const rules = (r.input?.rules ?? []) as { area: string; rule: string; evidence: string }[];
      if (rules.length) await enqueue("learn", { channel_id: ch.id, payload: { source: "referentes", material: `Lo que funciona en los canales de referencia (semana del ${new Date().toLocaleDateString("es-ES")}):\n${rules.map((x) => `- [${x.area}] ${x.rule} (prueba: ${x.evidence})`).join("\n")}` } });
      await log({ ...job, channel_id: ch.id }, `Referentes: ${rules.length} aprendizajes para «${ch.name}» (${rules.map((x) => x.area).join(", ")})`);
    } catch (e) { if (e instanceof OverBudget) throw e; }
  }
  // Ideas de canales nuevos: solo si hay algo que funciona y no encaja en los nuestros
  const { data: prev } = await sb.from("channel_ideas").select("name").order("created_at", { ascending: false }).limit(20);
  const r2 = await claudeTool(MODEL_FAST, `Eres estratega de YouTube para el mercado hispanohablante. Con los datos reales de los canales de referencia, propones canales NUEVOS (faceless, producidos con guion y voz IA e imágenes de archivo o IA) SOLO si hay un formato que funciona claramente y no encaja en nuestros canales actuales. Si no hay ninguno claro, devuelve la lista vacía. Nada de animación compleja, caras de personas reales ni temas que YouTube no monetiza.`,
    `NUESTROS CANALES: ${(chs ?? []).map((c) => `${c.name} (${c.niche})`).join("; ")}\nIDEAS YA PROPUESTAS (no repetir): ${(prev ?? []).map((p) => p.name).join(", ") || "ninguna"}\n\nREFERENTES:\n${refText}\n\nLlama a canales_nuevos.`, NEWCH_TOOL, 2500);
  const ideas = (r2.input?.ideas ?? []) as { name: string; niche: string; lang: string; format: string; why: string; how: string; evidence?: string[] }[];
  if (ideas.length) await sb.from("channel_ideas").insert(ideas.map((i) => ({ name: clean(i.name), niche: clean(i.niche), lang: clean(i.lang), format: clean(i.format), why: clean(i.why), how: clean(i.how), evidence: i.evidence ?? [] })));
  await log(job, `Referentes: ${ideas.length ? `${ideas.length} ideas de canal nuevo (${ideas.map((i) => i.name).join(", ")})` : "sin ideas de canal nuevo esta semana"}`);
}

// ---------- Paso: prueba de estilo visual (imágenes de muestra y una miniatura antes de decidir un formato) ----------
// payload: { name, style, prompts: [..], thumb?: { prompt, text } } → URLs en el registro de actividad
// ---------- Paso: estudio (las sesiones de Claude que escriben y montan desde fuera) ----------
// Piden aquí lo que necesita una clave (voz propia en Modal, imágenes FLUX) o permiso para subir un archivo.
// payload.op: "tts" {text, language?, ref_url?, ref_start?, exaggeration? (0.3 neutra · 0.5 normal · 0.7 expresiva), path} · "images" {prompts[], style?, paths[]} · "upload_url" {path}
// El resultado queda en jobs.payload.result. Solo se escribe dentro de media/studio/.
async function stepStudio(job: Job) {
  const p = job.payload ?? {};
  const okPath = (x: unknown) => { const s = String(x ?? ""); if (!/^studio\/[A-Za-z0-9_\-./]+$/.test(s) || s.includes("..")) throw new UserError(`Ruta no permitida: ${s}`); return s; };
  // deno-lint-ignore no-explicit-any
  let result: any;
  if (p.op === "tts") {
    const path = okPath(p.path);
    const t = await modalTts(String(p.text ?? "").slice(0, 5000), String(p.language ?? "en"), { ref_url: p.ref_url, ref_start: p.ref_start != null ? Number(p.ref_start) : undefined, exaggeration: p.exaggeration != null ? Number(p.exaggeration) : undefined });
    result = { url: await upload(path, t.bytes, "audio/mpeg"), duration: t.duration };
  } else if (p.op === "images") {
    const paths = (p.paths ?? []) as string[]; const prompts = (p.prompts ?? []) as string[];
    if (!KEYS["FAL_KEY"]) throw new UserError("Falta la clave FAL_KEY");
    const urls: (string | null)[] = [];
    for (const [i, pr] of prompts.entries()) {
      const path = okPath(paths[i]);
      try { const b = await fluxImage(`${pr}${p.style ? `. Style: ${p.style}` : ""}. Absolutely no text, letters or watermarks.`, !!p.vertical); urls.push(b ? await upload(path, b, "image/png") : null); }
      catch (e) { if (e instanceof OverBudget) throw e; urls.push(null); await log(job, `Estudio: imagen ${i + 1} falló: ${(e as Error).message}`.slice(0, 300), "warn"); }
    }
    result = { urls };
  } else if (p.op === "upload_url") {
    const path = okPath(p.path);
    const { data, error } = await sb.storage.from("media").createSignedUploadUrl(path, { upsert: true });
    if (error || !data) throw new Error(`Subida: ${error?.message ?? "sin URL"}`);
    result = { upload_url: data.signedUrl, public_url: sb.storage.from("media").getPublicUrl(path).data.publicUrl };
  } else throw new UserError(`Operación de estudio desconocida: ${p.op}`);
  await sb.from("jobs").update({ payload: { ...p, result } }).eq("id", job.id);
}

async function stepStyleTest(job: Job) {
  const p = job.payload ?? {};
  const style = String(p.style ?? "");
  const urls: string[] = [];
  // FLUX primero si se pide o si OpenAI no tiene saldo; si falla uno, se prueba el otro
  const errs: string[] = [];
  const gen = async (prompt: string, _short = false): Promise<Uint8Array | null> => {
    const tries = p.provider === "openai" ? ["openai", "flux"] : ["flux", "openai"];
    for (const t of tries) {
      try { const b = t === "flux" ? (KEYS["FAL_KEY"] ? await fluxImage(prompt, false) : null) : await safeImage(prompt, false); if (b) return b; } catch (e) { errs.push(`${t}: ${(e as Error).message ?? e}`.slice(0, 200)); }
    }
    return null;
  };
  for (const [i, pr] of ((p.prompts ?? []) as string[]).entries()) {
    const bytes = await gen(`${pr}. Style: ${style}. Absolutely no text, letters or watermarks.`, false);
    if (bytes) urls.push(await upload(`styletests/${p.name ?? "test"}_${Date.now()}_${i}.png`, bytes, "image/png"));
  }
  if (p.thumb?.prompt) {
    const bytes = await gen(`YouTube thumbnail, 16:9. ${p.thumb.prompt}. The characters are big and fill the lower two thirds; the top 30% is a simple background for huge text. Style: ${style}. Absolutely no text, letters or watermarks.`, false);
    if (bytes) {
      const bg = await upload(`styletests/${p.name ?? "test"}_thumbbg_${Date.now()}.png`, bytes, "image/png");
      const path = `styletests/${p.name ?? "test"}_thumb_${Date.now()}.jpg`;
      const { data: signed } = await sb.storage.from("media").createSignedUploadUrl(path, { upsert: true });
      if (signed && KEYS["RENDER_URL"]) {
        const r = await fetch(`${key("RENDER_URL").replace(/\/+$/, "")}/thumbnail`, { method: "POST", headers: { Authorization: `Bearer ${key("RENDER_SECRET")}`, "Content-Type": "application/json" }, body: JSON.stringify({ image_url: bg, text: String(p.thumb.text ?? ""), side: "top", upload_url: signed.signedUrl }) });
        if (r.ok) urls.push(sb.storage.from("media").getPublicUrl(path).data.publicUrl);
      }
    }
  }
  await log(job, `Prueba de estilo «${p.name}»: ${urls.join(" ")}${errs.length ? ` · fallos: ${[...new Set(errs)].join(" | ")}` : ""}`);
}

// ---------- Paso: actualidad (temas del día curiosos → un Short extra que sale en cuanto está listo) ----------
const TREND_TOOL = { name: "tendencia", description: "Tema de actualidad elegido", input_schema: { type: "object", required: ["pick"], properties: {
  pick: { type: "boolean", description: "true solo si hay un tema que cumple TODOS los criterios" },
  why_not: { type: "string" },
  topic: { type: "string", description: "El tema, en 2-5 palabras" },
  title: { type: "string", description: "Idea del vídeo (sin emojis), p. ej. «5 cosas que no sabías del villancico de Mariah Carey»" },
  angle: { type: "string", description: "Qué 5 curiosidades se contarán y por qué es noticia hoy" },
  hook: { type: "string", description: "Primera frase del vídeo: por qué todo el mundo habla de esto hoy + la promesa" },
  wiki_title: { type: "string", description: "Título EXACTO del artículo de Wikipedia en español (o inglés) que documenta el tema" },
  why: { type: "string", description: "Por qué funcionará en este canal" } } } };
function rssItems(xml: string) {
  const out: { title: string; traffic: string; news: string }[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const b = m[1]; const g = (re: RegExp) => (b.match(re)?.[1] ?? "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
    out.push({ title: g(/<title>([\s\S]*?)<\/title>/), traffic: g(/<ht:approx_traffic>([\s\S]*?)<\/ht:approx_traffic>/), news: g(/<ht:news_item_title>([\s\S]*?)<\/ht:news_item_title>/) });
  }
  return out;
}
async function stepTrends(job: Job) {
  if (!job.channel_id) {
    const { data: chs } = await sb.from("channels").select("id,schedule").neq("status", "archived");
    for (const c of chs ?? []) if (c.schedule?.trends) await enqueue("trends", { channel_id: c.id });
    return;
  }
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch?.schedule?.trends) return;
  const today = madridDate();
  const { data: done } = await sb.from("videos").select("idea_title,created_at").eq("channel_id", ch.id).eq("idea_kind", "trend").gte("created_at", new Date(Date.now() - 21 * 864e5).toISOString());
  const todayN = (done ?? []).filter((x) => madridDate(new Date(x.created_at)) === today).length;
  if (todayN >= Number(ch.schedule?.trends_per_day ?? 1) && !job.payload?.force) return;
  // Fuentes: búsquedas del día en Google (España y México), lo más visto en YouTube España y lo más leído en Wikipedia
  const lines: string[] = [];
  for (const geo of ["ES", "MX"]) {
    try { const r = await fetch(`https://trends.google.com/trending/rss?geo=${geo}`); if (r.ok) for (const it of rssItems(await r.text()).slice(0, 20)) lines.push(`[Google ${geo}] ${it.title} (${it.traffic})${it.news ? ` — ${it.news}` : ""}`); } catch (_) { /* sin fuente */ }
  }
  if (KEYS["YOUTUBE_API_KEY"]) { try { const d = await yt("videos", { part: "snippet", chart: "mostPopular", regionCode: "ES", maxResults: "20" }); for (const it of d.items ?? []) lines.push(`[YouTube ES] ${it.snippet?.title}`); } catch (_) { /* sin fuente */ } }
  try {
    const y = new Date(Date.now() - 864e5); const p = (n: number) => String(n).padStart(2, "0");
    const r = await fetch(`https://wikimedia.org/api/rest_v1/metrics/pageviews/top/es.wikipedia/all-access/${y.getUTCFullYear()}/${p(y.getUTCMonth() + 1)}/${p(y.getUTCDate())}`, { headers: { "User-Agent": "FacelessStudio/1.0 (https://github.com/indoorwall/faceless-render)" } });
    if (r.ok) { const d = await r.json(); for (const a of (d.items?.[0]?.articles ?? []).filter((a: { article: string }) => !/^(Especial|Wikipedia|Portada|Anexo):|Main_Page/.test(a.article)).slice(0, 20)) lines.push(`[Wikipedia ES] ${String(a.article).replace(/_/g, " ")} (${a.views} lecturas)`); }
  } catch (_) { /* sin fuente */ }
  if (!lines.length) return;
  const system = `Eres el editor de actualidad de «${ch.name}», un canal de Shorts que cuenta 5 curiosidades poco conocidas de un tema, para todos los públicos (España y Latinoamérica). Eliges como mucho UN tema del día. Criterios, todos obligatorios: 1) es noticia o tendencia HOY; 2) tiene un ángulo curioso con al menos 5 datos sorprendentes, reales y comprobables en Wikipedia; 3) es amable: famosos, música, cine, series, fiestas y tradiciones, ciencia, espacio, animales, fenómenos virales, récords. Nunca: muertes, accidentes, catástrofes, alertas meteorológicas, crímenes, política, guerras actuales, resultados deportivos ni apuestas. 4) no se ha hecho ya. Si ningún tema los cumple, pick=false: es mejor no hacer nada que un vídeo flojo.`;
  const user = `${playbookBlock(ch)}TENDENCIAS DE HOY (${today}):\n${lines.join("\n")}\n\nTEMAS DE ACTUALIDAD YA HECHOS:\n${(done ?? []).map((x) => `- ${x.idea_title}`).join("\n") || "ninguno"}`;
  const r = await claudeTool(MODEL_FAST, system, user, TREND_TOOL, 1500);
  const o = r.input ?? {};
  if (!o.pick || !o.title || !o.wiki_title) { await log(job, `Actualidad: hoy no hay un tema que encaje (${clean(o.why_not ?? "").slice(0, 120)})`); return; }
  const wiki = clean(o.wiki_title);
  const { data: v, error } = await sb.from("videos").insert({
    channel_id: ch.id, format: "short", status: "scripting", priority: 10, idea_kind: "trend",
    idea_title: clean(o.title), idea_hook: clean(o.hook), idea_reason: clean(o.why),
    idea_angle: `ACTUALIDAD (${today}): ${clean(o.angle)}. Es tendencia hoy: la primera frase dice por qué todo el mundo habla de esto.`,
    idea_evidence: [{ title: wiki, url: `https://es.wikipedia.org/wiki/${encodeURIComponent(wiki.replace(/ /g, "_"))}` }],
    auto: { trend: { topic: clean(o.topic), at: new Date().toISOString() } },
  }).select("id").single();
  if (error) throw new Error(error.message);
  await enqueue("script", { video_id: v.id });
  await log({ ...job, video_id: v.id }, `Actualidad: «${clean(o.title)}» (${clean(o.topic)}). Se publica en cuanto esté listo y aprobado.`);
}


// ---------- Experimentos A/B: se prueba una sola cosa cada vez y gana lo que digan los datos ----------
type Arm = { key: string; label: string; prompt?: string; words?: number };
// deno-lint-ignore no-explicit-any
async function assignExperiment(ch: any, v: any): Promise<Arm | null> {
  const ex = ch.experiments?.active; if (!ex?.id || !Array.isArray(ex.arms) || ex.arms.length < 2) return null;
  // Actualidad y secuelas no entran: van con otras prisas y otro gancho
  if (["trend", "sequel", "comment"].includes(v.idea_kind) || v.engine === "challenges") return null;
  if (v.auto?.exp?.id === ex.id) return ex.arms.find((a: Arm) => a.key === v.auto.exp.arm) ?? null;
  const { count } = await sb.from("videos").select("id", { count: "exact", head: true }).eq("channel_id", ch.id).eq("auto->exp->>id", ex.id);
  const arm: Arm = ex.arms[(count ?? 0) % ex.arms.length];
  const { data: fresh } = await sb.from("videos").select("auto").eq("id", v.id).maybeSingle();
  await sb.from("videos").update({ auto: { ...(fresh?.auto ?? {}), exp: { id: ex.id, arm: arm.key } } }).eq("id", v.id);
  return arm;
}
// Resultado del experimento con los vídeos que ya tienen 48 h; cuando las dos variantes tienen suficientes, se decide y empieza el siguiente
// deno-lint-ignore no-explicit-any
async function experimentStatus(ch: any) {
  const ex = ch.experiments?.active; if (!ex?.id) return null;
  const { data: vids } = await sb.from("videos").select("auto,stats,published_at").eq("channel_id", ch.id).eq("auto->exp->>id", ex.id).not("youtube_video_id", "is", null).lte("published_at", new Date(Date.now() - 48 * 3600e3).toISOString());
  const at48 = (v: { stats?: { history?: { d: string; views: number }[] }; published_at: string }) => { const p = new Date(String(v.published_at).slice(0, 10)).getTime(); return (v.stats?.history ?? []).find((x) => (new Date(x.d).getTime() - p) / 864e5 >= 2)?.views ?? null; };
  const arms = (ex.arms as Arm[]).map((a) => {
    const vs = (vids ?? []).filter((v) => v.auto?.exp?.arm === a.key);
    const v48 = vs.map(at48).filter((x): x is number => x != null);
    const pct = vs.map((v) => Number(v.stats?.analytics?.avg_pct)).filter((x) => x > 0);
    const views = vs.reduce((s2, v) => s2 + Number(v.stats?.analytics?.views ?? v.stats?.views ?? 0), 0), subs = vs.reduce((s2, v) => s2 + Number(v.stats?.analytics?.subs ?? 0), 0);
    const avg = (xs: number[]) => xs.length ? Math.round(xs.reduce((s2, x) => s2 + x, 0) / xs.length) : null;
    return { key: a.key, label: a.label, n: v48.length, views48: avg(v48), pct: avg(pct), subs_per_1000: views ? Math.round((subs / views) * 10000) / 10 : null };
  });
  const min = Number(ex.min_per_arm ?? 6);
  if (arms.some((a) => a.n < min)) return { ...ex, arms_result: arms, decided: false };
  // Gana la que más visitas a las 48 h y suscriptores por 1.000 visitas consigue (a partes iguales); con menos de un 10 % de diferencia, empate
  const top = (k: "views48" | "subs_per_1000") => Math.max(...arms.map((a) => Number(a[k] ?? 0)), 1e-9);
  const score = (a: typeof arms[number]) => 0.5 * Number(a.views48 ?? 0) / top("views48") + 0.5 * Number(a.subs_per_1000 ?? 0) / top("subs_per_1000");
  const sorted = [...arms].sort((a, b) => score(b) - score(a));
  const tie = score(sorted[0]) - score(sorted[1]) < 0.1 * score(sorted[0]);
  const winner = tie ? null : sorted[0];
  const result = { id: ex.id, name: ex.name, arms: arms, winner: winner?.key ?? null, at: new Date().toISOString() };
  const queue = (ch.experiments?.queue ?? []) as typeof ex[];
  const next = queue[0] ? { ...queue[0], started: new Date().toISOString() } : null;
  await sb.from("channels").update({ experiments: { ...(ch.experiments ?? {}), active: next, queue: queue.slice(1), history: [...(ch.experiments?.history ?? []), result] } }).eq("id", ch.id);
  // La variante ganadora pasa a ser regla fija del canal
  if (winner) {
    const w = (ex.arms as Arm[]).find((a) => a.key === winner.key)!;
    const line = `- Experimento «${ex.name}» (${new Date().toLocaleDateString("es-ES")}): ganó «${w.label}» (${winner.views48} visitas a las 48 h y ${winner.subs_per_1000 ?? "?"} subs/1.000 frente a ${sorted[1].views48} y ${sorted[1].subs_per_1000 ?? "?"}). ${w.prompt ?? ""}`.trim();
    const pb = String(ch.playbook ?? "");
    const m = pb.match(/^REGLAS FIJAS DEL DUEÑO[\s\S]*?\n\n/);
    const newPb = m ? pb.replace(m[0], m[0].replace(/\n\n$/, `\n${line}\n\n`)) : `REGLAS FIJAS DEL DUEÑO (no se cambian):\n${line}\n\n${pb}`;
    const patch: Record<string, unknown> = { playbook: newPb };
    if (w.words) patch.schedule = { ...(ch.schedule ?? {}), short_words: w.words };
    await sb.from("channels").update(patch).eq("id", ch.id);
  }
  return { ...ex, arms_result: arms, decided: true, winner: winner?.label ?? "empate", next: next?.name ?? null };
}
// ---------- Paso: informe diario del canal (analiza resultados, decide mejoras y las aplica) ----------
const REPORT_TOOL = { name: "informe", description: "Informe diario del canal", input_schema: { type: "object", required: ["headline", "summary", "evolution", "wins", "problems", "changes", "watch"], properties: {
  headline: { type: "string", description: "Una frase con lo más importante de hoy (máx. 120 caracteres)" },
  summary: { type: "string", description: "3-5 frases: cómo va el canal con cifras concretas" },
  evolution: { type: "string", description: "Cómo evoluciona frente a días anteriores y si los cambios del último informe están funcionando (con datos)" },
  wins: { type: "array", items: { type: "string" }, maxItems: 4, description: "Lo que funciona, con el dato que lo demuestra" },
  problems: { type: "array", items: { type: "string" }, maxItems: 4, description: "Lo que falla, con el dato que lo demuestra" },
  changes: { type: "array", maxItems: 5, items: { type: "object", required: ["area", "change", "reason", "auto"], properties: {
    area: { type: "string", enum: ["guion", "ideas", "titulos", "ritmo", "retos", "calendario", "produccion", "errores"] },
    change: { type: "string", description: "Qué se cambia, concreto y aplicable" },
    reason: { type: "string", description: "El dato que lo justifica" },
    auto: { type: "boolean", description: "true si se aplica solo (reglas de guion, ideas, títulos, ritmo, temas de retos); false si necesita la decisión del dueño (calendario, frecuencia, presupuesto, parar o crear formatos)" } } } },
  theme_weights: { type: "object", description: "Solo canales de retos: peso de cada tema en la rotación (0.3-3) según sus resultados. Claves posibles: memory, history, pix, geography, visual, science, general, ganaria (¿Quién ganaría?), precios (¿Cuánto costaba?), numero (Piensa un número), piano (Piano fácil)", additionalProperties: { type: "number" } },
  watch: { type: "array", items: { type: "string" }, maxItems: 3, description: "Qué mirar en los próximos días" },
  global_rules: { type: "array", items: { type: "string" }, maxItems: 3, description: "Solo si un error de los recientes puede repetirse en CUALQUIER canal: la regla general que lo evita (1 frase)" },
  money: { type: "string", description: "1-2 frases: coste por suscriptor, cuánto falta para monetizar al ritmo actual y si la inversión va camino de recuperarse" } } } };
function madridDate(d = new Date()) { return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(d); }
async function stepDailyReport(job: Job) {
  // Sin canal: un informe por cada canal activo
  if (!job.channel_id) {
    const { data: chs } = await sb.from("channels").select("id").neq("status", "archived");
    for (const [i, c] of (chs ?? []).entries()) await enqueue("daily_report", { channel_id: c.id, delaySec: i * 20 });
    return;
  }
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch) return;
  const day = madridDate();
  const { data: done } = await sb.from("channel_reports").select("id").eq("channel_id", ch.id).eq("day", day).maybeSingle();
  if (done && !job.payload?.force) return;
  const since = new Date(Date.now() - 28 * 864e5).toISOString();
  const { data: vids } = await sb.from("videos").select("id,title,format,engine,published_at,duration_sec,stats,retos,script").eq("channel_id", ch.id).not("youtube_video_id", "is", null).gte("published_at", since).lte("published_at", new Date().toISOString()).order("published_at", { ascending: false }).limit(40);
  const list = vids ?? [];
  // Visitas ganadas cada día (suma de lo que crece cada vídeo entre lecturas)
  const gain = new Map<string, number>();
  for (const v of list) {
    const h = (v.stats?.history ?? []) as { d: string; views: number }[];
    for (let i = 0; i < h.length; i++) { const prev = i ? h[i - 1].views : 0; gain.set(h[i].d, (gain.get(h[i].d) ?? 0) + Math.max(0, Number(h[i].views) - Number(prev))); }
  }
  const days = [...gain.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-14);
  const sum = (a: [string, number][]) => a.reduce((s2, x) => s2 + x[1], 0);
  const last7 = sum(days.slice(-7)), prev7 = sum(days.slice(-14, -7));
  const pct = (x: unknown) => x == null ? "?" : `${Math.round(Number(x))} %`;
  const rows = list.map((v) => {
    const a = v.stats?.analytics ?? {};
    const age = Math.round((Date.now() - new Date(v.published_at!).getTime()) / 36e5);
    const views = Number(v.stats?.views ?? a.views ?? 0), likes = Number(v.stats?.likes ?? a.likes ?? 0);
    // Retos y formatos de código no tienen guion: se usa su resumen o el primer reto
    const first = v.script?.scenes?.[0]?.shots?.[0]?.line ?? v.script?.scenes?.[0]?.narration ?? v.retos?.summary ?? v.retos?.challenges?.[0]?.question ?? "";
    const shorts = (a.traffic ?? []).find((x: [string, number]) => x[0] === "SHORTS")?.[1];
    const hist = (v.stats?.history ?? []) as { d: string; views: number }[];
    const pubDay = String(v.published_at).slice(0, 10);
    const at = (n: number) => hist.find((x) => (new Date(x.d).getTime() - new Date(pubDay).getTime()) / 864e5 >= n)?.views;
    const v48 = at(2), v24 = at(1);
    return `- «${v.title}» · ${v.format === "short" ? "Short" : "Largo"} ${Math.round(Number(v.duration_sec ?? 0))} s · hace ${age < 48 ? `${age} h` : `${Math.round(age / 24)} días`}${v.retos?.theme ? ` · tema ${v.retos.theme}` : ""}
  visitas ${views}${v24 != null ? ` (a las 24 h: ${v24}${v48 != null ? `, a las 48 h: ${v48}` : ""})` : ""} · likes ${likes} (${views ? Math.round((likes / views) * 1000) / 10 : 0} %) · subs ${a.subs ?? "?"} · visto de media ${pct(a.avg_pct)}${a.hold_3s != null ? ` · retención a los 3 s ${Math.round(a.hold_3s * 100)} % · al final ${Math.round(a.hold_end * 100)} %` : ""}${shorts != null ? ` · feed de Shorts ${shorts} %` : ""}
  primera frase: «${String(first).slice(0, 120)}»${(a.drops ?? []).length ? `\n  caídas: ${(a.drops ?? []).map((d: { sec: number; from: number; to: number; line?: string }) => `s${d.sec} (${Math.round(d.from * 100)}→${Math.round(d.to * 100)} %) «${String(d.line ?? "").slice(0, 60)}»`).join(" · ")}` : ""}`;
  }).join("\n");
  const { data: spend } = await sb.from("spend_daily").select("day,n").eq("k", `eur:${ch.id}`).gte("day", madridDate(new Date(Date.now() - 7 * 864e5)));
  const eur7 = (spend ?? []).reduce((s2, x) => s2 + Number(x.n), 0);
  const { data: prevRep } = await sb.from("channel_reports").select("day,headline,changes,metrics").eq("channel_id", ch.id).lt("day", day).order("day", { ascending: false }).limit(3);
  const subs = Number(ch.yt_stats?.subs ?? 0);
  // Ritmo de suscriptores (con el informe más antiguo de los últimos 14 días) y proyección hasta la monetización
  const { data: oldRep } = await sb.from("channel_reports").select("day,metrics").eq("channel_id", ch.id).gte("day", madridDate(new Date(Date.now() - 14 * 864e5))).order("day").limit(1);
  const d0 = oldRep?.[0]; const spanDays = d0 ? Math.max(1, (new Date(day).getTime() - new Date(d0.day).getTime()) / 864e5) : 0;
  const subsPerDay = d0 && Number(d0.metrics?.subs) > 0 && spanDays >= 1 ? Math.max(0, (subs - Number(d0.metrics.subs)) / spanDays) : null;
  const { data: spend30 } = await sb.from("spend_daily").select("n").eq("k", `eur:${ch.id}`).gte("day", madridDate(new Date(Date.now() - 30 * 864e5)));
  const eur30 = (spend30 ?? []).reduce((s2, x) => s2 + Number(x.n), 0);
  const money = {
    eur_30d: Math.round(eur30 * 100) / 100,
    subs_per_day: subsPerDay == null ? null : Math.round(subsPerDay * 10) / 10,
    eur_per_sub: subsPerDay ? Math.round(((eur30 / 30) / subsPerDay) * 100) / 100 : null,
    months_to_1000: subsPerDay ? Math.max(0, Math.round(((1000 - subs) / subsPerDay / 30) * 10) / 10) : null,
    long_hours_365: Number(ch.yt_stats?.long_hours_365 ?? 0),
    revenue_30: Number(ch.yt_stats?.revenue_30 ?? 0),
  };
  // Errores recientes del canal (para aprender de ellos y no repetirlos)
  const since48 = new Date(Date.now() - 48 * 3600e3).toISOString();
  const { data: bad } = await sb.from("videos").select("title,idea_title,status,stage,error,auto,analysis").eq("channel_id", ch.id).gte("updated_at", since48).in("status", ["failed", "idea_rejected", "final_review", "script_review"]);
  // deno-lint-ignore no-explicit-any
  const errs = (bad ?? []).filter((x: any) => x.status === "failed" || (x.status === "idea_rejected" && x.stage) || x.auto?.final?.held || x.auto?.script?.held).slice(0, 12).map((x: any) => `- «${x.title ?? x.idea_title}»: ${x.status === "failed" ? `falló (${String(x.error ?? "").slice(0, 120)})` : x.status === "idea_rejected" ? `descartado (${String(x.stage ?? "").slice(0, 100)})` : `retenido (${x.auto?.final?.held ?? x.auto?.script?.held ?? ""})`}${x.analysis?.summary ? ` · análisis: ${String(x.analysis.summary).slice(0, 220)}` : ""}`).join("\n");
  let exp: Awaited<ReturnType<typeof experimentStatus>> = null;
  try { exp = await experimentStatus(ch); } catch (_) { /* sin experimento */ }
  const metrics = { views_7d: last7, views_prev_7d: prev7, daily: days, subs, eur_7d: Math.round(eur7 * 100) / 100, videos: list.length, money, experiment: exp ? { name: exp.name, decided: exp.decided, winner: exp.decided ? exp.winner : null, next: exp.decided ? exp.next : null, arms: exp.arms_result } : null,
    best: list.slice().sort((a, b) => Number(b.stats?.views ?? 0) - Number(a.stats?.views ?? 0))[0]?.title ?? null };
  if (!list.length) {
    await sb.from("channel_reports").upsert({ channel_id: ch.id, day, headline: "Todavía no hay vídeos publicados con datos", summary: "Cuando haya vídeos publicados, aquí verás cada día cómo van y qué se mejora.", metrics }, { onConflict: "channel_id,day" });
    return;
  }
  const challenges = ch.production_type === "challenges";
  const system = `Eres el analista de un canal de YouTube faceless. Cada mañana revisas los datos reales y decides qué se cambia para crecer. OBJETIVO ACTUAL DEL CANAL: ganar suscriptores (la métrica principal es suscriptores ganados por cada 1.000 visitas; después, visitas y % visto). Prioriza los cambios que más suscriptores traigan. Reglas: cada conclusión cita el dato que la apoya; cada vídeo se juzga por sus visitas a las 48 h (un Short consigue casi todo en ese tiempo; si sigue creciendo después, es que YouTube le ha dado un segundo empujón, y eso es lo que hay que repetir); comprueba si los vídeos cumplen las REGLAS FIJAS DEL DUEÑO y dilo si no; no saques conclusiones de vídeos con menos de 24 h ni de un solo vídeo (dilo si la muestra es pequeña); las analíticas de retención tardan ~2 días; compara con los informes anteriores para ver si sus cambios funcionaron; los cambios automáticos son reglas concretas para guion, ideas, títulos o ritmo (se añaden al manual del canal); calendario, frecuencia, presupuesto o parar/crear formatos siempre los decide el dueño (auto=false). Si no hay nada nuevo que cambiar, no inventes cambios. Español claro, sin jerga.`;
  const user = `Canal: ${ch.name} — ${ch.niche ?? ""}${challenges ? " (canal de retos y preguntas; los temas rotan y se pueden ponderar con theme_weights)" : ""}
Hoy: ${day} · Suscriptores: ${subs || "?"}${prevRep?.[0]?.metrics?.subs ? ` (en el informe anterior, ${prevRep[0].metrics.subs})` : ""} · Gasto de los últimos 7 días: ${eur7.toFixed(2)} €
Calendario: ${ch.schedule?.shorts_per_week ?? 0} Shorts/semana a las ${(ch.schedule?.short_times ?? []).join(", ")}${ch.schedule?.long_per_week ? ` y ${ch.schedule.long_per_week} largo/semana` : ""}${challenges && ch.schedule?.theme_weights ? `\nPesos actuales de los temas: ${JSON.stringify(ch.schedule.theme_weights)}` : ""}

VISITAS GANADAS POR DÍA (todos los vídeos de las 4 últimas semanas): ${days.map(([d, n]) => `${d.slice(5)} ${n}`).join(" · ") || "sin datos"}
Últimos 7 días: ${last7} · 7 anteriores: ${prev7}

VÍDEOS (más reciente primero):
${rows}

ECONOMÍA: gasto en 30 días ${money.eur_30d} € · ${money.subs_per_day != null ? `${money.subs_per_day} suscriptores al día · ${money.eur_per_sub ?? "?"} € por suscriptor · ${money.months_to_1000} meses hasta 1.000 al ritmo actual` : "aún sin ritmo de suscriptores medido"} · horas de vídeos largos (12 meses): ${money.long_hours_365} de 4.000 · ingresos 30 días: ${money.revenue_30} €. Los canales son para monetizar: los Shorts traen suscriptores y los vídeos largos (desde 300 suscriptores) suman las horas y el dinero.

${exp ? `EXPERIMENTO «${exp.name}»: ${(exp.arms_result ?? []).map((a: { label: string; n: number; views48: number | null; pct: number | null; subs_per_1000: number | null }) => `${a.label}: ${a.n} vídeos con 48 h, ${a.views48 ?? "?"} visitas de media, ${a.pct ?? "?"} % visto, ${a.subs_per_1000 ?? "?"} subs/1.000`).join(" · ")}${exp.decided ? ` → DECIDIDO: ${exp.winner}${exp.next ? `; empieza «${exp.next}»` : ""}` : " (en curso: no saques conclusiones hasta que acabe)"}\n\n` : ""}ERRORES DE LAS ÚLTIMAS 48 H (conviértelos en cambios con area «errores» para que no se repitan; si alguno puede pasar en cualquier canal, añade su regla en global_rules):
${errs || "ninguno"}

${playbookBlock(ch)}INFORMES ANTERIORES:
${(prevRep ?? []).map((r) => `${r.day}: ${r.headline}\n  cambios: ${(r.changes ?? []).map((c: { change: string }) => c.change).join(" | ") || "ninguno"}`).join("\n") || "(es el primero)"}`;
  const r = await claudeTool(MODEL_FAST, system, user, REPORT_TOOL, 4000);
  const o = r.input ?? {};
  // deno-lint-ignore no-explicit-any
  const changes = (o.changes ?? []).map((c: any) => ({ area: String(c.area ?? ""), change: clean(c.change), reason: clean(c.reason), auto: String(c.area) === "errores" || (!!c.auto && !["calendario", "produccion"].includes(String(c.area))) }));
  // Reglas generales aprendidas de errores: se añaden a las de todos los canales (sin duplicar)
  const newG = ((o.global_rules ?? []) as string[]).map(clean).filter((x) => x.length > 10);
  if (newG.length) {
    const have = GLOBAL_RULES.split("\n").map((x) => x.replace(/^- /, "").trim().toLowerCase());
    const add = newG.filter((g) => !have.some((h) => h && (h.includes(g.toLowerCase().slice(0, 40)) || g.toLowerCase().includes(h.slice(0, 40)))));
    if (add.length) { GLOBAL_RULES = [GLOBAL_RULES, ...add.map((x) => `- ${x}`)].filter(Boolean).join("\n").slice(-2500); await sb.from("app_config").upsert({ key: "global_rules", value: GLOBAL_RULES }); }
  }
  await sb.from("channel_reports").upsert({ channel_id: ch.id, day, headline: clean(o.headline).slice(0, 200), summary: clean(o.summary) + (o.money ? ` ${clean(o.money)}` : ""), evolution: clean(o.evolution), wins: (o.wins ?? []).map(clean), problems: (o.problems ?? []).map(clean), changes, watch: (o.watch ?? []).map(clean), metrics, read_at: null }, { onConflict: "channel_id,day" });
  // Se aplican solos: las reglas al manual del canal (lo leen guion, ideas y títulos) y los pesos de los temas de retos
  const auto = changes.filter((c: { auto: boolean }) => c.auto);
  if (auto.length) await enqueue("learn", { channel_id: ch.id, payload: { source: "informe", material: `Informe del ${day}. Cambios decididos a partir de los datos:\n${auto.map((c: { area: string; change: string; reason: string }) => `- [${c.area}] ${c.change} (por qué: ${c.reason})`).join("\n")}` } });
  if (challenges && o.theme_weights && typeof o.theme_weights === "object") {
    const tw: Record<string, number> = { ...(ch.schedule?.theme_weights ?? {}) };
    // Los temas retirados a mano (peso 0) no los reactiva el informe diario
    for (const [k, val] of Object.entries(o.theme_weights)) if (RETO_THEMES.some((t) => t.key === k) && ch.schedule?.theme_weights?.[k] !== 0) tw[k] = Math.min(3, Math.max(0.3, Number(val) || 1));
    if (Object.keys(tw).length) await sb.from("channels").update({ schedule: { ...(ch.schedule ?? {}), theme_weights: tw } }).eq("id", ch.id);
  }
  await log(job, `Informe del día listo para ${ch.name}: ${clean(o.headline).slice(0, 100)}${auto.length ? ` · ${auto.length} mejoras aplicadas` : ""}`);
}

async function stepAdvise(job: Job) {
  const { data: ch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!ch || ch.status === "archived") return;
  const lang = ch.language ?? "es";
  const { data: all } = await sb.from("channels").select("id,language,yt_audience,schedule,formats,format,clips_per_long,status").neq("status", "archived");
  const sameLang = (all ?? []).filter((c) => (c.language ?? "es") === lang);
  const { data: res } = await sb.from("schedule_research").select("data,updated_at").eq("lang", lang).maybeSingle();
  // deno-lint-ignore no-explicit-any
  const R: any = res?.data ?? {};
  const aud = audienceOf(ch, sameLang);
  // Vídeos publicados de los canales de este idioma (estudio global) y del propio canal
  const ids = sameLang.map((c) => c.id);
  const { data: vids } = await sb.from("videos").select("id,channel_id,format,published_at,stats").in("channel_id", ids).in("status", ["published", "scheduled"]).not("published_at", "is", null).lt("published_at", new Date(Date.now() - 2 * 864e5).toISOString()).order("published_at", { ascending: false }).limit(1500);
  const ev = evidenceOf(vids ?? []);
  const fms: string[] = ch.formats?.length ? ch.formats : [ch.format ?? "long"];
  const reasons: string[] = [];
  const topTxt = aud.top.slice(0, 4).map(([c, s]) => `${COUNTRY_ES[c] ?? c} ${Math.round(s * 100)} %`).join(", ");
  reasons.push(aud.src === "canal" ? `Tu público (YouTube, 90 días): ${topTxt}.` : aud.src === "idioma" ? `Aún sin datos propios: uso el público real de tus otros canales en ${LANG_NAME[lang] ?? lang} (${topTxt}).` : `Aún sin datos de YouTube: supongo el público típico en ${LANG_NAME[lang] ?? lang} (${topTxt}).`);
  // deno-lint-ignore no-explicit-any
  const out: any = { at: new Date().toISOString(), audience: { src: aud.src, top: aud.top.slice(0, 6) }, research_at: res?.updated_at ?? null, evidence: {} };
  const best: Record<string, number[]> = {};
  for (const fmt of ["short", "long"]) {
    const own = ev.filter((e) => e.ch === ch.id && e.fmt === fmt), glob = ev.filter((e) => e.ch !== ch.id && e.fmt === fmt);
    out.evidence[fmt] = { own: own.length, global: glob.length };
    const sc: number[] = [];
    for (let i = 0; i < 48; i++) {
      const h = i / 2;
      const pr = (5 * priorScore(h, fmt, false, aud.top, lang, R.peaks) + 2 * priorScore(h, fmt, true, aud.top, lang, R.peaks)) / 7;
      const near = (e: Ev) => Math.max(0, 1 - hourDist(e.h, h) / 2);
      sc.push(pr * evAdjust(own, near, 4).f * evAdjust(glob, near, 10).f);
    }
    best[fmt] = sc;
    // Lo aprendido, en palabras: la franja de 3 h que mejor (o peor) funciona
    for (const [set, who, k] of [[own, "Tus", 4], [glob, `En tus otros canales en ${LANG_NAME[lang] ?? lang}, los`, 10]] as [Ev[], string, number][]) {
      if (set.length < 4) continue;
      let top: { a: number; m: number; n: number } | null = null;
      for (let a = 0; a < 24; a += 1) { const r = evAdjust(set, (e) => (hourDist(e.h, a + 1.5) <= 1.5 ? 1 : 0), k); if (r.n >= 2 && (!top || r.m > top.m)) top = { a, m: r.m, n: r.n }; }
      if (top && top.m > 0.1) reasons.push(`${who} ${fmt === "short" ? "Shorts" : "largos"} publicados entre las ${top.a}:00 y las ${(top.a + 3) % 24}:00 tienen un ${Math.round((Math.exp(top.m) - 1) * 100)} % más de visitas en 48 h que su media (${top.n} vídeos).`);
    }
  }
  // Ritmo: estudio (por canal o general) → ajuste según la meta de monetización → tope de cuota de YouTube
  const rc = (R.channels ?? []).find((x: { id: string }) => x.id === ch.id) ?? {};
  const cad = R.cadence ?? {};
  let spw = fms.includes("short") || ch.clips_per_long > 0 ? Math.round(rc.short_per_week ?? cad.short?.ideal ?? 7) : 0;
  let lpw = fms.includes("long") ? Math.round(rc.long_per_week ?? cad.long?.ideal ?? 2) : 0;
  const ideal = { shorts_per_week: spw, long_per_week: lpw };
  if (rc.why) reasons.push(rc.why);
  const y = ch.yt_stats ?? {};
  // Solo si el estudio no ha dado un ritmo para este canal (si lo da, ya tiene en cuenta sus suscriptores)
  if (spw && rc.short_per_week == null && Number(y.subs ?? 0) < 1000 && cad.short?.max && spw < cad.short.max) { spw = Math.min(Math.round(cad.short.max), spw + 3); reasons.push("Menos de 1.000 suscriptores: más Shorts para captar suscriptores rápido."); }
  // Cuota de YouTube: unas 6 subidas al día entre todos los canales
  const perDay = Math.floor(10000 / 1650) * 7;
  const others = (all ?? []).filter((c) => c.id !== ch.id).reduce((a, c) => { const s = { ...DEF_SCHEDULE, ...(c.schedule ?? {}) }; const f: string[] = c.formats?.length ? c.formats : [c.format ?? "long"]; return a + (f.includes("long") ? s.long_per_week : 0) + (f.includes("short") || c.clips_per_long > 0 ? s.shorts_per_week : 0); }, 0);
  const room = Math.max(1, perDay - others);
  if (spw + lpw > room) { const k = room / (spw + lpw); spw = Math.max(spw ? 1 : 0, Math.floor(spw * k)); lpw = Math.max(lpw ? 1 : 0, Math.floor(lpw * k)); reasons.push(`Recortado por la cuota de YouTube (unas ${perDay} subidas por semana entre todos los canales; los demás ya usan ${others}). Al ampliar la cuota se puede subir.`); }
  // Horas: largos, la mejor; Shorts, las mejores separadas al menos 3 h
  const pick = (sc: number[], n: number) => { const idx = sc.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]); const got: number[] = []; for (const [, i] of idx) { if (got.every((g) => hourDist(g / 2, i / 2) >= 3)) got.push(i); if (got.length >= n) break; } return got.map((i) => i / 2); };
  const shortTimes = pick(best.short, Math.max(1, Math.min(4, Math.ceil(spw / 7)))).sort((a, b) => a - b).map(hhmm);
  const longTime = hhmm(pick(best.long, 1)[0]);
  // Días de los largos: estudio + datos propios por día de la semana, evitando días seguidos
  const longEv = ev.filter((e) => e.fmt === "long");
  const dayScore = [0, 1, 2, 3, 4, 5, 6].map((d) => {
    const rk = (R.best_days_long ?? []).indexOf(d);
    const base = rk < 0 ? 1 : 1.15 - rk * 0.04;
    return base * evAdjust(longEv.filter((e) => e.ch === ch.id), (e) => (e.dow === d ? 1 : 0), 4).f * evAdjust(longEv.filter((e) => e.ch !== ch.id), (e) => (e.dow === d ? 1 : 0), 10).f;
  });
  const longDays: number[] = [];
  if (lpw > 0 && lpw < 7) for (const d of [0, 1, 2, 3, 4, 5, 6].sort((a, b) => dayScore[b] - dayScore[a])) { const adj = longDays.some((x) => Math.abs(x - d) === 1 || Math.abs(x - d) === 6); if (!adj || lpw > 3) longDays.push(d); if (longDays.length >= lpw) break; }
  const ownN = out.evidence.short.own + out.evidence.long.own;
  out.confidence = ownN >= 20 && aud.src === "canal" ? "alta" : ownN >= 6 || aud.src !== "supuesto" ? "media" : "baja";
  if (lpw) reasons.push(`Largos a las ${longTime} (hora de España)${longDays.length ? ` los ${longDays.sort((a, b) => a - b).map((d) => DAYS_ES[d]).join(", ")}` : ""}: es cuando más gente de tu público se conecta en las horas siguientes.`);
  if (spw) reasons.push(`Shorts a las ${shortTimes.join(" y ")}: coinciden con los picos de uso del móvil de tu público.`);
  if (R.summary) out.study = String(R.summary);
  Object.assign(out, { shorts_per_week: spw, long_per_week: lpw, short_times: shortTimes, long_time: longTime, long_days: longDays.sort((a, b) => a - b), ideal, reasons });
  const patch: Record<string, unknown> = { schedule_advice: out };
  if (ch.schedule?.auto_tune) patch.schedule = { ...(ch.schedule ?? {}), shorts_per_week: spw, long_per_week: lpw, short_times: shortTimes, long_time: longTime, long_days: out.long_days };
  await sb.from("channels").update(patch).eq("id", ch.id);
  await log(job, `Calendario recomendado para ${ch.name}: ${lpw} largos y ${spw} Shorts por semana (confianza ${out.confidence})${ch.schedule?.auto_tune ? " · aplicado" : ""}`);
}

// ======================================================================================================
// Canales en otros idiomas: doblaje de un documental a su canal espejo (channels.mirror_of)
// Se traduce el guion plano a plano y se reutilizan imágenes, efectos y música: solo se genera la voz nueva.
// ======================================================================================================
const LANG_NAME: Record<string, string> = { es: "español", en: "inglés", pt: "portugués (de Brasil)", fr: "francés", de: "alemán", it: "italiano", ca: "catalán" };
async function stepDub(job: Job) {
  const src = await getVideo(job.video_id);
  const { data: tch } = await sb.from("channels").select("*").eq("id", job.channel_id).single();
  if (!tch) throw new UserError("Canal de destino no encontrado");
  const { data: ex } = await sb.from("videos").select("id").eq("parent_id", src.id).eq("channel_id", tch.id).eq("derived", "dub").limit(1);
  if ((ex ?? []).length) return;
  if (src.engine === "challenges") throw new UserError("Los retos no se doblan: el canal en otro idioma genera los suyos");
  const { data: scs } = await sb.from("scenes").select("*").eq("video_id", src.id).order("n");
  const scenes = scs ?? [];
  if (!scenes.length || scenes.some((x) => !x.media_url && !(x.shots ?? []).some((y: { media_url?: string }) => y.media_url))) throw new UserError("El vídeo original no tiene todas las imágenes producidas");
  const linesOf = (x: { shots?: { line?: string }[]; narration?: string }) => (x.shots?.length ? x.shots.map((y) => String(y.line ?? "")) : [String(x.narration ?? "")]);
  const input = { title: src.title, description: src.description ?? "", tags: src.tags ?? [], scenes: scenes.map((x) => ({ n: x.n, lines: linesOf(x) })) };
  const lang = LANG_NAME[tch.language] ?? tch.language;
  const tool = { name: "doblaje", description: "Guion traducido", input_schema: { type: "object", required: ["title", "description", "tags", "scenes"], properties: { title: { type: "string" }, description: { type: "string" }, tags: { type: "array", items: { type: "string" } }, scenes: { type: "array", items: { type: "object", required: ["n", "lines"], properties: { n: { type: "integer" }, lines: { type: "array", items: { type: "string" } } } } } } } };
  const r = await claudeTool(MODEL_FAST, `Eres adaptador de guiones de documentales de YouTube al ${lang}. No traduces palabra por palabra: adaptas para que suene natural y nativo, con el mismo ritmo, gancho y datos (nada inventado ni omitido). Cada línea corresponde a un plano: mantén EXACTAMENTE el mismo número de escenas y de líneas por escena, con una longitud parecida a la original. El título NO es una traducción literal: escríbelo como lo haría un canal nativo de ese idioma (en inglés, para público de EEUU), con gancho, sin hashtags ni emojis y de menos de 50 caracteres. En la descripción, quita las listas de fuentes y créditos (se añaden solas después). Las etiquetas (tags), en ${lang}.`, `Adapta al ${lang} este guion (JSON) y llama a doblaje:\n${JSON.stringify(input)}`, tool, 16000);
  await bumpUsage(src.id, usageOf(r));
  const out = r.input as { title: string; description: string; tags: string[]; scenes: { n: number; lines: string[] }[] };
  const tr = new Map((out.scenes ?? []).map((x) => [x.n, x.lines]));
  for (const x of scenes) { const l = tr.get(x.n); if (!l || l.length !== linesOf(x).length || l.some((t) => !String(t).trim())) throw new Error(`La traducción de la escena ${x.n} no conserva sus planos`); }
  // deno-lint-ignore no-explicit-any
  const shotsTr = (x: any) => { const l = tr.get(x.n)!; return (x.shots ?? []).map((sh: any, k: number) => ({ ...sh, line: l[k] })); };
  const script = {
    ...(src.script ?? {}), overlay: undefined, chapters: undefined, director: undefined, title: out.title, description: out.description, tags: out.tags,
    // deno-lint-ignore no-explicit-any
    scenes: scenes.map((x) => ({ narration: tr.get(x.n)!.join(" "), shots: shotsTr(x).map((sh: any) => ({ line: sh.line, visual_type: sh.visual_type, visual_prompt: sh.visual_prompt, stock_query: sh.stock_query, archive_query: sh.archive_query, reframe: sh.reframe })), sfx: x.sfx_prompt ?? "", keywords: [] })),
  };
  const { data: dv, error } = await sb.from("videos").insert({ channel_id: tch.id, engine: src.engine, status: "producing", stage: "Volviendo a montar", progress: 2, format: src.format, target_minutes: src.target_minutes, derived: "dub", parent_id: src.id, title: out.title.slice(0, 100), idea_title: out.title.slice(0, 100), description: out.description, tags: out.tags ?? [], sources: src.sources ?? [], script, music_url: src.music_url, ai_disclosure: src.ai_disclosure, usage: {} }).select("id").single();
  if (error) throw new Error(error.message);
  const rows = scenes.map((x) => { const { id: _i, video_id: _v, ...rest } = x; return { ...rest, video_id: dv.id, narration: tr.get(x.n)!.join(" "), shots: shotsTr(x), keywords: [], audio_url: null, audio_duration: null, words: null }; });
  const { error: e2 } = await sb.from("scenes").insert(rows);
  if (e2) throw new Error(e2.message);
  await enqueue("voice", { video_id: dv.id, payload: { cont: true } });
  await log({ ...job, video_id: dv.id }, `Doblaje al ${lang} de «${src.title}»: «${out.title}». Solo se genera la voz nueva.`);
}
