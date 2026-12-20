const app = document.getElementById('app');
const themeToggle = document.getElementById('theme-toggle');
const pageNavLinks = [
  { key: 'home', href: '#/', label: 'キャラ一覧' },
  { key: 'clothes', href: '#/clothes', label: '服の一覧' },
  { key: 'editor-character', href: '#/editor/character', label: 'キャラ編集' },
  { key: 'editor-clothes', href: '#/editor/clothes', label: '服編集' },
  { key: 'upload', href: '#/upload', label: 'キャラ・服を追加' },
];
const savedCharacterLayout = localStorage.getItem('kisekae3-character-layout');
const savedDressFilter = localStorage.getItem('kisekae3-dress-filter');
const savedVideoLoop = localStorage.getItem('kisekae3-video-loop') === '1';
const savedClothesSort = window.ClothesSort
  ? window.ClothesSort.loadSort(localStorage)
  : 'default';
// ComfyUI の状態。unknown: まだ確認できていない / ready: 応答あり（mock を含む）/ down: 応答なし
// starting: 起動待ち（オンデマンド起動 #10 用。今は設定する処理はない）
const COMFYUI_STATES = ['unknown', 'ready', 'down', 'starting'];
// 前回の ComfyUI の状態。初回描画で判定を待たずに服フィルタを決めるのに使う
const COMFYUI_STATUS_CACHE_KEY = 'kisekae3-comfyui-status';
let characterGridResizeObserver = null;
let characterGridUpdateFrame = 0;
let characterListObserver = null;
let characterMasonry = null;
let characterListView = null;
let characterScrollAnchor = null;
let characterSlideshow = null;
let characterSlideshowObserver = null;
let characterSlideshowVisible = new Set();
let characterSlideshowEnabled = window.CharacterSlideshow
  ? window.CharacterSlideshow.loadEnabled(localStorage, {
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    })
  : true;
// トップのキャラ一覧で最初に表示する数と、無限スクロール・「さらに表示」1 回で追加する数（ランダムも同じ）
const CHARACTER_PAGE_SIZE = 30;
// キャラ一覧の読み込み件数・ランダム順・最後に開いたカードなどを再読み込み後も残す
const CHARACTER_LIST_STORAGE_KEY = 'kisekae3-character-list';
const savedCharacterList = loadCharacterListState();

const state = {
  catalog: null,
  settingsReady: false,
  selectedCatalogItems: { character: new Set(), clothes: new Set() },
  catalogFolders: { characters: savedCharacterList.folder, clothes: '' },
  characterSort: ['default', 'generated', 'recent', 'videos', 'videos-recent'].includes(savedCharacterList.sort) ? savedCharacterList.sort : 'generated',
  characterLoadedCount: savedCharacterList.loadedCount,
  characterReturnId: savedCharacterList.lastCardId,
  characterLayout: ['masonry', 'cover', 'contain'].includes(savedCharacterLayout)
    ? savedCharacterLayout
    : savedCharacterLayout === 'legacy'
      ? (localStorage.getItem('kisekae3-character-thumbnail-fit') === 'cover' ? 'cover' : 'contain')
      : 'masonry',
  randomFolderActive: savedCharacterList.random,
  randomCharacterIds: savedCharacterList.randomIds,
  organizerFolders: { character: '', clothes: '' },
  page: 'home',
  editorSection: 'character',
  dressFolder: '',
  dressFolderAll: false,
  // auto は ComfyUI の状態で「すべて」/「生成済みだけ」を切り替える。明示的に選んだ値は auto を選び直すまで尊重する
  dressFilter: ['auto', 'all', 'generated', 'ungenerated', 'video'].includes(savedDressFilter) ? savedDressFilter : 'auto',
  clothesSort: savedClothesSort,
  clothesRandomIds: [],
  comfyui: loadCachedComfyuiStatus(),
  currentCharacter: null, // char id when on character view
  selectedDress: null,    // dress id on character view
  selectedDressVariants: {},
  selectedGenerated: {},  // selected generated image URL per dress
  imageManagerOpen: false,
  imageActionBusy: false,
  videoBusy: false,
  videoSeconds: 5,
  videoLoop: savedVideoLoop,
  videoSeed: '',
  videoSeedRandom: false,
  videoJobs: [], // /api/animate-jobs snapshot
  videoSummary: {}, // sourceFile -> video count for current character
  videoList: {}, // key: sourceFile -> videos[]
  videoListAutoLoadSuppressed: false,
  generationSettings: null,
  stageImageRequest: 0,
  stageCharacter: null,
  stageDisplayedSrc: null,
  stageTransitionSrc: null,
  stageTransitionMs: null,
  scrollSelectedDressIntoView: false,
  busy: false,
  uploading: false,
  prompt: '',
  promptBaseline: '',
  characterPrompt: '',
  characterPromptBaseline: '',
  dressPrompt: '',
  dressPromptBaseline: '',
  defaultPrompt: '',
  videoParts: { description: '', soundscape: '', music: '' },
  videoPartsBaseline: { description: '', soundscape: '', music: '' },
  defaultVideoParts: { description: '', soundscape: '', music: '' },
  defaultVideoPrompt: '',
  selectedVideo: {},
  promptSettings: { presets: [], clothes: {}, characters: {}, video: { source: 'default' } },
  seed: 0,
  disableLora: false,
  status: '',
  advancedOpen: false,
  routeHash: '',
};

function applyTheme(theme, persist = true) {
  document.documentElement.dataset.theme = theme;
  if (persist) localStorage.setItem('kisekae3-theme', theme);
  const isDark = theme === 'dark';
  // スマホ幅ではアイコンだけを表示する（ラベルは CSS で隠し、aria-label で読み上げる）
  themeToggle.innerHTML = `<span aria-hidden="true">${isDark ? '☀️' : '🌙'}</span> <span class="header-button-label">${isDark ? 'ライトモード' : 'ダークモード'}</span>`;
  themeToggle.setAttribute('aria-label', `${isDark ? 'ライト' : 'ダーク'}モードに切り替え`);
  themeToggle.setAttribute('aria-pressed', String(isDark));
}

applyTheme(document.documentElement.dataset.theme, false);

// ---------------------------------------------------------------------------
// スマホ幅のヘッダー: 状態は色の点だけ、ボタンはアイコンだけにする（CSS の @media）。
// 状態の文言は title / aria-label に写し、点をタップすると文言を出し入れできる。
// 起動ボタンの文言はあちこちで書き換わるので、文言からアイコンを決める
// ---------------------------------------------------------------------------

const WAKE_BUTTON_ICONS = [
  [/送信中|起動中/, '⏳'],
];

function syncCompactHeader() {
  const status = document.getElementById('server-status');
  if (status) status.setAttribute('aria-label', `${status.textContent}${status.title ? `（${status.title}）` : ''}`);
  const wake = document.getElementById('wake-button');
  if (wake) {
    const label = wake.textContent.trim();
    wake.dataset.icon = WAKE_BUTTON_ICONS.find(([pattern]) => pattern.test(label))?.[1] || '⏻';
    wake.setAttribute('aria-label', label);
  }
}

