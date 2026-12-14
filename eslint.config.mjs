import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  ...obsidianmd.configs.recommended,
  {
    files: ["main.ts", "src/**/*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { project: "./tsconfig.json" },
    },
    rules: {
      // Out-of-scope for an Obsidian plugin lint pass: TS-strict noise
      // from JSON.parse / dynamic i18n keys. Biome + tsc cover type safety.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      // ParallelReaderSettingTab targets minAppVersion 1.8.7 and uses dynamic
      // conditional controls; adopting Obsidian 1.13+'s declarative
      // getSettingDefinitions() API is deferred.
      "obsidianmd/settings-tab/prefer-setting-definitions": "off",
    },
  },
  {
    ignores: [
      "node_modules/",
      "main.js",
      "main.js.map",
      "tests/",
      "scripts/",
      ".e2e/",
      ".orchestration/",
      ".agent/",
      ".codex-tmp/",
    ],
  },
]);
