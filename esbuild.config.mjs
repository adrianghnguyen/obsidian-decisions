import esbuild from "esbuild";

const prod = process.argv[2] === "production";

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "node:*"],
  format: "cjs",
  target: "es2022",
  platform: "browser",
  outfile: "main.js",
  minify: prod,
  sourcemap: prod ? false : "inline",
  loader: { ".md": "text" },
  logLevel: "info",
});

if (prod) {
  await context.rebuild();
  await context.dispose();
  console.log("obsidian-decisions: production build complete");
} else {
  await context.watch();
  console.log("obsidian-decisions: dev build in watch mode");
}