{
  const status = document.getElementById('server-status');
  const wake = document.getElementById('wake-button');
  const observer = new MutationObserver(syncCompactHeader);
  if (status) observer.observe(status, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['title'] });
  if (wake) observer.observe(wake, { childList: true, characterData: true, subtree: true });
  syncCompactHeader();
  const toggleStatusText = () => status.classList.toggle('is-expanded');
  status?.addEventListener('click', toggleStatusText);
  status?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggleStatusText();
    }
  });
}
themeToggle.addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function createPresetId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `preset-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

async function refreshCatalog() {
  state.catalog = await api('/api/catalog');
}

function findCharacter(id) {
  return state.catalog.characters.find((c) => c.id === id);
}

function thumbUrl(url) {
  return window.CharacterSlideshow ? window.CharacterSlideshow.listDisplayUrl(url) : url;
}
// キャラ画面のメイン画像: /display/ の 1600px WebP（character-slideshow.js が無い環境は元画像）
function displayUrl(url) {
  return window.CharacterSlideshow ? window.CharacterSlideshow.stageDisplayUrl(url) : url;
}

function generatedCount(char) {
  return Object.values(char.generated || {}).filter((versions) => versions && versions.length > 0).length;
}

function latestGeneratedAt(char) {
  return Object.values(char.generated || {}).flat().reduce((latest, version) => {
    const createdAt = Date.parse(version.createdAt);
    return Number.isFinite(createdAt) ? Math.max(latest, createdAt) : latest;
  }, 0);
}

function latestVideoAt(char) {
  const time = Date.parse(char?.latestVideoAt);
  return Number.isFinite(time) ? time : 0;
}

function registeredAt(char) {
  const time = Date.parse(char?.registeredAt);
  return Number.isFinite(time) ? time : 0;
}

function shuffleCharacters(characters) {
  const shuffled = [...characters];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function loadCharacterListState() {
  const fallback = { folder: '', random: false, randomIds: [], loadedCount: CHARACTER_PAGE_SIZE, lastCardId: null, sort: null };
  try {
    const saved = JSON.parse(sessionStorage.getItem(CHARACTER_LIST_STORAGE_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return fallback;
    return {
      folder: typeof saved.folder === 'string' || saved.folder === null ? saved.folder : fallback.folder,
      random: saved.random === true,
      randomIds: Array.isArray(saved.randomIds) ? saved.randomIds.filter((id) => typeof id === 'string') : [],
      loadedCount: Number.isSafeInteger(saved.loadedCount) && saved.loadedCount > 0 ? saved.loadedCount : fallback.loadedCount,
      lastCardId: typeof saved.lastCardId === 'string' ? saved.lastCardId : null,
      sort: typeof saved.sort === 'string' ? saved.sort : null,
    };
  } catch {
    return fallback;
  }
}

function persistCharacterListState() {
  try {
    sessionStorage.setItem(CHARACTER_LIST_STORAGE_KEY, JSON.stringify({
      folder: state.catalogFolders.characters,
      random: state.randomFolderActive,
      randomIds: state.randomFolderActive ? state.randomCharacterIds : [],
      loadedCount: state.characterLoadedCount,
      lastCardId: state.characterReturnId,
      sort: state.characterSort,
    }));
  } catch {
    // sessionStorage が使えない環境ではメモリ上の state だけで復元する
  }
}

// ---------------------------------------------------------------------------
// ComfyUI の状態（服フィルタの自動切り替えと生成ボタンの有効・無効に使う）
// ---------------------------------------------------------------------------

function loadCachedComfyuiStatus() {
  try {
    const cached = JSON.parse(localStorage.getItem(COMFYUI_STATUS_CACHE_KEY) || 'null');
    if (cached && COMFYUI_STATES.includes(cached.state) && cached.state !== 'unknown') {
      return {
        state: cached.state, mock: cached.mock === true, checked: false,
        startAvailable: cached.startAvailable === true, autoStart: cached.autoStart === true,
      };
    }
  } catch {
    // 壊れたキャッシュは無視して未確認扱いにする
  }
  return { state: 'unknown', mock: false, checked: false, startAvailable: false, autoStart: false };
}

function setComfyuiStatus(nextState, { mock = false, startAvailable = state.comfyui.startAvailable, autoStart = state.comfyui.autoStart } = {}) {
  if (!COMFYUI_STATES.includes(nextState)) return;
  const previous = state.comfyui;
  state.comfyui = { state: nextState, mock, checked: true, startAvailable, autoStart };
  if (nextState !== 'unknown') {
    try {
      localStorage.setItem(COMFYUI_STATUS_CACHE_KEY, JSON.stringify({ state: nextState, mock, startAvailable, autoStart }));
    } catch {
      // 保存できなくても今回の表示には影響しない
    }
  }
  // 判定が終わったら着せ替え画面だけ描き直す（表示が変わらないときと、生成中は描き直さない。
  // 生成中は理由の表示が一瞬古いままになるが、生成開始時にも状態を確かめる）
  const changed = previous.state !== nextState || previous.mock !== mock || !previous.checked
    || previous.startAvailable !== startAvailable || previous.autoStart !== autoStart;
  if (changed && state.catalog && state.currentCharacter && !state.busy) renderCharacterView();
}

// 状態の取得自体に失敗したとき。前回の判定を「確定」のまま使わず、「（前回の状態）」表示に戻す
function markComfyuiStatusUnconfirmed() {
  const previous = state.comfyui;
  if (!previous.checked) return;
  state.comfyui = { ...previous, checked: false };
  if (state.catalog && state.currentCharacter && !state.busy) renderCharacterView();
}

function comfyuiStatusLabel(comfyui = state.comfyui) {
  if (comfyui.state === 'ready') return comfyui.mock ? 'モック生成' : 'ComfyUI 応答あり';
  if (comfyui.state === 'down') return 'ComfyUI 応答なし';
  if (comfyui.state === 'starting') return 'ComfyUI 起動中';
  return 'ComfyUI 確認中';
}

// 生成できるかどうかと、その理由。
// available: そのまま生成できる / startable: 押すと ComfyUI を起動するか確認する / canPress: 生成ボタンを押せる
function generationAvailability(comfyui = state.comfyui) {
  if (comfyui.state === 'down' && comfyui.startAvailable && comfyui.autoStart) {
    return { available: true, startable: false, canPress: true, reason: 'ComfyUI 応答なし。生成すると先に ComfyUI を自動で起動します（数分かかることがあります）。' };
  }
  if (comfyui.state === 'down' && comfyui.startAvailable) {
    return { available: false, startable: true, canPress: true, reason: 'ComfyUI 応答なし。生成ボタンを押すと、ComfyUI を起動するか確認します。' };
  }
  if (comfyui.state === 'down') {
    return { available: false, startable: false, canPress: false, reason: 'ComfyUI 応答なしのため生成できません。PC や ComfyUI を起動してから、再読み込みか画面を移って状態を確認してください。' };
  }
  if (comfyui.state === 'starting') {
    return { available: false, startable: false, canPress: false, reason: 'ComfyUI 起動中のため生成できません。起動が終わるまでお待ちください。' };
  }
  return { available: true, startable: false, canPress: true, reason: '' };
}

const DRESS_FILTER_LABELS = { all: 'すべて', generated: '生成済みだけ', ungenerated: '未生成だけ', video: '動画ありだけ' };

// 実際に効いている服フィルタ。auto のときは ComfyUI の状態から決める
function effectiveDressFilter() {
  if (state.dressFilter !== 'auto') return { filter: state.dressFilter, auto: false };
  const comfyui = state.comfyui;
  const filter = comfyui.state === 'down' || comfyui.state === 'starting' ? 'generated' : 'all';
  return { filter, auto: true, reason: `${comfyuiStatusLabel(comfyui)}${comfyui.checked || comfyui.state === 'unknown' ? '' : '（前回の状態）'}` };
}

// 着替えなし（キャラの元画像）を服一覧に並べるための疑似的な服ID。サーバー側と合わせる
const CHARACTER_DRESS_ID = '__character__';

function characterSourceFile(char) {
  if (!char?.iconUrl) return null;
  try {
    return decodeURIComponent(char.iconUrl.split('?')[0].split('/').pop()) || null;
  } catch {
    return char.iconUrl.split('?')[0].split('/').pop() || null;
  }
}

function generatedVersions(char, dressId) {
  if (dressId === CHARACTER_DRESS_ID) {
    const file = characterSourceFile(char);
    if (!file) return [];
    return [{ file, url: char.iconUrl, createdAt: '', primary: false, characterSource: true }];
  }
  return char.generated?.[dressId] || [];
}

function scopedDressesForCharacter() {
  const dressFolders = groupedCatalogItems(state.catalog.clothes, state.catalog.groups.clothes);
  // 全フォルダモードはフォルダをまたぎ、フォルダ順のまま全服を並べる
  const scopedDresses = state.dressFolderAll
    ? dressFolders.flatMap(([, items]) => items)
    : dressFolders.find(([group]) => group === state.dressFolder)?.[1] || [];
  return { dressFolders, scopedDresses: sortVisibleClothes(scopedDresses) };
}

function sortVisibleClothes(items) {
  const CS = window.ClothesSort;
  if (!CS) return items;
  if (state.clothesSort === 'random') {
    const merged = CS.mergeRandomIds(state.catalog.clothes, state.clothesRandomIds);
    if (merged.added.length || merged.ids.length !== state.clothesRandomIds.length) {
      state.clothesRandomIds = merged.ids;
    }
  }
  return CS.sortClothes(items, state.clothesSort, {
    characters: state.catalog.characters,
    randomIds: state.clothesRandomIds,
  });
}

function clothesSortSelectHtml(selectId) {
  const current = state.clothesSort;
  const option = (value, label) => `<option value="${value}" ${current === value ? 'selected' : ''}>${label}</option>`;
  return `
    <label for="${selectId}">並び替え</label>
    <select id="${selectId}">
      ${option('default', '登録順')}
      ${option('generated', '生成回数が多い順')}
      ${option('generated-asc', '生成回数が少ない順')}
      ${option('videos', '動画生成が多い順')}
      ${option('videos-recent', '最近動画を生成した順')}
      ${option('random', 'ランダム順')}
    </select>
    <button type="button" class="clothes-reshuffle" data-clothes-reshuffle ${current === 'random' ? '' : 'hidden'}>シャッフル</button>`;
}

function clothesGeneratedCountLabel(dress) {
  const CS = window.ClothesSort;
  if (!CS) return '';
  const generated = CS.generatedCountLabel(CS.generatedCount(dress, state.catalog.characters));
  const videos = CS.videoCount(dress);
  return videos ? `${generated} · 動画 ${videos}` : generated;
}

function bindClothesSortControls() {
  const select = app.querySelector('#dress-sort, #clothes-sort');
  select?.addEventListener('change', (event) => {
    const next = event.currentTarget.value;
    state.clothesSort = window.ClothesSort?.SORTS.includes(next) ? next : 'default';
    if (state.clothesSort === 'random') {
      state.clothesRandomIds = window.ClothesSort.shuffleIds(state.catalog.clothes);
    }
    window.ClothesSort?.saveSort(localStorage, state.clothesSort);
    if (state.page === 'clothes') renderClothesPage();
    else renderCharacterView();
  });
  app.querySelector('[data-clothes-reshuffle]')?.addEventListener('click', () => {
    state.clothesRandomIds = window.ClothesSort
      ? window.ClothesSort.shuffleIds(state.catalog.clothes)
      : [];
    if (state.page === 'clothes') renderClothesPage();
    else renderCharacterView();
  });
}

function generatedDressesInScope(char, scopedDresses) {
  return OutfitSwipe.swipeableGeneratedDresses(
    scopedDresses,
    (dress) => generatedVersions(char, dress.id).length > 0,
  );
}

function selectedDressVariant(dressId) {
  const outfit = state.catalog.clothes.find((dress) => dress.id === dressId);
  const selectedId = state.selectedDressVariants[dressId];
  return outfit?.variants.some((variant) => variant.id === selectedId)
    ? selectedId
    : outfit?.variants[0]?.id || dressId;
}

function promptSettingsForDress(dressId) {
  return state.promptSettings.clothes[dressId] || { source: 'shared' };
}

function promptSettingsForCharacter(characterId) {
  return state.promptSettings.characters[characterId] || { source: 'shared' };
}

function combinePrompts(characterPrompt = '', dressPrompt = '') {
  const parts = [String(characterPrompt ?? '').trim(), String(dressPrompt ?? '').trim()].filter(Boolean);
  return parts.join('\n');
}

function syncCombinedPrompt() {
  state.prompt = combinePrompts(state.characterPrompt, state.dressPrompt);
}

function promptForSettings(settings, fallbackPrompt) {
  if (settings.source === 'preset') {
    return state.promptSettings.presets.find((preset) => preset.id === settings.presetId)?.prompt ?? fallbackPrompt;
  }
  if (settings.source === 'saved' && settings.savedPrompt !== undefined) return settings.savedPrompt;
  if (settings.source === 'last' && settings.lastPrompt !== undefined) return settings.lastPrompt;
  if (settings.source === 'default') return state.defaultPrompt;
  return fallbackPrompt;
}

function cloneVideoParts(parts) {
  return {
    description: String(parts?.description || ''),
    soundscape: String(parts?.soundscape || ''),
    music: String(parts?.music || ''),
  };
}

function sameVideoParts(left, right) {
  const a = cloneVideoParts(left);
  const b = cloneVideoParts(right);
  return a.description === b.description && a.soundscape === b.soundscape && a.music === b.music;
}

function splitVideoPrompt(prompt) {
  const text = String(prompt || '').replace(/\r\n/g, '\n');
  const parts = { description: '', soundscape: '', music: '' };
  const markers = [
    ['description', 'integrated_multimodal_description:'],
    ['soundscape', 'overall_soundscape:'],
    ['music', 'non_diegetic_music:'],
  ];
  const found = markers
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

function assembleVideoPrompt(parts) {
  const description = String(parts?.description || '').trim();
  const soundscape = String(parts?.soundscape || '').trim();
  const music = String(parts?.music || '').trim();
  const sections = [];
  if (description) sections.push(`integrated_multimodal_description: ${description}`);
  if (soundscape) sections.push(`overall_soundscape: ${soundscape}`);
  if (music) sections.push(`non_diegetic_music: ${music}`);
  if (!sections.length) return '';
  return `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n${sections.join('\n\n')}`;
}

function videoPartsFromPreset(preset) {
  if (!preset) return cloneVideoParts(state.defaultVideoParts);
  if (preset.description !== undefined || preset.soundscape !== undefined || preset.music !== undefined) {
    return cloneVideoParts(preset);
  }
  return splitVideoPrompt(preset.prompt || '');
}

function videoPartsFromSettingsEntry(parts, promptText) {
  if (parts && (parts.description !== undefined || parts.soundscape !== undefined || parts.music !== undefined)) {
    return cloneVideoParts(parts);
  }
  if (typeof promptText === 'string') return splitVideoPrompt(promptText);
  return cloneVideoParts(state.defaultVideoParts);
}

function isPromptDirty() {
  return state.characterPrompt !== state.characterPromptBaseline
    || state.dressPrompt !== state.dressPromptBaseline
    || !sameVideoParts(state.videoParts, state.videoPartsBaseline);
}

async function persistPromptSettings() {
  state.promptSettings = await api('/api/prompt-settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state.promptSettings),
  });
}

async function savePromptForCurrentCharacter() {
  if (!state.currentCharacter) return false;
  const settings = promptSettingsForCharacter(state.currentCharacter);
  const previousSettings = { ...settings };
  const previousBaseline = state.characterPromptBaseline;
  state.promptSettings.characters[state.currentCharacter] = {
    ...settings,
    source: 'saved',
    savedPrompt: state.characterPrompt,
  };
  try {
    await persistPromptSettings();
    state.characterPromptBaseline = state.characterPrompt;
    setStatus('キャラ用プロンプトを保存しました');
    return true;
  } catch (error) {
    state.promptSettings.characters[state.currentCharacter] = previousSettings;
    state.characterPromptBaseline = previousBaseline;
    setStatus(`プロンプト保存失敗: ${error.message}`);
    return false;
  }
}

async function savePromptForCurrentDress() {
  if (!state.selectedDress) return false;
  const settings = promptSettingsForDress(state.selectedDress);
  const previousSettings = { ...settings };
  const previousBaseline = state.dressPromptBaseline;
  state.promptSettings.clothes[state.selectedDress] = {
    ...settings,
    source: 'saved',
    savedPrompt: state.dressPrompt,
  };
  try {
    await persistPromptSettings();
    state.dressPromptBaseline = state.dressPrompt;
    setStatus('服用プロンプトを保存しました');
    return true;
  } catch (error) {
    state.promptSettings.clothes[state.selectedDress] = previousSettings;
    state.dressPromptBaseline = previousBaseline;
    setStatus(`プロンプト保存失敗: ${error.message}`);
    return false;
  }
}

async function savePromptForVideo() {
  const previous = state.promptSettings.video;
  const previousBaseline = cloneVideoParts(state.videoPartsBaseline);
  const saved = cloneVideoParts(state.videoParts);
  state.promptSettings.video = {
    ...(state.promptSettings.video || { source: 'default' }),
    source: 'saved',
    saved,
    savedPrompt: assembleVideoPrompt(saved),
  };
  try {
    await persistPromptSettings();
    state.videoPartsBaseline = cloneVideoParts(saved);
    setStatus('動画用プロンプトを保存しました');
    return true;
  } catch (error) {
    state.promptSettings.video = previous;
    state.videoPartsBaseline = previousBaseline;
    setStatus(`プロンプト保存失敗: ${error.message}`);
    return false;
  }
}

function applyVideoPromptFromSettings() {
  const settings = state.promptSettings.video || { source: 'default' };
  if (settings.source === 'preset') {
    const preset = state.promptSettings.presets.find((item) => item.id === settings.presetId && item.scope === 'video');
    state.videoParts = videoPartsFromPreset(preset);
  } else if (settings.source === 'saved' && (settings.saved || settings.savedPrompt !== undefined)) {
    state.videoParts = videoPartsFromSettingsEntry(settings.saved, settings.savedPrompt);
  } else if (settings.source === 'last' && (settings.last || settings.lastPrompt !== undefined)) {
    state.videoParts = videoPartsFromSettingsEntry(settings.last, settings.lastPrompt);
  } else {
    state.videoParts = cloneVideoParts(state.defaultVideoParts);
  }
  state.videoPartsBaseline = cloneVideoParts(state.videoParts);
}

async function changeVideoPromptSource(event) {
  const value = event.target.value;
  const previousSettings = JSON.stringify(state.promptSettings);
  const previousParts = cloneVideoParts(state.videoParts);
  const previousBaseline = cloneVideoParts(state.videoPartsBaseline);
  const settings = { ...(state.promptSettings.video || { source: 'default' }) };
  if (value.startsWith('preset:')) {
    settings.source = 'preset';
    settings.presetId = value.slice('preset:'.length);
    const preset = state.promptSettings.presets.find((item) => item.id === settings.presetId && item.scope === 'video');
    if (!preset) {
      setStatus('選択したプリセットが見つかりません');
      return;
    }
    state.videoParts = videoPartsFromPreset(preset);
  } else {
    settings.source = value;
    delete settings.presetId;
    if (value === 'saved' && (settings.saved || settings.savedPrompt !== undefined)) {
      state.videoParts = videoPartsFromSettingsEntry(settings.saved, settings.savedPrompt);
    } else if (value === 'last' && (settings.last || settings.lastPrompt !== undefined)) {
      state.videoParts = videoPartsFromSettingsEntry(settings.last, settings.lastPrompt);
    } else {
      state.videoParts = cloneVideoParts(state.defaultVideoParts);
    }
  }
  state.promptSettings.video = settings;
  try {
    await persistPromptSettings();
    state.videoPartsBaseline = cloneVideoParts(state.videoParts);
    renderCharacterView();
  } catch (error) {
    state.promptSettings = JSON.parse(previousSettings);
    state.videoParts = previousParts;
    state.videoPartsBaseline = previousBaseline;
    setStatus(`設定保存失敗: ${error.message}`);
    renderCharacterView();
  }
}

async function confirmPromptSaveBeforeLeaving() {
  if (!isPromptDirty()) return true;
  if (!window.confirm('未保存のプロンプトがあります。現在のキャラ用、服用、または動画用の保存済みプロンプトとして保存しますか？\n「いいえ」を選ぶと保存せずに続行します。')) {
    return true;
  }
  try {
    if (state.characterPrompt !== state.characterPromptBaseline && !await savePromptForCurrentCharacter()) return false;
    if (state.dressPrompt !== state.dressPromptBaseline && !await savePromptForCurrentDress()) return false;
    if (!sameVideoParts(state.videoParts, state.videoPartsBaseline) && !await savePromptForVideo()) return false;
    return true;
  } catch (error) {
    setStatus(`プロンプト保存失敗: ${error.message}`);
    return false;
  }
}

function selectedVersion(char, dressId) {
  const versions = generatedVersions(char, dressId);
  return versions.find((version) => version.url === state.selectedGenerated[dressId]) || versions[0] || null;
}

function versionLabel(version, index) {
  if (version.characterSource) return '元画像';
  const date = new Date(version.createdAt);
  const formattedDate = Number.isNaN(date.getTime()) ? '日時不明' : date.toLocaleString('ja-JP');
  return `${index === 0 ? '最新 — ' : ''}${formattedDate}`;
}

// ---------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------

function sortedCharacterListItems() {
  if (state.randomFolderActive) {
    // ランダムはフォルダ選択時に全キャラを 1 回シャッフルした順をそのまま流す。
    // 消えたキャラは除き、あとから追加されたキャラは末尾にランダム順で足す
    const byId = new Map(state.catalog.characters.map((character) => [character.id, character]));
    const ordered = state.randomCharacterIds.map((id) => byId.get(id)).filter(Boolean);
    const known = new Set(ordered.map((character) => character.id));
    const added = shuffleCharacters(state.catalog.characters.filter((character) => !known.has(character.id)));
    const items = [...ordered, ...added];
    if (added.length || items.length !== state.randomCharacterIds.length) {
      state.randomCharacterIds = items.map((character) => character.id);
    }
    return items;
  }
  const characterFolders = groupedCatalogItems(state.catalog.characters, state.catalog.groups.characters);
  const items = [...(characterFolders.find(([group]) => group === state.catalogFolders.characters)?.[1] || [])];
  // 登録順は新しい登録が先頭。同じ時刻はカタログのID順を保つ
  items.sort((a, b) => registeredAt(b) - registeredAt(a));
  if (state.characterSort === 'generated') {
    items.sort((a, b) => generatedCount(b) - generatedCount(a));
  } else if (state.characterSort === 'recent') {
    items.sort((a, b) => latestGeneratedAt(b) - latestGeneratedAt(a));
  } else if (state.characterSort === 'videos') {
    items.sort((a, b) => (b.videoCount || 0) - (a.videoCount || 0) || generatedCount(b) - generatedCount(a));
  } else if (state.characterSort === 'videos-recent') {
    items.sort((a, b) => latestVideoAt(b) - latestVideoAt(a) || (b.videoCount || 0) - (a.videoCount || 0) || generatedCount(b) - generatedCount(a));
  }
  return items;
}

// data-src: 画面に近くになったカードから、上から順に最大 6 枚同時でダウンロードする
function characterCardHtml(c) {
  return `
    <a class="card character-card" href="#/char/${esc(c.id)}" data-character-id="${esc(c.id)}" aria-label="${esc(c.name)}">
      ${c.iconUrl ? `<span class="character-card-media"><img data-src="${esc(window.CharacterSlideshow ? window.CharacterSlideshow.listDisplayUrl(c.iconUrl) : c.iconUrl)}" alt="" /></span>` : '<div class="noimg">No icon</div>'}
      <div class="meta">
        <span class="count">${generatedCount(c)} / ${state.catalog.clothes.length} 生成済み${c.videoCount ? ` · 動画 ${c.videoCount}` : ''}</span>
      </div>
    </a>`;
}

// 一覧サムネイルの遅延読み込み。画面の 600px 手前から、上から順に最大 6 枚同時で始める
// (IntersectionObserver の callback 順はブラウザー任せなので、DOM 順に整列してからキューへ入れる)
function startLazyCardImage(img, done) {
  const url = img.dataset ? img.dataset.src : null;
  if (!url || !img.isConnected) {
    done();
    return;
  }
  delete img.dataset.src;
  img.src = url;
  // src を付けたあとで待つ。キャッシュ済みで load が来なくても complete なら枠を返す（#45 と同じ）
  const whenReady = window.ImageSwitch && window.ImageSwitch.whenImageReady;
  if (window.LazyCards && window.LazyCards.whenCardImageSettled) {
    window.LazyCards.whenCardImageSettled(img, done, whenReady);
    return;
  }
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    done();
  };
  if (typeof whenReady === 'function') whenReady(img, finish, finish);
  else {
    img.addEventListener('load', finish, { once: true });
    img.addEventListener('error', finish, { once: true });
  }
  if (img.complete) finish();
}

const lazyCardQueue = window.LazyCards
  ? window.LazyCards.createLazyCardQueue({ load: startLazyCardImage })
  : null;

function resetLazyCardQueue() {
  lazyCardQueue?.reset();
}

let lazyImageObserver = null;
function lazyImageObserverInstance() {
  if (!lazyImageObserver && 'IntersectionObserver' in window) {
    lazyImageObserver = new IntersectionObserver((entries) => {
      const batch = [];
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target;
        lazyImageObserver.unobserve(img);
        if (img.dataset.src) batch.push(img);
      }
      if (!batch.length) return;
      batch.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
      if (lazyCardQueue) {
        lazyCardQueue.enqueue(batch);
      } else {
        // lazy-cards.js が無い環境のフォールバック: 順だけ保って即ダウンロード
        for (const img of batch) startLazyCardImage(img, () => {});
      }
    }, { rootMargin: '600px 0px' });
  }
  return lazyImageObserver;
}

// immediate: 詳細から戻ったとき戻り先より上のカードは、IO を待たず同じキューの先頭に入れる（6 枠は守る）
function observeLazyCardImages(images, { immediate = false } = {}) {
  const list = [...images].filter((img) => img?.dataset.src);
  if (!list.length) return;
  if (immediate) {
    if (lazyCardQueue) lazyCardQueue.enqueueFront(list);
    else list.forEach((img) => startLazyCardImage(img, () => {}));
    return;
  }
  const observer = lazyImageObserverInstance();
  if (!observer) {
    if (lazyCardQueue) lazyCardQueue.enqueue(list);
    else list.forEach((img) => startLazyCardImage(img, () => {}));
    return;
  }
  for (const img of list) observer.observe(img);
}

// 並び替え・画像表示・フォルダを変えたときだけ呼ぶ。1 batch に戻して先頭から描き直す
function resetCharacterList() {
  state.characterLoadedCount = CHARACTER_PAGE_SIZE;
  state.characterReturnId = null;
  persistCharacterListState();
  renderCharacterList();
}

function teardownCharacterList() {
  stopCharacterSlideshow();
  resetLazyCardQueue();
  characterGridResizeObserver?.disconnect();
  characterGridResizeObserver = null;
  characterListObserver?.disconnect();
  characterListObserver = null;
  cancelAnimationFrame(characterGridUpdateFrame);
  characterGridUpdateFrame = 0;
  characterMasonry = null;
  characterListView = null;
  stopCharacterScrollAnchor();
}

// Pinterest風レイアウト。追記時は追加したカードだけ測り、グリッド幅が変わったときだけ全カードを測り直す
function setupCharacterMasonry(grid) {
  const pending = new Set();
  const updateMasonry = () => {
    characterGridUpdateFrame = 0;
    if (!grid.isConnected) return;
    const { gridAutoRows, rowGap } = getComputedStyle(grid);
    const rowHeight = parseFloat(gridAutoRows);
    const gap = parseFloat(rowGap);
    if (!Number.isFinite(rowHeight) || rowHeight <= 0 || !Number.isFinite(gap)) return;
    const cards = [...pending];
    pending.clear();
    const spans = cards.map((card) => {
      const media = card.querySelector('.character-card-media');
      const image = media?.querySelector('img:not(.slideshow-incoming)') || card.querySelector('img');
      // スライドショーで高さを固定したあとは、差し替えた画像の縦横比でレイアウトが動かないようにする
      const imageHeight = media?.classList.contains('is-locked')
        ? media.getBoundingClientRect().height
        : image
        ? image.naturalWidth && image.naturalHeight
          ? image.getBoundingClientRect().width * image.naturalHeight / image.naturalWidth
          : image.complete
            ? image.getBoundingClientRect().height
            // 読み込み前は仮に縦長 3:4 として場所を取り、読み込み後に測り直す
            : image.getBoundingClientRect().width * 4 / 3
        : card.querySelector('.noimg')?.getBoundingClientRect().height || 0;
      const metaHeight = card.querySelector('.meta')?.getBoundingClientRect().height || 0;
      const styles = getComputedStyle(card);
      const borders = parseFloat(styles.borderTopWidth) + parseFloat(styles.borderBottomWidth);
      return Math.max(1, Math.ceil((imageHeight + metaHeight + borders + gap) / (rowHeight + gap)));
    });
    cards.forEach((card, index) => {
      card.style.gridRowEnd = `span ${spans[index]}`;
    });
    keepCharacterScrollAnchor();
  };
  const schedule = () => {
    if (!characterGridUpdateFrame) characterGridUpdateFrame = requestAnimationFrame(updateMasonry);
  };
  const addCards = (cards) => {
    cards.forEach((card) => {
      pending.add(card);
      const image = card.querySelector('img');
      if (!image) return;
      // 読み込みに失敗した画像も仮の 3:4 のまま残さず測り直す
      const remeasure = () => {
        image.removeEventListener('load', remeasure);
        image.removeEventListener('error', remeasure);
        pending.add(card);
        schedule();
      };
      image.addEventListener('load', remeasure);
      image.addEventListener('error', remeasure);
    });
    schedule();
  };
  let previousGridWidth = null;
  characterGridResizeObserver = new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (previousGridWidth === null || Math.abs(width - previousGridWidth) >= 1) {
      const isFirst = previousGridWidth === null;
      previousGridWidth = width;
      if (!isFirst) grid.querySelectorAll('.character-card').forEach((card) => pending.add(card));
      schedule();
    }
  });
  characterGridResizeObserver.observe(grid);
  return { addCards };
}

// 詳細から戻ったとき、画像の読み込みでレイアウトがずれても少しの間だけカード位置を保つ
function keepCharacterScrollAnchor() {
  const anchor = characterScrollAnchor;
  if (!anchor) return;
  if (performance.now() > anchor.until) {
    stopCharacterScrollAnchor();
    return;
  }
  anchor.card.isConnected && anchor.card.scrollIntoView({ block: 'center' });
}

const CHARACTER_ANCHOR_STOP_EVENTS = ['wheel', 'touchstart', 'keydown', 'pointerdown'];

// 今のアンカーを外し、ユーザー操作の監視もやめる（古いアンカーのリスナーが新しいアンカーを消さないように）
function stopCharacterScrollAnchor() {
  const anchor = characterScrollAnchor;
  if (!anchor) return;
  characterScrollAnchor = null;
  CHARACTER_ANCHOR_STOP_EVENTS.forEach((type) => window.removeEventListener(type, anchor.stop, true));
}

function startCharacterScrollAnchor(card) {
  stopCharacterScrollAnchor();
  const anchor = { card, until: performance.now() + 2000 };
  anchor.stop = () => {
    if (characterScrollAnchor === anchor) stopCharacterScrollAnchor();
  };
  characterScrollAnchor = anchor;
  CHARACTER_ANCHOR_STOP_EVENTS.forEach((type) => window.addEventListener(type, anchor.stop, true));
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (card.isConnected) card.scrollIntoView({ block: 'center' });
  }));
}

function updateCharacterLoadMore({ announce = false } = {}) {
  const view = characterListView;
  if (!view) return;
  const loaded = Math.min(state.characterLoadedCount, view.items.length);
  const done = loaded >= view.items.length;
  view.loadMore.hidden = done;
  view.button.textContent = `さらに表示（${loaded} / ${view.items.length}）`;
  // スクリーンリーダー向けに、追記したときだけ件数を読み上げさせる
  if (announce) {
    view.status.textContent = done
      ? `全件読み込みました（${view.items.length}件）`
      : `${loaded}件まで読み込みました（全${view.items.length}件）`;
  }
}

// 一番下に来たら次の 1 batch を追記する（全体は描き直さない）
function loadMoreCharacters({ focus = false } = {}) {
  const view = characterListView;
  if (!view || !view.grid.isConnected) return;
  const start = Math.min(state.characterLoadedCount, view.items.length);
  const next = view.items.slice(start, start + CHARACTER_PAGE_SIZE);
  if (!next.length) return;
  view.grid.insertAdjacentHTML('beforeend', next.map((c) => characterCardHtml(c)).join(''));
  state.characterLoadedCount = start + next.length;
  const newCards = [...view.grid.querySelectorAll('.character-card')].slice(start);
  characterMasonry?.addCards(newCards);
  observeSlideshowCards(newCards);
  observeLazyCardImages(newCards.map((card) => card.querySelector('img')));
  updateCharacterLoadMore({ announce: true });
  persistCharacterListState();
  if (focus) newCards[0]?.focus();
  // 追記したカードのレイアウトが済んでから、sentinel がまだ見えているかもう一度判定させる
  observeCharacterSentinel();
}

function observeCharacterSentinel() {
  const view = characterListView;
  const observer = characterListObserver;
  if (!view || !observer) return;
  observer.unobserve(view.sentinel);
  // Pinterest風の高さ計算（requestAnimationFrame）が終わってから監視を始める
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (characterListObserver === observer && view.sentinel.isConnected && !view.loadMore.hidden) {
      observer.observe(view.sentinel);
    }
  }));
}

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function onSlideshowVisibility() {
  characterSlideshow?.refresh();
  updateSlideshowToggle();
}

function onSlideshowConnection() {
  characterSlideshow?.refresh();
  updateSlideshowToggle();
}

function updateSlideshowToggle() {
  const button = app.querySelector('#character-slideshow-toggle');
  if (!button) return;
  button.setAttribute('aria-pressed', String(characterSlideshowEnabled));
  const reason = characterSlideshow?.pausedReason();
  button.title = reason === 'network'
    ? '回線が遅いため停止中です。切り替えはオンのままです'
    : '一覧で見えているキャラの画像を切り替えます';
}

function bindSlideshowToggle() {
  const button = app.querySelector('#character-slideshow-toggle');
  if (!button) return;
  button.addEventListener('click', () => {
    characterSlideshowEnabled = !characterSlideshowEnabled;
    window.CharacterSlideshow?.saveEnabled(localStorage, characterSlideshowEnabled);
    characterSlideshow?.refresh();
    updateSlideshowToggle();
  });
  updateSlideshowToggle();
}

function observeSlideshowCards(cards) {
  if (!characterSlideshowObserver) return;
  cards.forEach((card) => characterSlideshowObserver.observe(card));
}

function currentCardImageUrl(card) {
  const images = [...card.querySelectorAll('.character-card-media img')];
  const current = images.find((img) => !img.classList.contains('slideshow-incoming')) || images[images.length - 1];
  return current?.getAttribute('src') || '';
}

function fadeCharacterCardImage(card, nextUrl) {
  return new Promise((resolve) => {
    const media = card.querySelector('.character-card-media');
    if (!media || !media.isConnected) {
      resolve();
      return;
    }
    const current = [...media.querySelectorAll('img')].find((img) => !img.classList.contains('slideshow-incoming'));
    if (!current) {
      resolve();
      return;
    }
    const currentSrc = current.getAttribute('src') || '';
    if (window.ImageSwitch ? window.ImageSwitch.sameResourceUrl(currentSrc, nextUrl) : currentSrc === nextUrl) {
      resolve();
      return;
    }
    const height = media.getBoundingClientRect().height;
    if (height) {
      media.style.height = `${height}px`;
      media.classList.add('is-locked');
    }
    const next = document.createElement('img');
    next.alt = '';
    next.className = 'slideshow-incoming';
    next.decoding = 'async';
    let settled = false;
    let revealed = false;
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      if (!ok || !media.isConnected) {
        next.remove();
        resolve();
        return;
      }
      next.classList.remove('slideshow-incoming', 'is-visible');
      if (current.isConnected) current.remove();
      resolve();
    };
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      if (prefersReducedMotion()) {
        settle(true);
        return;
      }
      const finish = (event) => {
        if (event && event.propertyName && event.propertyName !== 'opacity') return;
        next.removeEventListener('transitionend', finish);
        settle(true);
      };
      next.addEventListener('transitionend', finish);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => next.classList.add('is-visible'));
      });
      const fadeMs = window.CharacterSlideshow?.FADE_MS || 1500;
      setTimeout(finish, fadeMs + 300);
    };
    media.appendChild(next);
    next.src = nextUrl;
    if (window.ImageSwitch) {
      window.ImageSwitch.whenImageReady(next, reveal, () => settle(false));
    } else {
      next.addEventListener('load', reveal, { once: true });
      next.addEventListener('error', () => settle(false), { once: true });
      if (next.complete && next.naturalWidth) reveal();
    }
  });
}

function stopCharacterSlideshow() {
  characterSlideshow?.stop();
  characterSlideshow = null;
  characterSlideshowObserver?.disconnect();
  characterSlideshowObserver = null;
  characterSlideshowVisible = new Set();
  document.removeEventListener('visibilitychange', onSlideshowVisibility);
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  connection?.removeEventListener?.('change', onSlideshowConnection);
}

function startCharacterSlideshow() {
  stopCharacterSlideshow();
  const CS = window.CharacterSlideshow;
  const grid = characterListView?.grid;
  if (!CS || !grid) return;

  if ('IntersectionObserver' in window) {
    characterSlideshowObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = entry.target.dataset.characterId;
        if (!id) continue;
        if (entry.isIntersecting && entry.intersectionRatio >= CS.VISIBLE_RATIO) {
          characterSlideshowVisible.add(id);
        } else if (entry.intersectionRatio < CS.VISIBLE_RATIO) {
          characterSlideshowVisible.delete(id);
        }
      }
    }, { threshold: [0, CS.VISIBLE_RATIO, 1] });
    observeSlideshowCards([...grid.querySelectorAll('.character-card')]);
  }

  const connection = () => navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
  connection()?.addEventListener?.('change', onSlideshowConnection);
  document.addEventListener('visibilitychange', onSlideshowVisibility);

  characterSlideshow = CS.createSlideshow({
    getConnection: connection,
    isHidden: () => document.hidden,
    isEnabled: () => characterSlideshowEnabled,
    getVisibleIds: () => [...characterSlideshowVisible],
    getUrls: (id) => CS.imageUrlsForCharacter(findCharacter(id)),
    getCurrentUrl: (id) => {
      const card = grid.querySelector(`.character-card[data-character-id="${CSS.escape(id)}"]`);
      return card ? currentCardImageUrl(card) : '';
    },
    switchTo: (id, url) => {
      if (!grid.isConnected) return Promise.resolve();
      const card = grid.querySelector(`.character-card[data-character-id="${CSS.escape(id)}"]`);
      if (!card) return Promise.resolve();
      return fadeCharacterCardImage(card, url);
    },
  });
  characterSlideshow.start();
  updateSlideshowToggle();
}

function renderCharacterList() {
  teardownCharacterList();
  app.className = 'home-page';
  const characterFolders = groupedCatalogItems(state.catalog.characters, state.catalog.groups.characters);
  const showList = state.randomFolderActive || state.catalogFolders.characters !== null;
  const items = showList ? sortedCharacterListItems() : [];
  const returnIndex = state.characterReturnId ? items.findIndex((c) => c.id === state.characterReturnId) : -1;
  if (returnIndex >= 0) {
    // 戻り先のカードが含まれるまで batch を展開する
    state.characterLoadedCount = Math.max(state.characterLoadedCount, Math.ceil((returnIndex + 1) / CHARACTER_PAGE_SIZE) * CHARACTER_PAGE_SIZE);
  }
  state.characterLoadedCount = Math.max(CHARACTER_PAGE_SIZE, state.characterLoadedCount || 0);
  const cards = items.slice(0, state.characterLoadedCount)
    .map((c) => characterCardHtml(c))
    .join('');
  const characterListControls = showList && items.length
    ? `<div class="character-list-toolbar">
        <label for="character-layout">画像表示</label>
        <select id="character-layout">
          <option value="masonry" ${state.characterLayout === 'masonry' ? 'selected' : ''}>Pinterest風</option>
          <option value="cover" ${state.characterLayout === 'cover' ? 'selected' : ''}>余白なし（トリミング）</option>
          <option value="contain" ${state.characterLayout === 'contain' ? 'selected' : ''}>全体表示（余白あり）</option>
        </select>
        ${state.randomFolderActive ? '' : `<label for="character-sort">並び替え</label>
        <select id="character-sort">
          <option value="default" ${state.characterSort === 'default' ? 'selected' : ''}>登録順（新しい順）</option>
          <option value="generated" ${state.characterSort === 'generated' ? 'selected' : ''}>生成数が多い順</option>
          <option value="recent" ${state.characterSort === 'recent' ? 'selected' : ''}>最近生成した順</option>
          <option value="videos" ${state.characterSort === 'videos' ? 'selected' : ''}>動画生成が多い順</option>
          <option value="videos-recent" ${state.characterSort === 'videos-recent' ? 'selected' : ''}>最近動画を生成した順</option>
        </select>`}
        <span class="character-list-toolbar-end">
          <span class="character-list-count">${items.length}キャラ</span>
          <button type="button" id="character-slideshow-toggle" class="character-slideshow-toggle" aria-pressed="${characterSlideshowEnabled ? 'true' : 'false'}" title="一覧で見えているキャラの画像を切り替えます">スライドショー</button>
        </span>
      </div>`
    : '';
  const loadMore = `<div class="character-load-more">
      <div class="character-load-sentinel" aria-hidden="true"></div>
      <button type="button" id="character-load-more"></button>
    </div>
    <p class="character-load-status visually-hidden" role="status" aria-live="polite"></p>`;
  app.innerHTML = `
    ${renderPageNav('home')}
    <h2>キャラを選ぶ</h2>
    ${state.catalog.characters.length ? `
      ${renderFolderPicker(characterFolders, state.catalogFolders.characters, 'characters', 'characters', { random: true, randomActive: state.randomFolderActive })}
      ${!showList
        ? '<p class="empty">フォルダを選ぶと中身が表示されます。</p>'
        : items.length ? `${characterListControls}<div class="character-grid ${state.characterLayout === 'masonry' ? '' : `is-${state.characterLayout}`}">${cards}</div>${loadMore}` : '<p class="empty">このフォルダにキャラはいません。</p>'}`
      : `<p class="empty">store/characters/ に chara1.png のような画像を追加するか、<a href="#/upload">キャラ・服を追加</a>から登録してください。</p>`}`;

  const grid = app.querySelector('.character-grid');
  if (grid) {
    characterListView = {
      items,
      grid,
      loadMore: app.querySelector('.character-load-more'),
      sentinel: app.querySelector('.character-load-sentinel'),
      button: app.querySelector('#character-load-more'),
      status: app.querySelector('.character-load-status'),
    };
    if (!grid.matches('.is-cover, .is-contain')) {
      characterMasonry = setupCharacterMasonry(grid);
      characterMasonry.addCards([...grid.querySelectorAll('.character-card')]);
    }
    // 戻り先より上のカード (画面外) は高さを確定させるため同じキューの先頭へ。残りは画面近くから
    resetLazyCardQueue();
    const cardImages = [...grid.querySelectorAll('.character-card img[data-src]')];
    observeLazyCardImages(cardImages.slice(0, Math.max(returnIndex, 0)), { immediate: true });
    observeLazyCardImages(cardImages.slice(Math.max(returnIndex, 0)));
    updateCharacterLoadMore();
    characterListView.button.addEventListener('click', () => loadMoreCharacters({ focus: true }));
    if ('IntersectionObserver' in window) {
      characterListObserver = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMoreCharacters();
      }, { rootMargin: '0px 0px 600px 0px' });
      observeCharacterSentinel();
    }
    grid.addEventListener('click', (event) => {
      const card = event.target.closest('.character-card');
      if (!card) return;
      state.characterReturnId = card.dataset.characterId;
      persistCharacterListState();
    });
    if (returnIndex >= 0) {
      const card = [...grid.querySelectorAll('.character-card')][returnIndex];
      if (card) startCharacterScrollAnchor(card);
    }
  }
  if (state.characterReturnId) {
    state.characterReturnId = null;
  }
  persistCharacterListState();

  app.querySelector('#character-sort')?.addEventListener('change', (event) => {
    state.characterSort = event.currentTarget.value;
    resetCharacterList();
  });
  app.querySelector('#character-layout')?.addEventListener('change', (event) => {
    state.characterLayout = event.currentTarget.value;
    localStorage.setItem('kisekae3-character-layout', state.characterLayout);
    resetCharacterList();
  });
  app.querySelectorAll('.catalog-folder').forEach((button) => {
    button.addEventListener('click', selectCatalogFolder);
  });
  bindSlideshowToggle();
  startCharacterSlideshow();
}

function renderUploadPage() {
  app.className = 'catalog-page upload-page';
  app.innerHTML = `
    ${renderPageNav('upload')}
    <h2>キャラ・服を追加</h2>
    <section class="upload-section">
      <div class="upload-grid">
        ${['character', 'clothes'].map((type) => `
          <form class="upload-form" data-type="${type}">
            <h3>${type === 'character' ? 'キャラ画像' : '服画像'}</h3>
            <label for="${type}-image">画像</label>
            <input id="${type}-image" name="image" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,.heic,.heif" multiple required />
            <p class="hint">複数選択できます。IDは自動で割り当て、ファイル名は表示名になります。PNG / JPEG / WebP / GIF / HEIC / HEIF、1枚8 MB以下</p>
            <button type="submit">追加</button>
            <span class="upload-status" role="status"></span>
          </form>`).join('')}
      </div>
    </section>`;

  app.querySelectorAll('.upload-form').forEach((form) => {
    const fileInput = form.querySelector('[name="image"]');
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files);
      form.querySelector('.upload-status').textContent = files.length > 1
        ? `${files.length}枚選択中。IDは自動で割り当てます。`
        : '';
    });
    form.addEventListener('submit', uploadImage);
  });
}

function renderPageNav(active) {
  return `
    <nav class="page-nav" aria-label="ページの切り替え">
      ${pageNavLinks.map((page) => `
        <a href="${page.href}"${page.key === active ? ' aria-current="page"' : ''}>${page.label}</a>`).join('')}
    </nav>`;
}

function renderClothesPage() {
  app.className = 'catalog-page clothes-page';
  const clothesFolders = groupedCatalogItems(state.catalog.clothes, state.catalog.groups.clothes);
  const visibleClothes = state.catalogFolders.clothes === null
    ? []
    : sortVisibleClothes(clothesFolders.find(([group]) => group === state.catalogFolders.clothes)?.[1] || []);
  const cards = visibleClothes.map((d) => `
    <div class="card small"><img data-src="${esc(thumbUrl(d.url))}" alt="${esc(d.name)}" /><div class="meta"><strong>${esc(d.name)}</strong><span class="generated-count">${esc(clothesGeneratedCountLabel(d))}</span></div></div>`).join('');
  const showList = state.catalogFolders.clothes !== null;
  app.innerHTML = `
    ${renderPageNav('clothes')}
    <h2>登録済みの服を一覧表示</h2>
    ${state.catalog.clothes.length ? `
      ${renderFolderPicker(clothesFolders, state.catalogFolders.clothes, 'clothes')}
      ${!showList
        ? '<p class="empty">フォルダを選ぶと中身が表示されます。</p>'
        : visibleClothes.length || (clothesFolders.find(([group]) => group === state.catalogFolders.clothes)?.[1] || []).length
          ? `<div class="clothes-list-toolbar">${clothesSortSelectHtml('clothes-sort')}</div><div class="grid small">${cards || '<p class="empty">このフォルダに服はありません。</p>'}</div>`
          : '<p class="empty">このフォルダに服はありません。</p>'}`
      : '<p class="empty">store/clothes/ に服の画像を追加してください。</p>'}`;

  app.querySelectorAll('.catalog-folder').forEach((button) => {
    button.addEventListener('click', selectCatalogFolder);
  });
  bindClothesSortControls();
  resetLazyCardQueue();
  observeLazyCardImages([...app.querySelectorAll('.grid.small img[data-src]')]);
}

function renderCatalogEditorPage(type) {
  const editorType = type === 'clothes' ? 'clothes' : 'character';
  const typeName = editorType === 'character' ? 'キャラ' : '服';
  const items = editorType === 'character' ? state.catalog.characters : state.catalog.clothingImages;
  app.className = `catalog-page editor-page editor-page-${editorType}`;
  app.innerHTML = `
    ${renderPageNav(`editor-${editorType}`)}
    <h2>${typeName}の表示名・フォルダを編集</h2>
    <p class="hint">画像またはチェックで複数選択できます。名前は画像を右クリックするか「名前」から編集できます。選択項目のつまみ（⠿）をフォルダへドラッグするとまとめて移動します。${editorType === 'clothes' ? 'チェックした複数枚は同じ服のバリエーションとしてまとめられます。' : ''}</p>
    ${renderCatalogOrganizer(editorType, items, state.catalog.groups[editorType === 'character' ? 'characters' : 'clothes'])}`;

  wireCatalogOrganizer();
}

function wireCatalogOrganizer() {
  app.querySelectorAll('.catalog-edit-form').forEach((form) => {
    form.addEventListener('contextmenu', renameCatalogItem);
  });
  app.querySelectorAll('[data-rename-catalog-item]').forEach((button) => {
    button.addEventListener('click', renameCatalogItem);
  });
  app.querySelectorAll('.catalog-item-select').forEach((checkbox) => {
    checkbox.addEventListener('change', updateCatalogSelection);
  });
  app.querySelectorAll('[data-clothing-variants]').forEach((button) => {
    button.addEventListener('click', saveCatalogVariants);
  });
  app.querySelectorAll('.catalog-thumbnail-select').forEach((button) => {
    button.addEventListener('click', () => {
      const checkbox = button.closest('.catalog-edit-form').querySelector('.catalog-item-select');
      checkbox.checked = !checkbox.checked;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  app.querySelectorAll('.catalog-group-form').forEach((form) => {
    form.addEventListener('submit', createCatalogGroup);
  });
  app.querySelectorAll('.catalog-rename-group').forEach((form) => {
    form.addEventListener('submit', renameCatalogGroup);
  });
  app.querySelectorAll('.catalog-drag-handle').forEach((handle) => {
    handle.addEventListener('dragstart', startCatalogDrag);
    handle.addEventListener('dragend', endCatalogDrag);
  });
  app.querySelectorAll('.catalog-folder[data-folder-view="organizer"]').forEach((lane) => {
    lane.addEventListener('dragover', (event) => {
      event.preventDefault();
      lane.classList.add('drop-target');
    });
    lane.addEventListener('dragleave', (event) => {
      if (!lane.contains(event.relatedTarget)) lane.classList.remove('drop-target');
    });
    lane.addEventListener('drop', dropCatalogItem);
  });
  app.querySelectorAll('.catalog-delete-group').forEach((button) => {
    button.addEventListener('click', deleteCatalogGroup);
  });
  app.querySelectorAll('.catalog-folder').forEach((button) => {
    button.addEventListener('click', selectCatalogFolder);
  });
}

function renderFolderPicker(folders, activeGroup, view, type = view, options = {}) {
  const { random = false, randomActive = false, all = false, allActive = false } = options;
  const allCount = folders.reduce((count, [, items]) => count + items.length, 0);
  return `
    <nav class="catalog-folder-picker" aria-label="フォルダ">
      ${folders.map(([group, items]) => `
        <button type="button" class="catalog-folder ${!randomActive && !allActive && activeGroup === group ? 'active' : ''}"
          data-folder-view="${view}" data-type="${type}" data-group="${esc(group)}"
          title="${esc(group || '未分類')} (${items.length})"
          aria-label="${esc(group || '未分類')}、${items.length}件"
          aria-pressed="${!randomActive && !allActive && activeGroup === group}">
          <span class="catalog-folder-icon" aria-hidden="true">📁</span>
          <span class="catalog-folder-label">${esc(group || '未分類')}</span>
        </button>`).join('')}
      ${all ? `
        <button type="button" class="catalog-folder ${allActive ? 'active' : ''}"
          data-folder-view="${view}" data-type="${type}" data-all-folders="true"
          title="全フォルダ横断 (${allCount})"
          aria-label="全フォルダ、${allCount}件"
          aria-pressed="${allActive}">
          <span class="catalog-folder-icon" aria-hidden="true">🗂</span>
          <span class="catalog-folder-label">全フォルダ</span>
        </button>` : ''}
      ${random ? `
        <button type="button" class="catalog-folder ${randomActive ? 'active' : ''}"
          data-folder-view="${view}" data-type="${type}" data-random-folder="true"
          title="全キャラからランダムに表示"
          aria-label="ランダム、全キャラからランダムに表示"
          aria-pressed="${randomActive}">
          <span class="catalog-folder-icon" aria-hidden="true">🎲</span>
          <span class="catalog-folder-label">ランダム</span>
        </button>` : ''}
    </nav>`;
}

function selectCatalogFolder(event) {
  const { folderView, type, group, randomFolder, allFolders } = event.currentTarget.dataset;
  if (folderView === 'organizer') {
    state.organizerFolders[type] = group;
    state.selectedCatalogItems[type].clear();
    renderCatalogEditorPage(type);
    return;
  }
  if (folderView === 'characters' || folderView === 'clothes') {
    if (folderView === 'characters' && randomFolder === 'true') {
      state.randomFolderActive = true;
      state.randomCharacterIds = shuffleCharacters(state.catalog.characters).map((character) => character.id);
      resetCharacterList();
      return;
    }
    state.catalogFolders[folderView] = group;
    if (folderView === 'characters') {
      state.randomFolderActive = false;
      state.randomCharacterIds = [];
      resetCharacterList();
      return;
    }
    renderClothesPage();
    return;
  }
  if (folderView === 'dress') {
    state.dressFolderAll = allFolders === 'true';
    if (!state.dressFolderAll) state.dressFolder = group;
    renderCharacterView();
  }
}

function renderCatalogOrganizer(type, items, declaredGroups) {
  const typeName = type === 'character' ? 'キャラ' : '服';
  const groupedItems = groupedCatalogItems(items, declaredGroups);
  const activeGroup = state.organizerFolders[type];
  const activeItems = groupedItems.find(([group]) => group === activeGroup)?.[1] || [];
  return `
    <section class="catalog-organizer" data-type="${type}">
      <h3>${typeName}の編集 (${items.length}件)</h3>
      <form class="catalog-group-form" data-type="${type}">
        <label>新しいフォルダ<input name="group" type="text" maxlength="100" required placeholder="例: 夏服" /></label>
        <button type="submit">フォルダを作成</button>
        <span class="upload-status" role="status"></span>
      </form>
      <div class="catalog-selection-actions">
        <p class="catalog-selection-status" data-type="${type}" role="status">チェックで複数選択し、選択項目のつまみをドラッグするとまとめて移動できます。</p>
        ${type === 'clothes' ? `<button type="button" data-clothing-variants="group" ${state.selectedCatalogItems.clothes.size < 2 ? 'disabled' : ''}>選択した服をバリエーションとしてまとめる</button>
          <button type="button" data-clothing-variants="ungroup" ${state.selectedCatalogItems.clothes.size < 1 ? 'disabled' : ''}>選択した服のバリエーションを解除</button>` : ''}
      </div>
      ${renderFolderPicker(groupedItems, activeGroup, 'organizer', type)}
      ${activeGroup === null
        ? '<p class="empty">フォルダをクリックすると中身を表示します。選択した項目は上のフォルダアイコンへドラッグして移動できます。</p>'
        : `<section class="catalog-folder-content">
            ${activeGroup
              ? `<form class="catalog-rename-group" data-type="${type}" data-group="${esc(activeGroup)}">
                  <input name="newGroup" type="text" maxlength="100" required value="${esc(activeGroup)}" aria-label="フォルダ名" />
                  <button type="submit">名前を変更</button>
                  <button type="button" class="catalog-delete-group" data-type="${type}" data-group="${esc(activeGroup)}">フォルダを削除</button>
                  <span class="upload-status" role="status"></span>
                </form>`
              : '<h4>未分類</h4>'}
            <p class="catalog-group-status upload-status" role="status"></p>
            <div class="catalog-group-items">
              ${activeItems.length ? activeItems.map((item) => `
                <form class="catalog-edit-form ${state.selectedCatalogItems[type].has(item.id) ? 'selected' : ''}" data-type="${type}" data-id="${esc(item.id)}">
                  <input class="catalog-item-select" type="checkbox" aria-label="${esc(item.name)}を選択"
                    ${state.selectedCatalogItems[type].has(item.id) ? 'checked' : ''} />
                  <button class="catalog-drag-handle" type="button" draggable="true" aria-label="${esc(item.name)}をドラッグして移動">⠿</button>
                  <button class="catalog-thumbnail-select" type="button"
                    aria-label="${esc(item.name)}を選択" aria-pressed="${state.selectedCatalogItems[type].has(item.id)}">
                    <img class="catalog-edit-thumbnail" src="${esc(thumbUrl(item.iconUrl || item.url))}" alt="" loading="lazy" />
                  </button>
                  <div class="catalog-item-details">
                    <span class="catalog-id">${typeName} · ${esc(item.id)}${type === 'clothes' && item.variantOf ? ' · バリエーション' : ''}</span>
                    <strong class="catalog-item-name">${esc(item.name)}</strong>
                    <button type="button" data-rename-catalog-item>名前</button>
                    <span class="upload-status" role="status"></span>
                  </div>
                </form>`).join('') : '<p class="empty">このフォルダは空です。</p>'}
            </div>
          </section>`}
    </section>`;
}

function groupedCatalogItems(items, declaredGroups) {
  const groups = new Map();
  if (declaredGroups) groups.set('', []);
  for (const group of declaredGroups || []) groups.set(group, []);
  for (const item of items) {
    const group = item.group || '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  return [...groups.entries()].sort(([a], [b]) => {
    if (!a) return b ? -1 : 0;
    if (!b) return 1;
    return a.localeCompare(b, 'ja', { numeric: true });
  });
}

function startCatalogDrag(event) {
  const form = event.currentTarget.closest('.catalog-edit-form');
  const selectedIds = state.selectedCatalogItems[form.dataset.type];
  const ids = selectedIds.has(form.dataset.id) ? [...selectedIds] : [form.dataset.id];
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', JSON.stringify({
    type: form.dataset.type,
    ids,
  }));
  for (const id of ids) {
    app.querySelector(`.catalog-edit-form[data-type="${form.dataset.type}"][data-id="${CSS.escape(id)}"]`)
      ?.classList.add('dragging');
  }
}

function endCatalogDrag(event) {
  app.querySelectorAll('.catalog-edit-form.dragging').forEach((form) => form.classList.remove('dragging'));
  app.querySelectorAll('.catalog-folder.drop-target').forEach((folder) => folder.classList.remove('drop-target'));
}

async function dropCatalogItem(event) {
  event.preventDefault();
  const folder = event.currentTarget;
  folder.classList.remove('drop-target');
  let dragged;
  try {
    dragged = JSON.parse(event.dataTransfer.getData('text/plain'));
  } catch {
    return;
  }
  if (dragged.type !== folder.dataset.type || !Array.isArray(dragged.ids) || !dragged.ids.length) return;

  const forms = dragged.ids.map((id) => app.querySelector(
    `.catalog-edit-form[data-type="${dragged.type}"][data-id="${CSS.escape(id)}"]`,
  ));
  if (forms.some((form) => !form)) return;
  const items = forms.map((form) => ({
    id: form.dataset.id,
    alias: form.querySelector('.catalog-item-name').textContent,
  }));

  try {
    const result = await api('/api/catalog-items', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: dragged.type,
        items,
        group: folder.dataset.group,
      }),
    });
    state.organizerFolders[dragged.type] = folder.dataset.group;
    await refreshCatalog();
    state.selectedCatalogItems[dragged.type].clear();
    renderCurrentView();
    const status = app.querySelector(`.catalog-organizer[data-type="${dragged.type}"] .catalog-group-status`);
    if (status) status.textContent = `${result.movedItems}件を「${folder.dataset.group || '未分類'}」へ移動しました`;
  } catch (error) {
    forms[0].querySelector('.upload-status').textContent = `移動失敗: ${error.message}`;
  }
}

function updateCatalogSelection(event) {
  const checkbox = event.currentTarget;
  const form = checkbox.closest('.catalog-edit-form');
  const { type, id } = form.dataset;
  const selected = state.selectedCatalogItems[type];
  if (checkbox.checked) selected.add(id);
  else selected.delete(id);
  form.classList.toggle('selected', checkbox.checked);
  form.querySelector('.catalog-thumbnail-select').setAttribute('aria-pressed', String(checkbox.checked));
  const status = app.querySelector(`.catalog-selection-status[data-type="${type}"]`);
  if (status) {
    status.textContent = selected.size
      ? `${selected.size}件を選択中。選択項目のつまみをドラッグして移動できます。`
      : 'チェックで複数選択し、選択項目のつまみをドラッグするとまとめて移動できます。';
  }
  app.querySelectorAll('[data-clothing-variants]').forEach((button) => {
    const clothingSelectionCount = state.selectedCatalogItems.clothes.size;
    button.disabled = button.dataset.clothingVariants === 'group' ? clothingSelectionCount < 2 : clothingSelectionCount < 1;
  });
}

async function saveCatalogVariants(event) {
  const button = event.currentTarget;
  const ids = [...state.selectedCatalogItems.clothes];
  if (button.dataset.clothingVariants === 'group' && ids.length < 2) return;
  if (!ids.length) return;
  const outfitId = button.dataset.clothingVariants === 'ungroup' ? null : ids[0];
  button.disabled = true;
  const status = app.querySelector('.catalog-organizer[data-type="clothes"] .catalog-group-status');
  if (status) status.textContent = outfitId ? 'バリエーションをまとめています…' : 'バリエーションを解除しています…';
  try {
    const result = await api('/api/clothing-variants', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, outfitId }),
    });
    state.selectedCatalogItems.clothes.clear();
    await refreshCatalog();
    renderCurrentView();
    const resultStatus = app.querySelector('.catalog-organizer[data-type="clothes"] .catalog-group-status');
    if (resultStatus) {
      resultStatus.textContent = outfitId
        ? `${result.ids.length}枚を同じ服のバリエーションとしてまとめました`
        : `${result.ids.length}枚のバリエーションを解除しました`;
    }
  } catch (error) {
    if (status) status.textContent = `バリエーション設定失敗: ${error.message}`;
    if (button.isConnected) button.disabled = false;
  }
}

function renderCharacterView() {
  app.className = 'character-page';
  const char = findCharacter(state.currentCharacter);
  if (!char) { app.innerHTML = '<p class="error">キャラが見つかりません。</p>'; return; }
  const existingLayout = state.stageCharacter === char.id
    ? app.querySelector('.character-layout')
    : null;
  const sameCharacterPage = app.dataset.character === char.id;
  const existingDresses = sameCharacterPage ? app.querySelector('.dresses') : null;
  const dressScrollLeft = existingDresses?.querySelector('.dress-grid')?.scrollLeft || 0;
  const dressesScrollTop = existingDresses?.scrollTop || 0;
  const pageScroll = sameCharacterPage
    ? { x: window.scrollX, y: window.scrollY }
    : null;
  app.dataset.character = char.id;

  const sel = state.selectedDress;
  const selectedOutfit = state.catalog.clothes.find((dress) => dress.id === sel);
  const selectedDressName = sel === CHARACTER_DRESS_ID ? '着替えなし' : (selectedOutfit?.name || sel);
  const selectedVariantId = selectedDressVariant(sel);
  const versions = sel ? generatedVersions(char, sel) : [];
  const selected = sel ? selectedVersion(char, sel) : null;
  const selUrl = selected?.url || null;
  const displaySrc = displayUrl(selUrl || char.iconUrl);
  if (state.stageCharacter !== char.id) {
    abortStageImageTransition();
    state.stageCharacter = char.id;
    state.stageDisplayedSrc = displayUrl(char.iconUrl);
  }
  const missing = state.catalog.clothes.filter((d) => !generatedVersions(char, d.id).length);
  const { dressFolders, scopedDresses } = scopedDressesForCharacter();
  const dressFilter = effectiveDressFilter();
  const generation = generationAvailability();
  const dressMatchesFilter = (dress) => {
    const done = generatedVersions(char, dress.id).length > 0;
    if (dressFilter.filter === 'generated') return done;
    if (dressFilter.filter === 'ungenerated') return !done;
    if (dressFilter.filter === 'video') return dressHasVideo(char, dress.id);
    return true;
  };
  // 選択中の服は条件に当てはまらない場合でも一覧に残し、現在の表示とのズレを防ぐ
  const visibleDresses = scopedDresses.filter((dress) => dress.id === sel || dressMatchesFilter(dress));
  const scopedGeneratedCount = scopedDresses.filter((dress) => generatedVersions(char, dress.id).length).length;
  const selectedOutsideFilter = sel
    && scopedDresses.some((dress) => dress.id === sel)
    && !dressMatchesFilter(scopedDresses.find((dress) => dress.id === sel));
  const generatedTotal = versions.length;
  const scopeLabel = state.dressFolderAll ? '全フォルダ' : 'フォルダ内';
  const showCharacterDress = Boolean(char.iconUrl)
    && dressFilter.filter !== 'ungenerated'
    && !(dressFilter.filter === 'video' && !dressHasVideo(char, CHARACTER_DRESS_ID));
  const characterVideoJob = dressVideoJobStatus(char, CHARACTER_DRESS_ID);
  const characterVideoBadge = characterVideoJob === 'running'
    ? '<span class="badge" style="background:#7a4b00;color:#fff;">動画生成中</span>'
    : characterVideoJob === 'queued'
      ? '<span class="badge" style="background:#555;color:#fff;">動画待ち</span>'
      : dressHasVideo(char, CHARACTER_DRESS_ID) ? '<span class="badge" style="background:#1f6a3a;color:#fff;">動画あり</span>' : '';
  const characterVideoCount = state.videoSummary[characterSourceFile(char)] || state.videoList[characterSourceFile(char)]?.length || 0;
  const characterDressCard = showCharacterDress ? `
        <button class="card small dress ${sel === CHARACTER_DRESS_ID ? 'selected' : ''}" data-dress="${CHARACTER_DRESS_ID}" aria-label="着替えなし">
          <img src="${esc(thumbUrl(char.iconUrl))}" alt="" loading="lazy" />
          <div class="meta">
            <span>着替えなし</span>
            <span class="badge done">元画像</span>
            ${characterVideoBadge}
            ${characterVideoCount ? `<span class="generated-count">動画 ${characterVideoCount}件</span>` : ''}
          </div>
        </button>` : '';
  const dressGridHtml = visibleDresses.length || characterDressCard
    ? `<div class="dress-grid">${characterDressCard}${visibleDresses.map((d) => {
        const done = generatedVersions(char, d.id).length > 0;
        const groupTag = state.dressFolderAll ? `<span class="dress-group-tag">${esc(d.group || '未分類')}</span>` : '';
        const hasVideo = done && dressHasVideo(char, d.id);
        const vJob = done ? dressVideoJobStatus(char, d.id) : null;
        const videoBadge = vJob === 'running'
          ? '<span class="badge" style="background:#7a4b00;color:#fff;">動画生成中</span>'
          : vJob === 'queued'
            ? '<span class="badge" style="background:#555;color:#fff;">動画待ち</span>'
            : hasVideo ? '<span class="badge" style="background:#1f6a3a;color:#fff;">動画あり</span>' : '';
        return `
        <button class="card small dress ${d.id === sel ? 'selected' : ''}" data-dress="${esc(d.id)}" aria-label="${esc(d.name)}">
          ${queueBadgeHtml(queueStatusOf(char.id, d.id))}
          <img src="${esc(thumbUrl(d.url))}" alt="" loading="lazy" />
          <div class="meta">
            ${groupTag}
            <span class="badge ${done ? 'done' : 'todo'}">${done ? '生成済み' : '未生成'}</span>
            ${videoBadge}
            <span class="generated-count">${esc(clothesGeneratedCountLabel(d))}</span>
          </div>
        </button>`;
      }).join('')}</div>`
    : `<p class="empty">${state.dressFolderAll ? '全フォルダに' : 'このフォルダに'}表示条件に合う服はありません。</p>`;
  const stageSrc = state.stageDisplayedSrc || displaySrc;
  // ステージの重ね表示: 生成中…／要求中…（押してからサーバーのキューへ入るまで）
  const stageSpinnerText = state.busy
    ? '生成中…'
    : (sel && GenerationPending.isPending(char.id, sel) ? '要求中…' : null);
  const dressPromptSettings = sel ? promptSettingsForDress(sel) : { source: 'shared' };
  const characterPromptSettings = state.currentCharacter ? promptSettingsForCharacter(state.currentCharacter) : { source: 'shared' };
  const characterPreset = state.promptSettings.presets.find((preset) => (
    characterPromptSettings.source === 'preset'
      && preset.id === characterPromptSettings.presetId
      && preset.scope === 'character'
  ));
  const dressPreset = state.promptSettings.presets.find((preset) => (
    dressPromptSettings.source === 'preset'
      && preset.id === dressPromptSettings.presetId
      && preset.scope === 'dress'
  ));

  const view = `
    <div class="character-toolbar">
      <a href="#/">← キャラ一覧</a>
      <h2>${esc(char.name)}</h2>
    </div>

    <div class="character-layout">
      <section class="stage">
        <div id="stage" class="stage-image ${state.busy ? 'busy' : ''}">
          ${stageSrc ? `<img src="${stageSrc}" alt="${esc(char.name)}${sel ? ` — ${esc(selectedDressName)}` : ''}" draggable="false" />` : '<p class="empty">画像がありません</p>'}
          ${stageSpinnerText ? `<div class="spinner">${stageSpinnerText}</div>` : ''}
        </div>
      </section>

      <section class="dresses">
        <h3>服を選ぶ</h3>
        <div class="dress-filter-bar">
          <label for="dress-filter">表示する服</label>
          <select id="dress-filter">
            <option value="auto" ${state.dressFilter === 'auto' ? 'selected' : ''}>自動（ComfyUI の状態で切り替え）</option>
            <option value="all" ${state.dressFilter === 'all' ? 'selected' : ''}>すべて</option>
            <option value="generated" ${state.dressFilter === 'generated' ? 'selected' : ''}>生成済みだけ</option>
            <option value="ungenerated" ${state.dressFilter === 'ungenerated' ? 'selected' : ''}>未生成だけ</option>
            <option value="video" ${state.dressFilter === 'video' ? 'selected' : ''}>動画ありだけ</option>
          </select>
          ${clothesSortSelectHtml('dress-sort')}
          <span class="dress-filter-count">表示 ${visibleDresses.length}件 / ${scopeLabel} ${scopedDresses.length}件（生成済み ${scopedGeneratedCount}件）</span>
        </div>
        ${dressFilter.auto ? `<p class="hint dress-filter-auto" role="status">自動: ${esc(dressFilter.reason)} → ${DRESS_FILTER_LABELS[dressFilter.filter]}（${visibleDresses.length}件）</p>` : ''}
        ${selectedOutsideFilter ? '<p class="hint dress-filter-hint">選択中の服は表示条件に当てはまらないため、この一覧では常に表示します。</p>' : ''}
        ${state.dressFolderAll ? dressGridHtml : state.dressFolder === null
          ? '<p class="empty">フォルダを選ぶと服が表示されます。</p>'
          : dressGridHtml}
        <div class="dress-folder-picker">${renderFolderPicker(dressFolders, state.dressFolder, 'dress', 'dress', { all: true, allActive: state.dressFolderAll })}</div>
        ${sel ? `<p class="stage-caption">
          選択中の服: ${selUrl ? (sel === CHARACTER_DRESS_ID ? '元画像を表示中' : `生成済み (${versions.length}件)`) : `未生成${generation.canPress ? '' : `（${esc(comfyuiStatusLabel())}のため生成できません）`}`}
          ${(() => {
            if (!selUrl) return '';
            const vJob = dressVideoJobStatus(char, sel);
            const hasVideo = dressHasVideo(char, sel);
            const parts = [];
            if (vJob === 'running') parts.push('動画生成中');
            else if (vJob === 'queued') parts.push('動画生成待ち');
            if (hasVideo) parts.push(videoPreviewAllowed() ? `${dressStageVideo(char, sel).selected ? '選んだ動画' : '最新の動画'}を無音ループで表示中` : '回線が遅いため動画プレビューは停止中');
            return parts.length ? ` / ${parts.join(' / ')}` : ' / 動画なし';
          })()}
        </p>
        ${selectedOutfit?.variants.length > 1 ? `<fieldset class="dress-variant-picker">
          <legend>生成に使う画像</legend>
          <div class="dress-variant-grid">${selectedOutfit.variants.map((variant) => `
            <label class="dress-variant ${selectedVariantId === variant.id ? 'selected' : ''}">
              <input type="radio" name="dress-variant" value="${esc(variant.id)}" ${selectedVariantId === variant.id ? 'checked' : ''} />
              <img src="${esc(thumbUrl(variant.url))}" alt="" loading="lazy" />
              <span>${esc(variant.name)}</span>
            </label>`).join('')}</div>
          <p class="hint">着せ替え上は同じ服として扱い、画像は生成・再生成時にだけ使われます。</p>
        </fieldset>` : ''}` : ''}
      </section>
    </div>

    ${sel ? `
      <details class="image-manager" ${state.imageManagerOpen ? 'open' : ''}>
        <summary>生成画像を整理 (${generatedTotal})</summary>
        <div class="image-manager-content">
          <div class="hint" style="margin-bottom:8px;">
            <label for="video-seconds-manager">動画の長さ（秒）</label>
            <input id="video-seconds-manager" type="number" min="1" max="15" step="1" value="${esc(state.videoSeconds)}" style="width:5em;" />
            <span>（1〜15秒、既定 5秒）</span>
            <label for="video-loop-manager" style="margin-left:12px;"><input id="video-loop-manager" type="checkbox" ${state.videoLoop ? 'checked' : ''} /> ループ動画にする（先頭と末尾を同じ絵に）</label>
            <label for="video-seed-manager" style="margin-left:12px;">動画シード</label>
            <input id="video-seed-manager" type="number" min="0" max="9007199254740991" step="1" value="${esc(state.videoSeed)}" placeholder="既定(JSON)" style="width:9em;" ${state.videoSeedRandom ? 'disabled' : ''} />
            <label for="video-seed-random-manager" style="margin-left:6px;"><input id="video-seed-random-manager" type="checkbox" ${state.videoSeedRandom ? 'checked' : ''} /> 生成ごとにランダム</label>
          </div>
          ${generatedTotal ? `<div class="generated-image-grid">
            ${versions.map((version, index) => `
              <article class="generated-image-card ${version.primary ? 'primary' : ''}">
                <img src="${esc(thumbUrl(version.url))}" alt="${esc(selectedDressName)} ${esc(versionLabel(version, index))}" loading="lazy" />
                <div class="generated-image-meta">
                  ${version.primary && !version.characterSource ? '<span class="primary-badge">第一選択</span>' : ''}
                  <span>${esc(versionLabel(version, index))}</span>
                </div>
                <div class="generated-image-actions">
                  ${version.characterSource ? '' : `<button type="button" data-primary-image="${esc(version.file)}" aria-label="${version.primary ? 'サムネに設定済み' : 'この画像をサムネにする'}" ${version.primary || state.imageActionBusy ? 'disabled' : ''}>
                    サムネ
                  </button>
                  <button type="button" data-generation-settings="${esc(version.file)}">設定を見る</button>`}
                  <button type="button" data-animate-image="${esc(version.file)}" ${state.imageActionBusy ? 'disabled' : ''}>動画を作る</button>
                  ${version.characterSource ? '' : `<button type="button" class="danger-button" data-delete-image="${esc(version.file)}" ${state.imageActionBusy ? 'disabled' : ''}>削除</button>`}
                </div>
                ${(() => {
                  const vids = state.videoList[version.file] || [];
                  const count = vids.length || (state.videoSummary[version.file] || 0);
                  const job = videoJobForFile(char.id, version.file);
                  const parts = [];
                  const jobLabel = `${job?.seconds ? ` ${esc(job.seconds)}秒` : ''}${job?.loop ? '・ループ' : ''}`;
                  if (job?.status === 'running') parts.push(`<span class="badge" style="background:#7a4b00;color:#fff;">動画生成中${jobLabel}</span>`);
                  else if (job?.status === 'queued') parts.push(`<span class="badge" style="background:#555;color:#fff;">動画待ち${jobLabel}</span>`);
                  else if (job?.status === 'failed') parts.push('<span class="badge" style="background:#8a2a2a;color:#fff;">動画失敗</span>');
                  if (count > 0) parts.push(`<span class="badge" style="background:#1f6a3a;color:#fff;">動画あり ${count}件</span>`);
                  const viewer = videoViewerHtml(version.file, vids, char.stageVideo?.[sel]);
                  const pending = !vids.length && count > 0 ? '<span class="hint">動画一覧を読み込み中…</span>' : '';
                  if (!parts.length && !viewer && !pending) return '';
                  return `<div class="generated-image-actions">${parts.join(' ')} ${pending}</div>${viewer}`;
                })()}
              </article>`).join('')}
          </div>` : '<p class="empty">この服の生成画像はまだありません。</p>'}
          <p id="image-manager-status" class="image-manager-status" role="status">${esc(state.status)}</p>
        </div>
      </details>` : ''}

    ${sel ? `
      <dialog id="generation-settings-dialog" class="generation-settings-dialog" aria-labelledby="generation-settings-title">
        <form method="dialog" class="generation-settings-form">
          <h3 id="generation-settings-title">生成時の設定</h3>
          <label for="generation-settings-character-prompt">キャラ調整用のプロンプト</label>
          <textarea id="generation-settings-character-prompt" rows="4" readonly></textarea>
          <label for="generation-settings-dress-prompt">服のプロンプト</label>
          <textarea id="generation-settings-dress-prompt" rows="4" readonly></textarea>
          <p>シード: <span id="generation-settings-seed">読み込み中…</span></p>
          <p>LoRA: <span id="generation-settings-lora">読み込み中…</span></p>
          <p id="generation-settings-status" class="upload-status" role="status">読み込み中…</p>
          <div class="generation-settings-actions">
            <button id="apply-generation-settings" type="button" disabled>入力欄に適用</button>
            <button type="submit">閉じる</button>
          </div>
        </form>
      </dialog>` : ''}

    <details class="advanced-settings" ${state.advancedOpen ? 'open' : ''}>
      <summary>生成設定・その他</summary>
      <div class="advanced-content">
        ${versions.length > 1 ? `
          <label for="generated-version">表示する生成画像</label>
          <select id="generated-version">
            ${versions.map((version, index) => `
              <option value="${esc(version.url)}" ${version.url === selected.url ? 'selected' : ''}>
                ${esc(versionLabel(version, index))}
              </option>`).join('')}
          </select>` : ''}
        <div class="generation-actions">
          <button id="generate-all" ${missing.length && generation.canPress ? '' : 'disabled'} ${generation.reason ? 'aria-describedby="generation-unavailable"' : ''}>未生成を一括生成 (${missing.length})</button>
          ${sel && !versions.length ? `<button id="generate-selected" ${generation.canPress ? '' : 'disabled'} ${generation.reason ? 'aria-describedby="generation-unavailable"' : ''}>この服を生成</button>` : ''}
          ${sel && sel !== CHARACTER_DRESS_ID ? `<button id="regenerate-selected" ${versions.length && generation.canPress ? '' : 'disabled'} ${generation.reason ? 'aria-describedby="generation-unavailable"' : ''}>選択中を再生成</button>` : ''}
          <label class="hint" for="video-seconds" style="margin-left:8px;">動画秒数</label>
          <input id="video-seconds" type="number" min="1" max="15" step="1" value="${esc(state.videoSeconds)}" style="width:5em;" />
          <input id="video-loop" type="checkbox" ${state.videoLoop ? 'checked' : ''} />
          <label class="hint" for="video-loop">ループ動画</label>
          <label class="hint" for="video-seed" style="margin-left:8px;">動画シード</label>
          <input id="video-seed" type="number" min="0" max="9007199254740991" step="1" value="${esc(state.videoSeed)}" placeholder="既定(JSON)" style="width:9em;" ${state.videoSeedRandom ? 'disabled' : ''} />
          <input id="video-seed-random" type="checkbox" ${state.videoSeedRandom ? 'checked' : ''} />
          <label class="hint" for="video-seed-random">生成ごとにランダム</label>
          <button id="animate-selected" ${sel && versions.length ? '' : 'disabled'}>選択中の画像を動画にする</button>
          <span id="status" role="status">${esc(state.status)}</span>
          ${queueControlsHtml()}
        </div>
        <section class="prompt-settings">
          <label for="video-description">映像・動き・カメラ</label>
          <textarea id="video-description" rows="6" maxlength="10000">${esc(state.videoParts.description)}</textarea>
          <p class="hint">integrated_multimodal_description。参照画像の指定文は生成時に自動で先頭へ付きます。</p>
          <label for="video-soundscape">環境音・効果音</label>
          <textarea id="video-soundscape" rows="3" maxlength="10000">${esc(state.videoParts.soundscape)}</textarea>
          <p class="hint">overall_soundscape</p>
          <label for="video-music">BGM</label>
          <textarea id="video-music" rows="3" maxlength="10000">${esc(state.videoParts.music)}</textarea>
          <p class="hint">non_diegetic_music。3項目は分けて保存し、動画生成のときに1つのプロンプトへ組み立てます。</p>
          <label for="video-prompt-source">動画で使うプロンプト</label>
          <select id="video-prompt-source">
            <option value="default" ${(state.promptSettings.video?.source ?? 'default') === 'default' ? 'selected' : ''}>ワークフロー既定</option>
            ${state.promptSettings.video?.saved || state.promptSettings.video?.savedPrompt !== undefined ? `<option value="saved" ${state.promptSettings.video?.source === 'saved' ? 'selected' : ''}>保存した動画プロンプト</option>` : ''}
            ${state.promptSettings.video?.last || state.promptSettings.video?.lastPrompt !== undefined ? `<option value="last" ${state.promptSettings.video?.source === 'last' ? 'selected' : ''}>最後に使った動画プロンプト</option>` : ''}
            ${state.promptSettings.presets.filter((preset) => preset.scope === 'video').map((preset) => `
              <option value="preset:${esc(preset.id)}" ${state.promptSettings.video?.source === 'preset' && state.promptSettings.video?.presetId === preset.id ? 'selected' : ''}>プリセット: ${esc(preset.name)}</option>`).join('')}
          </select>
          <div class="prompt-preset-actions">
            <button id="save-video-prompt" type="button">この動画プロンプトを保存</button>
            <label for="video-preset-name">動画プリセット名</label>
            <input id="video-preset-name" type="text" maxlength="100" placeholder="例: ゆっくり振り向く" />
            <button id="save-video-preset" type="button">動画入力をプリセットに保存</button>
            <button id="update-video-preset" type="button" ${state.promptSettings.presets.some((preset) => preset.scope === 'video' && preset.id === state.promptSettings.video?.presetId && state.promptSettings.video?.source === 'preset') ? '' : 'disabled'}>選択中を更新</button>
            <button id="delete-video-preset" type="button" ${state.promptSettings.presets.some((preset) => preset.scope === 'video' && preset.id === state.promptSettings.video?.presetId && state.promptSettings.video?.source === 'preset') ? '' : 'disabled'}>選択中を削除</button>
          </div>
          <p class="hint">3項目とも空欄のまま動画を作ると、ワークフロー既定を使います。保存とプリセットは3項目をまとめて覚えます。</p>
        </section>
        ${generation.reason ? `<p id="generation-unavailable" class="hint generation-unavailable">${esc(generation.reason)}</p>` : ''}
        <section class="seed-settings">
          <label for="seed">シード</label>
          <div class="seed-controls">
            <input id="seed" type="number" min="0" max="9007199254740991" step="1" value="${esc(state.seed)}" />
            <button id="randomize-seed" type="button">ランダム</button>
          </div>
        </section>
        <section class="lora-settings">
          <span class="lora-label">LoRA</span>
          <div class="lora-controls" role="group" aria-label="LoRA設定">
            <button id="lora-use" class="lora-choice" type="button" aria-pressed="${!state.disableLora}">使う</button>
            <button id="lora-disable" class="lora-choice" type="button" aria-pressed="${state.disableLora}">使わない</button>
          </div>
        </section>
        <section class="prompt-settings">
          <label for="character-prompt">キャラ調整用のプロンプト</label>
          <textarea id="character-prompt" rows="3">${esc(state.characterPrompt)}</textarea>
          <label for="character-prompt-source">このキャラで使うプロンプト</label>
          <select id="character-prompt-source" ${state.currentCharacter ? '' : 'disabled'}>
            <option value="shared" ${characterPromptSettings.source === 'shared' ? 'selected' : ''}>共通の入力を引き継ぐ</option>
            ${characterPromptSettings.savedPrompt !== undefined ? `<option value="saved" ${characterPromptSettings.source === 'saved' ? 'selected' : ''}>このキャラに保存したプロンプト</option>` : ''}
            ${characterPromptSettings.lastPrompt !== undefined ? `<option value="last" ${characterPromptSettings.source === 'last' ? 'selected' : ''}>このキャラの最後の生成プロンプト</option>` : ''}
            ${state.promptSettings.presets.filter((preset) => preset.scope === 'character').map((preset) => `
              <option value="preset:${esc(preset.id)}" ${characterPromptSettings.source === 'preset' && characterPromptSettings.presetId === preset.id ? 'selected' : ''}>プリセット: ${esc(preset.name)}</option>`).join('')}
          </select>
          <div class="prompt-preset-actions">
            <label for="character-preset-name">キャラ用プリセット名</label>
            <input id="character-preset-name" type="text" maxlength="100" placeholder="例: キャラ調整" />
            <button id="save-character-preset" type="button">キャラ用入力をプリセットに保存</button>
            <button id="update-character-preset" type="button" ${characterPreset ? '' : 'disabled'}>選択中を更新</button>
            <button id="delete-character-preset" type="button" ${characterPreset ? '' : 'disabled'}>選択中を削除</button>
            <button id="save-character-prompt" type="button">このキャラ用プロンプトを保存</button>
          </div>

          <label for="dress-prompt">服のプロンプト</label>
          <textarea id="dress-prompt" rows="3">${esc(state.dressPrompt)}</textarea>
          <label for="prompt-source">この服で使うプロンプト</label>
          <select id="prompt-source" ${sel ? '' : 'disabled'}>
            <option value="shared" ${dressPromptSettings.source === 'shared' ? 'selected' : ''}>共通の入力を引き継ぐ</option>
            <option value="default" ${dressPromptSettings.source === 'default' ? 'selected' : ''}>デフォルトプロンプト</option>
            ${dressPromptSettings.savedPrompt !== undefined ? `<option value="saved" ${dressPromptSettings.source === 'saved' ? 'selected' : ''}>この服に保存したプロンプト</option>` : ''}
            ${dressPromptSettings.lastPrompt !== undefined ? `<option value="last" ${dressPromptSettings.source === 'last' ? 'selected' : ''}>この服の最後の生成プロンプト</option>` : ''}
            ${state.promptSettings.presets.filter((preset) => preset.scope === 'dress').map((preset) => `
              <option value="preset:${esc(preset.id)}" ${dressPromptSettings.source === 'preset' && dressPromptSettings.presetId === preset.id ? 'selected' : ''}>プリセット: ${esc(preset.name)}</option>`).join('')}
          </select>
          <div class="prompt-preset-actions">
            <label for="preset-name">プリセット名</label>
            <input id="preset-name" type="text" maxlength="100" placeholder="例: 上下セット" />
            <button id="save-prompt" type="button">この服用プロンプトを保存</button>
            <button id="save-preset" type="button">服用入力をプリセットに保存</button>
            <button id="update-preset" type="button" ${dressPreset ? '' : 'disabled'}>選択中を更新</button>
            <button id="delete-preset" type="button" ${dressPreset ? '' : 'disabled'}>選択中を削除</button>
          </div>
          <p class="hint">生成時は「キャラ調整用」と「服の」プロンプトを合成して送信します。履歴と保存もキャラごと／服ごとに分けて管理されます。</p>
        </section>
      </div>
    </details>`;

  if (!existingLayout) {
    app.innerHTML = view;
  } else {
    const nextView = document.createElement('div');
    nextView.innerHTML = view;
    const nextToolbar = nextView.querySelector('.character-toolbar');
    const nextLayout = nextView.querySelector('.character-layout');
    const nextDresses = nextLayout?.querySelector('.dresses');
    const currentDresses = existingLayout.querySelector('.dresses');
    if (!nextToolbar || !nextLayout || !nextDresses || !currentDresses) {
      throw new Error('着せ替え画面を更新できません');
    }

    app.querySelector('.character-toolbar')?.replaceWith(nextToolbar);
    currentDresses.replaceWith(nextDresses);
    for (const child of [...app.children]) {
      if (child !== nextToolbar && child !== existingLayout) child.remove();
    }
    app.insertBefore(nextToolbar, existingLayout);
    for (const child of [...nextView.children]) {
      if (child !== nextLayout) app.append(child);
    }
  }

  const stage = document.getElementById('stage');
  if (stage) syncStageSpinner(stage, char.id, sel, state.busy);

  const dressGrid = app.querySelector('.dress-grid');
  const dresses = app.querySelector('.dresses');
  if (dressGrid) dressGrid.scrollLeft = dressScrollLeft;
  if (dresses) dresses.scrollTop = dressesScrollTop;
  if (pageScroll) window.scrollTo(pageScroll.x, pageScroll.y);
  if (state.scrollSelectedDressIntoView) {
    state.scrollSelectedDressIntoView = false;
    const selectedDressCard = dressGrid?.querySelector('button.dress.selected');
    if (dressGrid && selectedDressCard) {
      // ページ全体は動かさず、服グリッドの横スクロールだけ中央に寄せる
      const gridRect = dressGrid.getBoundingClientRect();
      const cardRect = selectedDressCard.getBoundingClientRect();
      dressGrid.scrollLeft += ((cardRect.left + cardRect.right) - (gridRect.left + gridRect.right)) / 2;
    }
    // 横長レイアウトでは .dresses が縦スクロールするので、はみ出した分だけ動かす
    if (dresses && selectedDressCard) {
      const containerRect = dresses.getBoundingClientRect();
      const cardRect = selectedDressCard.getBoundingClientRect();
      if (cardRect.top < containerRect.top) {
        dresses.scrollTop += cardRect.top - containerRect.top;
      } else if (cardRect.bottom > containerRect.bottom) {
        dresses.scrollTop += cardRect.bottom - containerRect.bottom;
      }
    }
    if (pageScroll) window.scrollTo(pageScroll.x, pageScroll.y);
  }

  updateStageOutfitNav(char, sel);

  const browseTransitionMs = state.stageTransitionMs;
  state.stageTransitionMs = null;
  const sameStageUrl = (a, b) => (window.ImageSwitch ? window.ImageSwitch.sameResourceUrl(a, b) : a === b);
  if (displaySrc && !sameStageUrl(displaySrc, stageSrc)) {
    const options = browseTransitionMs != null ? { durationMs: browseTransitionMs } : {};
    transitionStageImage(displaySrc, `${char.name}${sel ? ` — ${selectedDressName}` : ''}`, options);
  } else if (state.stageTransitionSrc && !sameStageUrl(state.stageTransitionSrc, displaySrc)) {
    abortStageImageTransition();
  }
  syncStageVideoPreview(char, sel);

  const advancedSettings = app.querySelector('.advanced-settings');
  advancedSettings.addEventListener('toggle', () => {
    state.advancedOpen = advancedSettings.open;
  });
  const imageManager = app.querySelector('.image-manager');
  if (imageManager) {
    imageManager.addEventListener('toggle', () => {
      const wasOpen = state.imageManagerOpen;
      state.imageManagerOpen = imageManager.open;
      // 再描画で生成された開いた要素でも toggle が発火するため、状態と一致する場合は取得しない
      if (imageManager.open && wasOpen !== imageManager.open) { void loadVideoStatusForCharacter().then(() => loadVideoListsForCurrentSelection()); }
    });
    if (state.imageManagerOpen && !state.videoListAutoLoadSuppressed) { void loadVideoStatusForCharacter().then(() => loadVideoListsForCurrentSelection()); }
  }
  app.querySelectorAll('[data-primary-image]').forEach((button) => {
    button.addEventListener('click', () => setPrimaryImage(button.dataset.primaryImage));
  });
  app.querySelectorAll('[data-generation-settings]').forEach((button) => {
    button.addEventListener('click', () => showGenerationSettings(button.dataset.generationSettings));
  });
  const generationSettingsDialog = document.getElementById('generation-settings-dialog');
  if (generationSettingsDialog) {
    document.getElementById('apply-generation-settings').addEventListener('click', applyGenerationSettings);
  }
  app.querySelectorAll('[data-animate-image]').forEach((button) => {
    button.addEventListener('click', () => animateGeneratedImage(button.dataset.animateImage));
  });
  app.querySelectorAll('[data-play-video]').forEach((button) => {
    button.addEventListener('click', () => playGeneratedVideo(button.dataset.videoFile, button.dataset.playVideo, button));
  });
  app.querySelectorAll('[data-stage-video]').forEach((button) => {
    button.addEventListener('click', () => setStageVideo(button.dataset.stageVideo, button.dataset.stageSource));
  });
  app.querySelectorAll('[data-delete-image]').forEach((button) => {
    button.addEventListener('click', () => deleteGeneratedImage(button.dataset.deleteImage));
  });
  app.querySelectorAll('button.dress').forEach((btn) => {
    btn.addEventListener('click', () => selectDress(btn.dataset.dress));
  });
  app.querySelectorAll('input[name="dress-variant"]').forEach((input) => {
    input.addEventListener('change', (event) => {
      state.selectedDressVariants[sel] = event.currentTarget.value;
      renderCharacterView();
    });
  });
  app.querySelector('#dress-filter')?.addEventListener('change', (event) => {
    state.dressFilter = event.currentTarget.value;
    localStorage.setItem('kisekae3-dress-filter', state.dressFilter);
    renderCharacterView();
  });
  bindClothesSortControls();
  app.querySelectorAll('.catalog-folder[data-folder-view="dress"]').forEach((button) => {
    button.addEventListener('click', selectCatalogFolder);
  });
  const versionSelect = document.getElementById('generated-version');
  if (versionSelect) {
    versionSelect.addEventListener('change', (event) => {
      state.selectedGenerated[sel] = event.target.value;
      renderCharacterView();
    });
  }
  document.getElementById('character-prompt')?.addEventListener('input', (event) => {
    state.characterPrompt = event.target.value;
    syncCombinedPrompt();
  });
  document.getElementById('dress-prompt')?.addEventListener('input', (event) => {
    state.dressPrompt = event.target.value;
    syncCombinedPrompt();
  });
  for (const [id, key] of [['video-description', 'description'], ['video-soundscape', 'soundscape'], ['video-music', 'music']]) {
    document.getElementById(id)?.addEventListener('input', (event) => {
      state.videoParts[key] = event.target.value;
    });
  }
  document.getElementById('character-prompt-source')?.addEventListener('change', changeCharacterPromptSource);
  document.getElementById('prompt-source').addEventListener('change', changePromptSource);
  document.getElementById('save-character-prompt').addEventListener('click', savePromptForCurrentCharacter);
  document.getElementById('save-prompt').addEventListener('click', savePromptForCurrentDress);
  document.getElementById('save-character-preset').addEventListener('click', () => savePromptPreset('character'));
  document.getElementById('save-preset').addEventListener('click', () => savePromptPreset('dress'));
  document.getElementById('update-character-preset').addEventListener('click', () => updatePromptPreset('character'));
  document.getElementById('update-preset').addEventListener('click', () => updatePromptPreset('dress'));
  document.getElementById('delete-character-preset').addEventListener('click', () => deletePromptPreset('character'));
  document.getElementById('delete-preset').addEventListener('click', () => deletePromptPreset('dress'));
  document.getElementById('video-prompt-source')?.addEventListener('change', changeVideoPromptSource);
  document.getElementById('save-video-prompt')?.addEventListener('click', async () => {
    if (await savePromptForVideo()) renderCharacterView();
  });
  document.getElementById('save-video-preset')?.addEventListener('click', () => savePromptPreset('video'));
  document.getElementById('update-video-preset')?.addEventListener('click', () => updatePromptPreset('video'));
  document.getElementById('delete-video-preset')?.addEventListener('click', () => deletePromptPreset('video'));
  document.getElementById('seed').addEventListener('input', (event) => {
    state.seed = event.target.value;
  });
  const loraUseButton = document.getElementById('lora-use');
  const loraDisableButton = document.getElementById('lora-disable');
  const updateLoraButtons = () => {
    loraUseButton.setAttribute('aria-pressed', String(!state.disableLora));
    loraDisableButton.setAttribute('aria-pressed', String(state.disableLora));
  };
  loraUseButton.addEventListener('click', () => {
    state.disableLora = false;
    updateLoraButtons();
  });
  loraDisableButton.addEventListener('click', () => {
    state.disableLora = true;
    updateLoraButtons();
  });
  document.getElementById('randomize-seed').addEventListener('click', () => {
    state.seed = randomSafeSeed();
    renderCharacterView();
  });
  const allBtn = document.getElementById('generate-all');
  if (allBtn && !allBtn.disabled) allBtn.addEventListener('click', generateAll);
  const regenerateBtn = document.getElementById('regenerate-selected');
  if (regenerateBtn && !regenerateBtn.disabled) {
    regenerateBtn.addEventListener('click', () => requestGeneration(char, sel, { force: true, variantId: selectedVariantId }));
  }
  const generateSelectedBtn = document.getElementById('generate-selected');
  if (generateSelectedBtn) {
    // 生成中でも押せる（生成待ちに追加する）
    generateSelectedBtn.disabled = !generation.canPress;
    generateSelectedBtn.addEventListener('click', () => requestGeneration(char, sel, { variantId: selectedVariantId }));
  }
  const bindVideoSeconds = (id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', (event) => {
      const v = Number(event.target.value);
      state.videoSeconds = Number.isFinite(v) ? Math.min(15, Math.max(1, Math.round(v))) : 5;
      event.target.value = String(state.videoSeconds);
      const otherId = id === 'video-seconds' ? 'video-seconds-manager' : 'video-seconds';
      const other = document.getElementById(otherId);
      if (other) other.value = String(state.videoSeconds);
    });
  };
  bindVideoSeconds('video-seconds');
  bindVideoSeconds('video-seconds-manager');

  const bindVideoLoop = (id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', (event) => {
      state.videoLoop = Boolean(event.target.checked);
      localStorage.setItem('kisekae3-video-loop', state.videoLoop ? '1' : '0');
      const otherId = id === 'video-loop' ? 'video-loop-manager' : 'video-loop';
      const other = document.getElementById(otherId);
      if (other) other.checked = state.videoLoop;
    });
  };
  bindVideoLoop('video-loop');
  bindVideoLoop('video-loop-manager');

  const bindVideoSeedControls = (id, randomId) => {
    const input = document.getElementById(id);
    const random = document.getElementById(randomId);
    if (!input || !random) return;
    input.addEventListener('input', (event) => {
      state.videoSeed = event.target.value;
      const other = document.getElementById(id === 'video-seed' ? 'video-seed-manager' : 'video-seed');
      if (other) other.value = state.videoSeed;
    });
    random.addEventListener('change', (event) => {
      state.videoSeedRandom = Boolean(event.target.checked);
      const otherRandom = document.getElementById(randomId === 'video-seed-random' ? 'video-seed-random-manager' : 'video-seed-random');
      if (otherRandom) otherRandom.checked = state.videoSeedRandom;
      const otherInput = document.getElementById(id === 'video-seed' ? 'video-seed-manager' : 'video-seed');
      for (const seedInput of [input, otherInput]) {
        if (seedInput) seedInput.disabled = state.videoSeedRandom;
      }
    });
  };
  bindVideoSeedControls('video-seed', 'video-seed-random');
  bindVideoSeedControls('video-seed-manager', 'video-seed-random-manager');

  const animateSelectedBtn = document.getElementById('animate-selected');
  if (animateSelectedBtn && !animateSelectedBtn.disabled) {
    const selectedFile = selected?.file;
    if (selectedFile) animateSelectedBtn.addEventListener('click', () => animateGeneratedImage(selectedFile));
  }
  document.getElementById('queue-resume')?.addEventListener('click', () => resumeGenerationQueue());
  document.getElementById('queue-clear')?.addEventListener('click', () => clearGenerationQueue());
}

async function deleteCatalogGroup(event) {
  const button = event.currentTarget;
  const { type, group } = button.dataset;
  if (!window.confirm(`フォルダ「${group}」を削除しますか？中のアイテムは未分類に移動します。`)) return;

  button.disabled = true;
  try {
    await api('/api/catalog-group', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, group }),
    });
    state.organizerFolders[type] = null;
    if (type === 'character' && state.catalogFolders.characters === group) state.catalogFolders.characters = null;
    if (type === 'clothes' && state.catalogFolders.clothes === group) state.catalogFolders.clothes = null;
    if (type === 'clothes' && state.dressFolder === group) state.dressFolder = null;
    await refreshCatalog();
    renderCurrentView();
  } catch (error) {
    const organizer = button.closest('.catalog-organizer');
    const status = organizer?.querySelector('.catalog-folder-content .catalog-group-status');
    if (status) status.textContent = `削除失敗: ${error.message}`;
    else setStatus(`フォルダ削除失敗: ${error.message}`);
    if (button.isConnected) button.disabled = false;
  }
}

async function renameCatalogGroup(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const status = form.querySelector('.upload-status');
  button.disabled = true;
  status.textContent = '変更中…';
  try {
    const result = await api('/api/catalog-group', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: form.dataset.type,
        group: form.dataset.group,
        newGroup: form.elements.newGroup.value,
      }),
    });
    const { type, group, newGroup } = result;
    state.organizerFolders[type] = newGroup;
    if (type === 'character' && state.catalogFolders.characters === group) state.catalogFolders.characters = newGroup;
    if (type === 'clothes' && state.catalogFolders.clothes === group) state.catalogFolders.clothes = newGroup;
    if (type === 'clothes' && state.dressFolder === group) state.dressFolder = newGroup;
    await refreshCatalog();
    renderCurrentView();
    const organizer = app.querySelector(`.catalog-organizer[data-type="${type}"]`);
    const renamedForm = [...(organizer?.querySelectorAll('.catalog-rename-group') || [])]
      .find((candidate) => candidate.dataset.group === newGroup);
    if (renamedForm) renamedForm.querySelector('.upload-status').textContent = 'フォルダ名を変更しました';
  } catch (error) {
    if (status.isConnected) status.textContent = `変更失敗: ${error.message}`;
    if (button.isConnected) button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

let stageSwitchPlan = null;

let stageVideoRequest = 0;

function dressStageVideo(char, dressId) {
  const versions = generatedVersions(char, dressId);
  const preferredFile = char?.stageVideo?.[dressId];
  let latest = null;
  for (const version of versions) {
    for (const video of state.videoList[version.file] || []) {
      if (!video?.url) continue;
      if (preferredFile && video.file === preferredFile) return { video, selected: true };
      if (!latest || String(video.createdAt || '') > String(latest.createdAt || '')) latest = video;
    }
  }
  return { video: latest, selected: false };
}

function latestDressVideo(char, dressId) {
  return dressStageVideo(char, dressId).video;
}

function clearStageVideo(stage = document.getElementById('stage')) {
  stage?.querySelector('video.stage-video-preview')?.remove();
  stage?.classList.remove('has-video-preview');
}

function showStageVideo(url) {
  const stage = document.getElementById('stage');
  if (!stage || !url) {
    clearStageVideo(stage);
    return;
  }
  let video = stage.querySelector('video.stage-video-preview');
  if (video?.dataset.src === url) {
    stage.classList.add('has-video-preview');
    if (video.paused) video.play().catch(() => {});
    return;
  }
  if (!video) {
    video = document.createElement('video');
    video.className = 'stage-video-preview';
    video.muted = true;
    video.defaultMuted = true;
    video.loop = true;
    video.autoplay = true;
    video.playsInline = true;
    video.controls = false;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', '最新の動画プレビュー');
    stage.append(video);
  }
  video.volume = 0;
  video.dataset.src = url;
  video.onerror = () => {
    if (video.dataset.src === url) clearStageVideo();
  };
  video.src = url;
  stage.classList.add('has-video-preview');
  video.play().catch(() => {});
}

function readNetworkConnection() {
  return navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
}

// ブラウザの Network Information。取れない環境（iOS Safari など）は判定できないので再生する。
// 動画は画像切替より重いので、省データ・2G・3G、または実測が 1.5Mbps 未満なら自動再生しない。
function videoPreviewAllowed(connection = readNetworkConnection()) {
  if (!connection) return true;
  if (connection.saveData) return false;
  const type = connection.effectiveType;
  if (type === 'slow-2g' || type === '2g' || type === '3g') return false;
  const downlink = Number(connection.downlink);
  if (Number.isFinite(downlink) && downlink > 0 && downlink < 1.5) return false;
  return true;
}

function syncStageVideoPreview(char, dressId) {
  const request = ++stageVideoRequest;
  if (!char || !dressId || !videoPreviewAllowed()) {
    clearStageVideo();
    return;
  }
  const versions = generatedVersions(char, dressId);
  const pending = versions.filter((version) => {
    const known = state.videoSummary[version.file] || 0;
    const loaded = state.videoList[version.file];
    return known > 0 && !loaded;
  });
  const apply = () => {
    if (request !== stageVideoRequest || state.currentCharacter !== char.id || state.selectedDress !== dressId) return;
    const latest = latestDressVideo(char, dressId);
    if (!latest?.url) clearStageVideo();
    else showStageVideo(latest.url);
  };
  if (!pending.length) {
    apply();
    return;
  }
  void Promise.all(pending.map((version) => refreshVideoList(char.id, version.file))).then(apply);
}

function onVideoPreviewConnectionChange() {
  const char = findCharacter(state.currentCharacter);
  if (char && state.selectedDress) syncStageVideoPreview(char, state.selectedDress);
  else if (!videoPreviewAllowed()) clearStageVideo();
}

readNetworkConnection()?.addEventListener?.('change', onVideoPreviewConnectionChange);

function abortStageImageTransition() {
  if (stageSwitchPlan) {
    stageSwitchPlan.cancel();
    stageSwitchPlan = null;
  }
  state.stageImageRequest += 1;
  state.stageTransitionSrc = null;
  document.querySelectorAll('#stage img.stage-image-overlay').forEach((image) => image.remove());
}

function transitionStageImage(src, alt, options = {}) {
  const sameUrl = (a, b) => (window.ImageSwitch ? window.ImageSwitch.sameResourceUrl(a, b) : a === b);
  if (sameUrl(state.stageTransitionSrc, src)) return;
  if (stageSwitchPlan) {
    stageSwitchPlan.cancel();
    stageSwitchPlan = null;
  }
  const request = ++state.stageImageRequest;
  state.stageTransitionSrc = src;
  document.querySelectorAll('#stage img.stage-image-overlay').forEach((image) => image.remove());

  const stage = document.getElementById('stage');
  if (!stage) {
    state.stageTransitionSrc = null;
    return;
  }

  const next = document.createElement('img');
  next.alt = alt;
  next.draggable = false;
  next.className = 'stage-image-overlay';
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const durationMs = reduceMotion ? 0 : (options.durationMs ?? 1000);
  next.style.transitionDuration = `${durationMs}ms`;
  stage.append(next);

  const isCurrent = () => request === state.stageImageRequest && sameUrl(state.stageTransitionSrc, src);

  const finishTransition = () => {
    if (!isCurrent()) return;
    stage.querySelectorAll('img').forEach((image) => {
      if (image !== next && !image.closest('.stage-outfit-nav')) image.remove();
    });
    next.classList.remove('stage-image-overlay', 'stage-image-visible', 'stage-image-progressive');
    next.style.transitionDuration = '';
    state.stageDisplayedSrc = src;
    state.stageTransitionSrc = null;
    stageSwitchPlan = null;
  };

  const startFade = () => {
    if (!isCurrent() || !next.isConnected) return;
    next.addEventListener('transitionend', (event) => {
      if (event.propertyName === 'opacity') finishTransition();
    }, { once: true });
    requestAnimationFrame(() => {
      if (!isCurrent()) return;
      requestAnimationFrame(() => {
        if (isCurrent()) next.classList.add('stage-image-visible');
      });
    });
    window.setTimeout(finishTransition, durationMs + 100);
  };

  // /display/ の WebP は非プログレッシブなので、ここでの重ね表示は上から徐々に描くためではなく、
  // 遅い回線で読み込み完了まで古い画像を残すため。
  const startProgressive = () => {
    if (!isCurrent() || !next.isConnected) return;
    next.style.transitionDuration = '0s';
    next.classList.add('stage-image-progressive');
  };

  const failOverlay = () => {
    if (request !== state.stageImageRequest) return;
    next.remove();
    state.stageTransitionSrc = null;
    stageSwitchPlan = null;
    setStatus('画像を読み込めませんでした');
  };

  const beginImageLoad = (onReady, onError) => {
    next.src = src;
    if (next.complete && next.naturalWidth) onReady();
    else if (next.complete) onError();
  };

  if (window.ImageSwitch && window.ImageSwitch.createStageSwitchPlan) {
    stageSwitchPlan = window.ImageSwitch.createStageSwitchPlan({
      alreadyReady: false,
      onFade: startFade,
      onProgressive: startProgressive,
      onLoadedWhileProgressive: finishTransition,
      onError: failOverlay,
    });
    const onReady = () => { if (stageSwitchPlan) stageSwitchPlan.notifyReady(); };
    const onError = () => { if (stageSwitchPlan) stageSwitchPlan.notifyError(); };
    window.ImageSwitch.whenImageReady(next, onReady, onError);
    beginImageLoad(onReady, onError);
  } else {
    const waitMs = (window.ImageSwitch && window.ImageSwitch.STAGE_PROGRESSIVE_WAIT_MS) || 1000;
    const timer = window.setTimeout(() => {
      if (isCurrent()) startProgressive();
    }, waitMs);
    const ready = () => {
      window.clearTimeout(timer);
      if (!isCurrent()) return;
      if (next.classList.contains('stage-image-progressive')) finishTransition();
      else startFade();
    };
    const fail = () => {
      window.clearTimeout(timer);
      failOverlay();
    };
    next.onload = ready;
    next.onerror = fail;
    beginImageLoad(ready, fail);
  }
}


const STAGE_BROWSE_TRANSITION_MS = 280;
let stageOutfitSwipeBound = null;
let stageOutfitTracker = null;

function preloadGeneratedNeighbors(char, list, currentId) {
  const index = list.findIndex((dress) => dress.id === currentId);
  const neighbors = index >= 0
    ? [list[index - 1], list[index + 1]]
    : [list[0], list[list.length - 1]];
  for (const dress of neighbors) {
    if (!dress) continue;
    const version = selectedVersion(char, dress.id);
    if (!version?.url) continue;
    const image = new Image();
    image.src = displayUrl(version.url);
  }
}

function bindStageOutfitSwipe(stage) {
  if (!stage || stageOutfitSwipeBound === stage) return;
  stageOutfitTracker?.reset();
  stageOutfitTracker = OutfitSwipe.createSwipeTracker({
    onSwipe: (delta) => { showAdjacentGeneratedDress(delta); },
  });
  stage.addEventListener('pointerdown', (event) => {
    if (event.target.closest('button, a, input, select, textarea, .stage-outfit-nav')) return;
    // 生成中でもフリックできる（切り替え先は生成済みの服だけ。showAdjacentGeneratedDress で判定）
    stageOutfitTracker.pointerdown(event);
    if (typeof stage.setPointerCapture === 'function' && event.pointerId != null) {
      try { stage.setPointerCapture(event.pointerId); } catch {
        // キャプチャできない環境でもポインタが要素内にあれば pointerup は届く
      }
    }
  });
  stage.addEventListener('pointermove', (event) => {
    const result = stageOutfitTracker?.pointermove(event);
    if (result?.prevent) event.preventDefault();
  }, { passive: false });
  stage.addEventListener('pointerup', (event) => {
    stageOutfitTracker?.pointerup(event);
  });
  stage.addEventListener('pointercancel', (event) => {
    stageOutfitTracker?.pointercancel(event);
  });
  stageOutfitSwipeBound = stage;
}

function updateStageOutfitNav(char, selectedDressId) {
  const stage = document.getElementById('stage');
  if (!stage) return;
  bindStageOutfitSwipe(stage);
  const { scopedDresses } = scopedDressesForCharacter();
  const list = generatedDressesInScope(char, scopedDresses);
  let nav = stage.querySelector('.stage-outfit-nav');
  if (!list.length) {
    nav?.remove();
    return;
  }
  if (!nav) {
    nav = document.createElement('div');
    nav.className = 'stage-outfit-nav';
    nav.innerHTML = `
      <button type="button" class="stage-outfit-prev" aria-label="前の生成済みの服">‹</button>
      <span class="stage-outfit-position" aria-live="polite"></span>
      <button type="button" class="stage-outfit-next" aria-label="次の生成済みの服">›</button>`;
    nav.querySelector('.stage-outfit-prev').addEventListener('click', () => {
      showAdjacentGeneratedDress(-1);
    });
    nav.querySelector('.stage-outfit-next').addEventListener('click', () => {
      showAdjacentGeneratedDress(1);
    });
    stage.append(nav);
  }
  // 生成中でも ‹ › は押せる。切り替え先がなければ（生成済みが 1 件でそれを表示中）無効
  const canBrowse = OutfitSwipe.canBrowseGenerated(list, selectedDressId);
  nav.querySelector('.stage-outfit-prev').hidden = list.length <= 1;
  nav.querySelector('.stage-outfit-next').hidden = list.length <= 1;
  nav.querySelector('.stage-outfit-prev').disabled = !canBrowse;
  nav.querySelector('.stage-outfit-next').disabled = !canBrowse;
  nav.querySelector('.stage-outfit-position').textContent = OutfitSwipe.positionLabel(list, selectedDressId);
  preloadGeneratedNeighbors(char, list, selectedDressId);
}

async function showAdjacentGeneratedDress(delta) {
  if (!state.currentCharacter) return;
  const char = findCharacter(state.currentCharacter);
  if (!char) return;
  const { scopedDresses } = scopedDressesForCharacter();
  const list = generatedDressesInScope(char, scopedDresses);
  const nextIndex = OutfitSwipe.adjacentGeneratedIndex(list, scopedDresses, state.selectedDress, delta);
  if (nextIndex < 0) return;
  const next = list[nextIndex];
  if (!next || next.id === state.selectedDress) return;
  state.stageTransitionMs = STAGE_BROWSE_TRANSITION_MS;
  state.scrollSelectedDressIntoView = true;
  await selectDress(next.id, { browse: true });
}

async function selectDress(dressId, options = {}) {
  const browse = options.browse === true;
  if (dressId === state.selectedDress) {
    if (browse) return;
    const char = findCharacter(state.currentCharacter);
    if (!generatedVersions(char, dressId).length) {
      // 生成中なら生成待ちに追加される（すでに待ち・生成中なら何もしない）
      await requestGeneration(char, dressId, { variantId: selectedDressVariant(dressId) });
    }
    return;
  }
  if (!browse && !await confirmPromptSaveBeforeLeaving()) {
    renderCharacterView();
    return;
  }
  if (dressId !== state.selectedDress) state.imageManagerOpen = false;
  state.selectedDress = dressId;
  const settings = promptSettingsForDress(dressId);
  if (settings.source === 'preset') {
    const preset = state.promptSettings.presets.find((item) => item.id === settings.presetId);
    if (preset) state.dressPrompt = preset.prompt;
  } else if (settings.source === 'saved' && settings.savedPrompt !== undefined) {
    state.dressPrompt = settings.savedPrompt;
  } else if (settings.source === 'last' && settings.lastPrompt !== undefined) {
    state.dressPrompt = settings.lastPrompt;
  } else if (settings.source === 'default') {
    state.dressPrompt = state.defaultPrompt;
  }
  syncCombinedPrompt();
  state.dressPromptBaseline = state.dressPrompt;
  const char = findCharacter(state.currentCharacter);
  if (generatedVersions(char, dressId).length) {
    renderCharacterView();
    return;
  }
  state.advancedOpen = true;
  renderCharacterView();
}

async function setPrimaryImage(file) {
  if (state.imageActionBusy) return;
  const character = state.currentCharacter;
  const dress = state.selectedDress;
  state.imageActionBusy = true;
  setStatus('第一選択を保存中…');
  renderCharacterView();
  try {
    await api('/api/generated-selection', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ character, dress, file }),
    });
    await refreshCatalog();
    delete state.selectedGenerated[dress];
    setStatus('第一選択を保存しました');
  } catch (error) {
    setStatus(`第一選択の保存失敗: ${error.message}`);
  } finally {
    state.imageActionBusy = false;
    renderCharacterView();
  }
}

async function setStageVideo(videoFile, sourceFile) {
  if (state.imageActionBusy || !videoFile || !sourceFile) return;
  const character = state.currentCharacter;
  const dress = state.selectedDress;
  if (!character || !dress) return;
  const clearing = findCharacter(character)?.stageVideo?.[dress] === videoFile;
  state.imageActionBusy = true;
  setStatus(clearing ? 'サムネ動画の選択を解除中…' : 'サムネ動画を保存中…');
  renderCharacterView();
  try {
    await api('/api/video-selection', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ character, dress, file: clearing ? null : videoFile, sourceFile }),
    });
    await refreshCatalog();
    setStatus(clearing ? 'サムネ動画の選択を解除しました（最新の動画を表示します）' : 'サムネに表示する動画を保存しました');
  } catch (error) {
    setStatus(`サムネ動画の保存失敗: ${error.message}`);
  } finally {
    state.imageActionBusy = false;
    renderCharacterView();
  }
}

async function showGenerationSettings(file) {
  const dialog = document.getElementById('generation-settings-dialog');
  if (!dialog) return;
  const characterPrompt = document.getElementById('generation-settings-character-prompt');
  const dressPrompt = document.getElementById('generation-settings-dress-prompt');
  const seed = document.getElementById('generation-settings-seed');
  const lora = document.getElementById('generation-settings-lora');
  const status = document.getElementById('generation-settings-status');
  const applyButton = document.getElementById('apply-generation-settings');
  state.generationSettings = null;
  characterPrompt.value = '';
  dressPrompt.value = '';
  seed.textContent = '読み込み中…';
  lora.textContent = '読み込み中…';
  status.textContent = '読み込み中…';
  applyButton.disabled = true;
  if (!dialog.open) dialog.showModal();

  const query = new URLSearchParams({
    character: state.currentCharacter,
    dress: state.selectedDress,
    file,
  });
  try {
    const settings = await api(`/api/generated-settings?${query}`);
    state.generationSettings = settings;
    characterPrompt.value = settings.characterPrompt ?? '';
    dressPrompt.value = settings.dressPrompt ?? settings.prompt ?? '';
    seed.textContent = settings.seed === null ? '記録なし' : String(settings.seed);
    lora.textContent = typeof settings.disableLora === 'boolean'
      ? settings.disableLora ? '使わない' : '使う'
      : '記録なし';
    const hasSettings = settings.prompt !== null || settings.characterPrompt !== null || settings.dressPrompt !== null || settings.seed !== null
      || typeof settings.disableLora === 'boolean';
    status.textContent = hasSettings ? '' : 'この画像の生成設定は保存されていません。';
    applyButton.disabled = !hasSettings;
  } catch (error) {
    seed.textContent = '取得できませんでした';
    lora.textContent = '取得できませんでした';
    status.textContent = `設定の取得失敗: ${error.message}`;
  }
}

function applyGenerationSettings() {
  const settings = state.generationSettings;
  if (!settings) return;
  if (typeof settings.characterPrompt === 'string' || typeof settings.dressPrompt === 'string') {
    state.characterPrompt = settings.characterPrompt ?? '';
    state.dressPrompt = settings.dressPrompt ?? '';
    state.characterPromptBaseline = state.characterPrompt;
    state.dressPromptBaseline = state.dressPrompt;
    syncCombinedPrompt();
  } else if (typeof settings.prompt === 'string') {
    state.characterPrompt = '';
    state.dressPrompt = settings.prompt;
    state.characterPromptBaseline = state.characterPrompt;
    state.dressPromptBaseline = state.dressPrompt;
    syncCombinedPrompt();
  }
  if (Number.isSafeInteger(settings.seed)) state.seed = settings.seed;
  if (typeof settings.disableLora === 'boolean') state.disableLora = settings.disableLora;
  state.advancedOpen = true;
  document.getElementById('generation-settings-dialog')?.close();
  renderCharacterView();
}

function randomSafeSeed() {
  const values = new Uint32Array(2);
  crypto.getRandomValues(values);
  return (values[0] & 0x1fffff) * 0x100000000 + values[1];
}

async function animateGeneratedImage(file) {
  const character = state.currentCharacter;
  const dress = state.selectedDress;
  if (!character || !dress || !file) return;
  const seconds = Number.isFinite(Number(state.videoSeconds)) ? Math.min(15, Math.max(1, Math.round(Number(state.videoSeconds)))) : 5;
  const rawVideoSeed = String(state.videoSeed).trim();
  const videoSeed = state.videoSeedRandom
    ? randomSafeSeed()
    : rawVideoSeed === '' ? undefined : Number(rawVideoSeed);
  if (videoSeed !== undefined && (!Number.isSafeInteger(videoSeed) || videoSeed < 0)) {
    setStatus('動画シードは0以上の整数を入力してください');
    return;
  }
  const parts = assembleVideoPrompt(state.videoParts)
    ? cloneVideoParts(state.videoParts)
    : cloneVideoParts(state.defaultVideoParts);
  setStatus(`動画生成を要求中…（${seconds}秒${state.videoLoop ? '・ループ' : ''}${videoSeed !== undefined ? `・シード${videoSeed}` : ''}）`);
  renderCharacterView();
  try {
    const res = await fetch('/api/animate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        character,
        dress,
        file,
        seconds,
        loop: state.videoLoop,
        ...(videoSeed !== undefined ? { seed: videoSeed } : {}),
        description: parts.description,
        soundscape: parts.soundscape,
        music: parts.music,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    const jobId = body.job?.id;
    if (body.status === 'duplicate') {
      setStatus('この画像の動画生成はすでに待機中/実行中です');
    } else {
      state.promptSettings.video ??= { source: 'default' };
      state.promptSettings.video.last = parts;
      state.promptSettings.video.lastPrompt = assembleVideoPrompt(parts) || state.defaultVideoPrompt;
      setStatus('動画生成を受け付けました（サーバー側キューに追加）');
    }
    await refreshAnimateJobs();
    renderCharacterView();
    // 完了待ちはバックグラウンドで行う（複数要求をキューできるようにする）
    void pollVideoJob(jobId, { character, dress, file }).catch((error) => {
      setStatus(`動画生成失敗: ${error.message}`);
      void refreshAnimateJobs().then(() => { if (state.currentCharacter === character) renderCharacterView(); });
    });
  } catch (error) {
    setStatus(`動画生成失敗: ${error.message}`);
    renderCharacterView();
  }
}

async function pollVideoJob(jobId, { character, dress, file }) {
  const started = Date.now();
  while (Date.now() - started < 30 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 3000));
    const res = await fetch('/api/animate-jobs');
    if (!res.ok) continue;
    const snap = await res.json();
    state.videoJobs = snap.jobs || [];
    const jobs = state.videoJobs;
    const job = jobs.find((j) => j.id === jobId) || jobs.find((j) => j.character === character && j.sourceFile === file && (j.status === 'queued' || j.status === 'running'));
    if (job) {
      if (job.status === 'running') setStatus('動画生成中…（ComfyUIで処理しています）');
      else if (job.status === 'queued') setStatus('動画生成待ち…');
      else if (job.status === 'completed') {
        const url = job.result?.url;
        setStatus(url ? `動画を生成しました: ${url}` : '動画を生成しました');
        try { await refreshVideoList(character, file); } catch {}
        try { await refreshVideoSummary(character); } catch {}
        if (state.currentCharacter === character) renderCharacterView();
        if (url) window.open(url, '_blank', 'noopener');
        return;
      } else if (job.status === 'failed') {
        try { await refreshVideoSummary(character); } catch {}
        if (state.currentCharacter === character) renderCharacterView();
        throw new Error(job.error?.message || '動画生成に失敗しました');
      }
    } else {
      // job が見当たらない場合でも動画一覧を確認
      try {
        await refreshVideoList(character, file);
        await refreshVideoSummary(character);
        const list = (state.videoList[file] || []);
        if (list.length) {
          setStatus('動画を生成しました');
          if (state.currentCharacter === character) renderCharacterView();
          return;
        }
      } catch {}
    }
    if (state.currentCharacter === character) {
      const statusEl = document.getElementById('status');
      if (statusEl) statusEl.textContent = state.status;
      // バッジ更新のため軽く再描画（入力中のフォーカスを壊さないよう image manager開時など限定）
      if (state.imageManagerOpen) renderCharacterView();
    }
  }
  throw new Error('動画生成がタイムアウトしました（30分）');
}

async function refreshVideoList(character, file) {
  const params = new URLSearchParams({ character, file });
  const res = await fetch(`/api/videos?${params.toString()}`);
  if (!res.ok) return;
  const body = await res.json();
  state.videoList[file] = body.videos || [];
}

async function refreshVideoSummary(character) {
  try {
    const params = new URLSearchParams({ character });
    const res = await fetch(`/api/videos-summary?${params.toString()}`);
    if (!res.ok) return;
    const body = await res.json();
    if (state.currentCharacter !== character) return;
    state.videoSummary = body.byFile || {};
  } catch {}
}

async function refreshAnimateJobs() {
  try {
    const res = await fetch('/api/animate-jobs');
    if (!res.ok) return;
    const body = await res.json();
    state.videoJobs = body.jobs || [];
  } catch {}
}

async function loadVideoStatusForCharacter() {
  const char = state.currentCharacter;
  if (!char) return;
  await Promise.all([refreshVideoSummary(char), refreshAnimateJobs()]);
}

function videoJobForFile(character, file) {
  const jobs = (state.videoJobs || []).filter((j) => j.character === character && j.sourceFile === file);
  const active = jobs.find((j) => j.status === 'running') || jobs.find((j) => j.status === 'queued');
  if (active) return active;
  return jobs.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] || null;
}

function dressHasVideo(char, dressId) {
  const versions = generatedVersions(char, dressId);
  return versions.some((v) => (state.videoSummary[v.file] || 0) > 0 || (state.videoList[v.file] || []).length > 0);
}

function videoTimeLabel(video, index) {
  const date = new Date(video.createdAt);
  const formatted = Number.isNaN(date.getTime()) ? '日時不明' : date.toLocaleString('ja-JP');
  return index === 0 ? `最新 — ${formatted}` : formatted;
}

function videoViewerHtml(file, vids, stageVideoFile) {
  if (!vids.length) return '';
  const selectedUrl = vids.some((video) => video.url === state.selectedVideo[file])
    ? state.selectedVideo[file]
    : vids[0].url;
  return `<div class="generated-video-viewer">
    <video controls preload="metadata" src="${esc(selectedUrl)}" data-video-player="${esc(file)}"></video>
    <div class="generated-video-list">
      ${vids.map((video, index) => `
        <button type="button" class="${video.url === selectedUrl ? 'active' : ''}" data-play-video="${esc(video.url)}" data-video-file="${esc(file)}">${esc(videoTimeLabel(video, index))}</button>
        <button type="button" data-stage-video="${esc(video.file)}" data-stage-source="${esc(file)}" aria-label="${video.file === stageVideoFile ? 'サムネ表示の選択を解除' : 'この動画をサムネに表示'}">${video.file === stageVideoFile ? 'サムネ解除' : 'サムネにする'}</button>
        <a class="button-link" href="${esc(video.url)}" target="_blank" rel="noopener">開く</a>`).join('')}
    </div>
  </div>`;
}

function playGeneratedVideo(file, url, button) {
  if (!file || !url) return;
  state.selectedVideo[file] = url;
  const player = document.querySelector(`[data-video-player="${String(file).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`);
  if (player) {
    player.src = url;
    player.play().catch(() => {});
  }
  button?.closest('.generated-video-list')?.querySelectorAll('[data-play-video]').forEach((item) => {
    item.classList.toggle('active', item === button);
  });
}

