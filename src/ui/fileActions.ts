import { convertToIndexed, nearestValidSize, type IndexedImage, type Mesh } from '@/core';
import { decodeProject, encodeProject, exportGltf, exportObj, GltfFormatError, parseGltf, ObjFormatError, parseMtl, parseObj, ProjectFormatError, type EditorState } from '@/io';
import { AddImageCommand, addMeshesToLayers, exportParts, uniqueImageName, type ModelerState } from '@/modeler';
import type { DisplaySettings } from '@/render';
import { downloadBlob } from './download';
import type { ExportChoices, ExportContext, ExportFormat } from './exportDialog';
import { imageToPng } from './imagePng';
import type { MtlPromptInfo } from './mtlPrompt';

const EXTENSION = '.vmesh';

interface IndexedImageUse {
  image: IndexedImage;
  transparent: boolean;
}

/** How the file actions reach the parts of the editor that aren't the model: the viewport cameras and so on. */
export interface EditorBridge {
  capture(): EditorState;
  apply(editor: EditorState): void;
  /** Back to the defaults, for a new project. */
  reset(): void;
}

export interface FileActions {
  newProject(): void;
  save(): void;
  load(): void;
  /** Open a project from bytes already in hand. Returns false, changing nothing, if they do not decode. */
  openProject(name: string, data: ArrayBuffer, options?: { untitled?: boolean }): boolean;
  /** Pick an .obj (and optionally its .mtl) and add it to empty layers. */
  importObj(): void;
  /** Ask what to export (which layers or the selection, and which extras), then download the .obj, its .mtl and any texture images. */
  exportObj(): void;
  /** Pick a .glb or .gltf (and any .bin or pictures it points at) and add it to empty layers. */
  importGltf(): void;
  /** Ask what to export, then download a .glb or .gltf. */
  exportGltf(): void;
  /** True if the model has changed since it was last saved or loaded. */
  isDirty(): boolean;
}

/**
 * Save and load VaporMesh projects through the browser: Save downloads a .vmesh file, Load opens one through
 * `input` (a hidden file input owned by the page). Asks before discarding unsaved work.
 */
