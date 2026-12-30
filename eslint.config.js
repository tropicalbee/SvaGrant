const js = require("@eslint/js");
const tseslint = require("typescript-eslint");

const typed = {
  extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
  languageOptions: {
    parserOptions: { projectService: true, tsconfigRootDir: __dirname },
  },
};

module.exports = tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      ".scratch/**",
    ],
  },
  { files: ["services/**/*.ts", "packages/**/*.ts"], ...typed },
  { files: ["apps/web/**/*.{ts,tsx}"], ...typed },
  {
    files: ["apps/web/**/*.tsx", "apps/web/**/*.ts"],
    rules: {
      // React handlers may be async: nothing there reads what they return.
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false, properties: false } },
      ],
    },
  },
  {
    files: ["apps/web/**/*.test.{ts,tsx}"],
    rules: {
      // The stand-ins are async because what they stand in for is.
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    files: ["apps/web/scripts/**/*.mjs"],
    extends: [js.configs.recommended],
    languageOptions: {
      globals: { console: "readonly", process: "readonly", URL: "readonly" },
    },
  },
);