function dressVideoJobStatus(char, dressId) {
  const versions = generatedVersions(char, dressId);
  let hasQueued = false;
  for (const v of versions) {
    const j = videoJobForFile(char.id, v.file);
    if (j?.status === 'running') return 'running';
    if (j?.status === 'queued') hasQueued = true;
  }
  return hasQueued ? 'queued' : null;
}

async function loadVideoListsForCurrentSelection() {
  const char = findCharacter(state.currentCharacter);
  const sel = state.selectedDress;
  if (!char || !sel) return;
  const versions = generatedVersions(char, sel);
  for (const v of versions) {
    const knownCount = state.videoSummary[v.file] || 0;
    const loaded = state.videoList[v.file];
    // 未取得、件数不一致、または要約では動画ありなのに手元リストが空なら再取得
    if (loaded && loaded.length === knownCount) continue;
    if (loaded && knownCount === 0) continue;
    await refreshVideoList(char.id, v.file);
  }
  // ステージの動画プレビュー取得などで先に読み込み済みの場合も、描画済みの
  // 「動画一覧を読み込み中…」が残らないよう開いている間は必ず再描画する。
  // 再描画で自動取得が再発しないよう、その描画の間だけ自動取得を抑止する。
  if (state.imageManagerOpen && state.currentCharacter === char.id && state.selectedDress === sel) {
    state.videoListAutoLoadSuppressed = true;
    try {
      renderCharacterView();
    } finally {
      state.videoListAutoLoadSuppressed = false;
    }
  }
}

