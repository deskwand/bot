import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CATALOG_PATH,
  DESKTOP_CATALOG_PATH,
  TS_OUTPUT_PATH,
  buildCatalog,
  renderCatalogTs,
} from "../scripts/generate-model-catalog";

const EXCLUDED_PROVIDERS = [
  "amazon-bedrock",
  "google-vertex",
  "azure",
  "github-copilot",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
];

const GENERIC_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
]);

describe("generated model catalog", () => {
  it("matches the installed pi-ai providers", async () => {
    const catalog = await buildCatalog();
    expect(readFileSync(CATALOG_PATH, "utf8")).toBe(`${JSON.stringify(catalog, null, 2)}\n`);
    expect(readFileSync(TS_OUTPUT_PATH, "utf8")).toBe(renderCatalogTs(catalog));
    expect(readFileSync(DESKTOP_CATALOG_PATH)).toEqual(readFileSync(CATALOG_PATH));
  });

  it("lists Workers AI first as a keyless provider", async () => {
    const catalog = await buildCatalog();
    const first = catalog.providers[0]!;
    expect(first.id).toBe("workers-ai");
    expect(first.name).toBe("Cloudflare Workers AI（免费额度）");
    expect(first.keyless).toBe(true);
    // pi's Workers AI catalog moves with Cloudflare's releases, so the test
    // names the shape of the mapping, not the models of the day.
    expect(first.models.every((m) => m.api === "openai-completions")).toBe(true);
    expect(first.models.some((m) => m.input?.includes("image"))).toBe(true);
    expect(catalog.providers.slice(1).some((p) => p.keyless)).toBe(false);
  });

  it("does not import a factory for keyless providers", async () => {
    expect(renderCatalogTs(await buildCatalog())).not.toContain("workers-ai");
  });

  it("lists the Codex subscription provider without an api key", async () => {
    const catalog = await buildCatalog();
    const codex = catalog.providers.find((provider) => provider.id === "openai-codex");

    expect(codex?.subscription).toBe(true);
    // The catalog stays language-neutral; the desktop localizes the name.
    expect(codex?.name).toBe("OpenAI Codex");
    expect(codex?.models.length).toBeGreaterThan(0);
    expect(codex?.models[0]?.api).toBe("openai-codex-responses");
    expect(codex?.models[0]?.baseUrl).toBe("https://chatgpt.com/backend-api");
  });

  it("does not import or register the subscription provider's factory", async () => {
    // src/llm/codex.ts registers it with its own OAuth flow.
    const source = renderCatalogTs(await buildCatalog());
    expect(source).not.toContain("openaiCodexProvider");
    expect(source).not.toContain("providers/openai-codex");
    expect(source).not.toContain('"openai-codex"');
  });

  it("states each model's thinking levels the way pi does", async () => {
    const catalog = await buildCatalog();
    const deepseek = catalog.providers
      .flatMap((provider) => provider.models)
      .find((model) => model.id === "deepseek-flash");
    // pi excludes the levels the model maps to null: minimal, medium, xhigh.
    expect(deepseek?.thinkingLevels).toEqual(["off", "low", "high", "max"]);
    // A model with nothing to choose carries no field at all.
    expect(
      catalog.providers
        .flatMap((provider) => provider.models)
        .some((model) => model.thinkingLevels === undefined),
    ).toBe(true);
  });

  it("uses only the thinking levels the deployment schema allows", async () => {
    const catalog = await buildCatalog();
    const schema = JSON.parse(
      readFileSync(resolve("contracts/deployment-config.schema.json"), "utf8"),
    ) as {
      $defs: { ModelRef: { properties: { thinkingLevel: { enum: string[] } } } };
    };
    const allowed = new Set(schema.$defs.ModelRef.properties.thinkingLevel.enum);
    const used = catalog.providers
      .flatMap((provider) => provider.models)
      .flatMap((model) => model.thinkingLevels ?? []);
    expect(used.filter((level) => !allowed.has(level))).toEqual([]);
  });

  it("excludes non-api-key providers", async () => {
    const catalog = await buildCatalog();
    const ids = new Set(catalog.providers.map((provider) => provider.id));

    for (const id of EXCLUDED_PROVIDERS) {
      expect(ids.has(id), id).toBe(false);
    }
    expect(ids.has("typesafe"), "typesafe").toBe(false);
    for (const id of ["anthropic", "opencode", "opencode-go", "deepseek", "openrouter"]) {
      expect(ids.has(id), id).toBe(true);
    }

    const opencodeGo = catalog.providers.find((provider) => provider.id === "opencode-go");
    expect(opencodeGo).toBeDefined();
    const modelIds = opencodeGo!.models.map((model) => model.id);
    expect(modelIds).toContain("deepseek-v4.1-flash");
    expect(modelIds).not.toContain("gemini-4-argon-contributor");
  });

  it("only lists generic wire apis", async () => {
    const catalog = await buildCatalog();
    for (const provider of catalog.providers) {
      for (const model of provider.models) {
        expect(GENERIC_APIS.has(model.api), `${provider.id}/${model.id}: ${model.api}`).toBe(
          true,
        );
      }
    }
  });

  it("includes actual context windows for every provider", async () => {
    const catalog = await buildCatalog();
    for (const provider of catalog.providers) {
      for (const model of provider.models) {
        expect(Number.isFinite(model.contextWindow), `${provider.id}/${model.id}`).toBe(true);
        expect(model.contextWindow, `${provider.id}/${model.id}`).toBeGreaterThan(0);
      }
    }
  });

  it("documents how to regenerate", () => {
    const source = readFileSync(TS_OUTPUT_PATH, "utf8");
    expect(source).toContain("node --experimental-strip-types scripts/generate-model-catalog.ts");
  });
});
