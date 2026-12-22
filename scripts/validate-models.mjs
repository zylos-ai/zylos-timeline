import { readFileSync } from "node:fs";

const runtimeNames = ["claude", "codex", "agy"];
const priceFields = ["input", "output", "cacheRead", "cacheCreation"];
const modelKey = /^[A-Za-z0-9._\[\]-]{1,100}$/u;
const version = /^\d+\.\d+\.\d+$/u;
const date = /^\d{4}-\d{2}-\d{2}$/u;

function check(condition, path, rule) {
  if (!condition) throw new Error(`${path}: ${rule}`);
}

function checkObject(value, path) {
  check(value !== null && typeof value === "object" && !Array.isArray(value), path, "expected an object");
}

function object(value, path, required, optional = []) {
  checkObject(value, path);
  for (const key of Object.keys(value)) {
    check(required.includes(key) || optional.includes(key), `${path}.${key}`, "unknown field");
  }
  for (const key of required) {
    check(Object.hasOwn(value, key), `${path}.${key}`, "required field");
  }
}

function nonemptyString(value, path) {
  check(typeof value === "string" && value.trim().length > 0, path, "expected a nonempty string");
}

function validDate(value) {
  if (typeof value !== "string" || !date.test(value) || value.length !== 10) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function checkKey(value, path) {
  check(
    typeof value === "string" && modelKey.test(value) && value === value.trim(),
    path,
    "expected 1–100 ASCII letters, digits, dots, underscores, brackets or hyphens",
  );
}

function validateRates(price, path) {
  for (const key of priceFields) {
    check(
      Number.isFinite(price[key]) && price[key] >= 0 && price[key] <= 1000,
      `${path}.${key}`,
      "expected a rate between 0 and 1000",
    );
  }
}

function validatePriceMap(prices, path, allowFastMode) {
  checkObject(prices, path);
  const optional = allowFastMode ? ["longContext", "fastModeMultiplier"] : ["longContext"];
  for (const [key, price] of Object.entries(prices)) {
    const pricePath = `${path}[${JSON.stringify(key)}]`;
    checkKey(key, pricePath);
    object(price, pricePath, priceFields, optional);
    validateRates(price, pricePath);

    if (Object.hasOwn(price, "fastModeMultiplier")) {
      check(
        Number.isFinite(price.fastModeMultiplier) && price.fastModeMultiplier >= 1 && price.fastModeMultiplier <= 100,
        `${pricePath}.fastModeMultiplier`,
        "expected a multiplier between 1 and 100",
      );
    }

    if (Object.hasOwn(price, "longContext")) {
      const longPath = `${pricePath}.longContext`;
      object(price.longContext, longPath, ["inputTokenThreshold", ...priceFields]);
      check(
        Number.isInteger(price.longContext.inputTokenThreshold) && price.longContext.inputTokenThreshold > 0,
        `${longPath}.inputTokenThreshold`,
        "expected a positive integer",
      );
      validateRates(price.longContext, longPath);
    }
  }
}

function validateModels(models, runtime, path) {
  check(Array.isArray(models), path, "expected an array");
  const allowedEfforts = ["low", "medium", "high", "xhigh", "max"];
  if (runtime === "codex") allowedEfforts.push("ultra");

  const ids = new Set();
  for (const [index, model] of models.entries()) {
    const modelPath = `${path}[${index}]`;
    const sourceFields = ["efforts", "defaultEffort", "contextWindow"];
    object(model, modelPath, ["id", "displayName", ...sourceFields, "minRuntimeVersion", "deprecated", "sources"]);
    checkKey(model.id, `${modelPath}.id`);
    check(!ids.has(model.id), `${modelPath}.id`, `duplicate ID ${model.id}`);
    ids.add(model.id);

    check(
      model.displayName === null ||
        (typeof model.displayName === "string" && [...model.displayName].length >= 1 && [...model.displayName].length <= 100),
      `${modelPath}.displayName`,
      "expected null or a string of 1–100 characters",
    );
    check(Array.isArray(model.efforts), `${modelPath}.efforts`, "expected an array");
    for (const [effortIndex, effort] of model.efforts.entries()) {
      check(allowedEfforts.includes(effort), `${modelPath}.efforts[${effortIndex}]`, `unsupported effort for ${runtime}`);
    }
    check(
      model.defaultEffort === null || model.efforts.includes(model.defaultEffort),
      `${modelPath}.defaultEffort`,
      "expected null or one of the listed efforts",
    );
    check(
      model.contextWindow === null ||
        (Number.isInteger(model.contextWindow) && model.contextWindow >= 1 && model.contextWindow <= 10_000_000),
      `${modelPath}.contextWindow`,
      "expected null or an integer between 1 and 10000000",
    );
    check(
      model.minRuntimeVersion === null ||
        (typeof model.minRuntimeVersion === "string" && version.test(model.minRuntimeVersion) &&
          model.minRuntimeVersion === model.minRuntimeVersion.trim()),
      `${modelPath}.minRuntimeVersion`,
      "expected null or a version in x.y.z format",
    );
    check(typeof model.deprecated === "boolean", `${modelPath}.deprecated`, "expected a boolean");
    object(model.sources, `${modelPath}.sources`, sourceFields);
    for (const field of sourceFields) nonemptyString(model.sources[field], `${modelPath}.sources.${field}`);
  }
}

function validateCatalog(catalog) {
  object(catalog, "models.json", ["schemaVersion", "revision", "updatedAt", "runtimes"]);
  check(catalog.schemaVersion === 1, "schemaVersion", "expected 1");
  check(Number.isInteger(catalog.revision) && catalog.revision > 0, "revision", "expected a positive integer");
  check(validDate(catalog.updatedAt), "updatedAt", "expected a valid date in YYYY-MM-DD format");
  object(catalog.runtimes, "runtimes", runtimeNames);

  for (const name of runtimeNames) {
    const runtime = catalog.runtimes[name];
    const path = `runtimes.${name}`;
    object(runtime, path, ["models", "pricing", "pricingSources"], name === "codex" ? ["serviceTiers"] : []);
    validateModels(runtime.models, name, `${path}.models`);
    validatePriceMap(runtime.pricing, `${path}.pricing`, name === "claude");

    if (Object.hasOwn(runtime, "serviceTiers")) {
      const tiersPath = `${path}.serviceTiers`;
      object(runtime.serviceTiers, tiersPath, ["priority"]);
      validatePriceMap(runtime.serviceTiers.priority, `${tiersPath}.priority`, false);
    }

    check(
      Array.isArray(runtime.pricingSources) && runtime.pricingSources.length > 0,
      `${path}.pricingSources`,
      "expected at least one source",
    );
    for (const [index, source] of runtime.pricingSources.entries()) {
      nonemptyString(source, `${path}.pricingSources[${index}]`);
    }
  }
}

try {
  const file = new URL("../public/models.json", import.meta.url);
  validateCatalog(JSON.parse(readFileSync(file, "utf8")));
  console.log("public/models.json is valid.");
} catch (error) {
  console.error(`Model catalog validation failed: ${error.message}`);
  process.exitCode = 1;
}