async function deleteGeneratedImage(file) {
  if (state.imageActionBusy) return;
  if (!window.confirm('この生成画像を削除します。この操作は取り消せません。よろしいですか？')) return;
  const character = state.currentCharacter;
  const dress = state.selectedDress;
  state.imageActionBusy = true;
  setStatus('画像を削除中…');
  renderCharacterView();
  try {
    await api('/api/generated-image', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ character, dress, file }),
    });
    await refreshCatalog();
    delete state.selectedGenerated[dress];
    setStatus('画像を削除しました');
  } catch (error) {
    setStatus(`画像の削除失敗: ${error.message}`);
  } finally {
    state.imageActionBusy = false;
    renderCharacterView();
  }
}

async function changeCharacterPromptSource(event) {
  if (!await confirmPromptSaveBeforeLeaving()) {
    renderCharacterView();
    return;
  }
  const characterId = state.currentCharacter;
  const previousPrompt = state.characterPrompt;
  const previousBaseline = state.characterPromptBaseline;
  const previousSettings = JSON.stringify(state.promptSettings);
  const settings = { ...promptSettingsForCharacter(characterId) };
  const value = event.target.value;
  if (value.startsWith('preset:')) {
    settings.source = 'preset';
    settings.presetId = value.slice('preset:'.length);
    const preset = state.promptSettings.presets.find((item) => item.id === settings.presetId);
    if (!preset) throw new Error('選択したプリセットが見つかりません');
    state.characterPrompt = preset.prompt;
  } else {
    settings.source = value;
    delete settings.presetId;
    if (value === 'saved' && settings.savedPrompt !== undefined) {
      state.characterPrompt = settings.savedPrompt;
    } else if (value === 'last' && settings.lastPrompt !== undefined) {
      state.characterPrompt = settings.lastPrompt;
    }
  }
  state.promptSettings.characters[characterId] = settings;
  try {
    await persistPromptSettings();
    state.characterPromptBaseline = state.characterPrompt;
    syncCombinedPrompt();
    renderCharacterView();
  } catch (error) {
    state.promptSettings = JSON.parse(previousSettings);
    state.characterPrompt = previousPrompt;
    state.characterPromptBaseline = previousBaseline;
    syncCombinedPrompt();
    setStatus(`設定保存失敗: ${error.message}`);
    renderCharacterView();
  }
}

