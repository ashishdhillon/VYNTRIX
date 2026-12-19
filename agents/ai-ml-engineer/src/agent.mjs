import { readFile } from 'fs/promises';

// Simple in-memory cache for file contents
const __fileCache = new Map();
/**
 * Reads a file and caches its content in memory.
 * Subsequent calls with the same path return the cached content.
 * @param {string} path - Absolute or relative path to the file.
 * @returns {Promise<string>} File content as UTF-8 string.
 */
async function readFileCached(path) {
  if (__fileCache.has(path)) {
    return __fileCache.get(path);
  }
  const data = await readFile(path, 'utf8');
  __fileCache.set(path, data);
  return data;
}

/**
 * Load a model file using the cached reader.
 * @param {string} modelPath - Path to the model file.
 * @returns {Promise<string>} Model file content.
 */
export async function loadModel(modelPath) {
  if (!modelPath) {
    throw new Error('modelPath is required to load a model');
  }
  return await readFileCached(modelPath);
}

export function auditExperimentConfig(cfg = {}) {
  const risks = [];
  if (cfg.normalizedBeforeSplit) risks.push('Data leakage: fit scalers ONLY on training split after train/test split.');
  if (cfg.seed === undefined || cfg.seed === null) risks.push('Missing deterministic random seed for reproducibility.');
  return { valid: risks.length === 0, risks };
}

export function computeFeatureSummary(values = []) {
  const nums = values.filter(Number.isFinite);
  if (nums.length === 0) return { count: 0, mean: 0, stddev: 0 };
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
  const variance = nums.reduce((a, b) => a + (b - mean) ** 2, 0) / nums.length;
  return { count: nums.length, mean: Number(mean.toFixed(4)), stddev: Number(Math.sqrt(variance).toFixed(4)), min: Math.min(...nums), max: Math.max(...nums) };
}

export async function runAgent(input = {}) {
  const modelData = input.modelPath ? await loadModel(input.modelPath) : null;
  return {
    status: 'completed',
    configAudit: auditExperimentConfig(input.config || { normalizedBeforeSplit: false, seed: 42 }),
    summary: computeFeatureSummary(input.values || [0.2, 0.4, 0.6, 0.8]),
    modelData,
  };
}
