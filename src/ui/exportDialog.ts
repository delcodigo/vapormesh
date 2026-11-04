import { LAYER_COUNT, type ExportScope } from '@/modeler';

/** Everything the export dialog decides. */
export interface ExportChoices {
  /** File name without extension: the .obj, .mtl and textures are named from it, and the .obj refers to it. */
  name: string;
  scope: ExportScope;
  skipHidden: boolean;
  merge: boolean;
  triangulate: boolean;
  scale: number;
  uvs: boolean;
  materials: boolean;
  textures: boolean;
}

/** What the dialog shows about the model, so it can disable choices that would export nothing. */
export interface ExportContext {
  /** The name offered for the files. */
  name: string;
  /** Layers that have polygons. */
  filled: readonly number[];
  active: number;
  selectionCount: number;
}

const DEFAULTS: ExportChoices = { name: '', scope: { kind: 'all' }, skipHidden: false, merge: false, triangulate: false, scale: 1, uvs: true, materials: true, textures: true };

/** A name that is safe in a file name and in an OBJ's `mtllib` line (which is split on spaces); the extension, if typed, is dropped. */
export const cleanName = (raw: string): string =>
  raw.trim().replace(/\.(obj|mtl)$/i, '').replace(/[^\w.-]+/g, '_').replace(/^[._]+|_+$/g, '');