async function changePromptSource(event) {
  if (!await confirmPromptSaveBeforeLeaving()) {
    renderCharacterView();
    return;
  }
  const dressId = state.selectedDress;
  const previousPrompt = state.dressPrompt;
  const previousBaseline = state.dressPromptBaseline;
  const previousSettings = JSON.stringify(state.promptSettings);
  const settings = { ...promptSettingsForDress(dressId) };
  const value = event.target.value;
  if (value.startsWith('preset:')) {
    settings.source = 'preset';
    settings.presetId = value.slice('preset:'.length);
    const preset = state.promptSettings.presets.find((item) => item.id === settings.presetId);
    if (!preset) throw new Error('選択したプリセットが見つかりません');
    state.dressPrompt = preset.prompt;
  } else {
    settings.source = value;
    delete settings.presetId;
    if (value === 'saved' && settings.savedPrompt !== undefined) {
      state.dressPrompt = settings.savedPrompt;
    } else if (value === 'last' && settings.lastPrompt !== undefined) {
      state.dressPrompt = settings.lastPrompt;
    } else if (value === 'default') {
      state.dressPrompt = state.defaultPrompt;
    }
  }
  state.promptSettings.clothes[dressId] = settings;
  try {
    await persistPromptSettings();
    state.dressPromptBaseline = state.dressPrompt;
    syncCombinedPrompt();
    renderCharacterView();
  } catch (error) {
    state.promptSettings = JSON.parse(previousSettings);
    state.dressPrompt = previousPrompt;
    state.dressPromptBaseline = previousBaseline;
    syncCombinedPrompt();
    setStatus(`設定保存失敗: ${error.message}`);
    renderCharacterView();
  }
}

