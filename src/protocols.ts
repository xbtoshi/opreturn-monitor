/**
 * OP_RETURN protocol registry.
 *
 * Pure functions, no I/O. Turns raw OP_RETURN scriptPubKeys into structured
 * operations so the explorer can tell a $LEAF mint from a THORChain outbound
 * memo from a human message — before anything reaches the AI classifier.
 *
 * Detection is ordered from most to least specific; the first match wins.
 */
import { decodeOapOpReturn } from './oap';

export interface DecodedOp {
  /** Output index inside the transaction (-1 when re-parsed from stored text). */
  vout: number;
  /** Protocol slug: runes | omni | ico-20 | crc-20 | thorchain | ... | text | binary */
  protocol: string;
  op: string | null;
  tick: string | null;
  amount: string | null;
  /** Human-readable rendering; null for opaque binary payloads. */
  text: string | null;
  /** Concatenated push data as hex, capped at PAYLOAD_HEX_MAX chars. */
  payload_hex: string;
}

export interface TxOutput {
  scriptpubkey: string | Uint8Array;
  scriptpubkey_type?: string;
  scriptpubkey_address?: string | null;
  value?: number;
}

export interface DecodedTx {
  ops: DecodedOp[];
  /** Primary protocol of the tx: first non-text/binary op, else text, else binary. */
  protocol: string;
  /** Text of every renderable op joined by newline (deduplicated), or null. */
  content: string | null;
  /** Address of the first non-OP_RETURN output, if it has one. */
  recipient: string | null;
  /** True when at least one OP_RETURN output is a Runes runestone. */
  has_runes: boolean;
}

export const PAYLOAD_HEX_MAX = 4000;

/** Protocols that never get a row of their own — they are counted per block instead. */
export const COUNT_ONLY_PROTOCOLS = new Set(['runes', 'binary', 'witness-commitment']);

export function isStorableProtocol(protocol: string): boolean {
  return !COUNT_ONLY_PROTOCOLS.has(protocol);
}

/** Protocols whose rows should go through the AI human-message classifier. */
export function isClassifiable(protocol: string | null): boolean {
  return protocol == null || protocol === 'text';
}

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 ? '0' + hex : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

function startsWith(bytes: Uint8Array, ascii: string): boolean {
  if (bytes.length < ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) if (bytes[i] !== ascii.charCodeAt(i)) return false;
  return true;
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

const utf8 = new TextDecoder('utf-8');

/**
 * True when `s` is plausible UTF-8 human text rather than random binary bytes
 * that happened to avoid C0 control bytes.
 *
 * Allows at most a trailing UTF-8 truncation replacement character (`\uFFFD`)
 * at the end of a >=20-char string (e.g. 80-byte multi-byte text cut mid-char),
 * or <=8% replacement chars on long strings, and rejects DEL / C1 control bytes
 * (0x7f, 0x80..0x9f), while tolerating the common Windows-1252 mangled apostrophe
 * `\u0018`/`\u0019` inside words (`it\u0019s`, `I\u0019m`).
 */
export function isReadableText(s: string): boolean {
  if (s.trim().length === 0) return false;
  const normalized = s.replace(/([A-Za-z])\s*[\u0018\u0019]([A-Za-z])/g, "$1'$2");
  const core = normalized.endsWith('\ufffd') && normalized.length >= 20 ? normalized.slice(0, -1) : normalized;
  const chars = Array.from(core);
  let printable = 0;
  let replacement = 0;
  for (const ch of chars) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0xfffd) {
      replacement++;
    } else if ((cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f)) || cp === 0x0a || cp === 0x0d || cp === 0x09) {
      printable++;
    } else {
      return false; // control byte => binary layout, not prose
    }
  }
  const n = Math.max(1, chars.length);
  if (replacement > 0 && (n < 16 || replacement / n > 0.08)) return false;
  return printable / n >= 0.85;
}

// ---------------------------------------------------------------------------
// Script parsing
// ---------------------------------------------------------------------------

export interface ParsedScript {
  /** True when the script is OP_RETURN OP_13 ... (a Runes runestone). */
  runes: boolean;
  /** Data pushes in order (small-int opcodes are not data). */
  pushes: Uint8Array[];
}

