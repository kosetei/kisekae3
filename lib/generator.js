import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMFYUI_CONNECT_TIMEOUT_MS = 3000;
const CONFIG = {
  useMock: process.env.GENERATOR === 'mock',
  mockDelayMs: 1200,
  comfyui: {
    url: (process.env.COMFYUI_URL || 'http://127.0.0.1:8188').replace(/\/+$/, ''),
    workflowJson: process.env.COMFYUI_WORKFLOW || path.join(ROOT, 'image_flux2_klein_image_edit_9b_distilled.json'),
  },
};

let objectInfoPromise;

/**
 * @param {object} job
 * @param {string} job.characterId
 * @param {string} job.dressId
 * @param {string} job.characterFile
 * @param {string} job.dressFile
 * @param {string} job.outDir
 * @param {string} [job.outputStem]
 * @param {string} [job.prompt]
 * @param {boolean} [job.force]
 * @param {boolean} [job.disableLora]
 * @returns {Promise<{file: string, mock: boolean}>}
 */
export async function generateImage(job) {
  const submitted = await submitImage(job);
  return collectImage(job, submitted);
}

/**
 * 生成の投入だけを行う。ComfyUI の prompt_id が取れたら戻るため、キュー側は
 * 投入済みの仕事を「ComfyUI 待ち・実行中」として数えられる。
 * @returns {Promise<{mock: boolean, promptId: string|null, saveNodeIds?: string[]}>}
 */
export async function submitImage(job) {
  if (CONFIG.useMock) return { mock: true, promptId: null };
  return submitComfyImage(job);
}

/**
 * 投入済みの仕事の完了を待って画像を保存する。
 * @returns {Promise<{file: string, mock: boolean, promptId: string|null}>}
 */
export async function collectImage(job, submitted) {
  if (submitted?.mock || CONFIG.useMock) {
    const result = await mockGenerate(job);
    return { ...result, promptId: null };
  }
  return collectComfyImage(job, submitted);
}

export function getDefaultPrompt() {
  const workflow = readWorkflow();
  const parent = getWorkflowSubgraph(workflow);
  return parent.widgets_values_named?.text
    ?? parent.widgets_values?.[3]
    ?? '';
}

export function getDefaultSeed() {
  const workflow = readWorkflow();
  const parent = getWorkflowSubgraph(workflow);
  const graph = workflow.definitions.subgraphs.find((item) => item.id === parent.type);
  const randomNoise = graph?.nodes.find((node) => node.type === 'RandomNoise');
  const seed = randomNoise?.widgets_values_named?.noise_seed
    ?? parent.widgets_values_named?.noise_seed;
  return Number.isSafeInteger(seed) && seed >= 0 ? seed : null;
}

function readWorkflow() {
  return JSON.parse(fs.readFileSync(CONFIG.comfyui.workflowJson, 'utf8'));
}