function promptPresetUi(scope) {
  if (scope === 'character') {
    return {
      nameInputId: 'character-preset-name',
      saveButtonId: 'save-character-preset',
      prompt: () => state.characterPrompt,
      markSaved: () => { state.characterPromptBaseline = state.characterPrompt; },
      label: 'キャラ',
    };
  }
  if (scope === 'video') {
    return {
      nameInputId: 'video-preset-name',
      saveButtonId: 'save-video-preset',
      prompt: () => assembleVideoPrompt(state.videoParts),
      markSaved: () => { state.videoPartsBaseline = cloneVideoParts(state.videoParts); },
      label: '動画',
    };
  }
  return {
    nameInputId: 'preset-name',
    saveButtonId: 'save-preset',
    prompt: () => state.dressPrompt,
    markSaved: () => { state.dressPromptBaseline = state.dressPrompt; },
    label: '服',
  };
}

async function savePromptPreset(scope) {
  const ui = promptPresetUi(scope);
  const nameInput = document.getElementById(ui.nameInputId);
  const saveButton = document.getElementById(ui.saveButtonId);
  const name = nameInput.value.trim();
  if (!name) {
    setStatus('プリセット名を入力してください');
    return;
  }
  if (name.length > 100) {
    setStatus('プリセット名は100文字以内にしてください');
    return;
  }
  const previousSettings = JSON.stringify(state.promptSettings);
  saveButton.disabled = true;
  setStatus('プリセットを保存中…');
  try {
    const preset = scope === 'video'
      ? {
        id: createPresetId(),
        name,
        scope,
        prompt: assembleVideoPrompt(state.videoParts),
        ...cloneVideoParts(state.videoParts),
      }
      : {
        id: createPresetId(),
        name,
        prompt: ui.prompt(),
        scope,
      };
    state.promptSettings.presets.push(preset);
    await persistPromptSettings();
    ui.markSaved();
    setStatus(`プリセット「${name}」を保存しました。${ui.label}用の選択欄から選べます`);
    renderCharacterView();
  } catch (error) {
    state.promptSettings = JSON.parse(previousSettings);
    setStatus(`プリセット保存失敗: ${error.message}`);
  } finally {
    if (saveButton.isConnected) saveButton.disabled = false;
  }
}

