/**
 * The control link's message encryption (firmware 10.03 / app 3.5.0, `can_encrypt=1` in the scope's
 * config, on unless set to 0). After a successful verify_client on port 4700 the scope refuses
 * plaintext requests ("RPC plaintext rejected") and the connection carries `rpc1` frames only. The
 * picture ports (4800/4804) are not encrypted.
 *
 *   verify_client reply  result.key_envelope = { version: 1, wrap: 'RSA-OAEP-SHA256', kdf: 'HKDF-SHA256',
 *                        cipher: 'AES-128-GCM', msg_fmt: 'rpc1', data: base64 }
 *   data                 RSA-OAEP (SHA-256, MGF1 SHA-256) to the app key's public half, label
 *                        "seestar-rpc-envelope-v1:" + challenge → 48 bytes: kid (16) | master (32)
 *   keys                 HKDF-SHA256(salt kid, ikm master, info "seestar-rpc-v1/json/c2s"|"…/s2c"), 20 bytes:
 *                        AES key (16) | nonce prefix (4)
 *   frame                "rpc1:" + base64(kid 16 | seq u64 BE | nonce 12 | ciphertext | tag 16) + CRLF,
 *                        nonce = prefix | seq, seq counting from 1 per direction and per connection
 *   aad                  "seestar-field-v1" | direction (0 c2s, 1 s2c) | kid | seq | nonce | 00 04 "json" | 6 × 00
 *
 * get_verify_str and verify_client always go in plaintext; a reply may come either way. Read from
 * com.zwo.seestar.socket.RpcCryptoSession (app 3.5.0) and zwoair_imager 10.03's RpcCryptoSession.
 */
import crypto from 'node:crypto';

export const RPC1_PREFIX = 'rpc1:';
const MATERIAL_BYTES = 48;
const KID_BYTES = 16;
const HEADER_BYTES = 36;
const TAG_BYTES = 16;
const ENVELOPE_LABEL = 'seestar-rpc-envelope-v1:';
const KDF_INFO = 'seestar-rpc-v1/json/';
const AAD_TAG = Buffer.from('seestar-field-v1', 'utf8');
const AAD_TAIL = Buffer.concat([Buffer.from([0, 4]), Buffer.from('json', 'utf8'), Buffer.alloc(6)]);
/** the handshake's own requests stay plaintext */
const PLAINTEXT_METHODS = new Set(['get_verify_str', 'verify_client']);

export interface KeyEnvelope {
  version?: unknown;
  wrap?: unknown;
  kdf?: unknown;
  cipher?: unknown;
  msg_fmt?: unknown;
  data?: unknown;
}

