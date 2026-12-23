'use strict';

/**
 * SaraText - read aloud (text-to-speech)
 *
 * Reads the active document with Microsoft Edge's neural voices: Burmese
 * (my-MM) and English (en-US / en-GB) are both available without an API
 * key. Windows' own SAPI voices only cover English, so the audio is
 * synthesised online through the same WebSocket service Edge's Read Aloud
 * uses; playback itself is local.
 *
 * The pipeline is deliberately split into pure text analysis and a small
 * player:
 *
 *   segment()        raw markdown buffer -> speakable chunks, each tagged
 *                    with its language and its raw [start, end) offsets
 *                    (so the editor can highlight the sentence being read)
 *   edgeSynth()      one chunk -> one MP3 Blob, over a short-lived WebSocket
 *   player           one chunk at a time, prefetching the next two so the
 *                    pause between sentences stays small
 *
 * Bilingual handling is per word run, not per sentence: "ဒါက Electron app
 * ပါ" becomes a Burmese run, an English run and a Burmese run, so each
 * voice reads only its own script instead of one voice mangling the other
 * language. Markdown syntax (headings, emphasis, links, tables, code
 * fences) is stripped before speaking - nobody wants to hear "hash hash".
 */

const Tts = (() => {
  /* ================================================================== *
   * Edge read-aloud protocol
   * ================================================================== */

  const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
  const CLIENT_VERSION = '143.0.3650.96';
  const ENDPOINT = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
  const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
  const REQUEST_TIMEOUT_MS = 15000;

  /** Voices offered in the dialog. Burmese first, then the English set. */
  const VOICES = {
    my: [
      { id: 'my-MM-NilarNeural', label: 'နီလာ (Nilar) — အမျိုးသမီး' },
      { id: 'my-MM-ThihaNeural', label: 'သီဟ (Thiha) — အမျိုးသား' },
    ],
    en: [
      { id: 'en-US-AriaNeural', label: 'Aria — English (US, female)' },
      { id: 'en-US-GuyNeural', label: 'Guy — English (US, male)' },
      { id: 'en-US-JennyNeural', label: 'Jenny — English (US, female)' },
      { id: 'en-GB-SoniaNeural', label: 'Sonia — English (UK, female)' },
      { id: 'en-GB-RyanNeural', label: 'Ryan — English (UK, male)' },
    ],
  };

  const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

  const DEFAULTS = {
    myVoice: 'my-MM-NilarNeural',
    enVoice: 'en-US-AriaNeural',
    rate: 1,
  };

  /* ================================================================== *
   * Text analysis
   * ================================================================== */

  /** Longest spoken piece sent in one request - keeps first-audio latency low. */
  const MAX_CHUNK_CHARS = 240;

  const MYANMAR_RE = /[\u1000-\u109F\uAA60-\uAA7F\uA9E0-\uA9FF]/;
  const LATIN_RE = /[A-Za-z]/;
  const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

  const FENCE_RE = /^ {0,3}(```|~~~)/;
  const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const TABLE_RULE_RE = /^ {0,3}\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
  // Blockquote markers, then at most one of: heading hashes, list bullet, task box.
  const PREFIX_RE = /^(?: {0,3}> ?)*(?: {0,3}#{1,6}\s+| {0,3}(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?)?/;

  const HARD_STOPS = new Set(['။', '!', '?', '…']);
  const SOFT_STOPS = new Set(['.', ';']);
  const TRAILING_MARKS = /[။!?….;"'\u201d\u2019)\]]/;

  const hasSpeakable = (s) => SPEAKABLE_RE.test(s);

  /** Strip inline markdown noise so only prose reaches the voice. */
  function cleanInline(raw) {
    let s = raw;
    s = s.replace(/<!--[\s\S]*?-->/g, ' ');            // alignment directives / comments
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');       // images: the alt text is not prose
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');      // links: keep the label
    s = s.replace(/`([^`]*)`/g, '$1');                  // inline code: keep the content
    s = s.replace(/[*_~]+/g, '');                       // emphasis markers
    s = s.replace(/\|/g, ' ');                          // table cell borders
    s = s.replace(/&nbsp;/g, ' ');
    s = s.replace(/<[^>]+>/g, ' ');                     // stray HTML tags
    s = s.replace(/[ \t\u00a0]+/g, ' ').trim();
    return s;
  }

  /**
   * Split one raw line into sentence spans. Burmese sentences end with "။";
   * Latin ones with . ! ? ; followed by whitespace or end of line. Runs of
   * terminators and closing quotes stay with the sentence that owns them.
   */
  function splitSentences(raw) {
    const spans = [];
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      let cut = false;
      if (HARD_STOPS.has(ch)) cut = true;
      else if (SOFT_STOPS.has(ch)) {
        const prev = raw[i - 1] || '';
        const next = raw[i + 1] || '';
        // A dot between digits (3.14) is not a sentence end.
        if (ch === '.' && /\d/.test(prev) && /\d/.test(next)) cut = false;
        else cut = !next || /\s/.test(next);
      }
      if (!cut) continue;
      while (i + 1 < raw.length && TRAILING_MARKS.test(raw[i + 1])) i++;
      spans.push({ start, end: i + 1 });
      start = i + 1;
    }
    if (start < raw.length) spans.push({ start, end: raw.length });
    return spans;
  }

  /**
   * Break an over-long sentence at a natural pause (Burmese "၊", comma,
   * semicolon or whitespace) before the limit; hard-cut only when the text
   * offers no pause at all.
   */
  function splitLong(raw, start, end) {
    const out = [];
    let s = start;
    while (end - s > MAX_CHUNK_CHARS) {
      const limit = s + MAX_CHUNK_CHARS;
      let cut = -1;
      for (let i = limit; i > s + 40; i--) {
        const ch = raw[i];
        if (ch === '၊' || ch === ',' || ch === ';' || ch === ' ' || ch === '\t') { cut = i + 1; break; }
      }
      if (cut === -1) cut = limit;
      out.push({ start: s, end: cut });
      s = cut;
    }
    if (s < end) out.push({ start: s, end });
    return out;
  }

  /** 'my' for a word written mostly in Myanmar script, 'en' for Latin. */
  function scriptOf(word) {
    let my = 0;
    let la = 0;
    for (const ch of word) {
      if (MYANMAR_RE.test(ch)) my++;
      else if (LATIN_RE.test(ch)) la++;
    }
    if (!my && !la) return 'neutral';
    return my >= la ? 'my' : 'en';
  }

  /**
   * Split a cleaned sentence into same-language runs. Punctuation and
   * digits are neutral: they stick to the run before them (or the run
   * after them when they lead).
   */
  function splitLanguages(text) {
    const tokens = text.match(/\S+\s*/g) || [];
    const runs = [];
    let pending = '';
    for (const token of tokens) {
      const lang = scriptOf(token);
      if (lang === 'neutral') {
        if (runs.length) runs[runs.length - 1].text += token;
        else pending += token;
        continue;
      }
      const piece = pending + token;
      pending = '';
      const last = runs[runs.length - 1];
      if (last && last.lang === lang) last.text += piece;
      else runs.push({ lang, text: piece });
    }
    if (pending && runs.length) runs[runs.length - 1].text += pending;
    return runs
      .map((r) => ({ lang: r.lang, text: r.text.trim() }))
      .filter((r) => r.text && hasSpeakable(r.text));
  }

  /**
   * Turn a slice of the document into speakable chunks.
   *
   * @param {string} text
   * @param {number} [from]  first raw offset to read (default 0)
   * @param {number} [to]    raw offset to stop at (default end of text)
   * @returns {Array<{start:number, end:number, text:string, lang:'my'|'en'}>}
   *          `start`/`end` are offsets into the original `text`, so a caller
   *          can highlight the sentence in the editor while it plays.
   */
  function segment(text, from = 0, to = text.length) {
    const src = String(text ?? '');
    const begin = Math.max(0, Math.min(from, src.length));
    const end = Math.max(begin, Math.min(to, src.length));

    const pieces = [];
    let fence = null;
    let pos = begin;
    // A blank line ends a block: wrapped lines inside one paragraph join,
    // but a paragraph, table or list never runs into the next block.
    let blockBreak = true;

    while (pos < end) {
      let nl = src.indexOf('\n', pos);
      if (nl === -1 || nl > end) nl = end;
      const lineStart = pos;
      const line = src.slice(pos, nl).replace(/\r$/, '');
      pos = nl + 1;

      const fenceMatch = FENCE_RE.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!fence) fence = marker;
        else if (fence === marker) fence = null;
        blockBreak = true;
        continue;
      }
      if (fence) continue;
      if (!line.trim()) { blockBreak = true; continue; }
      if (HR_RE.test(line) || TABLE_RULE_RE.test(line)) { blockBreak = true; continue; }

      const prefix = PREFIX_RE.exec(line)[0].length;
      const body = line.slice(prefix);
      if (!body.trim()) { blockBreak = true; continue; }
      // A heading is its own utterance even without a terminator, so it is
      // never glued onto the paragraph below.
      const isHeading = /(?:^|>)\s*#{1,6}\s+/.test(line);

      for (const sentence of splitSentences(body)) {
        for (const piece of splitLong(body, sentence.start, sentence.end)) {
          const raw = body.slice(piece.start, piece.end);
          const spoken = cleanInline(raw);
          if (!spoken || !hasSpeakable(spoken)) continue;
          pieces.push({
            start: lineStart + prefix + piece.start,
            end: lineStart + prefix + piece.end,
            text: spoken,
            closed: isHeading || /[။.!?…]\s*$/.test(raw.trim()),
            breakBefore: blockBreak,
          });
          blockBreak = false;
        }
      }
    }

    // Glue hard-wrapped continuation lines (and table rows, which never end
    // in a terminator) onto the sentence they belong to, so a paragraph
    // reads as one utterance rather than one request per visual line. A
    // finished sentence is never merged, which keeps the spoken-sentence
    // highlight exact.
    const merged = [];
    for (const piece of pieces) {
      const prev = merged[merged.length - 1];
      const joinable = prev
        && prev.end <= piece.start
        && !prev.closed
        && !piece.breakBefore
        && prev.text.length + piece.text.length + 1 <= MAX_CHUNK_CHARS;
      if (joinable) {
        prev.text = `${prev.text} ${piece.text}`.trim();
        prev.end = piece.end;
        prev.closed = piece.closed;
      } else {
        merged.push({ ...piece });
      }
    }

    const chunks = [];
    for (const piece of merged) {
      for (const run of splitLanguages(piece.text)) {
        chunks.push({ start: piece.start, end: piece.end, text: run.text, lang: run.lang });
      }
    }
    return chunks;
  }

  /* ================================================================== *
   * Sec-MS-GEC v2 token
   *
   * The service rejects a plain SHA-256 token (HTTP 403). v2 is
   * "<CS64>-<SHA-256>" over Edge's copyright line plus the 5-minute
   * rounded Windows file-time tick and the trusted client token. The CS64
   * checksum is the algorithm documented in the MIT-licensed msedge-tts
   * project (https://github.com/Migushthe2nd/msedge-tts).
   * ================================================================== */

  const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';
  const SWAP_FIRST = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 };
  const SWAP_SECOND = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 };
  const MIX_FIRST = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
  const MIX_SECOND = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];

  const swapHalves = (v) => ((v << 16) | (v >>> 16)) >>> 0;

  function swapTerm(word, key, m) {
    const sum = (Math.imul(word, key) + Math.imul(swapHalves(word), m.swappedWord)) | 0;
    const product = Math.imul(swapHalves(sum), m.swappedSum) >>> 0;
    return (Math.imul(swapHalves(product), m.swappedProduct) + product) >>> 0;
  }

  function swapAndMultiply(value, multipliers) {
    let v = value;
    for (const m of multipliers) v = Math.imul(swapHalves(v), m) >>> 0;
    return v;
  }

  function cs64(message, digest) {
    const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
    const firstKey = (dv.getUint32(0, true) | 1) >>> 0;
    const secondKey = (dv.getUint32(4, true) | 1) >>> 0;
    const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
    padded.set(message);
    const words = new DataView(padded.buffer);
    let swapSum = 0;
    let lastSwap = 0;
    let mix = 0;
    let mixSum = 0;
    for (let offset = 0; offset < padded.length; offset += 8) {
      const a = words.getUint32(offset, true);
      const b = words.getUint32(offset + 4, true);
      const firstSwap = swapTerm(a, firstKey, SWAP_FIRST);
      lastSwap = swapTerm(b, secondKey, SWAP_SECOND);
      swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
      mix = swapAndMultiply(Math.imul(mix + a, firstKey), MIX_FIRST);
      mixSum = (mixSum + mix) >>> 0;
      mix = swapAndMultiply(Math.imul(mix + b, secondKey), MIX_SECOND);
      mixSum = (mixSum + mix) >>> 0;
    }
    const checksum = new Uint8Array(8);
    const cv = new DataView(checksum.buffer);
    cv.setUint32(0, lastSwap ^ mix, true);
    cv.setUint32(4, swapSum ^ mixSum, true);
    return checksum;
  }

  const toUpperHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();

  async function secMsGec() {
    const ticks = Math.floor(Date.now() / 1000) + 11644473600;
    const rounded = ticks - (ticks % 300);
    const windowsTicks = rounded * 10000000;
    const message = new TextEncoder().encode(`${EDGE_COPYRIGHT}${windowsTicks}${TRUSTED_CLIENT_TOKEN}`);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', message));
    return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`;
  }

  /* ================================================================== *
   * Synthesis (one chunk -> one MP3 Blob)
   * ================================================================== */

  function randomHex(bytes = 16) {
    const b = new Uint8Array(bytes);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }

  /** "Wed Dec 23 2026 15:30:00 GMT+0000 (Coordinated Universal Time)" */
  function jsDateString() {
    const d = new Date();
    const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    const p = (n) => String(n).padStart(2, '0');
    return `${day} ${mon} ${p(d.getUTCDate())} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
  }

  function xmlEscape(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function ratePercent(rate) {
    const n = Math.round((Number(rate) || 1) * 100) - 100;
    return `${n >= 0 ? '+' : ''}${n}%`;
  }

  /**
   * Synthesise one chunk. Resolves to an audio/mpeg Blob; rejects on
   * network failure, timeout or abort (error.name === 'AbortError').
   */
  function edgeSynth(text, voice, rate, signal) {
    return new Promise((resolve, reject) => {
      let ws = null;
      let settled = false;
      let timer = null;
      const parts = [];
      const requestId = randomHex(16);
      const connectId = randomHex(16);

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (signal) signal.removeEventListener('abort', onAbort);
        if (ws) {
          ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
          try { ws.close(); } catch { /* already closed */ }
          ws = null;
        }
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const finish = (blob) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(blob);
      };
      function onAbort() {
        const err = new Error('aborted');
        err.name = 'AbortError';
        fail(err);
      }

      if (signal && signal.aborted) { onAbort(); return; }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => fail(new Error('timeout')), REQUEST_TIMEOUT_MS);

      secMsGec().then((gec) => {
        if (settled) return;
        const url = `${ENDPOINT}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`
          + `&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=2-${CLIENT_VERSION}`
          + `&ConnectionId=${connectId}`;
        try {
          ws = new WebSocket(url);
        } catch (err) {
          fail(err);
          return;
        }
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
          const ts = jsDateString();
          const config = JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                  outputFormat: OUTPUT_FORMAT,
                },
              },
            },
          });
          ws.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${config}\r\n`);
          const lang = voice.startsWith('my-') ? 'my-MM' : 'en-US';
          const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>`
            + `<voice name='${voice}'><prosody pitch='+0Hz' rate='${ratePercent(rate)}' volume='+0%'>`
            + `${xmlEscape(text)}</prosody></voice></speak>`;
          ws.send(`X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${ssml}`);
        };

        ws.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            if (ev.data.includes('Path:turn.end')) {
              if (!parts.length) fail(new Error('empty audio'));
              else finish(new Blob(parts, { type: 'audio/mpeg' }));
            }
            return;
          }
          // Binary frame: 2-byte big-endian header length, ASCII header, audio payload.
          const buf = ev.data;
          if (!buf || buf.byteLength < 2) return;
          const headerLen = new DataView(buf).getUint16(0, false);
          if (headerLen > buf.byteLength - 2) return;
          const header = new TextDecoder('latin1').decode(new Uint8Array(buf, 2, headerLen));
          if (header.includes('Path:audio')) parts.push(new Uint8Array(buf, 2 + headerLen));
        };

        ws.onerror = () => fail(new Error('network'));
        ws.onclose = () => { if (!settled) fail(new Error('closed')); };
      }).catch(fail);
    });
  }

  /* ================================================================== *
   * Player
   * ================================================================== */

  let state = 'idle';            // idle | loading | playing | paused
  let chunks = [];
  let index = 0;
  let session = 0;               // bumped by every start/stop; stale callbacks bail out
  let audio = null;
  let currentUrl = null;
  let cache = new Map();         // chunk index -> { promise, controller }
  let activeOptions = { ...DEFAULTS };
  let synthImpl = edgeSynth;
  let handlers = { onState() {}, onChunk() {}, onError() {} };
  let getOptions = () => ({});

  const clampRate = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return DEFAULTS.rate;
    return Math.min(2, Math.max(0.5, Math.round(n * 100) / 100));
  };

  function resolveOptions(override) {
    const merged = { ...DEFAULTS, ...(getOptions() || {}), ...(override || {}) };
    return {
      myVoice: VOICES.my.some((v) => v.id === merged.myVoice) ? merged.myVoice : DEFAULTS.myVoice,
      enVoice: VOICES.en.some((v) => v.id === merged.enVoice) ? merged.enVoice : DEFAULTS.enVoice,
      rate: clampRate(merged.rate),
    };
  }

  function ensureAudio() {
    if (audio) return audio;
    audio = new Audio();
    audio.preload = 'auto';
    audio.addEventListener('ended', () => {
      if (state === 'idle' || !currentUrl) return;
      handleEnded();
    });
    audio.addEventListener('error', () => {
      if (state === 'idle' || !audio.getAttribute('src')) return;
      failWith(new Error('playback'));
    });
    return audio;
  }

  function revokeCurrent() {
    if (currentUrl) {
      try { URL.revokeObjectURL(currentUrl); } catch { /* already gone */ }
      currentUrl = null;
    }
  }

  function emit() {
    handlers.onState({ state, index, total: chunks.length });
  }

  function setState(next) {
    state = next;
    emit();
  }

  /** Start (or reuse) synthesis for chunk `i`. The promise resolves to a Blob. */
  function fetchChunk(i, my) {
    const cached = cache.get(i);
    if (cached) return cached.promise;
    const chunk = chunks[i];
    const controller = new AbortController();
    const voice = chunk.lang === 'my' ? activeOptions.myVoice : activeOptions.enVoice;
    const promise = Promise.resolve()
      .then(() => synthImpl(chunk.text, voice, activeOptions.rate, controller.signal))
      .then((blob) => {
        if (!(blob instanceof Blob)) throw new Error('bad audio');
        return blob;
      });
    // Prefetched chunks may never be awaited if playback stops first; keep
    // the browser from flagging the orphaned rejection as unhandled.
    promise.catch(() => {});
    cache.set(i, { promise, controller });
    return promise;
  }

  async function loadAndPlay(i, my) {
    const chunk = chunks[i];
    let blob;
    try {
      blob = await fetchChunk(i, my);
    } catch (err) {
      if (my !== session) return;
      if (err && err.name === 'AbortError') return;
      failWith(err);
      return;
    }
    if (my !== session) return;

    // Warm the next two while this one plays; synthesis is the slow part.
    if (i + 1 < chunks.length) fetchChunk(i + 1, my).catch(() => {});
    if (i + 2 < chunks.length) fetchChunk(i + 2, my).catch(() => {});

    revokeCurrent();
    currentUrl = URL.createObjectURL(blob);
    const el = ensureAudio();
    el.src = currentUrl;
    handlers.onChunk({ ...chunk, index: i, total: chunks.length });

    // The user paused while this chunk was still being fetched.
    if (state === 'paused') { emit(); return; }

    try {
      await el.play();
    } catch (err) {
      if (my !== session) return;
      if (err && err.name === 'AbortError') return;   // interrupted by pause/stop
      failWith(err);
      return;
    }
    if (my !== session) return;
    if (state !== 'paused') setState('playing');
  }

  function handleEnded() {
    const my = session;
    const next = index + 1;
    if (next >= chunks.length) {
      finishAll();
      return;
    }
    cache.delete(index);
    revokeCurrent();
    if (audio) audio.removeAttribute('src');
    index = next;
    loadAndPlay(next, my);
  }

  function finishAll() {
    session++;
    for (const entry of cache.values()) {
      try { entry.controller.abort(); } catch { /* already settled */ }
    }
    cache.clear();
    chunks = [];
    index = 0;
    if (audio) {
      try { audio.pause(); } catch { /* not playing */ }
      audio.removeAttribute('src');
    }
    revokeCurrent();
    state = 'idle';
    handlers.onChunk(null);
    emit();
  }

  function failWith() {
    stop();
    handlers.onError('Read aloud could not reach the speech service — check your internet connection.');
  }

  function stop() {
    if (state === 'idle' && !chunks.length) return;
    session++;
    for (const entry of cache.values()) {
      try { entry.controller.abort(); } catch { /* already settled */ }
    }
    cache.clear();
    chunks = [];
    index = 0;
    if (audio) {
      try { audio.pause(); } catch { /* not playing */ }
      audio.removeAttribute('src');
    }
    revokeCurrent();
    state = 'idle';
    handlers.onChunk(null);
    emit();
  }

  function pause() {
    if (state !== 'playing') return;
    if (audio) { try { audio.pause(); } catch { /* not playing */ } }
    setState('paused');
  }

  function resume() {
    if (state !== 'paused') return;
    setState('playing');
    // If a chunk is loaded, continue it; otherwise loadAndPlay() is still
    // waiting on the network and will start playback as soon as it lands.
    if (audio && audio.getAttribute('src')) {
      audio.play().catch((err) => {
        if (err && err.name === 'AbortError') return;
        failWith(err);
      });
    }
  }

  /**
   * Begin reading `text` from `from` to `to`. Returns false when there is
   * nothing speakable in that range. If the range is empty but the
   * document is not (caret parked at the very end), reading wraps to the
   * top of the document.
   *
   * @param {string} text
   * @param {object} [opts]
   * @param {number} [opts.from]
   * @param {number} [opts.to]
   * @param {object} [opts.options]  { myVoice, enVoice, rate } override
   */
  function start(text, { from = 0, to, options } = {}) {
    stop();
    const src = String(text || '');
    const end = to === undefined ? src.length : to;
    let list = segment(src, from, end);
    if (!list.length && from > 0) list = segment(src, 0, src.length);
    if (!list.length) return false;

    chunks = list;
    index = 0;
    activeOptions = resolveOptions(options);
    const my = ++session;
    state = 'loading';
    emit();
    loadAndPlay(0, my);
    return true;
  }

  function toggle() {
    if (state === 'playing') pause();
    else if (state === 'paused') resume();
    else if (state === 'loading') stop();
  }

  function init(refs = {}) {
    handlers = {
      onState: refs.onState || (() => {}),
      onChunk: refs.onChunk || (() => {}),
      onError: refs.onError || (() => {}),
    };
    getOptions = refs.getOptions || (() => ({}));
  }

  return {
    init, start, stop, pause, resume, toggle,
    isActive: () => state !== 'idle',
    getState: () => state,
    segment,
    VOICES, RATES, DEFAULTS,
    /** Test seam: swap the network synthesiser (e.g. for offline UI tests). */
    setSynth(fn) { synthImpl = typeof fn === 'function' ? fn : edgeSynth; },
    /** The live network synthesiser, exposed for the connectivity check. */
    edgeSynth,
  };
})();
