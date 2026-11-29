import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncShippedDir } from '../agent/omp/setup.js';

test('shipped skills: new ones copied, unedited ones follow the new text, edited ones kept', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  const src = path.join(root, 'tmpl');
  const dest = path.join(root, 'ws');
  const shipped = path.join(root, 'shipped');
  const put = (dir: string, rel: string, t: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), t);
  };
  const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
  put(src, 'a/SKILL.md', 'a v1');
  put(src, 'b/SKILL.md', 'b v1');
  syncShippedDir(src, dest, shipped);
  assert.equal(read(dest, 'a/SKILL.md'), 'a v1');
  // the agent edits b; both ship a v2
  put(dest, 'b/SKILL.md', 'b v1 + Learned: …');
  put(src, 'a/SKILL.md', 'a v2');
  put(src, 'b/SKILL.md', 'b v2');
  put(src, 'c/SKILL.md', 'c v1');
  const r = syncShippedDir(src, dest, shipped);
  assert.equal(read(dest, 'a/SKILL.md'), 'a v2');
  assert.equal(read(dest, 'b/SKILL.md'), 'b v1 + Learned: …');
  assert.equal(read(dest, 'c/SKILL.md'), 'c v1');
  assert.deepEqual(r.updated, ['a/SKILL.md']);
  assert.deepEqual(r.kept, ['b/SKILL.md']);
  // a workspace from before the shipped copies existed: equal to the template is recorded, the rest left
  const old = path.join(root, 'ws-old');
  const oldShipped = path.join(root, 'shipped-old');
  put(old, 'a/SKILL.md', 'a v2');
  put(old, 'b/SKILL.md', 'b v0');
  syncShippedDir(src, old, oldShipped);
  assert.equal(read(oldShipped, 'a/SKILL.md'), 'a v2');
  assert.equal(read(old, 'b/SKILL.md'), 'b v0');
});