/** The 48-byte key material from a verify_client reply's key_envelope; throws when the envelope is not the known v1. */
export function unwrapKeyEnvelope(privatePem: string, envelope: KeyEnvelope, challenge: string): { material: Buffer; wholeMessage: boolean } {
  if (envelope.version !== 1 || envelope.wrap !== 'RSA-OAEP-SHA256' || envelope.kdf !== 'HKDF-SHA256' || envelope.cipher !== 'AES-128-GCM' || typeof envelope.data !== 'string') {
    throw new Error(`unknown key envelope from the Seestar (${JSON.stringify({ ...envelope, data: undefined })})`);
  }
  const material = crypto.privateDecrypt(
    { key: privatePem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', oaepLabel: Buffer.from(ENVELOPE_LABEL + challenge, 'utf8') },
    Buffer.from(envelope.data, 'base64'),
  );
  if (material.length !== MATERIAL_BYTES) throw new Error(`the Seestar's key envelope holds ${material.length} bytes, not ${MATERIAL_BYTES}`);
  return { material, wholeMessage: envelope.msg_fmt === 'rpc1' };
}

/** The scope's side of unwrapKeyEnvelope (the test fake's). */
export function wrapKeyEnvelope(publicPem: string, material: Buffer, challenge: string): KeyEnvelope {
  const data = crypto.publicEncrypt(
    { key: publicPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', oaepLabel: Buffer.from(ENVELOPE_LABEL + challenge, 'utf8') },
    material,
  );
  return { version: 1, wrap: 'RSA-OAEP-SHA256', kdf: 'HKDF-SHA256', cipher: 'AES-128-GCM', msg_fmt: 'rpc1', data: data.toString('base64') };
}

function derive(kid: Buffer, master: Buffer, direction: 'c2s' | 's2c'): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', master, kid, Buffer.from(KDF_INFO + direction, 'utf8'), 20));
}

function aad(direction: 0 | 1, header: Buffer): Buffer {
  return Buffer.concat([AAD_TAG, Buffer.from([direction]), header, AAD_TAIL]);
}

/**
 * One connection's rpc1 state. `client` encrypts with c2s and reads s2c (the driver); `scope` the
 * other way round (the test fake). Inactive (old firmware, or before the handshake) it passes lines through.
 */
export class RpcCryptoSession {
  private kid: Buffer = Buffer.alloc(0);
  private tx: Buffer = Buffer.alloc(0);
  private rx: Buffer = Buffer.alloc(0);
  private txSeq = 0n;
  private rxSeq = 0n;
  private on = false;

  constructor(private readonly role: 'client' | 'scope' = 'client') {}

  get active(): boolean {
    return this.on;
  }

  install(material: Buffer, wholeMessage: boolean): void {
    this.clear();
    if (material.length !== MATERIAL_BYTES) throw new Error(`key material must be ${MATERIAL_BYTES} bytes`);
    if (!wholeMessage) return;
    this.kid = Buffer.from(material.subarray(0, KID_BYTES));
    const master = material.subarray(KID_BYTES);
    const c2s = derive(this.kid, master, 'c2s');
    const s2c = derive(this.kid, master, 's2c');
    [this.tx, this.rx] = this.role === 'client' ? [c2s, s2c] : [s2c, c2s];
    this.on = true;
  }

  clear(): void {
    this.kid.fill(0);
    this.tx.fill(0);
    this.rx.fill(0);
    this.kid = Buffer.alloc(0);
    this.tx = Buffer.alloc(0);
    this.rx = Buffer.alloc(0);
    this.txSeq = 0n;
    this.rxSeq = 0n;
    this.on = false;
  }

  /** One JSON line (no CRLF) as it goes on the wire, CRLF included. */
  encode(json: string, method?: string): string {
    if (!this.on || (method !== undefined && PLAINTEXT_METHODS.has(method))) return json + '\r\n';
    const plain = Buffer.from(json, 'utf8');
    if (plain.includes(0)) throw new Error('an RPC message may not contain a NUL byte');
    this.txSeq += 1n;
    const seq = Buffer.alloc(8);
    seq.writeBigUInt64BE(this.txSeq);
    const nonce = Buffer.concat([this.tx.subarray(16, 20), seq]);
    const header = Buffer.concat([this.kid, seq, nonce]);
    const cipher = crypto.createCipheriv('aes-128-gcm', this.tx.subarray(0, 16), nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad(this.role === 'client' ? 0 : 1, header));
    const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return RPC1_PREFIX + Buffer.concat([header, body]).toString('base64') + '\r\n';
  }

  /** One received line (CRLF stripped) as JSON text; plaintext passes through. Throws on a frame that does not check out. */
  decode(line: string): string {
    if (!line.startsWith(RPC1_PREFIX)) return line;
    if (!this.on) throw new Error('an rpc1 frame arrived before the session keys');
    const b64 = line.slice(RPC1_PREFIX.length);
    const raw = Buffer.from(b64, 'base64');
    if (raw.toString('base64') !== b64) throw new Error('rpc1 frame is not canonical base64');
    if (raw.length < HEADER_BYTES + TAG_BYTES) throw new Error('rpc1 frame too short');
    if (!crypto.timingSafeEqual(raw.subarray(0, KID_BYTES), this.kid)) throw new Error('rpc1 frame for another session');
    const seqBytes = raw.subarray(16, 24);
    const seq = seqBytes.readBigUInt64BE();
    if (seq <= this.rxSeq) throw new Error(`rpc1 frame replayed or out of order (seq ${seq} after ${this.rxSeq})`);
    const nonce = raw.subarray(24, HEADER_BYTES);
    if (!nonce.equals(Buffer.concat([this.rx.subarray(16, 20), seqBytes]))) throw new Error('rpc1 frame nonce mismatch');
    const decipher = crypto.createDecipheriv('aes-128-gcm', this.rx.subarray(0, 16), nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(this.role === 'client' ? 1 : 0, raw.subarray(0, HEADER_BYTES)));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(raw.subarray(HEADER_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
    if (plain.includes(0)) throw new Error('rpc1 frame holds a NUL byte');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    this.rxSeq = seq;
    return text;
  }
}
