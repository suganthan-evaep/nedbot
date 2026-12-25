/** Jimp with only the parts that are needed. Pure JavaScript and WebAssembly, so it runs in the locked-down process. */
import { createJimp } from "@jimp/core";
import bmp from "@jimp/js-bmp";
import gif from "@jimp/js-gif";
import jpeg from "@jimp/js-jpeg";
import png from "@jimp/js-png";
import tiff from "@jimp/js-tiff";
import { methods as crop } from "@jimp/plugin-crop";
import { methods as resize } from "@jimp/plugin-resize";
import webp from "@jimp/wasm-webp";

export const Jimp = createJimp({ formats: [bmp, gif, jpeg, png, tiff, webp], plugins: [crop, resize] });
export type Bitmap = InstanceType<typeof Jimp>;

/** Checked before the pixels are unpacked: a tiny file can claim to be enormous. */
export const MAX_MEGAPIXELS = 50;