/** Parse the pushes after OP_RETURN. Returns null if the script is not OP_RETURN. */
export function parseOpReturnScript(script: Uint8Array): ParsedScript | null {
  if (script.length < 1 || script[0] !== 0x6a) return null;
  const pushes: Uint8Array[] = [];
  let runes = false;
  let i = 1;
  if (script[i] === 0x5d) {
    runes = true;
    i++;
  }
  while (i < script.length) {
    const op = script[i];
    if (op === 0x00) {
      i += 1;
      pushes.push(new Uint8Array(0));
    } else if (op <= 0x4b) {
      pushes.push(script.subarray(i + 1, i + 1 + op));
      i += 1 + op;
    } else if (op === 0x4c) {
      if (i + 1 >= script.length) break;
      const len = script[i + 1];
      pushes.push(script.subarray(i + 2, i + 2 + len));
      i += 2 + len;
    } else if (op === 0x4d) {
      if (i + 2 >= script.length) break;
      const len = script[i + 1] | (script[i + 2] << 8);
      pushes.push(script.subarray(i + 3, i + 3 + len));
      i += 3 + len;
    } else if (op === 0x4e) {
      if (i + 4 >= script.length) break;
      const len = (script[i + 1] | (script[i + 2] << 8) | (script[i + 3] << 16) | (script[i + 4] << 24)) >>> 0;
      pushes.push(script.subarray(i + 5, i + 5 + len));
      i += 5 + len;
    } else if (op === 0x4f || (op >= 0x51 && op <= 0x60)) {
      // OP_1NEGATE / OP_1..OP_16: small integers, not data
      i += 1;
    } else {
      break; // any other opcode ends the data section
    }
  }
  return { runes, pushes };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Detectors
// ---------------------------------------------------------------------------

/** THORChain outbound/refund memos: 64-char hex txid or 43..88-char Base58 (Solana, etc., optionally truncated with ^) and optional suffix (:rp). */
const RE_THOR_OUT = /^(OUT|REFUND):([0-9A-Fa-f]{64}|[1-9A-HJ-NP-Za-km-z]{43,88}\^?)(?::[A-Za-z0-9._/-]{1,32})?$/;
const RE_THOR_MEMO =
  /^(=<|=|m=<|SWAP<|SWAP|s<|s|ADD|a|\+|WITHDRAW|wd|-|MIGRATE|NOOP|BOND|UNBOND|LEAVE|LOAN\+|LOAN-|\$\+|\$-|RAGNAROK|YGGDRASIL\+|YGGDRASIL-|RESERVE|DONATE|d|TRADE\+|TRADE-|SECURE\+|SECURE-|RUNEPOOL\+|RUNEPOOL-|CONSOLIDATE|SWITCH|LIMITO|LO|TCY\+|TCY-|TCY):/i;
/** Abbreviated THORChain limit-order memo: o:<asset>:<dest>:<amount/expiry>... */
const RE_THOR_SHORT_ORDER = /^o:([A-Za-z0-9._/-]{1,32}):(0x[0-9a-fA-F]{40}|T[1-9A-HJ-NP-Za-km-z]{33}|bc1[a-z0-9]{25,87}|thor1[a-z0-9]{38,58}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}):/;
/** Bare THORChain vault UTXO maintenance memos without a trailing colon. */
const RE_THOR_BARE = /^(CONSOLIDATE|NOOP)$/i;
const RE_BRIDGE_MEMO = /^(?:([A-Za-z0-9]{2,8}):)?(to|from):([0-9][0-9.]*)?([A-Za-z][A-Za-z0-9()._-]*):(\S+)$/;
const RE_EVM_HASH = /^0x[0-9a-fA-F]{64}$/;
/** Inline data URI, e.g. data:image/png;base64,... (Core 30 lifted the 80-byte cap). */
const RE_DATA_URI = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(;[a-z0-9=.-]+)*(;base64)?,/i;
const RE_LIFI = /=\|lifi/;
const RE_SLUG = /[^a-z0-9._-]+/g;

/** Bare protocol markers that are ASCII (often followed by binary bytes) rather than prose. */
const MARKER_TAGS: Record<string, string> = {
  SATFLOW: 'satflow',
  BRC20PROG: 'brc20-prog',
  DIO1: 'dio',
  ALPN: 'alpn',
  VERIGENT: 'verigent',
  ARKV: 'arkv',
  TOP8: 'top8',
  TBP2: 'tbp2',
};

/**
 * Machine-generated ASCII with a recognisable prefix. These read as "text"
 * to the decoder but are indexer tags, lottery draws or session ids, and
 * they were the bulk of what the human-message classifier was being fed.
 * Each becomes a storable protocol row so it is reachable from /p/<slug>.
 */