async function updatePromptPreset(scope) {
  const ui = promptPresetUi(scope);
  const settings = scope === 'character'
    ? promptSettingsForCharacter(state.currentCharacter)
    : scope === 'video'
      ? (state.promptSettings.video || { source: 'default' })
      : promptSettingsForDress(state.selectedDress);
  const preset = state.promptSettings.presets.find((item) => item.id === settings.presetId && item.scope === scope);
  if (!preset) return;
  const previousPrompt = preset.prompt;
  const previousParts = cloneVideoParts(preset);
  if (scope === 'video') {
    Object.assign(preset, cloneVideoParts(state.videoParts), { prompt: assembleVideoPrompt(state.videoParts) });
  } else {
    preset.prompt = ui.prompt();
  }
  try {
    await persistPromptSettings();
    ui.markSaved();
    setStatus(`プリセット「${preset.name}」を更新しました`);
  } catch (error) {
    preset.prompt = previousPrompt;
    if (scope === 'video') Object.assign(preset, previousParts);
    setStatus(`プリセット更新失敗: ${error.message}`);
  }
}

async function deletePromptPreset(scope) {
  const ui = promptPresetUi(scope);
  const settings = scope === 'character'
    ? promptSettingsForCharacter(state.currentCharacter)
    : scope === 'video'
      ? (state.promptSettings.video || { source: 'default' })
      : promptSettingsForDress(state.selectedDress);
  const preset = state.promptSettings.presets.find((item) => item.id === settings.presetId && item.scope === scope);
  const fallback = scope === 'video' ? 'ワークフロー既定' : '共通の入力';
  if (!preset || !window.confirm(`プリセット「${preset.name}」を削除しますか？使用中の${ui.label}は${fallback}に切り替わります。`)) return;
  if (!await confirmPromptSaveBeforeLeaving()) return;

  const previousSettings = JSON.stringify(state.promptSettings);
  const previousVideoParts = cloneVideoParts(state.videoParts);
  const previousVideoBaseline = cloneVideoParts(state.videoPartsBaseline);
  state.promptSettings.presets = state.promptSettings.presets.filter((item) => item.id !== preset.id);
  for (const dressSettings of Object.values(state.promptSettings.clothes)) {
    if (dressSettings.presetId === preset.id) {
      dressSettings.source = 'shared';
      delete dressSettings.presetId;
    }
  }
  for (const characterSettings of Object.values(state.promptSettings.characters)) {
    if (characterSettings.presetId === preset.id) {
      characterSettings.source = 'shared';
      delete characterSettings.presetId;
    }
  }
  if (state.promptSettings.video?.source === 'preset' && state.promptSettings.video?.presetId === preset.id) {
    state.promptSettings.video.source = 'default';
    delete state.promptSettings.video.presetId;
    state.videoParts = cloneVideoParts(state.defaultVideoParts);
    state.videoPartsBaseline = cloneVideoParts(state.videoParts);
  }
  try {
    await persistPromptSettings();
    state.promptBaseline = state.prompt;
    renderCharacterView();
  } catch (error) {
    state.promptSettings = JSON.parse(previousSettings);
    state.videoParts = previousVideoParts;
    state.videoPartsBaseline = previousVideoBaseline;
    setStatus(`プリセット削除失敗: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// 生成キュー（サーバーが正本。ここは投影だけ）
// ---------------------------------------------------------------------------

// ee041ec で削除されたが参照が残っていた（ReferenceError で生成後の表示更新が
// 止まる原因）。元の定義に戻す。
function dressNameById(dressId) {
  return state.catalog?.clothes.find((d) => d.id === dressId)?.name || dressId;
}

// クリックからサーバーのキューへ入るまでの「要求中」表示の状態
// （public/generation-pending.js。サーバーの投影が届いた時点で引き継がれる）。
// 万一古いキャッシュで読めないときも、従来どおりの表示に落とす。
const GenerationPending = window.GenerationPending ?? {
  isPending: () => false,
  size: () => 0,
  mark: () => {},
  clear: () => {},
  reconcile: () => 0,
};

let serverGenerationJobs = [];
let serverGenerationCounts = { queued: 0, running: 0, pending: 0, totalActive: 0, recent: 0 };
let serverGenerationPaused = false;
let serverGenerationPauseReason = null;
let generationPollTimer = 0;
let generationPollInFlight = false;
let generationRefreshRequested = false;
let creatingGenerationJob = false;
const seenGenerationResults = new Set();

function generationSnapshot() {
  return {
    pending: serverGenerationCounts.queued,
    running: serverGenerationCounts.running,
    paused: serverGenerationPaused,
    pauseReason: serverGenerationPauseReason,
    total: serverGenerationCounts.totalActive,
  };
}

function queueStatusOf(characterId, dressId) {
  const job = serverGenerationJobs.find((item) => (
    (item.status === 'running' || item.status === 'queued')
    && item.character === characterId
    && item.dress === dressId
  ));
  if (job) return job.status === 'running' ? 'running' : 'queued';
  // 要求中: 生成ボタンを押してからサーバーのキューへ入るまでのつなぎ
  // （applyGenerationSnapshot の reconcile がサーバー投影へ引き継ぐ）
  if (GenerationPending.isPending(characterId, dressId)) return 'requesting';
  return null;
}

const QUEUE_BADGE_LABELS = { running: '生成中', queued: '生成待ち', requesting: '要求中' };

function queueBadgeHtml(status) {
  if (!status) return '';
  return `<span class="dress-state-badge" data-state="${status}">${QUEUE_BADGE_LABELS[status] ?? status}</span>`;
}

function queueInfoText(snapshot) {
  const requesting = GenerationPending.size();
  const waiting = !snapshot.total
    ? '生成待ち 0件'
    : snapshot.paused
      ? (snapshot.pauseReason === 'gpu_busy'
        ? `生成待ち ${snapshot.pending}件（GPU使用中により一時停止）`
        : `生成待ち ${snapshot.pending}件（一時停止中）`)
      : `生成待ち ${snapshot.pending}件`;
  return requesting ? `要求中 ${requesting}件・${waiting}` : waiting;
}

function queueControlsHtml() {
  const snapshot = generationSnapshot();
  const empty = !snapshot.total && !GenerationPending.size();
  return `<span id="queue-controls" class="queue-controls" ${empty ? 'data-empty' : ''}>
            <span id="queue-info" class="queue-info" role="status">${esc(queueInfoText(snapshot))}</span>
            <button id="queue-resume" type="button" ${snapshot.paused ? '' : 'disabled'}>キューを再開</button>
            <button id="queue-clear" type="button" ${snapshot.pending ? '' : 'disabled'}>キューを空にする</button>
          </span>`;
}

// ステージ上の重ね表示。生成中…／要求中…（生成ボタンを押してからサーバーの
// キューへ入るまで）。どちらも無いときは null を返して外す。
function syncStageSpinner(stage, characterId, dressId, running) {
  stage.classList.toggle('busy', running);
  const text = running
    ? '生成中…'
    : (characterId && dressId && GenerationPending.isPending(characterId, dressId) ? '要求中…' : null);
  const spinner = stage.querySelector('.spinner');
  if (!text) { spinner?.remove(); return; }
  if (spinner) {
    if (spinner.textContent !== text) spinner.textContent = text;
    return;
  }
  const spinnerEl = document.createElement('div');
  spinnerEl.className = 'spinner';
  spinnerEl.textContent = text;
  stage.append(spinnerEl);
}

function syncQueueUi(snapshot = generationSnapshot()) {
  const characterId = state.currentCharacter;
  if (characterId) {
    document.querySelectorAll('button.dress').forEach((button) => {
      const status = queueStatusOf(characterId, button.dataset.dress);
      const badge = button.querySelector('.dress-state-badge');
      if (!status) { badge?.remove(); return; }
      if (badge) {
        if (badge.dataset.state === status) return;
        badge.dataset.state = status;
        badge.textContent = QUEUE_BADGE_LABELS[status] ?? status;
        return;
      }
      button.insertAdjacentHTML('afterbegin', queueBadgeHtml(status));
    });
  }
  const controls = document.getElementById('queue-controls');
  if (controls) {
    if (snapshot.total || GenerationPending.size()) controls.removeAttribute('data-empty');
    else controls.setAttribute('data-empty', '');
    const info = document.getElementById('queue-info');
    if (info) info.textContent = queueInfoText(snapshot);
    const resume = document.getElementById('queue-resume');
    if (resume) resume.disabled = !snapshot.paused;
    const clear = document.getElementById('queue-clear');
    if (clear) clear.disabled = !snapshot.pending;
  }
  const stage = document.getElementById('stage');
  if (stage) {
    const runningHere = serverGenerationJobs.some((item) => (
      item.status === 'running'
      && item.character === state.currentCharacter
      && item.dress === state.selectedDress
    ));
    state.busy = runningHere;
    syncStageSpinner(stage, characterId, state.selectedDress, runningHere);
  }
}

function applyGenerationSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.jobs)) return;
  // サーバーのキューに入ったジョブは「要求中」の目印から引き継ぐ（投影が正本になる）
  GenerationPending.reconcile(snapshot.jobs);
  serverGenerationJobs = snapshot.jobs;
  serverGenerationCounts = snapshot.counts || serverGenerationCounts;
  serverGenerationPaused = Boolean(snapshot.paused);
  serverGenerationPauseReason = snapshot.pauseReason || null;
  let catalogChanged = false;
  try {
    for (const job of snapshot.jobs) {
      if ((job.status !== 'completed' && job.status !== 'failed' && job.status !== 'cancelled') || seenGenerationResults.has(job.id)) continue;
      seenGenerationResults.add(job.id);
      if (job.status !== 'completed' || !job.result?.file) {
        if (job.status === 'failed' && state.currentCharacter === job.character) {
          setStatus(`生成失敗（${dressNameById(job.dress)}）: ${job.error?.message || '不明なエラー'}`);
        }
        continue;
      }
      const char = findCharacter(job.character);
      if (!char) continue;
      const dressId = job.dress;
      if (!generatedVersions(char, dressId).some((version) => version.url === job.result.url)) {
        char.generated[dressId] = [
          { file: job.result.file, url: job.result.url, createdAt: job.result.createdAt },
          ...generatedVersions(char, dressId),
        ];
        catalogChanged = true;
      }
      if (state.currentCharacter === char.id) {
        state.selectedGenerated[dressId] = job.result.url;
        if (job.fromEditor && state.selectedDress === dressId) {
          state.dressPromptBaseline = state.dressPrompt;
          state.characterPromptBaseline = state.characterPrompt;
          state.promptBaseline = state.prompt;
        }
      }
      setStatus(`${dressNameById(dressId)}: 生成しました${job.result.mock ? '（mock）' : '（ComfyUI）'}`);
    }
  } finally {
    // ジョブの処理で例外が出ても投影（バッジ・スピナー）は合わせる
    syncQueueUi();
    if (catalogChanged && state.currentCharacter) renderCharacterView();
  }
}

async function refreshGenerationJobs() {
  if (generationPollInFlight) {
    // 実行中の更新要求は、ジョブ投入前に取ったスナップショットだと新ジョブが
    // 入らない。終わった直後にすぐに取り直す。
    generationRefreshRequested = true;
    return;
  }
  generationPollInFlight = true;
  try {
    const snapshot = await api('/api/generation-jobs');
    applyGenerationSnapshot(snapshot);
  } catch {
    // サーバー側キューが取れないときは直前の投影を残す
  } finally {
    generationPollInFlight = false;
    clearTimeout(generationPollTimer);
    if (generationRefreshRequested) {
      generationRefreshRequested = false;
      generationPollTimer = setTimeout(refreshGenerationJobs, 0);
    } else {
      generationPollTimer = setTimeout(refreshGenerationJobs, serverGenerationCounts.totalActive ? 2000 : 10000);
    }
  }
}

// 生成の POST が返ってこないまま「要求中」の目印と連打防止の旗が残り続けるのを
// 防ぐ。30 秒でabort する。サーバー側で投入済みだった場合は投影（reconcile）が
// 表示を引き継ぐ。
const GENERATION_REQUEST_TIMEOUT_MS = 30000;

async function createGenerationJob(payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GENERATION_REQUEST_TIMEOUT_MS);
  try {
    return await api('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function resumeGenerationQueue() {
  try {
    const snapshot = await api('/api/generation-queue/resume', { method: 'POST' });
    applyGenerationSnapshot(snapshot);
    setStatus('生成キューを再開しました');
  } catch (error) {
    setStatus(`キューを再開できませんでした: ${error.message}`);
  }
}

async function clearGenerationQueue() {
  try {
    const snapshot = await api('/api/generation-queue/clear', { method: 'POST' });
    const removed = snapshot.removed || 0;
    applyGenerationSnapshot(snapshot);
    setStatus(removed ? `生成待ち ${removed}件を取り消しました（生成中の1件は続きます）` : '取り消す生成待ちはありません');
  } catch (error) {
    setStatus(`キューを空にできませんでした: ${error.message}`);
  }
}

// 利用者の操作から呼ぶ。リクエストはサーバーのキューへ入れるだけで、完了は
// refreshGenerationJobs の投影で知る。生成に使う値（シード・プロンプト・LoRA）は、
// 押した時点のものをジョブに持たせる。
async function requestGeneration(char, dressId, { force = false, variantId = null, promptParts = null } = {}) {
  if (creatingGenerationJob) return;
  const generation = generationAvailability();
  if (generation.startable) {
    confirmStartComfyui();
    return;
  }
  if (!generation.available) {
    setStatus(generation.reason);
    return;
  }
  const seed = Number(state.seed);
  if (!Number.isSafeInteger(seed) || seed < 0) {
    setStatus('シードは0以上の整数を入力してください');
    return;
  }
  creatingGenerationJob = true;
  // 押した瞬間から「要求中」のバッジとステータスを出す。サーバーの投影が届くまで
  // （applyGenerationSnapshot の reconcile）この表示が続く。
  GenerationPending.mark(char.id, dressId);
  setStatus(`要求中: ${dressNameById(dressId)} をサーバーのキューへ送っています…`);
  syncQueueUi();
  try {
    const res = await createGenerationJob({
      character: char.id,
      dress: dressId,
      dressVariant: variantId || selectedDressVariant(dressId),
      prompt: combinePrompts(promptParts?.characterPrompt ?? state.characterPrompt, promptParts?.dressPrompt ?? state.dressPrompt),
      characterPrompt: promptParts?.characterPrompt ?? state.characterPrompt,
      dressPrompt: promptParts?.dressPrompt ?? state.dressPrompt,
      seed,
      force,
      disableLora: state.disableLora,
      fromEditor: !promptParts,
    });
    if (res.status === 'existing') {
      GenerationPending.clear(char.id, dressId);
      await refreshCatalog();
      if (state.currentCharacter === char.id) {
        state.selectedGenerated[dressId] = res.url;
        if (!promptParts && state.selectedDress === dressId) {
          state.dressPromptBaseline = state.dressPrompt;
          state.characterPromptBaseline = state.characterPrompt;
          state.promptBaseline = state.prompt;
        }
      }
      setStatus(`${dressNameById(dressId)}: 生成済みでした`);
      renderCurrentView();
    } else if (res.status === 'duplicate') {
      setStatus(`${dressNameById(dressId)} はすでに生成待ち（または生成中）です`);
    } else {
      setStatus(`${dressNameById(dressId)} を生成待ちに追加しました`);
    }
    await refreshGenerationJobs();
  } catch (error) {
    GenerationPending.clear(char.id, dressId);
    setStatus(error?.name === 'AbortError'
      ? `${dressNameById(dressId)} の要求がタイムアウトしました。キューの状態を確認して、もう一度押してください`
      : `生成待ちに追加できませんでした: ${error.message}`);
  } finally {
    creatingGenerationJob = false;
    syncQueueUi();
  }
}

// 未生成の服を、画面の順にサーバーのキューへ入れる（すでに待ち・生成中のものは入れない）
async function generateAll() {
  const char = findCharacter(state.currentCharacter);
  if (!char || creatingGenerationJob) return;
  const missing = state.catalog.clothes.filter((d) => !generatedVersions(char, d.id).length);
  if (generationAvailability().startable) {
    confirmStartComfyui();
    return;
  }
  const seed = Number(state.seed);
  if (!Number.isSafeInteger(seed) || seed < 0) {
    setStatus('シードは0以上の整数を入力してください');
    return;
  }
  creatingGenerationJob = true;
  let added = 0;
  let duplicates = 0;
  let existing = 0;
  let failed = 0;
  try {
    for (const [index, dress] of missing.entries()) {
      // 送っている間も「要求中」のバッジを出し続ける（投影への引き継ぎは reconcile）
      GenerationPending.mark(char.id, dress.id);
      setStatus(`要求中: ${dress.name} をサーバーのキューへ送っています… (${index + 1}/${missing.length})`);
      syncQueueUi();
      try {
        const res = await createGenerationJob({
          character: char.id,
          dress: dress.id,
          dressVariant: dress.variants?.[0]?.id || dress.id,
          prompt: combinePrompts(state.characterPrompt, promptForSettings(promptSettingsForDress(dress.id), state.dressPrompt)),
          characterPrompt: state.characterPrompt,
          dressPrompt: promptForSettings(promptSettingsForDress(dress.id), state.dressPrompt),
          seed,
          force: false,
          disableLora: state.disableLora,
          fromEditor: false,
        });
        if (res.status === 'duplicate') duplicates += 1;
        else if (res.status === 'existing') {
          existing += 1;
          GenerationPending.clear(char.id, dress.id);
        } else added += 1;
      } catch {
        failed += 1;
        GenerationPending.clear(char.id, dress.id);
      }
    }
  } finally {
    creatingGenerationJob = false;
    syncQueueUi();
  }
  await refreshGenerationJobs();
  const bits = [];
  if (added) bits.push(`${added}件を生成待ちに追加`);
  if (duplicates) bits.push(`${duplicates}件はすでに待ち・生成中`);
  if (existing) bits.push(`${existing}件は生成済みでした`);
  if (failed) bits.push(`${failed}件は追加できませんでした`);
  setStatus(bits.join('、') || '追加する未生成の服はありません');
}

function setStatus(msg) {
  state.status = msg;
  const el = document.getElementById('status');
  if (el) el.textContent = msg;
  const imageManagerStatus = document.getElementById('image-manager-status');
  if (imageManagerStatus) imageManagerStatus.textContent = msg;
}

function readImageAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (/\.(heic|heif)$/i.test(file.name)) {
        const mimeType = /\.heif$/i.test(file.name) ? 'image/heif' : 'image/heic';
        resolve(String(reader.result).replace(/^data:[^;]+;/, `data:${mimeType};`));
        return;
      }
      resolve(reader.result);
    };
    reader.onerror = () => reject(new Error('画像を読み込めませんでした'));
    reader.readAsDataURL(file);
  });
}

function uploadFileAlias(file) {
  return file.name.replace(/\.[^.]+$/, '').trim().slice(0, 100);
}

async function uploadImage(event) {
  event.preventDefault();
  if (state.uploading) return;

  const form = event.currentTarget;
  const type = form.dataset.type;
  const files = Array.from(form.elements.image.files);
  if (!files.length) return;

  const buttons = Array.from(app.querySelectorAll('.upload-form button[type="submit"]'));
  state.uploading = true;
  buttons.forEach((button) => { button.disabled = true; });
  const failures = [];
  let uploaded = 0;
  const uploadedIds = [];

  try {
    for (const [index, file] of files.entries()) {
      if (file.size > 8 * 1024 * 1024) {
        failures.push(`${file.name}: 画像は8 MB以下にしてください`);
        continue;
      }

      const currentStatus = form.querySelector('.upload-status');
      if (currentStatus) currentStatus.textContent = `追加中… (${index + 1}/${files.length}) ${file.name}`;
      try {
        const image = await readImageAsDataUrl(file);
        const result = await api('/api/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type, alias: uploadFileAlias(file), image }),
        });
        uploaded += 1;
        uploadedIds.push(result.id);
      } catch (error) {
        failures.push(`${file.name}: ${error.message}`);
      }
    }

    let refreshError = null;
    if (uploaded) {
      try {
        await refreshCatalog();
        route();
      } catch (error) {
        refreshError = error;
      }
    }

    const summary = [`${uploaded}枚追加しました${uploadedIds.length ? `（${uploadedIds.join('、')}）` : ''}。`, ...failures, ...(refreshError ? [`一覧の更新に失敗しました: ${refreshError.message}`] : [])]
      .filter(Boolean)
      .join('\n');
    const result = app.querySelector(`.upload-form[data-type="${type}"] .upload-status`);
    if (result) result.textContent = summary;
  } finally {
    state.uploading = false;
    buttons.forEach((button) => {
      if (button.isConnected) button.disabled = false;
    });
  }
}

async function renameCatalogItem(event) {
  if (event.type === 'contextmenu') event.preventDefault();
  const form = event.currentTarget.matches('.catalog-edit-form')
    ? event.currentTarget
    : event.currentTarget.closest('.catalog-edit-form');
  if (!form) return;
  const items = form.dataset.type === 'character' ? state.catalog.characters : state.catalog.clothingImages;
  const currentItem = items.find((item) => item.id === form.dataset.id);
  if (!currentItem) return;
  const alias = window.prompt('表示名を入力してください', currentItem.name);
  if (alias === null) return;
  if (alias.length > 100) {
    form.querySelector('.upload-status').textContent = '名前は100文字以内にしてください';
    return;
  }
  const button = form.querySelector('[data-rename-catalog-item]');
  const status = form.querySelector('.upload-status');
  button.disabled = true;
  status.textContent = '保存中…';
  try {
    await api('/api/catalog-item', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: form.dataset.type,
        id: form.dataset.id,
        alias,
        group: currentItem?.group || '',
      }),
    });
    await refreshCatalog();
    renderCurrentView();
    const savedForm = [...app.querySelectorAll('.catalog-edit-form')]
      .find((item) => item.dataset.type === form.dataset.type && item.dataset.id === form.dataset.id);
    if (savedForm) {
      savedForm.querySelector('.upload-status').textContent = '名前を保存しました';
    }
  } catch (error) {
    if (status.isConnected) status.textContent = `名前の保存失敗: ${error.message}`;
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

async function createCatalogGroup(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const status = form.querySelector('.upload-status');
  button.disabled = true;
  status.textContent = '作成中…';
  try {
    const created = await api('/api/catalog-group', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: form.dataset.type, group: form.elements.group.value }),
    });
    state.organizerFolders[form.dataset.type] = created.group;
    await refreshCatalog();
    renderCurrentView();
    const organizer = app.querySelector(`.catalog-organizer[data-type="${form.dataset.type}"]`);
    const groupForm = organizer?.querySelector('.catalog-group-form');
    if (groupForm) {
      groupForm.querySelector('.upload-status').textContent = 'フォルダを作成しました。アイテムをドラッグして入れてください。';
      groupForm.elements.group.value = '';
    }
  } catch (error) {
    if (status.isConnected) status.textContent = `作成失敗: ${error.message}`;
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// routing
// ---------------------------------------------------------------------------

function parseRoute(hash = location.hash) {
  const characterMatch = hash.match(/^#\/char\/([A-Za-z0-9_-]+)/);
  const pageMatch = hash.match(/^#\/(clothes|editor|upload)(?:\/(character|clothes))?(?:\/|$)/);
  const page = pageMatch ? pageMatch[1] : 'home';
  return {
    currentCharacter: characterMatch ? characterMatch[1] : null,
    page,
    editorSection: page === 'editor' && pageMatch?.[2] === 'clothes' ? 'clothes' : 'character',
  };
}

function needsPromptSettings(hash = location.hash) {
  return Boolean(parseRoute(hash).currentCharacter);
}

function applyServerConfig(config) {
  state.defaultPrompt = config.prompt;
  state.defaultVideoPrompt = config.videoPrompt || '';
  state.defaultVideoParts = config.videoPromptParts
    ? cloneVideoParts(config.videoPromptParts)
    : splitVideoPrompt(config.videoPrompt || '');
  if (!Number.isFinite(Number(state.videoSeconds)) || state.videoSeconds <= 0) {
    state.videoSeconds = Number(config.videoSeconds) || 5;
  } else if (config.videoSeconds && state.videoSeconds === 5) {
    state.videoSeconds = Number(config.videoSeconds) || 5;
  }
  state.characterPrompt = '';
  state.characterPromptBaseline = '';
  state.dressPrompt = state.defaultPrompt;
  state.dressPromptBaseline = state.defaultPrompt;
  state.prompt = state.defaultPrompt;
  state.promptBaseline = state.defaultPrompt;
  state.videoParts = cloneVideoParts(state.defaultVideoParts);
  state.videoPartsBaseline = cloneVideoParts(state.defaultVideoParts);
  state.seed = config.seed ?? 0;
}

function shellHeading(route) {
  if (route.currentCharacter) return 'キャラを表示';
  if (route.page === 'clothes') return '登録済みの服を一覧表示';
  if (route.page === 'editor') {
    const typeName = route.editorSection === 'clothes' ? '服' : 'キャラ';
    return `${typeName}の表示名・フォルダを編集`;
  }
  if (route.page === 'upload') return 'キャラ・服を追加';
  return 'キャラを選ぶ';
}

function shellNavKey(route) {
  if (route.currentCharacter) return 'home';
  if (route.page === 'editor') return `editor-${route.editorSection}`;
  return route.page === 'home' ? 'home' : route.page;
}

function renderShell() {
  const route = parseRoute();
  app.className = route.currentCharacter
    ? 'character-page app-shell'
    : route.page === 'home'
      ? 'home-page app-shell'
      : 'catalog-page app-shell';
  const heading = shellHeading(route);
  const status = '<p class="app-shell-status" role="status">読み込み中…</p>';
  if (route.currentCharacter) {
    app.innerHTML = `
      <div class="character-toolbar">
        <a href="#/">← キャラ一覧</a>
        <h2>${esc(heading)}</h2>
      </div>
      ${status}
      <div class="app-shell-stage" aria-hidden="true"></div>`;
  } else {
    const useClothesGrid = route.page === 'clothes';
    const placeholders = (route.page === 'home' || useClothesGrid)
      ? `<div class="character-list-toolbar app-shell-toolbar" aria-hidden="true">
          <span class="app-shell-chip"></span>
          <span class="app-shell-chip"></span>
          <span class="character-list-toolbar-end"><span class="app-shell-chip"></span></span>
        </div>
        <div class="${useClothesGrid ? 'grid small app-shell-grid' : 'character-grid is-contain app-shell-grid'}">${
          Array.from({ length: 8 }, () => (
            `<div class="${useClothesGrid ? 'card small app-shell-card' : 'character-card card app-shell-card'}" aria-hidden="true"><div class="app-shell-media"></div><div class="meta app-shell-line"></div></div>`
          )).join('')
        }</div>`
      : '';
    app.innerHTML = `
      ${renderPageNav(shellNavKey(route))}
      <h2>${heading}</h2>
      ${status}
      ${placeholders}`;
  }
  app.setAttribute('aria-busy', 'true');
}

function route() {
  const pending = parseRoute();
  if (!state.catalog || (pending.currentCharacter && !state.settingsReady)) {
    renderShell();
    return;
  }
  app.removeAttribute('aria-busy');
  teardownCharacterList();
  const m = location.hash.match(/^#\/char\/([A-Za-z0-9_-]+)/);
  const pageMatch = location.hash.match(/^#\/(clothes|editor|upload)(?:\/(character|clothes))?(?:\/|$)/);
  const prevChar = state.currentCharacter;
  state.currentCharacter = m ? m[1] : null;
  if (state.currentCharacter !== prevChar) {
    state.videoList = {};
    state.videoSummary = {};
    state.videoJobs = [];
    state.selectedVideo = {};
  }
  state.routeHash = location.hash;
  state.page = pageMatch ? pageMatch[1] : 'home';
  // #/editor は旧URLそのままでもキャラ編集ページとして扱う
  if (state.page === 'editor') state.editorSection = pageMatch[2] === 'clothes' ? 'clothes' : 'character';
  if (state.currentCharacter) {
    const characterSettings = promptSettingsForCharacter(state.currentCharacter);
    if (characterSettings.source === 'preset') {
      const preset = state.promptSettings.presets.find((item) => item.id === characterSettings.presetId);
      if (preset) state.characterPrompt = preset.prompt;
    } else if (characterSettings.source === 'saved' && characterSettings.savedPrompt !== undefined) {
      state.characterPrompt = characterSettings.savedPrompt;
    } else if (characterSettings.source === 'last' && characterSettings.lastPrompt !== undefined) {
      state.characterPrompt = characterSettings.lastPrompt;
    }
    state.characterPromptBaseline = state.characterPrompt;
    if (state.selectedDress) {
      const dressSettings = promptSettingsForDress(state.selectedDress);
      if (dressSettings.source === 'preset') {
        const preset = state.promptSettings.presets.find((item) => item.id === dressSettings.presetId);
        if (preset) state.dressPrompt = preset.prompt;
      } else if (dressSettings.source === 'saved' && dressSettings.savedPrompt !== undefined) {
        state.dressPrompt = dressSettings.savedPrompt;
      } else if (dressSettings.source === 'last' && dressSettings.lastPrompt !== undefined) {
        state.dressPrompt = dressSettings.lastPrompt;
      } else if (dressSettings.source === 'default') {
        state.dressPrompt = state.defaultPrompt;
      }
      state.dressPromptBaseline = state.dressPrompt;
    }
    syncCombinedPrompt();
    applyVideoPromptFromSettings();
    renderCharacterView();
    void loadVideoStatusForCharacter().then(() => {
      if (state.currentCharacter && state.page !== 'upload') renderCharacterView();
    });
  } else renderCurrentView();
}

function renderCurrentView() {
  if (state.currentCharacter) renderCharacterView();
  else if (state.page === 'clothes') renderClothesPage();
  else if (state.page === 'editor') renderCatalogEditorPage(state.editorSection);
  else if (state.page === 'upload') renderUploadPage();
  else renderCharacterList();
}

// ---------------------------------------------------------------------------
// server status (アクセス時と画面遷移時のみ確認。定期チェックはしない)
// ---------------------------------------------------------------------------

let serverStatusRequestId = 0;
let wakeInFlight = false;

async function refreshServerStatus({ silent = false } = {}) {
  const el = document.getElementById('server-status');
  if (!el) return;
  if (wakeInFlight) return;
  const wakeButton = document.getElementById('wake-button');
  const requestId = ++serverStatusRequestId;
  if (wakeButton) wakeButton.hidden = true;
  if (!silent) {
    el.dataset.state = 'checking';
    el.textContent = '確認中…';
  }
  hideStartEta();
  let status;
  try {
    const res = await fetch('/api/server-status', { cache: 'no-store' });
    status = res.ok ? await res.json() : null;
  } catch {
    status = null;
  }
  if (requestId !== serverStatusRequestId) return;
  lastServerStatus = status;
  if (status?.generationJobs) applyGenerationSnapshot(status.generationJobs);
  updateSleepEstimate(status);
  // 同じ確認結果を服フィルタと生成ボタンにも使う（画面遷移ごとの追加リクエストはしない）
  if (status) {
    setComfyuiStatus(status.mock || status.comfyui ? 'ready' : status.starting ? 'starting' : 'down', {
      mock: status.mock === true,
      startAvailable: status.startAvailable === true,
      autoStart: status.autoStart === true,
    });
  }
  // 起動ボタン: COMFYUI_START_TASK があれば WOL も含めた「ComfyUI を起動」、なければ PC 停止中だけ WOL の「起動」
  const startable = status && !status.mock && !status.comfyui && !status.starting && status.startAvailable
    && (status.server || status.wakeAvailable);
  if (wakeButton && startable) {
    wakeButton.hidden = false;
    wakeButton.disabled = false;
    wakeButton.textContent = 'ComfyUI を起動';
  }
  if (!status) {
    markComfyuiStatusUnconfirmed();
    el.dataset.state = 'down';
    el.textContent = '状態を取得できません';
    el.title = 'kisekae3 サーバーに接続できませんでした';
  } else if (status.mock) {
    el.dataset.state = 'ok';
    el.textContent = 'モック生成';
    el.title = 'GENERATOR=mock で動作中';
  } else if (status.comfyui) {
    el.dataset.state = 'ok';
    el.textContent = 'ComfyUI 稼働中';
    el.title = `${status.host}: PC 起動中 / ComfyUI 応答あり`;
  } else if (status.starting) {
    showEnsureProgress(status.ensure);
  } else if (status.server) {
    el.dataset.state = 'comfyui-down';
    el.textContent = 'ComfyUI 停止中';
    el.title = `${status.host}: PC は起動中ですが ComfyUI が応答しません`;
  } else {
    el.dataset.state = 'down';
    el.textContent = 'PC 停止中';
    el.title = `${status.host}: PC が応答しません（スリープ中の可能性）`;
    if (wakeButton && status.wakeAvailable && !status.startAvailable) {
      wakeButton.hidden = false;
      wakeButton.disabled = false;
      wakeButton.textContent = '起動';
    }
  }
}

async function wakeServer() {
  const wakeButton = document.getElementById('wake-button');
  const el = document.getElementById('server-status');
  if (!el) return;
  wakeInFlight = true;
  serverStatusRequestId++; // 送信中に届く古い状態レスポンスを破棄する
  wakeButton.disabled = true;
  wakeButton.textContent = '送信中…';
  try {
    const res = await fetch('/api/wake', { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    wakeButton.hidden = true;
    el.dataset.state = 'checking';
    el.textContent = '起動信号を送信しました';
    el.title = '起動まで少し待ってから、再読み込みか画面遷移で状態を再確認してください';
  } catch (e) {
    wakeButton.disabled = false;
    wakeButton.textContent = '起動';
    alert(`起動信号を送れませんでした: ${e.message}`);
  }
  wakeInFlight = false;
}

// ---------------------------------------------------------------------------
// ComfyUI のオンデマンド起動（COMFYUI_START_TASK 設定時）
// 状態確認はアクセス時と画面遷移時だけだが、このタブで起動を始めたときだけ、
// 終わるまで 5 秒ごとに進み具合（GET /api/comfyui/ensure）を確認する。
// ---------------------------------------------------------------------------

const ENSURE_POLL_INTERVAL_MS = 5000;
const ENSURE_POLL_MAX_FAILURES = 3; // 進み具合を続けてこの回数取得できなかったら確認をやめる
const ENSURE_PHASE_LABELS = {
  checking: '確認中',
  waking: 'PC を起動中',
  waiting_pc: 'PC の起動待ち',
  starting: 'ComfyUI を起動中',
  waiting_comfyui: 'ComfyUI の起動待ち',
};
let lastServerStatus = null;
let ensurePollTimer = 0;
let ensurePollFailures = 0;

function showEnsureProgress(ensure) {
  const el = document.getElementById('server-status');
  if (!el) return;
  el.dataset.state = 'starting';
  el.textContent = `ComfyUI 起動中…（${ENSURE_PHASE_LABELS[ensure?.phase] || '処理中'}）`;
  el.title = ensure?.message || 'ComfyUI を起動しています';
  updateStartEta(ensure);
}

// 起動までの予想（ヘッダー）。サーバーが決め打ちの値から数えた残り秒数を受け取り、次の確認まではこのタブで数える
let startEtaTimer = 0;
let startEtaAt = 0;

function startEtaElement() {
  let el = document.getElementById('comfyui-eta');
  if (!el) {
    el = document.createElement('span');
    el.id = 'comfyui-eta';
    el.className = 'comfyui-eta';
    el.hidden = true;
    el.title = '起動までの予想時間（決め打ちの目安）';
    document.getElementById('server-status')?.after(el);
  }
  return el;
}

function formatStartEta(sec) {
  if (sec < 120) return `あと約${Math.max(1, Math.ceil(sec / 5) * 5)}秒`;
  return `あと約${Math.round(sec / 60)}分`;
}

function startEtaText() {
  const remainingSec = Math.round((startEtaAt - Date.now()) / 1000);
  return remainingSec > 0 ? formatStartEta(remainingSec) : 'まもなく起動します';
}

function renderStartEta() {
  const el = startEtaElement();
  const overdue = startEtaAt <= Date.now();
  el.innerHTML = `<span aria-hidden="true">⏱</span>${overdue ? '' : '<span class="comfyui-eta-label">起動まで</span>'}${startEtaText()}`;
}

function updateStartEta(ensure) {
  clearInterval(startEtaTimer);
  startEtaTimer = 0;
  if (!ensure?.inProgress || typeof ensure.estimatedRemainingSec !== 'number') {
    hideStartEta();
    return;
  }
  startEtaAt = Date.now() + ensure.estimatedRemainingSec * 1000;
  startEtaElement().hidden = false;
  renderStartEta();
  startEtaTimer = setInterval(renderStartEta, 1000);
}

function hideStartEta() {
  clearInterval(startEtaTimer);
  startEtaTimer = 0;
  const el = document.getElementById('comfyui-eta');
  if (el) el.hidden = true;
}

function confirmStartComfyui() {
  if (!window.confirm('ComfyUI が応答していません。ComfyUI を起動しますか？\n（PC の起動やモデルの読み込みで数分かかることがあります）')) return;
  startComfyui();
}

async function startComfyui({ force = false } = {}) {
  const wakeButton = document.getElementById('wake-button');
  if (wakeButton) {
    wakeButton.disabled = true;
    wakeButton.textContent = '起動中…';
  }
  try {
    const res = await fetch('/api/comfyui/ensure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(force ? { force: true } : {}),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    serverStatusRequestId++; // 送信前に始まった状態確認の古い結果を捨てる
    if (wakeButton) wakeButton.hidden = true;
    handleEnsureProgress(body);
  } catch (e) {
    if (wakeButton) {
      wakeButton.disabled = false;
      wakeButton.textContent = 'ComfyUI を起動';
    }
    alert(`ComfyUI の起動を始められませんでした: ${e.message}`);
  }
}

function handleEnsureProgress(ensure) {
  clearTimeout(ensurePollTimer);
  ensurePollTimer = 0;
  if (ensure.inProgress) {
    setComfyuiStatus('starting');
    showEnsureProgress(ensure);
    const eta = typeof ensure.estimatedRemainingSec === 'number' ? `（${startEtaText()}）` : '';
    setStatus(`${ensure.message || 'ComfyUI を起動しています'}${eta}`);
    ensurePollTimer = setTimeout(pollEnsureProgress, ENSURE_POLL_INTERVAL_MS);
    return;
  }
  finishEnsure(ensure);
}

async function pollEnsureProgress() {
  let ensure;
  try {
    const res = await fetch('/api/comfyui/ensure', { cache: 'no-store' });
    ensure = res.ok ? await res.json() : null;
  } catch {
    ensure = null;
  }
  // 一時的に取得できなかったときは次の周期でもう一度確認する。続けて失敗したらやめる
  if (!ensure) {
    ensurePollFailures++;
    if (ensurePollFailures >= ENSURE_POLL_MAX_FAILURES) {
      ensurePollFailures = 0;
      ensurePollTimer = 0;
      setStatus('ComfyUI の起動状況を確認できなくなりました。しばらくしてから再読み込みしてください');
      refreshServerStatus();
      return;
    }
    ensurePollTimer = setTimeout(pollEnsureProgress, ENSURE_POLL_INTERVAL_MS);
    return;
  }
  ensurePollFailures = 0;
  handleEnsureProgress(ensure);
}

async function finishEnsure(ensure) {
  hideStartEta();
  if (ensure.phase === 'ready' || ensure.phase === 'already_running') {
    const warnings = ensure.warnings?.length ? `（注意: ${ensure.warnings.join(' / ')}）` : '';
    const done = ensure.phase === 'already_running' ? 'ComfyUI はすでに起動しています' : 'ComfyUI が起動しました';
    setStatus(`${done}。もう一度生成ボタンを押してください${warnings}`);
    await refreshServerStatus();
    return;
  }
  await refreshServerStatus();
  if (ensure.phase === 'blocked_vram') {
    if (window.confirm(`${ensure.message}\nそれでも ComfyUI を起動しますか？`)) startComfyui({ force: true });
    else setStatus(ensure.message);
    return;
  }
  setStatus(ensure.message || 'ComfyUI を起動できませんでした');
  alert(ensure.message || 'ComfyUI を起動できませんでした');
}

document.getElementById('wake-button')?.addEventListener('click', () => {
  if (lastServerStatus?.startAvailable) startComfyui();
  else wakeServer();
});

// ---------------------------------------------------------------------------
// スリープまでの目安（ヘッダー）。サーバーの統合スナップショットを正本にし、
// 30 秒ごとに取り直す。時刻は絶対時刻で持ち、表示だけをこのタブで数える。
// ---------------------------------------------------------------------------

const SLEEP_ESTIMATE_BASIS_LABELS = {
  comfyui_history: 'ComfyUI の最後の実行',
  generation: 'このアプリの最後の生成',
  start: 'ComfyUI の起動',
};
let sleepEstimateTimer = 0;
let sleepEstimateAt = 0;
let sleepEstimateIsMax = true;

function sleepEstimateElement() {
  let el = document.getElementById('sleep-estimate');
  if (!el) {
    el = document.createElement('span');
    el.id = 'sleep-estimate';
    el.className = 'sleep-estimate';
    el.hidden = true;
    document.getElementById('server-status')?.after(el);
  }
  return el;
}

function formatSleepRemaining(sec) {
  const minutes = Math.max(1, Math.round(sec / 60));
  if (minutes < 60) return `約${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `約${hours}時間${rest}分` : `約${hours}時間`;
}

function renderSleepEstimate() {
  const el = sleepEstimateElement();
  const remainingSec = Math.round((sleepEstimateAt - Date.now()) / 1000);
  el.innerHTML = remainingSec > 0
    ? `<span aria-hidden="true">💤</span><span class="sleep-estimate-label">スリープまで</span>${sleepEstimateIsMax ? '最大' : ''}${formatSleepRemaining(remainingSec)}`
    : '<span aria-hidden="true">💤</span>まもなくスリープ';
  if (remainingSec <= 0) {
    clearInterval(sleepEstimateTimer);
    sleepEstimateTimer = 0;
  }
}

function updateSleepEstimate(status) {
  clearInterval(sleepEstimateTimer);
  sleepEstimateTimer = 0;
  const el = sleepEstimateElement();
  const estimate = status?.sleepEstimate;
  const pc = status?.pcSleep;
  const generationActive = Boolean(
    estimate?.busy
    || (status?.generationJobs?.counts?.totalActive || 0) > 0
    || serverGenerationCounts.totalActive > 0
  );

  if (pc?.available && pc.sleepDisabled) {
    el.hidden = false;
    el.innerHTML = '<span aria-hidden="true">💤</span>スリープは無効';
    el.title = 'Windows のスリープ タイムアウトが 0（無効）です';
    return;
  }

  // サーバーが返す統合スナップショット（OS アイドル + 全保持の最も遅い方）を正本にする。
  // 旧 comfy-sleep の残り時間だけを使うと、GPU 使用権の保持と食い違う。
  const effectiveAt = pc?.available ? Date.parse(pc.sleepAt || '') : NaN;
  if (pc?.available && Number.isFinite(effectiveAt)) {
    el.hidden = false;
    sleepEstimateIsMax = false;
    sleepEstimateAt = effectiveAt;
    const bits = [];
    if (pc.idleStartBasis === 'resume' && pc.idleStartMinutes != null) bits.push(`復帰から約${pc.idleStartMinutes}分`);
    else if (pc.idleStartBasis === 'boot' && pc.idleStartMinutes != null) bits.push(`起動から約${pc.idleStartMinutes}分`);
    else if (pc.idleMinutes !== null && pc.idleMinutes !== undefined) bits.push(`最終入力から約${pc.idleMinutes}分`);
    if (pc.timeoutMinutes !== null && pc.timeoutMinutes !== undefined) bits.push(`設定${pc.timeoutMinutes}分`);
    const preventionLabels = (pc.preventions || []).map((item) => item.label || item.labelShort).filter(Boolean);
    if (preventionLabels.length) bits.push(`防止: ${preventionLabels.join(' / ')}`);
    else if (pc.remainingIdleSec === 0) bits.push('OS のアイドル時間はすでに経過');
    if (generationActive) bits.push('生成キューが動いています');
    el.title = `スリープまでの目安（統合）: ${bits.join(' / ')}。PC を直接操作すると延びます。他のアプリがスリープを止めているともっと遅くなります`;
    renderSleepEstimate();
    if (sleepEstimateAt > Date.now()) sleepEstimateTimer = setInterval(renderSleepEstimate, 30000);
    return;
  }

  // 統合スナップショットが取れないときだけ、生成中／履歴からの推定に落とす。
  if (generationActive) {
    el.hidden = false;
    el.innerHTML = '<span aria-hidden="true">💤</span>生成中はスリープしません';
    el.title = 'ComfyUI が生成中なので、スリープ防止タスクが動いていればスリープしません（推定）';
    return;
  }
  sleepEstimateIsMax = true;
  if (!estimate || !estimate.sleepAt) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  sleepEstimateAt = Date.now() + estimate.remainingSec * 1000;
  const basis = SLEEP_ESTIMATE_BASIS_LABELS[estimate.basis] || '最後の活動';
  const lastActivity = new Date(estimate.lastActivityAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  const earliestSec = estimate.earliestRemainingSec ?? estimate.remainingSec;
  const earliest = earliestSec > 0
    ? `早ければ ${new Date(Date.now() + earliestSec * 1000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })} ごろ（スリープ防止の保持が切れたとき）に眠ることがあります`
    : 'スリープ防止の保持はもう切れているので、それより早く眠ることもあります';
  el.title = `推定: ${basis}（${lastActivity}）から数えた最大の目安です。PC を操作していなければ、${earliest}。PC を直接操作していればもっと遅くなります`;
  renderSleepEstimate();
  if (sleepEstimateAt > Date.now()) sleepEstimateTimer = setInterval(renderSleepEstimate, 30000);
}

refreshServerStatus();
refreshGenerationJobs();
setInterval(() => {
  if (!document.hidden) refreshServerStatus({ silent: true });
}, 30000);

window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  if (!state.currentCharacter) return;
  if (OutfitSwipe.isTypingTarget(event.target)) return;
  if (document.querySelector('dialog[open]')) return;
  event.preventDefault();
  showAdjacentGeneratedDress(event.key === 'ArrowRight' ? 1 : -1);
});

window.addEventListener('hashchange', async () => {
  if (!await confirmPromptSaveBeforeLeaving()) {
    location.hash = state.routeHash;
    return;
  }
  refreshServerStatus();
  route();
});

window.addEventListener('beforeunload', (event) => {
  if (!isPromptDirty()) return;
  event.preventDefault();
  event.returnValue = '';
});

(async function init() {
  renderShell();
  let catalogRouted = false;
  const catalogPromise = refreshCatalog().then(() => {
    if (!needsPromptSettings()) {
      route();
      catalogRouted = true;
    }
  });
  const settingsPromise = Promise.all([
    api('/api/config').then(applyServerConfig),
    api('/api/prompt-settings').then((settings) => {
      state.promptSettings = settings;
    }),
  ]).then(() => {
    state.settingsReady = true;
  });
  try {
    await Promise.all([catalogPromise, settingsPromise]);
    if (needsPromptSettings() || !catalogRouted) route();
  } catch (error) {
    app.removeAttribute('aria-busy');
    if (!state.catalog) {
      app.innerHTML = `${renderPageNav(shellNavKey(parseRoute()))}<p class="error">読み込みに失敗しました: ${esc(error.message)}</p>`;
    } else if (needsPromptSettings() && !state.settingsReady) {
      app.innerHTML = `<div class="character-toolbar"><a href="#/">← キャラ一覧</a></div><p class="error">読み込みに失敗しました: ${esc(error.message)}</p>`;
    }
  }
})();
