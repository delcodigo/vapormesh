import { paletteColor, type IndexedImage, type Palette } from '@/core';

/** An indexed image as PNG bytes, through the palette. With `transparent`, texels of palette entry 0 are see-through. */
export function imageToPng(image: IndexedImage, palette: Palette, transparent: boolean): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d')!;
  const data = ctx.createImageData(image.width, image.height);
  for (let i = 0; i < image.pixels.length; i++) {
    const index = image.pixels[i]!;
    const [r, g, b] = paletteColor(palette, index);
    data.data.set([r, g, b, transparent && index === 0 ? 0 : 255], i * 4);
  }
  ctx.putImageData(data, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG encoding failed'))), 'image/png'));
}