const PREFIX_PROTOCOLS: Array<{
  re: RegExp;
  protocol: string;
  op?: (m: RegExpExecArray) => string | null;
  tick?: (m: RegExpExecArray) => string | null;
  amount?: (m: RegExpExecArray) => string | null;
}> = [
  // The pw* family: pwt1 (tokens), pwdns1, pwid1, pwb1 (profiles), pwm1 ... "<name>1:<op>:..."
  { re: /^(pw[a-z]{0,6})1:([a-z0-9]+):/i, protocol: 'pw', op: (m) => `${m[1].toLowerCase()}:${m[2].toLowerCase()}` },
  { re: /^MTLD_(BATCH_)?\d/, protocol: 'mtld', op: (m) => (m[1] ? 'batch' : null) },
  { re: /^DIO funding$/, protocol: 'dio', op: () => 'funding' },
  { re: /^CNTRPRTY/, protocol: 'counterparty' },
  { re: /^VLGR\|\d{4}-\d{2}-\d{2}\|/, protocol: 'vlgr' },
  { re: /^atlnotice:[0-9a-f]{64}$/, protocol: 'atlnotice' },
  { re: /^BERNSTEIN [\d.]+ REG [0-9a-f-]{36}$/, protocol: 'bernstein', op: () => 'reg' },
  { re: /^ANCHOR-[A-Z0-9-]+ [0-9a-f]{64}$/i, protocol: 'anchor' },
  { re: /^CB\|[0-9a-f]{64}/, protocol: 'cb-hash' },
  { re: /^StmpHash\d+_[0-9a-f]{64}$/, protocol: 'stamphash' },
  { re: /^SODA #\d+(?:\s*-\s*#\d+\s*:\s*|\s*-\s*(?:Correction:\s*)?)Drawn [A-Z][a-z]{2} \d{1,2}, \d{4}$/, protocol: 'soda', op: () => 'draw' },
  { re: /^SODA group:\s+\S/, protocol: 'soda', op: () => 'group' },
  { re: /^SENTINEL\|([A-Z]+)\|/, protocol: 'sentinel', op: (m) => m[1].toLowerCase() },
  { re: /^lEdge[0-9a-f]{64}/, protocol: 'ledge' },
  { re: /^bitfee(?::\S*)?(?:\s+bitfee:\S*)*$/, protocol: 'bitfee' },
  // Newly catalogued structured machine protocols from live mainnet census:
  { re: /^SYMB:[A-Za-z0-9._-]+$/, protocol: 'symb' },
  {
    re: /^POND\|\d+\|([A-Z0-9]+)\|([A-Z0-9_-]{1,24})\|/,
    protocol: 'pond',
    op: (m) => m[1].toLowerCase(),
    tick: (m) => m[2],
  },
  { re: /^YUNA-CLAIM:[0-9a-fA-F]{64}$/i, protocol: 'yuna', op: () => 'claim' },
  { re: /^did:([a-z0-9]+):[A-Za-z0-9._:%-]+$/, protocol: 'did', op: (m) => m[1].toLowerCase() },
  { re: /^[0-9a-f]{64}-timeseal\.net$/i, protocol: 'timeseal' },
  { re: /^PQRGB:([a-z0-9_-]+)(?::[a-z0-9._-]+)?$/i, protocol: 'pqrgb', op: (m) => m[1].toLowerCase() },
  { re: /^rgb:[A-Za-z0-9_-]{20,}$/, protocol: 'rgb' },
  { re: /^CLEAVE:([a-z0-9_-]+)(?::[a-z0-9._-]+)?$/i, protocol: 'cleave', op: (m) => m[1].toLowerCase() },
  { re: /^aibtc@[A-Za-z0-9]+:0x[0-9a-fA-F]{40}:/, protocol: 'aibtc' },
  { re: /^bmm\s+sha256\s+[0-9a-f]{64}$/i, protocol: 'bmm', op: () => 'sha256' },
  { re: /^(?:KEYLESS\|([A-Z0-9_-]+)\||KNOCK\|KNOCK\|GSMG\|KEYLESS\|)/, protocol: 'keyless', op: (m) => (m[1] ? m[1].toLowerCase() : 'knock') },
  { re: /^SDEX\d*:([A-Z0-9_-]+):\S+$/i, protocol: 'sdex', op: (m) => m[1].toLowerCase() },
  { re: /^bttypay:[0-9a-f]{16,64}$/i, protocol: 'bttypay' },
  { re: /^FP\|[A-Za-z0-9_-]{42,44}(?:\|[A-Za-z0-9_-]{42,44})*$/, protocol: 'fp' },
  { re: /^QH1:([A-Z0-9_-]+):commit=[0-9a-f]+$/i, protocol: 'qh1', op: (m) => m[1].toLowerCase() },
  { re: /^AEDE:([a-z0-9_-]+):(?:[a-z0-9]{1,8}:)?[0-9a-f]{64}$/i, protocol: 'aede', op: (m) => m[1].toLowerCase() },
  {
    re: /^AIN1\|([A-Z]+)\|([A-Z0-9]{1,16})\|(\d+)\|\S+$/,
    protocol: 'ain',
    op: (m) => m[1].toLowerCase(),
    tick: (m) => m[2],
    amount: (m) => m[3],
  },
  { re: /^(?:ipfs:\/\/|Qm[1-9A-HJ-NP-Za-km-z]{44}$|bafy[a-z2-7]{50,}$)/, protocol: 'ipfs' },
  { re: /^(?:stamp|STAMP):[A-Za-z0-9+/=._-]+$/, protocol: 'stamp' },
];

/**
 * Bare tags sent hundreds of times to one address (inscription-style
 * markers, burn labels). Exact whole-content match only, so "burn it all"
 * stays prose. The cron's tag sweep finds new ones by repetition count.
 */
export const TAG_WORDS = new Set(
  [
    'LIHG1',
    'LIHG2',
    'LIGH1',
    'GGJD',
    'XGJD',
    'FJNY',
    'Ordis',
    'UETCL',
    'Dump',
    'AFEC1',
    'UEOLU',
    'XSXS',
    'burn',
    'dburn',
    'SIGNL',
    'ORDI',
    'MMSS',
    'XFLKF',
    'CSCS',
    'XXJPS',
    'KRTCL',
    'LONBL',
    'HIGOL',
    'JSJS',
    'NEWWW',
    'BYBY',
    'YYY',
    'LZDH',
    'AWOO1',
    'BitcoinCatcher',
  ].map((w) => w.toLowerCase())
);

/** 0x-prefixed 32-byte hash, optionally followed by |key=value fields (bridge deposit receipts). */
const RE_EVM_HASH_FIELDS = /^0x([0-9a-fA-F]{64})((?:\|[A-Za-z0-9_]+=[^|\s]*)+)\|?$/;
/** A bare 20-byte EVM address. */
const RE_EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Any other 0x-prefixed hex byte string (>= 4 bytes) that is neither 20B address nor 32B hash. */
const RE_HEX_0X_OTHER = /^0x(?:[0-9a-fA-F]{2}){4,}$/;
/** Prefixed hex digest like p:<24..64 hex>. */
const RE_P_HEX = /^p:[0-9a-fA-F]{24,64}$/;
/** Bare Bitcoin destination address (Bech32/Bech32m or Base58 P2PKH/P2SH) with no prose. */
const RE_BARE_BTC_ADDRESS = /^(?:bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{39}|bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{59}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/;
/**
 * A bare hex digest with nothing else: 16+ hex chars, or the "1a2b3c4;" short-hash-with-semicolon
 * shape. Both need a digit and a letter, so "decade", "cafe1234" and dates like 20260930 stay prose or binary.
 */
const RE_BARE_HEX = /^(?=.*\d)(?=.*[a-fA-F])(?:[0-9a-fA-F]{16,}|[0-9a-fA-F]{7};)$/;
/** Nothing a person would read: only digits, punctuation and whitespace (emoji still count as a message). */
const RE_NO_LETTERS = /^[\p{N}\p{P}\p{Z}\p{Cc}$+<=>^`|~]*$/u;

function slugProtocol(p: string): string {
  return p
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(RE_SLUG, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'unknown';
}

function strField(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 0) return v.slice(0, 64);
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
}

/**
 * THORChain operations whose first parameter is an asset (optionally preceded
 * by an integer amount on m=<: modify-limit memos). Node/account ops carry a
 * thor1.../0x... address in parts[1], which must never be indexed as a ticker.
 */
const THOR_ASSET_OPS = new Set([
  '=',
  '=<',
  'M=<',
  'SWAP',
  'SWAP<',
  'S',
  'S<',
  'ADD',
  'A',
  '+',
  'WITHDRAW',
  'WD',
  '-',
  'LOAN+',
  'LOAN-',
  '$+',
  '$-',
  'DONATE',
  'D',
  'LIMITO',
  'LO',
  'O',
]);

function extractThorTick(opUpper: string, rawArg: string | undefined): string | null {
  if (!rawArg || !THOR_ASSET_OPS.has(opUpper)) return null;
  let arg = rawArg.trim();
  if (!arg) return null;
  // Modify-limit-swap ("m=<:20000000BTC.BTC:...") prefixes the asset with integer base units.
  const amtAsset = /^\d+([A-Za-z][A-Za-z0-9._/-]{1,48})$/.exec(arg);
  if (amtAsset) arg = amtAsset[1];
  // Never treat wallet addresses or pure numbers as token tickers.
  if (/^(?:thor1|sthor1|maya1|bc1)[a-z0-9]{25,87}$/i.test(arg)) return null;
  if (/^0x[0-9a-fA-F]{20,}$/.test(arg) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(arg)) return null;
  if (/^\d+$/.test(arg)) return null;
  // Strip synth/contract address tail after '-' when long (e.g. ETH.USDT-0XDAC17F... -> keep up to 64 or clean ticker)
  return arg.slice(0, 64);
}

/** Normalize curly/fullwidth JSON punctuation copied from rich-text tutorials. */
function normalizeJsonPunct(s: string): string {
  return s.replace(/[“”]/g, '"').replace(/：/g, ':').replace(/，/g, ',');
}

const RE_TRUNCATED_JSON_PROTO = /^\{\s*"(?:p|protocol)"\s*:\s*"([A-Za-z0-9._:/-]{1,40})"/;
const RE_JSON_OP = /"(?:op|operation|action)"\s*:\s*"([A-Za-z0-9._-]{1,32})"/;
const RE_JSON_TICK = /"(?:tick|ticker|symbol|name)"\s*:\s*"([^"\n]{1,64})"/;
const RE_JSON_AMT = /"(?:amt|amount|lim|max)"\s*:\s*"?([0-9][0-9.]*)"?/;

function detectJsonProtocol(t: string): Omit<DecodedOp, 'vout' | 'payload_hex'> | null {
  if (t.startsWith('[') && t.endsWith(']')) {
    try {
      const arr = JSON.parse(t) as unknown;
      if (
        Array.isArray(arr) &&
        arr.length >= 2 &&
        arr.length <= 8 &&
        typeof arr[0] === 'string' &&
        /^[A-Za-z][A-Za-z0-9_-]{1,23}$/.test(arr[0]) &&
        typeof arr[1] === 'string' &&
        /^[A-Za-z][A-Za-z0-9_-]{1,23}$/.test(arr[1])
      ) {
        const tick = typeof arr[2] === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(arr[2]) ? arr[2] : null;
        const amount =
          typeof arr[3] === 'number' && Number.isFinite(arr[3])
            ? String(arr[3])
            : typeof arr[3] === 'string' && /^[0-9][0-9.]*$/.test(arr[3])
              ? arr[3]
              : null;
        return {
          protocol: slugProtocol(arr[0]),
          op: arr[1].toLowerCase(),
          tick,
          amount,
          text: t,
        };
      }
    } catch {
      // not a JSON tuple
    }
    return null;
  }

  const startsBrace = t.startsWith('{') || ((t.startsWith('“') || t.startsWith('{')) && t.includes('p'));
  if (!startsBrace) return null;

  const norm = t.includes('“') || t.includes('”') || t.includes('：') ? normalizeJsonPunct(t) : t;
  if (!norm.startsWith('{')) return null;

  if (norm.endsWith('}')) {
    try {
      const obj = JSON.parse(norm) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        const protoRaw = typeof rec.p === 'string' && rec.p.length > 0 ? rec.p : typeof rec.protocol === 'string' && rec.protocol.length > 0 ? rec.protocol : null;
        if (protoRaw) {
          return {
            protocol: slugProtocol(protoRaw),
            op: strField(rec, 'op', 'operation', 'action'),
            tick: strField(rec, 'tick', 'ticker', 'symbol', 'name'),
            amount: strField(rec, 'amt', 'amount', 'lim', 'max'),
            text: t,
          };
        }
        // Strain/VCF SHA-256 registry objects ({"_id":"RSP13667","strain":...,"sha256_vcf":...})
        if (typeof rec.sha256_vcf === 'string' && typeof rec._id === 'string') {
          return {
            protocol: 'rsp',
            op: 'register',
            tick: rec._id.slice(0, 64),
            amount: null,
            text: t,
          };
        }
      }
    } catch {
      // fall through to truncated/concatenated token JSON check (e.g. two {...}{...} or 80-byte cut)
    }
  }

  const mProto = RE_TRUNCATED_JSON_PROTO.exec(norm);
  if (mProto) {
    return {
      protocol: slugProtocol(mProto[1]),
      op: RE_JSON_OP.exec(norm)?.[1] ?? null,
      tick: RE_JSON_TICK.exec(norm)?.[1] ?? null,
      amount: RE_JSON_AMT.exec(norm)?.[1] ?? null,
      text: t,
    };
  }
  return null;
}

/** Try to interpret a decoded string as a structured protocol message. */
export function detectFromText(text: string): Omit<DecodedOp, 'vout' | 'payload_hex'> | null {
  const t = text.trim();
  if (!t) return null;

  const jsonOp = detectJsonProtocol(t);
  if (jsonOp) return jsonOp;

  const thorOut = RE_THOR_OUT.exec(t);
  if (thorOut) {
    return { protocol: 'thorchain', op: thorOut[1].toUpperCase(), tick: null, amount: null, text: t };
  }
  if (RE_LIFI.test(t)) {
    return { protocol: 'lifi', op: 'bridge', tick: null, amount: null, text: t.replace(/[\u0000-\u001f]+/g, ' ').trim() };
  }
  const thor = RE_THOR_MEMO.exec(t);
  if (thor) {
    const parts = t.split(':');
    const opUpper = thor[1].toUpperCase();
    return { protocol: 'thorchain', op: opUpper, tick: extractThorTick(opUpper, parts[1]), amount: null, text: t };
  }
  const thorOrder = RE_THOR_SHORT_ORDER.exec(t);
  if (thorOrder) {
    return { protocol: 'thorchain', op: 'O', tick: extractThorTick('O', thorOrder[1]), amount: null, text: t };
  }
  if (RE_THOR_BARE.test(t)) {
    return { protocol: 'thorchain', op: t.toUpperCase(), tick: null, amount: null, text: t };
  }

  const bridge = RE_BRIDGE_MEMO.exec(t);
  if (bridge) {
    return {
      protocol: 'bridge-memo',
      op: bridge[2].toLowerCase(),
      tick: bridge[4].slice(0, 64),
      amount: bridge[3] ? bridge[3].replace(/\.$/, '') : null,
      text: t,
    };
  }

  if (RE_EVM_HASH.test(t)) {
    return { protocol: 'evm-hash', op: null, tick: null, amount: null, text: t };
  }
  const hashFields = RE_EVM_HASH_FIELDS.exec(t);
  if (hashFields) {
    const op = /\|depositor=/i.test(hashFields[2]) ? 'deposit' : 'fields';
    return { protocol: 'evm-hash', op, tick: null, amount: null, text: t };
  }
  if (RE_EVM_ADDRESS.test(t)) {
    return { protocol: 'evm-hash', op: 'address', tick: null, amount: null, text: t };
  }

  const data = RE_DATA_URI.exec(t);
  if (data) {
    // The whole URI is kept as text so the UI can render images inline.
    return { protocol: 'data-uri', op: data[1].toLowerCase(), tick: null, amount: null, text: t };
  }

  // Bare marker followed by nothing, a control/non-ASCII byte, or unreadable binary tail.
  for (const tag of Object.keys(MARKER_TAGS)) {
    if (
      t.startsWith(tag) &&
      (t.length === tag.length || t.charCodeAt(tag.length) < 0x20 || t.charCodeAt(tag.length) >= 0x80 || !isReadableText(t))
    ) {
      return { protocol: MARKER_TAGS[tag], op: null, tick: null, amount: null, text: tag };
    }
  }

  if (TAG_WORDS.has(t.toLowerCase())) {
    return { protocol: 'tag', op: t, tick: null, amount: null, text: t };
  }

  for (const p of PREFIX_PROTOCOLS) {
    const m = p.re.exec(t);
    if (m) {
      return {
        protocol: p.protocol,
        op: p.op ? p.op(m) : null,
        tick: p.tick ? p.tick(m) : null,
        amount: p.amount ? p.amount(m) : null,
        text: t.slice(0, 200),
      };
    }
  }

  if (RE_HEX_0X_OTHER.test(t) || RE_P_HEX.test(t) || RE_BARE_HEX.test(t)) {
    return { protocol: 'hash', op: null, tick: null, amount: null, text: t };
  }

  if (RE_BARE_BTC_ADDRESS.test(t)) {
    return { protocol: 'btc-address', op: 'address', tick: null, amount: null, text: t };
  }

  // Digits, punctuation, a single character, or UTF-8 replacement/binary noise:
  // not a human message. Counted as binary so it drops out of feeds and AI classification.
  if (t.length <= 1 || RE_NO_LETTERS.test(t) || !isReadableText(t)) {
    return { protocol: 'binary', op: null, tick: null, amount: null, text: null };
  }

  return null;
}

const STACKS_OPS: Record<string, string> = {
  '[': 'block-commit',
  '^': 'leader-key',
  p: 'pre-stx',
  x: 'stack-stx',
  '$': 'transfer-stx',
  '#': 'delegate-stx',
  '-': 'vote-for-aggregate-key',
};

function readU16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function readU32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function readU64(b: Uint8Array, o: number): bigint {
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(b[o + i]);
  return v;
}

function formatDivisible(v: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Omni Layer property ids we can name; 31 is Tether. Others are shown as omni#N. */
const OMNI_PROPERTIES: Record<number, { tick: string; divisible: boolean }> = {
  1: { tick: 'OMNI', divisible: true },
  2: { tick: 'TOMNI', divisible: true },
  3: { tick: 'MAID', divisible: false },
  31: { tick: 'USDT', divisible: true },
};

function detectOmni(p: Uint8Array): Omit<DecodedOp, 'vout' | 'payload_hex'> {
  // "omni" + version(2) + type(2) + ...
  if (p.length >= 8) {
    const type = readU16(p, 6);
    if (type === 0 && p.length >= 20) {
      const propertyId = readU32(p, 8);
      const raw = readU64(p, 12);
      const known = OMNI_PROPERTIES[propertyId];
      const tick = known ? known.tick : `omni#${propertyId}`;
      const amount = known?.divisible === false ? raw.toString() : formatDivisible(raw, 8);
      return { protocol: 'omni', op: 'simple-send', tick, amount, text: `Omni simple send · ${amount} ${tick}` };
    }
    return { protocol: 'omni', op: `type-${type}`, tick: null, amount: null, text: `Omni transaction type ${type}` };
  }
  return { protocol: 'omni', op: null, tick: null, amount: null, text: 'Omni transaction' };
}

