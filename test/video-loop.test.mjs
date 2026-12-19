import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectVideoLoopInput } from '../lib/generator.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', 'fast_h3_i2v.json'), 'utf8'));
const graphNode = workflow.nodes.find((node) =>
  workflow.definitions.subgraphs.some((graph) => graph.id === node.type));
const graph = workflow.definitions.subgraphs.find((item) => item.id === graphNode.type);
const prefix = `subgraph_${graphNode.id}_`;

function apiNodes() {
  return {
    136: { class_type: 'LoadImage', inputs: { image: 'source.png' } },
    [`${prefix}104`]: { class_type: 'MiniMaxH3ImageToVideo', inputs: { first_frame: ['136', 0] } },
  };
}

test('ループ指定は last_frame に first_frame と同じ LoadImage を接続する', () => {
  const prompt = apiNodes();
  connectVideoLoopInput(prompt, workflow, 136, prefix);
  assert.deepEqual(prompt[`${prefix}104`].inputs.last_frame, ['136', 0]);
  assert.deepEqual(prompt[`${prefix}104`].inputs.first_frame, ['136', 0]);
});

test('last_frame のないワークフローではループ指定を拒否する', () => {
  const empty = {
    nodes: [{ id: 1, type: 'g', inputs: [] }],
    definitions: { subgraphs: [{ id: 'g', inputs: [], links: [], nodes: [], inputNode: { id: -10 } }] },
  };
  assert.throws(() => connectVideoLoopInput(apiNodes(), empty, 136), /last_frame/);
});
