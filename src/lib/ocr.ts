import Tesseract, { PSM } from "tesseract.js";
import sharp from "sharp";

export interface OcrResult {
  text: string;
  confidence: number; // Skala 0.00 - 1.00 dari Tesseract
}

const FALLBACK_PASS_THRESHOLD = 0.5;

let workerPromise: Promise<Tesseract.Worker> | null = null;
let recognizeChain: Promise<unknown> = Promise.resolve();

async function getOcrWorker(): Promise<Tesseract.Worker> {
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await Tesseract.createWorker("ind+eng");
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
        preserve_interword_spaces: "1",
      });
      return worker;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

export async function terminateOcrWorker(): Promise<void> {
  if (!workerPromise) return;
  try {
    const worker = await workerPromise;
    await worker.terminate();
  } finally {
    workerPromise = null;
  }
}

/**
 * Pass 1: Preprocessing standar untuk struk thermal (upscale, grayscale, CLAHE lokal, sharpen).
 */
async function preprocessStandard(imageBuffer: Buffer): Promise<Buffer> {
  const metadata = await sharp(imageBuffer).metadata();
  const targetWidth =
    metadata.width && metadata.width < 1400 ? 1400 : metadata.width;

  return sharp(imageBuffer)
    .rotate()
    .resize({
      width: targetWidth,
      withoutEnlargement: false,
      kernel: sharp.kernel.lanczos3,
    })
    .grayscale()
    .clahe({ width: 80, height: 80, maxSlope: 3 })
    .sharpen({ sigma: 1.1 })
    .toBuffer();
}

/**
 * Pass 2 (Fallback): Preprocessing kontras tinggi untuk struk tinta pudar / dot-matrix.
 * Hanya dijalankan jika confidence Pass 1 di bawah FALLBACK_PASS_THRESHOLD.
 */
async function preprocessHighContrast(imageBuffer: Buffer): Promise<Buffer> {
  const metadata = await sharp(imageBuffer).metadata();
  const targetWidth =
    metadata.width && metadata.width < 1600 ? 1600 : metadata.width;

  return sharp(imageBuffer)
    .rotate()
    .resize({
      width: targetWidth,
      withoutEnlargement: false,
      kernel: sharp.kernel.lanczos3,
    })
    .grayscale()
    .normalize()
    .linear(1.8, -80)
    .sharpen({ sigma: 1.4 })
    .toBuffer();
}

async function runRecognize(buffer: Buffer): Promise<OcrResult> {
  const task = recognizeChain.then(async () => {
    const worker = await getOcrWorker();
    const result = await worker.recognize(buffer);
    const rawConf = result.data.confidence ?? 0;
    return {
      text: result.data.text?.trim() ?? "",
      confidence: Number((rawConf / 100).toFixed(2)),
    };
  });

  recognizeChain = task.catch(() => undefined);
  return task;
}

export async function extractTextFromImage(
  imageBuffer: Buffer,
): Promise<OcrResult> {
  try {
    const standardBuffer = await preprocessStandard(imageBuffer);
    const firstResult = await runRecognize(standardBuffer);

    if (firstResult.confidence >= FALLBACK_PASS_THRESHOLD) {
      return firstResult;
    }

    const highContrastBuffer = await preprocessHighContrast(imageBuffer);
    const secondResult = await runRecognize(highContrastBuffer);

    return secondResult.confidence > firstResult.confidence
      ? secondResult
      : firstResult;
  } catch (error) {
    console.error("Gagal mengekstrak teks OCR dengan Tesseract:", error);
    await terminateOcrWorker().catch(() => undefined);
    return { text: "", confidence: 0 };
  }
}