const MAGIC_WITNESS = [0xaa, 0x21, 0xa9, 0xed];
const MAGIC_OTS = [0x01, 0x09, 0xf9, 0x11, 0x02];
const MAGIC_OPENASSETS = [0x4f, 0x41, 0x01, 0x00];

/** Classify one OP_RETURN script into a structured op. */
export function decodeScript(script: Uint8Array | string, vout = -1): DecodedOp | null {
  const bytes = typeof script === 'string' ? hexToBytes(script) : script;
  const parsed = parseOpReturnScript(bytes);
  if (!parsed) return null;

  const payload = concat(parsed.pushes);
  const payload_hex = bytesToHex(payload).slice(0, PAYLOAD_HEX_MAX);
  const base = { vout, payload_hex };

  if (parsed.runes) return { ...base, protocol: 'runes', op: null, tick: null, amount: null, text: null };
  if (payload.length === 0) return { ...base, protocol: 'binary', op: null, tick: null, amount: null, text: null };

  if (payload.length === 36 && startsWithBytes(payload, MAGIC_WITNESS)) {
    return { ...base, protocol: 'witness-commitment', op: null, tick: null, amount: null, text: null };
  }
  const oap = decodeOapOpReturn(payload);
  if (oap) {
    return {
      ...base,
      protocol: 'oap',
      op: oap.mode,
      tick: oap.slugHint ?? `ns:${oap.namespaceHex}`,
      amount: String(oap.itemCount),
      text: oap.summaryText,
    };
  }
  if (startsWith(payload, 'omni')) return { ...base, ...detectOmni(payload) };
  if (startsWith(payload, 'CNTRPRTY')) {
    return { ...base, protocol: 'counterparty', op: null, tick: null, amount: null, text: 'Counterparty transaction' };
  }
  if (startsWithBytes(payload, MAGIC_OTS) || startsWith(payload, 'OpenTimestamps') || startsWith(payload, '\x00OpenTimestamps')) {
    return { ...base, protocol: 'opentimestamps', op: 'attest', tick: null, amount: null, text: 'OpenTimestamps attestation' };
  }
  if (startsWith(payload, 'DOCPROOF') && payload.length >= 40) {
    return {
      ...base,
      protocol: 'docproof',
      op: 'sha256',
      tick: null,
      amount: null,
      text: `Proof of Existence · ${bytesToHex(payload.subarray(8, 40))}`,
    };
  }
  if (startsWithBytes(payload, MAGIC_OPENASSETS)) {
    return { ...base, protocol: 'openassets', op: null, tick: null, amount: null, text: 'Open Assets marker' };
  }
  if (startsWith(payload, 'RSKBLOCK:')) {
    return { ...base, protocol: 'rootstock', op: 'merge-mining', tick: null, amount: null, text: 'Rootstock merge-mining tag' };
  }
  if (startsWith(payload, 'CORE') && payload.length >= 5 && payload[4] < 0x20) {
    return { ...base, protocol: 'core-dao', op: 'validator-tag', tick: null, amount: null, text: 'Core DAO delegation tag' };
  }
  if (startsWith(payload, 'EXSAT')) {
    return { ...base, protocol: 'exsat', op: null, tick: null, amount: null, text: 'exSat data tag' };
  }
  if (startsWith(payload, 'X2') && payload.length >= 3 && STACKS_OPS[String.fromCharCode(payload[2])]) {
    const op = STACKS_OPS[String.fromCharCode(payload[2])];
    return { ...base, protocol: 'stacks', op, tick: null, amount: null, text: `Stacks ${op}` };
  }
  if (startsWith(payload, 'sys') && payload.length >= 4 && payload[3] >= 0x80) {
    return { ...base, protocol: 'syscoin', op: 'merge-mining', tick: null, amount: null, text: 'Syscoin merge-mining tag' };
  }
  if (startsWith(payload, 'rift') && payload.length >= 12 && payload.some((b) => b < 0x09 || b > 0x7e)) {
    return { ...base, protocol: 'rift', op: null, tick: null, amount: null, text: 'Rift commitment' };
  }

  const text = utf8.decode(payload);
  const structured = detectFromText(text);
  if (structured) return { ...base, ...structured };

  if (isReadableText(text)) {
    return { ...base, protocol: 'text', op: null, tick: null, amount: null, text: text.trim() };
  }
  return { ...base, protocol: 'binary', op: null, tick: null, amount: null, text: null };
}

