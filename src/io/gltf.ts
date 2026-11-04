import { defaultSurface, Mesh, nearestIndex, paletteColor, type Palette, type Surface, type UV, type Vec3 } from '@/core';
import { buildSurfaceBuffers } from '@/render/shading';
import { MAX_OBJ_POLYGONS, readExtras } from './obj';

/**
 * glTF 2.0 import and export, the format game engines read. Export writes a .glb (one binary file) or a self-contained .gltf
 * (text with the data inside). One node per layer, one primitive per surface; coordinates and winding are kept (both are
 * right-handed, Y up, counter-clockwise faces point out) and UVs need no flip, since glTF's origin is top-left like ours.
 * Surfaces become materials: colour, emissive and roughness in the standard fields and every VaporMesh setting in the
 * material's `extras`, so a model comes back as it left. Textures are embedded PNGs read with NEAREST filtering by default.
 * Import reads .glb/.gltf with meshes and materials, and ignores animations, skins and cameras.
 */
export class GltfFormatError extends Error {}

const FLOAT = 5126;
const UNSIGNED_SHORT = 5123;
const UNSIGNED_INT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;
const NEAREST = 9728;
const LINEAR = 9729;
const REPEAT = 10497;
const CLAMP = 33071;

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const toSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const round = (n: number) => Math.round(n * 1e5) / 1e5;

// --- export ----------------------------------------------------------------------------------------------------------

export interface GltfExportOptions {
  /** One .glb file (default) or a .gltf text file with the binary data inside it. */
  binary?: boolean;
  /** Write materials; without, every primitive uses glTF's default grey. Default true. */
  materials?: boolean;
  /** Write texture coordinates. Default true. */
  uvs?: boolean;
  /** Write normals (flat or smoothed per surface). Default true; without, the engine works them out. */
  normals?: boolean;
  /** Multiplies every coordinate. Default 1. */
  scale?: number;
  /** One node holding everything, instead of one per layer. Default false. */
  merge?: boolean;
  /** Node names, one per mesh passed in; default `Layer_1`, ... */
  names?: readonly string[];
  /** Mark materials KHR_materials_unlit, so the engine does not light them: the retro look of a texture as drawn. Default false. */
  unlit?: boolean;
  /** NEAREST texture filtering (crisp texels, the 90s look) instead of LINEAR. Default true. */
  nearest?: boolean;
  /** PNG bytes by image name; surfaces whose texture is here get it embedded. */
  images?: ReadonlyMap<string, Uint8Array>;
}

export interface GltfExport {
  bytes: Uint8Array;
  binary: boolean;
  /** Triangles written: glTF has no n-gons. */
  triangles: number;
}

const pad4 = (n: number) => (n + 3) & ~3;

/** The fields of a surface that go in a material's extras. */
const surfaceExtras = (s: Surface) => ({ colorIndex: s.colorIndex, diffuse: s.diffuse, luminosity: s.luminosity, specular: s.specular, glossiness: s.glossiness, smoothing: s.smoothing, smoothingAngle: s.smoothingAngle, doubleSided: s.doubleSided, texture: s.texture, wrap: s.wrap, transparent: s.transparent });

