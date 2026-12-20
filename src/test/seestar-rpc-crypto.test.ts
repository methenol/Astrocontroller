/**
 * The rpc1 codec against a second implementation written straight from the app's Java
 * (com.zwo.seestar.socket.RpcCryptoSession, app 3.5.0): HMAC-SHA256 by hand for the key derivation,
 * the frame and AAD laid out byte by byte, so the codec is not only checked against itself.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { RpcCryptoSession, unwrapKeyEnvelope, wrapKeyEnvelope } from '../drivers/seestar/rpc-crypto.js';
import { testKeys } from './fake-seestar.js';

/** RpcCryptoSession.derive(): HMAC(kid, master) → HMAC(prk, "seestar-rpc-v1/json/<dir>" | 0x01)[0..20] */
function javaDerive(kid: Buffer, master: Buffer, dir: string): Buffer {
  const prk = crypto.createHmac('sha256', kid).update(master).digest();
  return crypto.createHmac('sha256', prk).update(Buffer.concat([Buffer.from('seestar-rpc-v1/json/' + dir), Buffer.from([1])])).digest().subarray(0, 20);
}

/** RpcCryptoSession.aad() */
function javaAad(direction: number, header: Buffer): Buffer {
  return Buffer.concat([Buffer.from('seestar-field-v1'), Buffer.from([direction]), header, Buffer.from([0, 4]), Buffer.from('json'), Buffer.alloc(6)]);
}

/** A frame as the app (direction 0, c2s) or the scope (direction 1, s2c) builds it. */
function javaFrame(material: Buffer, dir: 'c2s' | 's2c', seq: bigint, json: string): string {
  const kid = material.subarray(0, 16);
  const key = javaDerive(kid, material.subarray(16), dir);
  const seqB = Buffer.alloc(8);
  seqB.writeBigUInt64BE(seq);
  const nonce = Buffer.concat([key.subarray(16, 20), seqB]);
  const header = Buffer.concat([kid, seqB, nonce]);
  const c = crypto.createCipheriv('aes-128-gcm', key.subarray(0, 16), nonce);
  c.setAAD(javaAad(dir === 'c2s' ? 0 : 1, header));
  const ct = Buffer.concat([c.update(Buffer.from(json)), c.final(), c.getAuthTag()]);
  return 'rpc1:' + Buffer.concat([header, ct]).toString('base64');
}

describe('Seestar rpc1 encryption (firmware 10.03)', () => {
  const material = crypto.randomBytes(48);

  test('the driver reads frames built as the scope builds them, in order', () => {
    const s = new RpcCryptoSession('client');
    s.install(material, true);
    assert.equal(s.decode(javaFrame(material, 's2c', 1n, '{"id":1,"code":0}')), '{"id":1,"code":0}');
    assert.equal(s.decode(javaFrame(material, 's2c', 2n, '{"Event":"PiStatus"}')), '{"Event":"PiStatus"}');
    assert.equal(s.decode('{"plain":true}'), '{"plain":true}', 'plaintext replies still pass');
  });

  test('the driver writes frames exactly as the app does (byte for byte)', () => {
    const s = new RpcCryptoSession('client');
    s.install(material, true);
    const json = '{"id":10000,"method":"test_connection"}';
    assert.equal(s.encode(json, 'test_connection'), javaFrame(material, 'c2s', 1n, json) + '\r\n');
    assert.equal(s.encode(json, 'test_connection'), javaFrame(material, 'c2s', 2n, json) + '\r\n');
  });

  test('the handshake requests stay plaintext, and nothing is encrypted before the keys or under msg_fmt other than rpc1', () => {
    const s = new RpcCryptoSession('client');
    assert.equal(s.encode('{"a":1}', 'get_setting'), '{"a":1}\r\n');
    s.install(material, true);
    assert.equal(s.encode('{"m":"verify_client"}', 'verify_client'), '{"m":"verify_client"}\r\n');
    assert.equal(s.encode('{"m":"get_verify_str"}', 'get_verify_str'), '{"m":"get_verify_str"}\r\n');
    s.install(material, false);
    assert.equal(s.active, false);
    assert.equal(s.encode('{"a":1}', 'get_setting'), '{"a":1}\r\n');
  });

  test('replayed, reordered, foreign, tampered and wrong-direction frames are refused', () => {
    const s = new RpcCryptoSession('client');
    s.install(material, true);
    s.decode(javaFrame(material, 's2c', 5n, '{}'));
    assert.throws(() => s.decode(javaFrame(material, 's2c', 5n, '{}')), /replayed/);
    assert.throws(() => s.decode(javaFrame(material, 's2c', 4n, '{}')), /replayed/);
    assert.throws(() => s.decode(javaFrame(crypto.randomBytes(48), 's2c', 9n, '{}')), /another session/);
    assert.throws(() => s.decode(javaFrame(material, 'c2s', 9n, '{}')), /nonce/);
    const good = javaFrame(material, 's2c', 9n, '{"x":1}');
    const raw = Buffer.from(good.slice(5), 'base64');
    raw[raw.length - 20] ^= 1;
    assert.throws(() => s.decode('rpc1:' + raw.toString('base64')));
    assert.equal(s.decode(good), '{"x":1}', 'a refused frame does not advance the sequence');
  });

  test('a frame before the keys is refused', () => {
    assert.throws(() => new RpcCryptoSession('client').decode(javaFrame(material, 's2c', 1n, '{}')), /before the session keys/);
  });

  test('the key envelope unwraps with the app key and the challenge label only', () => {
    const keys = testKeys();
    const env = wrapKeyEnvelope(keys.publicPem, material, 'challenge-1');
    const { material: got, wholeMessage } = unwrapKeyEnvelope(keys.privatePem, env, 'challenge-1');
    assert.ok(got.equals(material));
    assert.equal(wholeMessage, true);
    assert.throws(() => unwrapKeyEnvelope(keys.privatePem, env, 'challenge-2'));
    assert.throws(() => unwrapKeyEnvelope(keys.privatePem, { ...env, cipher: 'AES-256-GCM' }, 'challenge-1'), /unknown key envelope/);
    assert.equal(unwrapKeyEnvelope(keys.privatePem, { ...env, msg_fmt: 'none' }, 'challenge-1').wholeMessage, false);
  });
});