export function createFileActions(
  state: ModelerState,
  display: DisplaySettings,
  input: HTMLInputElement,
  objInput: HTMLInputElement,
  gltfInput: HTMLInputElement,
  mtlInput: HTMLInputElement,
  askForMtl: (info: MtlPromptInfo, onPick: () => void, onSkip: () => void) => void,
  askForExport: (format: ExportFormat, context: ExportContext, onExport: (choices: ExportChoices) => void) => void,
  editor: EditorBridge,
  notify: (message: string, isError?: boolean) => void,
  onLoaded: () => void,
  /** Called after an OBJ has been added, so the views can be framed on it: imported models can be any size. */
  onImported: () => void = () => {},
): FileActions {
  let fileName = `untitled${EXTENSION}`;
  let savedRevision = state.history.revision;

  const isDirty = () => state.history.revision !== savedRevision;
  const confirmDiscard = () => !isDirty() || confirm('Discard your unsaved changes?');

  const newProject = () => {
    if (!confirmDiscard()) return;
    state.loadLayers([], 0);
    editor.reset();
    fileName = `untitled${EXTENSION}`;
    savedRevision = state.history.revision;
    notify('New project');
  };

  const save = () => {
    const data = encodeProject({
      layers: state.layers,
      activeLayer: state.activeLayer,
      display,
      palette: state.palette,
      images: state.images,
      editor: editor.capture(),
    });
    downloadBlob(fileName, data);
    savedRevision = state.history.revision;
    notify(`Saved ${fileName} (${(data.byteLength / 1024).toFixed(1)} KB)`);
  };

  const load = () => {
    if (confirmDiscard()) input.click();
  };

  /**
   * Put a project's bytes into the editor. Nothing is touched if they do not decode. `untitled` keeps the name "untitled" and
   * says nothing, for a project the app opens by itself at startup (Save then offers a fresh name).
   */
  const openProject = (name: string, data: ArrayBuffer, options: { untitled?: boolean } = {}): boolean => {
    try {
      const project = decodeProject(data);
      state.loadLayers(project.layers, project.activeLayer, { palette: project.palette, images: project.images });
      display.mode = project.display.mode;
      Object.assign(display.retro, project.display.retro);
      Object.assign(display.light, project.display.light);
      if (project.editor) editor.apply(project.editor);
      if (!options.untitled) fileName = name.toLowerCase().endsWith(EXTENSION) ? name : name + EXTENSION;
      savedRevision = state.history.revision;
      onLoaded();
      if (!options.untitled) notify(`Loaded ${name}`);
      return true;
    } catch (err) {
      // Nothing has been changed: decoding finishes before the model is touched.
      notify(`Could not load ${name}: ${err instanceof ProjectFormatError ? err.message : 'unexpected error'}`, true);
      return false;
    }
  };

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = ''; // let the same file be picked again later
    if (file) openProject(file.name, await file.arrayBuffer());
  });

  const baseName = () => fileName.replace(/\.vmesh$/i, '');

  /** The PNG bytes of every image a written surface uses, by image name; transparent where a Transparent surface uses it. */
  const texturePngs = async (parts: { mesh: Mesh }[]): Promise<Map<string, Uint8Array>> => {
    const used = new Map<string, boolean>(); // image name -> some surface using it is Transparent
    for (const { mesh } of parts) {
      for (const poly of mesh.polygons) {
        const s = mesh.surfaces[poly.surface];
        if (s?.texture) used.set(s.texture, (used.get(s.texture) ?? false) || s.transparent);
      }
    }
    const out = new Map<string, Uint8Array>();
    for (const [name, transparent] of used) {
      const image = state.images.find((i) => i.name === name);
      if (image) out.set(name, new Uint8Array(await (await imageToPng(image, state.palette, transparent)).arrayBuffer()));
    }
    return out;
  };
  const writeGltf = async (c: ExportChoices) => {
    const parts = exportParts(state, c.scope, c.skipHidden);
    if (parts.length === 0) return notify('Nothing to export: there are no polygons in that selection', true);
    let images: Map<string, Uint8Array> | undefined;
    try {
      if (c.materials && c.textures) images = await texturePngs(parts);
    } catch {
      return notify('A texture image could not be written', true);
    }
    const { bytes, binary, triangles } = exportGltf(parts.map((p) => p.mesh), state.palette, {
      binary: c.binary,
      materials: c.materials,
      uvs: c.uvs,
      normals: c.normals,
      scale: c.scale,
      merge: c.merge,
      names: parts.map((p) => p.name),
      unlit: c.unlit,
      nearest: c.nearest,
      ...(images && { images }),
    });
    const file = `${c.name}${binary ? '.glb' : '.gltf'}`;
    downloadBlob(file, bytes as BlobPart, binary ? 'model/gltf-binary' : 'model/gltf+json');
    notify(`Exported ${file} (${triangles} triangles${images?.size ? `, ${images.size} textures` : ''})`);
  };

  const writeObj = async (c: ExportChoices) => {
    const base = c.name;
    const parts = exportParts(state, c.scope, c.skipHidden);
    // textures: every image a written surface uses, saved beside the OBJ and named in the .mtl
    const textures = new Map<string, string>();
    const pngs: [string, IndexedImageUse][] = [];
    if (c.textures) {
      for (const { mesh } of parts) {
        for (const s of mesh.surfaces) {
          if (!s.texture || !mesh.polygons.some((p) => mesh.surfaces[p.surface] === s)) continue;
          const image = state.images.find((i) => i.name === s.texture);
          if (!image) continue;
          if (!textures.has(image.name)) {
            const file = `${base}_${image.name.trim().replace(/[^\w.-]+/g, '_') || 'texture'}.png`;
            textures.set(image.name, file);
            pngs.push([file, { image, transparent: false }]);
          }
          if (s.transparent) pngs.find(([, u]) => u.image === image)![1].transparent = true;
        }
      }
    }
    const { obj, mtl, polygons } = exportObj(parts.map((p) => p.mesh), state.palette, `${base}.mtl`, {
      materials: c.materials,
      uvs: c.uvs,
      triangulate: c.triangulate,
      scale: c.scale,
      merge: c.merge,
      names: parts.map((p) => p.name),
      textures,
    });
    if (polygons === 0) return notify('Nothing to export: there are no polygons in that selection', true);
    downloadBlob(`${base}.obj`, obj, 'text/plain');
    if (c.materials) downloadBlob(`${base}.mtl`, mtl, 'text/plain');
    try {
      for (const [file, { image, transparent }] of pngs) downloadBlob(file, await imageToPng(image, state.palette, transparent), 'image/png');
    } catch {
      return notify('Exported the model, but a texture image could not be written', true);
    }
    const files = [`${base}.obj`, ...(c.materials ? [`${base}.mtl`] : []), ...pngs.map(([f]) => f)];
    notify(`Exported ${files.join(', ')} (${polygons} polygons)`);
  };
  const exportFiles = (format: ExportFormat) => {
    const filled = state.layers.flatMap((m, i) => (m.polygons.length ? [i] : []));
    if (filled.length === 0) return notify('Nothing to export: there are no polygons yet', true);
    const mesh = state.mesh;
    const selectionCount = state.mode === 'points' ? mesh.polygons.filter((p) => p.points.every((i) => state.selectedPoints.has(i))).length : state.selectedPolygons.size;
    askForExport(format, { name: baseName(), filled, active: state.activeLayer, selectionCount }, (choices) => void (format === 'obj' ? writeObj(choices) : writeGltf(choices)));
  };

  const MAX_OBJ_BYTES = 50 * 1024 * 1024;

  /** Add an OBJ (already read) to the model, with the colours of its .mtl if there is one. */
  const importObjText = async (objName: string, text: string, mtlFile?: File) => {
    try {
      if (mtlFile && mtlFile.size > MAX_OBJ_BYTES) return notify(`${mtlFile.name} is too large (over 50 MB)`, true);
      const materials = mtlFile ? parseMtl(await mtlFile.text()) : undefined;
      const parsed = parseObj(text, state.palette, materials);
      const placed = addMeshesToLayers(state, parsed.groups);
      onImported();
      const count = parsed.groups.reduce((n, g) => n + g.mesh.polygons.length, 0);
      const where = placed.layers.length === 1 ? `layer ${placed.layers[0]! + 1}` : `layers ${placed.layers.map((l) => l + 1).join(', ')}`;
      const notes = [
        parsed.skippedFaces ? `${parsed.skippedFaces} unusable faces skipped` : '',
        parsed.ignoredLines ? `${parsed.ignoredLines} lines ignored (lines, points, curves)` : '',
        placed.merged ? `${placed.merged} objects merged for lack of empty layers` : '',
        !mtlFile ? 'no .mtl: surfaces are uncoloured' : '',
      ].filter(Boolean);
      notify(`Imported ${objName}: ${count} polygons into ${where}${notes.length ? ` (${notes.join('; ')})` : ''}`);
    } catch (err) {
      notify(`Could not import ${objName}: ${err instanceof ObjFormatError ? err.message : 'unexpected error'}`, true);
    }
  };

  // A page cannot open the .mtl sitting next to the .obj, so when the .obj wants one and only it was picked, ask for the .mtl.
  let waiting: { name: string; text: string } | null = null;
  const finishWaiting = (mtlFile?: File) => {
    const pending = waiting;
    waiting = null;
    if (pending) void importObjText(pending.name, pending.text, mtlFile);
  };
  mtlInput.addEventListener('change', () => {
    const file = mtlInput.files?.[0];
    mtlInput.value = '';
    finishWaiting(file);
  });
  mtlInput.addEventListener('cancel', () => finishWaiting()); // dismissed the picker: import without colours

  objInput.addEventListener('change', async () => {
    const files = [...(objInput.files ?? [])];
    objInput.value = '';
    const objFile = files.find((f) => /\.obj$/i.test(f.name));
    const mtlFile = files.find((f) => /\.mtl$/i.test(f.name));
    if (!objFile) return notify('Pick a .obj file (and its .mtl too, for colours)', true);
    if (objFile.size > MAX_OBJ_BYTES) return notify(`${objFile.name} is too large (over 50 MB)`, true);
    const text = await objFile.text();
    const wanted = /^\s*mtllib\s+(.+?)\s*$/m.exec(text)?.[1];
    if (!mtlFile && wanted && /^\s*usemtl\s/m.test(text)) {
      waiting = { name: objFile.name, text };
      // the second picker must open from a click on the dialog, not from here: see createMtlPrompt
      askForMtl({ objName: objFile.name, mtlName: wanted }, () => mtlInput.click(), () => finishWaiting());
      return;
    }
    await importObjText(objFile.name, text, mtlFile);
  });

  // --- glTF import ---

  /** A picture from inside a glTF as an indexed image in the project palette; texels that were see-through become colour 0. */
  const decodeTexture = async (bytes: Uint8Array, mime: string, name: string, transparent: boolean): Promise<IndexedImage> => {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }), { premultiplyAlpha: 'none' });
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(bitmap, 0, 0);
      const src = { width: bitmap.width, height: bitmap.height, data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data };
      const width = nearestValidSize(src.width);
      const height = nearestValidSize(src.height);
      const image = convertToIndexed(src, { name, width, height, palette: state.palette, resample: 'nearest', match: 'nearest' });
      if (transparent) {
        const pixels = new Uint8Array(image.pixels);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const alpha = src.data[((Math.min(src.height - 1, Math.floor(((y + 0.5) * src.height) / height)) * src.width) + Math.min(src.width - 1, Math.floor(((x + 0.5) * src.width) / width))) * 4 + 3]!;
            if (alpha < 128) pixels[y * width + x] = 0;
          }
        }
        return { ...image, pixels };
      }
      return image;
    } finally {
      bitmap.close();
    }
  };

  const importGltfFiles = async (files: File[]) => {
    const main = files.find((f) => /\.(glb|gltf)$/i.test(f.name));
    if (!main) return notify('Pick a .glb or .gltf file (and its .bin and pictures too, if it has them)', true);
    if (main.size > MAX_OBJ_BYTES) return notify(`${main.name} is too large (over 50 MB)`, true);
    try {
      const others = new Map<string, Uint8Array>();
      for (const f of files) if (f !== main && f.size <= MAX_OBJ_BYTES) others.set(f.name, new Uint8Array(await f.arrayBuffer()));
      const parsed = parseGltf(new Uint8Array(await main.arrayBuffer()), state.palette, (uri) => others.get(uri));
      // pictures first: each becomes a project image, named so it cannot clash with one already there
      const renamed = new Map<string, string | null>();
      const added: IndexedImage[] = [];
      let failed = 0;
      for (const image of parsed.images) {
        try {
          const name = uniqueImageName([...state.images, ...added], image.name);
          const indexed = await decodeTexture(image.bytes, image.mime, name, image.transparent);
          added.push(indexed);
          renamed.set(image.name, name);
        } catch {
          failed++;
          renamed.set(image.name, null);
        }
      }
      for (const { mesh } of parsed.groups) {
        for (const s of mesh.surfaces) {
          if (s.texture) s.texture = renamed.get(s.texture) ?? null;
          if (!s.texture) s.transparent = false;
        }
      }
      for (const image of added) state.execute(new AddImageCommand(state, image));
      const placed = addMeshesToLayers(state, parsed.groups, 'glTF');
      onImported();
      const count = parsed.groups.reduce((n, g) => n + g.mesh.polygons.length, 0);
      const where = placed.layers.length === 1 ? `layer ${placed.layers[0]! + 1}` : `layers ${placed.layers.map((l) => l + 1).join(', ')}`;
      const notes = [
        added.length ? `${added.length} textures added to Images` : '',
        failed ? `${failed} textures could not be read` : '',
        parsed.skippedTriangles ? `${parsed.skippedTriangles} degenerate triangles skipped` : '',
        parsed.ignored.length ? `${parsed.ignored.join(', ')} ignored` : '',
        placed.merged ? `${placed.merged} objects merged for lack of empty layers` : '',
      ].filter(Boolean);
      notify(`Imported ${main.name}: ${count} triangles into ${where}${notes.length ? ` (${notes.join('; ')})` : ''}`);
    } catch (err) {
      notify(`Could not import ${main.name}: ${err instanceof GltfFormatError ? err.message : 'unexpected error'}`, true);
    }
  };
  gltfInput.addEventListener('change', () => {
    const files = [...(gltfInput.files ?? [])];
    gltfInput.value = '';
    void importGltfFiles(files);
  });

  return { newProject, save, load, openProject, importObj: () => objInput.click(), exportObj: () => exportFiles('obj'), importGltf: () => gltfInput.click(), exportGltf: () => exportFiles('gltf'), isDirty };
}