export function exportGltf(layers: readonly Mesh[], palette: Palette, options: GltfExportOptions = {}): GltfExport {
  const { binary = true, materials: withMaterials = true, uvs: withUvs = true, normals: withNormals = true, scale = 1, merge = false, names, unlit = false, nearest = true, images } = options;

  // the binary buffer: pieces padded to 4 bytes, each a bufferView
  const pieces: Uint8Array[] = [];
  const bufferViews: object[] = [];
  let size = 0;
  const addView = (bytes: Uint8Array, target?: number): number => {
    const padded = new Uint8Array(pad4(bytes.length));
    padded.set(bytes);
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: bytes.length, ...(target && { target }) });
    pieces.push(padded);
    size += padded.length;
    return bufferViews.length - 1;
  };
  const accessors: object[] = [];
  const addAccessor = (view: number, componentType: number, count: number, type: string, extra: object = {}): number => {
    accessors.push({ bufferView: view, componentType, count, type, ...extra });
    return accessors.length - 1;
  };

  const gltfMaterials: object[] = [];
  const textures: object[] = [];
  const gltfImages: object[] = [];
  const samplers: object[] = [];
  const materialOf = new Map<string, number>();
  const imageIndex = new Map<string, number>();
  const textureIndex = new Map<string, number>();
  const usedNames = new Set<string>();

  const textureFor = (name: string, wrap: 'repeat' | 'clamp'): number | undefined => {
    const png = images?.get(name);
    if (!png) return undefined;
    const key = `${name}|${wrap}`;
    let t = textureIndex.get(key);
    if (t !== undefined) return t;
    let source = imageIndex.get(name);
    if (source === undefined) {
      gltfImages.push({ name, mimeType: 'image/png', bufferView: addView(png) });
      source = gltfImages.length - 1;
      imageIndex.set(name, source);
    }
    const wrapMode = wrap === 'clamp' ? CLAMP : REPEAT;
    const sampler = { magFilter: nearest ? NEAREST : LINEAR, minFilter: nearest ? NEAREST : LINEAR, wrapS: wrapMode, wrapT: wrapMode };
    let si = samplers.findIndex((s) => JSON.stringify(s) === JSON.stringify(sampler));
    if (si < 0) si = samplers.push(sampler) - 1;
    textures.push({ sampler: si, source });
    t = textures.length - 1;
    textureIndex.set(key, t);
    return t;
  };

  const materialIndex = (s: Surface): number => {
    const key = JSON.stringify(surfaceExtras(s)) + s.name;
    const known = materialOf.get(key);
    if (known !== undefined) return known;
    let name = s.name.trim() || 'Material';
    for (let n = 2; usedNames.has(name); n++) name = `${s.name.trim() || 'Material'}_${n}`;
    usedNames.add(name);
    const [r, g, b] = paletteColor(palette, s.colorIndex).map((c) => toLinear(c / 255)) as Vec3;
    const texture = s.texture ? textureFor(s.texture, s.wrap) : undefined;
    const material: Record<string, unknown> = {
      name,
      pbrMetallicRoughness: {
        baseColorFactor: texture !== undefined ? [round(s.diffuse), round(s.diffuse), round(s.diffuse), 1] : [round(r * s.diffuse), round(g * s.diffuse), round(b * s.diffuse), 1],
        ...(texture !== undefined && { baseColorTexture: { index: texture } }),
        metallicFactor: 0,
        roughnessFactor: round(1 - clamp01(s.specular * (0.25 + 0.75 * s.glossiness))),
      },
      ...(s.luminosity > 0 && !unlit && { emissiveFactor: [round(r * s.luminosity), round(g * s.luminosity), round(b * s.luminosity)] }),
      ...(s.doubleSided && { doubleSided: true }),
      ...(s.transparent && texture !== undefined && { alphaMode: 'MASK', alphaCutoff: 0.5 }),
      ...(unlit && { extensions: { KHR_materials_unlit: {} } }),
      extras: { vapormesh: surfaceExtras(s) },
    };
    gltfMaterials.push(material);
    materialOf.set(key, gltfMaterials.length - 1);
    return gltfMaterials.length - 1;
  };

  const meshes: object[] = [];
  const nodes: object[] = [];
  let triangles = 0;
  const merged: object[] = []; // primitives of the single node when merging

  layers.forEach((layer, li) => {
    if (layer.polygons.length === 0) return;
    // the editor's hidden polygons are display state: the caller decides what to leave out, not this
    const clean = Object.assign(new Mesh(), { points: layer.points, polygons: layer.polygons, surfaces: layer.surfaces });
    const primitives: object[] = [];
    layer.surfaces.forEach((surface, si) => {
      const buf = buildSurfaceBuffers(clean, si);
      const corners = buf.positions.length / 3;
      if (corners === 0) return;
      // share identical corners so the file is not three vertices per triangle
      const lookup = new Map<string, number>();
      const indices: number[] = [];
      const pos: number[] = [];
      const nor: number[] = [];
      const uv: number[] = [];
      for (let c = 0; c < corners; c++) {
        const p = [buf.positions[c * 3]! * scale, buf.positions[c * 3 + 1]! * scale, buf.positions[c * 3 + 2]! * scale];
        const n = [buf.normals[c * 3]!, buf.normals[c * 3 + 1]!, buf.normals[c * 3 + 2]!];
        const t = [buf.uvs[c * 2]!, buf.uvs[c * 2 + 1]!];
        const key = [...p, ...(withNormals ? n : []), ...(withUvs ? t : [])].join(',');
        let v = lookup.get(key);
        if (v === undefined) {
          v = pos.length / 3;
          lookup.set(key, v);
          pos.push(...p);
          nor.push(...n);
          uv.push(...t);
        }
        indices.push(v);
      }
      const count = pos.length / 3;
      const min = [0, 1, 2].map((k) => Math.min(...pos.filter((_, i) => i % 3 === k)));
      const max = [0, 1, 2].map((k) => Math.max(...pos.filter((_, i) => i % 3 === k)));
      const floats = (values: number[]) => new Uint8Array(new Float32Array(values).buffer);
      const attributes: Record<string, number> = { POSITION: addAccessor(addView(floats(pos), ARRAY_BUFFER), FLOAT, count, 'VEC3', { min, max }) };
      if (withNormals) attributes.NORMAL = addAccessor(addView(floats(nor), ARRAY_BUFFER), FLOAT, count, 'VEC3');
      if (withUvs) attributes.TEXCOORD_0 = addAccessor(addView(floats(uv), ARRAY_BUFFER), FLOAT, count, 'VEC2');
      const wide = count > 65535;
      const idx = wide ? new Uint32Array(indices) : new Uint16Array(indices);
      const indexAccessor = addAccessor(addView(new Uint8Array(idx.buffer), ELEMENT_ARRAY_BUFFER), wide ? UNSIGNED_INT : UNSIGNED_SHORT, indices.length, 'SCALAR');
      triangles += indices.length / 3;
      primitives.push({ attributes, indices: indexAccessor, mode: 4, ...(withMaterials && { material: materialIndex(surface) }) });
    });
    if (primitives.length === 0) return;
    if (merge) return void merged.push(...primitives);
    meshes.push({ name: names?.[li] ?? `Layer_${li + 1}`, primitives });
    nodes.push({ name: names?.[li] ?? `Layer_${li + 1}`, mesh: meshes.length - 1 });
  });
  if (merge && merged.length) {
    meshes.push({ name: 'Model', primitives: merged });
    nodes.push({ name: 'Model', mesh: 0 });
  }

  const json: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'VaporMesh' },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    ...(gltfMaterials.length && { materials: gltfMaterials }),
    ...(textures.length && { textures, images: gltfImages, samplers }),
    accessors,
    bufferViews,
    ...(unlit && gltfMaterials.length && { extensionsUsed: ['KHR_materials_unlit'] }),
  };
  const data = new Uint8Array(size);
  let at = 0;
  for (const piece of pieces) {
    data.set(piece, at);
    at += piece.length;
  }

  if (!binary) {
    let text = '';
    for (let i = 0; i < data.length; i += 0x8000) text += String.fromCharCode(...data.subarray(i, i + 0x8000));
    json.buffers = [{ byteLength: size, uri: `data:application/octet-stream;base64,${btoa(text)}` }];
    return { bytes: new TextEncoder().encode(JSON.stringify(json, null, 2)), binary: false, triangles };
  }
  json.buffers = [{ byteLength: size }];
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = pad4(jsonBytes.length);
  const total = 12 + 8 + jsonLength + 8 + size;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(jsonBytes, 20);
  view.setUint32(20 + jsonLength, size, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true); // 'BIN\0'
  out.set(data, 28 + jsonLength);
  return { bytes: out, binary: true, triangles };
}

