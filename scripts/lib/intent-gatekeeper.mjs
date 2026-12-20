import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyUtteranceIntent, detectReplyLanguage, resolveLanguageMeta } from './gemini-live-ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_STT_SCRIPT = path.resolve(__dirname, '..', 'live', 'local_stt.py');

export const LISTEN_MODES = ['smart_local', 'smart_cloud_lite', 'always_on'];
export const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
export const DEFAULT_CLOUD_GATE_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_WAKE_WORD = 'Nova';

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Detect a force-wake name (default "Nova") either standalone ("Hey Nova", "Nova")
 * or inline with a command ("Nova, help me create a sales order").
 * Returns `{ matched: false }` or `{ matched: true, standalone: boolean, remainder: string }`.
 */
const GREETING_ONLY_RE = /^(?:hey|hi|ok|okay|yo|listen|please|hej|hall[aå]|tjena)[,.:;!?\-\s]*$/iu;

export function matchWakeWord(transcript, wakeWord = DEFAULT_WAKE_WORD) {
  const cleanWake = String(wakeWord || '').trim();
  const raw = String(transcript || '').trim();
  if (!cleanWake || !raw) return { matched: false, standalone: false, remainder: raw };

  const escaped = escapeRegex(cleanWake);
  // 1. Optional greeting (with optional comma/pause) + wake word at the start ("Hey, Nova.", "Hej Nova ...", "Nova ...")
  const startRe = new RegExp(
    `^(?:(?:hey|hi|ok|okay|yo|listen|please|hej|hall[aå]|tjena)[,.:;!?\\-\\s]+)?${escaped}(?![\\p{L}\\p{N}])[,.:;!?\\-\\s]*([\\s\\S]*)$`,
    'iu',
  );
  const mStart = raw.match(startRe);
  if (mStart) {
    const remainder = String(mStart[1] || '').trim();
    const isStandalone = remainder.length < 2 || GREETING_ONLY_RE.test(remainder);
    return { matched: true, standalone: isStandalone, remainder: isStandalone ? '' : remainder };
  }

  // 2. Wake word anywhere as a standalone word (e.g. "Could you help me, Nova?")
  const anywhereRe = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu');
  if (anywhereRe.test(raw)) {
    const stripped = raw
      .replace(new RegExp(`[,.:;!?\\-\\s]*(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])[,.:;!?\\-\\s]*`, 'giu'), ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const isStandalone = stripped.length < 2 || GREETING_ONLY_RE.test(stripped);
    return { matched: true, standalone: isStandalone, remainder: isStandalone ? '' : stripped };
  }

  return { matched: false, standalone: false, remainder: raw };
}

export function normalizeListenMode(mode) {
  const m = String(mode || 'always_on').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (m === 'smart_local' || m === 'local' || m === 'ollama' || m === 'smart') return 'smart_local';
  if (m === 'smart_cloud_lite' || m === 'cloud_lite' || m === 'cloud' || m === 'lite') return 'smart_cloud_lite';
  return 'always_on';
}

/**
 * Compute RMS amplitude (0..32768) of a 16-bit signed little-endian mono PCM buffer.
 */
export function computePcm16Rms(buf) {
  if (!buf || buf.length < 2) return 0;
  const samples = Math.floor(buf.length / 2);
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < samples; i += 2) {
    const s = buf.readInt16LE(i * 2);
    sumSq += s * s;
    count++;
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

/**
 * Wrap raw 16kHz 16-bit mono PCM bytes in a standard 44-byte RIFF/WAVE header.
 */
export function pcm16ToWav(pcmBuffer, sampleRate = 16000) {
  const dataLen = pcmBuffer?.length || 0;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20);  // PCM format
  header.writeUInt16LE(1, 22);  // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32);  // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLen, 40);
  return dataLen > 0 ? Buffer.concat([header, pcmBuffer]) : header;
}

/**
 * Streaming, adaptive-noise-floor Voice Activity Detection (VAD) segmenter.
 *
 * Operates directly on the 100ms 16kHz PCM chunks from `pcm_audio_io.py`:
 *  - Learns ambient room noise floor automatically while silent.
 *  - Keeps a 500ms pre-roll ring buffer so the first syllable is never clipped.
 *  - Emits discrete utterance PCM buffers after `silenceEndMs` of quiet.
 *  - Pure, deterministic, zero external dependencies.
 */
export class VoiceActivitySegmenter {
  constructor({
    chunkMs = 100,
    minSpeechRms = 400,
    snrMultiplier = 2.5,
    preRollChunks = 4,
    silenceEndMs = 450,
    minSpeechMs = 200,
    maxSpeechMs = 16000,
    speechProgressMs = 600,
    onUtterance = null,
    onSpeechState = null,
    onSpeechProgress = null,
  } = {}) {
    this.chunkMs = chunkMs;
    this.minSpeechRms = minSpeechRms;
    this.snrMultiplier = snrMultiplier;
    this.preRollChunks = preRollChunks;
    this.silenceEndMs = silenceEndMs;
    this.minSpeechMs = minSpeechMs;
    this.maxSpeechMs = maxSpeechMs;
    this.speechProgressMs = Math.max(200, Number(speechProgressMs) || 600);
    this.onUtterance = onUtterance;
    this.onSpeechState = onSpeechState;
    this.onSpeechProgress = onSpeechProgress;

    this.noiseFloor = 120;
    this.preRoll = [];
    this.activeChunks = [];
    this.inSpeech = false;
    this.progressFired = false;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.peakRms = 0;
  }

  getThreshold() {
    return Math.max(this.minSpeechRms, this.noiseFloor * this.snrMultiplier);
  }

  push(pcmChunk) {
    if (!pcmChunk || pcmChunk.length < 2) return null;
    const chunk = Buffer.from(pcmChunk);
    const rms = computePcm16Rms(chunk);
    const threshold = this.getThreshold();
    const isVoice = rms >= threshold;

    if (!this.inSpeech) {
      if (isVoice) {
        this.inSpeech = true;
        this.progressFired = false;
        this.speechMs = this.chunkMs;
        this.silenceMs = 0;
        this.peakRms = rms;
        this.activeChunks = [...this.preRoll, chunk];
        this.preRoll = [];
        this.onSpeechState?.(true);
      } else {
        // Slowly adapt noise floor downward/upward during quiet periods (capped so loud fans don't deafen VAD)
        const clamped = Math.min(rms, 900);
        this.noiseFloor = this.noiseFloor * 0.92 + clamped * 0.08;
        this.preRoll.push(chunk);
        if (this.preRoll.length > this.preRollChunks) {
          this.preRoll.shift();
        }
      }
      return null;
    }

    // Currently inside a speech segment
    this.activeChunks.push(chunk);
    if (rms > this.peakRms) this.peakRms = rms;

    if (isVoice) {
      this.speechMs += this.chunkMs;
      this.silenceMs = 0;
      if (!this.progressFired && this.speechMs >= this.speechProgressMs) {
        this.progressFired = true;
        this.onSpeechProgress?.({ speechMs: this.speechMs, peakRms: Math.round(this.peakRms) });
      }
    } else {
      this.silenceMs += this.chunkMs;
    }

    const totalMs = this.activeChunks.length * this.chunkMs;
    if (this.silenceMs >= this.silenceEndMs || totalMs >= this.maxSpeechMs) {
      return this.#finalize();
    }
    return null;
  }

  flush() {
    if (!this.inSpeech) return null;
    return this.#finalize();
  }

  reset() {
    this.inSpeech = false;
    this.progressFired = false;
    this.preRoll = [];
    this.activeChunks = [];
    this.speechMs = 0;
    this.silenceMs = 0;
    this.peakRms = 0;
  }

  #finalize() {
    const chunks = this.activeChunks;
    const speechMs = this.speechMs;
    const peakRms = this.peakRms;
    const noiseFloor = Math.round(this.noiseFloor);
    this.inSpeech = false;
    this.progressFired = false;
    this.activeChunks = [];
    this.speechMs = 0;
    this.silenceMs = 0;
    this.peakRms = 0;
    this.onSpeechState?.(false);

    if (speechMs < this.minSpeechMs || chunks.length === 0) {
      return null;
    }
    const pcm = Buffer.concat(chunks);
    const result = {
      pcm,
      durationMs: chunks.length * this.chunkMs,
      speechMs,
      peakRms: Math.round(peakRms),
      noiseFloor,
    };
    this.onUtterance?.(result);
    return result;
  }
}

