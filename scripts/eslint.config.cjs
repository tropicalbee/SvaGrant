const js = require("@eslint/js");
const tseslint = require("typescript-eslint");
module.exports = tseslint.config({
  files: ["scripts/**/*.ts", "scripts/**/*.mts"],
  extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
  languageOptions: {
    parserOptions: {
      project: "./scripts/tsconfig.json",
      tsconfigRootDir: require("node:path").resolve(__dirname, ".."),
    },
  },
});