// --- import ----------------------------------------------------------------------------------------------------------

export interface GltfImage {
  /** The name the surfaces refer to (`Surface.texture`) until the caller has added the image to the project. */
  name: string;
  mime: string;
  bytes: Uint8Array;
  /** Used by a material with alpha cut-out: texels that are see-through should become palette colour 0. */
  transparent: boolean;
}

export interface GltfImport {
  groups: { name: string; mesh: Mesh }[];
  images: GltfImage[];
  /** Triangles dropped for having a repeated point. */
  skippedTriangles: number;
  /** Things in the file that VaporMesh does not use, such as "2 animations". */
  ignored: string[];
}

interface Json {
  [key: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const UNSUPPORTED = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_texture_basisu', 'EXT_texture_webp'];

type Mat4 = number[];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Column-major product a * b. */
const multiply = (a: Mat4, b: Mat4): Mat4 => {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!;
  return out;
};
const nodeMatrix = (node: Json): Mat4 => {
  if (Array.isArray(node.matrix) && node.matrix.length === 16 && node.matrix.every(Number.isFinite)) return node.matrix as Mat4;
  const [tx, ty, tz] = Array.isArray(node.translation) ? (node.translation as number[]) : [0, 0, 0];
  const [x, y, z, w] = Array.isArray(node.rotation) ? (node.rotation as number[]) : [0, 0, 0, 1];
  const [sx, sy, sz] = Array.isArray(node.scale) ? (node.scale as number[]) : [1, 1, 1];
  const len = Math.hypot(x!, y!, z!, w!) || 1;
  const [qx, qy, qz, qw] = [x! / len, y! / len, z! / len, w! / len];
  return [
    (1 - 2 * (qy * qy + qz * qz)) * sx!, 2 * (qx * qy + qz * qw) * sx!, 2 * (qx * qz - qy * qw) * sx!, 0,
    2 * (qx * qy - qz * qw) * sy!, (1 - 2 * (qx * qx + qz * qz)) * sy!, 2 * (qy * qz + qx * qw) * sy!, 0,
    2 * (qx * qz + qy * qw) * sz!, 2 * (qy * qz - qx * qw) * sz!, (1 - 2 * (qx * qx + qy * qy)) * sz!, 0,
    tx!, ty!, tz!, 1,
  ];
};
const determinant3 = (m: Mat4) => m[0]! * (m[5]! * m[10]! - m[9]! * m[6]!) - m[4]! * (m[1]! * m[10]! - m[9]! * m[2]!) + m[8]! * (m[1]! * m[6]! - m[5]! * m[2]!);

const base64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const mimeOf = (bytes: Uint8Array, hint?: string): string => {
  if (hint) return hint;
  return bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png' : bytes[0] === 0xff ? 'image/jpeg' : 'application/octet-stream';
};

/**
 * Read a .glb or .gltf. `resolve` supplies files the glTF points at by uri (a .bin, pictures) when they are not inside it;
 * it returns undefined for one it does not have, which is an error if that file was needed. Each node with a mesh becomes a
 * group (a Mesh whose points are welded), with the node transforms applied. Materials become surfaces: restored exactly when
 * they carry VaporMesh's extras, otherwise coloured from the nearest palette entry.
 */
export function parseGltf(data: Uint8Array, palette: Palette, resolve: (uri: string) => Uint8Array | undefined = () => undefined): GltfImport {
  let json: Json;
  let bin: Uint8Array | undefined;
  const isGlb = data.length >= 12 && data[0] === 0x67 && data[1] === 0x6c && data[2] === 0x54 && data[3] === 0x46;
  try {
    if (isGlb) {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (view.getUint32(4, true) !== 2) throw new GltfFormatError('Only glTF 2.0 files can be read');
      let at = 12;
      let text: string | undefined;
      while (at + 8 <= data.length) {
        const length = view.getUint32(at, true);
        const type = view.getUint32(at + 4, true);
        const chunk = data.subarray(at + 8, at + 8 + length);
        if (type === 0x4e4f534a && text === undefined) text = new TextDecoder().decode(chunk);
        else if (type === 0x004e4942 && !bin) bin = chunk;
        at += 8 + pad4(length);
      }
      if (text === undefined) throw new GltfFormatError('This .glb has no JSON chunk');
      json = JSON.parse(text);
    } else {
      json = JSON.parse(new TextDecoder().decode(data));
    }
  } catch (err) {
    throw err instanceof GltfFormatError ? err : new GltfFormatError('This is not a glTF file');
  }
  if (!json || typeof json !== 'object' || String(json.asset?.version ?? '')[0] !== '2') throw new GltfFormatError('Only glTF 2.0 files can be read');
  const required: string[] = Array.isArray(json.extensionsRequired) ? json.extensionsRequired : [];
  const bad = required.find((e) => UNSUPPORTED.includes(e));
  if (bad) throw new GltfFormatError(`This file needs ${bad}, which VaporMesh cannot read`);

  const fail = (message: string): never => {
    throw new GltfFormatError(message);
  };
  const list = (key: string): Json[] => (Array.isArray(json[key]) ? (json[key] as Json[]) : []);

  const bufferCache = new Map<number, Uint8Array>();
  const loadUri = (uri: string): Uint8Array => {
    if (uri.startsWith('data:')) {
      const comma = uri.indexOf(',');
      if (comma < 0) fail('A data URI in this file is malformed');
      const head = uri.slice(0, comma);
      const body = uri.slice(comma + 1);
      try {
        return head.endsWith(';base64') ? base64(body) : new TextEncoder().encode(decodeURIComponent(body));
      } catch {
        return fail('A data URI in this file is malformed');
      }
    }
    let name = uri;
    try {
      name = decodeURIComponent(uri);
    } catch {
      /* keep as written */
    }
    return resolve(name.split('/').pop()!) ?? resolve(name) ?? fail(`This file needs ${name}: pick it together with the glTF (Ctrl-click to select several)`);
  };
  const buffer = (i: number): Uint8Array => {
    let b = bufferCache.get(i);
    if (b) return b;
    const def = list('buffers')[i] ?? fail('A buffer in this file is missing');
    b = typeof def.uri === 'string' ? loadUri(def.uri) : (bin ?? fail('This file has no binary data'));
    bufferCache.set(i, b);
    return b;
  };
  const viewBytes = (i: number): { bytes: Uint8Array; stride: number } => {
    const v = list('bufferViews')[i] ?? fail('A buffer view in this file is missing');
    const whole = buffer(v.buffer);
    const offset = v.byteOffset ?? 0;
    if (offset < 0 || offset + (v.byteLength ?? 0) > whole.length) fail('A buffer view in this file reaches past its data');
    return { bytes: whole.subarray(offset, offset + v.byteLength), stride: v.byteStride ?? 0 };
  };
  /** An accessor's values, flat. */
  const read = (index: number): { values: Float64Array; size: number; count: number } => {
    const a = list('accessors')[index] ?? fail('An accessor in this file is missing');
    const size = COMPONENTS[a.type as string] ?? fail(`Unsupported accessor type ${String(a.type)}`);
    const bytesEach = COMPONENT_BYTES[a.componentType as number] ?? fail('Unsupported accessor component type');
    const count = a.count as number;
    if (!Number.isInteger(count) || count < 0) fail('An accessor in this file has a bad count');
    const values = new Float64Array(count * size);
    if (a.bufferView === undefined) return { values, size, count }; // all zeros
    const { bytes, stride: viewStride } = viewBytes(a.bufferView);
    const stride = viewStride || bytesEach * size;
    const start = a.byteOffset ?? 0;
    if (count > 0 && start + stride * (count - 1) + bytesEach * size > bytes.length) fail('An accessor in this file reaches past its data');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const norm = a.normalized === true;
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < size; k++) {
        const at = start + i * stride + k * bytesEach;
        let n: number;
        switch (a.componentType) {
          case 5120: n = dv.getInt8(at); if (norm) n = Math.max(n / 127, -1); break;
          case 5121: n = dv.getUint8(at); if (norm) n /= 255; break;
          case 5122: n = dv.getInt16(at, true); if (norm) n = Math.max(n / 32767, -1); break;
          case 5123: n = dv.getUint16(at, true); if (norm) n /= 65535; break;
          case 5125: n = dv.getUint32(at, true); break;
          default: n = dv.getFloat32(at, true);
        }
        values[i * size + k] = n;
      }
    }
    return { values, size, count };
  };

