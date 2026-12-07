// Builds a single portable Windows exe: dist/BookCompanion.exe
// (app files embedded in the binary, custom icon and version info).
import { execSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rcedit } from "rcedit";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (cmd) => execSync(cmd, { cwd: root, stdio: "inherit" });
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

run("node scripts/copy-vendor.mjs");
run("npx neu build --embed-resources --clean");

const built = join(root, "dist", "book-companion", "book-companion-win_x64.exe");
if (!existsSync(built)) throw new Error(`Build output not found: ${built}`);
const out = join(root, "dist", "BookCompanion.exe");
copyFileSync(built, out);

await rcedit(out, {
  icon: join(root, "build", "icon.ico"),
  "file-version": version,
  "product-version": version,
  "version-string": {
    ProductName: "Book Companion",
    FileDescription: "Book Companion",
    CompanyName: "kamal",
    LegalCopyright: `© ${new Date().getFullYear()} kamal`,
    OriginalFilename: "BookCompanion.exe",
  },
});

console.log(`\nPortable app: ${out} (${(statSync(out).size / 1048576).toFixed(1)} MB)`);