function getWorkflowSubgraph(workflow) {
  const subgraphs = workflow.definitions?.subgraphs ?? [];
  const graphNode = workflow.nodes?.find((node) =>
    subgraphs.some((graph) => graph.id === node.type));
  if (!graphNode) throw new Error('Workflow JSON にサブグラフノードが見つかりません');
  return graphNode;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestComfyUi(url, options = {}) {
  const target = new URL(url);
  const client = target.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    let connectTimer;
    let requestTimer;
    const request = client.request(target, {
      method: options.method,
      headers: options.headers,
      agent: false,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('error', (error) => {
        clearTimeout(connectTimer);
        clearTimeout(requestTimer);
        reject(error);
      });
      response.on('end', () => {
        clearTimeout(connectTimer);
        clearTimeout(requestTimer);
        const body = Buffer.concat(chunks);
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          text: async () => body.toString('utf8'),
          json: async () => JSON.parse(body.toString('utf8')),
          arrayBuffer: async () => body,
        });
      });
    });

    request.on('socket', (socket) => {
      if (!socket.connecting) return;
      connectTimer = setTimeout(() => {
        request.destroy(new Error(`ComfyUI connection timed out after ${COMFYUI_CONNECT_TIMEOUT_MS}ms`));
      }, COMFYUI_CONNECT_TIMEOUT_MS);
      socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        clearTimeout(connectTimer);
      });
    });
    request.on('error', (error) => {
      clearTimeout(connectTimer);
      clearTimeout(requestTimer);
      reject(error);
    });
    if (options.timeoutMs) {
      requestTimer = setTimeout(() => {
        request.destroy(new Error(`ComfyUI request timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
    }
    if (options.body) request.write(options.body);
    request.end();
  });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

async function mockGenerate(job) {
  await sleep(CONFIG.mockDelayMs);

  const file = `${job.outputStem ?? job.dressId}.svg`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="768" viewBox="0 0 512 768">
  <rect width="512" height="768" fill="#eef2f7"/>
  <rect x="24" y="24" width="464" height="720" rx="12" fill="#ffffff" stroke="#c4ccd6" stroke-width="2"/>
  <text x="256" y="120" text-anchor="middle" font-family="sans-serif" font-size="28" fill="#334155">MOCK (生成プレースホルダー)</text>
  <text x="256" y="260" text-anchor="middle" font-family="sans-serif" font-size="22" fill="#334155">character: ${esc(job.characterId)}</text>
  <text x="256" y="320" text-anchor="middle" font-family="sans-serif" font-size="22" fill="#334155">dress: ${esc(job.dressId)}</text>
  <text x="256" y="430" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#64748b">ComfyUI ではなくモック生成です</text>
</svg>`;

  fs.writeFileSync(path.join(job.outDir, file), svg, 'utf8');
  return { file, mock: true };
}

async function getObjectInfo() {
  if (!objectInfoPromise) {
    objectInfoPromise = requestComfyUi(`${CONFIG.comfyui.url}/object_info`).then(async (response) => {
      if (!response.ok) {
        throw new Error(`ComfyUI object_info error (${response.status}): ${await response.text()}`);
      }
      return response.json();
    });
  }
  try {
    return await objectInfoPromise;
  } catch (error) {
    objectInfoPromise = undefined;
    throw error;
  }
}

function widgetFields(nodeInfo) {
  const fields = [];
  const schema = nodeInfo?.input ?? {};
  for (const section of ['required', 'optional']) {
    for (const [name, definition] of Object.entries(schema[section] ?? {})) {
      const options = definition[1] ?? {};
      if (options.forceInput || options.rawLink) continue;
      if (
        Array.isArray(definition[0])
        || Object.hasOwn(options, 'default')
        || options.image_upload
        || options.widget
      ) {
        fields.push(name);
      }
    }
  }
  return fields;
}

function createApiNode(node, objectInfo) {
  const info = objectInfo[node.type];
  if (!info) throw new Error(`ComfyUI にノード "${node.type}" がありません`);

  const apiNode = { class_type: node.type, inputs: {} };
  const values = node.widgets_values ?? [];
  const names = widgetFields(info);
  const namedValues = node.widgets_values_named ?? {};
  for (const section of ['required', 'optional']) {
    for (const [name, definition] of Object.entries(info.input?.[section] ?? {})) {
      const options = definition[1] ?? {};
      if (!options.forceInput && !options.rawLink && Object.hasOwn(namedValues, name)) {
        apiNode.inputs[name] = namedValues[name];
      }
    }
  }

  for (const [index, name] of names.entries()) {
    if (!Object.hasOwn(apiNode.inputs, name) && index < values.length) {
      apiNode.inputs[name] = values[index];
    }
  }

  // Dynamic combo (COMFY_DYNAMICCOMBO_V3) のネスト入力は schema のトップレベルに出ない。
  // widgets_values_named にある "selection.keep_percent" のようなキーをそのまま渡す。
  for (const [name, value] of Object.entries(namedValues)) {
    if (!Object.hasOwn(apiNode.inputs, name)) {
      apiNode.inputs[name] = value;
    }
  }
  return apiNode;
}

function apiId(prefix, id) {
  return `${prefix}${id}`;
}

function assignInput(apiNodes, nodeId, inputName, value) {
  const apiNode = apiNodes[nodeId];
  if (!apiNode) throw new Error(`Workflow 接続先ノード "${nodeId}" がありません`);
  apiNode.inputs[inputName] = value;
}

function isLoraLoader(node) {
  return node?.type?.startsWith('LoraLoader') ?? false;
}

function resolveLoraSource(nodeId, outputSlot, nodesById, linksById) {
  const visited = new Set();
  let source = { nodeId, slot: outputSlot };
  while (isLoraLoader(nodesById.get(source.nodeId))) {
    const node = nodesById.get(source.nodeId);
    if (visited.has(node.id)) throw new Error(`Workflow LoRA ノード "${node.id}" に循環接続があります`);
    visited.add(node.id);
    const output = node.outputs?.[source.slot];
    const input = node.inputs?.find((candidate) =>
      candidate.name.toLowerCase() === output?.name?.toLowerCase());
    const incomingLink = input?.link == null ? null : linksById.get(input.link);
    if (!incomingLink) {
      throw new Error(`Workflow LoRA ノード "${node.id}" の "${output?.name ?? source.slot}" 入力を解決できません`);
    }
    source = Array.isArray(incomingLink)
      ? { nodeId: incomingLink[1], slot: incomingLink[2] }
      : { nodeId: incomingLink.origin_id, slot: incomingLink.origin_slot };
  }
  return source;
}

function workflowToPrompt(workflow, objectInfo, { prompt, seed, filenamePrefix, disableLora = false }) {
  const graphNode = getWorkflowSubgraph(workflow);
  const graph = workflow.definitions.subgraphs.find((item) => item.id === graphNode.type);
  const prefix = `subgraph_${graphNode.id}_`;
  const apiNodes = {};
  const rootNodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const subgraphNodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const rootNodes = workflow.nodes.filter((node) =>
    node.id !== graphNode.id && node.type !== 'MarkdownNote'
      && !(disableLora && isLoraLoader(node)));
  const subgraphNodes = graph.nodes;

  for (const node of rootNodes) {
    apiNodes[String(node.id)] = createApiNode(node, objectInfo);
  }
  for (const node of subgraphNodes) {
    if (disableLora && isLoraLoader(node)) continue;
    apiNodes[apiId(prefix, node.id)] = createApiNode(node, objectInfo);
  }

  const outerLinks = new Map((workflow.links ?? []).map((link) => [link[0], link]));
  const innerLinks = new Map(graph.links.map((link) => [link.id, link]));
  const parentInputs = new Map((graphNode.inputs ?? []).map((input) => [input.name, input]));
  const parentWidgets = graphNode.widgets_values_named ?? {};
  const externalInputs = graph.inputs.map((input) => {
    const parentInput = parentInputs.get(input.name);
    if (parentInput?.link !== null && parentInput?.link !== undefined) {
      const link = outerLinks.get(parentInput.link);
      if (!link) throw new Error(`Workflow 入力 "${input.name}" の接続が見つかりません`);
      const source = disableLora
        ? resolveLoraSource(link[1], link[2], rootNodeById, outerLinks)
        : { nodeId: link[1], slot: link[2] };
      return { link: [String(source.nodeId), source.slot] };
    }
    if (Object.hasOwn(parentWidgets, input.name)) {
      return { value: input.name === 'text' ? prompt : parentWidgets[input.name] };
    }
    if (!parentInput?.widget) {
      return { skip: true };
    }
    return { value: input.name === 'text' ? prompt : graphNode.widgets_values?.[graph.inputs.indexOf(input)] };
  });

  for (const link of graph.links) {
    const target = subgraphNodes.find((node) => node.id === link.target_id);
    if (disableLora && isLoraLoader(target)) continue;
    if (!target && link.target_id !== graph.outputNode.id) {
      // The supplied workflow has incoming links to removed nodes with no outgoing links.
      if (graph.links.some((candidate) => candidate.origin_id === link.target_id)) {
        throw new Error(`Workflow references missing node "${link.target_id}"`);
      }
      continue;
    }
    const inputName = target?.inputs?.[link.target_slot]?.name;
    if (!inputName) {
      if (link.target_id === graph.outputNode.id) continue;
      throw new Error(`Workflow 入力 "${link.target_id}:${link.target_slot}" を解決できません`);
    }

    const source = disableLora
      ? resolveLoraSource(link.origin_id, link.origin_slot, subgraphNodeById, innerLinks)
      : { nodeId: link.origin_id, slot: link.origin_slot };
    if (source.nodeId === graph.inputNode.id) {
      const external = externalInputs[source.slot];
      if (!external?.skip) {
        assignInput(apiNodes, apiId(prefix, target.id), inputName,
          external.link ?? external.value);
      }
    } else {
      if (!subgraphNodeById.has(source.nodeId)) {
        throw new Error(`Workflow references missing node "${source.nodeId}"`);
      }
      assignInput(apiNodes, apiId(prefix, target.id), inputName,
        [apiId(prefix, source.nodeId), source.slot]);
    }
  }

  for (const link of workflow.links ?? []) {
    const [, originId, originSlot, targetId, targetSlot] = link;
    const source = disableLora
      ? resolveLoraSource(originId, originSlot, rootNodeById, outerLinks)
      : { nodeId: originId, slot: originSlot };
    if (String(originId) === String(graphNode.id)) {
      const output = graph.outputs[originSlot];
      const internalLink = innerLinks.get(output?.linkIds?.[0]);
      if (!internalLink) throw new Error(`Workflow 出力 "${originSlot}" の接続が見つかりません`);
      const internalSource = disableLora
        ? resolveLoraSource(internalLink.origin_id, internalLink.origin_slot, subgraphNodeById, innerLinks)
        : { nodeId: internalLink.origin_id, slot: internalLink.origin_slot };
      const target = workflow.nodes.find((node) => String(node.id) === String(targetId));
      const inputName = target?.inputs?.[targetSlot]?.name;
      if (!inputName) throw new Error(`Workflow 出力先 "${targetId}:${targetSlot}" を解決できません`);
      assignInput(apiNodes, String(targetId), inputName,
        [apiId(prefix, internalSource.nodeId), internalSource.slot]);
    } else if (String(targetId) !== String(graphNode.id)) {
      const target = workflow.nodes.find((node) => String(node.id) === String(targetId));
      if (disableLora && isLoraLoader(target)) continue;
      const inputName = target?.inputs?.[targetSlot]?.name;
      if (target && inputName) {
        assignInput(apiNodes, String(targetId), inputName, [String(source.nodeId), source.slot]);
      }
    }
  }

  if (seed !== undefined) {
    for (const node of Object.values(apiNodes)) {
      if (Object.hasOwn(node.inputs, 'noise_seed')) node.inputs.noise_seed = seed;
    }
  }

  const imageInput = graphNode.inputs.find((input) => input.name === 'image');
  const dressInput = graphNode.inputs.find((input) => input.name === 'image_1');
  const imageNodeIds = [imageInput, dressInput].map((input) => {
    const link = outerLinks.get(input?.link);
    if (!link) throw new Error(`Workflow の "${input?.name}" 画像入力が接続されていません`);
    const sourceNode = workflow.nodes.find((node) => String(node.id) === String(link[1]));
    if (sourceNode?.type !== 'LoadImage') {
      throw new Error(`Workflow の "${input.name}" は LoadImage ノードに接続してください`);
    }
    return String(sourceNode.id);
  });

  const saveNodes = Object.entries(apiNodes).filter(([, node]) => node.class_type === 'SaveImage');
  if (!saveNodes.length) throw new Error('Workflow JSON に SaveImage ノードがありません');
  for (const [, node] of saveNodes) node.inputs.filename_prefix = filenamePrefix;

  return { prompt: apiNodes, imageNodeIds, saveNodeIds: saveNodes.map(([id]) => id) };
}

function readVideoWorkflow() {
  const workflowPath = process.env.COMFYUI_VIDEO_WORKFLOW || path.join(ROOT, 'workflows', 'fast_h3_i2v.json');
  return JSON.parse(fs.readFileSync(workflowPath, 'utf8'));
}

function connectVideoFrameInput(apiNodes, workflow, imageNodeId, prefix, frameInputName) {
  const graphNode = getWorkflowSubgraph(workflow);
  const graph = workflow.definitions?.subgraphs?.find((item) => item.id === graphNode.type);
  if (!graph) throw new Error('動画ワークフローのサブグラフが見つかりません');
  const inputIndex = (graph.inputs ?? []).findIndex((input) => input.name === frameInputName);
  let target = null;
  if (inputIndex >= 0) {
    const link = (graph.links ?? []).find((item) =>
      item.origin_id === graph.inputNode?.id && item.origin_slot === inputIndex);
    const targetNode = link && (graph.nodes ?? []).find((node) => node.id === link.target_id);
    const inputName = targetNode?.inputs?.[link.target_slot]?.name;
    if (inputName) target = { nodeId: targetNode.id, inputName };
  }
  if (!target) {
    const fallback = (graph.nodes ?? []).find((node) =>
      node.inputs?.some((input) => input.name === frameInputName));
    if (fallback) target = { nodeId: fallback.id, inputName: frameInputName };
  }
  if (!target) throw new Error(`動画ワークフローに ${frameInputName} 入力がありません`);
  assignInput(apiNodes, apiId(prefix ?? `subgraph_${graphNode.id}_`, target.nodeId), target.inputName, [String(imageNodeId), 0]);
}

// ループ指定: 先頭と同じ画像を last_frame にも接続する。JSONは書き換えない。
export function connectVideoLoopInput(apiNodes, workflow, imageNodeId, prefix) {
  return connectVideoFrameInput(apiNodes, workflow, imageNodeId, prefix, 'last_frame');
}

// MiniMaxH3ImageToVideo は first_frame を stretch、last_frame を cover-crop で
// キャンバスへリサイズする。同じ元画像を渡すとジオメトリが微妙に違うため、
// キャンバスと同じサイズに事前リサイズした画像を両方に渡せるようにする。
const VIDEO_IMAGE_SCALE_TYPES = new Set(['ImageScaleToTotalPixels', 'ImageScale', 'ImageScaleBy']);

function findScaledImageNodeId(workflow, imageNodeId) {
  const links = new Map((workflow.links ?? []).map((link) => [link[0], link]));
  for (const node of workflow.nodes ?? []) {
    if (!VIDEO_IMAGE_SCALE_TYPES.has(node.type)) continue;
    const input = node.inputs?.find((candidate) => candidate.name === 'image');
    const link = input?.link == null ? null : links.get(input.link);
    if (link && String(link[1]) === String(imageNodeId)) return String(node.id);
  }
  return null;
}

export function workflowToVideoPrompt(workflow, objectInfo, { prompt, seed, filenamePrefix, imageName, seconds, loop = false }) {
  const graphNode = getWorkflowSubgraph(workflow);
  const graph = workflow.definitions.subgraphs.find((item) => item.id === graphNode.type);
  const prefix = `subgraph_${graphNode.id}_`;
  const apiNodes = {};
  const rootNodeById = new Map(workflow.nodes.map((node) => [node.id, node]));
  const subgraphNodes = graph.nodes;
  const subgraphNodeById = new Map(subgraphNodes.map((node) => [node.id, node]));

  for (const node of workflow.nodes.filter((node) => node.id !== graphNode.id && node.type !== 'MarkdownNote')) {
    apiNodes[String(node.id)] = createApiNode(node, objectInfo);
  }
  for (const node of subgraphNodes) {
    apiNodes[apiId(prefix, node.id)] = createApiNode(node, objectInfo);
  }

  const outerLinks = new Map((workflow.links ?? []).map((link) => [link[0], link]));
  const innerLinks = new Map(graph.links.map((link) => [link.id, link]));
  const parentInputs = new Map((graphNode.inputs ?? []).map((input) => [input.name, input]));
  const parentWidgets = graphNode.widgets_values_named ?? {};
  const externalInputs = graph.inputs.map((input, index) => {
    const parentInput = parentInputs.get(input.name);
    if (parentInput?.link !== null && parentInput?.link !== undefined) {
      const link = outerLinks.get(parentInput.link);
      if (!link) throw new Error(`Workflow 入力 "${input.name}" の接続が見つかりません`);
      return { link: [String(link[1]), link[2]] };
    }
    if (Object.hasOwn(parentWidgets, input.name)) {
      if (input.name === 'prompt' && typeof prompt === 'string') return { value: prompt };
      if (input.name === 'text' && typeof prompt === 'string') return { value: prompt };
      if ((input.name === 'value_1' || input.name === 'duration' || input.name === 'seconds') && Number.isFinite(Number(seconds))) {
        return { value: Number(seconds) };
      }
      return { value: parentWidgets[input.name] };
    }
    // ウィジェットもリンクも無い任意入力（例: last_frame 未接続）は渡さない
    if (!parentInput?.widget) {
      return { skip: true };
    }
    const fallback = graphNode.widgets_values?.[index];
    if ((input.name === 'prompt' || input.name === 'text') && typeof prompt === 'string') return { value: prompt };
    if ((input.name === 'value_1' || input.name === 'duration' || input.name === 'seconds') && Number.isFinite(Number(seconds))) {
      return { value: Number(seconds) };
    }
    return { value: fallback };
  });

  for (const link of graph.links) {
    const target = subgraphNodes.find((node) => node.id === link.target_id);
    if (!target && link.target_id !== graph.outputNode.id) {
      if (graph.links.some((candidate) => candidate.origin_id === link.target_id)) {
        throw new Error(`Workflow references missing node "${link.target_id}"`);
      }
      continue;
    }
    const inputName = target?.inputs?.[link.target_slot]?.name;
    if (!inputName) {
      if (link.target_id === graph.outputNode.id) continue;
      throw new Error(`Workflow 入力 "${link.target_id}:${link.target_slot}" を解決できません`);
    }
    if (link.origin_id === graph.inputNode.id) {
      const external = externalInputs[link.origin_slot];
      // サブグラフ側の prompt は親ノードに露出しないことがある。その場合は組み立てた prompt を直接渡す。
      const value = external?.skip && inputName === 'prompt' ? prompt : external?.link ?? external?.value;
      if (value !== undefined) {
        assignInput(apiNodes, apiId(prefix, target.id), inputName, value);
      }
    } else {
      if (!subgraphNodeById.has(link.origin_id)) {
        throw new Error(`Workflow references missing node "${link.origin_id}"`);
      }
      assignInput(apiNodes, apiId(prefix, target.id), inputName, [apiId(prefix, link.origin_id), link.origin_slot]);
    }
  }

  for (const link of workflow.links ?? []) {
    const [, originId, originSlot, targetId, targetSlot] = link;
    if (String(originId) === String(graphNode.id)) {
      const output = graph.outputs[originSlot];
      const internalLink = innerLinks.get(output?.linkIds?.[0]);
      if (!internalLink) throw new Error(`Workflow 出力 "${originSlot}" の接続が見つかりません`);
      const target = workflow.nodes.find((node) => String(node.id) === String(targetId));
      const inputName = target?.inputs?.[targetSlot]?.name;
      if (!inputName) throw new Error(`Workflow 出力先 "${targetId}:${targetSlot}" を解決できません`);
      assignInput(apiNodes, String(targetId), inputName, [apiId(prefix, internalLink.origin_id), internalLink.origin_slot]);
    } else if (String(targetId) !== String(graphNode.id)) {
      const target = workflow.nodes.find((node) => String(node.id) === String(targetId));
      const inputName = target?.inputs?.[targetSlot]?.name;
      if (target && inputName) {
        assignInput(apiNodes, String(targetId), inputName, [String(originId), originSlot]);
      }
    }
  }

  if (seed !== undefined) {
    for (const node of Object.values(apiNodes)) {
      if (Object.hasOwn(node.inputs, 'noise_seed')) node.inputs.noise_seed = seed;
    }
  }

  // 画像入力: first_frame という名前のサブグラフ入力に繋がる LoadImage を探す
  const imageInput = graphNode.inputs.find((input) => input.name === 'first_frame' || input.name === 'image');
  if (!imageInput) throw new Error('動画ワークフローに画像入力が見つかりません');
  const link = outerLinks.get(imageInput.link);
  if (!link) throw new Error(`動画ワークフローの "${imageInput.name}" 画像入力が接続されていません`);
  const sourceNode = workflow.nodes.find((node) => String(node.id) === String(link[1]));
  if (sourceNode?.type !== 'LoadImage') {
    throw new Error(`動画ワークフローの "${imageInput.name}" は LoadImage ノードに接続してください`);
  }
  apiNodes[String(sourceNode.id)].inputs.image = imageName;
  // ループ時はキャンバスと同じサイズにリサイズ済みの画像を先頭・末尾の両方へ渡す。
  // 生画像を渡すと first_frame は stretch、last_frame は cover-crop になり、
  // 同じ画像でも数ピクセルずれたジオメトリになって冒頭が微妙にずれる。
  const scaledNodeId = loop ? findScaledImageNodeId(workflow, sourceNode.id) : null;
  if (scaledNodeId) connectVideoFrameInput(apiNodes, workflow, scaledNodeId, prefix, 'first_frame');
  if (loop) connectVideoLoopInput(apiNodes, workflow, scaledNodeId ?? sourceNode.id, prefix);

  const saveNodes = Object.entries(apiNodes).filter(([, node]) => node.class_type === 'SaveVideo' || node.class_type === 'VHS_VideoCombine');
  if (!saveNodes.length) throw new Error('動画ワークフローに SaveVideo ノードがありません');
  for (const [, node] of saveNodes) node.inputs.filename_prefix = filenamePrefix;

  return { prompt: apiNodes, saveNodeIds: saveNodes.map(([id]) => id) };
}

function mimeType(filename) {
  return ({
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
  })[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

async function uploadImage(filename, id) {
  const remoteName = `kisekae3-${id}-${path.basename(filename)}`;
  const form = new FormData();
  form.append('image', new Blob([fs.readFileSync(filename)], { type: mimeType(filename) }), remoteName);
  form.append('type', 'input');
  form.append('overwrite', 'true');

  const formResponse = new Response(form);
  const response = await requestComfyUi(`${CONFIG.comfyui.url}/upload/image`, {
    method: 'POST',
    headers: { 'Content-Type': formResponse.headers.get('content-type') },
    body: Buffer.from(await formResponse.arrayBuffer()),
  });
  if (!response.ok) {
    throw new Error(`ComfyUI image upload error (${response.status}): ${await response.text()}`);
  }
  const result = await response.json();
  if (!result.name) throw new Error('ComfyUI image upload response did not contain a filename');
  return result.subfolder ? `${result.subfolder}/${result.name}` : result.name;
}

async function readJson(url, label, options) {
  const response = await requestComfyUi(url, {
    ...options,
    body: options?.body === undefined ? undefined : Buffer.from(options.body),
  });
  if (!response.ok) {
    throw new Error(`${label} (${response.status}): ${await response.text()}`);
  }
  return response.json();
}

async function waitForHistory(promptId) {
  while (true) {
    const history = await readJson(
      `${CONFIG.comfyui.url}/history/${encodeURIComponent(promptId)}`,
      'ComfyUI history error',
    );
    const entry = history[promptId];
    if (entry?.status?.status_str === 'error') {
      throw new Error(`ComfyUI execution failed: ${JSON.stringify(entry.status.messages ?? [])}`);
    }
    if (entry?.outputs && Object.keys(entry.outputs).length) return entry;
    await sleep(1000);
  }
}

async function submitComfyImage(job) {
  const workflow = readWorkflow();
  const objectInfo = await getObjectInfo();
  const converted = workflowToPrompt(workflow, objectInfo, {
    prompt: job.prompt ?? getDefaultPrompt(),
    seed: job.seed,
    filenamePrefix: `kisekae3-${job.characterId}-${job.outputStem ?? job.dressId}`,
    disableLora: job.disableLora,
  });

  const [characterImage, dressImage] = await Promise.all([
    uploadImage(job.characterFile, `${job.characterId}-character`),
    uploadImage(job.dressFile, `${job.characterId}-${job.dressId}-dress`),
  ]);
  converted.prompt[converted.imageNodeIds[0]].inputs.image = characterImage;
  converted.prompt[converted.imageNodeIds[1]].inputs.image = dressImage;

  const queued = await readJson(`${CONFIG.comfyui.url}/prompt`, 'ComfyUI queue error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: converted.prompt }),
  });
  if (!queued.prompt_id) {
    throw new Error(`ComfyUI did not return a prompt_id: ${JSON.stringify(queued)}`);
  }
  return { mock: false, promptId: queued.prompt_id, saveNodeIds: converted.saveNodeIds };
}

async function collectComfyImage(job, submitted) {
  if (!submitted?.promptId) throw new Error('ComfyUI prompt_id がありません');
  const history = await waitForHistory(submitted.promptId);
  const saved = (submitted.saveNodeIds ?? [])
    .map((id) => history.outputs[id]?.images?.[0])
    .find(Boolean);
  if (!saved) throw new Error('ComfyUI finished without a SaveImage output');

  const imageUrl = new URL(`${CONFIG.comfyui.url}/view`);
  imageUrl.searchParams.set('filename', saved.filename);
  imageUrl.searchParams.set('subfolder', saved.subfolder ?? '');
  imageUrl.searchParams.set('type', saved.type ?? 'output');
  const response = await requestComfyUi(imageUrl);
  if (!response.ok) {
    throw new Error(`ComfyUI image download error (${response.status}): ${await response.text()}`);
  }

  const file = `${job.outputStem ?? job.dressId}.png`;
  fs.writeFileSync(path.join(job.outDir, file), Buffer.from(await response.arrayBuffer()));
  return { file, mock: false, promptId: submitted.promptId };
}

export async function submitVideoJob(job) {
  if (CONFIG.useMock) {
    return { mock: true, promptId: null, saveNodeIds: [] };
  }
  const workflow = readVideoWorkflow();
  const objectInfo = await getObjectInfo();
  const imageName = await uploadImage(job.imageFile, `${job.characterId}-animate`);
  const converted = workflowToVideoPrompt(workflow, objectInfo, {
    prompt: job.prompt,
    seed: job.seed,
    filenamePrefix: `kisekae3-animate-${job.characterId}-${job.imageStem}`,
    imageName,
    seconds: job.seconds,
    loop: job.loop === true,
  });
  const queued = await readJson(`${CONFIG.comfyui.url}/prompt`, 'ComfyUI queue error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: converted.prompt }),
  });
  if (!queued.prompt_id) {
    throw new Error(`ComfyUI did not return a prompt_id: ${JSON.stringify(queued)}`);
  }
  return { mock: false, promptId: queued.prompt_id, saveNodeIds: converted.saveNodeIds };
}

// 動画は同じ元画像から作り直しても残るよう、生成画像と同じ形式で一意な基底名にする
export function uniqueVideoStem(imageStem, now = new Date(), random = randomUUID()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${imageStem}__${stamp}-${String(random).slice(0, 8)}`;
}

export async function collectVideoJob(job, submitted) {
  if (submitted?.mock || CONFIG.useMock) {
    await sleep(CONFIG.mockDelayMs);
    const file = `${uniqueVideoStem(job.imageStem)}.mp4.txt`;
    fs.writeFileSync(path.join(job.outDir, file), `mock video for ${job.imageFile}\n`, 'utf8');
    return { file, mock: true, promptId: null };
  }
  if (!submitted?.promptId) throw new Error('ComfyUI prompt_id がありません');
  const history = await waitForHistory(submitted.promptId);
  const outputs = (submitted.saveNodeIds ?? []).map((id) => history.outputs[id]).filter(Boolean);
  const saved = outputs.flatMap((out) => out.videos ?? out.gifs ?? out.images ?? []).find(Boolean);
  if (!saved) throw new Error('ComfyUI finished without a SaveVideo output');

  const videoUrl = new URL(`${CONFIG.comfyui.url}/view`);
  videoUrl.searchParams.set('filename', saved.filename);
  videoUrl.searchParams.set('subfolder', saved.subfolder ?? '');
  videoUrl.searchParams.set('type', saved.type ?? 'output');
  const response = await requestComfyUi(videoUrl);
  if (!response.ok) {
    throw new Error(`ComfyUI video download error (${response.status}): ${await response.text()}`);
  }

  const ext = path.extname(saved.filename) || '.mp4';
  const file = `${uniqueVideoStem(job.imageStem)}${ext}`;
  fs.writeFileSync(path.join(job.outDir, file), Buffer.from(await response.arrayBuffer()));
  return { file, mock: false, promptId: submitted.promptId };
}

const VIDEO_PROMPT_HEADER = 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.';

// workflow の ComfyMathExpression と同じ 17k+5 フレームグリッド（24fps）で実効フレーム数を求める。
// max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17
export function videoEffectiveFrames(seconds) {
  const value = Number(seconds);
  const base = Math.max(5, Math.round((Number.isFinite(value) ? value : 5) * 24));
  const remainder = (((5 - (base % 17)) % 17) + 17) % 17;
  return base + remainder;
}

export function videoEffectiveSeconds(seconds) {
  return videoEffectiveFrames(seconds) / 24;
}

// MiniMax H3 の FL2VA（先頭＋末尾）では冒頭行が固定。S.SS は実効的な動画の長さを2桁で書く。
export function videoLoopPromptHeader(seconds) {
  const duration = videoEffectiveSeconds(seconds).toFixed(2);
  return `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the ${duration}-second mark of the target video.`;
}

function isVideoPromptAlignmentLine(line) {
  return line.startsWith('For the target video, at ')
    || line.startsWith('How the reference pictures align with the target video');
}

// ループ時は I2VA の固定行を FL2VA に差し替える。行が無ければ先頭に足す。
export function applyVideoPromptAlignment(prompt, { loop = false, seconds = 5 } = {}) {
  const text = String(prompt ?? '').replace(/\r\n/g, '\n').trim();
  const desired = loop ? videoLoopPromptHeader(seconds) : VIDEO_PROMPT_HEADER;
  if (!text) return loop ? desired : '';
  const newline = text.indexOf('\n');
  const first = (newline < 0 ? text : text.slice(0, newline)).trim();
  if (!isVideoPromptAlignmentLine(first)) {
    return loop ? `${desired}\n\n${text}` : text;
  }
  if (first === desired) return text;
  const body = newline < 0 ? '' : text.slice(newline + 1).trim();
  return body ? `${desired}\n\n${body}` : desired;
}

const VIDEO_PROMPT_SECTIONS = [
  ['description', 'integrated_multimodal_description:'],
  ['soundscape', 'overall_soundscape:'],
  ['music', 'non_diegetic_music:'],
];

export function emptyVideoPromptParts() {
  return { description: '', soundscape: '', music: '' };
}

export function splitVideoPrompt(prompt) {
  const text = String(prompt || '').replace(/\r\n/g, '\n');
  const parts = emptyVideoPromptParts();
  const found = VIDEO_PROMPT_SECTIONS
    .map(([key, label]) => ({ key, label, index: text.indexOf(label) }))
    .filter((item) => item.index >= 0)
    .sort((a, b) => a.index - b.index);
  if (!found.length) {
    parts.description = text.trim();
    return parts;
  }
  for (let i = 0; i < found.length; i += 1) {
    const start = found[i].index + found[i].label.length;
    const end = i + 1 < found.length ? found[i + 1].index : text.length;
    parts[found[i].key] = text.slice(start, end).trim();
  }
  return parts;
}

export function assembleVideoPrompt(parts) {
  const description = String(parts?.description || '').trim();
  const soundscape = String(parts?.soundscape || '').trim();
  const music = String(parts?.music || '').trim();
  const sections = [];
  if (description) sections.push(`integrated_multimodal_description: ${description}`);
  if (soundscape) sections.push(`overall_soundscape: ${soundscape}`);
  if (music) sections.push(`non_diegetic_music: ${music}`);
  if (!sections.length) return '';
  return `${VIDEO_PROMPT_HEADER}\n\n${sections.join('\n\n')}`;
}

export function getDefaultVideoPrompt() {
  try {
    const workflow = readVideoWorkflow();
    const graphNode = getWorkflowSubgraph(workflow);
    return graphNode.widgets_values_named?.prompt ?? '';
  } catch {
    return '';
  }
}

export function getDefaultVideoPromptParts() {
  return splitVideoPrompt(getDefaultVideoPrompt());
}

export function getDefaultVideoSeconds() {
  try {
    const workflow = readVideoWorkflow();
    const graphNode = getWorkflowSubgraph(workflow);
    const v = Number(graphNode.widgets_values_named?.value_1 ?? graphNode.widgets_values?.[3] ?? 5);
    return Number.isFinite(v) && v > 0 ? v : 5;
  } catch {
    return 5;
  }
}

const STATUS_TIMEOUT_MS = 2000;

export function checkTcpPort(host, port, timeoutMs = STATUS_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export function checkComfyuiHttp(baseUrl, timeoutMs = STATUS_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const target = new URL('/system_stats', baseUrl);
    const client = target.protocol === 'https:' ? https : http;
    const request = client.get(target, { timeout: timeoutMs }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => resolve(false));
  });
}


/**
 * キューが空なら ComfyUI のモデルを VRAM から外す。
 * 使用権なしの生成のあとに呼ぶ。キューに仕事があるとき、失敗したときは呼ばない（エラーは投げない）。
 * @param {{baseUrl?: string}} [options]
 * @returns {Promise<{ok: true} | {ok: false, error?: string} | {skipped: string}>}
 */
export async function freeComfyMemoryIfIdle(options = {}) {
  if (CONFIG.useMock) return { skipped: 'mock' };
  const base = String(options.baseUrl ?? CONFIG.comfyui.url).replace(/\/+$/, '');
  try {
    const queueResponse = await requestComfyUi(`${base}/queue`, {
      method: 'GET',
      timeoutMs: 8000,
    });
    if (!queueResponse.ok) {
      console.warn(`ComfyUI のキューを確認できませんでした（HTTP ${queueResponse.status}）。VRAM の解放はしません`);
      return { skipped: 'queue-error' };
    }
    let queue;
    try {
      queue = await queueResponse.json();
    } catch {
      console.warn('ComfyUI のキューを解釈できませんでした。VRAM の解放はしません');
      return { skipped: 'queue-error' };
    }
    const running = queue?.queue_running?.length || 0;
    const pending = queue?.queue_pending?.length || 0;
    if (running || pending) {
      console.warn('ComfyUI のキューが空でないため、VRAM の解放はしません');
      return { skipped: 'queue-busy' };
    }
    const body = JSON.stringify({ unload_models: true, free_memory: true });
    const freeResponse = await requestComfyUi(`${base}/free`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
      timeoutMs: 30_000,
    });
    if (!freeResponse.ok) {
      console.warn(`ComfyUI の /free に失敗しました（HTTP ${freeResponse.status}）`);
      return { ok: false, error: `HTTP ${freeResponse.status}` };
    }
    return { ok: true };
  } catch (error) {
    console.warn(`ComfyUI の VRAM 解放に失敗しました: ${error.message}`);
    return { ok: false, error: error.message };
  }
}

export function isMockGenerator() {
  return CONFIG.useMock;
}

/**
 * COMFYUI_URL と SERVER_CHECK_PORT から、確認・起動の対象を決める。
 * @returns {{base: URL, host: string, serverPort: number}}
 */
export function comfyuiTarget() {
  let base;
  try {
    base = new URL(CONFIG.comfyui.url);
  } catch {
    base = new URL('http://127.0.0.1:8188');
  }
  const rawPort = Number(process.env.SERVER_CHECK_PORT || 3389);
  const serverPort = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 3389;
  return { base, host: base.hostname, serverPort };
}

/**
 * ComfyUI の稼働状況と、ComfyUI が動いている PC 自体の起動状況を確認する。
 * PC の起動確認は SERVER_CHECK_PORT（既定 3389 = RDP）に TCP 接続できるかで判定する。
 * @returns {Promise<{mock: boolean, host: string, server: boolean, comfyui: boolean, wakeAvailable: boolean}>}
 */
export async function checkServerStatus() {
  const { base, host, serverPort } = comfyuiTarget();
  const wakeAvailable = Boolean(process.env.WOL_MAC);
  if (CONFIG.useMock) return { mock: true, host, server: true, comfyui: true, wakeAvailable: false };
  const [comfyui, server] = await Promise.all([
    checkComfyuiHttp(base),
    checkTcpPort(host, serverPort),
  ]);
  // ComfyUI が応答しているなら PC は確実に起動している（RDP ポートが閉じている構成でも）
  return { mock: false, host, server: server || comfyui, comfyui, wakeAvailable };
}

/**
 * WOL_MAC の PC に Wake on LAN のマジックパケットを送る。
 * 送信先は WOL_BROADCAST（既定 255.255.255.255）の WOL_PORT（既定 9）。
 */
export function sendWakeOnLan() {
  const mac = (process.env.WOL_MAC || '').replace(/[^0-9a-f]/gi, '');
  if (mac.length !== 12) {
    const error = new Error('WOL_MAC が未設定か、MAC アドレスの形式が正しくありません');
    error.statusCode = 400;
    return Promise.reject(error);
  }
  const address = process.env.WOL_BROADCAST || '255.255.255.255';
  const port = Number(process.env.WOL_PORT || 9);
  const macBytes = Buffer.from(mac, 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(macBytes)]);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(() => {
      socket.setBroadcast(true);
      socket.send(packet, port, address, (err) => {
        socket.close();
        if (err) reject(err);
        else resolve({ sent: true, address, port });
      });
    });
  });
}