  // images, found when a material first uses them
  const images: GltfImage[] = [];
  const imageOf = new Map<number, GltfImage>();
  const takenNames = new Set<string>();
  const imageFor = (textureIndex: number, transparent: boolean): GltfImage | undefined => {
    const source = list('textures')[textureIndex]?.source;
    const def = typeof source === 'number' ? list('images')[source] : undefined;
    if (!def) return undefined;
    let image = imageOf.get(source);
    if (!image) {
      let bytes: Uint8Array;
      if (typeof def.uri === 'string') bytes = loadUri(def.uri);
      else if (typeof def.bufferView === 'number') bytes = viewBytes(def.bufferView).bytes;
      else return undefined;
      const wanted = String(def.name ?? (typeof def.uri === 'string' && !def.uri.startsWith('data:') ? def.uri.split('/').pop()!.replace(/\.\w+$/, '') : `Image ${source + 1}`)).slice(0, 40) || `Image ${source + 1}`;
      let name = wanted;
      for (let n = 2; takenNames.has(name); n++) name = `${wanted} ${n}`;
      takenNames.add(name);
      image = { name, mime: mimeOf(bytes, typeof def.mimeType === 'string' ? def.mimeType : undefined), bytes, transparent: false };
      imageOf.set(source, image);
      images.push(image);
    }
    if (transparent) image.transparent = true;
    return image;
  };