function primaryProtocol(ops: DecodedOp[]): string {
  for (const op of ops) if (op.protocol !== 'text' && op.protocol !== 'binary' && op.protocol !== 'runes') return op.protocol;
  if (ops.some((o) => o.protocol === 'text')) return 'text';
  if (ops.some((o) => o.protocol === 'runes')) return 'runes';
  return 'binary';
}

function joinTexts(ops: DecodedOp[]): string | null {
  const texts: string[] = [];
  for (const op of ops) if (op.text) texts.push(op.text);
  if (texts.length === 0) return null;
  return [...new Set(texts)].join('\n');
}

/** Decode every OP_RETURN output of a transaction. */
export function decodeTx(outputs: TxOutput[]): DecodedTx {
  const ops: DecodedOp[] = [];
  let recipient: string | null = null;
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    const script = typeof out.scriptpubkey === 'string' ? hexToBytes(out.scriptpubkey) : out.scriptpubkey;
    if (script.length > 0 && script[0] === 0x6a) {
      try {
        const op = decodeScript(script, i);
        if (op) ops.push(op);
      } catch {
        // malformed script: skip this output
      }
    } else if (recipient == null && out.scriptpubkey_address) {
      recipient = out.scriptpubkey_address;
    }
  }
  return {
    ops,
    protocol: ops.length ? primaryProtocol(ops) : 'binary',
    content: joinTexts(ops),
    recipient,
    has_runes: ops.some((o) => o.protocol === 'runes'),
  };
}

