import { describe, expect, it } from "vitest";
import { arkConfigOrder, assertArkConfigFirst } from "./arkConfigOrder.ts";

const ARK = "// node_modules/.pnpm/arktype@2.2.10/node_modules/arktype/out";
const files = (map: Record<string, string>) => (file: string) => {
  const text = map[file];
  if (text === undefined) throw new Error(`no such output: ${file}`);
  return text;
};

const configure = `// src/mcp/arkConfig.ts\nconfigure({ toJsonSchema: { dialect: null } });\n`;
const arktype = `${ARK}/config.js\nvar configure = configureSchema;\n\n${ARK}/keywords/keywords.js\nvar ark = scope({});\n`;

describe("arktype configuration order in the built entries", () => {
  it("accepts an entry that runs configure() before arktype's keywords", () => {
    const read = files({
      "dist/cli.mjs": `import { a } from "./chunk-A.js";\nimport "./chunk-B.js";\nmain();\n`,
      "dist/chunk-A.js": `${ARK}/config.js\nvar configure = configureSchema;\n${configure}`,
      "dist/chunk-B.js": `${ARK}/keywords/keywords.js\nvar ark = scope({});\n`,
    });
    expect(() => assertArkConfigFirst(["dist/cli.mjs"], read)).not.toThrow();
  });

  it("refuses an entry whose shared chunk starts arktype before configure() runs", () => {
    // the shape the scan-index routing produced: arktype and configure() in one shared chunk,
    // arktype's modules written first
    const read = files({
      "dist/cli.mjs": `import {\n  a,\n  b\n} from "./chunk-A.js";\nmain();\n`,
      "dist/chunk-A.js": `${arktype}\n${configure}`,
    });
    expect(arkConfigOrder(["dist/cli.mjs"], read)).toEqual([
      {
        entry: "dist/cli.mjs",
        firstArktype: "keywords/keywords.js",
        configured: true,
        configuredFirst: false,
      },
    ]);
    expect(() => assertArkConfigFirst(["dist/cli.mjs"], read)).toThrow(
      /dist\/cli\.mjs: arktype's out\/keywords\/keywords\.js runs before src\/mcp\/arkConfig\.ts/,
    );
  });

  it("follows imports depth first: a chunk imported earlier runs earlier", () => {
    const read = files({
      "dist/index.js": `import "./chunk-ARK.js";\nimport "./chunk-CFG.js";\n`,
      "dist/chunk-ARK.js": arktype,
      "dist/chunk-CFG.js": `import "./chunk-ARK.js";\n${configure}`,
    });
    expect(() => assertArkConfigFirst(["dist/index.js"], read)).toThrow(/dist\/index\.js/);
    const fixed = files({
      "dist/index.js": `import "./chunk-CFG.js";\nimport "./chunk-ARK.js";\n`,
      "dist/chunk-ARK.js": `${ARK}/keywords/keywords.js\nvar ark = scope({});\n`,
      "dist/chunk-CFG.js": `import "./chunk-BASE.js";\n${configure}`,
      "dist/chunk-BASE.js": `${ARK}/config.js\nvar configure = configureSchema;\n`,
    });
    expect(() => assertArkConfigFirst(["dist/index.js"], fixed)).not.toThrow();
  });

  it("refuses an entry that starts arktype and never configures it", () => {
    const read = files({
      "dist/index.js": `import "./chunk-ARK.js";\n`,
      "dist/chunk-ARK.js": arktype,
    });
    expect(() => assertArkConfigFirst(["dist/index.js"], read)).toThrow(
      /never runs src\/mcp\/arkConfig\.ts/,
    );
  });

  it("ignores an entry that never reaches arktype", () => {
    const read = files({
      "dist/internal.js": `import "./chunk-X.js";\n`,
      "dist/chunk-X.js": "x();\n",
    });
    expect(() => assertArkConfigFirst(["dist/internal.js"], read)).not.toThrow();
  });

  it("refuses to judge a configure() that esbuild wrapped for lazy evaluation", () => {
    const read = files({
      "dist/cli.mjs": `// src/mcp/arkConfig.ts\n  configure({});\n${arktype}`,
    });
    expect(() => arkConfigOrder(["dist/cli.mjs"], read)).toThrow(/wrapped/);
  });
});