/** The Export OBJ dialog: which part of the model, and what to write. It remembers the last choices while the page stays open. */
export function createExportDialog(host: HTMLElement): (context: ExportContext, onExport: (choices: ExportChoices) => void) => void {
  let choices: ExportChoices = { ...DEFAULTS };
  let chosenLayers = new Set<number>();
  const el = document.createElement('div');
  el.className = 'modal-backdrop';
  el.hidden = true;
  const radio = (value: string, label: string) => `<label class="choice"><input type="radio" name="scope" value="${value}"> ${label}</label>`;
  const check = (key: string, label: string, title = '') => `<label class="choice" title="${title}"><input type="checkbox" data-k="${key}"> ${label}</label>`;
  el.innerHTML = `
    <div class="numeric dialog export-dialog" role="dialog" aria-modal="true" aria-labelledby="export-title">
      <div class="numeric-title"><span id="export-title">Export OBJ</span><button data-act="close" title="Close">×</button></div>
      <div class="numeric-row"><label>File name<input data-name spellcheck="false"></label></div>
      <div class="numeric-group"><div class="numeric-heading">What to export</div>
        ${radio('all', 'All layers')}
        ${radio('visible', 'Visible layers')}
        ${radio('active', 'Active layer')}
        ${radio('selection', '<span data-selection>Selection</span> (active layer)')}
        ${radio('layers', 'Chosen layers')}
        <div class="export-layers">${Array.from({ length: LAYER_COUNT }, (_, i) => `<label><input type="checkbox" data-layer="${i}">${i + 1}</label>`).join('')}</div>
        ${check('skipHidden', 'Leave out hidden polygons', 'Polygons hidden with Hide are not written')}
      </div>
      <div class="numeric-group"><div class="numeric-heading">Geometry</div>
        ${check('merge', 'One object (not one per layer)')}
        ${check('triangulate', 'Triangulate')}
        <div class="numeric-row"><label>Scale<input data-scale inputmode="decimal" spellcheck="false"></label></div>
      </div>
      <div class="numeric-group"><div class="numeric-heading">Surfaces</div>
        ${check('uvs', 'UVs (texture coordinates)')}
        ${check('materials', 'Materials (.mtl)')}
        ${check('textures', 'Texture images (.png)', 'Written next to the .obj and named in the .mtl')}
      </div>
      <div class="msg" role="status"></div>
      <div class="numeric-actions"><button data-act="cancel">Cancel</button><button data-act="export">Export</button></div>
    </div>`;
  host.appendChild(el);

  const q = <T extends HTMLElement>(s: string) => el.querySelector<T>(s)!;
  const radios = [...el.querySelectorAll<HTMLInputElement>('input[name="scope"]')];
  const layerBoxes = [...el.querySelectorAll<HTMLInputElement>('input[data-layer]')];
  const flags = [...el.querySelectorAll<HTMLInputElement>('input[data-k]')];
  const nameInput = q<HTMLInputElement>('[data-name]');
  const scaleInput = q<HTMLInputElement>('[data-scale]');
  const msg = q<HTMLElement>('.msg');
  const exportButton = q<HTMLButtonElement>('[data-act="export"]');
  let context: ExportContext = { name: '', filled: [], active: 0, selectionCount: 0 };
  let onExport: (c: ExportChoices) => void = () => {};

  const scopeKind = () => radios.find((r) => r.checked)?.value ?? 'all';
  const scaleValue = () => {
    const n = Number(scaleInput.value.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const refresh = () => {
    const kind = scopeKind();
    layerBoxes.forEach((b) => (b.disabled = kind !== 'layers'));
    const problem =
      kind === 'selection' && context.selectionCount === 0 ? 'Nothing is selected on the active layer'
      : kind === 'layers' && ![...layerBoxes].some((b) => b.checked) ? 'Tick at least one layer'
      : cleanName(nameInput.value) === '' ? 'Give the files a name'
      : scaleValue() === null ? 'Scale must be a number above 0'
      : '';
    scaleInput.classList.toggle('invalid', scaleValue() === null);
    msg.textContent = problem;
    exportButton.disabled = problem !== '';
    q<HTMLInputElement>('[data-k="textures"]').disabled = !q<HTMLInputElement>('[data-k="materials"]').checked;
  };
  const close = () => {
    el.hidden = true;
    document.removeEventListener('keydown', onKey, true);
  };
  const read = (): ExportChoices => {
    const kind = scopeKind();
    const flag = (k: string) => q<HTMLInputElement>(`[data-k="${k}"]`).checked;
    const materials = flag('materials');
    return {
      name: cleanName(nameInput.value),
      scope: kind === 'layers' ? { kind, layers: layerBoxes.filter((b) => b.checked).map((b) => Number(b.dataset.layer)) } : ({ kind } as ExportScope),
      skipHidden: flag('skipHidden'),
      merge: flag('merge'),
      triangulate: flag('triangulate'),
      scale: scaleValue() ?? 1,
      uvs: flag('uvs'),
      materials,
      textures: materials && flag('textures'),
    };
  };
  const submit = () => {
    if (exportButton.disabled) return;
    choices = read();
    chosenLayers = new Set(layerBoxes.filter((b) => b.checked).map((b) => Number(b.dataset.layer)));
    close();
    onExport(choices);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      e.stopPropagation();
      submit();
    }
  };
  el.addEventListener('input', refresh);
  el.addEventListener('change', refresh);
  el.addEventListener('pointerdown', (e) => {
    if (e.target === el) close();
  });
  q('[data-act="close"]').addEventListener('click', close);
  q('[data-act="cancel"]').addEventListener('click', close);
  exportButton.addEventListener('click', submit);

  return (ctx, exportHandler) => {
    context = ctx;
    onExport = exportHandler;
    const kind = choices.scope.kind;
    // a remembered "selection" with nothing selected now would be a dead end: fall back to everything
    const start = kind === 'selection' && ctx.selectionCount === 0 ? 'all' : kind;
    radios.forEach((r) => (r.checked = r.value === start));
    layerBoxes.forEach((b) => (b.checked = chosenLayers.size ? chosenLayers.has(Number(b.dataset.layer)) : Number(b.dataset.layer) === ctx.active));
    layerBoxes.forEach((b) => b.parentElement!.classList.toggle('filled', ctx.filled.includes(Number(b.dataset.layer))));
    flags.forEach((f) => (f.checked = !!choices[f.dataset.k as keyof ExportChoices]));
    nameInput.value = ctx.name;
    scaleInput.value = String(choices.scale);
    q('[data-selection]').textContent = `Selection (${ctx.selectionCount})`;
    radios.find((r) => r.value === 'selection')!.disabled = ctx.selectionCount === 0;
    refresh();
    el.hidden = false;
    document.addEventListener('keydown', onKey, true);
    nameInput.select();
  };
}