const PREFERRED_OLLAMA_PREFIXES = [
  'llama3.2:1b',
  'llama3.2:3b',
  'qwen2.5:1.5b',
  'qwen2.5:3b',
  'qwen3:1.7b',
  'qwen3:4b',
  'gemma3:1b',
  'gemma3:4b',
  'phi4-mini',
  'phi3:mini',
  'llama3.2',
  'llama3:8b',
  'qwen2.5:7b',
  'mistral:7b',
];

export function pickBestOllamaClassifierModel(models = [], preferred = '') {
  const names = (Array.isArray(models) ? models : [])
    .map((m) => (typeof m === 'string' ? m : m?.name))
    .filter(Boolean);
  if (names.length === 0) return '';

  const pref = String(preferred || '').trim().toLowerCase();
  if (pref) {
    const exact = names.find((n) => n.toLowerCase() === pref);
    if (exact) return exact;
    const prefix = names.find((n) => n.toLowerCase().startsWith(pref));
    if (prefix) return prefix;
  }

  for (const target of PREFERRED_OLLAMA_PREFIXES) {
    const hit = names.find((n) => n.toLowerCase() === target || n.toLowerCase().startsWith(`${target}:`) || n.toLowerCase().startsWith(target));
    if (hit) return hit;
  }

  // Fallback: pick smallest model by size metadata if available, else first model
  const objects = (Array.isArray(models) ? models : []).filter((m) => m && typeof m === 'object' && m.name);
  if (objects.length > 0) {
    const sorted = [...objects].sort((a, b) => (Number(a.size) || Infinity) - (Number(b.size) || Infinity));
    return sorted[0].name;
  }
  return names[0];
}

