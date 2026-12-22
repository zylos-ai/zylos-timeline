import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const fixture = mkdtempSync(join(tmpdir(), "zylos-model-catalog-"));
after(() => rmSync(fixture, { recursive: true, force: true }));
mkdirSync(join(fixture, "scripts"));
mkdirSync(join(fixture, "public"));
const validator = join(fixture, "scripts", "validate-models.mjs");
copyFileSync(new URL("./validate-models.mjs", import.meta.url), validator);

function sample() {
  const model = {
    id: "model-1",
    displayName: null,
    efforts: ["high"],
    defaultEffort: "high",
    contextWindow: 1000,
    minRuntimeVersion: null,
    deprecated: false,
    sources: { efforts: "CLI", defaultEffort: "CLI", contextWindow: "CLI" },
  };
  const rates = { input: 1, output: 2, cacheRead: 0.1, cacheCreation: 0 };
  return {
    schemaVersion: 1,
    revision: 1,
    updatedAt: "2026-12-22",
    runtimes: {
      claude: {
        models: [model],
        pricing: {
          "model-": {
            ...rates,
            fastModeMultiplier: 6,
            longContext: { inputTokenThreshold: 200_000, ...rates },
          },
        },
        pricingSources: ["Pricing reference"],
      },
      codex: {
        models: [{ ...model, efforts: ["ultra"], defaultEffort: "ultra", contextWindow: null }],
        pricing: {},
        serviceTiers: { priority: { "model-": rates } },
        pricingSources: ["Pricing reference"],
      },
      agy: {
        models: [{ ...model, efforts: [], defaultEffort: null }],
        pricing: {},
        pricingSources: ["Pricing reference"],
      },
    },
  };
}

function run(catalog) {
  writeFileSync(join(fixture, "public", "models.json"), JSON.stringify(catalog));
  const result = spawnSync(process.execPath, [validator], { encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

test("accepts catalog data with runtime-specific efforts and pricing", () => {
  const result = run(sample());
  assert.equal(result.status, 0, result.stderr);
});

const invalidCases = [
  ["unknown field", "models.json.extra", (data) => { data.extra = true; }],
  ["invalid ID", "models[0].id", (_, runtime) => { runtime.models[0].id = "model/1"; }],
  ["duplicate ID", "models[1].id", (_, runtime) => { runtime.models.push(runtime.models[0]); }],
  ["unknown effort", "models[0].efforts[0]", (_, runtime) => { runtime.models[0].efforts.unshift("ultra"); }],
  ["unlisted default effort", "models[0].defaultEffort", (_, runtime) => { runtime.models[0].defaultEffort = "low"; }],
  ["oversized context window", "models[0].contextWindow", (_, runtime) => { runtime.models[0].contextWindow = 10_000_001; }],
  ["negative price", 'pricing["model-"].input', (_, runtime) => { runtime.pricing["model-"].input = -1; }],
  ["missing sources", "models[0].sources", (_, runtime) => { delete runtime.models[0].sources; }],
  ["fractional revision", "revision", (data) => { data.revision = 1.5; }],
  ["unknown nested field", "longContext.extra", (_, runtime) => { runtime.pricing["model-"].longContext.extra = 0; }],
  ["invalid long-context threshold", "longContext.inputTokenThreshold", (_, runtime) => { runtime.pricing["model-"].longContext.inputTokenThreshold = 0; }],
  ["invalid Claude fast multiplier", "fastModeMultiplier", (_, runtime) => { runtime.pricing["model-"].fastModeMultiplier = 0; }],
  ["Claude fast multiplier in Codex pricing", 'codex.pricing["model-"].fastModeMultiplier', (data) => {
    const codex = data.runtimes.codex;
    codex.pricing["model-"] = { ...codex.serviceTiers.priority["model-"], fastModeMultiplier: 6 };
  }],
  ["invalid priority price key", 'priority["model/"]', (data) => {
    data.runtimes.codex.serviceTiers.priority["model/"] = data.runtimes.codex.serviceTiers.priority["model-"];
  }],
  ["empty pricing sources", "pricingSources", (_, runtime) => { runtime.pricingSources = []; }],
  ["nonexistent date", "updatedAt", (data) => { data.updatedAt = "2026-02-30"; }],
];

for (const [name, path, change] of invalidCases) {
  test(`rejects ${name}`, () => {
    const catalog = sample();
    change(catalog, catalog.runtimes.claude);
    const result = run(catalog);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`${path}:`), result.stderr);
  });
}