/**
 * Re-derive ops from text that was stored before the registry existed. Legacy
 * rows joined the decoded text of every OP_RETURN output with a newline, so a
 * $LEAF tx is two JSON lines; a PGP-armoured message is many lines that must
 * stay one op. Lines are split only when every line is itself structured.
 */
export function reparseContent(content: string): { ops: DecodedOp[]; protocol: string } {
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  const perLine =
    lines.length > 1 && lines.length <= 8
      ? lines.map((l) => {
          const d = detectFromText(l);
          return d && d.protocol !== 'binary' ? d : null;
        })
      : null;
  const ops: DecodedOp[] = [];
  if (perLine && perLine.every(Boolean)) {
    perLine.forEach((d, i) => ops.push({ vout: i, payload_hex: '', ...(d as NonNullable<typeof d>) }));
  } else {
    const d = detectFromText(content);
    if (d) ops.push({ vout: -1, payload_hex: '', ...d });
    else ops.push({ vout: -1, payload_hex: '', protocol: 'text', op: null, tick: null, amount: null, text: content.trim() });
  }
  return { ops, protocol: primaryProtocol(ops) };
}

export const PROTOCOL_LABELS: Record<string, string> = {
  text: 'Message',
  binary: 'Binary',
  runes: 'Runes',
  omni: 'Omni Layer',
  thorchain: 'THORChain',
  'bridge-memo': 'Bridge memo',
  'evm-hash': 'EVM hash',
  'btc-address': 'BTC address',
  hash: 'Hash',
  pw: 'PW family',
  tag: 'Tag',
  counterparty: 'Counterparty',
  vlgr: 'VLGR',
  atlnotice: 'atlnotice',
  bernstein: 'Bernstein',
  anchor: 'Anchor',
  'cb-hash': 'CB hash',
  stamphash: 'StmpHash',
  mtld: 'MTLD',
  soda: 'SODA',
  sentinel: 'Sentinel',
  ledge: 'lEdge',
  bitfee: 'bitfee',
  'witness-commitment': 'Witness commitment',
  rootstock: 'Rootstock',
  'core-dao': 'Core DAO',
  exsat: 'exSat',
  stacks: 'Stacks',
  syscoin: 'Syscoin',
  lifi: 'LI.FI',
  'data-uri': 'Inline file',
  nft: 'NFT',
  oap: 'Open Archive Protocol',
  satflow: 'SATFLOW',
  'brc20-prog': 'BRC20PROG',
  dio: 'DIO',
  alpn: 'ALPN',
  opentimestamps: 'OpenTimestamps',
  docproof: 'Proof of Existence',
  openassets: 'Open Assets',
  rift: 'Rift',
  symb: 'SYMB',
  pond: 'POND',
  yuna: 'YUNA',
  did: 'W3C DID',
  timeseal: 'Timeseal',
  pqrgb: 'PQRGB',
  rgb: 'RGB',
  cleave: 'CLEAVE',
  aibtc: 'aibtc',
  bmm: 'Drivechain BMM',
  keyless: 'KEYLESS',
  sdex: 'SDEX',
  bttypay: 'bttypay',
  fp: 'FP',
  qh1: 'QH1',
  aede: 'AEDE',
  ain: 'AIN',
  ipfs: 'IPFS',
  stamp: 'Bitcoin Stamps',
  pumpologia: 'Pumpologia',
  rsp: 'RSP Registry',
  verigent: 'Verigent',
  arkv: 'ARKV',
  top8: 'TOP8',
  tbp2: 'TBP2',
};

/** Short, human-friendly label for a protocol slug. */
export function protocolLabel(protocol: string): string {
  return PROTOCOL_LABELS[protocol] ?? protocol.toUpperCase();
}