export async function detectOllamaStatus({
  host = DEFAULT_OLLAMA_HOST,
  preferredModel = '',
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanHost = String(host || DEFAULT_OLLAMA_HOST).replace(/\/+$/, '');
  if (typeof fetchImpl !== 'function') {
    return { available: false, host: cleanHost, models: [], selectedModel: '', error: 'fetch unavailable' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${cleanHost}/api/tags`, { signal: ctrl.signal });
    if (!res.ok) {
      return { available: false, host: cleanHost, models: [], selectedModel: '', error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const rawModels = Array.isArray(data?.models) ? data.models : [];
    const names = rawModels.map((m) => m.name).filter(Boolean);
    const selectedModel = pickBestOllamaClassifierModel(rawModels, preferredModel);
    return {
      available: names.length > 0,
      running: true,
      host: cleanHost,
      models: names,
      selectedModel,
    };
  } catch (err) {
    return {
      available: false,
      running: false,
      host: cleanHost,
      models: [],
      selectedModel: '',
      error: err?.name === 'AbortError' ? 'timeout' : (err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function resolveLocalSttLauncher() {
  if (!fs.existsSync(LOCAL_STT_SCRIPT)) {
    throw new Error(`Missing local STT worker script at "${LOCAL_STT_SCRIPT}".`);
  }
  const uvCheck = spawnSync('uv', ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (uvCheck.status === 0) {
    return {
      cmd: 'uv',
      args: ['run', '--quiet', '--no-project', '--script', LOCAL_STT_SCRIPT],
    };
  }
  for (const c of [{ cmd: 'python', args: [] }, { cmd: 'py', args: ['-3'] }, { cmd: 'python3', args: [] }]) {
    const res = spawnSync(c.cmd, [...c.args, '-c', 'import faster_whisper, numpy; print("OK")'], {
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
    });
    if (res.status === 0 && (res.stdout || '').includes('OK')) {
      return { cmd: c.cmd, args: [...c.args, '-u', LOCAL_STT_SCRIPT] };
    }
  }
  throw new Error('Local STT requires `uv` (recommended) or Python 3.10+ with `faster-whisper` and `numpy`.');
}

/**
 * Persistent local faster-whisper NDJSON subprocess.
 */
export class LocalSttWorker {
  constructor({ env = process.env, model = '' } = {}) {
    this.env = env;
    this.model = model || env.COMPUTER_USE_WHISPER_MODEL || 'base';
    this.proc = null;
    this.startPromise = null;
    this.pending = new Map();
    this.seq = 0;
    this.readyInfo = null;
    this.closed = false;
  }

  isReady() {
    return Boolean(this.readyInfo?.ready && this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  async ensureStarted() {
    if (this.closed) throw new Error('LocalSttWorker is closed.');
    if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.startPromise) {
      return this.startPromise;
    }

    const launcher = resolveLocalSttLauncher();
    const childEnv = {
      ...this.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      COMPUTER_USE_WHISPER_MODEL: this.model,
    };

    this.startPromise = new Promise((resolve, reject) => {
      const child = spawn(launcher.cmd, launcher.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: childEnv,
      });
      this.proc = child;
      let stdoutBuf = '';
      let settled = false;
      let stderrLog = '';

      // Prevent unhandled EPIPE on child stdin if the worker exits mid-write.
      child.stdin.on('error', () => {});

      // First run via uv may download faster-whisper wheels + base model (~74MB), so allow generous startup timeout.
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (this.proc === child) {
            this.proc = null;
            this.readyInfo = null;
            this.startPromise = null;
          }
          try { child.kill(); } catch {}
          reject(new Error(`Local STT worker timed out starting. ${stderrLog.trim()}`));
        }
      }, 180000);

      child.stderr.on('data', (chunk) => {
        stderrLog += chunk.toString('utf8');
        if (stderrLog.length > 4096) stderrLog = stderrLog.slice(-4096);
      });

      child.stdout.on('data', (chunk) => {
        if (this.proc !== child && settled) return;
        stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!settled && msg.ready !== undefined) {
            settled = true;
            clearTimeout(timer);
            if (msg.ready) {
              this.readyInfo = msg;
              resolve(msg);
            } else {
              reject(new Error(msg.error || 'Local STT failed to initialize.'));
            }
            continue;
          }
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.ok) p.resolve(msg);
            else p.reject(new Error(msg.error || 'Local STT error'));
          }
        }
      });

      child.on('error', (err) => {
        if (this.proc === child) {
          this.proc = null;
          this.readyInfo = null;
          this.startPromise = null;
          for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(err);
          }
          this.pending.clear();
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('exit', (code) => {
        if (this.proc === child) {
          this.proc = null;
          this.readyInfo = null;
          this.startPromise = null;
          for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error(`Local STT worker exited (code=${code}).`));
          }
          this.pending.clear();
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Local STT worker exited early (code=${code}). ${stderrLog.trim()}`));
        }
      });
    });

    return this.startPromise;
  }

  async transcribe(pcmBuffer, { language = null, timeoutMs = 15000 } = {}) {
    await this.ensureStarted();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Local STT transcription timed out.'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(
          `${JSON.stringify({ id, cmd: 'transcribe', pcmBase64: pcmBuffer.toString('base64'), language })}\n`,
        );
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async close() {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    this.readyInfo = null;
    this.startPromise = null;
    if (!proc || proc.exitCode !== null) return;
    try {
      proc.stdin?.write(`${JSON.stringify({ id: ++this.seq, cmd: 'quit' })}\n`);
      proc.stdin?.end();
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { if (proc.exitCode === null) proc.kill(); } catch {}
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

const GATEKEEPER_SYSTEM_PROMPT = [
  'You are a fast intent gatekeeper for an ambient desktop AI assistant named Nova (Antigravity Computer Use).',
  'The user has an open microphone while working across desktop apps AND web apps (ERP, CRM, browsers, Word, Excel, Paint, Calculator, email, IDEs). They may occasionally talk to someone else in the room or take a phone call, OR speak naturally to the AI without saying a wake word.',
  'Decide whether the latest spoken utterance is DIRECTED AT THE AI ASSISTANT (to help with a task, operate the computer/web app, or answer a question) OR is clearly an unrelated side conversation with another human.',
  '',
  'Return ONLY ONE valid JSON object:',
  '{"addressed_to_ai": boolean, "intent": "action" | "question" | "ignore", "confidence": 0.0..1.0, "reason": "brief <=12 words"}',
  '',
  'RULES (English & Swedish):',
  '1. "action" (addressed_to_ai: true): ANY request asking the AI to help with or perform work on the computer or in a web app/ERP/browser — including:',
  '   - Business/web workflows: "help me create a sales order", "let\'s fill out this form", "create a new invoice", "look up customer X", "add a line item", "submit this order", "go to the dashboard", "open this link", "search for..."',
  '   - Desktop controls: open/close/focus apps, click, type, edit text, change font/size/color, draw, calculate, resize windows, scroll, save, undo, switch talkback/mute/guidance mode, walk me through / show me where to click, automate a workflow, point-and-speak ("click this", "open this arrow", "remember this as Main Menu"), or number badges ("show numbers", "click 12", "12").',
  '   - Collaborative phrasing: "can you help me...", "help me...", "could you...", "please...", "let\'s...", "kan du hjälpa mig...", "skapa en order..."',
  '   - Short follow-ups during an active conversation ("undo", "bigger", "yes", "next", "click save", "18").',
  '2. "question" (addressed_to_ai: true): Direct questions aimed at the AI about the screen, a webpage/ERP record, math/calculations ("what is 9 times 8?"), an error, or a factual question.',
  '3. "ignore" (addressed_to_ai: false): ONLY clearly unrelated human-to-human side conversations ("hey did you get milk?", "I\'ll call you in 10 minutes", "want some coffee?", "good morning guys", phone calls), background TV/video chatter, or meaningless filler noises ("uh", "hmm").',
  '4. Do NOT ignore genuine requests to help with work on screen (like creating an order, editing a document, or navigating a web app) just because they sound conversational!',
].join('\n');

// Common Whisper hallucinations on brief non-speech coughs/clicks
const WHISPER_NOISE_HALLUCINATIONS = new Set([
  'thank you',
  'thank you.',
  'thanks',
  'thanks.',
  'thanks for watching',
  'thanks for watching.',
  'you',
  'you.',
  'bye',
  'bye.',
  'mm',
  'hmm',
  'uh',
  'um',
  'tack',
  'tack.',
  'tack för att ni tittade',
  'subtitles by',
]);

function parseDecisionJson(rawText, fallbackTranscript = '') {
  const txt = String(rawText || '').trim();
  const jsonMatch = txt.match(/\{[\s\S]*\}/);
  let parsed = null;
  if (jsonMatch) {
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {}
  }
  if (!parsed || typeof parsed !== 'object') {
    return {
      addressed_to_ai: false,
      intent: 'ignore',
      confidence: 0,
      reason: 'Unparseable classifier output',
      transcript: fallbackTranscript,
    };
  }
  const transcript = String(parsed.transcript ?? fallbackTranscript ?? '').trim();
  const language = parsed.language ? String(parsed.language).trim().toLowerCase() : null;
  let intent = String(parsed.intent || 'ignore').trim().toLowerCase();
  if (!['action', 'question', 'ignore'].includes(intent)) {
    intent = parsed.addressed_to_ai ? (classifyUtteranceIntent(transcript) === 'question' ? 'question' : 'action') : 'ignore';
  }
  const addressed = Boolean(parsed.addressed_to_ai) && intent !== 'ignore';
  const confidence = Math.max(0, Math.min(1, Number(parsed.confidence ?? (addressed ? 0.8 : 0.8)) || 0));
  return {
    addressed_to_ai: addressed,
    intent: addressed ? intent : 'ignore',
    confidence: Math.round(confidence * 100) / 100,
    reason: String(parsed.reason || '').slice(0, 120),
    transcript,
    ...(language ? { language } : {}),
  };
}

/**
 * Pluggable local-first Intent Gatekeeper.
 *
 * - `smart_local`: Local VAD -> faster-whisper STT -> local Ollama (`llama3.2:3b` etc.) -> $0 cloud tokens when ignored!
 * - `smart_cloud_lite`: Local VAD -> single-shot `gemini-3.5-flash-lite` inline WAV STT+Intent (for users without Ollama).
 * - `always_on`: Disabled (direct streaming).
 */
export class IntentGatekeeper {
  constructor({
    mode = 'smart_local',
    ollamaHost = DEFAULT_OLLAMA_HOST,
    ollamaModel = '',
    whisperModel = '',
    apiKey = '',
    cloudGateModel = DEFAULT_CLOUD_GATE_MODEL,
    wakeWord = DEFAULT_WAKE_WORD,
    language = 'auto',
    forceListenWindowMs = 15000,
    activeLatchMs = 20000,
    minConfidence = 0.52,
    env = process.env,
    fetchImpl = globalThis.fetch,
    sttWorker = null,
    onEvent = null,
  } = {}) {
    this.mode = normalizeListenMode(mode);
    this.ollamaHost = String(ollamaHost || env.COMPUTER_USE_OLLAMA_HOST || DEFAULT_OLLAMA_HOST).replace(/\/+$/, '');
    this.preferredOllamaModel = ollamaModel || env.COMPUTER_USE_OLLAMA_MODEL || '';
    this.ollamaModel = this.preferredOllamaModel;
    this.ollamaAvailable = false;
    this.ollamaModels = [];
    this.whisperModel = whisperModel || env.COMPUTER_USE_WHISPER_MODEL || 'base';
    this.apiKey = apiKey;
    this.cloudGateModel = cloudGateModel || env.COMPUTER_USE_GATE_MODEL || DEFAULT_CLOUD_GATE_MODEL;
    this.wakeWord = wakeWord !== undefined && wakeWord !== null ? String(wakeWord).trim() : String(env.COMPUTER_USE_WAKE_WORD ?? DEFAULT_WAKE_WORD).trim();
    this.preferredLanguage = resolveLanguageMeta(language || env.COMPUTER_USE_LANGUAGE || 'auto');
    this.lastUserLanguage = this.preferredLanguage;
    this.forceListenWindowMs = Math.max(4000, Number(forceListenWindowMs) || 15000);
    this.forceListenUntilMs = 0;
    this.activeLatchMs = Math.max(3000, Number(activeLatchMs) || 20000);
    this.minConfidence = Math.max(0.2, Math.min(0.95, Number(minConfidence) || 0.52));
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.sttWorker = sttWorker;
    this.ownsSttWorker = !sttWorker;
    this.onEvent = onEvent;

    this.effectiveProvider = this.mode === 'always_on' ? 'always_on' : this.mode;
    this.lastAiActivityTs = 0;
    this.history = [];
    this.ignoredCount = 0;
    this.acceptedCount = 0;
    this.sttError = null;
    this.ollamaWarmed = false;
    this.closed = false;
  }

  isInActiveLatch(now = Date.now()) {
    return this.lastAiActivityTs > 0 && now - this.lastAiActivityTs <= this.activeLatchMs;
  }

  isWakeArmed(now = Date.now()) {
    return this.forceListenUntilMs > now;
  }

  armWakeWord(now = Date.now()) {
    this.forceListenUntilMs = now + this.forceListenWindowMs;
    this.lastAiActivityTs = now;
    return this.forceListenUntilMs;
  }

  clearWakeArmed() {
    this.forceListenUntilMs = 0;
  }

  setWakeWord(word) {
    this.wakeWord = String(word ?? '').trim();
    return this.wakeWord;
  }

  touchAiActivity(now = Date.now()) {
    this.lastAiActivityTs = now;
  }

  clearHistory() {
    this.history = [];
    this.lastAiActivityTs = 0;
    this.forceListenUntilMs = 0;
  }

  recordHistory(role, text, decision = null, now = Date.now()) {
    const clean = String(text || '').trim();
    if (!clean) return;
    this.history.push({ role, text: clean.slice(0, 220), decision, ts: now });
    if (this.history.length > 6) {
      this.history.splice(0, this.history.length - 6);
    }
    if (role === 'ai' || (role === 'user' && decision && decision !== 'ignore')) {
      this.lastAiActivityTs = now;
    }
  }

  getStatus() {
    return {
      mode: this.mode,
      effectiveProvider: this.effectiveProvider,
      ollamaHost: this.ollamaHost,
      ollamaAvailable: this.ollamaAvailable,
      ollamaModel: this.ollamaModel || null,
      ollamaModels: this.ollamaModels,
      whisperModel: this.whisperModel,
      sttReady: Boolean(this.sttWorker?.isReady?.()),
      sttDevice: this.sttWorker?.readyInfo?.device || null,
      sttError: this.sttError,
      cloudGateModel: this.cloudGateModel,
      wakeWord: this.wakeWord || null,
      wakeArmed: this.isWakeArmed(),
      inActiveLatch: this.isInActiveLatch(),
      ignoredCount: this.ignoredCount,
      acceptedCount: this.acceptedCount,
    };
  }

  async initialize() {
    if (this.mode === 'always_on') {
      this.effectiveProvider = 'always_on';
      return this.getStatus();
    }

    const ollama = await detectOllamaStatus({
      host: this.ollamaHost,
      preferredModel: this.preferredOllamaModel,
      fetchImpl: this.fetchImpl,
    });
    if (this.closed) return this.getStatus();
    this.ollamaAvailable = ollama.available;
    this.ollamaModels = ollama.models;
    if (ollama.selectedModel) {
      this.ollamaModel = ollama.selectedModel;
    }

    if (this.mode === 'smart_local') {
      if (this.ollamaAvailable && this.ollamaModel) {
        this.effectiveProvider = 'smart_local';
        if (!this.sttWorker) {
          this.sttWorker = new LocalSttWorker({ env: this.env, model: this.whisperModel });
          this.ownsSttWorker = true;
        }
        // Warm up both local STT and Ollama model in background so first command is snappy!
        this.sttWorker.ensureStarted().then((info) => {
          if (this.closed) return;
          this.sttError = null;
          this.onEvent?.({
            event: 'status',
            message: `Smart Local Listener ready: faster-whisper (${info.model}/${info.device}) + Ollama (${this.ollamaModel}).`,
          });
        }).catch((err) => {
          if (this.closed) return;
          this.sttError = err?.message || String(err);
          if (this.apiKey) {
            this.effectiveProvider = 'smart_cloud_lite';
            this.onEvent?.({
              event: 'status',
              message: `Local Whisper unavailable (${this.sttError}); automatically using Cloud Lite gatekeeper (${this.cloudGateModel}).`,
            });
          } else {
            this.onEvent?.({ event: 'error', code: 'LOCAL_STT_ERROR', message: this.sttError });
          }
        });
        this.#warmOllamaModel().catch(() => {});
      } else if (this.apiKey) {
        this.effectiveProvider = 'smart_cloud_lite';
        this.onEvent?.({
          event: 'status',
          message: `Local Ollama not detected on ${this.ollamaHost}; falling back to Cloud Lite gatekeeper (${this.cloudGateModel}).`,
        });
      } else {
        throw new Error(
          `Smart Local mode requires Ollama running at ${this.ollamaHost} with a local model (e.g. llama3.2:3b) or GEMINI_API_KEY for cloud fallback.`,
        );
      }
    } else if (this.mode === 'smart_cloud_lite') {
      this.effectiveProvider = 'smart_cloud_lite';
    }

    return this.getStatus();
  }

  async #warmOllamaModel() {
    if (!this.ollamaAvailable || !this.ollamaModel || typeof this.fetchImpl !== 'function') return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      await this.fetchImpl(`${this.ollamaHost}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          model: this.ollamaModel,
          stream: false,
          keep_alive: '30m',
          options: { num_predict: 1 },
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      this.ollamaWarmed = true;
    } finally {
      clearTimeout(timer);
    }
  }

  #buildContextPrompt(transcript, { activeWindow = null, now = Date.now() } = {}) {
    const winLine = activeWindow
      ? `Active window: "${activeWindow.title || ''}" (process: ${activeWindow.processName || 'unknown'})`
      : 'Active window: unknown';
    const inLatch = this.isInActiveLatch(now);
    const latchLine = inLatch
      ? `Active AI conversation: YES (last AI interaction ${Math.round((now - this.lastAiActivityTs) / 1000)}s ago — short follow-ups like "undo", "bigger", "yes", "make it 20" likely address the AI).`
      : 'Active AI conversation: NO (idle standby — ignore side chatter unless clearly directed at the assistant).';

    const recent = this.history.slice(-4);
    const histBlock =
      recent.length > 0
        ? 'Recent context:\n' +
          recent.map((h) => `- ${h.role === 'ai' ? 'AI' : 'User'}${h.decision ? ` [${h.decision}]` : ''}: "${h.text}"`).join('\n')
        : 'Recent context: none';

    const uttLine = transcript !== null ? `Latest spoken utterance: "${transcript}"` : 'Classify the attached spoken audio clip.';
    return [winLine, latchLine, histBlock, '', uttLine].join('\n');
  }

  async classifyTextWithOllama(transcript, { activeWindow = null, now = Date.now(), timeoutMs = null } = {}) {
    const t0 = Date.now();
    const effectiveTimeout = timeoutMs ?? (this.ollamaWarmed ? 12000 : 45000);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), effectiveTimeout);
    try {
      const res = await this.fetchImpl(`${this.ollamaHost}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          model: this.ollamaModel,
          stream: false,
          format: 'json',
          keep_alive: '30m',
          options: { temperature: 0, num_predict: 96 },
          messages: [
            { role: 'system', content: GATEKEEPER_SYSTEM_PROMPT },
            { role: 'user', content: this.#buildContextPrompt(transcript, { activeWindow, now }) },
          ],
        }),
      });
      if (!res.ok) {
        throw new Error(`Ollama returned HTTP ${res.status}`);
      }
      const data = await res.json();
      this.ollamaWarmed = true;
      const raw = data?.message?.content || '';
      const decision = parseDecisionJson(raw, transcript);
      return {
        ...decision,
        provider: `ollama:${this.ollamaModel}`,
        classifyMs: Date.now() - t0,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async classifyAudioWithCloudLite(pcmBuffer, { activeWindow = null, now = Date.now(), timeoutMs = 10000 } = {}) {
    if (!this.apiKey) {
      throw new Error('GEMINI_API_KEY is required for smart_cloud_lite gatekeeper.');
    }
    const t0 = Date.now();
    const wav = pcm16ToWav(pcmBuffer, 16000);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.cloudGateModel)}:generateContent`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const prompt = [
        GATEKEEPER_SYSTEM_PROMPT,
        'Also include "transcript" (verbatim spoken text, or "" if only noise/silence) and "language" (2-letter ISO-639-1 code of the spoken language, e.g. "en", "sv", "de").',
        '',
        this.#buildContextPrompt(null, { activeWindow, now }),
      ].join('\n');

      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        signal: ctrl.signal,
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } },
              ],
            },
          ],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 160,
            responseMimeType: 'application/json',
          },
        }),
      });
      if (!res.ok) {
        throw new Error(`Cloud gatekeeper HTTP ${res.status}`);
      }
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      const decision = parseDecisionJson(rawText, '');
      return {
        ...decision,
        provider: `cloud:${this.cloudGateModel}`,
        classifyMs: Date.now() - t0,
      };
    } catch (err) {
      const safe = String(err?.message || err).replace(/([?&]key=)[^&\s]+/gi, '$1<redacted>');
      throw new Error(safe);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * End-to-end audio utterance evaluation: VAD PCM buffer -> STT -> Intent Decision.
   */
  async evaluateAudioUtterance(pcmBuffer, { activeWindow = null, speechMs = 0, peakRms = 0, hasActiveBadges = false, now = Date.now() } = {}) {
    const t0 = Date.now();
    let result;
    const isBadgeSelectionUtterance = (txt) => {
      if (!hasActiveBadges) return false;
      const clean = String(txt || '').trim();
      return (
        /^(?:(?:click|press|number|badge|select|klicka|nummer|ta|välj)\s+)?#?(?:[1-9]|[1-5]\d|60)[.!?,]*$/i.test(clean) ||
        /^(?:hide|clear|dismiss|close|dölj|rensa)\s+(?:the\s+)?(?:numbers?|badges?|nummer)[.!?,]*$/i.test(clean)
      );
    };

    const applyCloudShortcuts = (cloudRes) => {
      if (!cloudRes?.transcript) return null;
      if (isBadgeSelectionUtterance(cloudRes.transcript)) {
        this.clearWakeArmed();
        cloudRes.addressed_to_ai = true;
        cloudRes.badgeTriggered = true;
        cloudRes.intent = 'action';
        cloudRes.confidence = 1.0;
        cloudRes.reason = 'Active number badge selection';
        return null;
      }
      const wakeMatch = matchWakeWord(cloudRes.transcript, this.wakeWord);
      if (wakeMatch.matched) {
        if (wakeMatch.standalone) {
          this.armWakeWord(now);
          return {
            addressed_to_ai: false,
            wakeArmed: true,
            wakeWord: this.wakeWord,
            intent: 'wake',
            confidence: 1.0,
            reason: `Wake word "${this.wakeWord}" armed for next command`,
            transcript: cloudRes.transcript,
            provider: `wake:${this.wakeWord}`,
            totalMs: cloudRes.totalMs,
          };
        }
        this.clearWakeArmed();
        const inferred = classifyUtteranceIntent(wakeMatch.remainder);
        cloudRes.addressed_to_ai = true;
        cloudRes.wakeTriggered = true;
        cloudRes.transcript = wakeMatch.remainder;
        cloudRes.intent = inferred === 'question' ? 'question' : 'action';
        cloudRes.confidence = 1.0;
        cloudRes.reason = `Forced via wake word "${this.wakeWord}"`;
      } else if (this.isWakeArmed(now)) {
        this.clearWakeArmed();
        const inferred = classifyUtteranceIntent(cloudRes.transcript);
        cloudRes.addressed_to_ai = true;
        cloudRes.wakeTriggered = true;
        cloudRes.intent = inferred === 'question' ? 'question' : 'action';
        cloudRes.confidence = 1.0;
        cloudRes.reason = `Forced by armed wake word "${this.wakeWord}"`;
      }
      return null;
    };

    if (this.effectiveProvider === 'smart_local') {
      if (!this.sttWorker) {
        this.sttWorker = new LocalSttWorker({ env: this.env, model: this.whisperModel });
        this.ownsSttWorker = true;
      }
      try {
        const stt = await this.sttWorker.transcribe(pcmBuffer, {
          language: this.preferredLanguage?.code || null,
        });
        const transcript = String(stt?.text || '').trim();
        const norm = transcript.toLowerCase().replace(/[^\p{L}\p{N}\s.]/gu, '').trim();
        const resolveTurnLang = (textForLang) =>
          detectReplyLanguage(textForLang, {
            sttLanguage: stt?.language || null,
            sttLanguageProb: stt?.languageProb ?? null,
            preferredLanguage: this.preferredLanguage,
            fallbackLanguage: this.lastUserLanguage,
          });

        // When Number Badges [1..N] are actively displayed on screen, immediately accept
        // bare numbers like "4" or "click 12" with 0ms classifier bypass!
        if (transcript && isBadgeSelectionUtterance(transcript)) {
          this.clearWakeArmed();
          const langMeta = resolveTurnLang(transcript);
          if (langMeta) this.lastUserLanguage = langMeta;
          this.acceptedCount++;
          this.recordHistory('user', transcript, 'action', now);
          return {
            addressed_to_ai: true,
            badgeTriggered: true,
            intent: 'action',
            confidence: 1.0,
            reason: 'Active number badge selection',
            transcript,
            language: langMeta?.code || null,
            languageName: langMeta?.name || null,
            languageProb: stt?.languageProb ?? null,
            provider: 'number-badge-fastpath',
            sttMs: stt?.durationMs ?? 0,
            classifyMs: 0,
            totalMs: Date.now() - t0,
          };
        }

        // Filter empty audio or classic short Whisper noise hallucinations
        if (!transcript || transcript.length < 2 || (WHISPER_NOISE_HALLUCINATIONS.has(norm) && !this.isInActiveLatch(now) && !this.isWakeArmed(now))) {
          return {
            addressed_to_ai: false,
            intent: 'ignore',
            confidence: 0.99,
            reason: 'Empty or ambient noise',
            transcript,
            provider: `local-stt:${this.whisperModel}`,
            sttMs: stt?.durationMs ?? 0,
            classifyMs: 0,
            totalMs: Date.now() - t0,
          };
        }

        // Force-wake override (default "Nova"):
        // 1) Standalone "Nova" / "Hey Nova" -> arms a 15s forced-listen window for the next utterance!
        // 2) Inline "Nova, help me create a sales order" -> bypasses classifier (0ms, never ignored)!
        const wakeMatch = matchWakeWord(transcript, this.wakeWord);
        if (wakeMatch.matched) {
          if (wakeMatch.standalone) {
            this.armWakeWord(now);
            return {
              addressed_to_ai: false,
              wakeArmed: true,
              wakeWord: this.wakeWord,
              intent: 'wake',
              confidence: 1.0,
              reason: `Wake word "${this.wakeWord}" armed for next command`,
              transcript,
              provider: `wake:${this.wakeWord}`,
              sttMs: stt?.durationMs ?? 0,
              classifyMs: 0,
              totalMs: Date.now() - t0,
            };
          }
          this.clearWakeArmed();
          const inferred = classifyUtteranceIntent(wakeMatch.remainder);
          const wakeIntent = inferred === 'question' ? 'question' : 'action';
          const langMeta = resolveTurnLang(wakeMatch.remainder);
          if (langMeta) this.lastUserLanguage = langMeta;
          this.acceptedCount++;
          this.recordHistory('user', wakeMatch.remainder, wakeIntent, now);
          return {
            addressed_to_ai: true,
            wakeTriggered: true,
            wakeWord: this.wakeWord,
            intent: wakeIntent,
            confidence: 1.0,
            reason: `Forced via wake word "${this.wakeWord}"`,
            transcript: wakeMatch.remainder,
            language: langMeta?.code || null,
            languageName: langMeta?.name || null,
            languageProb: stt?.languageProb ?? null,
            provider: `wake:${this.wakeWord}`,
            sttMs: stt?.durationMs ?? 0,
            classifyMs: 0,
            totalMs: Date.now() - t0,
          };
        }

        // If user previously said standalone "Nova" within the last 15s, force-accept this utterance!
        if (this.isWakeArmed(now)) {
          this.clearWakeArmed();
          const inferred = classifyUtteranceIntent(transcript);
          const armedIntent = inferred === 'question' ? 'question' : 'action';
          const langMeta = resolveTurnLang(transcript);
          if (langMeta) this.lastUserLanguage = langMeta;
          this.acceptedCount++;
          this.recordHistory('user', transcript, armedIntent, now);
          return {
            addressed_to_ai: true,
            wakeTriggered: true,
            wakeWord: this.wakeWord,
            intent: armedIntent,
            confidence: 1.0,
            reason: `Forced by armed wake word "${this.wakeWord}"`,
            transcript,
            language: langMeta?.code || null,
            languageName: langMeta?.name || null,
            languageProb: stt?.languageProb ?? null,
            provider: `wake-armed:${this.wakeWord}`,
            sttMs: stt?.durationMs ?? 0,
            classifyMs: 0,
            totalMs: Date.now() - t0,
          };
        }

        const dec = await this.classifyTextWithOllama(transcript, { activeWindow, now });
        const langMeta = resolveTurnLang(dec.transcript || transcript);
        result = {
          ...dec,
          language: langMeta?.code || null,
          languageName: langMeta?.name || null,
          languageProb: stt?.languageProb ?? null,
          sttMs: stt?.durationMs ?? 0,
          totalMs: Date.now() - t0,
        };
      } catch (err) {
        // Automatic resilient fallback to Cloud Lite if local STT/Ollama fails mid-session and API key exists
        if (this.apiKey) {
          this.sttError = err?.message || String(err);
          result = await this.classifyAudioWithCloudLite(pcmBuffer, { activeWindow, now });
          result.totalMs = Date.now() - t0;
          result.fallbackFrom = 'smart_local';
          const early = applyCloudShortcuts(result);
          if (early) return early;
        } else {
          throw err;
        }
      }
    } else {
      result = await this.classifyAudioWithCloudLite(pcmBuffer, { activeWindow, now });
      result.totalMs = Date.now() - t0;
      const early = applyCloudShortcuts(result);
      if (early) return early;
    }

    // Apply confidence floor when outside active conversation latch
    const threshold = this.isInActiveLatch(now) ? Math.max(0.45, this.minConfidence - 0.12) : this.minConfidence;
    if (result.addressed_to_ai && result.confidence < threshold) {
      result.addressed_to_ai = false;
      result.intent = 'ignore';
      result.reason = `Below confidence threshold (${result.confidence} < ${threshold})`;
    }

    if (result.addressed_to_ai) {
      const verifiedLang = detectReplyLanguage(result.transcript, {
        sttLanguage: result.language || null,
        sttLanguageProb: result.languageProb ?? null,
        preferredLanguage: this.preferredLanguage,
        fallbackLanguage: this.lastUserLanguage,
      });
      if (verifiedLang) {
        result.language = verifiedLang.code;
        result.languageName = verifiedLang.name;
        this.lastUserLanguage = verifiedLang;
      }
      this.acceptedCount++;
      this.recordHistory('user', result.transcript, result.intent, now);
    } else {
      this.ignoredCount++;
      if (result.transcript) {
        this.recordHistory('user', result.transcript, 'ignore', now);
      }
    }

    return result;
  }

  async close() {
    this.closed = true;
    if (this.ownsSttWorker && this.sttWorker) {
      await this.sttWorker.close().catch(() => {});
      this.sttWorker = null;
    }
  }
}
