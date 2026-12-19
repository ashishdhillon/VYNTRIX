/*
 * Secure environment variable handling utilities
 * -------------------------------------------
 * These helpers provide a safe way to access process environment variables.
 * They mask credential values when logging, preventing accidental exposure of
 * secrets in console output or error traces.
 */

/**
 * Determines whether a given environment variable name likely contains a secret.
 * Simple heuristic based on common secret keywords.
 */
function isSecretKey(key) {
  const secretIndicators = [/key$/i, /secret$/i, /token$/i, /password$/i, /pwd$/i];
  return secretIndicators.some((re) => re.test(key));
}

/**
 * Masks a string value for safe logging.
 * For secret values we replace the entire content with asterisks.
 * For non‑secret values we keep the first and last character and mask the rest.
 */
function maskValue(value, isSecret) {
  if (typeof value !== 'string') return String(value);
  if (isSecret) return '*'.repeat(8); // generic placeholder for secrets
  if (value.length <= 2) return '*'.repeat(value.length);
  const visibleStart = value[0];
  const visibleEnd = value[value.length - 1];
  const maskedMiddle = '*'.repeat(value.length - 2);
  return `${visibleStart}${maskedMiddle}${visibleEnd}`;
}

/**
 * Retrieves an environment variable safely.
 * Logs the access with the value masked, and optionally throws if the variable is missing.
 *
 * @param {string} key - The environment variable name.
 * @param {object} [options]
 * @param {string} [options.default] - Default value if the variable is undefined.
 * @param {boolean} [options.required=false] - Whether the variable must be present.
 * @returns {string|undefined}
 */
export function getEnvVar(key, { default: def = undefined, required = false } = {}) {
  const raw = process.env[key];
  const isSecret = isSecretKey(key);
  const displayed = maskValue(raw ?? def, isSecret);
  // Use debug level to avoid polluting normal output; developers can enable it when needed.
  // eslint-disable-next-line no-console
  console.debug(`Accessed env ${key}=${displayed}`);

  if (required && (raw === undefined || raw === null)) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return raw !== undefined ? raw : def;
}

/* -------------------------------------------------------------------------- */
/* Existing backend‑agent functionality (unchanged) */
/* -------------------------------------------------------------------------- */

export function validateServiceSpec(spec = {}) {
  const errors = [];
  if (!spec.name || typeof spec.name !== 'string') errors.push('Service name is required');
  const routes = Array.isArray(spec.routes) ? spec.routes : [];
  if (!routes.some((r) => r.path === '/health')) errors.push('Service must declare a /health route');
  return { valid: errors.length === 0, errors };
}

export async function runAgent(input = {}) {
  // Example of using the secure env accessor – not required for core logic.
  // If a SERVICE_API_KEY is provided, we retrieve it safely; otherwise we continue.
  try {
    const apiKey = getEnvVar('SERVICE_API_KEY', { required: false });
    if (apiKey) {
      // The key is available for internal use but never logged in plain text.
      // Placeholder for future logic that might need the key.
    }
  } catch (e) {
    // If retrieval throws (e.g., required missing), we treat it as a validation error.
    // eslint-disable-next-line no-console
    console.error('Environment configuration error:', e.message);
    return { status: 'failed', validation: { valid: false, errors: [e.message] }, endpointsCount: 0 };
  }

  const spec = input.spec || { name: 'vyntrix-service', routes: [{ method: 'GET', path: '/health' }] };
  const validation = validateServiceSpec(spec);
  return { status: validation.valid ? 'completed' : 'failed', validation, endpointsCount: (spec.routes || []).length };
}
