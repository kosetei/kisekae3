import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyVideoPromptAlignment, connectVideoLoopInput, videoEffectiveFrames, videoEffectiveSeconds, videoLoopPromptHeader, workflowToVideoPrompt } from '../lib/generator.js';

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

function objectInfoFor(workflow, graph) {
  const nodes = [...workflow.nodes, ...graph.nodes].filter((node) => node.type !== 'MarkdownNote');
  const info = {};
  for (const node of nodes) {
    const required = (info[node.type]?.input?.required ?? {});
    for (const name of Object.keys(node.widgets_values_named ?? {})) required[name] = [[], {}];
    for (let i = 0; i < (node.widgets_values ?? []).length; i += 1) required[`w${i}`] = [[], {}];
    info[node.type] = { input: { required } };
  }
  return info;
}

test('実効秒数は workflow の 17k+5 フレームグリッドに合わせる', () => {
  assert.equal(videoEffectiveFrames(5), 124);
  assert.equal(videoEffectiveSeconds(5).toFixed(2), '5.17');
  assert.equal(videoEffectiveFrames(7), 175);
  assert.equal(videoEffectiveSeconds(7).toFixed(2), '7.29');
  assert.equal(videoEffectiveFrames(8), 192);
  assert.equal(videoEffectiveSeconds(8).toFixed(2), '8.00');
  assert.equal(videoEffectiveFrames(1), 39);
  assert.equal(videoEffectiveFrames(undefined), 124);
});

test('ループ時は先頭行を FL2VA の固定文に差し替え、実効長を2桁で書く', () => {
  const body = 'integrated_multimodal_description: [Shot 1] 同じ絵に戻る。';
  const current = `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n${body}`;
  const looped = applyVideoPromptAlignment(current, { loop: true, seconds: 7 });
  assert.equal(looped, `${videoLoopPromptHeader(7)}\n\n${body}`);
  assert.match(looped, /Picture 2 \(from Shot 1\) aligns with the 7\.29-second mark/);
  assert.equal(applyVideoPromptAlignment(looped, { loop: true, seconds: 7 }), looped);

  const restored = applyVideoPromptAlignment(looped, { loop: false, seconds: 7 });
  assert.equal(restored, current);
});

test('ループ時に先頭行が無ければ FL2VA の固定文を足す', () => {
  const result = applyVideoPromptAlignment('integrated_multimodal_description: 静止したまま戻る。', { loop: true, seconds: 5.5 });
  assert.match(result, /5\.88-second mark/);
  assert.equal(applyVideoPromptAlignment('任意の文', { loop: false }), '任意の文');
  assert.equal(applyVideoPromptAlignment('', { loop: true, seconds: 5 }), videoLoopPromptHeader(5));
});

test('ループ指定は API prompt の prompt 文と last_frame の両方を切り替える', () => {
  const built = workflowToVideoPrompt(workflow, objectInfoFor(workflow, graph), {
    prompt: videoLoopPromptHeader(5),
    seed: 1,
    filenamePrefix: 'test',
    imageName: 'source.png',
    seconds: 5,
    loop: true,
  });
  const target = built.prompt[`${prefix}104`];
  assert.equal(target.inputs.prompt, videoLoopPromptHeader(5));
  assert.deepEqual(target.inputs.last_frame, ['142', 0]);
  assert.equal(built.prompt[`${prefix}111`].inputs.value, 5);
});

test('動画シードを指定したときだけ workflow の noise_seed を上書きする', () => {
  const info = objectInfoFor(workflow, graph);
  const noiseId = `${prefix}15`;
  const base = {
    prompt: videoLoopPromptHeader(5),
    filenamePrefix: 'seed-test',
    imageName: 'source.png',
    seconds: 5,
    loop: false,
  };
  const fixed = workflowToVideoPrompt(workflow, info, base);
  assert.equal(fixed.prompt[noiseId].inputs.noise_seed, 793369680225544);
  const overridden = workflowToVideoPrompt(workflow, info, { ...base, seed: 12345 });
  assert.equal(overridden.prompt[noiseId].inputs.noise_seed, 12345);
});

test('last_frame のないワークフローではループ指定を拒否する', () => {
  const empty = {
    nodes: [{ id: 1, type: 'g', inputs: [] }],
    definitions: { subgraphs: [{ id: 'g', inputs: [], links: [], nodes: [], inputNode: { id: -10 } }] },
  };
  assert.throws(() => connectVideoLoopInput(apiNodes(), empty, 136), /last_frame/);
});

test('ループ時はキャンバスと同じサイズにリサイズした画像を先頭と末尾の両方へ渡す', () => {
  const built = workflowToVideoPrompt(workflow, objectInfoFor(workflow, graph), {
    prompt: 'test',
    seed: 1,
    filenamePrefix: 'test',
    imageName: 'source.png',
    seconds: 5,
    loop: true,
  });
  const target = built.prompt[`${prefix}104`];
  assert.deepEqual(target.inputs.first_frame, ['142', 0]);
  assert.deepEqual(target.inputs.last_frame, ['142', 0]);
  assert.equal(built.prompt['136'].inputs.image, 'source.png');
  assert.deepEqual(built.prompt['142'].inputs.image, ['136', 0]);
});

test('ループなしでは先頭を生画像のままにする', () => {
  const built = workflowToVideoPrompt(workflow, objectInfoFor(workflow, graph), {
    prompt: 'test',
    seed: 1,
    filenamePrefix: 'test',
    imageName: 'source.png',
    seconds: 5,
  });
  const target = built.prompt[`${prefix}104`];
  assert.deepEqual(target.inputs.first_frame, ['136', 0]);
  assert.equal(target.inputs.last_frame, undefined);
});