  /** A material as a surface (without its smoothing, which depends on the normals of the mesh using it). */
  const surfaceOf = (index: number | undefined): Surface => {
    const m = index === undefined ? undefined : list('materials')[index];
    if (!m) return defaultSurface('Default');
    const s = defaultSurface(typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 40) : `Material ${(index ?? 0) + 1}`);
    const pbr: Json = m.pbrMetallicRoughness ?? {};
    const factor: number[] = Array.isArray(pbr.baseColorFactor) && pbr.baseColorFactor.length >= 3 ? pbr.baseColorFactor : [1, 1, 1, 1];
    s.colorIndex = nearestIndex(palette, ...(factor.slice(0, 3).map((c) => toSrgb(clamp01(Number(c) || 0)) * 255) as [number, number, number]));
    const emissive: number[] | undefined = Array.isArray(m.emissiveFactor) ? m.emissiveFactor : undefined;
    if (emissive && Math.max(...emissive) > 0) s.luminosity = clamp01(Math.max(...emissive));
    if (typeof pbr.roughnessFactor === 'number') s.specular = clamp01(1 - pbr.roughnessFactor);
    s.doubleSided = m.doubleSided === true;
    const cutout = m.alphaMode === 'MASK' || m.alphaMode === 'BLEND';
    const texIndex = pbr.baseColorTexture?.index;
    if (typeof texIndex === 'number') {
      const image = imageFor(texIndex, cutout);
      if (image) {
        s.texture = image.name;
        s.transparent = cutout;
        const sampler = list('samplers')[list('textures')[texIndex]?.sampler];
        s.wrap = sampler?.wrapS === CLAMP && sampler?.wrapT === CLAMP ? 'clamp' : 'repeat';
      }
    }
    const extras = m.extras?.vapormesh;
    if (extras && typeof extras === 'object') {
      const imageName = s.texture; // what was really read; the extras only remember a name from the old project
      Object.assign(s, readExtras(JSON.stringify(extras)));
      if (typeof extras.colorIndex === 'number' && Number.isInteger(extras.colorIndex) && extras.colorIndex >= 0 && extras.colorIndex < 256) s.colorIndex = extras.colorIndex;
      if (typeof extras.smoothing === 'boolean') s.smoothing = extras.smoothing;
      s.texture = imageName;
      if (imageName === null) s.transparent = false;
    }
    return s;
  };

  // nodes: the default scene's, or every node nobody is a child of
  const nodeDefs = list('nodes');
  const children = new Set<number>(nodeDefs.flatMap((n) => (Array.isArray(n.children) ? (n.children as number[]) : [])));
  const scene = list('scenes')[json.scene ?? 0];
  const roots: number[] = scene && Array.isArray(scene.nodes) ? scene.nodes : nodeDefs.map((_, i) => i).filter((i) => !children.has(i));

  const groups: { name: string; mesh: Mesh }[] = [];
  let skippedTriangles = 0;
  let polygonCount = 0;

  const addGroup = (nodeIndex: number, world: Mat4) => {
    const node = nodeDefs[nodeIndex]!;
    const meshDef = list('meshes')[node.mesh];
    if (!meshDef) return;
    const mesh = new Mesh();
    mesh.surfaces = [];
    const weld = new Map<string, number>();
    const surfaces = new Map<string, number>();
    const flip = determinant3(world) < 0;
    const point = (x: number, y: number, z: number): number => {
      const p: Vec3 = [x * world[0]! + y * world[4]! + z * world[8]! + world[12]!, x * world[1]! + y * world[5]! + z * world[9]! + world[13]!, x * world[2]! + y * world[6]! + z * world[10]! + world[14]!];
      const key = `${Math.round(p[0] * 1e5)},${Math.round(p[1] * 1e5)},${Math.round(p[2] * 1e5)}`;
      let i = weld.get(key);
      if (i === undefined) i = weld.set(key, mesh.addPoint(p)).get(key)!;
      return i;
    };
    for (const prim of (Array.isArray(meshDef.primitives) ? meshDef.primitives : []) as Json[]) {
      const mode = prim.mode ?? 4;
      if (![4, 5, 6].includes(mode) || typeof prim.attributes?.POSITION !== 'number') continue;
      const position = read(prim.attributes.POSITION);
      if (position.size !== 3) continue;
      let order: number[];
      if (typeof prim.indices === 'number') order = Array.from(read(prim.indices).values);
      else order = Array.from({ length: position.count }, (_, i) => i);
      if (order.some((i) => !Number.isInteger(i) || i < 0 || i >= position.count)) fail('A mesh in this file points at a vertex that does not exist');
      const tris: [number, number, number][] = [];
      if (mode === 4) for (let i = 0; i + 2 < order.length; i += 3) tris.push([order[i]!, order[i + 1]!, order[i + 2]!]);
      else if (mode === 5) for (let i = 0; i + 2 < order.length; i++) tris.push(i % 2 ? [order[i + 1]!, order[i]!, order[i + 2]!] : [order[i]!, order[i + 1]!, order[i + 2]!]);
      else for (let i = 1; i + 1 < order.length; i++) tris.push([order[0]!, order[i]!, order[i + 1]!]);

      const uvSet = typeof prim.attributes.TEXCOORD_0 === 'number' ? read(prim.attributes.TEXCOORD_0) : undefined;
      const uvs = uvSet && uvSet.size === 2 ? uvSet.values : undefined;
      const normalSet = typeof prim.attributes.NORMAL === 'number' ? read(prim.attributes.NORMAL) : undefined;
      // smooth if most corners lean away from their triangle's own flat normal
      let smooth = false;
      if (normalSet && normalSet.size === 3 && tris.length) {
        let leaning = 0;
        const P = position.values;
        for (const t of tris) {
          const f = faceOf(P, t);
          for (const v of t) {
            const n = [normalSet.values[v * 3]!, normalSet.values[v * 3 + 1]!, normalSet.values[v * 3 + 2]!];
            const l = Math.hypot(n[0]!, n[1]!, n[2]!) || 1;
            if ((n[0]! * f[0] + n[1]! * f[1] + n[2]! * f[2]) / l < 0.999) leaning++;
          }
        }
        smooth = leaning > tris.length * 1.5;
      }
      const base = surfaceOf(prim.material);
      const key = `${prim.material ?? ''}|${smooth}`;
      let surface = surfaces.get(key);
      if (surface === undefined) {
        const s = { ...base };
        if (!(prim.material !== undefined && list('materials')[prim.material]?.extras?.vapormesh)) s.smoothing = smooth;
        const clash = mesh.surfaces.some((o) => o.name === s.name);
        if (clash) s.name = `${s.name} (${s.smoothing ? 'smooth' : 'flat'})`;
        surface = mesh.surfaces.push(s) - 1;
        surfaces.set(key, surface);
      }
      for (const t of tris) {
        const corners = (flip ? [t[0], t[2], t[1]] : t).map((v) => v!);
        const pts = corners.map((v) => point(position.values[v * 3]!, position.values[v * 3 + 1]!, position.values[v * 3 + 2]!));
        if (pts[0] === pts[1] || pts[1] === pts[2] || pts[0] === pts[2]) {
          skippedTriangles++;
          continue;
        }
        if (++polygonCount > MAX_OBJ_POLYGONS) fail(`This file has more than ${MAX_OBJ_POLYGONS} triangles, far more than a low-poly asset needs`);
        const poly: { points: number[]; surface: number; uvs?: UV[] } = { points: pts, surface };
        if (uvs) poly.uvs = corners.map((v): UV => [uvs[v * 2]!, uvs[v * 2 + 1]!]);
        mesh.polygons.push(poly);
      }
    }
    if (mesh.polygons.length === 0) return;
    groups.push({ name: String(node.name ?? meshDef.name ?? `Mesh ${groups.length + 1}`), mesh });
  };

  const visit = (nodeIndex: number, parent: Mat4, depth: number, seen: Set<number>) => {
    const node = nodeDefs[nodeIndex];
    if (!node || depth > 64 || seen.has(nodeIndex)) return;
    const world = multiply(parent, nodeMatrix(node));
    if (typeof node.mesh === 'number') addGroup(nodeIndex, world);
    seen.add(nodeIndex);
    for (const child of Array.isArray(node.children) ? (node.children as number[]) : []) visit(child, world, depth + 1, seen);
    seen.delete(nodeIndex);
  };
  for (const root of roots) visit(root, IDENTITY, 0, new Set());

  if (groups.length === 0) fail('This file has no triangle meshes VaporMesh can read');
  const ignored = [
    list('animations').length ? `${list('animations').length} animations` : '',
    list('skins').length ? `${list('skins').length} skins` : '',
  ].filter(Boolean);
  // images only matter if a surface that survived refers to them
  return { groups, images: images.filter((i) => groups.some((g) => g.mesh.surfaces.some((s) => s.texture === i.name))), skippedTriangles, ignored };
}

function faceOf(P: ArrayLike<number>, t: [number, number, number]): Vec3 {
  const a = [P[t[0] * 3]!, P[t[0] * 3 + 1]!, P[t[0] * 3 + 2]!];
  const b = [P[t[1] * 3]! - a[0]!, P[t[1] * 3 + 1]! - a[1]!, P[t[1] * 3 + 2]! - a[2]!];
  const c = [P[t[2] * 3]! - a[0]!, P[t[2] * 3 + 1]! - a[1]!, P[t[2] * 3 + 2]! - a[2]!];
  const n: Vec3 = [b[1]! * c[2]! - b[2]! * c[1]!, b[2]! * c[0]! - b[0]! * c[2]!, b[0]! * c[1]! - b[1]! * c[0]!];
  const l = Math.hypot(...n) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}
