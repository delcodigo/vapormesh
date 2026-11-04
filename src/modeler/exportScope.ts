import { Mesh } from '@/core';
import { extractPolygons } from './geometry';
import { LAYER_COUNT, type ModelerState } from './state';

/** Which part of the model an export covers. */
export type ExportScope =
  | { kind: 'all' }
  | { kind: 'visible' }
  | { kind: 'active' }
  /** The selected polygons of the active layer (in Point mode: the polygons whose points are all selected). */
  | { kind: 'selection' }
  | { kind: 'layers'; layers: readonly number[] };

export interface ExportPart {
  mesh: Mesh;
  /** `Layer_3` and so on: the layer it came from. */
  name: string;
}

/** The meshes an export writes, as new meshes (the model is not touched). Empty ones are left out. */
export function exportParts(state: Pick<ModelerState, 'layers' | 'hiddenLayers' | 'activeLayer' | 'mode' | 'selectedPoints' | 'selectedPolygons'>, scope: ExportScope, skipHidden = false): ExportPart[] {
  const layerNumbers =
    scope.kind === 'all' ? [...Array(LAYER_COUNT).keys()]
    : scope.kind === 'visible' ? [...Array(LAYER_COUNT).keys()].filter((i) => !state.hiddenLayers.has(i))
    : scope.kind === 'layers' ? [...new Set(scope.layers)].filter((i) => i >= 0 && i < LAYER_COUNT).sort((a, b) => a - b)
    : [state.activeLayer];

  const parts: ExportPart[] = [];
  for (const li of layerNumbers) {
    const layer = state.layers[li]!;
    let ids = layer.polygons.map((_, i) => i);
    if (scope.kind === 'selection') {
      ids = state.mode === 'points' ? ids.filter((i) => layer.polygons[i]!.points.every((p) => state.selectedPoints.has(p))) : ids.filter((i) => state.selectedPolygons.has(i));
    }
    if (skipHidden) ids = ids.filter((i) => !layer.hidden.has(i));
    if (ids.length === 0) continue;
    parts.push({ mesh: ids.length === layer.polygons.length ? layer : extractPolygons(layer, ids), name: `Layer_${li + 1}` });
  }
  return parts;
}
